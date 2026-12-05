/**
 * fastpath-live-intercontinental.js — 一次性真机测试：用 fastpath v2 真实预订洲际
 *
 * 目的：端到端验证 fastpath v2 的「下单成功」分支（此前只验证过 max-limit 回退）。
 * 做法：复用 state/auth.json 登录态，直接对HotelB 2026-11-09 7:00 发起 fastpath
 *       真实提交（force 跳过洲际的 fastpath 开关，不影响生产配置）。
 * 用法：node test/fastpath-live-intercontinental.js [--target-date=YYYY-MM-DD] [--hour=7:00]
 * 注意：真实消耗 1 次权益（若有待使用订单限制，会如实报告不动现有订单）。
 */
const path = require('path');
const { chromium } = require('playwright');
const { createLogger, timestamp } = require('../src/utils');
const { HOTELS } = require('../src/config');
const { fastpathBook } = require('../src/venue-fastpath');
const { launchVenueContext } = require('../src/browser');

const args = process.argv.slice(2);
const getVal = k => { const a = args.find(x => x.startsWith(`--${k}=`)); return a ? a.split('=').slice(1).join('=') : null; };
const targetDateStr = getVal('target-date') || '2026-11-09';
const hour = getVal('hour') || '7:00';
const targetDate = new Date(`${targetDateStr}T00:00:00+08:00`);

(async () => {
  const logger = createLogger(path.join(__dirname, '..', 'logs', `${timestamp()}-fastpath-live-ic.log`));
  logger.log(`=== fastpath v2 真机预订测试：HotelB ${targetDateStr} ${hour} ===`);

  const { context, page } = await launchVenueContext({ headless: false, forceChromium: true });

  // fire 设在 5 秒后：给详情页预热留时间，然后 fire（现在已过 09:15，随时都是"放号后"）
  const fireAtMs = Date.now() + 5000;
  const r = await fastpathBook(page, logger, 'intercontinentalExpo', targetDate, hour, {
    force: true,
    fireAtMs,
  });

  logger.log(`=== 结果: tried=${r.tried} ok=${r.ok} reason=${r.reason || '-'} orderId=${r.orderId || '-'} finalUrl=${r.finalUrl || '-'} ===`);

  if (r.ok) {
    // 订单列表核验（与生产流程同款）：打开订单列表确认 oid 真实存在
    await page.goto('https://wellness.venue.com/user/orders/lists?status=all&cid=121', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
    await page.waitForTimeout(2500);
    const body = await page.evaluate(() => document.body.innerText).catch(() => '');
    const found = r.orderId && body.includes(r.orderId);
    logger.log(`订单核验: ${found ? `✅ 列表中存在 ${r.orderId}` : `⚠️ 列表未见 ${r.orderId}（快照: ${body.substring(0, 200)}）`}`);
  }

  await page.waitForTimeout(3000);
  await context.close();
  process.exit(r.ok ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
