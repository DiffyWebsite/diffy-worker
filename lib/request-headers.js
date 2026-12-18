const DEFAULT_BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
const DIFFY_BOT_INFO = '(+https://docs.diffy.website/features/diffy-bot)'
const OTHER_BOT_PATTERN = /(?:bot|crawler|spider)\b|\b(?:facebookexternalhit|slurp)\b/i

function buildUserAgent (value) {
  // A project may have copied a previous worker UA, including its version and info URL.
  const custom = typeof value === 'string'
    ? value.replaceAll(DIFFY_BOT_INFO, '').replace(/\bDiffyBot\b(?:\/[\w.-]+)?/gi, '').trim()
    : ''

  // Older projects may still have the Googlebot override once suggested for analytics.
  const browser = custom && !OTHER_BOT_PATTERN.test(custom) ? custom : DEFAULT_BROWSER
  return `${browser} DiffyBot/1.0 ${DIFFY_BOT_INFO}`
}

function resolveRequestHeaders (job) {
  const entries = job?.args?.headers
  const headers = {}
  const customHeaders = {}
  let userAgentString

  for (const entry of Array.isArray(entries) ? entries : []) {
    const name = typeof entry?.header === 'string' ? entry.header.trim() : ''
    if (!name) continue

    if (name.toLowerCase() === 'user-agent') {
      // The first User-Agent applies to the entire context, including third parties.
      userAgentString ??= buildUserAgent(entry.value)
      headers[name] = userAgentString
    } else {
      // Keep other headers origin-scoped to avoid leaking them or causing CORS preflights.
      headers[name] = entry.value
      customHeaders[name] = entry.value
    }
  }

  return { headers, customHeaders, userAgentString: userAgentString ?? buildUserAgent() }
}

module.exports = { resolveRequestHeaders }
