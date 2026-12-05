const fs = require('fs');
const path = require('path');
const { URLS, TEXT, HOTEL_NAME, TARGET_TIME_TEXT, SCREENSHOT_DIR, STATE_DIR, DEBUG_DIR, PHONE_NUMBER, CARD_SEGMENTS, TASK_STATE_FILE, LOGIN_IDLE_TIMEOUT_MS, SPEED } = require('./config');
const { ensureDir, getTargetBookingDate, formatTargetDateLabel, normalizeText, readJsonFile, writeJsonFile, humanTime } = require('./utils');
const { waitUntilNineAM } = require('./core/timing');

function getTaskState() {
  return readJsonFile(TASK_STATE_FILE, null);
}

function saveTaskState(patch) {
  const current = getTaskState() || {};
  const next = {
    ...current,
    ...patch,
    updatedAt: humanTime(),
  };
  writeJsonFile(TASK_STATE_FILE, next);
  return next;
}

function clearTaskState() {
  writeJsonFile(TASK_STATE_FILE, {
    status: 'idle',
    phase: 'idle',
    updatedAt: humanTime(),
  });
}

// 旧运行残留字段列表：新 run 开始时清空，避免上次 bookingResult/attempts 等串到本次
const STALE_RUN_FIELDS = [
  'bookingResult', 'result', 'hit', 'availability',
  'attempts', 'usedStep', 'attemptIndex', 'step',
  'date', 'hotel', 'targetDateLabel', 'targetDate',
  'entryResult', 'citySwitched', 'timePickerOpened',
  'dateTimeResult', 'fallbackHotel', 'sprintMode',
  'finalResult', 'note',
  'verifiedText', 'orderId', 'orderDetailUrl',
  'expiresAt', 'expiresAtHuman', 'promptUser', 'lastSmsCodeLength',
];

function resetTaskStateForNewRun(patch = {}) {
  const current = getTaskState() || {};
  const cleaned = { ...current };
  for (const key of STALE_RUN_FIELDS) {
    delete cleaned[key];
  }
  const next = {
    ...cleaned,
    ...patch,
    updatedAt: humanTime(),
  };
  writeJsonFile(TASK_STATE_FILE, next);
  return next;
}

function logWrap(logger, msg) {
  if (logger) logger.log(msg);
}

// 后台截图 promise 池：fire-and-forget 截图统一登记，收尾时 flushScreenshots 等待完成
const SCREENSHOT_PROMISES = [];

async function saveScreenshot(page, runId, name, logger) {
  ensureDir(SCREENSHOT_DIR);
  const file = path.join(SCREENSHOT_DIR, `${runId}-${name}.png`);
  try {
    // fire-and-forget：截图不阻塞预约订主流程（每张全页截图 ~0.6s，串行等待会拖慢提交链路）。
    // 返回的 promise 由调用方决定是否 await；saveScreenshotAsync 版本完全不等。
    const p = page.screenshot({ path: file, fullPage: true, timeout: 15000 })
      .then(() => { logWrap(logger, `截图已保存: ${file}`); return file; })
      .catch(err => { logWrap(logger, `截图保存失败(已忽略): ${err.message}`); return null; });
    SCREENSHOT_PROMISES.push(p);
    return p;
  } catch (err) {
    logWrap(logger, `截图保存失败(已忽略): ${err.message}`);
    return null;
  }
}

// 不阻塞主流程的截图：直接返回，不等待落盘（预约订关键路径用）
function saveScreenshotAsync(page, runId, name, logger) {
  saveScreenshot(page, runId, name, logger).catch(() => null);
  return null;
}

// 等待所有后台截图落盘（流程收尾时调用一次，避免进程退出截断）
async function flushScreenshots(logger) {
  const pending = SCREENSHOT_PROMISES.splice(0);
  if (!pending.length) return;
  await Promise.allSettled(pending);
  logWrap(logger, `已等待 ${pending.length} 张后台截图完成`);
}

async function dumpStorageState(context, logger) {
  ensureDir(STATE_DIR);
  const file = path.join(STATE_DIR, 'auth.json');
  await context.storageState({ path: file });
  logWrap(logger, `storageState 已更新: ${file}`);
}

async function dumpDebugArtifacts(page, runId, label, logger) {
  ensureDir(DEBUG_DIR);
  const base = path.join(DEBUG_DIR, `${runId}-${label}`);
  const urlFile = `${base}.url.txt`;
  const textFile = `${base}.body.txt`;
  const htmlFile = `${base}.html`;

  try {
    const url = page.url();
    const bodyText = await page.locator('body').innerText().catch(() => '');
    const html = await page.content().catch(() => '');

    fs.writeFileSync(urlFile, `${url}\n`, 'utf8');
    fs.writeFileSync(textFile, bodyText, 'utf8');
    fs.writeFileSync(htmlFile, html, 'utf8');
    logWrap(logger, `调试快照已保存: ${base}.*`);
  } catch (err) {
    logWrap(logger, `调试快照保存失败(已忽略): ${err.message}`);
  }
}

async function gotoList(page, logger) {
  logWrap(logger, `打开列表页: ${URLS.list}`);
  await page.goto(URLS.list, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => null);
}

async function gotoHome(page, logger) {
  logWrap(logger, `打开首页: ${URLS.home}`);
  await page.goto(URLS.home, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => null);
}

async function detectAuthState(page) {
  const url = page.url();
  const bodyText = await page.locator('body').innerText().catch(() => '');
  const normalized = normalizeText(bodyText);
  const isPartnerAuthHost = url.includes('vsra.offerpluscn.com');
  const isPartnerLoginPage = isPartnerAuthHost && (
    normalized.includes('登录-V享臻选') ||
    normalized.includes('登录 - V享臻选') ||
    normalized.includes('请输入手机号') ||
    normalized.includes('获取验证码') ||
    normalized.includes('后可重新发送') ||
    normalized.includes('V享臻选平台用户服务协议') ||
    normalized.includes('来自「服务方」的授权请求')
  );
  const isPartnerAuthorizationPage = isPartnerAuthHost && (normalized.includes('授权确认') || normalized.includes('同意授权'));
  const isLoginPage =
    url.includes('/user/login') ||
    isPartnerLoginPage ||
    normalized.includes('手机号验证') ||
    normalized.includes('请输入银行预留手机号') ||
    normalized.includes('验卡已失效');
  const isCardAuthPage = url.includes('vtravel.link2shops.com') || isPartnerAuthorizationPage || normalized.includes('同意并前往验证');
  const isErrorPage = url.includes('/index/showError');
  const hasBookingUi =
    normalized.includes(TEXT.selectBookingTime) ||
    normalized.includes('请选择预订时间') ||
    normalized.includes(TEXT.bookingButton) ||
    normalized.includes(TEXT.submitOrder) ||
    normalized.includes(HOTEL_NAME);

  return {
    url,
    isLoginPage,
    isCardAuthPage,
    isPartnerLoginPage,
    isPartnerAuthorizationPage,
    isErrorPage,
    hasBookingUi,
    bodyText,
  };
}

async function ensureLoggedIn(page, logger) {
  if (page.url() === 'about:blank') {
    await gotoHome(page, logger);
  }

  const initialState = await detectAuthState(page);
  if (initialState.isLoginPage || initialState.isCardAuthPage || initialState.isErrorPage) {
    logWrap(logger, `检测到当前仍处于登录/验卡链路中,当前 URL: ${initialState.url}`);
    return false;
  }

  logWrap(logger, `首页初检通过，进一步验证 booking 链路: ${URLS.item}`);
  await page.goto(URLS.item, { waitUntil: 'domcontentloaded' }).catch(() => null);
  await page.waitForLoadState('networkidle').catch(() => null);
  const bookingState = await detectAuthState(page);

  if (!bookingState.isLoginPage && !bookingState.isCardAuthPage && !bookingState.isErrorPage && bookingState.hasBookingUi) {
    logWrap(logger, '登录态检查通过：booking 链路可达。');
    return true;
  }

  logWrap(logger, `booking 链路校验失败:${JSON.stringify({ url: bookingState.url, isLoginPage: bookingState.isLoginPage, isCardAuthPage: bookingState.isCardAuthPage, isErrorPage: bookingState.isErrorPage, hasBookingUi: bookingState.hasBookingUi })}`);
  // 2026-09-19：vsra/process 落在 loading 转圈页（SPA 跳转未完成）≠ 登录失效，
  // 给 8s 让跳转走完再判；避免在加载中途误判进登录分支。
  if (String(bookingState.url).includes('/vsra/process')) {
    // 2026-11-16 修复：8s 单次等待改为 2s 轮询、最长 ~20s。vsra/process 是 SSO 慢跳转，
    // 单次 8s 在跳转偏慢时会误判会话失效（今日实况：会话有效却被带进 openLogin，在加载壳上找不到手机号）。
    const pollStart = Date.now();
    while (Date.now() - pollStart < 20000) {
      await page.waitForTimeout(2000).catch(() => null);
      const recheck = await detectAuthState(page).catch(() => null);
      if (recheck && recheck.hasBookingUi) {
        logWrap(logger, `vsra/process ${Math.round((Date.now() - pollStart) / 1000)}s 内加载出 booking UI，视为会话有效`);
        return true;
      }
    }
    logWrap(logger, 'vsra/process 20s 轮询仍未落地 booking UI，判定会话失效');
  }
  return false;
}

async function waitForLoginLanding(page, logger) {
  // 2026-11-16 修复：登录页会经 gym→wellness(/vsra/process)→最终落地（登录表单或酒店详情页）的
  // 302 跳转链。原 waitForURL 匹配 /vsra/ 太早（跳转中途就停），导致在加载壳上找不到手机号输入框。
  // 改为轮询：等「手机号输入框」或「酒店详情页(hasBookingUi)」真正出现，最长 ~20s。
  // 返回值：'booking-ui'（会话有效，跳过登录表单）/ 'login-form'（正常登录表单）/ 'partner-auth'（V享臻选授权页）/ null（超时）
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const state = await detectAuthState(page).catch(() => null);
    if (state) {
      if (state.hasBookingUi) {
        logWrap(logger, '登录落地：酒店详情页（会话有效，跳过登录表单）');
        return 'booking-ui';
      }
      if (state.isPartnerLoginPage) {
        logWrap(logger, '登录落地：V享臻选登录/授权页');
        return 'partner-auth';
      }
    }
    const phoneCount = await page
      .locator('input[placeholder*="手机号"], input[type="tel"]')
      .count()
      .catch(() => 0);
    if (phoneCount > 0) {
      logWrap(logger, '登录落地：手机号输入框已渲染');
      return 'login-form';
    }
    await page.waitForTimeout(1500).catch(() => null);
  }
  return null;
}

