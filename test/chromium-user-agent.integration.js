const assert = require('node:assert/strict')
const { once } = require('node:events')
const { existsSync } = require('node:fs')
const { createServer } = require('node:http')
const { test } = require('node:test')
const { chromium } = require('playwright')
const { ChromiumBrowser } = require('../lib/chromiumBrowser')
const { buildHeaderState } = require('../lib/func')

// Run explicitly with Chrome for Testing installed. A mocked launch cannot detect
// Playwright changing window bounds or Chromium bypassing routes on worker updates.
test('Chromium preserves headless dimensions and sends one UA on worker updates', {
  timeout: 30000
}, async t => {
  const requests = []
  const server = createServer((req, res) => {
    requests.push({ url: req.url, agent: req.headers['user-agent'] })
    if (req.url === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'no-store' })
      return res.end('self.skipWaiting()')
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<!doctype html><title>Worker test</title>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/`

  const mobile = 'Mozilla/5.0 (Linux; Android 10; CUBOT X30) Mobile/1.0'
  for (const value of [undefined, mobile, 'Mobile/1.0\0']) {
    const job = value ? { args: { headers: [{ header: 'User-Agent', value }] } } : {}
    const driver = new ChromiumBrowser()
    if (!existsSync(driver.localExecutivePath)) driver.localExecutivePath = chromium.executablePath()
    const browser = await driver.getBrowser(null, job)
    try {
      requests.length = 0
      const { userAgentString } = buildHeaderState(job)
      const viewport = { width: 767, height: 1000 }
      const page = await browser.newPage({ viewport, userAgent: userAgentString, locale: 'en-US' })
      await page.goto(url)
      const dimensions = () => page.evaluate(() => ({
        width: window.outerWidth, height: window.outerHeight
      }))
      assert.deepEqual(await dimensions(), viewport)
      for (const height of [100, 2100]) {
        const size = { width: viewport.width, height }
        await page.setViewportSize(size)
        assert.deepEqual(await dimensions(), size)
      }

      await page.evaluate(async () => {
        await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
      })
      await page.waitForFunction(async () => {
        const registration = await navigator.serviceWorker.getRegistration()
        return registration?.active?.state === 'activated'
      }, null, { timeout: 5000 })
      await page.evaluate(async () => (await navigator.serviceWorker.ready).update())
      const agent = await page.evaluate(() => navigator.userAgent)
      assert.equal(agent, userAgentString)
      assert.equal(requests.filter(r => r.url === '/sw.js').length, 2)
      for (const request of requests) assert.equal(request.agent, userAgentString, request.url)
    } finally {
      await browser.close()
    }
  }
})
