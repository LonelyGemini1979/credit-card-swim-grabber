#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { launchVenueContext, ensureChromeCDP, closeAutoChrome } = require('./browser');
const { createLogger, timestamp, sleep } = require('./utils');
const { LOG_DIR, SMS_CODE_FILE, PHONE_NUMBER } = require('./config');
const {
  injectHelper,
  fillPhoneNumber,
  acceptAgreementIfPresent,
  fillGraphicCaptcha,
  requestSmsCode,
  fillSmsCode,
  triggerCardJump,
  completeCardAuthIfPresent,
  detectAuthState,
} = require('./venue-flow');

function parseArgs() {
  const args = process.argv.slice(2);
  return {
    forceChromium: args.includes('--force-chromium'),
    headed: !args.includes('--headless'),
    debugCookies: args.includes('--debug-cookies'),
  };
}

function readSmsCodeFromFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8').trim();
    if (!content) return '';
    const lines = content.split('\n').map(v => v.trim()).filter(Boolean);
    const code = lines.find(v => /^\d{6}$/.test(v));
    if (!code) return '';
    const remaining = lines.filter(v => v !== code);
    fs.writeFileSync(filePath, remaining.length ? `${remaining.join('\n')}\n` : '', 'utf8');
    return code;
  } catch {
    return '';
  }
}

async function waitForSms(logger, timeoutMs = 600000) {
  const started = Date.now();
  logger.log(`等待验证码，请写入: ${SMS_CODE_FILE}`);
  while (Date.now() - started < timeoutMs) {
    const code = readSmsCodeFromFile(SMS_CODE_FILE);
    if (code) {
      logger.log(`已读取验证码 (${code.length} 位)`);
      return code;
    }
    await sleep(1000);
  }
  throw new Error('等待验证码超时');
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
    const suffix = debugCookies ? ` value=${(c.value || '').substring(0, 80)}` : ' value=<redacted>';
    logger.log(`  ${c.name} domain=${c.domain} path=${c.path}${suffix}`);
  }
}

async function waitForCardAuthOrLoggedIn(context, page, timeoutMs = 45000) {
  const started = Date.now();
  let currentPage = page;
  while (Date.now() - started < timeoutMs) {
    const pages = context.pages().filter(p => !p.isClosed());
    for (const candidate of pages) {
      const state = await detectAuthState(candidate);
      if (state.isErrorPage) return { page: candidate, state, phase: 'error-page' };
      if (state.isCardAuthPage) return { page: candidate, state, phase: 'card-auth' };
      if (!state.isLoginPage && !state.isCardAuthPage && !state.isErrorPage && state.url !== 'about:blank') {
        return { page: candidate, state, phase: 'logged-in' };
      }
      currentPage = candidate;
    }
    await sleep(500);
  }
  return { page: currentPage, state: await detectAuthState(currentPage), phase: 'timeout' };
}

async function waitForVenueReturn(context, page, timeoutMs = 120000) {
  const started = Date.now();
  let currentPage = page;
  while (Date.now() - started < timeoutMs) {
    const pages = context.pages().filter(p => !p.isClosed());
    for (const candidate of pages) {
      const state = await detectAuthState(candidate);
      currentPage = candidate;
      if (!state.isLoginPage && !state.isCardAuthPage && state.url !== 'about:blank') {
        return { ok: true, page: candidate, state };
      }
    }
    await sleep(1000);
  }
  return { ok: false, page: currentPage, state: await detectAuthState(currentPage) };
}

async function main() {
  const opts = parseArgs();
  const runId = timestamp();
  const logger = createLogger(path.join(LOG_DIR, `${runId}-cookie-trace.log`));

  if (!opts.forceChromium) {
    await ensureChromeCDP();
  }

  const { context, page } = await launchVenueContext({ headless: !opts.headed, forceChromium: opts.forceChromium });

  try {
    logger.log(`cookie trace start. forceChromium=${opts.forceChromium}`);
    await injectHelper(page, logger);

    await traceCookies(context, page, logger, 'before-open-login');
    await page.goto('https://gym.venue.com/user/login', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => null);
    await traceCookies(context, page, logger, 'after-open-login');

    await fillPhoneNumber(page, logger);
    await acceptAgreementIfPresent(page, logger);
    await fillGraphicCaptcha(page, logger);
    await traceCookies(context, page, logger, 'after-fill-login-form');

    const smsResult = await requestSmsCode(page, logger);
    logger.log('request sms result=' + JSON.stringify(smsResult));
    await sleep(1500);
    await traceCookies(context, page, logger, 'after-request-sms');

    try { fs.writeFileSync(SMS_CODE_FILE, '', 'utf8'); } catch {}
    const smsCode = await waitForSms(logger);
    await fillSmsCode(page, smsCode, logger);
    await traceCookies(context, page, logger, 'after-fill-sms-code');

    const phoneLoginResult = await page.evaluate(({ phone, code }) => {
      const validId = document.querySelector('#validId')?.value || '';
      if (!validId) return { error: 'no-validId' };
      return new Promise((resolve) => {
        $.post('/user/phoneLogin', { phone, code, validId }, function(res) {
          resolve({ ok: true, redirectUrl: res, validId });
        }).fail(function(xhr, status) {
          resolve({ error: status, validId });
        });
      });
    }, { phone: PHONE_NUMBER, code: smsCode }).catch(e => ({ error: String(e) }));
    logger.log('phoneLogin result=' + JSON.stringify(phoneLoginResult));
    await sleep(1000);
    await traceCookies(context, page, logger, 'after-phoneLogin');

    if (phoneLoginResult.ok && phoneLoginResult.redirectUrl) {
      await page.evaluate((url) => {
        $('.btn1').attr('href', url);
        $('.peers_model_wrap').show();
      }, phoneLoginResult.redirectUrl);
    }
    await traceCookies(context, page, logger, 'before-trigger-card-jump');
    await triggerCardJump(page, logger);
    await sleep(1500);
    await traceCookies(context, page, logger, 'after-trigger-card-jump');

    let gate = await waitForCardAuthOrLoggedIn(context, page);
    let activePage = gate.page;
    logger.log(`gate phase=${gate.phase} url=${gate.state.url}`);
    await traceCookies(context, activePage, logger, `gate-${gate.phase}`);

    if (gate.phase === 'card-auth') {
      await completeCardAuthIfPresent(activePage, logger);
      await sleep(1000);
      await traceCookies(context, activePage, logger, 'after-card-submit');
      const back = await waitForVenueReturn(context, activePage);
      activePage = back.page;
      logger.log(`back ok=${back.ok} url=${back.state.url}`);
      await traceCookies(context, activePage, logger, 'after-return-venue');
    }

    for (const url of [
      'https://gym.venue.com/',
      'https://gym.venue.com//mer/lists?city=321&cid=121&mer_id=1020527&city_name=%E4%B8%8A%E6%B5%B7&mer_price_id=2079',
      'https://gym.venue.com/mer/item/info?mer_item_id=10205271000090'
    ]) {
      await activePage.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => null);
      await sleep(1500);
      await traceCookies(context, activePage, logger, `after-visit-${url}`);
    }
  } finally {
    await context.close().catch(() => null);
    await closeAutoChrome().catch(() => null);
    logger.log('cookie trace done');
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
