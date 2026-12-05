#!/usr/bin/env node
/**
 * venue 预约一体化脚本
 * @deprecated 请优先使用 grab-v2.js 或 login-bootstrap.js --run-booking；本文件仅保留兼容旧入口。
 * 
 * 用法:
 *   node src/grab.js [--headed] [--skip-wait-until-9] [--target-date YYYY-MM-DD]
 * 
 * 流程:
 *   1. 登录（需要用户提供短信验证码）
 *   2. 等待到 9:00
 *   3. 选日期时间 + 预约
 * 
 * 日期逻辑:
 *   周一 → 本周五
 *   周六 → 下周一
 *   也可通过 --target-date 指定
 */

const path = require('path');
const { launchVenueContext } = require('./browser');
const {
  createLogger, timestamp, humanTime,
  getTargetBookingDate, formatTargetDateLabel,
} = require('./utils');
const {
  LOG_DIR, PHONE_NUMBER, HOTELS,
} = require('./config');
const { parseArgs: parseCliArgs } = require('./core/cli');
const { waitForSmsCode, waitSmsFromMessages } = require('./core/sms');
const { waitForTransition, waitForVenueReturn } = require('./core/auth-wait');
const { waitUntilNineAM } = require('./core/timing');
const { phoneLogin } = require('./core/auth');
const {
  injectHelper,
  fillPhoneNumber,
  acceptAgreementIfPresent,
  fillGraphicCaptcha,
  requestSmsCode,
  fillSmsCode,
  triggerCardJump,
  completeCardAuthIfPresent,
  closeKnownPopups,
  openTimePicker,
  pickDateAndTime,
  saveScreenshot,
  dumpStorageState,
  dumpDebugArtifacts,
  saveTaskState,
  clickTextSmart,
} = require('./venue-flow');

// ── 参数 ──────────────────────────────────────────
function parseArgs() {
  const cli = parseCliArgs();
  return {
    headed: !cli.has('--headless'),
    skipWait: cli.has('--skip-wait-until-9'),
    targetDate: cli.get('--target-date'),
    readMessages: cli.has('--read-messages'),
  };
}

// ── 目标日期 ──────────────────────────────────────
function resolveTargetDate(explicit) {
  if (explicit) return new Date(explicit + 'T00:00:00+08:00');
  return getTargetBookingDate();
}

// ── 登录 ──────────────────────────────────────────
async function doLogin(context, page, logger, { readMessages = false } = {}) {
  // 打开登录页
  await page.goto('https://gym.venue.com/user/login', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => null);

  // 填手机号、协议、图形验证码、请求短信
  await fillPhoneNumber(page, logger);
  await acceptAgreementIfPresent(page, logger);
  await fillGraphicCaptcha(page, logger);
  const smsResult = await requestSmsCode(page, logger);
  if (!smsResult.clicked) throw new Error('未能点击获取验证码');

  logger.log('✅ 短信已发送，等待验证码...');
  saveTaskState({
    status: 'waiting_sms',
    phase: 'grab_waiting_sms',
    promptUser: '请提供短信验证码',
    note: `将 6 位验证码写入 ${SMS_CODE_FILE} 或直接发给助手`,
  });

  // 等待验证码
  const smsCode = readMessages
    ? await waitSmsFromMessages(PHONE_NUMBER, logger)
    : await waitForSmsCode(logger);
  await fillSmsCode(page, smsCode, logger);

  // 直接调 $.post 完成登录（跳过可能过期的图形验证码校验）
  const phone = PHONE_NUMBER;
  const code = String(smsCode);
  const loginResult = await phoneLogin(page, { phone, code });
  logger.log('phoneLogin: ' + JSON.stringify(loginResult));

  if (loginResult.ok && loginResult.redirectUrl) {
    await page.evaluate((url) => {
      $('.btn1').attr('href', url);
      $('.peers_model_wrap').show();
    }, loginResult.redirectUrl);
  }
  await triggerCardJump(page, logger);
  saveTaskState({ status: 'resuming', phase: 'grab_login_continuing' });

  // 等待验卡或登录完成
  let gate = await waitForTransition(context, page, logger, { timeoutMs: 45000 });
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
  saveTaskState({ status: 'ready_for_booking', phase: 'grab_login_done', currentUrl: activePage.url() });
  logger.log('✅ 登录完成');
  return activePage;
}

