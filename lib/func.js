const process = require('process');
const debug = !!process.env.DEBUG;

const fs = require('fs/promises')
const url = require('url')
const crypto = require('crypto')
const sharp = require('sharp')
const logger = require('./logger')
const { resolveRequestHeaders } = require('./request-headers')

const DEFAULT_AUTH_SUBMIT_DELAY_MS = 6000
const DEFAULT_AUTH_SUBMIT_CLICK_TIMEOUT_MS = 10000
const SCREENSHOT_NETWORK_IDLE_TIMEOUT_MS = 10000
const FONT_HOST_DENYLIST = new Set(['fonts.gstatic.com'])
const FONT_FILE_PATTERN = /\.(woff2?|ttf|otf)(?:[?#].*)?$/i
const PANTHEON_HOST_PATTERN = /(^|\.)pantheonsite\.io$/i

const parseHostname = (input) => {
  if (!input || typeof input !== 'string') {
    return ''
  }
  try {
    return new URL(input).hostname.toLowerCase()
  } catch (_) {
    return ''
  }
}

/**
 * Origin ("scheme://host[:port]") of an http(s) URL, lowercased. Empty for anything else.
 */
const parseOrigin = (input) => {
  if (!input || typeof input !== 'string') {
    return ''
  }
  try {
    const parsed = new URL(input)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return ''
    }
    return parsed.origin.toLowerCase()
  } catch (_) {
    return ''
  }
}

/**
 * Origins that belong to the job itself: the page under test, its base URL and the
 * login page. Custom headers are only ever sent to these.
 */
const buildTargetOrigins = (job) => {
  const origins = []
  const candidates = [job?.url, job?.base_url, job?.args?.url]

  candidates.forEach((candidate) => {
    const origin = parseOrigin(candidate)
    if (origin && !origins.includes(origin)) {
      origins.push(origin)
    }
  })

  return origins
}

const isTargetOriginRequest = (headerState, requestUrl) => {
  const origins = headerState?.targetOrigins
  if (!Array.isArray(origins) || !origins.length) {
    return false
  }

  const requestOrigin = parseOrigin(requestUrl)
  return Boolean(requestOrigin) && origins.includes(requestOrigin)
}

const isFontLikeRequest = (requestUrl, resourceType = '') => {
  if (!requestUrl) {
    return resourceType === 'font'
  }
  const hostname = parseHostname(requestUrl)
  if (hostname && FONT_HOST_DENYLIST.has(hostname)) {
    return true
  }

  if (resourceType === 'font') {
    return true
  }

  try {
    const pathname = new URL(requestUrl).pathname || ''
    return FONT_FILE_PATTERN.test(pathname)
  } catch (_) {
    return FONT_FILE_PATTERN.test(requestUrl)
  }
}

const shouldEnableDeterrenceBypass = (jobUrl) => {
  if (!jobUrl) {
    return false
  }
  const hostname = parseHostname(jobUrl)
  return Boolean(hostname && PANTHEON_HOST_PATTERN.test(hostname))
}

const shouldApplyDeterrenceHeader = (deterrenceState, requestUrl, resourceType = '') => {
  if (!deterrenceState?.enabled || !requestUrl) {
    return false
  }

  if (isFontLikeRequest(requestUrl, resourceType)) {
    return false
  }

  const hostname = parseHostname(requestUrl)
  if (!hostname) {
    return false
  }

  return PANTHEON_HOST_PATTERN.test(hostname)
}

const describeError = (err) => {
  if (!err) {
    return 'unknown error'
  }
  if (Object.hasOwn(err, 'message') && err.message) {
    return err.message
  }
  return String(err)
}

const isTargetClosureError = (err) => {
  if (!err) {
    return false
  }
  const message = describeError(err)
  return /Target closed|Session closed|Page closed|Browser has been closed|Protocol error|Execution context was destroyed/i.test(message)
}

const ensurePageOpen = (page, label = 'operation') => {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed())) {
    throw new Error(`Target closed before ${label}`)
  }
}

const checkArgs = (obj, field, checkLength = false) => {
  let result = (Object.hasOwn(obj, 'args') && obj.args && Object.hasOwn(obj.args, field))
  if (checkLength) {
    return (result && obj.args[field].length)
  } else {
    return result
  }
}