async function openLogin(page, logger) {
  logWrap(logger, `打开登录页: ${URLS.login}`);
  // 2026-09-19 修复：登录页会经 gym→wellness 302 跳转，原 domcontentloaded 单次等待
  // 在跳转中途会被取消（net::ERR_ABORTED，见 debug/20260919-090605）。改为等待最终
  // 落地（login 页或授权页）+ 有限重试，任何一次 goto 失败都重试而不是直接抛错。
  // 返回 waitForLoginLanding 的状态：'booking-ui' | 'login-form' | 'partner-auth'
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await page.goto(URLS.login, { waitUntil: 'commit' });
      const landed = await waitForLoginLanding(page, logger);
      if (landed) {
        logWrap(logger, `登录页打开成功(尝试${attempt}): ${page.url()}`);
        return landed;
      }
      logWrap(logger, `登录页等待落地超时(尝试${attempt}/3): ${page.url()}，重试`);
    } catch (e) {
      logWrap(logger, `登录页打开失败(尝试${attempt}/3): ${String(e && e.message).slice(0, 160)}`);
      if (attempt === 3) throw e;
    }
    await page.waitForTimeout(1500 * attempt).catch(() => null);
  }
  throw new Error('登录页打开失败：三次尝试均未能落地到登录表单或详情页。');
}

async function clickIfTextVisible(page, text, logger, exact = true) {
  const locator = page.getByText(text, { exact });
  const count = await locator.count().catch(() => 0);
  if (count > 0) {
    const first = locator.first();
    if (await first.isVisible().catch(() => false)) {
      await first.click().catch(() => null);
      logWrap(logger, `点击文案按钮: ${text}`);
      return true;
    }
  }
  return false;
}

async function clickByTextViaDom(page, text) {
  return page
    .evaluate(targetText => {
      const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
      const nodes = Array.from(document.querySelectorAll('a,button,span,div,p,li,label,input'));
      const node = nodes.find(n => normalize(n.innerText || n.value) === targetText);
      if (node) {
        node.click();
        return true;
      }
      return false;
    }, text)
    .catch(() => false);
}

async function clickTextSmart(page, text, logger, { exact = true } = {}) {
  if (await clickIfTextVisible(page, text, logger, exact)) return true;
  const clicked = await clickByTextViaDom(page, text);
  if (clicked) {
    logWrap(logger, `通过 DOM 文本匹配点击: ${text}`);
    return true;
  }
  return false;
}

async function closeKnownPopups(page, logger, { maxRounds = 4, settleMs = 500 } = {}) {
  for (let i = 0; i < maxRounds; i += 1) {
    let closed = false;

    // 1) 优先精确点击“知道了”按钮（真实用户路径）
    const knowSelectors = [
      'text=知道了',
      'button:has-text("知道了")',
      'span:has-text("知道了")',
      'div:has-text("知道了")',
    ];
    for (const sel of knowSelectors) {
      const locator = page.locator(sel);
      if ((await locator.count().catch(() => 0)) > 0) {
        const btn = locator.first();
        const visible = await btn.isVisible().catch(() => false);
        if (visible) {
          await btn.click({ timeout: 2000 }).catch(() => null);
          logWrap(logger, `已点击弹窗按钮: 知道了 (${sel})`);
          closed = true;
          break;
        }
      }
    }

    // 2) 如果按钮没点掉，尝试点击弹窗外部区域
    if (!closed) {
      const outsideClicked = await page.evaluate(() => {
        const modal = Array.from(document.querySelectorAll('div,section')).find(el => {
          const text = String(el.innerText || '').trim();
          return text.includes('知道了') && text.includes('按摩池维护');
        });
        if (!modal) return false;
        const rect = modal.getBoundingClientRect();
        const x = Math.max(10, rect.left - 20);
        const y = Math.max(10, rect.top - 20);
        const target = document.elementFromPoint(x, y);
        if (target) {
          target.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
          return true;
        }
        return false;
      }).catch(() => false);
      if (outsideClicked) {
        logWrap(logger, '已尝试点击弹窗外区域关闭弹窗');
        closed = true;
      }
    }

    // 3) 等待弹窗/遮罩真正消失
    if (closed) {
      await page.waitForTimeout(settleMs);
      const stillVisible = await page.evaluate(() => {
        return Array.from(document.querySelectorAll('button, span, div')).some(el => {
          const text = String(el.textContent || '').trim();
          if (!/知道了|按摩池维护/.test(text)) return false;
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && el.offsetWidth > 0 && el.offsetHeight > 0;
        });
      }).catch(() => false);
      if (!stillVisible) {
        logWrap(logger, '弹窗已确认关闭');
        return true;
      }
      logWrap(logger, '弹窗似乎仍存在，继续尝试关闭');
      continue;
    }

    break;
  }
  return false;
}

async function clickHotel(page, logger) {
  // 先等页面加载稳定
  await page.waitForLoadState('domcontentloaded').catch(() => null);
  await page.waitForTimeout(1500);

  // 精确匹配酒店名称的叶子节点，避免点到大容器
  const clicked = await page.evaluate((targetText) => {
    const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
    const allNodes = Array.from(document.querySelectorAll('a,button,span,div,p,li,h1,h2,h3,h4'));

    // 第一轮：精确匹配完整文本
    let node = allNodes.find(n => {
      const text = normalize(n.innerText || n.textContent || '');
      return text === targetText;
    });

    // 第二轮：找文本以酒店名开头且长度接近的（可能后面有价格等信息）
    if (!node) {
      node = allNodes.find(n => {
        const text = normalize(n.innerText || n.textContent || '');
        return text.startsWith(targetText) && text.length < targetText.length + 30;
      });
    }

    // 第三轮：includes 但要求文本长度不能太长（排除大容器）
    if (!node) {
      node = allNodes.find(n => {
        const text = normalize(n.innerText || n.textContent || '');
        return text.includes(targetText) && text.length < targetText.length * 2;
      });
    }

    if (node) {
      node.click();
      return { clicked: true, text: normalize(node.innerText).substring(0, 80), tag: node.tagName, textLength: normalize(node.innerText).length };
    }
    return { clicked: false };
  }, HOTEL_NAME);

  if (clicked.clicked) {
    logWrap(logger, `已点击酒店: ${JSON.stringify(clicked)}`);
    await page.waitForTimeout(2000);
    return true;
  }

  logWrap(logger, `未找到酒店: ${HOTEL_NAME}`);
  const bodyText = await page.locator('body').innerText().catch(() => '');
  logWrap(logger, `当前页面文本(前500字): ${bodyText.substring(0, 500)}`);
  return false;
}

async function enterBookingFromHome(page, logger) {
  await gotoHome(page, logger);
  await closeKnownPopups(page, logger);
  const packageClicked = await clickTextSmart(page, TEXT.packageName, logger, { exact: false });
  if (!packageClicked) {
    logWrap(logger, `首页未直接命中权益文案,回退到列表页: ${URLS.list}`);
    await gotoList(page, logger);
    return { packageClicked: false, reserveClicked: false, fellBackToList: true };
  }

  await page.waitForTimeout(800);
  const reserveClicked = await clickTextSmart(page, TEXT.reserveNow, logger, { exact: false });
  logWrap(logger, `进入权益预约结果: ${JSON.stringify({ packageClicked, reserveClicked })}`);
  return { packageClicked, reserveClicked, fellBackToList: false };
}

async function switchCityToShanghai(page, logger) {
  await page.waitForTimeout(1000);

  // 先检查当前 URL 是否已经包含上海
  const currentUrl = page.url();
  if (currentUrl.includes('city=321') || currentUrl.includes('city_name=%E4%B8%8A%E6%B5%B7') || currentUrl.includes('city_name=上海')) {
    logWrap(logger, `当前已在上海,跳过城市切换。URL: ${currentUrl}`);
    return true;
  }

  // 检查页面上是否有"北京"城市标识(说明当前不在上海)
  const hasBeijing = await page.evaluate(() => {
    const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
    const nodes = Array.from(document.querySelectorAll('a,button,span,div,p,li'));
    return nodes.some(n => {
      const text = normalize(n.innerText || n.textContent || '');
      return text === '北京' || text === '当前城市：北京';
    });
  }).catch(() => false);

  if (!hasBeijing) {
    logWrap(logger, '未检测到"北京"城市标识,可能已经在上海,跳过城市切换。');
    return true;
  }

  let opened = await clickTextSmart(page, TEXT.cityBeijing, logger, { exact: false });
  if (!opened) {
    opened = await page
      .evaluate(() => {
        const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
        const candidates = Array.from(document.querySelectorAll('a,button,span,div,p,li'));
        const node = candidates.find(item => {
          const text = normalize(item.innerText);
          return text === '北京' || text.includes('城市选择') || text.includes('当前城市');
        });
        if (!node) return false;
        node.click();
        return true;
      })
      .catch(() => false);
  }

  await page.waitForTimeout(600);
  const selected = await clickTextSmart(page, TEXT.cityShanghai, logger, { exact: false });
  logWrap(logger, `切换城市结果: ${JSON.stringify({ opened, selected })}`);
  return selected;
}

async function openTimePicker(page, logger, { openWaitMs = SPEED.pickerOpenWaitMs, fallbackWaitMs = SPEED.pickerOpenWaitMs } = {}) {
  // 先尝试点击内部文本触发器
  const triggers = [
    '.strip_txt',       // "请选择预订时间" 文本
    '.date',            // li.date
    '#doc-select-1 p',  // 任何 p 元素
    '#doc-select-1',    // 整个容器
  ];
  for (const sel of triggers) {
    const locator = page.locator(sel);
    if ((await locator.count().catch(() => 0)) > 0) {
      await locator.first().click({ timeout: 3000 }).catch(() => null);
      logWrap(logger, `已点击时间选择器 ${sel}`);
      // 条件等待：时间表格一出现立即返回，替代原先固定 1500ms 干等
      const opened = await page
        .waitForFunction(() => {
          const timeTable = document.querySelector('.time-choose-table, .time-table');
          if (!timeTable) return false;
          const style = window.getComputedStyle(timeTable);
          return style.display !== 'none' && style.visibility !== 'hidden' && timeTable.offsetWidth > 0;
        }, null, { timeout: Math.max(openWaitMs, 1000), polling: 50 })
        .then(() => true)
        .catch(() => false);
      if (opened) {
        logWrap(logger, '时间选择弹窗已打开');
        return true;
      }
      logWrap(logger, `${sel} 点击后弹窗未打开，尝试下一个选择器`);
    }
  }

  const clicked = await clickTextSmart(page, TEXT.selectBookingTime, logger);
  logWrap(logger, `时间选择器点击结果: ${clicked}`);
  if (clicked) {
    await page
      .waitForFunction(() => {
        const timeTable = document.querySelector('.time-choose-table, .time-table');
        if (!timeTable) return false;
        const style = window.getComputedStyle(timeTable);
        return style.display !== 'none' && style.visibility !== 'hidden' && timeTable.offsetWidth > 0;
      }, null, { timeout: Math.max(fallbackWaitMs, 1000), polling: 50 })
      .then(() => { logWrap(logger, '时间选择弹窗已打开'); return true; })
      .catch(() => false);
  }
  return clicked;
}

