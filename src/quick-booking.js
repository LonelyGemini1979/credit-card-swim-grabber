#!/usr/bin/env node
/**
 * 快速预约脚本 - 复用已有 cookie，跳过登录
 * 直接启动 Chromium + 注入 auth.json cookies + 执行 booking
 */
const fs = require('fs');
const path = require('path');
const { launchVenueContext } = require('./browser');
const { createLogger, timestamp } = require('./utils');
const { LOG_DIR, STATE_DIR, HOTELS } = require('./config');
const {
  injectHelper, closeKnownPopups, openTimePicker, pickDateAndTime,
  clickBookingFlow, saveScreenshot, dumpStorageState, saveTaskState,
} = require('./venue-flow');

function parseArgs() {
  const args = process.argv.slice(2);
  const get = (flag) => { const i = args.indexOf(flag); return i >= 0 && args[i+1] ? args[i+1] : null; };
  return { task: get('--task') || 'monday' };
}

const TASKS = {
  monday: { primary: HOTELS.shangriLa },
  saturday: { primary: HOTELS.intercontinentalExpo },
};

async function main() {
  const opts = parseArgs();
  const runId = timestamp();
  const logger = createLogger(path.join(LOG_DIR, `${runId}-quick-booking.log`));
  const task = TASKS[opts.task];

  // 从 auth.json 读取 cookies
  const authFile = path.join(STATE_DIR, 'auth.json');
  if (!fs.existsSync(authFile)) throw new Error('auth.json 不存在，请先运行登录流程');
  const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
  const venueCookies = auth.cookies.filter(c => c.domain.includes('venue'));
  logger.log('从 auth.json 加载 ' + venueCookies.length + ' 个 venue cookies');
  venueCookies.forEach(c => logger.log('  ' + c.name + ' present=' + Boolean(c.value)));

  // 如果有 pre-jump-cookies.json（更完整的），优先用
  const preJumpFile = path.join(STATE_DIR, 'pre-jump-cookies.json');
  let useCookies = venueCookies;
  if (fs.existsSync(preJumpFile)) {
    const preJump = JSON.parse(fs.readFileSync(preJumpFile, 'utf8'));
    if (preJump.length > venueCookies.length) {
      logger.log('使用 pre-jump-cookies.json 的 ' + preJump.length + ' 个 cookies（更完整）');
      preJump.forEach(c => logger.log('  ' + c.name + ' present=' + Boolean(c.value)));
      useCookies = preJump;
    }
  }

  // 启动 Chromium 并注入 cookies
  logger.log('启动 Playwright Chromium...');
  const { context, page } = await launchVenueContext({ headless: false, forceChromium: true });
  await context.addCookies(useCookies);
  logger.log('cookies 已注入');

  try {
    await injectHelper(page, logger);

    // 导航到酒店页
    logger.log('导航到: ' + task.primary.url);
    await page.goto(task.primary.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(500);

    // 检查是否被踢到登录页
    const url = page.url();
    if (url.includes('/user/login')) {
      logger.log('❌ 被踢到登录页，cookie 已过期');
      await saveScreenshot(page, runId, 'quick-booking-login-required', logger);
      throw new Error('Cookie 已过期，需要重新登录');
    }
    logger.log('✅ 登录态有效，当前 URL: ' + url);

    await closeKnownPopups(page, logger);
    const pickerOpened = await openTimePicker(page, logger);
    if (!pickerOpened) throw new Error('时间选择器未打开');

    const dtResult = await pickDateAndTime(page, logger);
    logger.log('日期时间选择: ' + JSON.stringify(dtResult));

    const bookingResult = await clickBookingFlow(page, logger);
    await page.waitForTimeout(1000);
    await saveScreenshot(page, runId, 'quick-booking-result', logger);
    await dumpStorageState(context, logger);

    logger.log('最终 URL: ' + page.url());
    logger.log('预定结果: ' + JSON.stringify(bookingResult));
    saveTaskState({ status: 'done', phase: 'quick_booking_done', bookingResult, currentUrl: page.url() });
    console.log(JSON.stringify(bookingResult));
  } finally {
    await context.close().catch(() => null);
  }
}

main().catch(e => { console.error(e.message); process.exit(1); });
