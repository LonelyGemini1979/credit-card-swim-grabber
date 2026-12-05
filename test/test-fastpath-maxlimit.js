/**
 * test-fastpath-maxlimit.js — 针对 2026-10-24 P0 修复的回归测试
 *
 * 覆盖：
 *   1. pageStateScript.maxLimit 精确匹配：仅"已达最大限额|名额已满|已约满"判满，
 *      单纯含"名额"（如"未到名额开放时间""本月剩余名额"）不再误判。
 *   2. fastpath 就绪检查 fire 前不早退：mock 订单页 body 含"名额已满"（maxLimit=true）
 *      但仍有提交按钮时，fire 时刻前不再因 max-limit 提前回退 UI，而是 break 进入
 *      dry-run 就绪待发（dry-run 不点真实提交）。
 *
 * 用法: node test/test-fastpath-maxlimit.js
 */
const path = require('path');
const { chromium } = require('playwright');
const { fastpathBook, pageStateScript } = require('../src/venue-fastpath');

const mockMaxUrl = 'file://' + path.resolve(__dirname, 'mock-createorder-maxlimit.html');
let pass = 0, fail = 0;
function assert(cond, name) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}`); }
}

const logger = { log: m => console.log('  [log] ' + m) };

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  // ── T1: maxLimit 精确匹配 ──
  console.log('\nT1: pageStateScript.maxLimit 精确匹配');
  const evalMax = async bodyText => {
    await page.setContent(`<html><body>${bodyText}</body></html>`);
    return (await page.evaluate(pageStateScript)).maxLimit;
  };
  assert(await evalMax('已达最大限额') === true, '"已达最大限额" → maxLimit=true');
  assert(await evalMax('名额已满') === true, '"名额已满" → maxLimit=true');
  assert(await evalMax('已约满') === true, '"已约满" → maxLimit=true');
  assert(await evalMax('未到名额开放时间') === false, '"未到名额开放时间"（仅含"名额"）→ maxLimit=false（回归：旧逻辑误判 true）');
  assert(await evalMax('本月剩余 3 次名额 预订') === false, '"本月剩余…名额…预订"（仅含"名额"）→ maxLimit=false（回归：旧逻辑误判 true）');
  assert(await evalMax('') === false, '空正文 → maxLimit=false');

  // ── T2: fire 后看到"已满"立即回退（v2 语义）──
  // 【v2 变更】订单页在 fire 之后才打开，页面显示"名额已满"即真满（放号已过，
  // 不存在 v1 预埋时代"放号前旧名额满"的歧义）→ 应立即以 max-limit 回退 UI，
  // 不再等待、不提交。
  console.log('\nT2: fastpath fire 后因 max-limit 立即回退（dry-run）');
  const fireAt = Date.now() + 1000;
  const r = await fastpathBook(page, logger, 'shangriLa', new Date('2026-08-31T00:00:00+08:00'), '7:00', {
    dryRun: true,
    fireAtMs: fireAt,
    overrideUrl: mockMaxUrl,
  });
  assert(r.tried === true, 'tried=true');
  assert(r.ok === false && r.reason === 'max-limit', `fire 后因 max-limit 立即回退（reason=${r.reason}）`);
  assert(!r.orderId, '未产生订单');
  const submittedAt = await page.evaluate(() => window.__fastpathSubmittedAt).catch(() => null);
  assert(submittedAt === null || submittedAt === undefined, '未点击提交（不消耗权益）');

  await browser.close();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