async function pickDateAndTime(page, logger, explicitTargetDate, { targetTime = TARGET_TIME_TEXT, preWaitMs = 200 } = {}) {
  const targetDate = explicitTargetDate || getTargetBookingDate();
  const label = formatTargetDateLabel(targetDate);
  logWrap(logger, `目标日期: ${label}`);

  await page.waitForTimeout(preWaitMs);

  const clicked = await page.evaluate(({ label, targetTime }) => {
    function normalize(value) {
      return String(value || '').replace(/\s+/g, ' ').trim();
    }

    function normalizeCompact(value) {
      return String(value || '').replace(/\s+/g, '');
    }

    function isVisible(node) {
      if (!node) return false;
      const style = window.getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    }

    function scrollIntoView(node) {
      if (!node) return;
      node.scrollIntoView({ block: 'center', inline: 'center' });
    }

    function allNodes() {
      return Array.from(document.querySelectorAll('a,button,span,div,li,p,input,label'));
    }

    // 调试：列出所有包含"月"和"日"的元素文本
    const dateCandidates = allNodes().filter(n => /\d+月\d+日/.test(n.innerText || '')).map(n => ({
      text: normalizeCompact(n.innerText),
      visible: isVisible(n),
      tag: n.tagName
    }));
    window.__dateDebug = dateCandidates;

    function findDateNode(text) {
      const norm = normalizeCompact(text);
      // 先精确匹配
      let candidate = allNodes().find(node => normalizeCompact(node.innerText || node.value || '') === norm);
      if (!candidate) {
        // 降级：只匹配月日部分（去掉星期X前缀）
        const mdMatch = norm.match(/(\d{2}月\d{2}日)/);
        if (mdMatch) {
          candidate = allNodes().find(node => {
            const t = normalizeCompact(node.innerText || '');
            return t.includes(mdMatch[1]) && t.length <= 20;
          });
        }
      }
      if (!candidate) return null;
      if (!isVisible(candidate)) scrollIntoView(candidate);
      return candidate;
    }

    function findTimeNode(text) {
      const norm = normalize(text);
      const exactTimeTables = Array.from(document.querySelectorAll('.time-table')).filter(isVisible);

      let node = exactTimeTables.find(node => normalize(node.innerText || node.value || '') === norm);
      if (node) return node;

      const nodes = allNodes().filter(isVisible);
      node = nodes.find(node => {
        const t = normalize(node.innerText || node.value || '');
        return t === norm && t.length <= norm.length + 2;
      });
      if (node) return node;

      node = exactTimeTables.find(node => normalize(node.innerText || node.value || '').startsWith(norm));
      if (node) return node;

      node = nodes.find(node => {
        const t = normalize(node.innerText || node.value || '');
        return t.startsWith(norm) && t.length <= norm.length + 6;
      });
      return node || null;
    }

    function clickNode(node) {
      if (!node) return false;
      node.click();
      return true;
    }

    const result = { date: false, time: false, confirm: false, timeText: '', dateDebug: window.__dateDebug };
    const dateEl = findDateNode(label);
    if (dateEl) {
      scrollIntoView(dateEl);
      clickNode(dateEl);
      result.date = true;
    }
    return result;
  }, { label, targetTime });

  // After clicking a date, the site clears and asynchronously reloads the time
  // grid via AJAX. The original code tried to find the time node synchronously
  // in the same evaluate, when .time-table was still empty → time:false.
  // Wait for the grid to re-render before picking a time slot.
  if (clicked.date) {
    await page.waitForFunction(
      () => document.querySelectorAll('.time-table').length > 0,
      null,
      { timeout: 5000 }
    ).catch(() => null);
    await page.waitForTimeout(300);
  }

  const timeResult = await page.evaluate(({ targetTime, dateDebug }) => {
    function normalize(value) {
      return String(value || '').replace(/\s+/g, ' ').trim();
    }
    function isVisible(node) {
      if (!node) return false;
      const style = window.getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    }
    function scrollIntoView(node) {
      if (!node) return;
      node.scrollIntoView({ block: 'center', inline: 'center' });
    }
    function allNodes() {
      return Array.from(document.querySelectorAll('a,button,span,div,li,p,input,label'));
    }
    function findTimeNode(text) {
      const norm = normalize(text);
      const exactTimeTables = Array.from(document.querySelectorAll('.time-table')).filter(isVisible);

      let node = exactTimeTables.find(node => normalize(node.innerText || node.value || '') === norm);
      if (node) return node;

      const nodes = allNodes().filter(isVisible);
      node = nodes.find(node => {
        const t = normalize(node.innerText || node.value || '');
        return t === norm && t.length <= norm.length + 2;
      });
      if (node) return node;

      node = exactTimeTables.find(node => normalize(node.innerText || node.value || '').startsWith(norm));
      if (node) return node;

      node = nodes.find(node => {
        const t = normalize(node.innerText || node.value || '');
        return t.startsWith(norm) && t.length <= norm.length + 6;
      });
      return node || null;
    }
    function clickNode(node) {
      if (!node) return false;
      node.click();
      return true;
    }

    const result = { time: false, confirm: false, timeText: '' };

    const timeEl = findTimeNode(targetTime);
    if (timeEl) {
      scrollIntoView(timeEl);
      result.timeText = normalize(timeEl.innerText || timeEl.value || '');
      clickNode(timeEl);
      result.time = true;
    }

    const confirmEl = Array.from(document.querySelectorAll('input.btn-choose-time, .btn-choose-time, input, button, a, span, div'))
      .find(node => {
        const t = normalize(node.innerText || node.value || '');
        return isVisible(node) && (t === '确定选择' || node.classList?.contains('btn-choose-time'));
      });
    if (confirmEl) {
      scrollIntoView(confirmEl);
      clickNode(confirmEl);
      result.confirm = true;
    }
    return result;
  }, { targetTime, dateDebug: clicked.dateDebug });

  clicked.time = timeResult.time;
  clicked.confirm = timeResult.confirm;
  clicked.timeText = timeResult.timeText;

  logWrap(logger, `日期时间选择结果: ${JSON.stringify(clicked)}`);
  return clicked;
}

