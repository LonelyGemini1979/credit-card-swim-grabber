/**
 * probe-postkey-deep.js — 深挖 post_key 来源（2026-12-05 第二轮）
 *
 * 第一轮结论：post_key 不在任何响应体明文中（0 命中）→ 疑为前端 JS 生成。
 * 做法：登录态打开 createOrder 页（今日已满，无扣名额风险），
 *       落盘页面 outerHTML + 全部 script 资源源码，离线搜 post_key/postKey。
 */
const path = require('path');
const fs = require('fs');
const { createLogger, timestamp } = require('../src/utils');
const { launchVenueContext } = require('../src/browser');

(async () => {
  const logger = createLogger(path.join(__dirname, '..', 'logs', `${timestamp()}-postkey-deep.log`));
  const dumpDir = path.join(__dirname, '..', 'state', 'postkey-dump');
  fs.mkdirSync(dumpDir, { recursive: true });

  const { context, page } = await launchVenueContext({ headless: false, forceChromium: true });

  // 直接导航到 createOrder（已过放号时刻，随时可进；今日已满）
  const url = 'https://wellness.venue.com/orders/fitnessslot/createOrder?mer_item_id=10205271000090&mer_id=1020527&book_day=2026-12-07&hour=7%3A00&validTimeStar=6%3A00&validTimeEnd=22%3A00';
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3000);

  const finalUrl = page.url();
  const html = await page.evaluate(() => document.documentElement.outerHTML).catch(() => '');
  fs.writeFileSync(path.join(dumpDir, 'createOrder.html'), html);
  logger.log(`页面落盘: ${finalUrl}（${html.length}B）`);

  // 抓所有 script 资源
  const scripts = await page.evaluate(() =>
    Array.from(document.querySelectorAll('script[src]')).map(s => s.src)
  ).catch(() => []);
  logger.log(`script 资源 ${scripts.length} 个，逐个落盘…`);
  for (let i = 0; i < scripts.length; i++) {
    const src = scripts[i];
    try {
      const resp = await page.request.get(src);
      const text = await resp.text();
      const safe = src.replace(/[^a-z0-9._-]/gi, '_').slice(-80);
      fs.writeFileSync(path.join(dumpDir, `script_${String(i).padStart(2, '0')}_${safe}`), text);
    } catch (e) {
      logger.log(`  [${i}] 抓取失败: ${src.substring(0, 80)} (${e.message})`);
    }
  }

  // 离线搜索
  const { execSync } = require('child_process');
  let grep = '';
  try {
    grep = execSync(`grep -l "post_key\\|postKey" ${dumpDir}/* 2>/dev/null || true`, { encoding: 'utf8' });
  } catch (_) {}
  logger.log(`=== grep 命中文件:\n${grep || '（无）'}`);
  if (grep) {
    for (const f of grep.trim().split('\n')) {
      const m = execSync(`grep -o ".\\{80\\}post_\\?[kK]ey.\\{120\\}" "${f}" 2>/dev/null | head -5 || true`, { encoding: 'utf8' });
      logger.log(`--- ${path.basename(f)}:\n${m}`);
    }
  }

  await page.waitForTimeout(1000);
  await context.close();
  process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
