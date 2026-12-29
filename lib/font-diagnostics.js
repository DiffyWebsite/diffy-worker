const MAX_FAILURES = 50
const MAX_SAMPLES = 32

// Console files can be downloaded independently of the page. Don't copy credentials,
// signed query strings or inline font data into diagnostics.
function fontUrl (value) {
  try {
    const { protocol, origin, pathname } = new URL(value)
    if (protocol !== 'https:' && protocol !== 'http:') return protocol
    return (origin + pathname).slice(0, 512)
  } catch {
    return '[invalid URL]'
  }
}

// Runs in the main document. Chromium reports glyphs for direct text children only.
// Use structural selectors to find the same elements in CDP without touching the DOM.
function findFontSamples (limit) {
  const samples = []
  const seen = new Set()
  const walker = document.createTreeWalker(document.body || document, NodeFilter.SHOW_TEXT)
  let scanned = 0
  let truncated = false
  while (walker.nextNode()) {
    if (++scanned > 2000) {
      truncated = true
      break
    }
    const node = walker.currentNode
    const el = node.parentElement
    if (!el || !node.data.trim()) continue
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
    const style = getComputedStyle(el)
    const css = {
      fontFamily: style.fontFamily.slice(0, 200),
      fontWeight: style.fontWeight,
      fontStyle: style.fontStyle,
      fontSize: style.fontSize,
      letterSpacing: style.letterSpacing,
      lineHeight: style.lineHeight
    }
    const tag = el.localName
    // Keep a second example for non-ASCII text, which may need a fallback font.
    const key = JSON.stringify([tag, css, /\P{ASCII}/u.test(node.data)])
    if (seen.has(key)) continue
    if (samples.length === limit) {
      truncated = true
      break
    }
    seen.add(key)

    const path = []
    for (let current = el; current.parentElement; current = current.parentElement) {
      const index = Array.prototype.indexOf.call(current.parentElement.children, current)
      path.push(':nth-child(' + (index + 1) + ')')
    }
    const rect = el.getBoundingClientRect()
    samples.push({
      selector: ':root > ' + path.reverse().join(' > '),
      tag,
      x: Math.round(rect.left + window.scrollX),
      y: Math.round(rect.top + window.scrollY),
      css
    })
  }

  const failedFaces = []
  for (const face of document.fonts) {
    if (face.status !== 'error') continue
    if (failedFaces.length === limit) {
      truncated = true
      break
    }
    failedFaces.push({ family: face.family.slice(0, 200), weight: face.weight, style: face.style })
  }
  return { samples, truncated, failedFaces, fontSetStatus: document.fonts.status }
}

async function readSamples (session, samples) {
  const { root } = await session.send('DOM.getDocument', { depth: 0 })
  await session.send('CSS.enable')
  const results = await Promise.all(samples.map(async ({ selector, ...sample }) => {
    try {
      const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector })
      if (!nodeId) return null
      const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId })
      return { ...sample, fonts }
    } catch {
      // A dynamic page can remove a node between selection and inspection.
      return null
    }
  }))
  const recorded = results.filter(Boolean)
  return { samples: recorded, skipped: samples.length - recorded.length }
}

async function renderedFonts (page, timeoutMs) {
  let timer
  let sessionPromise
  let info = {}
  const deadline = new Error('Font inspection timed out')
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(deadline), timeoutMs)
  })
  try {
    const { samples, ...status } = await Promise.race([
      page.evaluate(findFontSamples, MAX_SAMPLES), timeout
    ])
    info = status
    if (!samples.length) return { ...info, samples: [], skipped: 0 }

    sessionPromise = page.context().newCDPSession(page)
    const client = await Promise.race([sessionPromise, timeout])
    const usage = await Promise.race([readSamples(client, samples), timeout])
    return { ...info, ...usage }
  } catch (err) {
    return { ...info, error: err === deadline ? 'timeout' : 'unavailable' }
  } finally {
    clearTimeout(timer)
    // Detach even if session creation finishes after our deadline.
    if (sessionPromise) sessionPromise.then(client => client.detach()).catch(() => {})
  }
}

function startFontDiagnostics (page) {
  // An HTTP error can also trigger requestfailed. Merge by request, preserving retries.
  const failures = new Map()
  let failuresTruncated = false
  function record (request, details) {
    if (request.resourceType() !== 'font') return
    if (!failures.has(request) && failures.size >= MAX_FAILURES) {
      failuresTruncated = true
      return
    }
    failures.set(request, { url: fontUrl(request.url()), ...failures.get(request), ...details })
  }
  const onResponse = response => {
    if (response.status() >= 400) record(response.request(), { status: response.status() })
  }
  const onFailure = request => {
    record(request, { errorText: request.failure()?.errorText || 'Request failed' })
  }
  page.on('response', onResponse)
  page.on('requestfailed', onFailure)

  return async function finish (timeoutMs = 1000) {
    page.off('response', onResponse)
    page.off('requestfailed', onFailure)
    const report = await renderedFonts(page, timeoutMs)
    const fontDiagnostics = {
      chromiumVersion: page.context().browser()?.version(),
      platform: process.platform,
      arch: process.arch,
      failedRequests: [...failures.values()],
      failuresTruncated,
      ...report
    }
    const names = new Set((report.samples || []).flatMap(sample =>
      sample.fonts.map(font => font.postScriptName || font.familyName)
    ))
    const rendered = report.error || [...names].join(', ').slice(0, 500) || 'no samples'
    const failureCount = failures.size + (failuresTruncated ? '+' : '')
    return {
      type: 'info',
      text: `[Diffy] Font diagnostics | ${rendered} | failed requests ${failureCount}`,
      location: {},
      fontDiagnostics
    }
  }
}

module.exports = { startFontDiagnostics }
