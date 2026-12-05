const path = require('path');
const { launchVenueContext } = require('./browser');
const { createLogger, timestamp } = require('./utils');
const { LOG_DIR } = require('./config');
const { gotoList, detectAuthState, saveScreenshot, injectHelper } = require('./venue-flow');

async function main() {
  const runId = timestamp();
  const logger = createLogger(path.join(LOG_DIR, `${runId}-auth-check.log`));
  const { context, page } = await launchVenueContext({ headless: false });
  try {
    logger.log('开始检查 Venue 登录态。');
    await injectHelper(page, logger);
    await gotoList(page, logger);
    const state = await detectAuthState(page);
    logger.log(`当前 URL: ${state.url}`);
    logger.log(`当前是否登录页: ${state.isLoginPage}`);
    logger.log(`当前是否验卡页: ${state.isCardAuthPage}`);
    logger.log(`当前是否错误页: ${state.isErrorPage}`);
    logger.log(`当前是否看到 booking UI: ${state.hasBookingUi}`);
    await saveScreenshot(page, runId, 'auth-check', logger);
    process.exitCode = (state.isLoginPage || state.isCardAuthPage || state.isErrorPage || !state.hasBookingUi) ? 2 : 0;
  } finally {
    await context.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
