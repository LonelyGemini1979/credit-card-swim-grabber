#!/usr/bin/env node
/**
 * 按需查位脚本 (入口 B)
 *
 * 任何时间运行，指定酒店，扫描未来 N 天里目标时段(默认 7:00)是否可订。
 * 查到第一个可订时段 → 直接下单提交（除非 --dry-run）。
 *
 * 复用已登录的持久化 profile，不走短信登录（登录态失效会直接报错）。
 *
 * 用法:
 *   node src/check-availability.js --hotel shangriLa --days 7
 *   node src/check-availability.js --hotel intercontinentalExpo --days 14 --time 7:00
 *   node src/check-availability.js --hotel regent --days 7 --dry-run        # 只查不订
 *   node src/check-availability.js --hotel shangriLa --date 2026-07-06      # 只查指定某天
 *   node src/check-availability.js --hotel shangriLa --days 7 --any-time    # 任意时段，非只 7:00
 *
 * 酒店 key: shangriLa(HotelA) | intercontinentalExpo(HotelB) | regent(浦东HotelE)
 */
const fs = require('fs');
const path = require('path');
const { launchVenueContext } = require('./browser');
const { createLogger, timestamp, humanTime, formatTargetDateLabel } = require('./utils');
const { LOG_DIR, STATE_DIR, HOTELS, TARGET_TIME_TEXT, PROFILE_DIR } = require('./config');
const {
  injectHelper, closeKnownPopups, openTimePicker,
  clickBookingFlow, saveScreenshot, dumpStorageState, saveTaskState,
} = require('./venue-flow');

function parseArgs() {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const exact = args.find(a => a.startsWith(`${flag}=`));
    if (exact) return exact.slice(flag.length + 1);
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
  };
  return {
    hotel: get('--hotel') || 'shangriLa',
    days: parseInt(get('--days') || '7', 10),
    date: get('--date'),            // 指定某天 YYYY-MM-DD（优先于 --days）
    time: get('--time') || TARGET_TIME_TEXT,
    anyTime: args.includes('--any-time'),
    dryRun: args.includes('--dry-run'),
    headed: !args.includes('--headless'),
    reuseProfile: get('--reuse-profile'),
  };
}

// 生成未来 N 天的日期 label（今天起，含今天）
function upcomingDates(days) {
  const out = [];
  const base = new Date();
  base.setHours(0, 0, 0, 0);
  for (let i = 0; i < days; i++) {
    const d = new Date(base);
    d.setDate(d.getDate() + i);
    out.push(d);
  }
  return out;
}

// 读取时间选择器里【当前可选】的所有日期 + 每个日期下的可订时段
// 返回 [{ dateLabel, times: [...] }]
async function scanPicker(page) {
  return page.evaluate(() => {
    function normC(v) { return String(v || '').replace(/\s+/g, ''); }
    function norm(v) { return String(v || '').replace(/\s+/g, ' ').trim(); }
    function isVisible(node) {
      if (!node) return false;
      const s = window.getComputedStyle(node);
      const r = node.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    }
    // 可点击日期节点：文本形如 星期X MM月DD日（后可带 可约/已约满 等后缀；
    // 页面 LI 的实际文本是 "星期日08月30日可约"，不能要求精确全等）
    const dateNodes = Array.from(document.querySelectorAll('a,button,span,div,li,p'))
      .filter(n => /^星期.\d{2}月\d{2}日/.test(normC(n.innerText)) && isVisible(n) && normC(n.innerText).length < 20);
    return dateNodes.map(n => ({
      dateLabel: norm(n.innerText),
      compact: normC(n.innerText),
      // 判断是否被禁用（常见 disabled / sold-out class）
      disabled: /disabled|sold|gray|grey|full|已满|disable/i.test(n.className || '') ||
                n.getAttribute('aria-disabled') === 'true',
    }));
  });
}

