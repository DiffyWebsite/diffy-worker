const proxyChain = require('proxy-chain');
const { chromium } = require('playwright');
const logger = require('./logger');
const { resolveRequestHeaders } = require('./request-headers')

const BASE_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled',
  '--disable-features=IsolateOrigins,site-per-process',
  '--disable-font-subpixel-positioning',
];

// Projects whose server breaks Chromium's HTTP/2 stack and fails with ERR_HTTP2_PROTOCOL_ERROR.
// HTTP/1.1 loses multiplexing and connection reuse, so we opt in per project, not for everyone.
const HTTP2_DISABLED_PROJECTS = [26143];

// Playwright 1.65 infers headless mode and the host OS from Browser.getVersion's UA.
// --user-agent changes that string, so Playwright adds window borders on every resize
// and picks the wrong font defaults. Correct only this local browser, before newPage().
// Recheck this private API with test/chromium-user-agent.integration.js on upgrades.
function restoreHeadlessDefaults (browser) {
  const impl = browser._connection?.toImpl?.(browser)
  if (typeof impl?.options?.headful !== 'boolean' || typeof impl._platform !== 'function') {
    logger.warn('Cannot restore Playwright headless window and font defaults')
    return
  }

  impl.options.headful = false
  const platform = { darwin: 'mac', win32: 'win' }[process.platform] || 'linux'
  if (impl._platform() !== platform) impl._platform = () => platform
}

class ChromiumBrowser {
  constructor(debug = false, local = false) {
    this.debug = debug;
    this.local = local;
    this.browser = null;
    this.anonymizedProxy = null;
    this.staticArgs = BASE_ARGS;
    this.localExecutivePath = '/usr/bin/chromium-browser';
  }

  async getBrowser(proxy, params = {}) {
    // Service worker updates bypass both the page UA override and request routing.
    const { userAgentString } = resolveRequestHeaders(params)
    const launchArgs = [...this.staticArgs, `--user-agent=${userAgentString}`]

    if (HTTP2_DISABLED_PROJECTS.includes(Number(params?.project_id))) {
      launchArgs.push('--disable-http2');
    }

    const launchOptions = {
      args: launchArgs,
      headless: true,
      chromiumSandbox: this.local,
      timeout: 120000,
    };

    if (proxy) {
      this.anonymizedProxy = await proxyChain.anonymizeProxy(proxy);
      launchArgs.push(`--proxy-server=${this.anonymizedProxy}`);
    }

    let executablePath = this.localExecutivePath;

    if (executablePath) {
      launchOptions.executablePath = executablePath;
    }

    if (this.debug) logger.debug('Launching Chromium with options', { launchOptions });

    this.browser = await chromium.launch(launchOptions);
    restoreHeadlessDefaults(this.browser)
    return this.browser;
  }

  async closeProxy() {
    if (this.anonymizedProxy) {
      await proxyChain.closeAnonymizedProxy(this.anonymizedProxy, true);
      this.anonymizedProxy = null;
    }
  }
}

module.exports = { ChromiumBrowser }
