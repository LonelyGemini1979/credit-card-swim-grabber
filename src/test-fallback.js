const { chromium } = require('playwright');
const { launchVenueContext } = require('./browser');
const {
  closeKnownPopups, openTimePicker, pickDateAndTime, clickBookingFlow, saveScreenshot,
} = require('./venue-flow');
const { createLogger, timestamp, getTargetBookingDate, getFallbackBookingDate, formatTargetDateLabel } = require('./utils');

(async () => {
  const runId = timestamp();
  const logger = { log: (...args) => console.log('[' + new Date().toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai'}) + '] ' + args.join(' ')) };

  const weekday = new Date().getDay();
  const primaryDate = getTargetBookingDate();
  const primaryDateLabel = formatTargetDateLabel(primaryDate);
  const fallbackDate = getFallbackBookingDate();
  const fallbackDateLabel = formatTargetDateLabel(fallbackDate);
  const FALLBACK_HOTEL = weekday === 1
    ? { name: '上海浦东HotelE酒店', url: 'https://gym.venue.com/mer/item/info?mer_item_id=10205271000088' }
    : { name: 'HotelB酒店', url: 'https://gym.venue.com/mer/item/info?mer_item_id=10205271000199' };

  logger.log(`今天是周${['日','一','二','三','四','五','六'][weekday]}，主酒店日期: ${primaryDateLabel}，回退: ${FALLBACK_HOTEL.name}(${fallbackDateLabel})`);

  // 导出 cookies + localStorage
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = browser.contexts()[0];
  const cookies = await ctx.cookies();
  const bd = cookies.filter(c => c.domain.includes('venue'));
  logger.log('导出 ' + bd.length + ' cookies');
  let ls = '{}';
  for (const p of ctx.pages()) {
    if (p.url().includes('venue.com') && !p.isClosed() && !p.url().includes('/user/login')) {
      ls = await p.evaluate(() => JSON.stringify(localStorage));
      break;
    }
  }
  browser.close();

  // 启动 Chromium
  const { context: fastCtx, page } = await launchVenueContext({ headless: false, forceChromium: true });
  await fastCtx.addCookies(bd);
  await page.goto('https://gym.venue.com/', { waitUntil: 'domcontentloaded' });
  await page.evaluate((l) => { const d = JSON.parse(l); for (const [k,v] of Object.entries(d)) localStorage.setItem(k, v); }, ls);
  await page.waitForTimeout(500);

  // 主酒店
  logger.log('=== 主酒店: 上海HotelA ===');
  await page.goto('https://gym.venue.com/mer/item/info?mer_item_id=10205271000090', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(300);
  await closeKnownPopups(page, logger);
  const tp1 = await openTimePicker(page, logger);
  if (tp1) {
    const dt1 = await pickDateAndTime(page, logger, primaryDate);
    logger.log('主酒店 日期时间: ' + JSON.stringify(dt1));
    await page.waitForTimeout(500);
    const r1 = await clickBookingFlow(page, logger);
    await page.waitForTimeout(800);
    await saveScreenshot(page, runId, 'primary', logger);
    logger.log('主酒店结果: ' + JSON.stringify({ booked: r1.booked, submitted: r1.submitted, errorPopup: r1.errorPopup }));
    if (r1.submitted || (r1.errorPopup && r1.errorPopup.includes('未下场'))) {
      logger.log('✅ 主酒店成功！URL: ' + page.url());
      await fastCtx.close().catch(() => null);
      return;
    }
  }

  // 回退
  logger.log('=== 回退: ' + FALLBACK_HOTEL.name + ' ===');
  await page.goto(FALLBACK_HOTEL.url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(300);
  await closeKnownPopups(page, logger);
  const tp2 = await openTimePicker(page, logger);
  if (tp2) {
    const dt2 = await pickDateAndTime(page, logger, fallbackDate);
    logger.log('回退 日期时间: ' + JSON.stringify(dt2));
    await page.waitForTimeout(500);
    const r2 = await clickBookingFlow(page, logger);
    await page.waitForTimeout(800);
    await saveScreenshot(page, runId, 'fallback', logger);
    logger.log('回退结果: ' + JSON.stringify({ booked: r2.booked, submitted: r2.submitted, errorPopup: r2.errorPopup }));
    if (r2.submitted || (r2.errorPopup && r2.errorPopup.includes('未下场'))) {
      logger.log('✅ 回退酒店成功！URL: ' + page.url());
    } else {
      logger.log('❌ 回退也失败了。URL: ' + page.url());
    }
  } else {
    logger.log('⚠️ 回退时间选择器未打开');
  }

  logger.log('=== 测试结束 ===');
  await fastCtx.close().catch(() => null);
})();
