const path = require('path');
const fs = require('fs');
const { launchVenueContext, closeAutoChrome, ensureChromeCDP } = require('./browser');
const { createLogger, timestamp, sleep, getTargetBookingDate, getFallbackBookingDate, formatTargetDateLabel, targetDateKey, parseDateStatusFromDebug, formatDateStatusLine } = require('./utils');
const { LOG_DIR, SMS_CODE_FILE, PHONE_NUMBER, LOGIN_IDLE_TIMEOUT_MS, HOTELS, SMS_FILTER_TEXT, FASTPATH, RELEASE_TIME } = require('./config');
const { fastpathBook } = require('./venue-fastpath');
const { parseArgs: parseCliArgs } = require('./core/cli');
const { phoneLogin } = require('./core/auth');
const { waitSmsFromMessages } = require('./core/sms');
const { buildBookingPlan, summarizeRemainingDateStatuses } = require('./core/booking-plan');
const { SmsCircuitBreaker } = require('../../sms-shared/sms-circuit-breaker');
const {
  detectAuthState,
  dumpStorageState,
  dumpDebugArtifacts,
  saveScreenshot,
  saveScreenshotAsync,
  flushScreenshots,
  injectHelper,
  fillPhoneNumber,
  acceptAgreementIfPresent,
  fillGraphicCaptcha,
  requestSmsCode,
  fillSmsCode,
  submitPartnerLoginAndAuthorize,
  ensureLoggedIn,
  triggerCardJump,
  completeCardAuthIfPresent,
  waitForBusinessCookies,
  saveTaskState,
  prepareLoginForResume,
  resumeLoginWithSms,
  resetTaskStateForNewRun,
  shouldStopBookingResult,
  closeKnownPopups,
  enterBookingFromHome,
  gotoHome,
  switchCityToShanghai,
  clickHotel,
  openTimePicker,
  pickDateAndTime,
  clickBookingFlow,
  waitUntilNineAM,
} = require('./venue-flow');

function parseArgs() {
  const cli = parseCliArgs();
  const args = cli.raw;
  const getValue = keys => {
    return cli.getValue(keys);
  };

  const targetDateRaw = (getValue(['--target-date']) || '').trim();
  const explicitTargetDate = targetDateRaw ? new Date(`${targetDateRaw}T00:00:00+08:00`) : null;
  if (targetDateRaw && Number.isNaN(explicitTargetDate?.getTime?.())) {
    throw new Error(`非法 target-date: ${targetDateRaw}，应为 YYYY-MM-DD`);
  }

  return {
    mode: args.includes('--prepare') ? 'prepare' : args.includes('--resume') ? 'resume' : 'single',
    smsCode: getValue(['--sms', '--sms-code']).trim(),
    readMessages: args.includes('--read-messages'),
    headed: !args.includes('--headless'),
    keepOpen: args.includes('--keep-open'),
    runBooking: args.includes('--run-booking'),
    forceChromium: args.includes('--force-chromium'),
    reuseCurrentSession: !args.includes('--new-chromium-after-login'),
    sprintMode: args.includes('--sprint-mode') || args.includes('--fast-booking'),
    dryRun: args.includes('--dry-run'),
    noFastpath: args.includes('--no-fastpath'),
    runBookingOnly: args.includes('--run-booking-only'),
    targetTime: (getValue(['--target-time']) || '').trim(),
    targetDateRaw,
    explicitTargetDate,
  };
}

function readSmsCodeFromFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8').trim();
    if (!content) return '';
    const lines = content.split('\n').map(v => v.trim()).filter(Boolean);
    const code = lines.find(v => /^\d{6}$/.test(v));
    if (!code) return '';
    const remaining = lines.filter(v => v !== code);
    fs.writeFileSync(filePath, remaining.length ? `${remaining.join('\n')}\n` : '', 'utf8');
    return code;
  } catch {
    return '';
  }
}

function isSessionUsable(context, page) {
  try {
    if (!context || !page) return false;
    if (page.isClosed()) return false;
    const pages = context.pages().filter(p => !p.isClosed());
    return pages.length > 0;
  } catch {
    return false;
  }
}

async function waitForSmsFromFile(logger, { timeoutMs = 600000, sessionChecker } = {}) { // 10 分钟
  const started = Date.now();
  logger.log(`已进入同会话等待验证码模式。请把 6 位验证码写入: ${SMS_CODE_FILE}`);
  while (Date.now() - started < timeoutMs) {
    if (sessionChecker && !sessionChecker()) {
      throw new Error('waiting-session-closed');
    }
    const code = readSmsCodeFromFile(SMS_CODE_FILE);
    if (code) {
      logger.log(`已从文件读取验证码。smsLength=${code.length}`);
      return code;
    }
    await sleep(1000);
  }
  throw new Error(`等待验证码输入超时（${Math.round(timeoutMs / 1000)} 秒）。`);
}

async function waitForCardAuthOrLoggedIn(context, page, logger, { timeoutMs = 45000 } = {}) {
  const started = Date.now();
  let currentPage = page;

  while (Date.now() - started < timeoutMs) {
    const pages = context.pages().filter(p => !p.isClosed());

    for (const candidate of pages) {
      const state = await detectAuthState(candidate);
      if (state.isErrorPage) {
        logger.log(`检测到错误页: ${state.url}`);
        return { page: candidate, state, phase: 'error-page' };
      }
      if (state.isCardAuthPage) {
        logger.log(`检测到验卡页: ${state.url}`);
        return { page: candidate, state, phase: 'card-auth' };
      }
      if (!state.isLoginPage && !state.isCardAuthPage && !state.isErrorPage && state.url !== 'about:blank') {
        logger.log(`检测到已离开登录页: ${state.url}`);
        return { page: candidate, state, phase: 'logged-in' };
      }
      currentPage = candidate;
    }

    await sleep(500);
  }

  return { page: currentPage, state: await detectAuthState(currentPage), phase: 'timeout' };
}