async function clickBookingFlow(page, logger, {
  bookingWaitMs = 0, // 已废弃：保留参数兼容旧调用，实际改为 waitForURL 条件等待
  navTimeoutMs = SPEED.bookingNavTimeoutMs,
  submitAppearTimeoutMs = SPEED.submitAppearTimeoutMs,
  submitSettleMs = SPEED.popupSettleMs,
  submitWaitMs = 1000,
  errorWaitMs = 3000,
  postSubmitWaitMs = 4000,
  terminalWaitMs = 6000,
  hotelName = HOTEL_NAME,
  targetDateLabel = '',
  targetTime = TARGET_TIME_TEXT,
  dryRun = false, // 【2026-09-12】dry-run：走到 createOrder 页并确认提交按钮出现即停，绝不点击提交
} = {}) {
  // 点击"预定"
  const booked = await page.evaluate(targetText => {
    const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
    const booking = document.querySelector('a.booking');
    if (booking) {
      booking.click();
      return 'selector:a.booking';
    }
    const nodes = Array.from(document.querySelectorAll('a,button,span,div,input,p'));
    const btn = nodes.find(node => normalize(node.innerText || node.value) === targetText);
    if (btn) {
      btn.click();
      return `text:${targetText}`;
    }
    return 'not-found';
  }, TEXT.bookingButton);

  logWrap(logger, `预定点击结果: ${booked}`);

  // 等待页面响应：优先条件等待 createOrder URL 出现（毫秒级响应），替代原先固定 1000ms 干等。
  // 超时（含未跳转/被弹窗拦截）再落入下方 evaluate 状态检查兜底，兼容错误弹窗与登录页重定向。
  const navStart = Date.now();
  const navOk = await page
    .waitForURL(url => String(url).includes('createOrder'), { timeout: navTimeoutMs })
    .then(() => true)
    .catch(() => false);
  if (navOk) {
    logWrap(logger, `已进入 createOrder 页（等待 ${Date.now() - navStart}ms）`);
  } else {
    // 也可能原地弹错误窗（未跳转），给一次极短的 DOM 稳定等待后由下方 evaluate 判定
    logWrap(logger, `createOrder 跳转在 ${navTimeoutMs}ms 内未出现，进入兜底状态检查`);
    if (bookingWaitMs > 0) await page.waitForTimeout(bookingWaitMs);
  }

  // 检查当前页面状态：是否出现错误信息、是否被踢回登录页、是否在订单页
  // 如果 URL 含 createOrder，重试检测最多 3 次（页面可能正在跳转，DOM 不稳定）
  const readPageStatus = () => page.evaluate(() => {
    const url = window.location.href;
    const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
    const body = document.body?.innerText || '';
    const normalizedBody = normalize(body);

    // 检测错误弹窗
    const errorNode = Array.from(document.querySelectorAll('a,button,span,div,p,li')).find(node => {
      const text = normalize(node.innerText || '');
      return text.includes('未下场') || text.includes('未使用') || text.includes('请您使用后');
    });
    const errorText = errorNode ? normalize(errorNode.innerText) : null;

    // 检测提交订单按钮
    const submitNode = Array.from(document.querySelectorAll('a,button,span,div,input,p')).find(node => {
      const text = normalize(node.innerText || node.value || '');
      return text.includes('提交订单');
    });

    return {
      url,
      isLoginPage: url.includes('/user/login'),
      isCreateOrder: url.includes('createOrder'),
      errorText,
      hasSubmitButton: !!submitNode,
      bodySnippet: normalizedBody.substring(0, 300),
    };
  }).catch(() => null);
  let pageStatus = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    pageStatus = await readPageStatus();

    if (pageStatus) break;
    // evaluate 失败（页面正在跳转），等待后重试
    await page.waitForTimeout(1000);
  }

  // 如果所有重试都失败，用兜底值
  if (!pageStatus) {
    pageStatus = { url: page.url(), isLoginPage: false, unknown: true, errorText: null, hasSubmitButton: false };
  }

  // 额外检查：如果 URL 明确含 createOrder 但 hasSubmitButton 为 false，
  // 再用独立的选择器条件等待一次（防止 DOM 查询失败导致漏提交）
  if (pageStatus.isCreateOrder && !pageStatus.hasSubmitButton && !pageStatus.unknown) {
    // 条件等待：提交按钮一出现立即继续。同时与"限额/约满"失败标记赛跑——
    // 命中失败标记立即提前退出（2026-12-05 修复：waitForFunction 此前把 options
    // 误传为 arg，timeout 未生效落入 Playwright 默认 30s，限额场景每次尝试
    // 白等 30s 拖垮整个梯队）
    const LIMIT_PATTERN = /已达最大限额|名额已满|已约满|暂无可预约/;
    const raced = await Promise.race([
      page
        .waitForFunction(() => {
          const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
          return Array.from(document.querySelectorAll('a,button,span,div,input,p'))
            .some(node => normalize(node.innerText || node.value || '').includes('提交订单'));
        }, null, { timeout: submitAppearTimeoutMs, polling: 100 })
        .then(() => ({ kind: 'submit' }))
        .catch(() => ({ kind: 'timeout' })),
      page
        .waitForFunction(pattern => new RegExp(pattern).test(document.body?.innerText || ''),
          LIMIT_PATTERN.source, { timeout: submitAppearTimeoutMs, polling: 200 })
        .then(() => ({ kind: 'limit' }))
        .catch(() => ({ kind: 'timeout' })),
    ]);
    if (raced.kind === 'submit') {
      pageStatus.hasSubmitButton = true;
      logWrap(logger, '提交订单按钮在条件等待中被发现');
    } else {
      // 超时或命中失败标记：重读一次页面状态，供下方限额/登录页归类使用
      const refreshed = await readPageStatus();
      if (refreshed) pageStatus = refreshed;
      if (raced.kind === 'limit') {
        logWrap(logger, '等待期间命中限额/约满标记，提前结束本次等待');
      }
    }
  }

  logWrap(logger, `预定后页面状态: ${JSON.stringify(pageStatus)}`);

  // 如果被踢回登录页，记录为已知现象
  let errorPopup = pageStatus.errorText;
  if (pageStatus.isLoginPage) {
    logWrap(logger, '预定后被重定向回登录页(可能是未用订单导致,或登录态丢失)。');
    errorPopup = errorPopup || '被重定向回登录页';
  }

  // 【2026-09-12 修复】createOrder 页提示"此酒店当日已达最大限额"时页面显示
  // "温馨提示 此酒店当日已达最大限额，请更换酒店或日期 跳转中..."且无提交按钮，
  // 最终被弹回酒店详情页。此前该分支既无提交按钮也无 errorText，静默落入
  // "booked=selector:a.booking submitted=false" 不可归类失败。现显式归类为
  // "酒店当日满"，供上层跳过该酒店当日剩余日期。
  if (pageStatus.isCreateOrder && !pageStatus.hasSubmitButton &&
      /已达最大限额|名额已满|已约满/.test(pageStatus.bodySnippet || '')) {
    const maxLimitText = (pageStatus.bodySnippet.match(/[^。！\n]*(已达最大限额|名额已满|已约满)[^。！\n]*/) || ['此酒店当日已达最大限额'])[0].trim();
    logWrap(logger, `检测到酒店当日满(限额类提示): ${maxLimitText}`);
    errorPopup = `酒店当日满:${maxLimitText}`;
  }

  // 如果有提交订单按钮，点击它
  let submitted = false;
  let processingConfirmed = false;
  // 【2026-09-12】dry-run：到达订单页且提交按钮已出现即视为链路验证通过，停止（不消耗权益次数）
  if (dryRun) {
    if (pageStatus.hasSubmitButton) {
      logWrap(logger, '🅿️ [dry-run] createOrder 页渲染正常（提交按钮已出现），按要求不点击提交');
    } else {
      logWrap(logger, '🅿️ [dry-run] createOrder 页未见提交按钮（可能当日满/被弹回）');
    }
    return {
      booked, submitted: false, verified: false,
      errorPopup: errorPopup, dryRun: true,
      finalUrl: pageStatus.url,
    };
  }
  if (pageStatus.hasSubmitButton) {
    // 仅在弹窗实际出现并被关闭时才等待 settle；无弹窗时 closeKnownPopups 直接返回，不再固定 500ms
    const popupClosed = await closeKnownPopups(page, logger, { settleMs: submitSettleMs });
    if (popupClosed) {
      logWrap(logger, '提交前弹窗已处理，等待短暂 settle');
      await page.waitForTimeout(submitSettleMs);
    }
    submitted = await clickTextSmart(page, TEXT.submitOrder, logger);
    logWrap(logger, `提交订单点击结果: ${submitted}`);
    await page.waitForTimeout(Math.max(submitWaitMs, postSubmitWaitMs));

    const processingText = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').trim()).catch(() => '');
    if (processingText.includes('订单处理中') && processingText.includes('请勿重复操作')) {
      const confirmSelectors = [
        'button:text-is("确定")',
        'input[type="button"][value="确定"]',
        'input[type="submit"][value="确定"]',
        'a:text-is("确定")',
        '[role="button"]:text-is("确定")',
      ];
      for (const selector of confirmSelectors) {
        const button = page.locator(selector).first();
        if ((await button.count().catch(() => 0)) &&
            await button.isVisible().catch(() => false) &&
            await button.isEnabled().catch(() => false)) {
          try {
            await button.click({ timeout: 2000 });
            processingConfirmed = true;
            break;
          } catch (_) {
            // Try the next selector/fallback. A rejected click is not confirmation.
          }
        }
      }
      if (!processingConfirmed) {
        const actionable = page.locator('button,input[type="button"],input[type="submit"],a,[role="button"]');
        const count = await actionable.count().catch(() => 0);
        for (let index = 0; index < count; index++) {
          const candidate = actionable.nth(index);
          const text = await candidate.evaluate(node => String(node.innerText || node.value || '').replace(/\s+/g, ' ').trim()).catch(() => '');
          if (text !== '确定' ||
              !await candidate.isVisible().catch(() => false) ||
              !await candidate.isEnabled().catch(() => false)) continue;
          try {
            await candidate.click({ timeout: 2000 });
            processingConfirmed = true;
            break;
          } catch (_) {
            // A rejected click is not confirmation.
          }
        }
      }
      logWrap(logger, `订单处理中弹窗确认结果: ${processingConfirmed}`);
    }

    await page.waitForURL(url => !String(url).includes('createOrder'), { timeout: terminalWaitMs }).catch(() => null);
    await page.waitForTimeout(300);
  } else if (errorPopup) {
    logWrap(logger, `检测到订单错误(已知现象,不作为 blocking failure): ${errorPopup}`);
    // 错误页几秒后会自动跳转，等待跳转完成
    await page.waitForTimeout(errorWaitMs);
  }

  // 截图记录最终状态
  let finalUrl = page.url();
  const detailPage = await page.evaluate(() => {
    const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
    const links = Array.from(document.querySelectorAll('a[href]')).map(anchor => ({
      text: normalize(anchor.innerText || anchor.textContent || ''),
      href: anchor.href || anchor.getAttribute('href') || '',
    }));
    return { text: normalize(document.body?.innerText || ''), links };
  }).catch(() => ({ text: '', links: [] }));
  let finalText = detailPage.text;
  if (!errorPopup && (finalText.includes('未下场') || finalText.includes('请您使用后'))) {
    errorPopup = finalText;
  }

  const normalizedDate = String(targetDateLabel || '').replace(/[年月日./]/g, '-').replace(/-+/g, '-');
  const compactDate = String(targetDateLabel || '').replace(/\D/g, '');
  const matchesTarget = (text, { requireTime = true } = {}) => {
    const normalized = String(text || '').replace(/\s+/g, ' ');
    const hotelMatches = !hotelName || normalized.includes(hotelName);
    const dateMatches = !targetDateLabel || normalized.includes(targetDateLabel) ||
      (normalizedDate && normalized.includes(normalizedDate)) ||
      (compactDate && normalized.replace(/\D/g, '').includes(compactDate));
    const timeParts = String(targetTime || '').match(/^(\d{1,2}):(\d{2})$/);
    const timeVariants = timeParts ? [`${Number(timeParts[1])}:${timeParts[2]}`, `${String(Number(timeParts[1])).padStart(2, '0')}:${timeParts[2]}`] : [targetTime];
    const timeMatches = !requireTime || !targetTime || timeVariants.some(value => normalized.includes(value));
    return hotelMatches && dateMatches && timeMatches;
  };

  const hasUsableStatus = text => /(预订成功|待使用|待核销|已确认)/.test(String(text || '')) &&
    !/(已取消|取消成功|预订失败|订单失败|已失败|已关闭|退款中|已退款|退款成功)/.test(String(text || ''));
  // 订单详情页证据：仅当提交后落在订单详情页且文案匹配时才成立。
  // 【2026-10-24 修复】此证据不再是 verified 的必要条件——HotelB提交成功后跳回酒店详情页
  // （/mer/item/info），不落订单详情页，导致旧逻辑 detailEvidence=false、verified 恒为 false，
  // 从而继续预约下一家酒店（重复预订风险）。
  const detailEvidence = /\/user\/orders\/detail(?:[/?#]|$)/i.test(finalUrl) &&
    hasUsableStatus(finalText) && matchesTarget(finalText);

  // 【2026-10-24 修复】verified 改为 order-backed：提交成功后主动查订单列表，以列表里出现
  // "目标酒店+日期"的新订单（非取消/退款状态）作为下单成功证据，不再依赖提交后是否跳订单详情页。
  let orderListVerified = false;
  let verifiedOrderId = '';
  let verifiedText = detailEvidence ? finalText.substring(0, 500) : '';
  if (submitted) {
    try {
      const listOrigin = (() => { try { return new URL(finalUrl).origin; } catch (_) { return ''; } })();
      const candidateListUrls = [
        ...(listOrigin ? [`${listOrigin}/user/orders/lists?status=all&cid=121`] : []),
        'https://wellness.venue.com/user/orders/lists?status=all&cid=121',
      ];
      const detailOrderId = getOrderIdFromUrl(finalUrl);
      let orderCards = [];
      let orderListUrl = '';
      for (const listUrl of candidateListUrls) {
        try {
          await page.goto(listUrl, { waitUntil: 'domcontentloaded' });
          await page.waitForLoadState('networkidle').catch(() => null);
          orderCards = await extractOrderCardsFromList(page);
          if (orderCards.length) { orderListUrl = listUrl; break; }
        } catch (_) {
          // 尝试下一个候选订单列表 URL
        }
      }
      // 提交后订单可能需数秒落库；无匹配时稍候重查一次。
      for (let attempt = 0; attempt < 2 && !orderListVerified; attempt++) {
        if (attempt > 0) {
          await page.waitForTimeout(1500);
          orderCards = await extractOrderCardsFromList(page);
        }
        const cardHasOrderId = card => detailOrderId && (
          String(card.orderId || '') === detailOrderId ||
          (card.hrefs || []).some(href => {
            try { return getOrderIdFromUrl(new URL(href, orderListUrl)) === detailOrderId; } catch (_) { return false; }
          })
        );
        const sameOrderCards = detailOrderId ? orderCards.filter(cardHasOrderId) : [];
        const candidates = detailOrderId ? sameOrderCards : orderCards;
        const matchingCard = candidates.find(card => matchOrderListCard(card.text, { hotelName, targetDateLabel, targetTime }));
        orderListVerified = Boolean(matchingCard);
        if (matchingCard) {
          verifiedText = matchingCard.text.substring(0, 500);
          verifiedOrderId = detailOrderId ||
            String(matchingCard.orderId || '') ||
            (matchingCard.hrefs || []).map(href => {
              try { return getOrderIdFromUrl(new URL(href, orderListUrl)); } catch (_) { return ''; }
            }).find(Boolean) || '';
        }
      }
      if (orderListVerified) {
        logWrap(logger, `订单列表核验通过（酒店=${hotelName} 日期=${targetDateLabel}${verifiedOrderId ? ' oid=' + verifiedOrderId : ''}）`);
      } else {
        logWrap(logger, `订单列表核验未通过（未找到目标酒店+日期的有效新订单）`);
      }
    } catch (_) {
      orderListVerified = false;
    }
  }

  // verified：提交成功 + 订单列表核验通过（或落在订单详情页且文案明确成功）。
  const verified = Boolean(submitted && (orderListVerified || detailEvidence));
  logWrap(logger, `预定流程最终 URL: ${finalUrl}`);

  return { booked, submitted, verified, verifiedText, verifiedOrderId, processingConfirmed, errorPopup, finalUrl, pageStatus };
}

// 从订单 URL（字符串或 URL 对象）提取 oid（venue 订单详情/列表页统一用 oid 参数）。
function getOrderIdFromUrl(url) {
  try {
    const parsed = typeof url === 'string' ? new URL(url) : url;
    return ['oid', 'orderId', 'id'].map(key => parsed.searchParams.get(key)).find(Boolean) || '';
  } catch (_) {
    return '';
  }
}

// 订单列表卡片"已成功创建"判定：列表页只展示状态标签
// （待付款/待使用/确认中/已完成/已退订/已取消/退订中…），不含详情页的"预订成功"字样。
// 只要不是取消/退款/失败类状态，即视为订单已成功创建。
// 比详情页用的 hasUsableStatus 更贴合列表语境：正匹配补入"待付款/确认中"，排除补入"已退订/退订中/退订成功"。
function orderCardHasCreatedStatus(text) {
  const t = String(text || '');
  return /(待付款|待使用|待核销|确认中|预订成功|已确认)/.test(t) &&
    !/(已取消|取消成功|已退订|退订成功|退订中|退款中|已退款|退款成功|预订失败|订单失败|已失败|已关闭)/.test(t);
}

// 判断一张订单列表卡片是否对应"目标酒店 + 目标日期(+可选时间)"且状态为已成功创建。
// 列表卡片文本形如："待使用 订单号：w0zk... 酒店 HotelB酒店 预订日期：2026-10-26 ..."
// 列表页通常不含时间；仅当卡片文本里出现时间时才校验时间，否则不强制。
function matchOrderListCard(cardText, { hotelName = '', targetDateLabel = '', targetTime = '' }) {
  const text = String(cardText || '').replace(/\s+/g, ' ');
  if (!orderCardHasCreatedStatus(text)) return false;
  if (hotelName && !text.includes(hotelName)) return false;
  if (targetDateLabel) {
    const normalizedDate = String(targetDateLabel).replace(/[年月日./]/g, '-').replace(/-+/g, '-');
    const compactDate = String(targetDateLabel).replace(/\D/g, '');
    const dateMatches = text.includes(targetDateLabel) ||
      (normalizedDate && text.includes(normalizedDate)) ||
      (compactDate && text.replace(/\D/g, '').includes(compactDate));
    if (!dateMatches) return false;
  }
  if (targetTime) {
    const visibleTimes = text.match(/(?:^|\D)([01]?\d|2[0-3]):[0-5]\d(?:\D|$)/g) || [];
    if (visibleTimes.length) {
      const targetParts = String(targetTime).match(/^(\d{1,2}):(\d{2})$/);
      if (!targetParts) {
        if (!text.includes(targetTime)) return false;
      } else {
        const canonicalTarget = `${Number(targetParts[1])}:${targetParts[2]}`;
        const ok = visibleTimes.some(value => {
          const match = value.match(/(\d{1,2}):(\d{2})/);
          return match && `${Number(match[1])}:${match[2]}` === canonicalTarget;
        });
        if (!ok) return false;
      }
    }
  }
  return true;
}

// 从订单列表页 DOM 提取叶子订单卡片（每张含 text/hrefs/orderId）。
// 复用 clickBookingFlow 原实现，抽成独立函数以便复用。
function extractOrderCardsFromList(page) {
  return page.evaluate(() => {
    const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
    const idKeys = ['oid', 'orderId', 'id'];
    const getLinkOrderId = href => {
      try {
        const url = new URL(href, window.location.href);
        return idKeys.map(key => url.searchParams.get(key)).find(Boolean) || '';
      } catch (_) { return ''; }
    };
    const selectors = [
      '[data-oid]', '[data-order-id]', '[data-orderid]',
      '[class*="order-item"]', '[class*="orderItem"]',
      '[class*="order-card"]', '[class*="orderCard"]',
      '[class*="order-row"]', '[class*="orderRow"]',
      'tr', 'li',
    ];
    const nodes = Array.from(document.querySelectorAll(selectors.join(',')));
    const unique = nodes.filter((node, index) => nodes.indexOf(node) === index);
    const inspect = node => {
      const links = Array.from(node.querySelectorAll('a[href]')).map(anchor => anchor.href || anchor.getAttribute('href') || '');
      const detailLinks = links.filter(href => /\/user\/orders\/detail(?:[/?#]|$)/i.test(href));
      const ownOrderId = node.getAttribute('data-oid') || node.getAttribute('data-order-id') || node.getAttribute('data-orderid') || '';
      const distinctOrderIds = new Set([ownOrderId, ...detailLinks.map(getLinkOrderId)].filter(Boolean));
      return {
        node,
        text: normalize(node.innerText || node.textContent || ''),
        hrefs: links,
        orderId: ownOrderId,
        distinctOrderIds,
        distinctDetailLinks: new Set(detailLinks),
        hasIdentity: Boolean(ownOrderId || detailLinks.length),
      };
    };
    const inspected = unique.map(inspect);
    const leafOrderCards = inspected.filter(card => {
      if (!card.text || !card.hasIdentity) return false;
      if (card.distinctOrderIds.size > 1 || card.distinctDetailLinks.size > 1) return false;
      return !inspected.some(child => child !== card && card.node.contains(child.node) && child.hasIdentity);
    });
    return leafOrderCards.map(({ text, hrefs, orderId }) => ({ text, hrefs, orderId }));
  }).catch(() => []);
}

function shouldStopBookingResult(result) {
  return Boolean(result && (
    result.verified === true ||
    (result.errorPopup && (result.errorPopup.includes('未下场') || result.errorPopup.includes('重定向回登录页')))
  ));
}

async function keepAlive(page, logger) {
  await page
    .evaluate(() => {
      window.scrollBy(0, 300);
      window.scrollBy(0, -300);
      return true;
    })
    .catch(() => null);
  logWrap(logger, '已执行一次页面保活滚动。');
}

async function injectHelper(page, logger) {
  await page
    .evaluate(() => {
      window.__VENUE_HELPER_ACTIVE__ = true;
    })
    .catch(() => null);
  logWrap(logger, '油猴辅助脚本标记已注入。');
}

async function setInputValue(page, selector, value, logger, label = selector) {
  const locator = page.locator(selector).first();
  const count = await locator.count().catch(() => 0);
  if (!count) return false;

  try {
    await locator.fill(String(value));
  } catch (_) {
    try {
      await locator.click({ clickCount: 3 }).catch(() => null);
      await locator.press('Meta+A').catch(() => null);
      await locator.press('Control+A').catch(() => null);
      await locator.fill('').catch(() => null);
      await locator.type(String(value), { delay: 60 }).catch(() => null);
      await locator.evaluate((node, inputValue) => {
        node.focus();
        node.value = inputValue;
        node.dispatchEvent(new Event('input', { bubbles: true }));
        node.dispatchEvent(new Event('change', { bubbles: true }));
        node.dispatchEvent(new Event('blur', { bubbles: true }));
      }, String(value)).catch(() => null);
    } catch (_) {
      return false;
    }
  }

  const finalValue = await locator.inputValue().catch(() => '');
  const ok = finalValue === String(value);
  if (ok) {
    const suffix = /手机号|卡号/.test(label) ? ` (${String(value).length} chars)` : `: ${value}`;
    logWrap(logger, `已自动填写${label}${suffix}`);
  }
  return ok;
}

async function fillPhoneNumber(page, logger) {
  const selectors = [
    'input[type="tel"]',
    'input[type="number"]',
    'input[placeholder="请输入手机号"]',
    'input[placeholder*="手机号"]',
    'input[placeholder*="手机号码"]',
    'input[placeholder*="请输入银行预留手机号"]',
    'input[name*="mobile"]',
    'input[name*="phone"]',
    'input'
  ];

  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    const count = await locator.count().catch(() => 0);
    if (!count) continue;

    const placeholder = await locator.getAttribute('placeholder').catch(() => '');
    const type = await locator.getAttribute('type').catch(() => '');
    if (selector === 'input' && !String(placeholder || '').includes('手机号') && !['tel', 'number', 'text', ''].includes(String(type || '').toLowerCase())) {
      continue;
    }

    const ok = await setInputValue(page, selector, PHONE_NUMBER, logger, '手机号');
    if (ok) {
      return true;
    }
  }

  logWrap(logger, '未能自动定位或写入手机号输入框。');
  return false;
}

async function readGraphicCaptcha(page, logger) {
  const result = await page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('#ehong-code font, #ehong-code, #idcode'));
    const text = nodes
      .map(node => String(node.textContent || ''))
      .join('')
      .replace(/\D/g, '');
    return {
      raw: text,
      code: text.slice(0, 4),
    };
  }).catch(() => ({ raw: '', code: '' }));

  logWrap(logger, `图形验证码识别结果: ${JSON.stringify(result)}`);
  return result.code && result.code.length === 4 ? result.code : '';
}

