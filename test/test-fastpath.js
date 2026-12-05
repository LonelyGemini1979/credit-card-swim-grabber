/**
 * test-fastpath.js — 快路径分支逻辑自测（本地 mock createOrder 页，dry-run 不点真实提交）
 *
 * 覆盖：
 *   1. dry-run：走到"就绪待发"，验证守时精度（fireAtMs 覆盖为 now+1.5s），绝不点击提交
 *   2. mock 提交（overrideUrl 指向本地 mock 页，点的是 mock 按钮非真实站点）：
 *      验证联系人填写、armed 提交、oid 提取
 *   3. buildCreateOrderUrl 生成的 URL 与 2026-08-29 实战日志一致
 *   4. 快路径开关：regent/intercontinentalExpo 返回 tried=false
 *
 * 用法: node test/test-fastpath.js
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const { buildCreateOrderUrl, HOTELS } = require('../src/config');
const { fastpathBook, waitForFireTime } = require('../src/venue-fastpath');

const mockUrl = 'file://' + path.resolve(__dirname, 'mock-createorder.html');
let pass = 0, fail = 0;
function assert(cond, name) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}`); }
}

const logger = { log: m => console.log('  [log] ' + m) };

(async () => {
  // ── T1: URL 构造正确性（对照实战日志；2026-09-12 修复：域名改为 gym，与 UI 流程同源）──
  console.log('\nT1: buildCreateOrderUrl');
  const d = new Date('2026-08-31T00:00:00+08:00');
  const url = buildCreateOrderUrl('shangriLa', d, '7:00');
  assert(url === 'https://gym.venue.com/orders/fitnessslot/createOrder?mer_item_id=10205271000090&mer_id=1020527&book_day=2026-08-31&hour=7%3A00&validTimeStar=6%3A00&validTimeEnd=22%3A00',
    'shangriLa URL 用 gym 域（与酒店详情页同源）,参数与实战日志一致 (hour URL 编码为 7%3A00)');
  assert(!url.includes('wellness.venue.com'), 'fastpath URL 不再使用 wellness 域（跨域直开曾致 submit-button-not-ready）');
  const urlIC = buildCreateOrderUrl('intercontinentalExpo', d, '7:00');
  assert(urlIC.includes('validTimeEnd=21%3A00'), 'HotelB validTimeEnd=21:00');

  // ── T2: fastpath 开关 ──
  console.log('\nT2: fastpath 开关');
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const r2 = await fastpathBook(page, logger, 'regent', d, '7:00', {});
  assert(r2.tried === false && /fastpath-disabled/.test(r2.reason), 'regent(fastpath:false) 返回 tried=false');
  const r2b = await fastpathBook(page, logger, 'intercontinentalExpo', d, '7:00', {});
  assert(r2b.tried === false, 'intercontinentalExpo(fastpath:false) 返回 tried=false');

  // ── T3: dry-run 全流程（mock 页 + 1.2s 后发射，不点击提交）──
  console.log('\nT3: fastpath dry-run（mock 页，验证守时精度，不提交）');
  const fireAt = Date.now() + 1500;
  const t3start = Date.now();
  const r3 = await fastpathBook(page, logger, 'shangriLa', d, '7:00', {
    dryRun: true,
    fireAtMs: fireAt,
    overrideUrl: mockUrl,
  });
  assert(r3.tried === true, 'dry-run: tried=true（酒店开关生效）');
  assert(r3.ok === true && r3.dryRun === true, 'dry-run: ok=true dryRun=true');
  // 【v2】mock(overrideUrl) 分支不执行守时（守时只在真实流程 fire→跳订单页之间），
  // 守时精度由 T5 独立验证；这里不再断言 driftMs。
  const submittedAt = await page.evaluate(() => window.__fastpathSubmittedAt).catch(() => null);
  assert(submittedAt === null || submittedAt === undefined, 'dry-run: 未点击提交按钮（不消耗权益）');
  const nameVal = await page.evaluate(() => document.querySelector('#username')?.value).catch(() => '');
  assert(nameVal === '联系人', `dry-run: 联系人姓名已预填 (${nameVal})`);

  // ── T4: mock 提交（本地 mock 按钮，非真实站点）──
  console.log('\nT4: fastpath mock 提交（本地 mock 按钮）');
  const page2 = await browser.newPage();
  const fireAt2 = Date.now() + 1000;
  const r4 = await fastpathBook(page2, logger, 'shangriLa', d, '7:00', {
    dryRun: false,
    fireAtMs: fireAt2,
    overrideUrl: mockUrl,
  });
  assert(r4.tried === true, 'mock 提交: tried=true');
  assert(r4.ok === true, `mock 提交: ok=true (reason=${r4.reason})`);
  assert(r4.orderId === '987654321', `mock 提交: orderId 提取正确 (${r4.orderId})`);
  assert(r4.finalUrl.includes('mock-order-detail'), `mock 提交: 跳转到订单详情页 (${r4.finalUrl})`);
  // 【v2】mock 分支守时断言移除（理由同 T3 注释）

  // ── T5: 守时函数独立精度（10 次采样）──
  console.log('\nT5: waitForFireTime 精度采样');
  const drifts = [];
  for (let i = 0; i < 10; i++) {
    const target = Date.now() + 200;
    const drift = await waitForFireTime(target, null);
    drifts.push(drift);
  }
  const maxDrift = Math.max(...drifts);
  console.log(`  drifts: ${drifts.join(', ')} ms`);
  assert(maxDrift < 15, `10 次采样最大偏差 ${maxDrift}ms < 15ms`);

  await browser.close();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
