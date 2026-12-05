'use strict';
/**
 * test-order-list-verified.js — 验证 clickBookingFlow 的 order-backed verified 判定（纯函数 + DOM 提取）
 *
 * 覆盖：
 *   1. getOrderIdFromUrl：从订单详情/列表 URL 提取 oid
 *   2. orderCardHasCreatedStatus：列表状态标签判定（待使用/确认中=true，已退订/已完成/已取消=false）
 *   3. matchOrderListCard：目标酒店+日期(+可选时间) 卡片匹配
 *      - HotelB 10-26 "待使用" 新订单 → 匹配（verified 证据）
 *      - 同日 "已退订" 订单 → 不匹配（已取消不算成功）
 *      - 不同酒店 / 不同日期 → 不匹配
 *   4. extractOrderCardsFromList：从真实结构的 mock 列表页提取叶子卡片（含 tab <li> 排除）
 *
 * 用法: node test/test-order-list-verified.js
 */
const path = require('path');
const { chromium } = require('playwright');
const {
  getOrderIdFromUrl,
  orderCardHasCreatedStatus,
  matchOrderListCard,
  extractOrderCardsFromList,
} = require('../src/venue-flow');

let pass = 0, fail = 0;
function assert(cond, name) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}`); }
}

// ── 1. getOrderIdFromUrl ──
console.log('\nT1: getOrderIdFromUrl');
assert(getOrderIdFromUrl('https://wellness.venue.com/user/orders/detail?oid=w0zk26102612345678&status=all&cid=121') === 'w0zk26102612345678',
  '从订单详情 URL 提取 oid');
assert(getOrderIdFromUrl('https://wellness.venue.com/user/orders/detail?orderId=abc123') === 'abc123',
  '从 orderId 参数提取');
assert(getOrderIdFromUrl('https://wellness.venue.com/mer/item/info?mer_item_id=10205271000199') === '',
  '无 oid 参数的 URL 返回空串');
assert(getOrderIdFromUrl('not a url') === '',
  '非法 URL 返回空串（不抛异常）');

// ── 2. orderCardHasCreatedStatus ──
console.log('\nT2: orderCardHasCreatedStatus');
assert(orderCardHasCreatedStatus('待使用 订单号：w0zk 酒店 HotelB酒店') === true, '待使用 → true');
assert(orderCardHasCreatedStatus('确认中 订单号：w0zk 酒店 HotelB酒店') === true, '确认中 → true');
assert(orderCardHasCreatedStatus('待付款 订单号：w0zk 酒店 HotelB酒店') === true, '待付款 → true');
assert(orderCardHasCreatedStatus('已退订 订单号：w0zk 酒店 HotelB酒店') === false, '已退订 → false');
assert(orderCardHasCreatedStatus('退订中 订单号：w0zk') === false, '退订中 → false');
assert(orderCardHasCreatedStatus('已取消 订单号：w0zk') === false, '已取消 → false');
assert(orderCardHasCreatedStatus('已完成 订单号：w0zk 酒店 HotelB酒店') === false, '已完成 → false（历史已使用订单不算新下单）');

// ── 3. matchOrderListCard ──
console.log('\nT3: matchOrderListCard');
const target = { hotelName: 'HotelB酒店', targetDateLabel: '星期一 10月26日', targetTime: '7:00' };
const freshCard = '待使用 订单号：w0zk26102612345678 酒店 HotelB酒店 预订日期：2026-10-26 数量：1 预订总额：¥0 支付金额：0 订单详情 再次预订';
const cancelledCard = '已退订 订单号：w0zk26102490445374 酒店 HotelB酒店 预订日期：2026-10-26 数量：1 预订总额：¥0 支付金额：0 订单详情 重新预订';
assert(matchOrderListCard(freshCard, target) === true, '世博 10-26 待使用新订单 → 匹配（verified 证据）');
assert(matchOrderListCard(cancelledCard, target) === false, '世博 10-26 已退订订单 → 不匹配（已取消不算成功）');
assert(matchOrderListCard('待使用 订单号：w0zk 酒店 上海HotelA酒店 预订日期：2026-10-26', target) === false, '不同酒店 → 不匹配');
assert(matchOrderListCard('待使用 订单号：w0zk 酒店 HotelB酒店 预订日期：2026-10-23', target) === false, '不同日期 → 不匹配');
assert(matchOrderListCard('待使用 订单号：w0zk 酒店 HotelB酒店 预订日期：2026-10-26 时间 7:00', target) === true, '列表卡片含时间且匹配 → 匹配');
assert(matchOrderListCard('待使用 订单号：w0zk 酒店 HotelB酒店 预订日期：2026-10-26 时间 8:00', target) === false, '列表卡片含时间但不匹配 → 不匹配');

// ── 4. extractOrderCardsFromList（mock 真实结构列表页）──
console.log('\nT4: extractOrderCardsFromList（mock 真实结构列表页）');
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const mockUrl = 'file://' + path.resolve(__dirname, 'mock-order-list.html');
  await page.goto(mockUrl, { waitUntil: 'domcontentloaded' });

  const cards = await extractOrderCardsFromList(page);
  const cardTexts = cards.map(c => c.text);
  assert(cards.length === 3, `提取到 3 张订单卡片（实际 ${cards.length}）`);
  assert(cardTexts.some(t => t.includes('待使用') && t.includes('HotelB酒店') && t.includes('2026-10-26')), '含待使用世博 10-26 卡片');
  assert(cardTexts.some(t => t.includes('已退订')), '含已退订卡片');
  assert(!cardTexts.some(t => t.trim() === '全部订单'), '状态 tab <li>（"全部订单"）被排除');
  // 每张卡片的 hrefs 应含 oid 详情链接
  const fresh = cards.find(c => c.text.includes('待使用'));
  assert(fresh && (fresh.hrefs || []).some(h => h.includes('oid=w0zk26102612345678')), '卡片 hrefs 含 oid 详情链接（可用于匹配 oid）');

  await browser.close();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