async function fillGraphicCaptcha(page, logger) {
  const code = await readGraphicCaptcha(page, logger);
  if (!code) {
    const hasLegacyInput = await page.locator('#Txtidcode').count().catch(() => 0);
    if (!hasLegacyInput) {
      logWrap(logger, '当前页面未发现旧图形验证码输入框，跳过图形验证码。');
      return false;
    }
    logWrap(logger, '未能识别图形验证码。');
    return false;
  }
  return setInputValue(page, '#Txtidcode', code, logger, '图形验证码');
}

async function fillSmsCode(page, smsCode, logger) {
  if (!smsCode || !/^\d{6}$/.test(String(smsCode))) {
    logWrap(logger, '未提供有效的 6 位短信验证码,跳过自动填写。');
    return false;
  }
  const selectors = [
    '#passPhone',
    'input[placeholder="请输入验证码"]',
    'input[placeholder*="验证码"]',
    'input[inputmode="numeric"]',
    'input[type="tel"]',
    'input[type="number"]',
    'input',
  ];

  for (const selector of selectors) {
    const candidates = page.locator(selector);
    const count = await candidates.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const locator = candidates.nth(i);
      const placeholder = await locator.getAttribute('placeholder').catch(() => '');
      const id = await locator.getAttribute('id').catch(() => '');
      const name = await locator.getAttribute('name').catch(() => '');
      const type = await locator.getAttribute('type').catch(() => '');
      const current = await locator.inputValue().catch(() => '');
      const haystack = `${placeholder} ${id} ${name}`;
      const likelySms = /验证码|code|passPhone/i.test(haystack) || (String(type).toLowerCase() === 'tel' && String(current || '').length <= 6);
      const likelyPhone = /手机|phone|mobile/i.test(haystack) && !/验证码|code|passPhone/i.test(haystack);
      if (selector === 'input' && (!likelySms || likelyPhone)) continue;

      try {
        await locator.fill(String(smsCode));
        const finalValue = await locator.inputValue().catch(() => '');
        if (finalValue === String(smsCode)) {
          logWrap(logger, `已自动填写短信验证码 (${String(smsCode).length} chars)`);
          return true;
        }
      } catch (_) {}
    }
  }

  logWrap(logger, '未能自动定位或写入短信验证码输入框。');
  return false;
}