async function waitForVenueReturn(context, page, logger, { timeoutMs = 120000 } = {}) {
  const started = Date.now();
  let currentPage = page;

  while (Date.now() - started < timeoutMs) {
    const pages = context.pages().filter(p => !p.isClosed());
    for (const candidate of pages) {
      const state = await detectAuthState(candidate);
      currentPage = candidate;
      if (!state.isLoginPage && !state.isCardAuthPage && state.url !== 'about:blank') {
        logger.log(`检测到已回到 Venue 业务页: ${state.url}`);
        return { ok: true, page: candidate, state };
      }
    }
    await sleep(1000);
  }

  return { ok: false, page: currentPage, state: await detectAuthState(currentPage) };
}

async function enterSlotmingBusinessPage(page, logger) {
  logger.log('尝试进入权益业务链路：先处理弹窗，再进入中间页并点击高端健身入口。');

  await gotoHome(page, logger).catch(() => null);
  await page.waitForTimeout(1000);

  // 第一步：先处理“知道了”弹窗
  const knowItClicked = await page.evaluate(() => {
    const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
    const nodes = Array.from(document.querySelectorAll('a,button,span,div,p'));
    const node = nodes.find(n => normalize(n.innerText) === '知道了');
    if (node) {
      node.click();
      return true;
    }
    return false;
  }).catch(() => false);
  logger.log('弹窗“知道了”点击结果: ' + knowItClicked);
  await page.waitForTimeout(1000);

  // 第二步：点击中间页上的权益入口
  const packageClicked = await page.evaluate(() => {
    const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
    const targets = [
      'Partner无限卡0元尊享高端健身',
      'Partner无限卡0元享尊高端健身'
    ];
    const nodes = Array.from(document.querySelectorAll('a,button,span,div,p,h1,h2,h3'));
    const node = nodes.find(n => {
      const text = normalize(n.innerText || n.textContent || '');
      return targets.includes(text);
    });
    if (node) {
      node.click();
      return { clicked: true, text: normalize(node.innerText || node.textContent || '') };
    }
    return { clicked: false, text: '' };
  }).catch(() => ({ clicked: false, text: '' }));
  logger.log('高端健身入口点击结果: ' + JSON.stringify(packageClicked));

  if (!packageClicked.clicked) {
    // 兜底：尝试旧入口逻辑
    const entered = await enterBookingFromHome(page, logger).catch(err => {
      logger.log('⚠️ 旧入口逻辑失败: ' + err.message);
      return { packageClicked: false, reserveClicked: false, fellBackToList: false };
    });
    logger.log('旧入口触发结果: ' + JSON.stringify(entered));
  }

  await page.waitForTimeout(1500);
  logger.log('当前页面 URL: ' + page.url());
}

async function ensureBusinessLanding(context, page, logger, { timeoutMs = 30000 } = {}) {
  logger.log('准备触发权益业务页，争取生成 aliasID / sid...');
  await enterSlotmingBusinessPage(page, logger);
  const businessState = await waitForBusinessCookies(context, page, logger, { timeoutMs });
  return businessState;
}

