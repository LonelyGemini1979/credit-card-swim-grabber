#!/usr/bin/env node
/**
 * venue 预约脚本 v2 - 支持多酒店回退、精确9:00 timing
 *
 * 用法:
 *   node src/grab-v2.js --task monday [--headed] [--skip-wait-until-9]
 *   node src/grab-v2.js --task saturday [--headed] [--skip-wait-until-9]
 *   node src/grab-v2.js --task monday --headed --skip-wait-until-9 --test
 *
 * 日期逻辑:
 *   周一任务 → 主: 本周五7:00 / 备: 本周四7:00(浦东HotelE)
 *   周六任务 → 主: 下周一7:00 / 备: 下周一7:00(HotelB)
 */

const fs = require('fs');
const path = require('path');
const { launchVenueContext } = require('./browser');
const {
  createLogger, timestamp, sleep, humanTime,
  formatTargetDateLabel,
} = require('./utils');
const {
  LOG_DIR, SMS_CODE_FILE, PHONE_NUMBER,
  TARGET_TIME_TEXT, STATE_DIR, HOTELS, CONTACT_NAME,
} = require('./config');
const { parseArgs: parseCliArgs } = require('./core/cli');
const { waitForSmsCode } = require('./core/sms');
const { waitForTransition, waitForVenueReturn } = require('./core/auth-wait');
const { waitUntilNineAM } = require('./core/timing');
const { phoneLogin } = require('./core/auth');
const {
  injectHelper, fillPhoneNumber, acceptAgreementIfPresent,
  fillGraphicCaptcha, requestSmsCode, fillSmsCode,
  triggerCardJump, completeCardAuthIfPresent,
  closeKnownPopups, openTimePicker,
  saveScreenshot, dumpStorageState, dumpDebugArtifacts,
  saveTaskState,
  resetTaskStateForNewRun,
} = require('./venue-flow');

// ── 任务配置 ──────────────────────────────────────
const TASK_LABELS = { monday: '周一任务', saturday: '周六任务' };

// 返回从 base 起、下一次 targetDow(0=周日..6=周六)出现的日期(00:00)。
// 永远向前推 1..7 天，不会返回 base 当天。
function nextWeekday(targetDow, base = new Date()) {
  const r = new Date(base);
  const diff = (targetDow - r.getDay() + 7) % 7 || 7;
  r.setDate(r.getDate() + diff);
  r.setHours(0, 0, 0, 0);
  return r;
}

// 回退阶梯：按顺序逐级尝试 (酒店 × 目标日期)，命中即停。
//   周六任务:
//     1. HotelA  下周一
//     2. HotelA  本周日
//     3. HotelB  下周一        (第一备选)
//     4. 浦东HotelE  下周二        (第二备选)
//   周一任务:
//     1. HotelA  本周五
//     2. HotelA  本周四
//     3. HotelA  本周三
//     4. HotelA  本周二
//     5. HotelB  本周五        (第一备选)
//     6. 浦东HotelE  本周四        (第二备选)
//     7. 浦东HotelE  本周三        (第二备选)
function buildAttemptPlan(task) {
  if (task === 'saturday') {
    return [
      { hotel: HOTELS.shangriLa,            dow: 1, note: '下周一' },
      { hotel: HOTELS.shangriLa,            dow: 2, note: '下周二' },
      { hotel: HOTELS.shangriLa,            dow: 0, note: '本周日' },
      { hotel: HOTELS.intercontinentalExpo, dow: 1, note: '下周一' },
      { hotel: HOTELS.regent,               dow: 2, note: '下周二' },
    ];
  }
  if (task === 'monday') {
    return [
      { hotel: HOTELS.shangriLa,            dow: 5, note: '本周五' },
      { hotel: HOTELS.shangriLa,            dow: 4, note: '本周四' },
      { hotel: HOTELS.shangriLa,            dow: 3, note: '本周三' },
      { hotel: HOTELS.shangriLa,            dow: 2, note: '本周二' },
      { hotel: HOTELS.intercontinentalExpo, dow: 5, note: '本周五' },
      { hotel: HOTELS.regent,               dow: 4, note: '本周四' },
      { hotel: HOTELS.regent,               dow: 3, note: '本周三' },
    ];
  }
  throw new Error(`未知任务: ${task}`);
}

