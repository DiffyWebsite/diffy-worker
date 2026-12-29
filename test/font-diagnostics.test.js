const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { test } = require('node:test')
const { startFontDiagnostics } = require('../lib/font-diagnostics')

function makePage (session) {
  const page = new EventEmitter()
  page.context = () => ({
    browser: () => ({ version: () => '158' }),
    newCDPSession: async () => session
  })
  page.evaluate = async () => ({
    samples: [{ selector: 'p', tag: 'p' }],
    failedFaces: [{ family: 'Missing' }]
  })
  return page
}

function fontRequest (url) {
  return {
    resourceType: () => 'font',
    url: () => url,
    failure: () => ({ errorText: 'net::ERR_FAILED' })
  }
}

test('merges HTTP and network errors per font request and removes sensitive URL parts', async () => {
  const page = makePage()
  page.evaluate = async () => ({ samples: [] })
  const finish = startFontDiagnostics(page)
  const url = 'https://user:password@example.org/type.woff2?token=private#fragment'
  const request = fontRequest(url)
  page.emit('response', { status: () => 403, request: () => request })
  page.emit('requestfailed', request)
  page.emit('requestfailed', fontRequest(url))
  page.emit('requestfailed', fontRequest('data:font/woff2;base64,abcd'))
  page.emit('response', { status: () => 200, request: () => fontRequest(url) })
  page.emit('requestfailed', { ...request, resourceType: () => 'image' })

  const entry = await finish()
  const failure = { url: 'https://example.org/type.woff2', errorText: 'net::ERR_FAILED' }
  assert.deepEqual(entry.fontDiagnostics.failedRequests, [
    { ...failure, status: 403 }, failure, { ...failure, url: 'data:' }
  ])
  assert.equal(page.listenerCount('response'), 0)
  assert.equal(page.listenerCount('requestfailed'), 0)
})

test('keeps failures if CDP hangs and detaches the session', async () => {
  let detached = false
  const page = makePage({
    send: () => new Promise(() => {}),
    detach: async () => { detached = true }
  })
  const finish = startFontDiagnostics(page)
  page.emit('requestfailed', fontRequest('https://example.org/failed'))
  const { fontDiagnostics } = await finish(10)
  assert.equal(fontDiagnostics.error, 'timeout')
  assert.equal(fontDiagnostics.failedRequests.length, 1)
  assert.equal(fontDiagnostics.failedFaces[0].family, 'Missing')
  assert.equal(detached, true)
})

test('bounds failure reporting even if the page navigates during inspection', async () => {
  const page = makePage()
  page.evaluate = async () => { throw new Error('Execution context was destroyed') }
  const finish = startFontDiagnostics(page)
  for (let i = 0; i < 60; i++) {
    page.emit('requestfailed', fontRequest('https://example.org/' + i))
  }
  const { fontDiagnostics } = await finish()
  assert.equal(fontDiagnostics.error, 'unavailable')
  assert.equal(fontDiagnostics.failedRequests.length, 50)
  assert.equal(fontDiagnostics.failuresTruncated, true)
})
