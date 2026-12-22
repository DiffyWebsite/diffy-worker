const assert = require('node:assert/strict')
const { describe, it } = require('node:test')
const { errors } = require('playwright')
const { navigateForScreenshot } = require('../lib/func')

const url = 'https://example.org/'

describe('Screenshot navigation', () => {
  it('loads the page before waiting briefly for network idle', async () => {
    const calls = []
    const response = { status: () => 200 }
    const page = {
      async goto (...args) {
        calls.push(args)
        return response
      },
      async waitForLoadState (...args) {
        calls.push(args)
      }
    }

    assert.equal(await navigateForScreenshot(page, url), response)
    assert.deepEqual(calls, [
      [url, { waitUntil: 'load' }],
      ['networkidle', { timeout: 10000 }]
    ])
  })

  it('keeps the original response when only the idle wait times out', async t => {
    const response = { status: () => 404 }
    const page = {
      goto: t.mock.fn(async () => response),
      async waitForLoadState () { throw new errors.TimeoutError('network busy') }
    }

    assert.equal(await navigateForScreenshot(page, url), response)
    assert.equal(page.goto.mock.callCount(), 1)
  })

  it('propagates navigation timeouts to the existing retry path', async t => {
    const timeout = new errors.TimeoutError('load failed')
    const page = {
      async goto () { throw timeout },
      waitForLoadState: t.mock.fn()
    }

    await assert.rejects(navigateForScreenshot(page, url), timeout)
    assert.equal(page.waitForLoadState.mock.callCount(), 0)
  })

  it('propagates page errors during the idle wait', async () => {
    const error = new Error('Target closed')
    const page = {
      async goto () {},
      async waitForLoadState () { throw error }
    }

    await assert.rejects(navigateForScreenshot(page, url), error)
  })
})
