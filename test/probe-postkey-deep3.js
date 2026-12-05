/**
 * probe-postkey-deep3.js — 第四轮：扫活名额 → 打开真实订单页 → 抓表单 JS 里的 post_key
 *
 * 前两轮结论：已满时订单页只渲染限额错误分支，真实表单 JS 不加载。
 * 做法：监听详情页全部 XHR（顺带摸清日程接口），扫 3 家酒店 12-06..12-08 全时段，
 *       找到任一可订组合 → GET 它的 createOrder 页（不提交）→ 落盘 HTML+JS → grep。
 */
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const { createLogger, timestamp } = require('../src/utils');
const { launchVenueContext } = require('../src/browser');

const HOTELS = [
  { name: 'shangriLa', itemId: '10205271000090', merId: '1020527' },
  { name: 'intercontinentalExpo', itemId: '10205271000199', merId: '1020527' },
  { name: 'regent', itemId: '10205271000088', merId: '1020527' },
];
const DATES = ['2026-12-06', '2026-12-07', '2026-12-08'];

(async () => {
  const logger = createLogger(path.join(__dirname, '..', 'logs', `${timestamp()}-postkey-deep3.log`));
  const dumpDir = path.join(__dirname, '..', 'state', 'postkey-dump3');
  fs.mkdirSync(dumpDir, { recursive: true });

  const { context, page } = await launchVenueContext({ headless: false, forceChromium: true });

  // ── 1. 监听 XHR：摸清详情页的日程/场次接口 ──
  const xhrLog = [];
  page.on('response', async resp => {
    try {
      const req = resp.request();
      const rt = req.resourceType();
      if (rt !== 'xhr' && rt !== 'fetch') return;
      const url = resp.url();
      if (!url.includes('venue.com')) return;
      let body = null;
      try { body = await resp.text(); } catch (_) {}
      xhrLog.push({ url, status: resp.status(), len: body ? body.length : 0, body: body && body.length < 20000 ? body : (body ? body.slice(0, 20000) : null) });
    } catch (_) {}
  });

  // ── 2. 逐酒店打开详情页（触发日程 XHR）──
  for (const h of HOTELS) {
    await page.goto(`https://wellness.venue.com/mer/item/info?mer_item_id=${h.itemId}`, {
      waitUntil: 'domcontentloaded', timeout: 30000,
    }).catch(() => null);
    await page.waitForTimeout(2500);
  }

  logger.log(`捕获 XHR ${xhrLog.length} 条：`);
  for (const x of xhrLog) logger.log(`  ${x.status} ${x.url.substring(0, 110)} (${x.len}B)`);

  // 把日程类 XHR 全部落盘供离线分析
  fs.writeFileSync(path.join(dumpDir, 'xhr-capture.json'), JSON.stringify(xhrLog, null, 1));

  // ── 3. 在日程数据里找可订组合 ──
  let found = null;
  for (const x of xhrLog) {
    if (!x.body || !/book_day|play_time|7:00|remaining|status/i.test(x.body)) continue;
    for (const d of DATES) {
      if (!x.body.includes(d)) continue;
      // 宽松探测：日期出现 + JSON 里含 7:00 或 全天时段数组
      if (/"play_time"|"hour"|7:00|7：00/.test(x.body)) {
        found = { date: d, via: x.url, bodySnippet: x.body.slice(0, 3000) };
        break;
      }
    }
    if (found) break;
  }
  logger.log(`日程数据探测: ${found ? `命中 ${found.date} via ${found.via.substring(0, 80)}` : '未在 XHR 中找到日程结构（落盘已备离线分析）'}`);

  // ── 4. 无论找到与否：逐酒店逐日期打开 createOrder 页，找非限额的真实表单 ──
  let formCaptured = false;
  for (const h of HOTELS) {
    for (const d of DATES) {
      const coUrl = `https://wellness.venue.com/orders/fitnessslot/createOrder?mer_item_id=${h.itemId}&mer_id=${h.merId}&book_day=${d}&hour=7%3A00&validTimeStar=6%3A00&validTimeEnd=22%3A00`;
      await page.goto(`https://wellness.venue.com/mer/item/info?mer_item_id=${h.itemId}`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
      await page.waitForTimeout(1200);
      await page.evaluate(u => { window.location.href = u; }, coUrl);
      await page.waitForURL(u => String(u).includes('createOrder'), { timeout: 15000 }).catch(() => null);
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
      await page.waitForTimeout(2500);
      const cur = page.url();
      const isForm = cur.includes('createOrder');
      const html = await page.evaluate(() => document.documentElement.outerHTML).catch(() => '');
      const tag = `${h.name}_${d}${isForm ? '_FORM' : '_LIMIT'}`;
      fs.writeFileSync(path.join(dumpDir, `${tag}.html`), html);
      logger.log(`${tag}: ${html.length}B ${isForm ? '← 订单页本体' : '（限额页）'}`);
      if (isForm && html.length > 5000) {
        formCaptured = true;
        // 落盘该页全部 script
        const scripts = await page.evaluate(() => Array.from(document.querySelectorAll('script[src]')).map(s => s.src)).catch(() => []);
        for (let i = 0; i < scripts.length; i++) {
          try {
            const resp = await page.request.get(scripts[i]);
            const text = await resp.text();
            const safe = scripts[i].replace(/[^a-z0-9._-]/gi, '_').slice(-80);
            fs.writeFileSync(path.join(dumpDir, `${tag}_script_${String(i).padStart(2, '0')}_${safe}`), text);
          } catch (_) {}
        }
        break;
      }
    }
    if (formCaptured) break;
  }

  // ── 5. 搜索 post_key ──
  const grep = execSync(`grep -l "post_key\\|postKey" ${dumpDir}/* 2>/dev/null || true`, { encoding: 'utf8' });
  logger.log(`=== post_key/postKey 命中:\n${grep || '（无）'}`);
  for (const f of (grep || '').trim().split('\n').filter(Boolean)) {
    const m = execSync(`grep -o ".\\{120\\}post_\\?[kK]ey.\\{180\\}" "${f}" 2>/dev/null | head -8 || true`, { encoding: 'utf8' });
    logger.log(`--- ${path.basename(f)}:\n${m}`);
  }

  await page.waitForTimeout(1000);
  await context.close();
  process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