// ── 预约（优化版）──────────────────────────────────
async function doBooking(page, logger, targetDate, { preLoaded = false } = {}) {
  const HOTEL_URL = HOTELS.shangriLa.url;
  const runId = timestamp();
  const t0 = Date.now();

  saveTaskState({ status: 'running', phase: 'grab_booking_start' });

  if (!preLoaded) {
    // 测试模式（--skip-wait-until-9）：需要自己导航
    logger.log(`导航到酒店页: ${HOTEL_URL}`);
    await page.goto(HOTEL_URL, { waitUntil: 'domcontentloaded' });
    await closeKnownPopups(page, logger);
    const pickerOpened = await openTimePicker(page, logger);
    if (!pickerOpened) throw new Error('时间选择器未打开');
    await page.waitForTimeout(300);
  } else {
    logger.log('使用预加载页面，跳过导航');
  }

  const t1 = Date.now();
  logger.log(`⚡ 预热耗时: ${t1 - t0}ms`);

  // 选日期时间（单次 evaluate 合并操作）
  logger.log(`目标日期: ${formatTargetDateLabel(targetDate)} 7:00`);
  const label = formatTargetDateLabel(targetDate);
  const dtResult = await page.evaluate(({ label, targetTime }) => {
    function norm(v) { return String(v || '').replace(/\s+/g, '').trim(); }
    function findExactText(text) {
      const n = text.replace(/\s+/g, '');
      return Array.from(document.querySelectorAll('a,button,span,div,li,p,input')).find(node => norm(node.innerText || node.value) === n);
    }
    const dateEl = findExactText(label);
    if (dateEl) dateEl.click();
    const timeEl = findExactText(targetTime);
    if (timeEl) timeEl.click();
    const confirmEl = findExactText('确定选择');
    if (confirmEl) confirmEl.click();
    return { date: !!dateEl, time: !!timeEl, confirm: !!confirmEl };
  }, { label, targetTime: '7:00' });

  if (!dtResult.date) {
    logger.log('目标日期未找到，尝试选第一个可用日期');
    const dtResult2 = await page.evaluate(({ targetTime }) => {
      const nodes = Array.from(document.querySelectorAll('a,button,span,div,li,p'));
      const dateNodes = nodes.filter(n => /^\u661F\u671F.\d{2}\u6708\d{2}\u65E5$/.test((n.innerText || '').replace(/\s+/g, '')));
      if (!dateNodes.length) return { date: false };
      dateNodes[0].click();
      const timeEl = nodes.find(n => (n.innerText || n.value || '').trim() === targetTime);
      if (timeEl) timeEl.click();
      const confirmEl = nodes.find(n => (n.innerText || '').trim() === '确定选择');
      if (confirmEl) confirmEl.click();
      return { date: true, time: !!timeEl, confirm: !!confirmEl };
    }, { targetTime: '7:00' });
    logger.log('备选结果: ' + JSON.stringify(dtResult2));
    if (!dtResult2.date) throw new Error('没有任何可选日期');
  }

  const t2 = Date.now();
  logger.log(`⚡ 选日期时间耗时: ${t2 - t1}ms`);

  // 点击预定（最小延迟）
  logger.log('点击预定...');
  const booked = await page.evaluate(targetText => {
    const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
    const booking = document.querySelector('a.booking');
    if (booking) { booking.click(); return 'selector:a.booking'; }
    const btn = Array.from(document.querySelectorAll('a,button,span,div,input,p')).find(n => norm(n.innerText || n.value) === targetText);
    if (btn) { btn.click(); return `text:${targetText}`; }
    return 'not-found';
  }, '预定');

  const t3 = Date.now();
  logger.log(`⚡ 预定点击耗时: ${t3 - t2}ms`);
  logger.log(`⚡ 预约总耗时: ${t3 - t0}ms`);

  // 等待页面响应并检查结果
  await page.waitForTimeout(800);
  const pageStatus = await page.evaluate(() => {
    const url = window.location.href;
    const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
    const body = document.body?.innerText || '';
    const errorNode = Array.from(document.querySelectorAll('a,button,span,div,p,li')).find(n => {
      const t = norm(n.innerText || '');
      return t.includes('未下场') || t.includes('未使用') || t.includes('请您使用后');
    });
    const submitNode = Array.from(document.querySelectorAll('a,button,span,div,input,p')).find(n => {
      const t = norm(n.innerText || n.value || '');
      return t.includes('提交订单');
    });
    return {
      url, isLoginPage: url.includes('/user/login'), isCreateOrder: url.includes('createOrder'),
      errorText: errorNode ? norm(errorNode.innerText) : null, hasSubmitButton: !!submitNode,
      bodySnippet: norm(body).substring(0, 300),
    };
  }).catch(() => ({ url: page.url(), isLoginPage: false, unknown: true, errorText: null, hasSubmitButton: false }));
  logger.log(`预定后页面状态: ${JSON.stringify(pageStatus)}`);

  let errorPopup = pageStatus.errorText;
  let submitted = false;
  if (pageStatus.hasSubmitButton) {
    await closeKnownPopups(page, logger);
    submitted = await clickTextSmart(page, '提交订单', logger);
    logger.log(`提交订单点击结果: ${submitted}`);
    await page.waitForTimeout(800);
  } else if (errorPopup) {
    logger.log(`检测到订单错误(已知现象): ${errorPopup}`);
    await page.waitForTimeout(2000);
  }

  await saveScreenshot(page, runId, 'grab-booking-result', logger);
  const bookingResult = { booked, submitted, errorPopup, finalUrl: page.url(), pageStatus };

  if (errorPopup) {
    logger.log('预定结果: ' + errorPopup + '（已知现象）');
  } else if (submitted) {
    logger.log('🎉 预定成功！');
  } else {
    logger.log('预定结果: ' + JSON.stringify(bookingResult));
  }

  saveTaskState({
    status: 'done',
    phase: 'grab_finished',
    bookingResult,
    currentUrl: page.url(),
  });
}

