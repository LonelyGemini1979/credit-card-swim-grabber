/**
 * probe-postkey-deep2.js — 第三轮：走真实链路（详情页→订单页）后落盘订单页资源
 */
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const { createLogger, timestamp } = require('../src/utils');
const { launchVenueContext } = require('../src/browser');

(async () => {
  const logger = createLogger(path.join(__dirname, '..', 'logs', `${timestamp()}-postkey-deep2.log`));
  const dumpDir = path.join(__dirname, '..', 'state', 'postkey-dump2');
  fs.mkdirSync(dumpDir, { recursive: true });

  const { context, page } = await launchVenueContext({ headless: false, forceChromium: true });

  // 1. 先走详情页（订单页的合法入口）
  await page.goto('https://wellness.venue.com/mer/item/info?mer_item_id=10205271000090', {
    waitUntil: 'domcontentloaded', timeout: 30000,
  });
  await page.waitForTimeout(2500);

  // 2. 页面内跳 createOrder（与 fastpath v2 同款）
  await page.evaluate(() => {
    window.location.href = 'https://wellness.venue.com/orders/fitnessslot/createOrder?mer_item_id=10205271000090&mer_id=1020527&book_day=2026-12-07&hour=7%3A00&validTimeStar=6%3A00&validTimeEnd=22%3A00';
  });
  await page.waitForURL(u => String(u).includes('createOrder'), { timeout: 20000 }).catch(() => null);
  await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
  await page.waitForTimeout(3000);

  const finalUrl = page.url();
  logger.log(`最终页面: ${finalUrl}`);
  if (!finalUrl.includes('createOrder')) {
    logger.log('⚠️ 又被弹回，未进入订单页，本轮终止');
    await context.close();
    return process.exit(1);
  }

  // 3. 落盘订单页 HTML
  const html = await page.evaluate(() => document.documentElement.outerHTML).catch(() => '');
  fs.writeFileSync(path.join(dumpDir, 'createOrder.html'), html);
  logger.log(`订单页 HTML 落盘（${html.length}B）`);

  // 4. 落盘全部 script 资源
  const scripts = await page.evaluate(() =>
    Array.from(document.querySelectorAll('script[src]')).map(s => s.src)
  ).catch(() => []);
  logger.log(`订单页 script ${scripts.length} 个`);
  for (let i = 0; i < scripts.length; i++) {
    try {
      const resp = await page.request.get(scripts[i]);
      const text = await resp.text();
      const safe = scripts[i].replace(/[^a-z0-9._-]/gi, '_').slice(-80);
      fs.writeFileSync(path.join(dumpDir, `script_${String(i).padStart(2, '0')}_${safe}`), text);
    } catch (e) { logger.log(`  [${i}] 失败 ${e.message}`); }
  }

  // 5. 搜索
  const grep = execSync(`grep -l "post_key\\|postKey" ${dumpDir}/* 2>/dev/null || true`, { encoding: 'utf8' });
  logger.log(`=== post_key/postKey 命中文件:\n${grep || '（无）'}`);
  for (const f of (grep || '').trim().split('\n').filter(Boolean)) {
    const m = execSync(`grep -o ".\\{100\\}post_\\?[kK]ey.\\{150\\}" "${f}" 2>/dev/null | head -6 || true`, { encoding: 'utf8' });
    logger.log(`--- ${path.basename(f)}:\n${m}`);
  }
  // 兜底：搜提交按钮相关代码（x_tjdd_btns）找 submit 组包逻辑
  const grep2 = execSync(`grep -l "createOrder\\|x_tjdd_btns" ${dumpDir}/* 2>/dev/null || true`, { encoding: 'utf8' });
  logger.log(`=== 提交逻辑所在文件:\n${grep2 || '（无）'}`);

  await page.waitForTimeout(1000);
  await context.close();
  process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