async function requestSmsCode(page, logger) {
  const result = await page
    .evaluate(() => {
      const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
      const textButtonCandidates = Array.from(document.querySelectorAll('button,input[type="button"],input[type="submit"],a,[role="button"],span,div,input'));
      const textButton = textButtonCandidates.find(node => {
        const text = normalize(node.innerText || node.value || node.textContent || '');
        const tag = String(node.tagName || '').toLowerCase();
        const role = node.getAttribute?.('role') || '';
        const isControl = ['button', 'input', 'a'].includes(tag) || role === 'button';
        return isControl && (text === '获取验证码' || text.includes('获取验证码'));
      }) || textButtonCandidates.find(node => {
        const text = normalize(node.innerText || node.value || node.textContent || '');
        return text === '获取验证码';
      });
      if (textButton && !textButton.matches?.('#submitpass')) {
        textButton.click();
        return {
          clicked: true,
          text: normalize(textButton.innerText || textButton.value || textButton.textContent),
          tag: String(textButton.tagName || '').toLowerCase(),
          className: String(textButton.className || ''),
          method: 'text-click',
        };
      }
      const btn = document.querySelector('#submitpass');
      const phone = document.querySelector('#loginPhone');
      const graphic = document.querySelector('#Txtidcode');
      if (!btn) return { clicked: false, reason: 'submitpass-missing' };

      // 触发必要的输入事件
      if (phone) {
        phone.dispatchEvent(new Event('input', { bubbles: true }));
        phone.dispatchEvent(new Event('change', { bubbles: true }));
        phone.dispatchEvent(new Event('blur', { bubbles: true }));
      }
      if (graphic) {
        graphic.dispatchEvent(new Event('input', { bubbles: true }));
        graphic.dispatchEvent(new Event('change', { bubbles: true }));
        graphic.dispatchEvent(new Event('blur', { bubbles: true }));
      }

      // 只触发一次：优先使用页面的 changeclick 函数，这是原生逻辑
      let method = 'unknown';
      if (typeof window.changeclick === 'function') {
        window.changeclick();
        method = 'changeclick';
      } else {
        btn.click();
        method = 'click';
      }

      return {
        clicked: true,
        text: normalize(btn.innerText || btn.value),
        tag: String(btn.tagName || '').toLowerCase(),
        className: String(btn.className || ''),
        method,
      };
    })
    .catch(() => ({ clicked: false, reason: 'eval-error' }));

  logWrap(logger, `"获取验证码"点击结果: ${JSON.stringify(result)}`);
  return result;
}

async function getSmsRequestState(page) {
  return page
    .evaluate(() => {
      const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
      const btn = document.querySelector('#submitpass') || Array.from(document.querySelectorAll('button,a,span,div,input')).find(node => {
        const text = normalize(node.innerText || node.value || node.textContent || '');
        return text.includes('获取验证码') || text.includes('重新获取') || /\d+\s*s|\d+\s*秒|剩余/.test(text);
      });
      const validId = document.querySelector('#validId')?.value || '';
      const btnText = normalize(btn?.innerText || btn?.value || '');
      const btnClass = String(btn?.className || '');
      const disabled = !!btn?.disabled || btn?.getAttribute('disabled') !== null || btn?.getAttribute('aria-disabled') === 'true';
      return {
        btnText,
        btnClass,
        disabled,
        validId,
        hasCountdown: /^剩余\(\d+\)秒$/.test(btnText) || /\d+\s*s|\d+\s*秒|剩余/.test(btnText),
        retryVisible: btnText === '重新获取',
      };
    })
    .catch(() => ({ btnText: '', btnClass: '', disabled: false, validId: '', hasCountdown: false, retryVisible: false }));
}

async function waitForSmsCountdown(page, logger, { timeoutMs = 15000 } = {}) {
  const started = Date.now();
  let lastState = '';

  while (Date.now() - started < timeoutMs) {
    const state = await getSmsRequestState(page);

    const summary = JSON.stringify(state);
    if (summary !== lastState) {
      logWrap(logger, `验证码发送状态检测: ${summary}`);
      lastState = summary;
    }

    if (state.hasCountdown) {
      return { ok: true, mode: 'countdown', ...state };
    }

    if (state.validId && (state.hasCountdown || state.retryVisible)) {
      return { ok: true, mode: 'validid', ...state };
    }

    if (state.retryVisible && state.validId) {
      return { ok: true, mode: 'retry-visible', ...state };
    }

    await page.waitForTimeout(500);
  }

  return { ok: false, mode: 'timeout' };
}

async function scrollAgreementModalToBottom(page, logger) {
  const result = await page
    .evaluate(async () => {
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
      const overlay = document.querySelector('.user_know_bg');
      const title = Array.from(document.querySelectorAll('.user_know h2')).find(node => normalize(node.innerText) === '《用户信息隐私说明》');
      const content = document.querySelector('#user_txt');
      const button = document.querySelector('#user_btn');

      if (!overlay || !title || !content || !button) {
        return { ok: false, reason: 'modal-elements-missing' };
      }

      const overlayVisible = getComputedStyle(overlay).display !== 'none';
      if (!overlayVisible) {
        return { ok: false, reason: 'modal-not-visible' };
      }

      let loops = 0;
      while (loops < 30) {
        loops += 1;
        content.scrollTop = content.scrollHeight;
        content.dispatchEvent(new Event('scroll', { bubbles: true }));
        await wait(100);

        const label = normalize(button.innerText);
        const active = button.classList.contains('active');
        if (label === '我已阅读并同意' && active) {
          return { ok: true, loops, label, active };
        }
      }

      return {
        ok: false,
        reason: 'button-not-activated',
        label: normalize(button.innerText),
        active: button.classList.contains('active'),
        scrollTop: content.scrollTop,
        scrollHeight: content.scrollHeight,
        clientHeight: content.clientHeight,
      };
    })
    .catch(() => ({ ok: false, reason: 'error' }));

  logWrap(logger, `协议弹层下拉结果: ${JSON.stringify(result)}`);
  return result.ok;
}

async function ensureAgreementAccepted(page, logger) {
  const modalState = await page
    .evaluate(() => {
      const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
      const overlay = document.querySelector('.user_know_bg');
      const button = document.querySelector('#user_btn');
      return {
        modalVisible: !!overlay && getComputedStyle(overlay).display !== 'none',
        buttonLabel: button ? normalize(button.innerText) : '',
        buttonActive: !!button && button.classList.contains('active'),
      };
    })
    .catch(() => ({ modalVisible: false, buttonLabel: '', buttonActive: false }));

  logWrap(logger, `协议弹窗状态: ${JSON.stringify(modalState)}`);

  if (!modalState.modalVisible) {
    return false;
  }

  if (!modalState.buttonActive || modalState.buttonLabel !== TEXT.agreementConfirm) {
    const scrolled = await scrollAgreementModalToBottom(page, logger);
    if (!scrolled) {
      throw new Error('未能把《用户信息隐私说明》弹窗滚动到可点击状态。');
    }
  }

  const clicked = await page
    .evaluate(() => {
      const overlay = document.querySelector('.user_know_bg');
      const button = document.querySelector('#user_btn');
      if (!overlay || !button) return { clicked: false, closed: false, label: '' };
      const label = String(button.innerText || '').replace(/\s+/g, ' ').trim();
      button.click();
      const closed = getComputedStyle(overlay).display === 'none';
      return { clicked: true, closed, label };
    })
    .catch(() => ({ clicked: false, closed: false, label: '' }));

  await page.waitForTimeout(300);
  const overlayClosed = await page
    .evaluate(() => {
      const overlay = document.querySelector('.user_know_bg');
      return !!overlay && getComputedStyle(overlay).display === 'none';
    })
    .catch(() => false);

  logWrap(logger, `协议确认点击结果: ${JSON.stringify({ ...clicked, overlayClosed })}`);
  if (!clicked.clicked || !overlayClosed) {
    throw new Error('已尝试点击"我已阅读并同意",但《用户信息隐私说明》弹窗未关闭。');
  }
  return true;
}

