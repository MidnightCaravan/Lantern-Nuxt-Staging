/**
 * Real-browser CSRF regression check for macOS Safari.
 *
 * Models the flow a person performs in Safari: load /login, let the page fetch
 * its token, then submit the form. It also reproduces the two browser-only
 * failure states that a single-cookie HTTP client such as Python's cookiejar
 * cannot show:
 *
 *   1. a duplicate `lantern_nuxt_csrf` cookie at a deeper path shadowing the
 *      current token;
 *   2. the issued token no longer matching the cookie the browser stores.
 *
 * Only statuses, lengths and match booleans are printed; token and cookie
 * values are never written to the terminal.
 *
 * Usage:
 *   node scripts/browser-csrf-check.mjs [baseUrl] [webdriverPort]
 *
 * Requires Safari's Develop ▸ Allow Remote Automation switch and a running
 * Lantern server. The script performs two login attempts with a deliberately
 * wrong password; Flask's login rate limit (10 attempts per 15 minutes per
 * client IP) applies, so a repeat run inside that window reports SKIP instead
 * of failing. The script forces the Staging account environment and increments
 * its auth_rate_limits counter; it does not write account or content rows.
 * For safety, only loopback HTTP(S) URLs are accepted.
 */
import { spawn } from 'node:child_process'
import process from 'node:process'
import { parseWebDriverPort } from './browser-csrf-port.mjs'

const requestedBase = process.argv[2] ?? 'http://127.0.0.1:8791'
let parsedBase
try {
  parsedBase = new URL(requestedBase)
} catch {
  console.error('Invalid base URL. Use a local Lantern URL such as http://127.0.0.1:8791.')
  process.exit(2)
}
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
if (
  !loopbackHosts.has(parsedBase.hostname)
  || !['http:', 'https:'].includes(parsedBase.protocol)
  || parsedBase.username
  || parsedBase.password
  || parsedBase.pathname !== '/'
  || parsedBase.search
  || parsedBase.hash
) {
  console.error('Refusing non-loopback or non-origin base URL. This diagnostic is local-only.')
  process.exit(2)
}
const base = parsedBase.origin
const port = parseWebDriverPort(process.argv[3] ?? '4455')
if (!port) {
  console.error('Invalid WebDriver port. Provide a decimal TCP port between 1 and 65535.')
  process.exit(2)
}
const driver = `http://127.0.0.1:${port}`

let failures = 0
let skipped = 0
const results = []

function check(name, ok, detail = '') {
  if (!ok) failures++
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${detail}` : ''}`)
}

/**
 * Flask limits login to 10 attempts per 15 minutes per client IP, so a repeated
 * run can legitimately hit the limit. Report that as a skip instead of a
 * failure; it is not a CSRF result.
 */
function checkLogin(name, message) {
  if (message === 'Too many attempts. Please wait before trying again.') {
    skipped++
    results.push(`SKIP  ${name}: rate limited, retry after the 15 minute window`)
    return
  }
  check(name, message === 'Invalid email or password.', message ?? 'no message')
}

async function command(method, path, body) {
  const response = await fetch(`${driver}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(`WebDriver ${method} ${path} failed: ${payload?.value?.error ?? response.status}`)
  }
  return payload.value
}

async function waitForDriver(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await fetch(`${driver}/status`)
      return true
    } catch {
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }
  return false
}

const driverProcess = spawn('safaridriver', ['--port', port], { stdio: 'ignore' })
driverProcess.on('error', () => {})
if (!await waitForDriver()) {
  driverProcess.kill()
  console.error('Unable to reach safaridriver. Enable Safari ▸ Develop ▸ Allow Remote Automation and retry.')
  process.exit(2)
}

let sessionId = ''
try {
  const session = await command('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'safari' } } })
  sessionId = session.sessionId
  const at = path => `/session/${sessionId}${path}`
  const run = script => command('POST', at('/execute/sync'), { script, args: [] })
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

  const cookieList = `document.cookie.split(';').map(part => part.trim()).filter(Boolean)`
  const submitLogin = `
    const setValue = (element, value) => {
      const setter = Object.getOwnPropertyDescriptor(element.constructor.prototype, 'value').set;
      setter.call(element, value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    };
    setValue(document.querySelector('#email'), 'browser-csrf-check@example.invalid');
    setValue(document.querySelector('#password'), 'deliberately-wrong-password');
    setValue(document.querySelector('#database'), 'staging');
    document.querySelector('button[type=submit]').click();
    return true;
  `
  const readFlash = `const el = document.querySelector('.flash'); return el ? el.textContent.trim() : null;`

  await command('POST', at('/url'), { url: `${base}/login` })
  await sleep(2500)

  const landed = await run(`
    const names = ${cookieList}.map(cookie => cookie.split('=')[0]);
    const csrf = ${cookieList}.filter(cookie => cookie.startsWith('lantern_nuxt_csrf='));
    return { names, csrfCount: csrf.length, csrfLengths: csrf.map(cookie => cookie.length) };
  `)
  check('login page stores one CSRF cookie', landed.csrfCount === 1, `cookies: ${landed.names.join(', ') || 'none'}`)
  check('CSRF cookie value length', landed.csrfLengths.every(length => length === 'lantern_nuxt_csrf='.length + 43))

  const issued = await run(`
    return fetch('/api/auth/csrf').then(async response => {
      const body = await response.json();
      const csrf = ${cookieList}.filter(cookie => cookie.startsWith('lantern_nuxt_csrf='))
        .map(cookie => cookie.slice('lantern_nuxt_csrf='.length));
      return {
        status: response.status,
        tokenLength: typeof body.csrfToken === 'string' ? body.csrfToken.length : 0,
        cookieCount: csrf.length,
        tokenMatchesCookie: csrf.includes(body.csrfToken),
        cacheControl: response.headers.get('cache-control'),
      };
    });
  `)
  check('CSRF endpoint response', issued.status === 200 && issued.tokenLength === 43)
  check('issued token equals the stored cookie', issued.tokenMatchesCookie === true, `cookies: ${issued.cookieCount}`)
  check('CSRF response is uncacheable', (issued.cacheControl ?? '').includes('no-store'))

  await run(submitLogin)
  await sleep(3000)
  const normalFlash = await run(readFlash)
  checkLogin('login submit reaches credential verification', normalFlash)

  await run(`
    document.cookie = 'lantern_nuxt_csrf=stale-browser-duplicate-token-xxxxxxxxxxx; Path=/api/auth/login';
    return true;
  `)
  await run(submitLogin)
  await sleep(3000)
  const duplicateFlash = await run(readFlash)
  checkLogin('stale duplicate cookie no longer shadows the current token', duplicateFlash)
} catch (error) {
  failures++
  results.push(`FAIL  browser check error: ${error?.message ?? error}`)
} finally {
  if (sessionId) await command('DELETE', `/session/${sessionId}`).catch(() => {})
  driverProcess.kill()
}

console.log(results.join('\n'))
if (failures > 0) console.log(`\nBrowser CSRF check failed (${failures}).`)
else if (skipped > 0) console.log(`\nBrowser CSRF check passed with ${skipped} skipped (login rate limit).`)
else console.log('\nBrowser CSRF check passed.')
process.exit(failures === 0 ? 0 : 1)
