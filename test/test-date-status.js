/**
 * test-date-status.js — 日期状态解析纯函数单元测试（2026-09-12 优化配套）
 *
 * 覆盖 utils.parseDateStatusFromDebug / formatDateStatusLine / targetDateKey：
 *   1. 09-12 实战日志 dateDebug 原文（HotelA：三日均已约满）
 *   2. HotelB日志原文（三日均可约）
 *   3. 混合状态 + 多节点（DIV 长文本与 LI 短文本并存，取并集，后者覆盖前者一致）
 *   4. 非法/空输入容错
 *   5. formatDateStatusLine 输出格式
 *   6. targetDateKey 与页面文本 key 对齐
 *
 * 用法: node test/test-date-status.js
 */
const { parseDateStatusFromDebug, formatDateStatusLine, targetDateKey } = require('../src/utils');

let pass = 0, fail = 0;
function assert(cond, name) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}`); }
}

// ── T1: 09-12 HotelA dateDebug 原文（截取真实节点）──
console.log('\nT1: HotelA dateDebug（全部已约满）');
const shangriLaDebug = [
  { text: '星期日09月13日已约满星期一09月14日已约满星期二09月15日已约满向←滑动日期可选择更多暂无可预约日期，请选择其它酒店', visible: true, tag: 'DIV' },
  { text: '星期日09月13日已约满星期一09月14日已约满星期二09月15日已约满', visible: true, tag: 'DIV' },
  { text: '星期日09月13日已约满', visible: true, tag: 'LI' },
  { text: '09月13日', visible: true, tag: 'SPAN' },
  { text: '星期一09月14日已约满', visible: true, tag: 'LI' },
  { text: '星期二09月15日已约满', visible: true, tag: 'LI' },
];
const m1 = parseDateStatusFromDebug(shangriLaDebug);
assert(Object.keys(m1).length === 3, `解析出 3 个日期（实际 ${Object.keys(m1).length}）`);
assert(m1['09月13日'] && m1['09月13日'].status === '已约满', '09月13日=已约满');
assert(m1['09月14日'] && m1['09月14日'].status === '已约满', '09月14日=已约满');
assert(m1['09月15日'] && m1['09月15日'].status === '已约满', '09月15日=已约满');
assert(m1['09月13日'].label === '星期日09月13日', 'label 保留星期前缀');
// 整酒店跳过判定等价条件
const targets = [new Date('2026-09-13T00:00:00+08:00'), new Date('2026-09-14T00:00:00+08:00')];
const allFull = targets.every(d => m1[targetDateKey(d)]?.status === '已约满');
assert(allFull === true, 'HotelA 周日+周一 两个目标日期均约满 → 整酒店跳过条件成立');

// ── T2: HotelB dateDebug 原文（全部可约）──
console.log('\nT2: HotelB dateDebug（全部可约）');
const expoDebug = [
  { text: '星期日09月13日可约星期一09月14日可约星期二09月15日可约向←滑动日期可选择更多6:007:008:00', visible: true, tag: 'DIV' },
  { text: '星期日09月13日可约', visible: true, tag: 'LI' },
];
const m2 = parseDateStatusFromDebug(expoDebug);
assert(m2['09月13日'] && m2['09月13日'].status === '可约', '09月13日=可约');
assert(m2['09月14日'] && m2['09月14日'].status === '可约', '09月14日=可约');
assert(m2['09月15日'] && m2['09月15日'].status === '可约', '09月15日=可约');
const anyFull = [m2['09月13日'], m2['09月14日']].some(x => x.status === '已约满');
assert(anyFull === false, 'HotelB 周日+周一 不满足跳过条件');

// ── T3: 混合状态 ──
console.log('\nT3: 混合状态');
const mixed = [
  { text: '星期日09月13日已约满星期一09月14日可约', visible: true, tag: 'DIV' },
];
const m3 = parseDateStatusFromDebug(mixed);
assert(m3['09月13日'].status === '已约满' && m3['09月14日'].status === '可约', '同一文本内混合状态逐项解析正确');

// ── T4: 容错 ──
console.log('\nT4: 容错');
assert(Object.keys(parseDateStatusFromDebug(null)).length === 0, 'null 输入返回空对象');
assert(Object.keys(parseDateStatusFromDebug([])).length === 0, '空数组返回空对象');
assert(Object.keys(parseDateStatusFromDebug([{ text: '09月13日' }, { text: '' }, null])).length === 0, '无状态后缀/空文本/null 项被忽略');
const m4 = parseDateStatusFromDebug([{ text: '星期日9月13日已约满' }]);
assert(m4['09月13日'] && m4['09月13日'].status === '已约满', '非补零日期 9月13日 归一化为 09月13日');

// ── T5: 日志格式 ──
console.log('\nT5: formatDateStatusLine');
const line = formatDateStatusLine(m1);
assert(line === '星期日09月13日=已约满 星期一09月14日=已约满 星期二09月15日=已约满', `单行日志格式正确: ${line}`);

// ── T6: targetDateKey ──
console.log('\nT6: targetDateKey');
assert(targetDateKey(new Date('2026-09-13T00:00:00+08:00')) === '09月13日', 'targetDateKey 补零输出 09月13日');
assert(targetDateKey(new Date('2026-11-03T00:00:00+08:00')) === '11月03日', 'targetDateKey 补零输出 11月03日');

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