const updatePageViewport = async (page, job, maxPageHeight = null) => {
  ensurePageOpen(page, 'updatePageViewport evaluate')

  let scrollHeight
  try {
    scrollHeight = await page.evaluate(() => document.documentElement.scrollHeight)
  } catch (err) {
    if (isTargetClosureError(err)) {
      throw new Error(`Target closed during updatePageViewport evaluate: ${describeError(err)}`)
    }
    throw err
  }

  if (maxPageHeight && scrollHeight > maxPageHeight) {
    scrollHeight = maxPageHeight
  }

  ensurePageOpen(page, 'updatePageViewport resize')
  try {
    await page.setViewportSize({
      width: Number.parseInt(job.breakpoint, 10),
      height: Number.parseInt(scrollHeight, 10)
    })
    // Allow Chromium to finish reflowing before we continue manipulating the page
    await page.waitForTimeout(1000)
  } catch (err) {
    if (isTargetClosureError(err)) {
      throw new Error(`Target closed during updatePageViewport resize: ${describeError(err)}`)
    }
    throw err
  }

  return scrollHeight
}

const random = (low, high) => {
  return crypto.randomInt(low, high + 1);
}

// Runs in the page after the full-height resize. Late content and the viewport
// height cap can leave the document scrollable even after that resize.
const canSkipSecondScroll = ({ x, y }) => {
  const root = document.scrollingElement
  if (!root || root.scrollHeight > root.clientHeight) return false

  // Wheel events go to the element under the mouse, which may scroll independently.
  const target = document.elementFromPoint(x, y)
  if (!target || target.matches('iframe, frame') || target.shadowRoot) return false

  for (let el = target; el && el !== root; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight &&
        ['auto', 'scroll', 'overlay'].includes(window.getComputedStyle(el).overflowY)) {
      return false
    }
  }
  return true
}

const handleCloudflareChallenge = async (page, { maxAttempts = 3, frameWaitMs = 5000, retryDelayMs = 2000 } = {}) => {
  if (!page) {
    return false
  }

  const challengePresent = async () => {
    return await page.evaluate(() => {
      const iframe = document.querySelector('iframe[src*="challenges.cloudflare.com"]')
      const bodyText = document.body?.innerText || ''
      const marker = bodyText.includes('Please unblock challenges.cloudflare.com')
      const turnstile = document.querySelector('[data-cf-challenge], .cf-turnstile, #challenge-stage')
      return Boolean(iframe || marker || turnstile)
    })
  }

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const detected = await challengePresent().catch(() => false)
    if (!detected) {
      return false
    }

    const frameHandle = await page.$('iframe[src*="challenges.cloudflare.com"]')
    if (frameHandle) {
      const frame = await frameHandle.contentFrame()
      if (frame) {
        const button = await frame.waitForSelector('input[type="button"], button, #cf-stage input[type="submit"]', { timeout: frameWaitMs }).catch(() => null)
        if (button) {
          await button.click().catch(() => {})
          await frame.waitForTimeout(1500)
        }
      }
    }

    await page.waitForTimeout(retryDelayMs)

    if (!(await challengePresent().catch(() => false))) {
      return true
    }

    await page.reload({ waitUntil: 'domcontentloaded', timeout: frameWaitMs * 3 }).catch(() => {})
    await page.waitForTimeout(retryDelayMs)

    if (!(await challengePresent().catch(() => false))) {
      return true
    }
  }

  return false
}

const awaitResponse = async (page, timeout = 60000) => {
  const MAX_WAITING_TIME_ACCESS_URL = 10000
  let responseEventOccurred = false
  const responseHandler = () => (responseEventOccurred = true)

  const responseWatcher = new Promise(function (resolve) {
    setTimeout(() => {
      if (!responseEventOccurred) {
        resolve()
      } else {
        setTimeout(() => resolve(), MAX_WAITING_TIME_ACCESS_URL)
      }
      page.off('response', responseHandler)
    }, 500)
  })

  page.on('response', responseHandler)

  return Promise.race([
    responseWatcher,
    page.waitForNavigation({ timeout })
  ])
}

