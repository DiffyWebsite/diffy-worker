const assert = require('node:assert/strict')
const { once } = require('node:events')
const { existsSync, readdirSync, readFileSync, unlinkSync } = require('node:fs')
const { createServer } = require('node:http')
const { hostname } = require('node:os')
const { dirname, join } = require('node:path')
const { test } = require('node:test')
const { chromium } = require('playwright')
const { ChromiumBrowser } = require('../lib/chromiumBrowser')
const { perform } = require('../lib/funcPerform')

test('local Chromium logs include the worker hostname, rendered fonts and font failures', {
  timeout: 30000
}, async t => {
  // Reuse the icon font shipped with our pinned Playwright, without network access.
  const core = dirname(require.resolve('playwright-core/package.json'))
  const assets = join(core, 'lib/vite/recorder/assets')
  const iconFile = readdirSync(assets).find(f => /^codicon-.*\.ttf$/.test(f))
  const font = readFileSync(join(assets, iconFile))
  const server = createServer((req, res) => {
    if (req.url === '/icons.ttf') {
      res.writeHead(200, { 'Content-Type': 'font/ttf' })
      return res.end(font)
    }
    if (req.url === '/reset') return res.destroy()
    if (req.url === '/invalid') return res.end('invalid font')
    if (req.url !== '/') {
      res.writeHead(404)
      return res.end()
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(`<!doctype html><style>
      @font-face { font-family: Icons; src: url(/icons.ttf) }
      @font-face { font-family: Missing; src: url(/missing?token=private) }
      @font-face { font-family: Offline; src: url(/reset) }
      @font-face { font-family: Invalid; src: url(/invalid) }
      p { font: 18px Missing, sans-serif }
      h2 { font-family: Offline, serif }
      b { font-family: Invalid, sans-serif }
      span { font-family: Icons, sans-serif }
    </style>
    <script>console.log('ordinary message')</script>
    <p>Private page text</p><h2>Network failure</h2><b>Decoding failure</b>
    <span>&#xea60; mixed</span><div hidden>Hidden text</div><img src="/missing.png">`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  const driver = new ChromiumBrowser()
  if (!existsSync(driver.localExecutivePath)) driver.localExecutivePath = chromium.executablePath()
  const browser = await driver.getBrowser(null)
  t.after(() => browser.close())

  const result = await perform(browser, {}, { local: true, url, breakpoint: 1200, args: {} })
  assert.ok(result.jsConsole, result.err)
  t.after(() => {
    const files = [result.screenshot, result.html, result.jsConsole]
    if (result.screenshot.endsWith('.webp')) files.push(result.screenshot.replace(/\.webp$/, '.png'))
    for (const file of files) {
      if (existsSync(file)) unlinkSync(file)
    }
  })
  const log = JSON.parse(readFileSync(result.jsConsole, 'utf8'))
  assert.deepEqual(log[0], {
    type: 'info',
    text: `[Diffy] Worker hostname | ${hostname()}`,
    location: {},
    workerHostname: hostname()
  })
  assert.equal(log.filter(entry => entry.workerHostname).length, 1)
  assert.ok(log.some(entry => entry.text === 'ordinary message'))
  const { fontDiagnostics: report, text } = log.find(entry => entry.fontDiagnostics)
  assert.match(text, /codicon.*failed requests 2/i)
  assert.equal(report.chromiumVersion, browser.version())
  assert.equal(report.error, undefined)
  assert.equal(report.skipped, 0)
  assert.equal(report.failedRequests.length, 2)
  assert.ok(report.failedRequests.some(r => r.url === url + '/missing' && r.status === 404))
  assert.ok(report.failedRequests.some(r => r.url === url + '/reset' && r.errorText))
  assert.ok(report.failedFaces.some(face => face.family === 'Invalid'))
  assert.doesNotMatch(JSON.stringify(report), /Private page text|token=private/)

  const paragraph = report.samples.find(s => s.tag === 'p')
  assert.equal(paragraph.css.fontSize, '18px')
  assert.match(paragraph.css.fontFamily, /Missing/)
  assert.ok(paragraph.fonts.some(f => !f.isCustomFont && f.glyphCount > 0 && f.postScriptName))
  const icons = report.samples.find(s => s.tag === 'span')
  const icon = icons.fonts.find(f => f.isCustomFont && f.familyName === 'codicon')
  assert.equal(icon.glyphCount, 1)
  assert.ok(icons.fonts.some(f => !f.isCustomFont && f.glyphCount > 0))
  assert.ok(!report.samples.some(s => s.tag === 'div'))
})