// 选中某日期后，读取该日期下所有可订时段文本
async function readTimesForDate(page, dateCompact) {
  // 先点日期（页面文本带 可约/已约满 后缀，用前缀匹配，且取最内层节点）
  const clickedDate = await page.evaluate((dc) => {
    function normC(v) { return String(v || '').replace(/\s+/g, ''); }
    const els = Array.from(document.querySelectorAll('a,button,span,div,li,p'))
      .filter(n => normC(n.innerText).startsWith(dc) && normC(n.innerText).length < 20);
    // 优先最内层（无子元素的单日期标签，如 SPAN），点击内层才有效
    const el = els.find(n => n.children.length === 0) || els[0];
    if (el) { el.click(); return true; }
    return false;
  }, dateCompact);
  if (!clickedDate) return { clickedDate: false, times: [] };

  await page.waitForTimeout(400);

  const times = await page.evaluate(() => {
    function norm(v) { return String(v || '').replace(/\s+/g, ' ').trim(); }
    function isVisible(node) {
      if (!node) return false;
      const s = window.getComputedStyle(node);
      const r = node.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    }
    // 时段节点：优先 .time-table，退化为形如 H:MM / HH:MM 的短文本
    let nodes = Array.from(document.querySelectorAll('.time-table')).filter(isVisible);
    if (!nodes.length) {
      nodes = Array.from(document.querySelectorAll('a,button,span,div,li,p'))
        .filter(n => /^\d{1,2}:\d{2}$/.test(norm(n.innerText)) && isVisible(n));
    }
    return nodes.map(n => ({
      text: norm(n.innerText),
      disabled: /disabled|sold|gray|grey|full|已满|disable/i.test(n.className || '') ||
                n.getAttribute('aria-disabled') === 'true',
    }));
  });
  return { clickedDate: true, times };
}

// 在已打开的时间选择器里，选中 dateCompact + timeText 并点确定选择
// 注意：点击日期后时段网格(.time-table)是异步重渲染的，必须分两步 evaluate 并等待
async function selectDateTime(page, dateCompact, timeText) {
  // 第 1 步：点日期
  const dateClicked = await page.evaluate((dc) => {
    function normC(v) { return String(v || '').replace(/\s+/g, ''); }
    const el = Array.from(document.querySelectorAll('a,button,span,div,li,p'))
      .find(n => normC(n.innerText) === dc);
    if (el) { el.click(); return true; }
    return false;
  }, dateCompact);
  // 等待时段网格出现（点日期后异步刷新）
  await page.waitForFunction(() => document.querySelectorAll('.time-table').length > 0, { timeout: 5000 }).catch(() => null);
  await page.waitForTimeout(300);
  // 第 2 步：点时段 + 确定选择
  const rest = await page.evaluate((tt) => {
    function norm(v) { return String(v || '').replace(/\s+/g, ' ').trim(); }
    const timeEl = Array.from(document.querySelectorAll('.time-table,a,button,span,div,li,p'))
      .find(n => norm(n.innerText) === tt);
    if (timeEl) timeEl.click();
    const confirmEl = Array.from(document.querySelectorAll('input.btn-choose-time,.btn-choose-time,a,button,span,div'))
      .find(n => norm(n.innerText || n.value) === '确定选择' || (n.classList && n.classList.contains('btn-choose-time')));
    if (confirmEl) confirmEl.click();
    return { time: !!timeEl, confirm: !!confirmEl };
  }, timeText);
  return { date: dateClicked, ...rest };
}

