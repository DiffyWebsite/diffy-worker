const assert = require('node:assert/strict')
const { once } = require('node:events')
const { readFileSync, rmSync } = require('node:fs')
const { createServer } = require('node:http')
const { test } = require('node:test')
const { chromium } = require('playwright')
const { auth } = require('../lib/func')
const { perform } = require('../lib/funcPerform')
const { submitLogin, verifyDestination } = require('../lib/form-auth')

const login = `<body class="login"><form id="loginform" method="post">
  <input id="user_login" name="user">
  <input id="user_pass" type="password" name="pass">
  <button id="wp-submit">Log in</button>
</form></body>`

// Only loopback requests and test credentials. Exercise actual redirects and
// Playwright's click auto-wait, which are hard to reproduce with unit mocks.
test('browser form login', { timeout: 240000 }, async t => {
  const browser = await chromium.launch({ executablePath: chromium.executablePath() })
  t.after(() => browser.close())
  const posts = new Map()
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    const path = req.url.split('?')[0]
    const redirect = location => {
      res.writeHead(302, { Location: location })
      res.end()
    }
    if (path === '/private') {
      if (req.headers.cookie?.includes('session=valid')) return res.end('<h1>Private</h1>')
      return redirect('/logmein/?redirect_to=/private')
    }
    if (path === '/user') return redirect('/user/login/?destination=home')
    if (path === '/drupal-private') return redirect('/user/login?destination=private')
    if (path === '/ajax-login') {
      return res.end(`${login}<script>
        document.querySelector('form').onsubmit = event => {
          event.preventDefault()
          setTimeout(() => fetch('/session', { method: 'POST' }), 100)
        }
      </script>`)
    }
    if (path === '/session-cookie') {
      setTimeout(() => {
        res.setHeader('Set-Cookie', 'session=valid; Path=/; HttpOnly')
        res.end('OK')
      }, 1000)
      return
    }
    if (path === '/basic') {
      const expected = Buffer.from('test:fixture-only').toString('base64')
      if (req.headers.authorization === 'Basic ' + expected) return res.end('<h1>Private</h1>')
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' })
      return res.end('Unauthorized')
    }
    if (path === '/ajax') {
      return res.end(`<button id="open" onclick="document.querySelector('form').hidden=false">Open</button>
        <form hidden onsubmit="event.preventDefault(); this.hidden=true; document.querySelector('h1').hidden=false">
          <input id="user_pass" type="password"><button id="wp-submit">Sign in</button>
        </form><h1 hidden>Dashboard</h1>`)
    }
    if (req.method === 'POST') {
      posts.set(path, (posts.get(path) || 0) + 1)
      if (path === '/session') return redirect('/session-cookie')
      if (path === '/denied') {
        return res.end(login.replace('<form', '<div id="login_error">Login rejected</div><form'))
      }
      if (path === '/recover' && posts.get(path) === 2) {
        res.setHeader('Set-Cookie', 'session=valid; Path=/; HttpOnly')
        return redirect('/private')
      }
      if (path === '/slow' || path === '/covered') {
        setTimeout(() => {
          res.setHeader('Set-Cookie', 'session=valid; Path=/; HttpOnly')
          redirect('/private')
        }, path === '/slow' ? 11000 : 1000)
        return
      }
    }
    if (path === '/user/login/' || path === '/user/login') {
      return res.end(`<form method="post">
        <input id="edit-name" name="name"><input id="edit-pass" type="password" name="pass">
        <button id="edit-submit">Log in</button></form>`)
    }
    if (path === '/covered') {
      return res.end(login + '<div style="position:fixed;inset:0"></div>')
    }
    res.end(login)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.address().port
  const job = path => ({
    local: true,
    url: origin + '/private',
    breakpoint: 768,
    args: {
      url: origin + path,
      username: 'fixture',
      password: 'fixture-only',
      usernameSelector: '#user_login',
      passwordSelector: '#user_pass',
      submitSelector: '#wp-submit'
    }
  })

  const checkPrivateCapture = async item => {
    const result = await perform(browser, {}, item)
    assert.ok(result.screenshot, result.err)
    try {
      const html = readFileSync(result.html, 'utf8')
      assert.match(html, /<h1>Private<\/h1>/)
      assert.doesNotMatch(html, /loginform/)
    } finally {
      const files = [result.screenshot, result.html, result.jsConsole]
      if (result.screenshot.endsWith('.webp')) files.push(result.screenshot.replace(/\.webp$/, '.png'))
      for (const file of files) rmSync(file, { force: true })
    }
  }

  await t.test('a slow POST finishes with one submission', async () => {
    const page = await browser.newPage()
    await page.goto(origin + '/slow')
    await submitLogin(page, '#wp-submit')
    await page.waitForLoadState('domcontentloaded')
    assert.equal(await page.locator('h1').innerText(), 'Private')
    assert.equal(posts.get('/slow'), 1)
    await page.close()
  })

  await t.test('a covered button waits for a delayed session cookie', async () => {
    const page = await browser.newPage()
    const cookies = await auth(page, job('/covered'))
    assert.ok(cookies.some(cookie => cookie.name === 'session'))
    assert.equal(posts.get('/covered'), 1)
    assert.equal(await page.locator('h1').innerText(), 'Private')
    await page.close()
  })

  await t.test('password-only modal login works without cookies or navigation', async () => {
    const page = await browser.newPage()
    const item = job('/ajax')
    delete item.args.usernameSelector
    delete item.args.username
    item.args.before_login_css = '#open'
    assert.deepEqual(await auth(page, item), [])
    await verifyDestination(page, item)
    assert.ok(await page.locator('h1').isVisible())
    await page.close()
  })

  await t.test('a delayed background POST and redirect set the session before navigation', async () => {
    await checkPrivateCapture(job('/ajax-login'))
    assert.equal(posts.get('/session'), 1)
  })

  await t.test('a return to the redirected Drupal login form cannot become a screenshot', async () => {
    const item = job('/user')
    item.url = origin + '/drupal-private'
    item.args.usernameSelector = '#edit-name'
    item.args.passwordSelector = '#edit-pass'
    item.args.submitSelector = '#edit-submit'
    const result = await perform(browser, {}, item)
    assert.equal(result.authFailed, true)
    assert.match(result.err, /returned the login form/)
    assert.equal(posts.get('/user/login/'), 2)
    assert.equal(result.screenshot, undefined)
  })

  await t.test('a visible rejection fails without a retry', async () => {
    const result = await perform(browser, {}, job('/denied'))
    assert.equal(result.status, false)
    assert.match(result.err, /rejected/)
    assert.equal(posts.get('/denied'), 1)
    assert.equal(result.screenshot, undefined)
  })

  await t.test('a lost session recovers on a fresh login and captures private content', async () => {
    await checkPrivateCapture(job('/recover'))
    assert.equal(posts.get('/recover'), 2)
  })

  await t.test('HTTP Basic still captures the protected page without a form', async () => {
    await checkPrivateCapture({
      local: true,
      url: origin + '/basic',
      breakpoint: 768,
      args: {},
      basicAuth: { user: 'test', password: 'fixture-only' }
    })
  })

  await t.test('a redirect back to the login page gets just one fresh attempt', async () => {
    const result = await perform(browser, {}, job('/logmein/'))
    assert.equal(result.status, false)
    assert.equal(result.authFailed, true)
    assert.match(result.err, /returned the login form/)
    assert.equal(posts.get('/logmein/'), 2)
    assert.equal(result.screenshot, undefined)
    assert.equal(browser.contexts().length, 0)
  })
})
