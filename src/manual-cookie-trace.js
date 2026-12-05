#!/usr/bin/env node
const path = require('path');
const { launchVenueContext, ensureChromeCDP, closeAutoChrome } = require('./browser');
const { createLogger, timestamp, sleep } = require('./utils');
const { LOG_DIR } = require('./config');

function parseArgs() {
  const args = process.argv.slice(2);
  return {
    forceChromium: args.includes('--force-chromium'),
    headed: !args.includes('--headless'),
    debugCookies: args.includes('--debug-cookies'),
  };
}

async function traceCookies(context, page, logger, label, { debugCookies = process.argv.includes('--debug-cookies') } = {}) {
  const all = await context.cookies().catch(() => []);
  const venue = all.filter(c => c.domain.includes('venue'));
  const names = venue.map(c => c.name).sort();
  const aliasID = venue.find(c => c.name === 'aliasID');
  const sid = venue.find(c => c.name === 'sid');
  logger.log(`=== TRACE ${label} ===`);
  logger.log(`url=${page.url()}`);
  logger.log(`venue cookies count=${venue.length}`);
  logger.log(`cookie names=${names.join(', ') || '(none)'}`);
  logger.log(`has aliasID=${!!aliasID}`);
  logger.log(`has sid=${!!sid}`);
  for (const c of venue) {
    const suffix = debugCookies ? ` value=${(c.value || '').substring(0, 100)}` : ' value=<redacted>';
    logger.log(`  ${c.name} domain=${c.domain} path=${c.path}${suffix}`);
  }
}

async function detectStage(page) {
  const url = page.url();
  const bodyText = await page.locator('body').innerText().catch(() => '');
  const text = String(bodyText || '').replace(/\s+/g, ' ').trim();
  return {
    url,
    isLoginPage: url.includes('/user/login') || text.includes('手机号验证') || text.includes('请输入银行预留手机号'),
    isCardAuthPage: url.includes('vtravel.link2shops.com') || text.includes('同意并前往验证'),
    isVenueHome: url === 'https://gym.venue.com/' || url === 'https://gym.venue.com',
    isHotelPage: url.includes('/mer/item/info'),
  };
}

async function main() {
  const opts = parseArgs();
  const runId = timestamp();
  const logger = createLogger(path.join(LOG_DIR, `${runId}-manual-cookie-trace.log`));

  if (!opts.forceChromium) {
    await ensureChromeCDP();
  }

  const { context, page } = await launchVenueContext({ headless: !opts.headed, forceChromium: opts.forceChromium });

  try {
    logger.log(`manual cookie trace start. forceChromium=${opts.forceChromium}`);
    logger.log('这次不自动登录；请用户手动完成登录和验卡。');

    await traceCookies(context, page, logger, 'before-open-login');
    await page.goto('https://gym.venue.com/user/login', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => null);
    await traceCookies(context, page, logger, 'after-open-login');

    let lastSignature = '';
    let backToVenueAt = 0;
    let capturedReturnSnapshot = false;
    const started = Date.now();
    const timeoutMs = 20 * 60 * 1000;

    logger.log('开始轮询页面状态与 cookie 变化，等待手动登录...');
    logger.log('这次在回到 Venue 业务页后不会立刻关闭，会继续保留页面，方便观察。');

    while (Date.now() - started < timeoutMs) {
      const pages = context.pages().filter(p => !p.isClosed());
      const activePage = pages[pages.length - 1] || page;
      const stage = await detectStage(activePage);
      const cookies = await context.cookies().catch(() => []);
      const venue = cookies.filter(c => c.domain.includes('venue'));
      const names = venue.map(c => c.name).sort().join(',');
      const sig = `${stage.url}|${names}`;

      if (sig !== lastSignature) {
        lastSignature = sig;
        await traceCookies(context, activePage, logger, 'poll-change');
      }

      if (stage.isCardAuthPage) {
        logger.log('检测到：当前在验卡页。');
      }

      if (!stage.isLoginPage && !stage.isCardAuthPage && stage.url !== 'about:blank') {
        if (!backToVenueAt) {
          backToVenueAt = Date.now();
          logger.log('检测到：已经离开登录链路，回到 Venue 业务页。开始额外观察 cookie 变化。');
          await traceCookies(context, activePage, logger, 'after-return-venue-immediate');
        }

        if (!capturedReturnSnapshot && Date.now() - backToVenueAt >= 5000) {
          capturedReturnSnapshot = true;
          await traceCookies(context, activePage, logger, 'after-return-venue-plus-5s');
          logger.log('已完成回跳后 5 秒 cookie 快照；将继续保持页面打开，等待手动结束。');
        }
      }

      await sleep(1000);
    }

    logger.log('manual cookie trace finished (timeout reached)');
  } finally {
    await context.close().catch(() => null);
    await closeAutoChrome().catch(() => null);
    logger.log('浏览器已关闭');
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