async function acceptAgreementIfPresent(page, logger) {
  const vsraAccepted = await acceptVsraAgreementIfPresent(page, logger);
  if (vsraAccepted) return true;

  const agreementClicked = await clickTextSmart(page, TEXT.agreement, logger, { exact: false });
  if (!agreementClicked) {
    logWrap(logger, '未发现可点击的协议入口。');
    return false;
  }

  await page.waitForTimeout(500);
  const accepted = await ensureAgreementAccepted(page, logger);
  if (accepted) {
    logWrap(logger, '已完成协议处理。');
  }
  return accepted;
}

async function acceptVsraAgreementIfPresent(page, logger) {
  const result = await page
    .evaluate(() => {
      const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
      const visible = node => {
        if (!node) return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      };
      const bodyText = normalize(document.body?.innerText || '');
      if (!bodyText.includes('已阅读并同意') && !bodyText.includes('V享臻选平台用户服务协议')) {
        return { clicked: false, reason: 'agreement-text-missing' };
      }

      const vsraImageCheckbox = document.querySelector('#agreementCheckbox');
      if (vsraImageCheckbox && visible(vsraImageCheckbox)) {
        const src = String(vsraImageCheckbox.getAttribute('src') || '');
        const alreadyChecked = src.includes('/check.') || src.includes('/check.png') || src.includes('check.png') && !src.includes('nocheck');
        if (!alreadyChecked) vsraImageCheckbox.click();
        return { clicked: !alreadyChecked, target: 'vsra-image-checkbox', alreadyChecked };
      }

      const vsraAgreementImg = document.querySelector('img.agreement-checkbox, .required-agreement-checkbox');
      if (vsraAgreementImg && visible(vsraAgreementImg)) {
        const isChecked = String(vsraAgreementImg.getAttribute('data-checked') || '') === '1';
        if (!isChecked) vsraAgreementImg.click();
        return { clicked: !isChecked, target: 'vsra-agreement-checkbox-img', alreadyChecked: isChecked };
      }

      const checkable = Array.from(document.querySelectorAll('input[type="checkbox"], [role="checkbox"]')).find(node => {
        if (node.matches('input[type="checkbox"]')) return visible(node);
        return true;
      });
      if (checkable) {
        const checked = checkable.checked || checkable.getAttribute('aria-checked') === 'true';
        if (!checked) checkable.click();
        return { clicked: !checked, target: 'checkbox', alreadyChecked: checked };
      }

      const nodes = Array.from(document.querySelectorAll('label,span,div,p,i,em,button'));
      const label = nodes.find(node => visible(node) && normalize(node.innerText || node.textContent || '').includes('已阅读并同意'));
      if (label) {
        label.click();
        return { clicked: true, target: 'agreement-label', text: normalize(label.innerText || label.textContent || '').slice(0, 80) };
      }

      const protocol = nodes.find(node => visible(node) && normalize(node.innerText || node.textContent || '').includes('V享臻选平台用户服务协议'));
      if (protocol?.parentElement) {
        protocol.parentElement.click();
        return { clicked: true, target: 'protocol-parent' };
      }

      return { clicked: false, reason: 'click-target-missing' };
    })
    .catch(err => ({ clicked: false, reason: `error:${err.message}` }));

  if (result.clicked || result.alreadyChecked) {
    logWrap(logger, `V享臻选协议勾选结果: ${JSON.stringify(result)}`);
    await page.waitForTimeout(300);
    return true;
  }
  logWrap(logger, `未发现可处理的 V享臻选协议勾选控件: ${JSON.stringify(result)}`);
  return false;
}

async function clickVisibleTextControl(page, text, logger, { exact = true } = {}) {
  const result = await page
    .evaluate(({ text, exact }) => {
      const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
      const visible = node => {
        if (!node) return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      };
      const matches = node => {
        const value = normalize(node.innerText || node.value || node.textContent || '');
        return exact ? value === text : value.includes(text);
      };
      const controls = Array.from(document.querySelectorAll('button,input[type="button"],input[type="submit"],a,[role="button"]'));
      let node = controls.find(item => visible(item) && matches(item));
      if (!node) {
        node = Array.from(document.querySelectorAll('button,a,span,div,input')).find(item => visible(item) && matches(item));
      }
      if (!node) return { clicked: false };
      node.click();
      return {
        clicked: true,
        text: normalize(node.innerText || node.value || node.textContent || ''),
        tag: String(node.tagName || '').toLowerCase(),
        role: node.getAttribute('role') || '',
      };
    }, { text, exact })
    .catch(err => ({ clicked: false, error: err.message }));

  if (result.clicked) {
    logWrap(logger, `通过可见控件点击: ${text} ${JSON.stringify(result)}`);
    return true;
  }
  return clickTextSmart(page, text, logger, { exact });
}

async function clickPartnerAuthorizationIfPresent(page, logger) {
  const state = await detectAuthState(page);
  if (!state.isPartnerAuthorizationPage) return false;

  const clicked = await clickVisibleTextControl(page, '同意授权', logger, { exact: false });
  if (clicked) {
    logWrap(logger, '已点击 V享臻选“同意授权”。');
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
    await page.waitForTimeout(1000);
  } else {
    logWrap(logger, '检测到 V享臻选授权确认页，但未能点击“同意授权”。');
  }
  return clicked;
}

async function submitPartnerLoginAndAuthorize(page, logger) {
  const loginClicked = await clickVisibleTextControl(page, '登录', logger, { exact: true });
  if (!loginClicked) {
    throw new Error('未能点击 V享臻选登录按钮。');
  }
  logWrap(logger, '已点击 V享臻选登录按钮，等待授权确认页或 Venue 回跳。');

  const started = Date.now();
  while (Date.now() - started < 60000) {
    const state = await detectAuthState(page);
    if (state.isPartnerAuthorizationPage) {
      await clickPartnerAuthorizationIfPresent(page, logger);
      continue;
    }
    let hostname = '';
    try { hostname = new URL(state.url).hostname; } catch (_) {}
    if ((hostname === 'gym.venue.com' || hostname === 'wellness.venue.com') && !state.url.includes('/user/login')) {
      logWrap(logger, `V享臻选登录后已回到 Venue: ${state.url}`);
      await closeKnownPopups(page, logger).catch(() => null);
      return { ok: true, url: state.url };
    }
    if (!state.isLoginPage && !state.isCardAuthPage && state.url !== 'about:blank') {
      logWrap(logger, `V享臻选登录后已离开登录链路: ${state.url}`);
      return { ok: true, url: state.url };
    }
    await page.waitForTimeout(1000);
  }

  throw new Error(`V享臻选登录后等待授权/回跳超时，当前 URL: ${page.url()}`);
}

async function triggerCardJump(page, logger) {
  const jumpClicked = await clickTextSmart(page, TEXT.jumpToVerify, logger);
  if (jumpClicked) {
    await page.waitForTimeout(800);
  }
  const jumpNowClicked = await clickTextSmart(page, TEXT.jumpNow, logger);
  logWrap(logger, `跳转验卡执行结果: ${JSON.stringify({ jumpClicked, jumpNowClicked })}`);
  return jumpClicked || jumpNowClicked;
}

async function fillCardSegments(page, logger) {
  const result = await page.evaluate(() => {
    const inputs = Array.from(document.querySelectorAll('input[maxlength="4"]'));
    return { total: inputs.length };
  }).catch(() => ({ total: 0 }));

  if (result.total < CARD_SEGMENTS.length) {
    logWrap(logger, `验卡输入框数量不足: 需要 ${CARD_SEGMENTS.length} 个，实际 ${result.total} 个`);
    return false;
  }

  // 用 Playwright fill 逐个填写，更可靠地触发 Vue 事件
  const inputs = page.locator('input[maxlength="4"]');
  for (let i = 0; i < CARD_SEGMENTS.length; i++) {
    await inputs.nth(i).fill(CARD_SEGMENTS[i]);
    logWrap(logger, `已填写第 ${i + 1} 段卡号 (${String(CARD_SEGMENTS[i]).length} chars)`);
  }

  logWrap(logger, `验卡输入完成: 共填写 ${CARD_SEGMENTS.length} 段`);
  return true;
}

async function waitForManualCaptchaCompletion(page, logger, { timeoutMs = 180000 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const state = await detectAuthState(page);

    if (state.isCardAuthPage) {
      logWrap(logger, '检测到已进入验卡页。');
      return 'card-auth';
    }

    if (!state.isLoginPage) {
      logWrap(logger, `检测到已离开登录页,当前 URL: ${state.url}`);
      return 'logged-in';
    }

    await page.waitForTimeout(1000);
  }

  throw new Error('等待用户完成验证码/短信验证超时。');
}

async function completeCardAuthIfPresent(page, logger) {
  const state = await detectAuthState(page);
  if (state.isPartnerAuthorizationPage) {
    return clickPartnerAuthorizationIfPresent(page, logger);
  }
  if (!state.isCardAuthPage) {
    return false;
  }

  logWrap(logger, '开始处理验卡页。');
  await page.waitForTimeout(800);

  // 等待页面渲染完成（Vue SPA 需要）
  try {
    await page.waitForSelector('input[type="text"][maxlength="4"]', { timeout: 10000 });
    logWrap(logger, '验卡页输入框已出现。');
  } catch (e) {
    logWrap(logger, '等待验卡页输入框超时，尝试继续。');
  }

  // 如果页面显示"同意并前往验证"按钮（Partner 无限卡权益验证），先点击同意
  // 使用 Playwright 原生点击，比 page.evaluate 更可靠
  try {
    const agreeBtn = page.locator('button:has-text("同意并前往验证")');
    if (await agreeBtn.count() > 0) {
      await agreeBtn.first().click();
      logWrap(logger, '已点击"同意并前往验证"按钮，等待卡号输入框出现。');
      await page.waitForTimeout(2000);
    }
  } catch (e) {
    logWrap(logger, '未找到同意按钮或点击失败: ' + e.message);
  }

  // 等待输入框再次出现（点击同意后可能重新渲染）
  try {
    await page.waitForSelector('input[type="text"][maxlength="4"]', { timeout: 5000 });
  } catch (e) {
    logWrap(logger, '等待输入框出现超时。');
  }

  await fillCardSegments(page, logger);
  await page.waitForTimeout(500);
  await clickTextSmart(page, TEXT.agreeAndVerify, logger);
  return true;
}

