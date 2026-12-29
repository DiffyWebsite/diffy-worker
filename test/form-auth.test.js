const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { test } = require('node:test')

const loggerPath = require.resolve('../lib/logger')
require.cache[loggerPath] = { exports: { warn () {}, debug () {} } }

const { AuthenticationError, submitLogin, verifyDestination } = require('../lib/form-auth')
const { auth } = require('../lib/func')
const { Executor } = require('../lib/executor')
const worker = require('../lib/funcPerform')

const timeout = message => Object.assign(new Error(message), { name: 'TimeoutError' })

function loginPage () {
  return Object.assign(new EventEmitter(), {
    url: () => 'https://example.test/login',
    mainFrame: () => 'main'
  })
}

test('a completed click is never repeated after a navigation timeout', async () => {
  const calls = []
  const page = Object.assign(loginPage(), {
    async click (selector, options) {
      calls.push(options.trial ? 'trial' : 'click')
      if (!options.trial) throw timeout('click action done, waiting for scheduled navigations')
    },
    async $eval () { calls.push('DOM click') }
  })
  await assert.rejects(submitLogin(page, '#submit'), /scheduled navigations/)
  assert.deepEqual(calls, ['trial', 'click'])
  assert.deepEqual(page.eventNames(), [])
})

test('only a covered button in the non-submitting trial uses the DOM fallback', async () => {
  let submissions = 0
  const page = Object.assign(loginPage(), {
    async click (selector, options) {
      assert.equal(options.trial, true)
      throw timeout('overlay intercepts pointer events')
    },
    async $eval (selector, handler) {
      return handler({
        matches: () => false,
        click () {
          submissions++
          page.emit('framenavigated', page.mainFrame())
        }
      })
    }
  })
  await submitLogin(page, '#submit')
  page.click = async () => { throw timeout('element is disabled') }
  await assert.rejects(submitLogin(page, '#submit'), /disabled/)
  assert.equal(submissions, 1)
  assert.deepEqual(page.eventNames(), [])
})

test('login waits only on main-frame writes and their redirects, and clears failed requests', async () => {
  const page = loginPage()
  const request = (method, frame = 'main', from = null) => ({
    resourceType: () => 'xhr',
    serviceWorker: () => null,
    frame: () => frame,
    method: () => method,
    redirectedFrom: () => from
  })
  let waited = 0
  const post = request('POST')
  const redirect = request('GET', 'main', post)
  page.click = async (_, options) => {
    if (options.trial) return
    page.emit('request', request('GET'))
    page.emit('request', request('POST', 'child'))
    page.emit('request', post)
    page.emit('requestfinished', post)
    page.emit('request', redirect)
    page.emit('framenavigated', page.mainFrame())
  }
  page.waitForTimeout = async () => {
    assert.equal(++waited, 1)
    page.emit('requestfailed', redirect)
  }
  await submitLogin(page, '#submit')
  assert.equal(waited, 1)
  assert.deepEqual(page.eventNames(), [])
})

test('an unrelated pending request cannot hold the login open indefinitely', async t => {
  const page = loginPage()
  let elapsed = 0
  t.mock.method(Date, 'now', () => elapsed)
  page.click = async (_, options) => {
    if (!options.trial) {
      page.emit('request', {
        resourceType: () => 'fetch',
        frame: () => page.mainFrame(),
        serviceWorker: () => null,
        method: () => 'POST'
      })
    }
  }
  page.waitForTimeout = async ms => {
    elapsed += ms
    assert.ok(elapsed <= 15000)
  }
  await submitLogin(page, '#submit')
  assert.equal(elapsed, 15000)
  assert.deepEqual(page.eventNames(), [])
})

test('public pages, HTTP Basic and cookie-only jobs never run a form login', async () => {
  for (const args of [{}, { cookies: 'test=1' }, { url: '/public' }]) {
    assert.equal(await auth(null, { args, basicAuth: { user: 'test' } }), undefined)
  }
})

test('custom forms need both controls and a return to the login endpoint', async () => {
  const args = {
    url: 'https://example.test/sign-in',
    passwordSelector: '#pass',
    submitSelector: '#submit'
  }
  const job = { url: 'https://example.test/account', args }
  const visible = new Set(['#pass', '#submit'])
  const page = {
    url: () => 'https://example.test/sign-in/?redirect=/account',
    locator: selector => ({ first: () => ({ isVisible: async () => visible.has(selector) }) })
  }
  await assert.rejects(verifyDestination(page, job), e => e instanceof AuthenticationError && e.retryable)
  visible.delete('#submit')
  await verifyDestination(page, job)
  visible.add('#submit')
  page.url = () => job.url
  await verifyDestination(page, job)
})

test('the resolved login URL is specific to one page and excludes the requested page', async () => {
  const job = {
    url: 'https://example.test/account',
    args: { url: 'https://example.test/user', passwordSelector: '#pass', submitSelector: '#submit' }
  }
  const page = loginPage()
  page.url = () => 'https://example.test/user/login/?destination=home'
  page.click = async (_, options) => {
    if (!options.trial) page.emit('framenavigated', page.mainFrame())
  }
  page.locator = selector => ({
    first: () => ({ isVisible: async () => ['#pass', '#submit'].includes(selector) })
  })
  await submitLogin(page, '#submit')
  page.url = () => 'https://example.test/user/login?destination=private'
  await assert.rejects(verifyDestination(page, job), /returned the login form/)
  await verifyDestination({ url: page.url, locator: page.locator }, job)
  await verifyDestination(page, { ...job, url: page.url() })
  page.url = () => 'https://another.test/user/login'
  await verifyDestination(page, job)
})

test('an exhausted login goes to error reporting without another SQS login attempt', async t => {
  const executor = new Executor()
  const job = { params: {}, attempts: 1 }
  const calls = []
  t.mock.method(worker, 'perform', async () => Object.assign(job, {
    status: false, authFailed: true, err: 'Authentication failed'
  }))
  t.mock.method(executor.sqsSender, 'prepareAndSendError', async (item, start, message) => {
    calls.push([item, start, message])
  })
  t.mock.method(executor.sqsSender, 'sendSQSAttempts', async () => calls.push('requeued'))
  t.mock.method(executor.sqsSender, 'sendSQSResult', async () => calls.push('success'))
  await executor.run({}, job, 1234)
  assert.deepEqual(calls, [[job, 1234, 'Authentication failed']])
})

test('error output omits credential fields even if the error image fails', async t => {
  const thumbnail = require('../lib/thumbnail')
  t.mock.method(thumbnail, 'createErrorImage', async () => { throw new Error('no image') })
  const params = { breakpoint: 768, args: { password: 'fixture-only' } }
  const job = { params, authFailed: true }
  const { item_result: output } = await worker.saveError(job, params, 'Authentication failed')
  assert.match(output.error.message, /Authentication failed/)
  assert.doesNotMatch(JSON.stringify(output), /fixture-only/)
})