async function continueAfterSmsInSameSession(context, page, logger, smsCode, { runBooking = false, forceChromium = false, reuseCurrentSession = true, sprintMode = false, targetTime = '', targetDate = null, targetDateRaw = '', dryRun = false, noFastpath = false } = {}) {
  if (!/^\d{6}$/.test(String(smsCode || ''))) {
    throw new Error('同会话续跑必须提供 6 位短信验证码。');
  }

  // HTTP 监听：捕获所有 Set-Cookie 和 redirect
  const httpLog = [];
  const responseHandler = async resp => {
    const url = resp.url();
    const status = resp.status();
    const headers = resp.headers();
    const sc = headers['set-cookie'];
    if (sc) {
      httpLog.push({ ts: Date.now(), type: 'set-cookie', url: url.substring(0, 150), status, cookieNames: sc.split(/,(?=\s*[^;]+=)/).map(v => v.split('=')[0].trim()).filter(Boolean) });
    }
    if (status >= 300 && status < 400) {
      const loc = headers['location'];
      httpLog.push({ ts: Date.now(), type: 'redirect', url: url.substring(0, 150), status, location: (loc || '').substring(0, 200) });
    }
  };
  page.on('response', responseHandler);
  logger.log('HTTP 监听已开启。');

  logger.log(`已收到验证码，将在当前会话继续执行。smsLength=${String(smsCode).length}`);
  await fillSmsCode(page, smsCode, logger);

  const beforeSubmitState = await detectAuthState(page);
  if (beforeSubmitState.isPartnerLoginPage) {
    logger.log('检测到 V享臻选登录页，使用新授权登录流程。');
    await submitPartnerLoginAndAuthorize(page, logger);
    saveTaskState({ status: 'resuming', phase: 'login_resume_running', lastSmsCodeLength: 6 });

    let businessCookieState = await waitForBusinessCookies(context, page, logger, { timeoutMs: 30000 });
    if (!businessCookieState.ok) {
      logger.log('V享臻选回跳后未拿到完整业务态 cookie，尝试主动进入权益业务页...');
      businessCookieState = await ensureBusinessLanding(context, page, logger, { timeoutMs: 30000 });
    }

    const activePage = businessCookieState.page || page;
    await dumpStorageState(context, logger);
    await saveScreenshot(activePage, timestamp(), 'login-resume-success', logger);
    saveTaskState({ status: 'ready_for_booking', phase: 'login_done', currentUrl: activePage.url() });
    logger.log('V享臻选登录/授权完成：登录态已走通到可继续 booking 的阶段。');

    if (runBooking) {
      logger.log('登录完成，准备复用当前 session 继续 booking...');
      await runBookingFlow(context, activePage, logger, { sprintMode, targetTime, targetDate, targetDateRaw, dryRun, noFastpath });
    }
    page.off('response', responseHandler);
    return;
  }

  // 关键修复：直接调用 $.post('/user/phoneLogin') 完成登录，而不是通过 DOM 点击
  // 因为 DOM 点击 .registbtn 会先调用 valid()，图形验证码可能已过期导致失败
  const phone = PHONE_NUMBER;
  const code = String(smsCode);
  
  // 监听 phoneLogin 响应
  const phoneLoginPromise = page.waitForResponse(
    resp => resp.url().includes('/user/phoneLogin'),
    { timeout: 15000 }
  ).catch(() => null);
  
  // 直接在浏览器里调用 $.post('/user/phoneLogin')
  const phoneLoginResult = await phoneLogin(page, { phone, code });
  logger.log('phoneLogin 结果: ' + JSON.stringify(phoneLoginResult));
  
  // 等待响应（确认 Set-Cookie 已设置）
  const phoneLoginResp = await phoneLoginPromise;
  if (phoneLoginResp) {
    logger.log('phoneLogin HTTP 响应: ' + phoneLoginResp.status());
    const sc = phoneLoginResp.headers()['set-cookie'];
    if (sc) logger.log('phoneLogin Set-Cookie names: ' + sc.split(/,(?=\s*[^;]+=)/).map(v => v.split('=')[0].trim()).filter(Boolean).join(', '));
  }
  
  // 记录登录后 cookies
  const cookiesAfterLogin = await context.cookies();
  const bdCookiesAfterLogin = cookiesAfterLogin.filter(c => c.domain.includes('venue'));
  logger.log('phoneLogin 后 venue cookies: ' + bdCookiesAfterLogin.length);
  bdCookiesAfterLogin.forEach(c => logger.log('  ' + c.name + ' present=' + Boolean(c.value)));
  
  if (phoneLoginResult.ok && phoneLoginResult.redirectUrl) {
    // phoneLogin 成功，手动设置弹窗按钮并点击跳转
    logger.log('登录成功，跳转 URL: ' + phoneLoginResult.redirectUrl);
    await page.evaluate((url) => {
      $('.btn1').attr('href', url);
      $('.peers_model_wrap').show();
    }, phoneLoginResult.redirectUrl);
    // 点击立即跳转
    await triggerCardJump(page, logger);
  } else {
    logger.log('phoneLogin 失败: ' + JSON.stringify(phoneLoginResult) + '，不继续后续流程。');
    throw new Error('phoneLogin 失败: ' + (phoneLoginResult.msg || phoneLoginResult.error || '未知错误'));
  }

  saveTaskState({ status: 'resuming', phase: 'login_resume_running', lastSmsCodeLength: 6 });

  let gate = await waitForCardAuthOrLoggedIn(context, page, logger);
  let activePage = gate.page;

  if (gate.phase === 'error-page') {
    throw new Error(`跳转验卡后进入错误页，当前 URL: ${gate.state.url}`);
  } else if (gate.phase === 'card-auth') {
    logger.log('进入验卡阶段，开始自动填写四段卡号。');
    await completeCardAuthIfPresent(activePage, logger);
    gate = await waitForVenueReturn(context, activePage, logger);
    activePage = gate.page;
    if (!gate.ok) {
      throw new Error(`验卡后等待回跳 Venue 超时，当前 URL: ${gate.state.url}`);
    }
  } else if (gate.phase === 'timeout') {
    throw new Error(`点击跳转验卡后 45 秒内未检测到新页面/跳转，当前 URL: ${gate.state.url}`);
  }

  let businessCookieState = await waitForBusinessCookies(context, activePage, logger, { timeoutMs: 5000 });
  if (!businessCookieState.ok) {
    logger.log('首次等待未拿到业务态 cookie，尝试主动进入权益业务页...');
    businessCookieState = await ensureBusinessLanding(context, activePage, logger, { timeoutMs: 30000 });
  }
  if (businessCookieState.ok) {
    activePage = businessCookieState.page;
    logger.log('业务态 cookie 已就绪，继续导出 storageState。');
  } else {
    logger.log('⚠️ 未在超时时间内拿到 aliasID/sid，仍继续导出当前登录态。');
  }

  await dumpStorageState(context, logger);

  // HTTP 监听结果
  logger.log('=== HTTP 监听结果 ===');
  logger.log('共捕获 ' + httpLog.length + ' 个事件');
  httpLog.forEach((e, i) => logger.log((i+1) + '. [' + e.type + '] ' + e.status + ' ' + e.url + (e.cookieNames ? ' cookieNames=' + e.cookieNames.join(',') : '') + (e.location ? ' -> ' + e.location : '')));
  logger.log('=== HTTP 监听结束 ===');
  page.off('response', responseHandler);

  // Cookie 诊断：验卡后检查 cookie 状态
  const cookies = await context.cookies();
  const venueCookies = cookies.filter(c => c.domain.includes('venue'));
  logger.log('=== 验卡后 Cookie 诊断 ===');
  logger.log('venue cookies count: ' + venueCookies.length);
  for (const c of venueCookies) {
    logger.log('  name=' + c.name + ' domain=' + c.domain + ' path=' + c.path + ' httpOnly=' + c.httpOnly + ' secure=' + c.secure + ' sameSite=' + c.sameSite + ' present=' + Boolean(c.value));
  }
  const ls = await activePage.evaluate(() => JSON.stringify(localStorage)).catch(() => '{}');
  logger.log('localStorage: ' + ls.substring(0, 500));
  logger.log('当前 URL: ' + activePage.url());
  logger.log('业务态 cookies: aliasID=' + venueCookies.some(c => c.name === 'aliasID') + ' sid=' + venueCookies.some(c => c.name === 'sid') + ' thisCid=' + venueCookies.some(c => c.name === 'thisCid'));
  logger.log('=== Cookie 诊断结束 ===');

  await saveScreenshot(activePage, timestamp(), 'login-resume-success', logger);
  saveTaskState({ status: 'ready_for_booking', phase: 'login_done', currentUrl: activePage.url() });
  logger.log('同会话续跑完成：登录态/验卡已走通到可继续 booking 的阶段。');

  // 如果启用 runBooking，登录成功后直接继续 booking 主流程
  if (runBooking) {
    logger.log('登录完成，准备继续 booking...');

    if (forceChromium && reuseCurrentSession) {
      logger.log('当前为纯 Chromium 登录实验，直接复用当前 Chromium session 继续 booking。');
      await runBookingFlow(context, activePage, logger, { sprintMode, targetTime, targetDate, targetDateRaw, dryRun, noFastpath });
      return;
    }

    logger.log(forceChromium
      ? '当前为纯 Chromium 登录实验，但已指定登录后新开 Chromium 接管。'
      : '当前为默认登录模式，按 Chrome/CDP → 独立 Chromium 接管执行 booking。');

    // 导出 cookie/localStorage 到独立 Chromium。
    const exportedCookies = await context.cookies();
    const venueCookies = exportedCookies.filter(c => c.domain.includes('venue'));
    logger.log('导出 ' + venueCookies.length + ' 个 venue cookies');

    const { launchVenueContext: launchFast, TRANSFER_PROFILE_DIR } = require('./browser');
    const { context: fastCtx, page: fastPage } = await launchFast({
      headless: false,
      forceChromium: true,
      profileDir: TRANSFER_PROFILE_DIR,
    });

    await fastCtx.addCookies(venueCookies);
    logger.log('已将 cookies 注入新的 Chromium context（独立 profile）');

    let lsToInject = '{}';
    try {
      for (const p of context.pages()) {
        if (p.url().includes('venue.com') && !p.isClosed() && !p.url().includes('/user/login')) {
          lsToInject = await p.evaluate(() => JSON.stringify(localStorage));
          logger.log('导出 localStorage: ' + lsToInject.substring(0, 200));
          break;
        }
      }
    } catch (e) {
      logger.log('⚠️ localStorage 导出失败: ' + e.message);
    }

    await fastPage.goto('https://gym.venue.com/', { waitUntil: 'domcontentloaded' });
    await fastPage.evaluate((ls) => {
      const data = JSON.parse(ls);
      for (const [k, v] of Object.entries(data)) localStorage.setItem(k, v);
    }, lsToInject);
    logger.log('已将 localStorage 注入新的 Chromium');
    await fastPage.waitForTimeout(500);

    await runBookingFlow(fastCtx, fastPage, logger);
    await fastCtx.close().catch(() => null);
    await closeAutoChrome();
    logger.log('接管用 Chromium context 已关闭');
  }
}

