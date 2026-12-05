const { sleep } = require('../utils');
const { detectAuthState } = require('../venue-flow');

async function waitForTransition(context, page, logger, { timeoutMs = 45000 } = {}) {
  const started = Date.now();
  let currentPage = page;
  while (Date.now() - started < timeoutMs) {
    const pages = context.pages().filter(p => !p.isClosed());
    for (const candidate of pages) {
      const state = await detectAuthState(candidate);
      if (state.isErrorPage) {
        if (logger) logger.log(`检测到错误页: ${state.url}`);
        return { page: candidate, state, phase: 'error-page' };
      }
      if (state.isCardAuthPage) {
        if (logger) logger.log(`检测到验卡页: ${state.url}`);
        return { page: candidate, state, phase: 'card-auth' };
      }
      if (!state.isLoginPage && !state.isCardAuthPage && !state.isErrorPage && state.url !== 'about:blank') {
        if (logger) logger.log(`检测到已离开登录页: ${state.url}`);
        return { page: candidate, state, phase: 'logged-in' };
      }
      currentPage = candidate;
    }
    await sleep(500);
  }
  return { page: currentPage, state: await detectAuthState(currentPage), phase: 'timeout' };
}

async function waitForCardAuthOrLoggedIn(context, page, logger, options = {}) {
  return waitForTransition(context, page, logger, options);
}

async function waitForVenueReturn(context, page, logger, { timeoutMs = 120000 } = {}) {
  const started = Date.now();
  let currentPage = page;
  while (Date.now() - started < timeoutMs) {
    const pages = context.pages().filter(p => !p.isClosed());
    for (const candidate of pages) {
      const state = await detectAuthState(candidate);
      currentPage = candidate;
      if (!state.isLoginPage && !state.isCardAuthPage && state.url !== 'about:blank') {
        if (logger) logger.log(`检测到已回到 Venue 业务页: ${state.url}`);
        return { ok: true, page: candidate, state };
      }
    }
    await sleep(1000);
  }
  return { ok: false, page: currentPage, state: await detectAuthState(currentPage) };
}

module.exports = { waitForTransition, waitForCardAuthOrLoggedIn, waitForVenueReturn };
