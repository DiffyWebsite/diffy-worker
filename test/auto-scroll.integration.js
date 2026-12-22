const assert = require('node:assert/strict')
const { existsSync } = require('node:fs')
const { test } = require('node:test')
const { chromium } = require('playwright')
const { ChromiumBrowser } = require('../lib/chromiumBrowser')
const { autoScroll } = require('../lib/func')

test('second scroll checks the live viewport and wheel target', { timeout: 30000 }, async t => {
  const driver = new ChromiumBrowser()
  if (!existsSync(driver.localExecutivePath)) driver.localExecutivePath = chromium.executablePath()
  const browser = await driver.getBrowser(null)
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 800, height: 1000 } })
  const job = { args: { scroll_step: 500, scroll_step_delay: 200 } }
  const wheel = t.mock.method(page.mouse, 'wheel')
  const wait = t.mock.method(page, 'waitForTimeout')

  const run = async (secondPass, options = job) => {
    wheel.mock.resetCalls()
    wait.mock.resetCalls()
    await autoScroll(page, options, { secondPass })
    return wheel.mock.callCount()
  }

  await page.setContent(`<!doctype html><style>html { overscroll-behavior: none }</style>
    <body style="margin:0;height:1000px"></body>`)
  assert.equal(await run(false), 2, 'the first pass still triggers wheel listeners')
  assert.equal(await run(true), 0, 'a full-height viewport needs no second pass')
  assert.deepEqual(wait.mock.calls.map(call => call.arguments[0]), [200, 500])

  await page.evaluate(() => { document.body.style.height = '1500px' })
  assert.equal(await run(true), 3, 'late content extends beyond the viewport')
  assert.equal(await page.evaluate(() => window.scrollY), 0)
  await page.setViewportSize({ width: 800, height: 1500 })
  assert.equal(await run(true), 0, 'resizing to fit removes the need to scroll')

  await page.setContent(`<!doctype html><body style="margin:0">
    <div style="height:100vh;overflow:auto"><div style="height:200vh"></div></div>
  </body>`)
  assert.equal(await run(true), 3, 'a nested panel can scroll under the pointer')
  await page.setContent(`<!doctype html><body style="margin:0">
    <iframe style="display:block;width:100%;height:100vh;border:0"></iframe>
  </body>`)
  assert.equal(await run(true), 3, 'an iframe may have its own scroll range')
  await page.evaluate(() => {
    document.elementFromPoint = () => { throw new Error('Hit testing unavailable') }
  })
  assert.equal(await run(true), 3, 'failed inspection falls back to scrolling')
  assert.equal(await run(true, { args: {} }), 0, 'scrolling remains opt-in')
  assert.equal(wait.mock.callCount(), 0)
})