async function runPrepare(context, page, logger, { keepOpen = false, runBooking = false, forceChromium = false, reuseCurrentSession = true, sprintMode = false, targetTime = '', targetDate = null, targetDateRaw = '', readMessages = false, dryRun = false, noFastpath = false } = {}) {
  let currentContext = context;
  let currentPage = page;

  // ── Auto-login bypass (2026-07-25) ──────────────────────────────
  // venue 网站改版后，如果 oauth_remember cookie 有效，打开登录 URL 会自动
  // 重定向到 backUrl（酒店详情页），不再显示登录表单。脚本在详情页上找手机号
  // 输入框必然失败。这里先检查是否已是登录态，如果是就直接跳到 booking。
  const alreadyLoggedIn = await ensureLoggedIn(currentPage, logger);
  if (alreadyLoggedIn) {
    logger.log('检测到已登录态（cookie 有效，自动登录），跳过登录流程，直接进入 booking。');
    saveTaskState({ status: 'ready_for_booking', phase: 'login_done', currentUrl: currentPage.url(), note: 'auto-login bypass: oauth_remember cookie valid, skipped SMS login' });
    if (runBooking) {
      await runBookingFlow(currentContext, currentPage, logger, { sprintMode, targetTime, targetDate, targetDateRaw, dryRun, noFastpath });
    }
    return { state: null, context: currentContext, page: currentPage };
  }
  // ── End auto-login bypass ───────────────────────────────────────

  let state = await prepareLoginForResume(currentPage, logger);
  // 2026-11-16 事故修复：openLogin 落在酒店详情页（会话有效）时
  // prepareLoginForResume 直接返回 ready_for_booking，不再需要短信验证码。
  if (state && state.status === 'ready_for_booking') {
    logger.log('检测到会话已有效（openLogin 落到酒店详情页），跳过短信验证码，直接进入 booking。');
    if (runBooking) {
      await runBookingFlow(currentContext, currentPage, logger, { sprintMode, targetTime, targetDate, targetDateRaw, dryRun, noFastpath });
    }
    return { state, context: currentContext, page: currentPage };
  }
  logger.log('prepare 完成。现在应该先在聊天里明确提示用户：请输入验证码。');
  if (!keepOpen) {
    return { state, context: currentContext, page: currentPage };
  }

  try { fs.writeFileSync(SMS_CODE_FILE, '', 'utf8'); } catch {}
  logger.log('keep-open 模式已开启：浏览器将保持打开，并在同一 session 轮询验证码文件。');

  const maxReprepareAttempts = 2;
  let reprepareCount = 0;

  while (true) {
    try {
      const timeoutMs = Math.max(1000, Number(state.expiresAt || 0) - Date.now());
      // 熔断式等待（2026-09-28 复盘）：单轮 90s 无码快速失败 ×3 轮，替代 expiresAt
      // 全窗口干等。sessionClosed 类错误不属"无码"，原样上抛交给外层 reprepare。
      // 环境变量可覆盖轮参数（测试用）。
      const breaker = new SmsCircuitBreaker({
        roundTimeoutMs: Number(process.env.SMS_BREAKER_ROUND_MS || 90 * 1000),
        maxRounds: Number(process.env.SMS_BREAKER_ROUNDS || 3),
        logger,
      });
      const smsCode = readMessages
        ? await breaker.run((round, roundTimeoutMs) =>
            waitSmsFromMessages(PHONE_NUMBER, logger, {
              timeoutMs: Math.min(roundTimeoutMs, timeoutMs),
              sessionChecker: () => isSessionUsable(currentContext, currentPage),
              filterText: SMS_FILTER_TEXT,
            }))
        : await waitForSmsFromFile(logger, {
            timeoutMs,
            sessionChecker: () => isSessionUsable(currentContext, currentPage),
          });

      if (!isSessionUsable(currentContext, currentPage)) {
        throw new Error('waiting-session-closed-after-code');
      }

      await continueAfterSmsInSameSession(currentContext, currentPage, logger, smsCode, { runBooking, forceChromium, reuseCurrentSession, sprintMode, targetTime, targetDate, targetDateRaw, dryRun, noFastpath });
      return { state, context: currentContext, page: currentPage };
    } catch (err) {
      const msg = String(err?.message || err || '');
      const sessionDied = msg.includes('waiting-session-closed') || msg.includes('Target page, context or browser has been closed');
      if (!sessionDied || reprepareCount >= maxReprepareAttempts) {
        throw err;
      }

      reprepareCount += 1;
      logger.log(`检测到等待验证码会话已失效，开始自动重新 prepare（第 ${reprepareCount}/${maxReprepareAttempts} 次）...`);
      resetTaskStateForNewRun({
        status: 'waiting_sms',
        phase: 'login_sms_pending',
        error: null,
        note: '上一条等待验证码会话已失效，已自动重新发送验证码；旧验证码作废，请等待并输入新的 6 位短信验证码。',
        promptUser: '请输入新的短信验证码（旧验证码已作废）',
        lastSmsCodeLength: 0,
      });

      try { await currentContext?.close?.(); } catch {}
      const relaunched = await launchVenueContext({ headless: false, forceChromium });
      currentContext = relaunched.context;
      currentPage = relaunched.page;
      await injectHelper(currentPage, logger);
      state = await prepareLoginForResume(currentPage, logger, { timeoutMs: LOGIN_IDLE_TIMEOUT_MS });
      try { fs.writeFileSync(SMS_CODE_FILE, '', 'utf8'); } catch {}
      logger.log('自动 re-prepare 完成。已发送新的短信验证码，请等待并输入新的验证码。');
    }
  }
}