async function main() {
  const opts = parseArgs();
  const runId = timestamp();
  const logger = createLogger(path.join(LOG_DIR, `${runId}-check-availability.log`));

  const hotel = HOTELS[opts.hotel];
  if (!hotel) {
    throw new Error(`未知酒店 key: ${opts.hotel}，可选: ${Object.keys(HOTELS).join(', ')}`);
  }

  // 目标日期集合
  let wantDates;
  if (opts.date) {
    const d = new Date(`${opts.date}T00:00:00+08:00`);
    if (Number.isNaN(d.getTime())) throw new Error(`非法 --date: ${opts.date}`);
    wantDates = [d];
  } else {
    wantDates = upcomingDates(opts.days);
  }
  const wantSet = new Map(wantDates.map(d => [formatTargetDateLabel(d).replace(/\s+/g, ''), formatTargetDateLabel(d)]));

  logger.log('═══════════════════════════════════════');
  logger.log(`按需查位 (入口 B)`);
  logger.log(`酒店: ${hotel.name}`);
  logger.log(`日期范围: ${opts.date ? opts.date : `未来 ${opts.days} 天`}`);
  logger.log(`目标时段: ${opts.anyTime ? '任意时段' : opts.time}`);
  logger.log(`模式: ${opts.dryRun ? 'dry-run 只查不订' : '查到即下单'}`);
  logger.log(`当前: ${humanTime()}`);
  logger.log('═══════════════════════════════════════');

  const { context, page } = await launchVenueContext({
    headless: !opts.headed,
    forceChromium: true,
    profileDir: opts.reuseProfile ? path.resolve(opts.reuseProfile) : PROFILE_DIR,
  });

  try {
    await injectHelper(page, logger);

    logger.log('导航到酒店页: ' + hotel.url);
    await page.goto(hotel.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(500);

    if (page.url().includes('/user/login')) {
      await saveScreenshot(page, runId, 'check-login-required', logger);
      throw new Error('登录态已失效，需要重新登录（复用的 profile cookie 过期）');
    }
    logger.log('✅ 登录态有效');

    await closeKnownPopups(page, logger);
    const pickerOpened = await openTimePicker(page, logger);
    if (!pickerOpened) throw new Error('时间选择器未打开');
    await page.waitForTimeout(400);

    // 扫描选择器里当前可选日期
    const pickerDates = await scanPicker(page);
    logger.log(`选择器里可见日期 ${pickerDates.length} 个: ${pickerDates.map(d => d.dateLabel + (d.disabled ? '(禁)' : '')).join(' , ')}`);

    // 只保留：在我们目标范围内、且未禁用的日期
    // 注意：页面 compact 文本带"可约/已约满"后缀，须用前缀匹配而非全等
    const candidates = pickerDates.filter(d => {
      if (d.disabled) return false;
      for (const key of wantSet.keys()) {
        if (d.compact.startsWith(key)) return true;
      }
      return false;
    });
    logger.log(`落在目标范围内的可选日期 ${candidates.length} 个`);

    // 逐个日期读时段
    const availability = [];
    for (const c of candidates) {
      const { times } = await readTimesForDate(page, c.compact);
      const openTimes = times.filter(t => !t.disabled).map(t => t.text);
      availability.push({ date: c.dateLabel, times: openTimes });
      logger.log(`  ${c.dateLabel}: ${openTimes.length ? openTimes.join(' / ') : '(无可订时段)'}`);
    }

    // 找命中：目标时段（或任意时段）里第一个可订的
    let hit = null;
    for (const a of availability) {
      const match = opts.anyTime ? a.times[0] : a.times.find(t => t === opts.time);
      if (match) { hit = { date: a.date, time: match }; break; }
    }

    if (!hit) {
      logger.log(`❌ 未找到可订时段（${opts.anyTime ? '任意时段' : opts.time}）`);
      saveTaskState({ status: 'no-slot', phase: 'check_no_slot', hotel: hotel.name, availability });
      console.log(JSON.stringify({ success: false, error: 'no-slot', hotel: hotel.name, availability }));
      return;
    }

    logger.log(`✅ 命中: ${hotel.name} ${hit.date} ${hit.time}`);

    if (opts.dryRun) {
      logger.log('🅿️ dry-run：只查不订，结束');
      saveTaskState({ status: 'found', phase: 'check_found_dryrun', hotel: hotel.name, hit, availability });
      console.log(JSON.stringify({ success: true, dryRun: true, hotel: hotel.name, hit, availability }));
      return;
    }

    // 查到即下单：选中日期+时段，走 booking → 提交订单
    const compact = hit.date.replace(/\s+/g, '');
    const sel = await selectDateTime(page, compact, hit.time);
    logger.log('选中日期时段: ' + JSON.stringify(sel));
    await page.waitForTimeout(800);

    const bookingResult = await clickBookingFlow(page, logger);
    await page.waitForTimeout(1000);
    await saveScreenshot(page, runId, 'check-booking-result', logger);
    await dumpStorageState(context, logger);

    logger.log('最终 URL: ' + page.url());
    logger.log('预定结果: ' + JSON.stringify(bookingResult));
    const submitted = !!bookingResult.submitted;
    saveTaskState({ status: submitted ? 'done' : 'booking_attempted', phase: 'check_booking_done', hotel: hotel.name, hit, bookingResult, currentUrl: page.url() });
    console.log(JSON.stringify({ success: submitted, hotel: hotel.name, hit, bookingResult }));
  } finally {
    await context.close().catch(() => null);
  }
}

main().catch(e => { console.error(e.message || e); process.exit(1); });