const buildHeaderState = (job) => {
  const { headers, customHeaders, userAgentString } = resolveRequestHeaders(job)
  const targetOrigins = buildTargetOrigins(job)
  const customHeaderNames = Object.keys(customHeaders)

  if (customHeaderNames.length) {
    if (targetOrigins.length) {
      logger.debug('Custom headers scoped to job origins', {
        headers: customHeaderNames,
        targetOrigins
      })
    } else {
      logger.warn('Custom headers configured but no target origin could be resolved; headers will not be sent', {
        headers: customHeaderNames
      })
    }
  }

  const deterrenceEnabled = shouldEnableDeterrenceBypass(job?.url)
  if (deterrenceEnabled) {
    logger.debug('Deterrence-Bypass enabled for pantheonsite.io requests')
  }

  return {
    userAgentString,
    headers,
    customHeaders,
    customHeaderNames,
    targetOrigins,
    deterrenceBypass: {
      enabled: deterrenceEnabled,
      headerName: 'Deterrence-Bypass',
      headerValue: '1'
    }
  }
}

module.exports = {
  checkArgs: (obj, field, checkLength = false) => {
    return checkArgs(obj, field, checkLength)
  },

  navigateForScreenshot: async (page, url) => {
    // Keep the full navigation timeout for load. Background requests can keep
    // networkidle pending indefinitely on an otherwise ready page.
    const response = await page.goto(url, { waitUntil: 'load' })
    try {
      await page.waitForLoadState('networkidle', { timeout: SCREENSHOT_NETWORK_IDLE_TIMEOUT_MS })
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error
      logger.debug('Network idle timed out after load, continuing on the current page', {
        timeoutMs: SCREENSHOT_NETWORK_IDLE_TIMEOUT_MS
      })
    }
    return response
  },

  autoScroll: async (page, job, { secondPass = false } = {}) => {
    if (!checkArgs(job, 'scroll_step')) {
      return;
    }

    const step = job.args.scroll_step || 100;
    const postScrollDelay = job.args.scroll_step_delay || 500;

    try {
      await page.waitForSelector('body', { state: 'attached' });
      const vp = page.viewportSize()
      const cx = Math.floor((vp?.width || 1200) / 2)
      const cy = Math.floor((vp?.height || 500) / 2)
      const skip = secondPass && await page.evaluate(canSkipSecondScroll, { x: cx, y: cy })
        .catch(() => false)

      if (skip) {
        logger.debug('Skipping second scroll because the page fits the viewport')
      } else {
        const scrollHeight = await page.evaluate('document.body.scrollHeight')
        await page.mouse.move(cx, cy)
        for (let totalHeight = 0; totalHeight < scrollHeight; totalHeight += step) {
          await page.mouse.wheel(0, step)
          await page.waitForTimeout(100)
        }
      }
    } catch (e) {
      // Context may be destroyed if page navigates during scroll
      logger.error('autoScroll evaluate failed (page may have navigated)', { error: e?.message || String(e) })
    }

    // Always let the page settle and reset the scroll position and pointer before capture.
    try {
      await page.waitForTimeout(postScrollDelay);
      await page.evaluate(() => {
        window.scrollTo(0, 0)
        if (document.scrollingElement) document.scrollingElement.scrollTop = 0
      });
      await page.mouse.move(0, 0);
      await page.waitForTimeout(500);
    } catch (e) {}

    return Promise.resolve();
  },

  cutElements: async (page, job) => {
    if (!checkArgs(job, 'cut_elements', true)) {
      return Promise.resolve()
    }

    const cssRules = job.args.cut_elements
      .map(selector => selector.trim())
      .filter(selector => selector.length > 0)
      .map(selector => `${selector} { display: none !important; visibility: hidden !important; }`)
      .join('\n')

    if (cssRules) {
      try {
        await page.addStyleTag({ content: cssRules })
      } catch (e) {
        logger.debug('Failed to inject cut_elements CSS rules', { error: e })
      }
    }

    try {
      return await page.evaluate((_elements) => {
        try {
          window.scrollTo(0, 0)
        } catch (e) {}

        let matchedElements = 0

        for (let selector of _elements) {
          selector = selector.trim();

          if (selector.length) {
            document.querySelectorAll(selector).forEach((element) => {
              matchedElements++
              element.style.setProperty('display', 'none', 'important');
              element.style.setProperty('visibility', 'hidden', 'important');

              try {
                element.remove();
              } catch (e) {}
            });
          }
        }

        return matchedElements > 0
      }, job.args.cut_elements)
    } catch (e) {
      logger.error('cutElements evaluate failed (page may have navigated)', { error: e?.message || String(e) })
      return false
    }
  },

  addJsCode: async (page, job) => {
    if (!checkArgs(job, 'js_code', true)) {
      return Promise.resolve()
    }

    // New style: js_code is an array of blocks, each run in isolation so an
    // invalid block does not prevent the blocks below it from running.
    // Old style: js_code is a single string (single-element loop, same behaviour).
    const jsCode = job.args.js_code
    const blocks = Array.isArray(jsCode) ? jsCode : [jsCode]

    for (const block of blocks) {
      if (!block || !String(block).trim().length) {
        continue
      }

      try {
        await page.evaluate(block)
      } catch (e) {
        logger.debug('Failed to evaluate custom js block', { error: e, js_code: block })
      }
    }

    await page.waitForTimeout(2000)
    return page
  },

  /**
   * Inject the project custom CSS on every navigation.
   *
   * auth() navigates to the login page itself, so a style tag added beforehand is
   * discarded. An init script survives that navigation and lands before the page
   * scripts run, which is what it takes to hide an overlay that would otherwise
   * cover the login form.
   */
  addCssCodeOnNavigation: async (page, job) => {
    if (!checkArgs(job, 'css_code', true)) {
      return Promise.resolve()
    }

    try {
      await page.addInitScript((cssCode) => {
        const injectStyle = () => {
          const style = document.createElement('style')
          style.textContent = cssCode
          document.head.appendChild(style)
        }

        if (document.head) {
          injectStyle()
        } else {
          document.addEventListener('DOMContentLoaded', injectStyle)
        }
      }, job.args.css_code)
    } catch (e) {
      logger.error('Failed to add init style script', { error: e, css_code: job.args.css_code })
    }

    return page
  },

  addCssCode: async (page, job) => {
    if (!checkArgs(job, 'css_code', true)) {
      return Promise.resolve()
    }

    try {
      await page.addStyleTag({ content: job.args.css_code });
    } catch (e) {
      logger.error('Failed to add style tag', { error: e, css_code: job.args.css_code });
    }

    await page.waitForTimeout(2000)
    return page;
  },

  addFixtures: async (page, job) => {
    if (!checkArgs(job, 'fixtures', true)) {
      return Promise.resolve()
    }

    try {
      await page.evaluate((_fixtures) => {

        const clampPositive = (value, fallback) => {
          const number = Number.parseFloat(value)
          if (Number.isFinite(number) && number > 0) {
            return Math.round(number)
          }
          return fallback
        }

        const buildInlinePlaceholder = (width, height, label = 'Diffy fixture') => {
          const safeWidth = clampPositive(width, 300)
          const safeHeight = clampPositive(height, 200)
          const text = `${safeWidth}x${safeHeight}`
          const svg = `<?xml version="1.0" encoding="UTF-8"?>\n` +
            `<svg xmlns="http://www.w3.org/2000/svg" width="${safeWidth}" height="${safeHeight}" viewBox="0 0 ${safeWidth} ${safeHeight}">` +
            `<defs><style>@font-face{font-family:'Inter';src:local('Arial')}</style></defs>` +
            `<rect width="100%" height="100%" fill="#d8d8d8"/>` +
            `<line x1="0" y1="0" x2="${safeWidth}" y2="${safeHeight}" stroke="#b0b0b0" stroke-width="2"/>` +
            `<line x1="${safeWidth}" y1="0" x2="0" y2="${safeHeight}" stroke="#b0b0b0" stroke-width="2"/>` +
            `<text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" font-family="'Inter',sans-serif" font-size="${Math.max(12, Math.round(Math.min(safeWidth, safeHeight) / 8))}" fill="#6b6b6b">${text}</text>` +
            `<title>${label}</title>` +
            `</svg>`

          return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
        }

        function diffyImageFixture (el, selector) {
          return new Promise((resolve) => {
            try {
              const w = clampPositive(el.width || el.naturalWidth, 300)
              const h = clampPositive(el.height || el.naturalHeight, 200)
              const src = el.src || null

              if (src && w && h) {
                const placeholderSrc = buildInlinePlaceholder(w, h, 'Diffy image fixture')

                try {
                  el.src = placeholderSrc
                } catch (_) {}

                if (el.hasAttribute('data-src')) {
                  el.setAttribute('data-src', placeholderSrc)
                }

                if (el.hasAttribute('srcset')) {
                  el.setAttribute('srcset', `${placeholderSrc} 1x`)
                }

                try {
                  el.setAttribute('data-diffy-fixture', 'image')
                  el.setAttribute('data-diffy-fixture-size', `${w}x${h}`)
                } catch (_) {}

                if (typeof el.decode === 'function') {
                  el.decode().catch(() => {})
                }
                return resolve()
              }
            } catch (e) {}

          return resolve()
        })
      }

      function diffyBackgroundImageFixture (el) {
        return new Promise((resolve) => {
          try {
            const elStyle = el.currentStyle || window.getComputedStyle(el, false);
            const backgroundImage = elStyle.backgroundImage.slice(4, -1).replace(/\"/g, '');

            if (!backgroundImage) {
              // No background image
              return resolve()
            }

            getImageInfo(backgroundImage)
              .then((imageInfo) => {
                if (imageInfo.width && imageInfo.height) {
                    const width = clampPositive(Math.round(imageInfo.width), 300);
                    const height = clampPositive(Math.round(imageInfo.height), 200);
                    const newBackgroundImageSrc = buildInlinePlaceholder(width, height, 'Diffy background fixture');
                    const newBackgroundImage = new Image();
                    newBackgroundImage.addEventListener('load', () => {
                        el.style.backgroundImage = 'url(' + newBackgroundImageSrc + ')';
                        try {
                          el.setAttribute('data-diffy-fixture', 'background-image');
                          el.setAttribute('data-diffy-fixture-size', `${width}x${height}`);
                        } catch (_) {}
                        resolve();
                    });
                    newBackgroundImage.addEventListener('error', () => {
                        resolve();
                    });

                    // @TODO add timeout in case image is not loaded

                    newBackgroundImage.src = newBackgroundImageSrc;
                } else {
                    resolve();
                }
              })
              .catch(() => {
                return resolve()
              })
          } catch (e) {
            // console.error('Failed to diffy image fixture', e) // TODO: Prettify error dump

            return resolve()
          }
        })
      }

      function getImageInfo (url) {
        return new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject();
          img.src = url;
        });
      }

      function diffyTextFixture (el, content) {
        return new Promise((resolve) => {
          try {
            el.innerHTML = content
          } catch (e) {
            // console.error('Failed to diffy text fixture', e) // TODO: Prettify error dump
          }

          return resolve()
        })
      }

      const fixturePromises = []

      for (let fixture of _fixtures) {
        const selector = (fixture.selector) ? fixture.selector.trim() : ''
        const type = (fixture.type) ? fixture.type.trim() : ''
        const content = (fixture.content) ? fixture.content.trim() : ''

        if (!selector.length) {
          continue;
        }

        const element = document.querySelectorAll(selector)

        if (!element) {
          continue;
        }

        const elementKeys = Object.keys(element)

        for (let i = 0; i < elementKeys.length; ++i) {
          if (type === 'image') {
            fixturePromises.push(diffyImageFixture(element[elementKeys[i]], selector))
          } else if (type === 'background image') {
            fixturePromises.push(diffyBackgroundImageFixture(element[elementKeys[i]]))
          } else {
            fixturePromises.push(diffyTextFixture(element[elementKeys[i]], content))
          }
        }
      }

      if (fixturePromises.length) {
        return Promise.all(fixturePromises)
      } else {
        return Promise.resolve()
      }

    }, job.args.fixtures)
    } catch (e) {
      logger.error('addFixtures evaluate failed (page may have navigated)', { error: e?.message || String(e) })
    }

    logger.debug('Diffy fixtures were added.')

    await new Promise(resolve => setTimeout(resolve, 5000));
    return page
  },

  hideBanners: async (page, job) => {
    if (!checkArgs(job, 'elements', true)) {
      return Promise.resolve()
    }

    try {
      return await page.evaluate((_elements) => {
        const isVisible = (element) => {
          if (!element) {
            return false
          }
          const style = window.getComputedStyle(element)
          return (
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            style.opacity !== '0' &&
            element.offsetWidth > 0 &&
            element.offsetHeight > 0
          )
        }

        const masked = new WeakSet()

        const maskElement = (element) => {
          if (masked.has(element) || !isVisible(element)) {
            return
          }

          const rect = element.getBoundingClientRect()
          if (!rect || rect.width <= 0 || rect.height <= 0) {
            return
          }

          masked.add(element)

          const overlay = document.createElement('div')
          overlay.dataset.diffyMaskOverlay = 'true'
          Object.assign(overlay.style, {
            display: 'block',
            position: 'absolute',
            top: `${rect.top + window.scrollY}px`,
            left: `${rect.left + window.scrollX}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
            backgroundColor: '#00aa00',
            zIndex: '2147483647',
            pointerEvents: 'none'
          })

          document.body.appendChild(overlay)
        }

        const selectors = (Array.isArray(_elements) ? _elements : [])
          .filter((selector) => typeof selector === 'string' && selector.trim().length)
          .map((selector) => selector.trim())

        const maskAll = () => {
          selectors.forEach((selector) => {
            document.querySelectorAll(selector).forEach((element) => {
              maskElement(element)
            })
          })
        }

        window.scrollTo(0, 0)
        maskAll()

        setInterval(() => {
          try {
            maskAll()
          } catch (e) {
            // an invalid selector must not kill the re-scan loop
          }
        }, 500)
      }, job.args.elements)
    } catch (e) {
      logger.error('hideBanners evaluate failed (page may have navigated)', { error: e?.message || String(e) })
    }
  },

  updatePageViewport: async (page, job, maxPageHeight = null) => {
    return updatePageViewport(page, job, maxPageHeight)
  },

  delayBeforeScreenshot: async (page, job) => {
    if (checkArgs(job, 'delay_before_screenshot')) {
      await new Promise(resolve => setTimeout(resolve, job.args.delay_before_screenshot * 1000));
      return page
    }

    return Promise.resolve()
  },

  addCookies: async (job) => {
    if (!checkArgs(job, 'cookies')) {
      return []
    }

    let items = job.args.cookies.split(';')
    let cookies = []
    const urlObj = url.parse(job.url, true)

    items.forEach((item) => {
      let els = item.split('=')
      if (els[0] && els[1]) {
        cookies.push({
          name: els[0],
          value: els[1],
          domain: urlObj.host,
          path: '/',
          expires: Math.round(new Date().getTime() / 1000) + (60 * 60),
          httpOnly: false,
          secure: false,
          session: false
        })
      }
    })

    return cookies
  },

  auth: async (page, job) => {
    // @TODO !checkArgs(job, 'username') || !checkArgs(job, 'usernameSelector') - doesn't exist for netlify
    if (!checkArgs(job, 'url') || !checkArgs(job, 'passwordSelector') || !checkArgs(job, 'submitSelector') || !checkArgs(job, 'password')) {
      return Promise.resolve()
    }

    let url = job.args.url

    const context = page.context();
    await context.clearCookies();

    logger.debug(`Navigating to ${url}`);

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {
      logger.debug('Login page never reached networkidle; continuing anyway.');
    });

    await awaitResponse(page, 60000)

    await updatePageViewport(page, job)

    if (checkArgs(job, 'before_login_css')) {
      logger.debug("Clicking before login element.");

      try {
        await page.evaluate((job) => {
          document.querySelector(job.args.before_login_css).click()
        }, job)
      } catch (error) {
        logger.warn('Before login css error', { error, before_login_css: job.args.before_login_css })
      }
    }

    if (job.args.usernameSelector) {
      await page.waitForSelector(job.args.usernameSelector)
      logger.debug("Typing username.");
      await page.type(job.args.usernameSelector, job.args.username, { delay: 10 }); // Increased delay
    }

    await page.waitForSelector(job.args.passwordSelector)
    logger.debug("Typing password.");
    await page.type(job.args.passwordSelector, job.args.password, { delay: 10 }); // Increased delay

    await page.waitForTimeout(DEFAULT_AUTH_SUBMIT_DELAY_MS)

    await page.waitForSelector(job.args.submitSelector)
    logger.debug("Clicking submit button.");
    await page.focus(job.args.submitSelector)
    try {
      await page.click(job.args.submitSelector, { timeout: DEFAULT_AUTH_SUBMIT_CLICK_TIMEOUT_MS });
    } catch (error) {
      logger.warn('Submit click intercepted, falling back to DOM click.', { error: describeError(error), submitSelector: job.args.submitSelector })
      await page.$eval(job.args.submitSelector, (el) => el.click())
    }

    try {
      // Wait for navigation to complete when either the DOM is fully loaded
      // or the network becomes idle (excluding persistent connections like WebSockets)
      // Add a 20-second delay to allow any asynchronous operations to complete before retrieving cookies
      await page.waitForLoadState('networkidle', { timeout: 120000 });
      logger.debug("Navigation after login successful.");
    } catch (error) {
      logger.error('Navigation after login failed', { error })
      // Retry logic or handle the failure as needed
      return Promise.resolve();
    }

    logger.debug("Authentication process completed.");

    const cookies = await context.cookies()
    if (cookies && cookies.length) {
      const cookieNames = cookies.map(cookie => cookie?.name).filter(Boolean)
      logger.debug('Captured authentication cookies.', { cookies: cookieNames })
    } else {
      logger.warn('Authentication completed but no cookies were returned.')
    }

    return cookies
  },

  removeFile: async (filepath) => {
    await fs.rm(filepath, { force: true })
  },

  random: (min, max) => {
    return random(min, max)
  },

  handleCloudflareChallenge: async (page, options = {}) => {
    return handleCloudflareChallenge(page, options)
  },

  /**
   * Get tmp dir for screenshots.
   * @returns {string}
   */
  // getTmpDir: () => {
  //   let tmp = (process.env.TMP_PATH && process.env.TMP_PATH.length) ? this._rTrim(process.env.TMP_PATH) : '/tmp'
  //   tmp += '/diffy'
  //   if (!fs.existsSync(tmp)) fs.mkdirSync(tmp, { recursive: true })
  //   return tmp
  // },
  //
  // Can't use emptyDirSync as it is part of fs-extra that requires node 18 at minimum. We run on 16 still.
  // cleanTmpDir: () => {
  //   const tmp = this.getTmpDir()
  //   fs.emptyDirSync(tmp)
  // },

  /**
   * Resolve the header state for a job.
   *
   * Custom headers are deliberately NOT installed with `page.setExtraHTTPHeaders`: that
   * applies them to every request, including cross-origin ones. A non-safelisted header on a
   * cross-origin request makes the browser preflight it, and third-party hosts such as
   * fonts.gstatic.com do not list those headers in Access-Control-Allow-Headers, so the
   * request dies with ERR_FAILED and the web fonts never load. Use the helpers below to
   * attach them per request, target origin only.
   */
  buildHeaderState: (job) => {
    const state = buildHeaderState(job)

    if (state.userAgentString.length) {
      logger.debug('User-Agent: "' + state.userAgentString + '"')
    }

    return state
  },

  /**
   * True when the request goes to one of the job's own origins, i.e. the only place custom
   * headers may be sent.
   */
  shouldApplyCustomHeaders: (headerState, requestUrl) => {
    if (!headerState?.customHeaderNames?.length) {
      return false
    }
    return isTargetOriginRequest(headerState, requestUrl)
  },

  /**
   * Lowercased names of custom headers present on a request that must not carry them.
   * Belt and braces: nothing sets them globally any more, but anything that slips through
   * (redirect replays, page-initiated fetches copying headers) is removed before the request
   * leaves the browser.
   */
  findLeakedCustomHeaders: (headerState, requestHeaders) => {
    if (!headerState?.customHeaderNames?.length || !requestHeaders) {
      return []
    }

    return headerState.customHeaderNames
      .map((name) => name.toLowerCase())
      .filter((name) => Object.hasOwn(requestHeaders, name))
  },

  /**
   * Copy the job's custom headers onto a request header map, replacing any casing variant
   * already present so the request cannot end up with the header twice.
   */
  applyCustomHeaders: (headerState, headers) => {
    if (!headerState?.customHeaderNames?.length || !headers) {
      return headers
    }

    headerState.customHeaderNames.forEach((name) => {
      const lowerName = name.toLowerCase()
      if (lowerName !== name && Object.hasOwn(headers, lowerName)) {
        delete headers[lowerName]
      }
      headers[name] = String(headerState.customHeaders[name] ?? '')
    })

    return headers
  },

  shouldApplyDeterrenceHeader: (state, requestUrl, resourceType = '') => {
    return shouldApplyDeterrenceHeader(state, requestUrl, resourceType)
  },

  cropElement: async (page, job) => {
    if (!checkArgs(job, 'crop')) {
      return Promise.resolve()
    }

    try {
      return await page.evaluate(async (_selector) => {

        const getPosition = (el) => {
          if (!el) {
            return
          }
          let xPos = 0
          let yPos = 0
          const rect = el.getBoundingClientRect()
          while (el) {
            if (el.tagName === 'BODY') {
              // deal with browser quirks with body/window/document and page scroll
              const xScroll = el.scrollLeft || document.documentElement.scrollLeft
              const yScroll = el.scrollTop || document.documentElement.scrollTop

              xPos += (el.offsetLeft - xScroll + el.clientLeft)
              yPos += (el.offsetTop - yScroll + el.clientTop)
            } else {
              // for all other non-BODY elements
              xPos += (el.offsetLeft - el.scrollLeft + el.clientLeft)
              yPos += (el.offsetTop - el.scrollTop + el.clientTop)
            }

            el = el.offsetParent
          }

          return {
            left: xPos,
            top: yPos,
            width: rect.width,
            height: rect.height,
          }
        }

        window.scrollTo(0, 0)
        return getPosition(document.querySelector(_selector));

      }, job.args.crop)
    } catch (e) {
      logger.error('cropElement evaluate failed (page may have navigated)', { error: e?.message || String(e) })
      return undefined
    }
  },

  getPageHtml: async (page) => {
    try {
      return await page.evaluate(() => {
        return document.documentElement.outerHTML
      })
    } catch (e) {
      logger.error('getPageHtml failed (page may have navigated)', { error: e?.message || String(e) })
      return ''
    }
  },

  getPageMhtml: async (page) => {
    try {
      const cdp = await page.context().newCDPSession(page);
      const { data } = await cdp.send('Page.captureSnapshot', { format: 'mhtml' });
      return data;
    } catch (e) {
      logger.error('getPageMhtml failed (page may have navigated)', { error: e?.message || String(e) })
      return ''
    }
  },

  getImageSize: async (file) => {
    try {
        const metadata = await sharp(file).metadata();
        return {
            height: metadata.height,
            width: metadata.width
        };
    } catch (err) {
        logger.error('Failed to get file metadata', { error: err });
        throw new Error(err.message);
    }
  },

  recordViewportRelativeHeights: async (page) => {
    try {
      return await page.evaluate(() => {
        const viewportHeight = window.innerHeight
        const SKIP_TAGS = new Set(['SCRIPT', 'NOSCRIPT', 'STYLE', 'LINK', 'BR', 'HR'])
        window.__diffyRecordedHeights = []

        const walk = (node) => {
          for (const child of node.children) {
            if (!child.offsetHeight) continue
            if (SKIP_TAGS.has(child.tagName)) continue
            if (window.getComputedStyle(child).getPropertyValue('opacity') <= 0) continue

            const ratio = child.offsetHeight / viewportHeight
            if (ratio >= 0.30) {
              window.__diffyRecordedHeights.push({
                node: child,
                height: child.offsetHeight,
                ratio: ratio,
              })
            }
            walk(child)
          }
        }
        walk(document.body)
        return window.__diffyRecordedHeights.length
      })
    } catch (err) {
      logger.warn('recordViewportRelativeHeights failed', { error: err?.message || String(err) })
      return 0
    }
  },

  fixViewportRelativeHeights: async (page, cleanup = false) => {
    try {
      return await page.evaluate((shouldCleanup) => {
        if (!window.__diffyRecordedHeights) return 0

        const viewportHeight = window.innerHeight
        const ORIGINAL_VIEWPORT = 1000
        const viewportGrowthRatio = viewportHeight / ORIGINAL_VIEWPORT
        let fixedCount = 0

        for (const entry of window.__diffyRecordedHeights) {
          if (!document.body.contains(entry.node)) continue

          const currentHeight = entry.node.offsetHeight
          if (currentHeight <= entry.height * 1.5) continue

          const growthRatio = currentHeight / entry.height
          if (growthRatio <= viewportGrowthRatio * 0.5) continue

          entry.node.style.setProperty('height', entry.height + 'px', 'important')
          entry.node.style.setProperty('max-height', entry.height + 'px', 'important')

          const computedMinHeight = parseFloat(window.getComputedStyle(entry.node).minHeight) || 0
          if (computedMinHeight > entry.height) {
            entry.node.style.setProperty('min-height', '0px', 'important')
          }

          if (entry.node.scrollHeight > entry.node.offsetHeight + 5) {
            entry.node.style.height = ''
            entry.node.style.maxHeight = ''
            entry.node.style.minHeight = ''
          } else {
            fixedCount++
          }
        }

        if (shouldCleanup) {
          delete window.__diffyRecordedHeights
        }

        return fixedCount
      }, cleanup)
    } catch (err) {
      logger.warn('fixViewportRelativeHeights failed', { error: err?.message || String(err) })
      return 0
    }
  },
}
