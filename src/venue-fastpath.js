/**
 * venue-fastpath.js — fire 后订单页直发（快路径 v2）
 *
 * 【2026-11-07 架构变更】彻底放弃"放号前预埋订单页"——历史日志证明服务器
 * 100% 把提前打开的 createOrder 页弹回详情页（redirected-back，10/26~11/07
 * 连续 5 次），近两个月所有成功订单都是 UI 流程预约的。原因：订单入口只认
 * "放号后建立的新鲜会话"，与会员卡侧"请刷新页面重新下单"同一服务端逻辑。
 *
 * v2 流程（三枪里的第一枪）：
 *   1. 【预热】fire 前 prepareLeadMs 打开酒店详情页（gym 域，合法页面）待命，
 *      同时挂请求抓包器：记录 UI 提交订单时 createOrder POST 的真实字段，
 *      为 v3「fire 后裸 POST」积累证据（存 state/fastpath-capture.json）
 *   2. 【fire】放号时刻 + fireBufferMs，页面内 location.href 跳 createOrder
 *      （跳转由页面自身发起，referer/cookie 上下文与点击"预订"一致；
 *      此时放号已过，token 天然新鲜——这正是预埋版做不到的）
 *   3. 【直发】提交按钮出现即填联系人并点击（armed 预注入点击函数）
 *   4. 失败 → 返回原因，调用方回退现有完整 UI 流程（第二枪，不改）
 *
 * 对外接口不变：fastpathBook(page, logger, hotelKey, targetDate, hour, opts)
 * dry-run 语义：真实跳到订单页并确认提交按钮出现即停，绝不点击提交。
 * 这使 dry-run 可以在任意非预约号时段验证"fire 后订单页能渲染"这一核心假设。
 */

const fs = require('fs');
const path = require('path');
const { FASTPATH, HOTELS, CONTACT_NAME, PHONE_NUMBER, RELEASE_TIME, buildCreateOrderUrl } = require('./config');
const _RT_LABEL = `${String(RELEASE_TIME.hour).padStart(2, '0')}:${String(RELEASE_TIME.minute).padStart(2, '0')}`;

// 在 createOrder 页面内检测状态（复用 grab-v2 的判定文本）
function pageStateScript() {
  const url = window.location.href;
  const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
  const body = norm(document.body?.innerText || '');
  const submitBtn = document.querySelector('a.x_tjdd_btns') ||
    Array.from(document.querySelectorAll('a,button,span,div,input,p'))
      .find(n => norm(n.innerText || n.value || '').includes('提交订单')) || null;
  return {
    url,
    isLoginPage: url.includes('/user/login') || url.includes('vsra.offerpluscn.com'),
    isCreateOrder: url.includes('createOrder'),
    hasSubmitButton: !!submitBtn,
    notFoundOrder: body.includes('未找到订单信息'),
    maxLimit: /已达最大限额|名额已满|已约满/.test(body),
    errorText: (body.match(/[^。！\n]*(限额|名额|未找到|失败|异常)[^。！\n]*/) || [''])[0] || null,
    bodySnippet: body.substring(0, 300),
  };
}

// 填联系人姓名（手机号一般已由服务端预填，仅在存在空输入框且能识别时填写）
async function fillContact(page, logger) {
  return page.evaluate(({ contactName, phoneNumber }) => {
    const fire = el => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    let nameFilled = false;
    let phoneFilled = false;

    const nameInput = document.querySelector('#username');
    if (nameInput && !nameInput.value) {
      nameInput.focus();
      nameInput.value = contactName;
      fire(nameInput);
      nameFilled = true;
    } else if (nameInput && nameInput.value) {
      nameFilled = true;
    }

    const phoneInput = Array.from(document.querySelectorAll('input'))
      .find(el => /手机/.test(String(el.placeholder || '') + String(el.name || '')));
    if (phoneInput && !phoneInput.value && phoneNumber) {
      phoneInput.focus();
      phoneInput.value = phoneNumber;
      fire(phoneInput);
      phoneFilled = true;
    } else if (phoneInput && phoneInput.value) {
      phoneFilled = true;
    }

    return { nameFilled, phoneFilled };
  }, { contactName: CONTACT_NAME, phoneNumber: PHONE_NUMBER }).catch(err => {
    if (logger) logger.log(`联系人填写异常(已忽略): ${err.message}`);
    return { nameFilled: false, phoneFilled: false };
  });
}

