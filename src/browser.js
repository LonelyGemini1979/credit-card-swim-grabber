const { chromium } = require('playwright');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { PROFILE_DIR, USER_SCRIPT_PATH } = require('./config');

const TRANSFER_PROFILE_DIR = path.join(__dirname, '..', 'profiles', 'venue-transfer');
const { ensureDir } = require('./utils');

const CDP_URL = 'http://127.0.0.1:9222';
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CHROME_PORT = 9222;
const CHROME_CDP_PROFILE = path.join(__dirname, '..', 'profiles', 'chrome-cdp');
let chromeProcess = null;

/**
 * 检测 Chrome 远程调试端口是否可用
 */
function isChromeCDPAvailable() {
  return new Promise((resolve) => {
    const req = http.get(CDP_URL + '/json/version', (res) => {
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(2000, () => { req.destroy(); resolve(false); });
  });
}

/**
 * 确保 Chrome CDP 可用：如果 9222 端口没有 Chrome，自动启动一个
 */
async function ensureChromeCDP() {
  if (await isChromeCDPAvailable()) return;
  await launchChromeWithCDP();
}

/**
 * 自动启动 Chrome（带 CDP 调试端口），等待就绪后返回
 */
async function launchChromeWithCDP() {
  if (chromeProcess) {
    console.log('[browser] Chrome 已启动，复用现有进程。');
    return chromeProcess;
  }
  console.log('[browser] 自动启动 Chrome (CDP 端口 ' + CHROME_PORT + ')...');
  ensureDir(CHROME_CDP_PROFILE);
  chromeProcess = require('child_process').spawn(CHROME_PATH, [
    '--remote-debugging-port=' + CHROME_PORT,
    '--no-first-run',
    '--no-default-browser-check',
    '--user-data-dir=' + CHROME_CDP_PROFILE,
    'about:blank',
  ], {
    detached: false,
    stdio: 'ignore',
  });
  chromeProcess.on('error', (err) => {
    console.error('[browser] Chrome 启动失败:', err.message);
    chromeProcess = null;
  });
  // 等待 CDP 端口就绪
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 1000));
    if (await isChromeCDPAvailable()) {
      console.log('[browser] Chrome CDP 端口已就绪。');
      return chromeProcess;
    }
  }
  console.error('[browser] Chrome CDP 端口等待超时。');
  chromeProcess = null;
  return null;
}

function cleanupChromeProcess() {
  if (chromeProcess) {
    chromeProcess.kill('SIGTERM');
    chromeProcess = null;
  }
}

process.once('exit', cleanupChromeProcess);
process.once('SIGINT', () => { cleanupChromeProcess(); process.exit(130); });
process.once('SIGTERM', () => { cleanupChromeProcess(); process.exit(143); });

/**
 * 关闭自动启动的 Chrome
 */
async function closeAutoChrome() {
  if (chromeProcess) {
    console.log('[browser] 关闭自动启动的 Chrome...');
    cleanupChromeProcess();
  }
}

/**
 * 通过 CDP 连接到已运行的 Chrome
 */
async function connectToChrome(userScript) {
  const browser = await chromium.connectOverCDP(CDP_URL);
  const contexts = browser.contexts();

  let context;
  if (contexts.length > 0) {
    context = contexts[0];
  } else {
    // 创建新 context（需要设置 viewport 等属性）
    context = await browser.newContext({
      viewport: { width: 393, height: 852 },
      screen: { width: 393, height: 852 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 3,
    });
  }

  if (userScript) {
    await context.addInitScript(userScript);
  }

  // 找到或创建页面
  const pages = context.pages();
  const page = pages.length > 0 ? pages[0] : await context.newPage();

  // 设置 viewport（CDP 连接的 context 可能没有设置 viewport）
  await page.setViewportSize({ width: 393, height: 852 });

  return { context, page, browser, isCDP: true };
}

/**
 * 启动 Playwright 自带的 Chromium（原始方式）
 */
async function launchPlaywrightChromium(headless, userScript, profileDir = PROFILE_DIR) {
  ensureDir(profileDir);

  const context = await chromium.launchPersistentContext(profileDir, {
    headless,
    viewport: { width: 393, height: 852 },
    screen: { width: 393, height: 852 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 3,
    args: [
      '--disable-web-security',
      '--disable-features=SameSiteByDefaultCookies,CookiesWithoutSameSiteMustBeSecure',
      '--disable-site-isolation-trials',
    ],
  });

  if (userScript) {
    await context.addInitScript(userScript);
  }

  const page = context.pages()[0] || (await context.newPage());
  return { context, page, isCDP: false };
}

/**
 * 启动 Venue 浏览器上下文
 * 优先连接 Chrome CDP（端口 9222），不可用时 fallback 到 Playwright Chromium
 */
async function launchVenueContext({ headless = false, forceChromium = false, profileDir } = {}) {
  const userScript = fs.existsSync(USER_SCRIPT_PATH) ? fs.readFileSync(USER_SCRIPT_PATH, 'utf8') : '';

  const cdpAvailable = !forceChromium && await isChromeCDPAvailable();
  if (cdpAvailable) {
    console.log('[browser] 检测到 Chrome 远程调试端口 (9222)，尝试 CDP 连接...');
    try {
      return await connectToChrome(userScript);
    } catch (err) {
      console.warn('[browser] CDP 连接失败，fallback 到 Playwright Chromium:', err.message);
    }
  }

  // 非强制 Chromium 时，如果 CDP 不可用直接 fallback（main 里已通过 ensureChromeCDP 确保过）
  if (!forceChromium) {
    console.log('[browser] CDP 不可用，fallback 到 Playwright Chromium。');
  }

  const chromiumProfileDir = profileDir || PROFILE_DIR;
  console.log('[browser] 未检测到 Chrome 远程调试端口，使用 Playwright Chromium。profile=' + chromiumProfileDir);
  return await launchPlaywrightChromium(headless, userScript, chromiumProfileDir);
}

module.exports = { launchVenueContext, closeAutoChrome, ensureChromeCDP, TRANSFER_PROFILE_DIR };