async function waitForBusinessCookies(context, page, logger, { timeoutMs = 30000 } = {}) {
  const started = Date.now();
  let currentPage = page;
  let seenReturn = false;

  while (Date.now() - started < timeoutMs) {
    const pages = context.pages().filter(p => !p.isClosed());
    currentPage = pages[pages.length - 1] || currentPage;

    const cookies = await context.cookies().catch(() => []);
    const venueCookies = cookies.filter(c => c.domain.includes('venue'));
    const aliasID = venueCookies.find(c => c.name === 'aliasID');
    const sid = venueCookies.find(c => c.name === 'sid');
    const thisCid = venueCookies.find(c => c.name === 'thisCid');
    const names = venueCookies.map(c => c.name).sort().join(', ');
    const url = currentPage.url();

    if (!seenReturn && url.includes('gym.venue.com') && !url.includes('/user/login')) {
      seenReturn = true;
      logWrap(logger, `已回到 Venue，等待业务态 cookies 出现。当前 URL: ${url}`);
    }

    if (aliasID && sid && thisCid) {
      logWrap(logger, `已拿到业务态 cookies。URL: ${url} cookies: ${names}`);
      return {
        ok: true,
        page: currentPage,
        cookies: venueCookies,
        url,
      };
    }

    await page.waitForTimeout(1000);
  }

  const finalCookies = await context.cookies().catch(() => []);
  const finalVenue = finalCookies.filter(c => c.domain.includes('venue'));
  logWrap(logger, `等待业务态 cookies 超时。当前 cookies: ${finalVenue.map(c => c.name).sort().join(', ')}（需要 aliasID/sid/thisCid）`);
  return {
    ok: false,
    page: currentPage,
    cookies: finalVenue,
    url: currentPage.url(),
  };
}

async function detectCaptchaInputsFilled(page) {
  return page.evaluate(() => {
    const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
    const smsInput = document.querySelector('#passPhone');
    const graphicInput = document.querySelector('#Txtidcode');
    const phoneInput = document.querySelector('#loginPhone');
    const smsValue = normalize(smsInput?.value || '');
    const graphicValue = normalize(graphicInput?.value || '');
    const phoneValue = normalize(phoneInput?.value || '');
    return {
      phoneLength: phoneValue.length,
      graphicLength: graphicValue.length,
      smsLength: smsValue.length,
      ready: graphicValue.length === 4 && smsValue.length === 6,
    };
  }).catch(() => ({ phoneLength: 0, graphicLength: 0, smsLength: 0, ready: false }));
}

async function waitForCaptchaReady(page, logger, { initialDelayMs = 30000, timeoutMs = 600000, smsCode = '' } = {}) {
  if (smsCode && /^\d{6}$/.test(String(smsCode))) {
    logWrap(logger, '已提供短信验证码,立即尝试自动填写。');
    await fillSmsCode(page, String(smsCode), logger);
  } else {
    logWrap(logger, '图形验证码将自动识别并填写;接下来等待你提供 6 位短信验证码。');
    logWrap(logger, `先等待 ${Math.round(initialDelayMs / 1000)} 秒,再开始检测短信验证码是否已填。`);
    await page.waitForTimeout(initialDelayMs);
  }

  const started = Date.now();
  let lastSummary = '';

  while (Date.now() - started < timeoutMs) {
    const state = await detectAuthState(page);
    if (!state.isLoginPage) {
      logWrap(logger, `检测到已离开登录页,当前 URL: ${state.url}`);
      return 'left-login';
    }

    const captchaState = await detectCaptchaInputsFilled(page);
    const summary = JSON.stringify(captchaState);
    if (summary !== lastSummary) {
      logWrap(logger, `验证码填写检测: ${summary}`);
      lastSummary = summary;
    }

    if (captchaState.ready) {
      logWrap(logger, '检测到图形验证码和短信验证码都已填写,准备点击"跳转验卡"。');
      return 'captcha-ready';
    }

    await page.waitForTimeout(1500);
  }

  throw new Error('等待用户完成短信验证码输入超时。');
}

async function prepareLoginForResume(page, logger, { timeoutMs = LOGIN_IDLE_TIMEOUT_MS } = {}) {
  const landing = await openLogin(page, logger);
  if (landing === 'booking-ui') {
    // 2026-11-16 事故修复：会话实际有效（openLogin 落到酒店详情页），此时不需要
    // 手机号登录/短信验证码。直接返回「已登录」状态，让 runPrepare 跳过 SMS 等待。
    logWrap(logger, 'openLogin 落到酒店详情页：会话有效，prepareLoginForResume 直接返回已登录态');
    return resetTaskStateForNewRun({
      status: 'ready_for_booking',
      phase: 'login_done',
      mode: 'prepare-resume',
      currentUrl: page.url(),
      note: 'openLogin detected valid session (booking-ui landing); SMS login skipped',
      promptUser: null,
    });
  }
  await fillPhoneNumber(page, logger);
  await acceptAgreementIfPresent(page, logger);
  await fillGraphicCaptcha(page, logger);
  const smsRequest = await requestSmsCode(page, logger);
  if (!smsRequest.clicked) {
    throw new Error('未能点击"获取验证码"按钮。');
  }

  const smsState = await waitForSmsCountdown(page, logger);
  if (!smsState.ok) {
    throw new Error('点击"获取验证码"后,未检测到"剩余(X)秒"倒计时或"重新获取"状态,判定本次发送验证码失败。');
  }

  const expiresAt = Date.now() + timeoutMs;
  const state = resetTaskStateForNewRun({
    status: 'waiting_sms',
    phase: 'login_sms_pending',
    mode: 'prepare-resume',
    currentUrl: URLS.login,
    error: null,
    lastSmsCodeLength: 0,
    expiresAt,
    expiresAtHuman: humanTime(new Date(expiresAt)),
    promptUser: '请输入验证码',
    note: '已点击获取验证码。现在应先通知用户"请输入验证码",再等待用户发送 6 位验证码后 resume。',
  });

  logWrap(logger, `已进入等待短信验证码阶段。状态已持久化到: ${TASK_STATE_FILE}`);
  logWrap(logger, `为了避免页面久等失效,本次等待窗口按 ${Math.round(timeoutMs / 1000)} 秒处理,到期后请重新 prepare。`);
  logWrap(logger, '当前交互约定:先明确提示"请输入验证码",再由用户发送 6 位短信验证码。');
  return state;
}

async function resumeLoginWithSms(page, logger, smsCode, { requireFreshState = true } = {}) {
  const state = getTaskState();
  if (requireFreshState) {
    if (!state || state.status !== 'waiting_sms') {
      throw new Error('当前没有可续跑的 waiting_sms 状态,请先执行 prepare。');
    }
    if (state.expiresAt && Date.now() > Number(state.expiresAt)) {
      throw new Error(`上一次 prepare 已超过 ${Math.round(LOGIN_IDLE_TIMEOUT_MS / 60000)} 分钟等待窗口,页面大概率失效,请重新 prepare。`);
    }
  }

  const landing = await openLogin(page, logger);
  if (landing === 'booking-ui') {
    // 会话已有效（用户可能已在手机/桌面手动登录），无需短信验证码。
    logWrap(logger, 'resume: openLogin 落到酒店详情页，会话已有效，跳过短信验证码');
    saveTaskState({
      status: 'ready_for_booking',
      phase: 'login_done',
      currentUrl: page.url(),
    });
    return 'session-valid';
  }
  await fillPhoneNumber(page, logger);
  await acceptAgreementIfPresent(page, logger);
  await fillGraphicCaptcha(page, logger);
  await fillSmsCode(page, smsCode, logger);

  saveTaskState({
    status: 'resuming',
    phase: 'login_resume_running',
    lastSmsCodeLength: String(smsCode || '').length,
  });

  await triggerCardJump(page, logger);
  return 'jump-triggered';
}

async function prepareLoginFlow(page, logger, { smsCode = '' } = {}) {
  const landing = await openLogin(page, logger);
  if (landing === 'booking-ui') {
    logWrap(logger, 'prepareLoginFlow: openLogin 落到酒店详情页，会话已有效，跳过短信验证码');
    return 'session-valid';
  }
  await fillPhoneNumber(page, logger);
  await acceptAgreementIfPresent(page, logger);
  await fillGraphicCaptcha(page, logger);
  const captchaPhase = await waitForCaptchaReady(page, logger, { smsCode });
  if (captchaPhase === 'captcha-ready') {
    await triggerCardJump(page, logger);
    return 'jump-triggered';
  }
  return captchaPhase;
}

module.exports = {
  saveScreenshot,
  saveScreenshotAsync,
  flushScreenshots,
  dumpStorageState,
  dumpDebugArtifacts,
  gotoList,
  gotoHome,
  detectAuthState,
  ensureLoggedIn,
  openLogin,
  closeKnownPopups,
  enterBookingFromHome,
  switchCityToShanghai,
  clickHotel,
  openTimePicker,
  pickDateAndTime,
  clickBookingFlow,
  shouldStopBookingResult,
  getOrderIdFromUrl,
  orderCardHasCreatedStatus,
  matchOrderListCard,
  extractOrderCardsFromList,
  waitUntilNineAM,
  keepAlive,
  injectHelper,
  clickTextSmart,
  fillPhoneNumber,
  readGraphicCaptcha,
  fillGraphicCaptcha,
  fillSmsCode,
  acceptAgreementIfPresent,
  acceptVsraAgreementIfPresent,
  fillCardSegments,
  waitForManualCaptchaCompletion,
  completeCardAuthIfPresent,
  clickPartnerAuthorizationIfPresent,
  submitPartnerLoginAndAuthorize,
  waitForBusinessCookies,
  prepareLoginFlow,
  scrollAgreementModalToBottom,
  triggerCardJump,
  requestSmsCode,
  prepareLoginForResume,
  resumeLoginWithSms,
  getTaskState,
  saveTaskState,
  clearTaskState,
  resetTaskStateForNewRun,
};