// ── 参数 ──────────────────────────────────────────
function parseArgs() {
  const cli = parseCliArgs();
  return {
    headed: !cli.has('--headless'),
    skipWait: cli.has('--skip-wait-until-9'),
    test: cli.has('--test'),
    task: cli.get('--task') || 'monday',
    // 走完整回退阶梯并停在“提交订单”页，但不点击提交（等待人工确认），避免误占名额
    dryRun: cli.has('--dry-run'),
    // 复用已登录的持久化 profile，跳过短信登录
    skipLogin: cli.has('--skip-login'),
    reuseProfile: cli.get('--reuse-profile') || null,
  };
}

// ── 登录 ──────────────────────────────────────────

async function doLogin(context, page, logger) {
  await page.goto('https://gym.venue.com/user/login', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => null);

  await fillPhoneNumber(page, logger);
  await acceptAgreementIfPresent(page, logger);
  await fillGraphicCaptcha(page, logger);
  const smsResult = await requestSmsCode(page, logger);
  if (!smsResult.clicked) throw new Error('未能点击获取验证码');

  logger.log('✅ 短信已发送，等待验证码...');
  resetTaskStateForNewRun({
    status: 'waiting_sms',
    phase: 'grab_waiting_sms',
    promptUser: '请提供短信验证码',
    note: `将 6 位验证码写入 ${SMS_CODE_FILE} 或直接发给助手`,
  });

  const smsCode = await waitForSmsCode(logger);
  await fillSmsCode(page, smsCode, logger);

  const phone = PHONE_NUMBER;
  const code = String(smsCode);
  const loginResult = await phoneLogin(page, { phone, code });
  logger.log('phoneLogin: ' + JSON.stringify(loginResult));

  // 检查 phoneLogin 是否真正成功（redirectUrl 应该是合法 URL）
  if (loginResult.ok && loginResult.redirectUrl && loginResult.redirectUrl.startsWith('http')) {
    // 登录成功，导出 cookies（跳转验卡前，此时最完整）
    const preJumpCookies = await context.cookies();
    const preJumpVenue = preJumpCookies.filter(c => c.domain.includes('venue'));
    logger.log('phoneLogin 后 venue cookies: ' + preJumpVenue.length);
    preJumpVenue.forEach(c => logger.log('  ' + c.name + ' present=' + Boolean(c.value)));
    fs.writeFileSync(path.join(STATE_DIR, 'pre-jump-cookies.json'), JSON.stringify(preJumpVenue));

    await page.evaluate((url) => {
      $('.btn1').attr('href', url);
      $('.peers_model_wrap').show();
    }, loginResult.redirectUrl);
  } else {
    const errMsg = loginResult.redirectUrl || loginResult.error || '未知错误';
    throw new Error('phoneLogin 失败: ' + errMsg);
  }
  await triggerCardJump(page, logger);
  saveTaskState({ status: 'resuming', phase: 'grab_login_continuing' });

  let gate = await waitForTransition(context, page, logger);
  let activePage = gate.page;

  if (gate.phase === 'card-auth') {
    logger.log('进入验卡阶段...');
    await completeCardAuthIfPresent(activePage, logger);
    gate = await waitForVenueReturn(context, activePage, logger);
    activePage = gate.page;
    if (!gate.ok) throw new Error('验卡后回跳超时');
  } else if (gate.phase === 'timeout') {
    throw new Error('登录跳转超时');
  } else if (gate.phase === 'error-page') {
    throw new Error('登录后进入错误页: ' + gate.state.url);
  }

  await dumpStorageState(context, logger);
  saveTaskState({ status: 'logged_in', phase: 'grab_login_done' });
  logger.log('✅ 登录完成');
  return activePage;
}

// ── 判断是否为"名额已满"类错误 ─────────────────────
function isSoldOutError(text) {
  if (!text) return false;
  const patterns = ['名额', '已满', '预约光', '已结束', '已约满', '无名额', '已售罄', '已约完', '预约已满', '名额已用完', '已预约完'];
  return patterns.some(p => text.includes(p));
}