// 精确守时：忙等最后 ~30ms
async function waitForFireTime(fireAtMs, logger) {
  const t = () => Date.now();
  while (fireAtMs - t() > 40) {
    await new Promise(r => setTimeout(r, Math.min(5000, fireAtMs - t() - 40)));
  }
  while (t() < fireAtMs) { /* spin */ }
  const drift = t() - fireAtMs;
  if (logger) logger.log(`⏱ 守时完成：目标 ${new Date(fireAtMs).toISOString()} 实际出手偏差 +${drift}ms`);
  return drift;
}

// ── 请求抓包器：记录 createOrder POST 真实字段（为 v3 裸 POST 积累证据）──
// 挂在 page 上，捕获任何 POST 到 fitnessslot/createOrder 的请求体与响应摘要。
// 2026-12-05 增强：同时追查 post_key 的下发来源——
//   a) 记录所有 document 级 GET 导航（还原 详情页→订单页 的跳转链）
//   b) 对 venue 域的 HTML/JSON 响应体搜索 post_key，命中即记录 URL+上下文片段
// 判定结果决定 v3 形态：键在订单页 HTML → fire 后 GET+POST（~400ms）；
// 键在详情页接口 → 真裸 POST（~250ms）。
function attachCreateOrderCapture(page, logger) {
  const out = path.join(__dirname, '..', 'state', 'fastpath-capture.json');
  const appendRec = rec => {
    let arr = [];
    try { arr = JSON.parse(fs.readFileSync(out, 'utf8')); } catch (_) {}
    arr.push(rec);
    if (arr.length > 80) arr = arr.slice(-80);
    fs.writeFileSync(out, JSON.stringify(arr, null, 1));
  };

  const handler = req => {
    try {
      if (req.method() !== 'POST' || !String(req.url()).includes('fitnessslot/createOrder')) return;
      let body = null;
      try { body = req.postData(); } catch (_) { body = '<unavailable>'; }
      const rec = {
        ts: new Date().toISOString(),
        url: req.url(),
        method: 'POST',
        contentType: req.headers()['content-type'] || null,
        body,
      };
      appendRec(rec);
      if (logger) logger.log(`📦 [capture] createOrder POST 已记录（${String(body || '').length}B）`);
    } catch (_) { /* 抓包失败不影响主流程 */ }
  };

  // 记录 document 级 GET 导航（最多 20 条/次运行，防噪声）
  let navCount = 0;
  const navHandler = req => {
    try {
      if (navCount >= 20) return;
      if (req.resourceType() !== 'document') return;
      const url = req.url();
      if (!url.includes('venue.com')) return;
      navCount += 1;
      appendRec({ ts: new Date().toISOString(), kind: 'get-document', url });
      if (logger) logger.log(`📦 [capture] GET 导航: ${url.substring(0, 90)}`);
    } catch (_) {}
  };

  // 在 venue 域响应体中搜 post_key（最多 40 次/次运行；body() 只对 html/json 尝试）
  let probeCount = 0;
  const respHandler = async resp => {
    try {
      if (probeCount >= 40) return;
      const req = resp.request();
      if (req.resourceType() !== 'document' && req.resourceType() !== 'xhr' && req.resourceType() !== 'fetch') return;
      const url = resp.url();
      if (!url.includes('venue.com')) return;
      const ctype = (resp.headers()['content-type'] || '');
      if (!/text\/html|application\/json|javascript/i.test(ctype)) return;
      probeCount += 1;
      let text = null;
      try { text = await resp.text(); } catch (_) { return; }
      if (!text || !text.includes('post_key')) return;
      // 提取每个命中点前后 160 字符（最多 3 处），防响应体过大
      const hits = [];
      let idx = text.indexOf('post_key');
      while (idx !== -1 && hits.length < 3) {
        hits.push(text.substring(Math.max(0, idx - 160), idx + 176));
        idx = text.indexOf('post_key', idx + 1);
      }
      appendRec({
        ts: new Date().toISOString(),
        kind: 'post-key-source',
        url,
        resourceType: req.resourceType(),
        status: resp.status(),
        contentType: ctype,
        hitCount: hits.length,
        snippets: hits,
      });
      if (logger) logger.log(`🎯 [capture] post_key 命中: ${url.substring(0, 90)}（${hits.length} 处）`);
    } catch (_) { /* 探测失败不影响主流程 */ }
  };

  page.on('request', handler);
  page.on('request', navHandler);
  page.on('response', respHandler);
  return () => {
    try { page.off('request', handler); } catch (_) {}
    try { page.off('request', navHandler); } catch (_) {}
    try { page.off('response', respHandler); } catch (_) {}
  };
}

/**
 * 快路径 v2 主入口。签名与 v1 完全一致，调用方（login-bootstrap.js）无需修改。
 * @returns {Promise<{tried:boolean, ok:boolean, reason?:string, orderId?:string, finalUrl?:string, verified?:boolean, driftMs?:number, dryRun?:boolean}>}
 */