// ── 主流程 ─────────────────────────────────────────
async function main() {
  const opts = parseArgs();
  const runId = timestamp();
  const logger = createLogger(path.join(LOG_DIR, `${runId}-grab.log`));

  const targetDate = resolveTargetDate(opts.targetDate);
  logger.log(`═══════════════════════════════════════`);
  logger.log(`Venue 预约脚本启动`);
  logger.log(`目标: ${formatTargetDateLabel(targetDate)}`);
  logger.log(`当前: ${humanTime()}`);
  logger.log(`═══════════════════════════════════════`);

  const { context, page } = await launchVenueContext({ headless: !opts.headed });

  try {
    await injectHelper(page, logger);

    // Phase 1: 登录
    logger.log('── Phase 1: 登录 ──');
    const activePage = await doLogin(context, page, logger, { readMessages: opts.readMessages });

    // Phase 2: 等待 9:00（含预热）
    let preLoaded = false;
    if (!opts.skipWait) {
      logger.log('── Phase 2: 等待 9:00 ──');
      const HOTEL_URL = HOTELS.shangriLa.url;
      logger.log('提前导航到酒店页...');
      await activePage.goto(HOTEL_URL, { waitUntil: 'domcontentloaded' });
      await closeKnownPopups(activePage, logger);

      // 预开时间选择器，9:00 到了直接选
      logger.log('预开时间选择器...');
      const pickerOpened = await openTimePicker(activePage, logger);
      if (pickerOpened) {
        preLoaded = true;
        logger.log('✅ 时间选择器已预开，9:00 到后将立即预约');
      } else {
        logger.log('⚠️ 时间选择器预开失败，9:00 时将重试');
      }

      await waitUntilNineAM(logger);

      // 9:00 前最后一刻：如果 picker 被关闭了（超时/弹窗），重新打开
      if (preLoaded) {
        const pickerVisible = await activePage.evaluate(() => {
          const el = document.querySelector('#doc-select-1');
          return el && getComputedStyle(el.closest('.doc-select-wrap, .doc-select, [class*="select"]') || el).display !== 'none';
        }).catch(() => false);
        if (!pickerVisible) {
          logger.log('时间选择器已关闭，重新打开...');
          await openTimePicker(activePage, logger);
        }
      }
    }

    // Phase 3: 预约
    logger.log('── Phase 3: 预约 ──');
    await doBooking(activePage, logger, targetDate, { preLoaded });

    logger.log('═══════════════════════════════════════');
    logger.log('预约流程结束');
    logger.log('═══════════════════════════════════════');
  } catch (err) {
    saveTaskState({ status: 'error', phase: 'grab_error', error: err.message });
    await dumpDebugArtifacts(page, runId, 'grab-failure', logger).catch(() => null);
    logger.log('❌ 错误: ' + err.message);
    throw err;
  } finally {
    await context.close().catch(() => null);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