// ── 单次预约尝试 ──────────────────────────────────
async function tryBook(page, logger, hotelUrl, targetDate, label, { dryRun = false } = {}) {
  const runId = timestamp();
  const t0 = Date.now();

  logger.log(`导航到 ${label}: ${hotelUrl}`);
  await page.goto(hotelUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(300);

  await closeKnownPopups(page, logger);

  const pickerOpened = await openTimePicker(page, logger);
  if (!pickerOpened) {
    logger.log(`⚠️ ${label} 时间选择器未打开`);
    return { success: false, error: 'picker-failed', timeMs: Date.now() - t0 };
  }

  const dateLabel = formatTargetDateLabel(targetDate);
  logger.log(`选择: ${dateLabel} ${TARGET_TIME_TEXT}`);

  // Phase A: 点日期
  const dateClicked = await page.evaluate((label) => {
    function norm(v) { return String(v || '').replace(/\s+/g, '').trim(); }
    const el = Array.from(document.querySelectorAll('a,button,span,div,li,p,input'))
      .find(node => norm(node.innerText || node.value) === norm(label));
    if (el) { el.click(); return true; }
    return false;
  }, dateLabel);

  logger.log(`日期点击结果: ${dateClicked}`);
  if (!dateClicked) {
    logger.log(`⚠️ ${label} 目标日期 ${dateLabel} 不可选，回退下一级`);
    return { success: false, error: 'date-unavailable', errorText: `${dateLabel} 不可选`, timeMs: Date.now() - t0 };
  }

  // 给时段渲染留时间
  await page.waitForTimeout(500);

  // Phase B: 找任意可用时段 → 点确定选择
  const dtResult = await page.evaluate(() => {
    function norm(v) { return String(v || '').replace(/\s+/g, ' ').trim(); }
    function isVisible(node) {
      if (!node) return false;
      const s = window.getComputedStyle(node);
      const r = node.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    }
    function isDisabled(node) {
      return /disabled|sold|gray|grey|full|已满|disable/i.test(node.className || '') ||
             node.getAttribute('aria-disabled') === 'true';
    }

    // 读出当前可选的非禁用时段，优先 .time-table 内的
    const timeNodes = Array.from(document.querySelectorAll('.time-table, .time-table a, .time-table button, .time-table span, .time-table div'))
      .filter(n => isVisible(n) && !isDisabled(n) && /^\d{1,2}:\d{2}$/.test(norm(n.innerText)));

    if (!timeNodes.length) {
      return { time: false, timeText: null, availableCount: 0 };
    }

    // 按时间排序取最早时段（数字比较，避免 10:00 排在 6:00 前）
    timeNodes.sort((a, b) => {
      const ta = norm(a.innerText).split(':').map(Number);
      const tb = norm(b.innerText).split(':').map(Number);
      return (ta[0] * 60 + (ta[1] || 0)) - (tb[0] * 60 + (tb[1] || 0));
    });
    const timeEl = timeNodes[0];
    timeEl.click();

    const confirmEl = Array.from(document.querySelectorAll('input.btn-choose-time, .btn-choose-time, a, button, span, div'))
      .find(node => {
        const t = norm(node.innerText || node.value);
        return isVisible(node) && (t === '确定选择' || node.classList?.contains('btn-choose-time'));
      });
    if (confirmEl) confirmEl.click();

    return { time: true, timeText: norm(timeEl.innerText), availableCount: timeNodes.length };
  });

  logger.log(`时段选择结果: ${JSON.stringify(dtResult)}`);
  if (!dtResult.time) {
    logger.log(`⚠️ ${label} ${dateLabel} 无任何可用时段，回退下一级`);
    return { success: false, error: 'time-unavailable', errorText: `${dateLabel} 无可用时段`, timeMs: Date.now() - t0 };
  }

  // 点击预定
  logger.log('点击预定...');
  const booked = await page.evaluate(targetText => {
    const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
    const booking = document.querySelector('a.booking');
    if (booking) { booking.click(); return 'selector:a.booking'; }
    const btn = Array.from(document.querySelectorAll('a,button,span,div,input,p')).find(n => norm(n.innerText || n.value) === targetText);
    if (btn) { btn.click(); return `text:${targetText}`; }
    return 'not-found';
  }, '预定');

  const t1 = Date.now();
  logger.log(`⚡ 预定点击耗时: ${t1 - t0}ms`);

  // 等待页面响应
  await page.waitForTimeout(1000);

  let pageStatus = await page.evaluate(() => {
    const url = window.location.href;
    const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
    const body = document.body?.innerText || '';
    const allText = norm(body);
    return {
      url,
      isLoginPage: url.includes('/user/login'),
      isCreateOrder: url.includes('createOrder'),
      bodySnippet: allText.substring(0, 500),
      fullText: allText,
    };
  }).catch(() => ({ url: page.url(), isLoginPage: false, unknown: true, bodySnippet: '', fullText: '' }));

  // createOrder 跳转有时比 1 秒更慢；第一次检查可能仍是旧详情页/空 body。
  // 再等一次并重新读取，避免已经到“创建订单/提交订单”页却误判 unknown。
  if (!pageStatus.isCreateOrder && !String(pageStatus.fullText || '').includes('提交订单')) {
    await page.waitForURL(url => String(url).includes('createOrder'), { timeout: 3000 }).catch(() => null);
    await page.waitForTimeout(800);
    pageStatus = await page.evaluate(() => {
      const url = window.location.href;
      const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
      const body = document.body?.innerText || '';
      const allText = norm(body);
      return {
        url,
        isLoginPage: url.includes('/user/login'),
        isCreateOrder: url.includes('createOrder'),
        bodySnippet: allText.substring(0, 500),
        fullText: allText,
      };
    }).catch(() => pageStatus);
  }

  logger.log(`页面状态 URL: ${pageStatus.url}`);

  await saveScreenshot(page, runId, `grab-${label}`, logger);

  const fullText = pageStatus.fullText || '';
  const t2 = Date.now();

  // 检查是否有"提交订单"按钮 → 预定成功（时段可订）
  if (fullText.includes('提交订单')) {
    if (dryRun) {
      logger.log(`🅿️ [dry-run] ${label} 找到可订时段，已到“提交订单”页，按 dry-run 不点击提交`);
      await saveScreenshot(page, runId, `grab-${label}-dryrun-ready`, logger);
      return { success: true, dryRun: true, submitted: false, label, timeMs: t2 - t0 };
    }
    logger.log(`🎉 ${label} 预定成功！有提交订单按钮`);
    await closeKnownPopups(page, logger);
    await page.waitForTimeout(500);
    // 填写联系人姓名并点击真正绑定提交事件的 a.x_tjdd_btns。
    // 外层 div.anhz_bot 也显示“提交订单”，但没有绑定 order.create()，点它不会提交。
    const submitResult = await page.evaluate((contactName) => {
      const nameInput = document.querySelector('#username');
      if (nameInput && !nameInput.value) {
        nameInput.focus();
        nameInput.value = contactName;
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        nameInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const btn = document.querySelector('a.x_tjdd_btns');
      if (btn) { btn.click(); return { clicked: true, method: 'a.x_tjdd_btns', username: nameInput?.value || '' }; }
      if (window.order && typeof window.order.create === 'function') {
        window.order.create();
        return { clicked: true, method: 'order.create()', username: nameInput?.value || '' };
      }
      return { clicked: false, username: nameInput?.value || '' };
    }, CONTACT_NAME).catch(err => ({ clicked: false, error: err.message }));
    logger.log(`提交订单点击结果: ${JSON.stringify(submitResult)}`);
    await page.waitForURL(url => String(url).includes('/user/orders/detail'), { timeout: 8000 }).catch(() => null);
    await page.waitForTimeout(800);
    await saveScreenshot(page, runId, `grab-${label}-submitted`, logger);
    const finalUrl = page.url();
    const finalText = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').trim().substring(0, 500)).catch(() => '');
    const orderId = (finalUrl.match(/oid=([^&]+)/) || [])[1] || '';
    const submitted = Boolean(submitResult.clicked && (orderId || finalUrl.includes('/user/orders/detail')));
    return { success: true, submitted, orderId, label, timeMs: Date.now() - t0, finalUrl, finalText };
  }

  // 检查是否被踢回登录页
  if (pageStatus.isLoginPage) {
    logger.log(`⚠️ ${label} 被踢回登录页（登录态丢失）`);
    return { success: false, error: 'login-required', timeMs: t2 - t0 };
  }

  // 检查"未下场使用"错误（已知现象，不算 sold out）
  if (fullText.includes('未下场') || fullText.includes('请您使用后')) {
    logger.log(`⚠️ ${label}: 您还有未下场使用的订单`);
    return { success: false, error: 'existing-order', errorText: '您还有未下场使用的订单', timeMs: t2 - t0 };
  }

  // 检查 sold out 错误
  if (isSoldOutError(fullText)) {
    const errorMatch = fullText.match(/[^。！\n]*?(名额|已满|预约光|已结束|已约满|无名额|已售罄|已约完|预约已满|名额已用完|已预约完)[^。！\n]*/);
    const errorText = errorMatch ? errorMatch[0].trim() : '名额已满';
    logger.log(`❌ ${label}: ${errorText}`);
    return { success: false, error: 'sold-out', errorText, timeMs: t2 - t0 };
  }

  // 如果进入了 createOrder 页面但没有提交按钮，看看有什么提示
  if (pageStatus.isCreateOrder) {
    logger.log(`${label} 进入订单页但无提交按钮，页面内容: ${pageStatus.bodySnippet.substring(0, 200)}`);
    // 可能有弹窗需要关闭
    await closeKnownPopups(page, logger);
    await page.waitForTimeout(500);
    const afterPopup = await page.evaluate(() => {
      const body = document.body?.innerText || '';
      return body.includes('提交订单');
    }).catch(() => false);
    if (afterPopup) {
      if (dryRun) {
        logger.log(`🅿️ [dry-run] ${label} 弹窗后出现“提交订单”，按 dry-run 不点击提交`);
        return { success: true, dryRun: true, submitted: false, label, timeMs: Date.now() - t0 };
      }
      const submitResult = await page.evaluate((contactName) => {
        const nameInput = document.querySelector('#username');
        if (nameInput && !nameInput.value) {
          nameInput.focus();
          nameInput.value = contactName;
          nameInput.dispatchEvent(new Event('input', { bubbles: true }));
          nameInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const btn = document.querySelector('a.x_tjdd_btns');
        if (btn) { btn.click(); return { clicked: true, method: 'a.x_tjdd_btns', username: nameInput?.value || '' }; }
        if (window.order && typeof window.order.create === 'function') {
          window.order.create();
          return { clicked: true, method: 'order.create()', username: nameInput?.value || '' };
        }
        return { clicked: false, username: nameInput?.value || '' };
      }, CONTACT_NAME).catch(err => ({ clicked: false, error: err.message }));
      logger.log(`提交订单点击结果: ${JSON.stringify(submitResult)}`);
      await page.waitForURL(url => String(url).includes('/user/orders/detail'), { timeout: 8000 }).catch(() => null);
      await page.waitForTimeout(800);
      const finalUrl = page.url();
      const orderId = (finalUrl.match(/oid=([^&]+)/) || [])[1] || '';
      return { success: true, submitted: Boolean(submitResult.clicked && (orderId || finalUrl.includes('/user/orders/detail'))), orderId, label, timeMs: Date.now() - t0, finalUrl };
    }
    return { success: false, error: 'unknown-order-page', errorText: pageStatus.bodySnippet.substring(0, 200), timeMs: t2 - t0 };
  }

  // 其他情况
  logger.log(`${label} 结果未知: ${pageStatus.bodySnippet.substring(0, 200)}`);
  return { success: false, error: 'unknown', errorText: pageStatus.bodySnippet.substring(0, 200), timeMs: t2 - t0 };
}

// ── CDP → Chromium 切换 ──────────────────────────
// CDP Chrome 登录/验卡后，切换到 Playwright Chromium 执行预约
// 原因：CDP context 的 cookie 在跨域跳转后可能丢失，Chromium 更可靠
async function switchToChromium(context, logger, { isCDP = false } = {}) {
  if (!isCDP) {
    logger.log('非 CDP 连接，跳过 Chromium 切换');
    return null;
  }

  logger.log('检测到 CDP 连接，切换到 Playwright Chromium 执行预约...');

  // 优先使用 phoneLogin 后立即导出的 cookies（最完整），fallback 到 context.cookies()
  let venueCookies;
  const preJumpFile = path.join(STATE_DIR, 'pre-jump-cookies.json');
  if (fs.existsSync(preJumpFile)) {
    try {
      venueCookies = JSON.parse(fs.readFileSync(preJumpFile, 'utf8'));
      logger.log('使用 phoneLogin 后导出的 ' + venueCookies.length + ' 个 venue cookies');
    } catch { venueCookies = null; }
  }
  if (!venueCookies || venueCookies.length === 0) {
    try {
      await context.pages()[0]?.goto('https://gym.venue.com/', { waitUntil: 'domcontentloaded' });
      await new Promise(r => setTimeout(r, 1000));
    } catch {}
    const exported = await context.cookies();
    venueCookies = exported.filter(c => c.domain.includes('venue'));
    logger.log('从 context.cookies() 导出 ' + venueCookies.length + ' 个 venue cookies (fallback)');
  }
  venueCookies.forEach(c => logger.log('  ' + c.name + ' present=' + Boolean(c.value)));
  if (venueCookies.length === 0) {
    logger.log('⚠️ 无 venue cookies 可注入，切换可能无效');
  }

  const { launchVenueContext: launchFast } = require('./browser');
  const { context: fastCtx, page: fastPage } = await launchFast({ headless: false, forceChromium: true });
  await fastCtx.addCookies(venueCookies);
  logger.log('已将 cookies 注入 Chromium context');
  return { context: fastCtx, page: fastPage };
}

// ── 预约（含多级回退阶梯）──────────────────────────
// 按 buildAttemptPlan 生成的阶梯逐级尝试 (酒店 × 目标日期)。
// 命中(找到可订 7:00 并成功进入提交订单流程)即停。
// 非致命失败(date-unavailable/time-unavailable/sold-out/existing-order/unknown)→ 继续下一级。
// login-required → 直接中止(登录态丢了，回退无意义)。
async function doBookingWithFallback(page, logger, task, { fallbackPage, dryRun = false } = {}) {
  const plan = buildAttemptPlan(task);
  const label = TASK_LABELS[task] || task;

  logger.log(`═══════════════════════════════════════`);
  logger.log(`任务: ${label}   回退阶梯共 ${plan.length} 级${dryRun ? '   [dry-run]' : ''}`);
  plan.forEach((step, i) => {
    const d = nextWeekday(step.dow);
    logger.log(`  ${i + 1}. ${step.hotel.name} - ${step.note} ${formatTargetDateLabel(d)} ${TARGET_TIME_TEXT}`);
  });
  logger.log(`═══════════════════════════════════════`);

  const attempts = [];
  const runPage = fallbackPage || page; // 单 context 场景两者相同

  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    const date = nextWeekday(step.dow);
    const stepLabel = `${step.hotel.name}·${step.note}`;
    logger.log(`── 阶梯 ${i + 1}/${plan.length}: ${stepLabel} ${formatTargetDateLabel(date)} ${TARGET_TIME_TEXT} ──`);
    saveTaskState({ status: 'trying', phase: 'grab_ladder', step: i + 1, hotel: step.hotel.name, date: formatTargetDateLabel(date) });

    const r = await tryBook(runPage, logger, step.hotel.url, date, step.hotel.name, { dryRun });
    attempts.push({ step: i + 1, hotel: step.hotel.name, note: step.note, date: formatTargetDateLabel(date), ...r });

    if (r.success) {
      logger.log(`🎉 命中: ${stepLabel} ${formatTargetDateLabel(date)} ${TARGET_TIME_TEXT}${r.dryRun ? ' (dry-run, 未提交)' : r.submitted ? ' (已提交)' : ''}`);
      saveTaskState({ status: 'done', phase: 'grab_finished', hotel: step.hotel.name, date: formatTargetDateLabel(date), result: r, usedStep: i + 1, attempts });
      return { success: true, hotel: step.hotel.name, date: formatTargetDateLabel(date), note: step.note, dryRun: r.dryRun, submitted: r.submitted, usedStep: i + 1, attempts };
    }

    if (r.error === 'login-required') {
      logger.log(`❌ 登录态丢失，中止回退阶梯`);
      saveTaskState({ status: 'failed', phase: 'grab_login_lost', attempts });
      return { success: false, error: 'login-required', attempts };
    }

    logger.log(`  ⤷ ${stepLabel} 未命中 (${r.error}${r.errorText ? ': ' + r.errorText : ''})，继续下一级`);
    await sleep(600);
  }

  logger.log(`❌ 全部 ${plan.length} 级均未命中`);
  saveTaskState({ status: 'failed', phase: 'grab_all_failed', attempts });
  return { success: false, error: 'all-failed', attempts };
}

// ── 主流程 ─────────────────────────────────────────
async function main() {
  const opts = parseArgs();
  const runId = timestamp();
  const logger = createLogger(path.join(LOG_DIR, `${runId}-grab-v2.log`));

  const plan = buildAttemptPlan(opts.task);

  logger.log(`═══════════════════════════════════════`);
  logger.log(`Venue 预约脚本 v2 启动`);
  logger.log(`任务: ${TASK_LABELS[opts.task] || opts.task}   回退阶梯 ${plan.length} 级`);
  plan.forEach((step, i) => {
    logger.log(`  ${i + 1}. ${step.hotel.name} - ${step.note} ${formatTargetDateLabel(nextWeekday(step.dow))} ${TARGET_TIME_TEXT}`);
  });
  logger.log(`当前: ${humanTime()}${opts.dryRun ? '   [dry-run 只查不提交]' : ''}${opts.skipLogin ? '   [skip-login 复用登录态]' : ''}`);
  logger.log(`═══════════════════════════════════════`);

  // 清空上次运行残留（bookingResult/attempts 等），避免状态串台
  resetTaskStateForNewRun({ status: 'starting', phase: 'grab_v2_start' });

  // skip-login 模式：复用已登录的持久化 profile（如 venue-debug-manual），强制 Chromium，不走 CDP/短信
  const launchOpts = opts.skipLogin
    ? { headless: !opts.headed, forceChromium: true, profileDir: opts.reuseProfile ? path.resolve(opts.reuseProfile) : undefined }
    : { headless: !opts.headed };
  const { context, page, isCDP } = await launchVenueContext(launchOpts);

  let chromium = null;
  try {
    await injectHelper(page, logger);

    let primaryPage, fallbackPage;

    if (opts.skipLogin) {
      // 直接复用 profile 里的登录态，校验一下是否还有效
      logger.log('── skip-login: 复用持久化 profile 登录态 ──');
      await page.goto('https://gym.venue.com/', { waitUntil: 'domcontentloaded' }).catch(() => null);
      await page.waitForTimeout(500);
      if (page.url().includes('/user/login')) {
        throw new Error('skip-login 失败: 复用的 profile 登录态已失效，需要重新登录');
      }
      logger.log('✅ 复用登录态有效，当前 URL: ' + page.url());
      primaryPage = page;
      fallbackPage = page;
    } else {
      // Phase 1: 登录（CDP Chrome）
      logger.log('── Phase 1: 登录 ──');
      const activePage = await doLogin(context, page, logger);

      // Phase 2: 切换到 Chromium 做主酒店预定（CDP → Chromium cookie 转移）
      logger.log('── Phase 2: 切换到 Chromium ──');
      chromium = await switchToChromium(context, logger, { isCDP });
      if (chromium) {
        primaryPage = chromium.page;
        await injectHelper(primaryPage, logger);
        fallbackPage = activePage; // 回退用 CDP Chrome
      } else {
        primaryPage = activePage;
        fallbackPage = activePage;
      }
    }

    // Phase 3: 等待 9:00
    if (!opts.skipWait) {
      logger.log('── Phase 3: 等待 9:00 ──');
      logger.log('导航到首页保持会话...');
      await primaryPage.goto('https://gym.venue.com/', { waitUntil: 'domcontentloaded' }).catch(() => null);
      await waitUntilNineAM(logger);
    }

    // Phase 4: 预约（走多级回退阶梯）
    logger.log('── Phase 4: 预约 ──');
    const finalResult = await doBookingWithFallback(primaryPage, logger, opts.task, { fallbackPage, dryRun: opts.dryRun });

    logger.log('═══════════════════════════════════════');
    if (finalResult.success) {
      const tail = finalResult.dryRun ? ' (dry-run, 未提交)' : finalResult.submitted ? ' (已提交)' : '';
      logger.log(`🎉 预约成功: ${finalResult.hotel} ${finalResult.date} ${TARGET_TIME_TEXT}${tail}`);
    } else {
      logger.log(`❌ 预约失败: ${finalResult.error}`);
      if (finalResult.attempts) {
        finalResult.attempts.forEach(a => logger.log(`  阶梯${a.step} ${a.hotel}·${a.note} ${a.date}: ${a.success ? 'HIT' : a.error}`));
      }
    }
    logger.log('═══════════════════════════════════════');

    // 输出 JSON 结果（最后一行，方便解析）
    console.log(JSON.stringify(finalResult));

  } catch (err) {
    saveTaskState({ status: 'error', phase: 'grab_error', error: err.message });
    await dumpDebugArtifacts(page, runId, 'grab-v2-failure', logger).catch(() => null);
    logger.log('❌ 错误: ' + err.message);
    console.log(JSON.stringify({ success: false, error: err.message }));
    throw err;
  } finally {
    await context.close().catch(() => null);
    // 如果切换了 Chromium，也关闭它
    if (chromium) {
      await chromium.context.close().catch(() => null);
    }
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