async function runResume(context, page, logger, smsCode) {
  if (!/^\d{6}$/.test(String(smsCode || ''))) {
    throw new Error('resume 模式必须提供 6 位短信验证码，例如 --sms-code=300130');
  }

  await resumeLoginWithSms(page, logger, smsCode);

  const afterSubmitState = await detectAuthState(page);
  if (afterSubmitState.isPartnerLoginPage) {
    await submitPartnerLoginAndAuthorize(page, logger);
    await dumpStorageState(context, logger);
    await saveScreenshot(page, timestamp(), 'login-resume-success', logger);
    saveTaskState({ status: 'ready_for_booking', phase: 'login_done', currentUrl: page.url() });
    logger.log('resume 完成：V享臻选登录/授权已走通。');
    return;
  }

  let gate = await waitForCardAuthOrLoggedIn(context, page, logger);
  let activePage = gate.page;

  if (gate.phase === 'error-page') {
    throw new Error(`跳转验卡后进入错误页，当前 URL: ${gate.state.url}`);
  } else if (gate.phase === 'card-auth') {
    logger.log('进入验卡阶段，开始自动填写四段卡号。');
    await completeCardAuthIfPresent(activePage, logger);
    gate = await waitForVenueReturn(context, activePage, logger);
    activePage = gate.page;
    if (!gate.ok) {
      throw new Error(`验卡后等待回跳 Venue 超时，当前 URL: ${gate.state.url}`);
    }
  } else if (gate.phase === 'timeout') {
    throw new Error(`点击跳转验卡后 45 秒内未检测到新页面/跳转，当前 URL: ${gate.state.url}`);
  }

  await dumpStorageState(context, logger);
  await saveScreenshot(activePage, timestamp(), 'login-resume-success', logger);
  saveTaskState({ status: 'ready_for_booking', phase: 'login_done', currentUrl: activePage.url() });
  logger.log('resume 完成：登录态/验卡已走通到可继续 booking 的阶段。');
}

async function runSingle(context, page, logger, smsCode) {
  logger.log('兼容模式：继续保留一体式登录流程。');
  await fillPhoneNumber(page, logger);
  await acceptAgreementIfPresent(page, logger);
  await fillGraphicCaptcha(page, logger);
  if (/^\d{6}$/.test(String(smsCode || ''))) {
    await requestSmsCode(page, logger);
    await fillSmsCode(page, smsCode, logger);
    const state = await detectAuthState(page);
    if (state.isPartnerLoginPage) {
      await submitPartnerLoginAndAuthorize(page, logger);
      await dumpStorageState(context, logger);
      await saveScreenshot(page, timestamp(), 'login-single-success', logger);
      return;
    }
    await triggerCardJump(page, logger);
    const gate = await waitForCardAuthOrLoggedIn(context, page, logger);
    if (gate.phase === 'card-auth') {
      await completeCardAuthIfPresent(gate.page, logger);
      const back = await waitForVenueReturn(context, gate.page, logger);
      if (!back.ok) throw new Error('一体式登录模式：验卡后等待回跳超时。');
    }
  } else {
    await prepareLoginForResume(page, logger);
    logger.log('未提供短信验证码，已自动降级为 prepare 模式。');
  }
}