async function fastpathBook(page, logger, hotelKey, targetDate, hour, opts = {}) {
  const hotel = HOTELS[hotelKey];
  if (!hotel) {
    return { tried: false, ok: false, reason: `unknown-hotel:${hotelKey}` };
  }
  // opts.force：跳过酒店 fastpath 开关（测试用，如对未启用 fastpath 的酒店做端到端验证）
  if (!hotel.fastpath && !opts.force) {
    return { tried: false, ok: false, reason: `fastpath-disabled:${hotelKey}` };
  }

  const cfg = FASTPATH;
  const dryRun = !!opts.dryRun;
  const targetUrl = opts.overrideUrl || buildCreateOrderUrl(hotelKey, targetDate, hour);
  logger.log(`🚀 [fastpath-v2] ${hotel.name} fire后订单页直发: ${targetUrl}${dryRun ? ' [dry-run 不提交]' : ''}`);

  const fireAt = opts.fireAtMs || (() => {
    const d = new Date();
    d.setHours(RELEASE_TIME.hour, RELEASE_TIME.minute, 0, cfg.fireBufferMs);
    return d.getTime();
  })();

  // ── 1. 预热：fire 前只开酒店详情页（合法页面），并挂抓包器 ──
  const detachCapture = attachCreateOrderCapture(page, logger);
  const prepareAt = fireAt - cfg.prepareLeadMs;
  if (Date.now() < prepareAt) {
    const wait = prepareAt - Date.now();
    logger.log(`[fastpath-v2] 距预热还有 ${Math.round(wait / 1000)}s（fire ${_RT_LABEL}.${String(cfg.fireBufferMs).padStart(3, '0')}）...`);
    while (Date.now() < prepareAt) {
      await new Promise(r => setTimeout(r, Math.min(5000, prepareAt - Date.now())));
    }
  }

  const t0 = Date.now();
  try {
    if (opts.overrideUrl) {
      // 测试注入：保持直跳 mock 页旧行为
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: cfg.gotoTimeoutMs });
    } else {
      // 预热停在 gym 域酒店详情页（与 UI 流程同一入口；放号前停留此处完全合法）
      const hotelInfoUrl = `https://gym.venue.com/mer/item/info?mer_item_id=${hotel.itemId}`;
      if (!page.url().startsWith(hotelInfoUrl)) {
        await page.goto(hotelInfoUrl, { waitUntil: 'domcontentloaded', timeout: cfg.gotoTimeoutMs });
        await new Promise(r => setTimeout(r, 300));
      }
      logger.log(`[fastpath-v2] 预热就绪：详情页已待命（${Date.now() - t0}ms）: ${page.url().substring(0, 80)}`);

      // ── 2. 守时到 fire 时刻（订单页必须放号后才进）──
      const drift = await waitForFireTime(fireAt, logger);
      const fireT = Date.now();

      // 页面内跳转 createOrder：跳转由页面自身发起，referer/cookie 与点击"预订"一致；
      // 此刻放号已过，会话/订单 token 天然新鲜。
      await page.evaluate(url => { window.location.href = url; }, targetUrl);
      await page
        .waitForURL(url => !String(url).includes('/mer/item/info'), { timeout: cfg.gotoTimeoutMs })
        .catch(() => null);
      await page.waitForLoadState('domcontentloaded', { timeout: cfg.gotoTimeoutMs }).catch(() => null);
      logger.log(`[fastpath-v2] fire→订单页跳转完成（${Date.now() - fireT}ms，含守时偏差 +${drift}ms）: ${page.url().substring(0, 90)}`);
    }
  } catch (err) {
    detachCapture();
    return { tried: true, ok: false, reason: `goto-failed:${err.message}`, finalUrl: page.url() };
  }

  // ── 3. 就绪检查（fire 后进入：页面应能正常渲染提交按钮）──
  const navGraceUntil = Date.now() + 3000; // 跳转中间态宽限
  let state = null;
  const readyDeadline = Date.now() + cfg.submitReadyTimeoutMs;
  while (Date.now() < readyDeadline) {
    state = await page.evaluate(pageStateScript).catch(() => null);
    if (!state) {
      await new Promise(r => setTimeout(r, 80));
      continue;
    }
    if (state.isLoginPage) {
      detachCapture();
      return { tried: true, ok: false, reason: 'login-redirect', finalUrl: state.url };
    }
    if (state.notFoundOrder) {
      detachCapture();
      return { tried: true, ok: false, reason: 'order-not-found(oid=null)', finalUrl: state.url, bodySnippet: state.bodySnippet };
    }
    // fire 后页面显示"已达最大限额"= 真满（放号已过，不存在预埋版的旧状态歧义）
    if (state.maxLimit) {
      detachCapture();
      return { tried: true, ok: false, reason: 'max-limit', finalUrl: state.url, bodySnippet: state.bodySnippet };
    }
    if (!state.isCreateOrder && Date.now() >= navGraceUntil) {
      detachCapture();
      return { tried: true, ok: false, reason: 'redirected-back', finalUrl: state.url, bodySnippet: state.bodySnippet };
    }
    if (state.hasSubmitButton) break;
    await new Promise(r => setTimeout(r, 80));
  }
  if (!state || !state.hasSubmitButton) {
    detachCapture();
    return {
      tried: true, ok: false,
      reason: `submit-button-not-ready${state?.errorText ? ':' + state.errorText : ''}`,
      finalUrl: state?.url || page.url(),
      bodySnippet: state?.bodySnippet || '',
    };
  }
  logger.log(`[fastpath-v2] 订单页就绪（fire→就绪 ${Date.now() - fireAt}ms），URL: ${state.url}`);

  // ── 4. 填联系人 ──
  const fill = await fillContact(page, logger);
  logger.log(`[fastpath-v2] 联系人填写: ${JSON.stringify(fill)}`);

  // dry-run：已验证核心假设（fire 后订单页可渲染），到此为止绝不提交
  if (dryRun) {
    logger.log(`🅿️ [fastpath-v2][dry-run] 订单页就绪待发，按 dry-run 不点击提交。fire→就绪全程 ${Date.now() - fireAt}ms`);
    detachCapture();
    return { tried: true, ok: true, dryRun: true, driftMs: Date.now() - fireAt, finalUrl: page.url() };
  }

  // ── 5. 立即提交（fire 后越快越好；页面刚就绪，无需再等）──
  const armed = await page.evaluate(() => {
    window.__fastpathSubmit = () => {
      const btn = document.querySelector('a.x_tjdd_btns');
      if (btn) { btn.click(); return 'a.x_tjdd_btns'; }
      const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
      const fallback = Array.from(document.querySelectorAll('a,button,span,div,input,p'))
        .find(n => norm(n.innerText || n.value || '').includes('提交订单'));
      if (fallback) { fallback.click(); return 'text:提交订单'; }
      if (window.order && typeof window.order.create === 'function') { window.order.create(); return 'order.create()'; }
      return null;
    };
    return true;
  }).catch(() => false);
  if (!armed) {
    detachCapture();
    return { tried: true, ok: false, reason: 'arm-failed', finalUrl: page.url() };
  }

  const fireT = Date.now();
  const clickMethod = await page.evaluate(() => window.__fastpathSubmit()).catch(() => null);
  logger.log(`⚡ [fastpath-v2] 提交已触发（方式=${clickMethod}，就绪→触发 ${Date.now() - fireT}ms，fire→提交总耗时 ${Date.now() - fireAt}ms）`);
  if (!clickMethod) {
    detachCapture();
    return { tried: true, ok: false, reason: 'submit-click-failed', finalUrl: page.url() };
  }

  // ── 6. 结果确认：等待订单详情页 / 错误提示 ──
  let result = null;
  const deadline = Date.now() + cfg.submitResultTimeoutMs;
  while (Date.now() < deadline) {
    const url = page.url();
    if (url.includes('/user/orders/detail') || url.includes('oid=')) {
      const orderId = (url.match(/oid=([^&]+)/) || [])[1] || '';
      if (orderId && orderId !== 'null') {
        result = { ok: true, orderId, finalUrl: url };
        break;
      }
    }
    const s = await page.evaluate(pageStateScript).catch(() => null);
    if (s && (s.notFoundOrder || s.maxLimit || s.isLoginPage)) {
      result = {
        ok: false,
        reason: s.isLoginPage ? 'login-redirect' : s.notFoundOrder ? 'order-not-found(oid=null)' : 'max-limit',
        finalUrl: s.url, bodySnippet: s.bodySnippet,
      };
      break;
    }
    await new Promise(r => setTimeout(r, 120));
  }
  detachCapture();

  if (!result) {
    result = { ok: false, reason: 'result-timeout', finalUrl: page.url() };
  }
  if (result.ok) {
    logger.log(`🎉 [fastpath-v2] 提交成功! orderId=${result.orderId} URL=${result.finalUrl}`);
  } else {
    logger.log(`❌ [fastpath-v2] 快路径失败(${result.reason})，回退 UI 流程。页面: ${(result.bodySnippet || '').substring(0, 120)}`);
  }
  return { tried: true, ...result, driftMs: Date.now() - fireAt };
}

module.exports = { fastpathBook, waitForFireTime, fillContact, pageStateScript, attachCreateOrderCapture };
