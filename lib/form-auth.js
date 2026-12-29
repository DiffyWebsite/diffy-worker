const logger = require('./logger')

// Each login attempt has its own page. Keep the resolved login path off the job
// and discard it when the page goes away, including on a retry.
const loginEndpoints = new WeakMap()
const LOGIN_QUIET_MS = 400
const LOGIN_REQUEST_TIMEOUT_MS = 15000

class AuthenticationError extends Error {
  constructor (reason, retryable = false) {
    super('Authentication failed: ' + reason)
    this.name = 'AuthenticationError'
    this.retryable = retryable
  }
}

// A document can already be networkidle when a form submits via fetch/XHR.
// Listen before the action so even a request started in the click handler counts.
async function submitAndWait (page, action) {
  loginEndpoints.set(page, endpoint(page.url()))
  const pending = new Set()
  const tracked = new WeakSet()
  let navigated = false
  let lastActivity = 0
  const onNavigation = frame => {
    if (frame === page.mainFrame()) navigated = true
  }
  const started = request => {
    const type = request.resourceType()
    if (navigated || (type !== 'fetch' && type !== 'xhr')) return
    if (request.serviceWorker() || request.frame() !== page.mainFrame()) return
    // Ignore polling GETs, but follow a login POST redirected to a GET.
    if (!['POST', 'PUT', 'PATCH'].includes(request.method()) &&
      !tracked.has(request.redirectedFrom())) return
    tracked.add(request)
    pending.add(request)
  }
  const finished = request => {
    if (pending.delete(request)) lastActivity = Date.now()
  }

  page.on('framenavigated', onNavigation)
  page.on('request', started)
  page.on('requestfinished', finished)
  page.on('requestfailed', finished)
  try {
    await action()
    // Regular submissions continue through Playwright's navigation wait. For
    // AJAX allow a short quiet period for deferred requests and chained logins.
    lastActivity = Date.now()
    const deadline = lastActivity + LOGIN_REQUEST_TIMEOUT_MS
    const settled = () => pending.size === 0 && (navigated || Date.now() - lastActivity >= LOGIN_QUIET_MS)
    while (!settled()) {
      if (Date.now() >= deadline) {
        logger.warn('Background requests still active after login, checking the protected page')
        break
      }
      await page.waitForTimeout(50)
    }
  } finally {
    page.off('framenavigated', onNavigation)
    page.off('request', started)
    page.off('requestfinished', finished)
    page.off('requestfailed', finished)
  }
}

// Playwright's click also waits for navigation. A timeout there can mean that
// the POST was already sent. Only allow the fallback before dispatching a click.
async function submitLogin (page, selector) {
  try {
    await page.click(selector, { trial: true, timeout: 10000 })
  } catch (error) {
    if (error.name !== 'TimeoutError' || !/intercepts pointer events/i.test(error.message)) {
      throw error
    }
    // A DOM click can return while the form POST is still in flight. Playwright
    // waits for navigation on Enter and it works through a pointer-only overlay.
    const nativeButton = await page.$eval(selector, el =>
      el.matches('button, input[type="submit"], input[type="button"], a[href]'))
    if (nativeButton) {
      logger.warn('Login button covered before submission, using Enter')
      return submitAndWait(page, () => page.press(selector, 'Enter', { timeout: 60000 }))
    }
    logger.warn('Custom login control covered before submission, using DOM click')
    return submitAndWait(page, () => page.$eval(selector, el => el.click()))
  }
  await submitAndWait(page, () => page.click(selector, { timeout: 60000 }))
}

function endpoint (value) {
  const url = new URL(value)
  return url.origin + url.pathname.replace(/\/+$/, '')
}

// Detect WordPress by the rendered form, including sites with a custom login path.
// A password field alone could be an account setting or an unrelated widget.
async function checkWordPressLogin (page) {
  const wordpress = await page.locator('body.login #loginform #user_pass').first().isVisible()
  if (wordpress && await page.locator('#login_error:visible, .notice-error:visible').count()) {
    throw new AuthenticationError('WordPress rejected the login. Check the account and login settings.')
  }
  return wordpress
}

async function verifyDestination (page, job) {
  const { args } = job
  const current = page.url()
  if (!/^https?:/i.test(current)) {
    throw new AuthenticationError('The protected page did not load.', true)
  }
  // For example Drupal can redirect /user to /user/login before showing the form.
  const path = endpoint(current)
  const returnedToLogin = path !== endpoint(job.url) &&
    (path === endpoint(args.url) || path === loginEndpoints.get(page))
  const loginForm = await checkWordPressLogin(page) ||
    (returnedToLogin &&
      await page.locator(args.passwordSelector).first().isVisible() &&
      await page.locator(args.submitSelector).first().isVisible())

  if (loginForm) {
    throw new AuthenticationError('The protected page returned the login form.', true)
  }
}

module.exports = { AuthenticationError, submitLogin, checkWordPressLogin, verifyDestination }