async function runBookingFlow(context, page, logger, options = {}) {
  const runId = timestamp();
  const sprintMode = !!options.sprintMode;
  const timing = sprintMode
    ? {
        afterGoto: 40,
        afterPick: 30,
        afterBooking: 120,
        popupSettle: 100,
        pickerOpen: 120,
        pickerFallback: 120,
        pickPreWait: 20,
        bookingWait: 120,
        submitSettle: 80,
        submitWait: 120,
        errorWait: 120,
        debugScreenshots: false,
      }
    : {
        // 非冲刺模式也做第一档提速（2026-08-29 实战：确认时间→提交订单 ~5s，09:00:07 才出手）。
        // 原值 afterGoto=300/afterPick=500/afterBooking=800，收窄为条件等待 + 短 buffer。
        afterGoto: 150,
        afterPick: 200,
        afterBooking: 200,
        debugScreenshots: 'async', // 关键路径截图改为 fire-and-forget，不阻塞
      };

  const HOTELS_BY_KEY = HOTELS;

  const plan = buildBookingPlan({
    baseDate: new Date(),
    targetDate: options.targetDate,
    targetTime: options.targetTime,
    getDefaultTargetDate: getTargetBookingDate,
    getDefaultFallbackDate: getFallbackBookingDate,
  });
  const attempts = plan.attempts.map(attempt => ({
    hotel: HOTELS_BY_KEY[attempt.hotelKey],
    targetDate: attempt.targetDate,
  }));
  const targetTime = plan.targetTime;

  if (options.targetDate) {
    logger.log(`本次使用显式目标日期: ${options.targetDateRaw || formatTargetDateLabel(options.targetDate)}，并锁定酒店为 ${HOTELS_BY_KEY.shangriLa.name}`);
  }

  logger.log(`Booking 优先级队列: ${attempts.map(a => `${a.hotel.name}(${formatTargetDateLabel(a.targetDate)})`).join(' -> ')} sprintMode=${sprintMode}`);

  // ── 快路径：09:00 首枪对开了 fastpath 的酒店"预埋订单页直发" ──
  // 条件：非 dry-run 禁用提交限制不影响（dry-run 也走 fastpath 但不点提交）、
  //       第一顺位酒店 fastpath=true、未用 --no-fastpath 显式关闭。
  // 成功 → 直接收尾；失败（oid=null/限额/登录重定向）→ 无缝回退下方完整 UI 流程。
  const dryRun = !!options.dryRun;
  const noFastpath = !!options.noFastpath;
  const first = attempts[0];
  const firstHotelKey = first && Object.keys(HOTELS_BY_KEY).find(k => HOTELS_BY_KEY[k] === first.hotel);
  if (!noFastpath && firstHotelKey && first.hotel.fastpath) {
    const targetHour = targetTime;
    logger.log(`[fastpath-v2] 第一顺位 ${first.hotel.name} 启用快路径（提前 ${FASTPATH.prepareLeadMs / 1000}s 预热详情页，${String(RELEASE_TIME.hour).padStart(2, '0')}:${String(RELEASE_TIME.minute).padStart(2, '0')}:00.${String(FASTPATH.fireBufferMs).padStart(3, '0')} 后跳订单页直发）`);
    const fpResult = await fastpathBook(page, logger, firstHotelKey, first.targetDate, targetHour, {
      dryRun,
      runId,
    });

    if (fpResult.ok) {
      await dumpStorageState(context, logger);
      logger.log(`最终 URL: ${page.url()}`);
      if (fpResult.dryRun) {
        logger.log(`🅿️ [fastpath][dry-run] 快路径就绪待发验证通过（未提交，不消耗权益次数）。守时偏差 +${fpResult.driftMs}ms`);
      } else {
        logger.log(`🎉 [fastpath] ${first.hotel.name} 预定成功（orderId=${fpResult.orderId}）！`);
      }
      saveTaskState({
        status: fpResult.dryRun ? 'dryrun_done' : 'booking_done',
        phase: 'fastpath_hit',
        currentUrl: page.url(),
        hotel: first.hotel.name,
        targetDateLabel: formatTargetDateLabel(first.targetDate),
        fastpath: fpResult,
      });
      logger.log('=== Booking 主流程结束 ===');
      await flushScreenshots(logger);
      return;
    }

    // 快路径失败：如实记录原因，回退 UI 流程（从第一顺位重新走完整链路）
    logger.log(`[fastpath] 快路径失败(${fpResult.reason || 'unknown'})，回退完整 UI 流程。`);
    saveTaskState({
      status: 'running',
      phase: 'fastpath_fallback_ui',
      fastpath: fpResult,
      fallbackHotel: first.hotel.name,
    });
  } else if (noFastpath) {
    logger.log('[fastpath] 已通过 --no-fastpath 显式关闭快路径，走完整 UI 流程。');
  }

  // 9:00 才开放预约，必须等到 9:00 准时再进入酒店页面
  //（快路径启用且成功时上面已 return；走到这里说明快路径未启用或已失败——
  //  此时通常已过 9:00，waitUntilNineAM 会立即返回，不额外浪费时间）
  await waitUntilNineAM(logger);

  logger.log('=== 开始 Booking 主流程 ===');
  resetTaskStateForNewRun({ status: 'running', phase: 'booking_running', currentUrl: page.url(), error: null, sprintMode });

  const shouldStop = shouldStopBookingResult;

  // 【2026-09-12 优化】时间选择弹窗一次列出所有可见日期及可约/已约满状态（dateDebug）。
  // attemptHotel 每次打开弹窗即解析全部日期状态；同一酒店所有目标日期均已约满 →
  // 整酒店跳过，不再逐日完整跑（此前每个 (酒店,日期) 组合约 36s）。
  // 本次 run 内已确认"已约满"的日期 key（`${hotelName}|MM月DD日`）
  const knownFullDateKeys = new Map();
  // createOrder 页"已达最大限额"被弹回 → 酒店当日满（clickBookingFlow 已归类 errorPopup）
  const isHotelDayFullResult = r => Boolean(r && r.errorPopup && String(r.errorPopup).startsWith('酒店当日满:'));

  // 计算同酒店连续段 [startIndex, endIndex]（现有 attempts 构造即按酒店分组连续排列）
  const attemptHotelGroup = (startIndex) => {
    const hotelName = attempts[startIndex].hotel.name;
    let endIndex = startIndex;
    while (endIndex + 1 < attempts.length && attempts[endIndex + 1].hotel.name === hotelName) endIndex += 1;
    return { startIndex, endIndex };
  };

  const attemptHotel = async ({ hotel, targetDate, remainingTargetDates, label, stepPrefix, screenshotPrefix }) => {
    logger.log(`${stepPrefix} 跳转到酒店: ${hotel.name}`);
    await page.goto(hotel.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(timing.afterGoto);

    // 防呆：检查是否进入了"未找到该明细数据"错误页
    const bodyText = await page.locator('body').innerText().catch(() => '');
    if (bodyText.includes('未找到该明细数据')) {
      logger.log(`❌ ${hotel.name} 详情页无效（itemId 可能过期或配置错误），跳过`);
      await saveScreenshot(page, runId, `${screenshotPrefix}-invalid-item`, logger);
      return { opened: false, bookingResult: null, dateTimeResult: null, invalidItem: true };
    }

    logger.log('步骤 2: 关闭弹窗...');
    await closeKnownPopups(page, logger, { settleMs: timing.popupSettle || 500 });

    logger.log('步骤 3: 打开时间选择...');
    const timePickerOpened = await openTimePicker(page, logger, {
      openWaitMs: timing.pickerOpen || 1500,
      fallbackWaitMs: timing.pickerFallback || 1500,
    });

    if (timing.debugScreenshots === 'async') {
      saveScreenshotAsync(page, runId, `${screenshotPrefix}-after-timepicker-click`, logger);
    } else if (timing.debugScreenshots) {
      await saveScreenshot(page, runId, `${screenshotPrefix}-after-timepicker-click`, logger);
    }

    if (!timePickerOpened) {
      logger.log(`⚠️ ${hotel.name} 时间选择器未打开`);
      return { opened: false, bookingResult: null, dateTimeResult: null };
    }

    logger.log(`步骤 4: 选择日期和时间(${label} ${targetTime})...`);
    const dateTimeResult = await pickDateAndTime(page, logger, targetDate, {
      targetTime,
      preWaitMs: timing.pickPreWait || 200,
    });

    // 【2026-09-12 优化】选具体日期前先解析弹窗里的全量日期状态（一次打开即可见所有日期）。
    // 若本酒店全部剩余目标日期均"已约满" → 不再点击日期/预定，整酒店跳过。
    const dateStatusMap = parseDateStatusFromDebug(dateTimeResult.dateDebug);
    const hotelSkipped = { allFull: false, fullDates: [], availableDates: [] };
    if (Object.keys(dateStatusMap).length > 0) {
      const summary = summarizeRemainingDateStatuses(
        remainingTargetDates,
        dateStatusMap,
        targetDateKey,
      );
      if (summary.knownCount > 0) {
        hotelSkipped.fullDates = summary.fullDates;
        hotelSkipped.availableDates = summary.availableDates;
        logger.log(`📊 ${hotel.name} 日期状态: ${formatDateStatusLine(dateStatusMap)}（剩余目标日期已约满 ${summary.fullDates.length}/${summary.totalCount}，未知 ${summary.unknownKeys.length}）`);
        if (summary.allFull) {
          logger.log(`⏭️ ${hotel.name} 所有剩余目标日期均已约满（${hotelSkipped.fullDates.join('、')}），整酒店跳过，进入下一酒店`);
          saveScreenshotAsync(page, runId, `${screenshotPrefix}-hotel-skipped-full`, logger);
          return { opened: true, bookingResult: null, dateTimeResult, dateStatusMap, hotelSkipped: { ...hotelSkipped, allFull: true } };
        }
      }
    }

    logger.log(`${hotel.name} 日期时间: ${JSON.stringify(dateTimeResult)}`);
    await page.waitForTimeout(timing.afterPick);

    logger.log('步骤 5: 点击预定...');
    const bookingResult = await clickBookingFlow(page, logger, {
      bookingWaitMs: timing.bookingWait || 1000,
      submitSettleMs: timing.submitSettle || 500,
      submitWaitMs: timing.submitWait || 1000,
      errorWaitMs: timing.errorWait || 3000,
      hotelName: hotel.name,
      targetDateLabel: label,
      targetTime,
      dryRun, // 【2026-09-12】透传 dry-run：UI 回退链路同样绝不点提交
    });
    await page.waitForTimeout(timing.afterBooking);

    if (timing.debugScreenshots === 'async' || !shouldStop(bookingResult)) {
      // 关键路径不阻塞：fire-and-forget 截图；失败时才同步等待确保留证
      if (timing.debugScreenshots === 'async') {
        saveScreenshotAsync(page, runId, `${screenshotPrefix}-after-booking`, logger);
      } else {
        await saveScreenshot(page, runId, `${screenshotPrefix}-after-booking`, logger);
      }
    }

    logger.log(`${hotel.name} 结果: booked=${bookingResult.booked} submitted=${bookingResult.submitted} verified=${bookingResult.verified} errorPopup=${bookingResult.errorPopup}`);
    return { opened: true, bookingResult, dateTimeResult, dateStatusMap, hotelSkipped };
  };

  // 整酒店跳过（情形 A/B 共用）：跳过 group 内 i 之后的所有日期项，进入下一酒店
  const skipRestOfHotel = (group, i, reason, fullDates) => {
    const skipCount = group.endIndex - i;
    if (skipCount > 0) {
      const nextAttempt = attempts[group.endIndex + 1];
      logger.log(`⚠️ 整酒店跳过 ${attempts[i].hotel.name}（剩余 ${skipCount} 个日期项不再逐日尝试，reason=${reason}）${nextAttempt ? `，继续下一酒店: ${nextAttempt.hotel.name}(${formatTargetDateLabel(nextAttempt.targetDate)})` : ''}`);
      saveTaskState({
        status: 'running',
        phase: 'booking_hotel_skipped_full',
        fallbackHotel: nextAttempt ? nextAttempt.hotel.name : null,
        attemptIndex: group.endIndex + 2,
        hotel: attempts[i].hotel.name,
        skippedDates: fullDates || [],
        skipReason: reason,
      });
    }
  };

  let i = 0;
  while (i < attempts.length) {
    const group = attemptHotelGroup(i);
    const current = attempts[i];
    const label = formatTargetDateLabel(current.targetDate);
    const dateKey = `${current.hotel.name}|${targetDateKey(current.targetDate)}`;

    // 该日期项已由本酒店更早 attempt 的弹窗解析确认约满 → 直接跳过，不重新打开页面
    if (knownFullDateKeys.get(dateKey)) {
      logger.log(`⏭️ 尝试 ${i + 1}/${attempts.length}: ${current.hotel.name}(${label}) 已由弹窗解析确认约满，跳过该日期项`);
      i += 1;
      continue;
    }

    const result = await attemptHotel({
      hotel: current.hotel,
      targetDate: current.targetDate,
      remainingTargetDates: attempts.slice(i, group.endIndex + 1).map(attempt => attempt.targetDate),
      label,
      stepPrefix: `尝试 ${i + 1}/${attempts.length}:`,
      screenshotPrefix: `attempt-${i + 1}`,
    });

    // 登记本次弹窗解析出的全量日期状态（覆盖同酒店后续日期项）
    if (result.dateStatusMap) {
      for (const [key, info] of Object.entries(result.dateStatusMap)) {
        if (info.status === '已约满') knownFullDateKeys.set(`${current.hotel.name}|${key}`, true);
        else knownFullDateKeys.delete(`${current.hotel.name}|${key}`);
      }
    }

    if (result.bookingResult && shouldStop(result.bookingResult)) {
      await dumpStorageState(context, logger);
      logger.log(`最终 URL: ${page.url()}`);
      logger.log(result.bookingResult.errorPopup ? `业务结果: ${result.bookingResult.errorPopup}` : `🎉 ${current.hotel.name} 预定成功（已验证订单）！`);
      saveTaskState({
        status: result.bookingResult.verified === true ? 'booking_done' : 'booking_failed',
        phase: result.bookingResult.verified === true ? 'booking_runner_finished' : 'booking_terminal_error',
        currentUrl: page.url(),
        bookingResult: result.bookingResult,
        hotel: current.hotel.name,
        targetDateLabel: label,
        attemptIndex: i + 1,
      });
      logger.log('=== Booking 主流程结束 ===');
      await flushScreenshots(logger);
      return;
    }

    // 情形 A：弹窗解析显示本酒店全部剩余目标日期已约满 → 整酒店跳过
    if (result.hotelSkipped && result.hotelSkipped.allFull) {
      skipRestOfHotel(group, i, 'picker-all-dates-full', result.hotelSkipped.fullDates);
      i = group.endIndex + 1;
      continue;
    }

    // 情形 B：酒店当日满（createOrder 页"已达最大限额"被弹回）→ 当前日期作废；
    // 若组内剩余日期项也已全部确认约满，同样整酒店跳过
    if (result.bookingResult && isHotelDayFullResult(result.bookingResult)) {
      let allRestFull = true;
      let restCount = 0;
      for (let j = i + 1; j <= group.endIndex; j++) {
        restCount += 1;
        if (!knownFullDateKeys.get(`${current.hotel.name}|${targetDateKey(attempts[j].targetDate)}`)) { allRestFull = false; break; }
      }
      if (restCount > 0 && allRestFull) {
        skipRestOfHotel(group, i, 'day-full-and-rest-full', null);
        i = group.endIndex + 1;
        continue;
      }
    }

    if (i < attempts.length - 1) {
      const next = attempts[i + 1];
      logger.log(`⚠️ 当前尝试失败，继续下一个优先级: ${next.hotel.name}(${formatTargetDateLabel(next.targetDate)})`);
      saveTaskState({
        status: 'running',
        phase: 'booking_fallback',
        fallbackHotel: next.hotel.name,
        attemptIndex: i + 2,
      });
    }
    i += 1;
  }

  await dumpStorageState(context, logger);
  logger.log(`最终 URL: ${page.url()}`);
  logger.log('❌ 所有酒店预定均失败');
  saveTaskState({ status: 'booking_failed', phase: 'booking_all_failed', currentUrl: page.url() });
  logger.log('=== Booking 主流程结束 ===');
  await flushScreenshots(logger);
}

async function main() {
  const opts = parseArgs();
  const runId = timestamp();
  const logger = createLogger(path.join(LOG_DIR, `${runId}-login-bootstrap.log`));
  if (!opts.forceChromium) {
    // 默认优先使用 Chrome CDP；但允许通过 --force-chromium 强制切到纯 Chromium。
    await ensureChromeCDP();
  }
  const launched = await launchVenueContext({ headless: !opts.headed, forceChromium: opts.forceChromium });
  let activeContext = launched.context;
  let activePage = launched.page;

  try {
    logger.log(`Venue 登录脚本启动。mode=${opts.mode} forceChromium=${opts.forceChromium} reuseCurrentSession=${opts.reuseCurrentSession}`);
    await injectHelper(activePage, logger);

    if (opts.runBookingOnly) {
      logger.log('已登录态直接进入 booking 主流程。');
      await activePage.goto('https://gym.venue.com/', { waitUntil: 'domcontentloaded' });
      await runBookingFlow(activeContext, activePage, logger, { sprintMode: opts.sprintMode, targetTime: opts.targetTime, targetDate: opts.explicitTargetDate, targetDateRaw: opts.targetDateRaw, dryRun: opts.dryRun, noFastpath: opts.noFastpath });
      return;
    }

    if (opts.mode === 'prepare') {
      const prepared = await runPrepare(activeContext, activePage, logger, { keepOpen: opts.keepOpen, runBooking: opts.runBooking, forceChromium: opts.forceChromium, reuseCurrentSession: opts.reuseCurrentSession, sprintMode: opts.sprintMode, targetTime: opts.targetTime, targetDate: opts.explicitTargetDate, targetDateRaw: opts.targetDateRaw, readMessages: opts.readMessages, dryRun: opts.dryRun, noFastpath: opts.noFastpath });
      activeContext = prepared.context || activeContext;
      activePage = prepared.page || activePage;
      return;
    }

    if (opts.mode === 'resume') {
      await runResume(activeContext, activePage, logger, opts.smsCode);
      return;
    }

    await activePage.goto('https://gym.venue.com/user/login', { waitUntil: 'domcontentloaded' });
    await activePage.waitForLoadState('networkidle').catch(() => null);
    await runSingle(activeContext, activePage, logger, opts.smsCode);
  } catch (err) {
    saveTaskState({ status: 'error', phase: 'login_error', error: err.message });
    await dumpDebugArtifacts(activePage, runId, 'login-failure', logger).catch(() => null);
    throw err;
  } finally {
    await activeContext.close().catch(() => null);
    logger.log('浏览器已关闭。');
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
