const assert = require('node:assert/strict')
const { describe, it } = require('node:test')
const { chromium } = require('playwright')
const { ChromiumBrowser } = require('../lib/chromiumBrowser')
const { buildHeaderState, applyCustomHeaders, findLeakedCustomHeaders } = require('../lib/func')

const identity = 'DiffyBot/1.0 (+https://docs.diffy.website/features/diffy-bot)'
const defaultAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  `(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 ${identity}`

const withUserAgent = value => buildHeaderState({
  args: { headers: [{ header: 'User-Agent', value }] }
}).userAgentString

describe('Screenshot worker User-Agent', () => {
  it('uses the declared value when the custom agent is absent or blank', () => {
    assert.equal(buildHeaderState({}).userAgentString, defaultAgent)
    for (const headers of [false, null, '', [], [null, { header: false }]]) {
      assert.equal(buildHeaderState({ args: { headers } }).userAgentString, defaultAgent)
    }
    for (const value of [undefined, null, '', '   ']) {
      assert.equal(withUserAgent(value), defaultAgent)
    }
  })

  it('falls back to the default for invalid header characters before trimming', () => {
    for (const value of ['Mobile\0/1.0', 'Mobile/1.0\r\n', 'Mobile\x1f/1.0', 'Mobile\x7f/1.0']) {
      assert.equal(withUserAgent(value), defaultAgent)
    }
    assert.equal(withUserAgent('Mobile/1.0\tBrowser/2.0'), `Mobile/1.0\tBrowser/2.0 ${identity}`)
  })

  it('preserves mobile device names that end in bot', () => {
    const mobile = 'Mozilla/5.0 (Linux; Android 10; CUBOT X30) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
    assert.equal(withUserAgent(mobile), `${mobile} ${identity}`)
  })

  it('keeps the first custom browser string and scopes only unrelated headers to the site', () => {
    const headers = [
      { header: ' uSeR-aGeNt ', value: ' Mobile/1.0 ' },
      { header: 'User-Agent', value: 'Second/2.0' },
      { header: 'X-Project', value: 'local' }
    ]
    const state = buildHeaderState({ url: 'https://example.org', args: { headers } })
    const expected = `Mobile/1.0 ${identity}`
    assert.equal(state.userAgentString, expected)
    assert.equal(state.headers['uSeR-aGeNt'], expected)
    assert.equal(state.headers['User-Agent'], expected)
    assert.deepEqual(state.customHeaderNames, ['X-Project'])
    const request = { 'user-agent': expected }
    assert.deepEqual(findLeakedCustomHeaders(state, request), [])
    assert.deepEqual(applyCustomHeaders(state, request), {
      'user-agent': expected,
      'X-Project': 'local'
    })
  })

  it('adds the canonical identity only once, even for previously tagged agents', () => {
    assert.equal(withUserAgent(defaultAgent), defaultAgent)
    for (const suffix of ['DiffyBot/1.0', 'diffybot/0.9 DiffyBot/1.0', identity]) {
      assert.equal(withUserAgent(`Firefox/46.0 ${suffix}`), `Firefox/46.0 ${identity}`)
    }
  })

  it('sets the launch agent without changing headless mode or the host platform', async t => {
    const platform = { darwin: 'mac', win32: 'win' }[process.platform] || 'linux'
    const launch = t.mock.method(chromium, 'launch', async () => {
      const impl = { options: { headful: true }, _platform: () => 'other' }
      return { _connection: { toImpl: () => impl } }
    })
    const browser = new ChromiumBrowser()
    for (const value of ['Mobile/1.0', 'Mobile/1.0\0', undefined]) {
      const job = value ? { args: { headers: [{ header: 'user-agent', value }] } } : {}
      const launched = await browser.getBrowser(null, job)
      const impl = launched._connection.toImpl(launched)
      assert.equal(impl.options.headful, false)
      assert.equal(impl._platform(), platform)
      const { args } = launch.mock.calls.at(-1).arguments[0]
      const userAgents = args.filter(arg => arg.startsWith('--user-agent='))
      assert.deepEqual(userAgents, [`--user-agent=${buildHeaderState(job).userAgentString}`])
    }
  })

  it('falls back to the default for the old analytics setting and other crawlers', () => {
    const legacy = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'
    for (const value of [
      legacy, 'GOOGLEBOT-News', 'bingbot/2.0', `Googlebot/2.1 ${identity}`,
      'ExampleBot/1.0', 'ExampleCrawler/1.0', 'ExampleSpider/1.0', 'facebookexternalhit/1.1',
      'Mozilla/5.0 (compatible; Yahoo! Slurp; +https://example.org)'
    ]) {
      assert.equal(withUserAgent(value), defaultAgent)
    }
  })
})
