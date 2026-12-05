/**
 * fastpath-probe-postkey.js — post_key 溯源探针（2026-12-05）
 *
 * 目的：真实跑一遍 fastpath v2 完整链路（详情页预热 → createOrder 跳转），
 *       让增强版抓包器记录 GET 导航链 + post_key 在哪个响应体里下发。
 * 目标：HotelA 2026-12-07 7:00（当日已满，不会真扣名额）。
 * 用法：node test/fastpath-probe-postkey.js
 */
const path = require('path');
const { createLogger, timestamp } = require('../src/utils');
const { fastpathBook } = require('../src/venue-fastpath');
const { launchVenueContext } = require('../src/browser');

(async () => {
  const logger = createLogger(path.join(__dirname, '..', 'logs', `${timestamp()}-fastpath-postkey-probe.log`));
  logger.log('=== post_key 溯源探针：HotelA 2026-12-07 7:00（已满，预期 max-limit/order-not-found） ===');

  const { context, page } = await launchVenueContext({ headless: false, forceChromium: true });

  const targetDate = new Date('2026-12-07T00:00:00+08:00');
  const fireAtMs = Date.now() + 5000;
  const r = await fastpathBook(page, logger, 'shangriLa', targetDate, '7:00', {
    force: true,
    fireAtMs,
  });

  logger.log(`=== 结果: tried=${r.tried} ok=${r.ok} reason=${r.reason || '-'} orderId=${r.orderId || '-'} finalUrl=${r.finalUrl || '-'} ===`);

  await page.waitForTimeout(2000);
  await context.close();
  process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
