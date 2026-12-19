/* LANTERN_NUXT_AUTH_V2
 * Transitional Nuxt authentication for local staging validation.
 * Existing production accounts remain readable; all new registrations and
 * verification writes are restricted to the separate staging D1 database.
 * Sessions are stateless signed cookies, matching Flask. Authentication rate
 * limits are durable in D1 via server/utils/lantern-rate-limits.ts.
 */
import {
  createError,
  deleteCookie,
  getCookie,
  getHeader,
  getRequestURL,
  setCookie,
} from 'h3'

const SESSION_COOKIE = 'lantern_nuxt_session'
const CSRF_COOKIE = 'lantern_nuxt_csrf'
// Flask's SecureCookieSessionInterface validates every signed cookie against
// PERMANENT_SESSION_LIFETIME, even when the browser cookie is session-only.
// Flask's default is 31 days (2,678,400 seconds).
export const FLASK_SESSION_MAX_AGE_SECONDS = 31 * 24 * 60 * 60
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export type LanternAuthDatabase = 'production' | 'staging'
export type LanternSessionIdentity = { userId: number; database: LanternAuthDatabase }

export function getLanternAuthEnv(event: any): Record<string, any> {
  return event?.req?.runtime?.cloudflare?.env
    ?? event?.context?.cloudflare?.env
    ?? event?.context?.nitro?.env
    ?? {}
}

function getSessionSecret(event: any): string {
  const value = getLanternAuthEnv(event).LANTERN_NUXT_SESSION_SECRET
  if (typeof value !== 'string' || value.length < 32) {
    throw createError({ statusCode: 503, statusMessage: 'Local Nuxt session secret is not configured. Restart the dev server after creating .dev.vars.' })
  }
  return value
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(padded)
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

function safeTextEqual(left: string, right: string): boolean {
  const a = encoder.encode(left)
  const b = encoder.encode(right)
  if (a.length !== b.length) return false
  let difference = 0
  for (let i = 0; i < a.length; i++) difference |= a[i]! ^ b[i]!
  return difference === 0
}

function secureCookie(event: any): boolean {
  return getRequestURL(event).protocol === 'https:'
}

/**
 * Return every value the browser sent for the CSRF cookie.
 *
 * Browsers may send the same cookie name more than once: one value per
 * (domain, path) pair. A cookie left behind at a deeper path (for example by an
 * older deployment) is sent first, and h3 1.15's `getCookie` keeps only that
 * first occurrence, so a stale duplicate used to shadow the current token and
 * fail with "CSRF token missing or invalid." even though the page held a valid
 * token. A single-cookie HTTP client such as Python's cookiejar cannot expose
 * this, which is why the defect only appeared in a browser.
 */
function getCsrfCookieValues(event: any): string[] {
  const header = getHeader(event, 'cookie') ?? ''
  const values: string[] = []
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    if (part.slice(0, separator).trim() !== CSRF_COOKIE) continue
    const raw = part.slice(separator + 1).trim()
    try {
      values.push(decodeURIComponent(raw))
    } catch {
      values.push(raw)
    }
  }
  return values
}

export function createCsrfCookie(event: any): string {
  const current = getCsrfCookieValues(event).find(value => value.length >= 32)
  const token = current ?? toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  // Flask keeps the CSRF token in its signed session cookie, which has no
  // Max-Age/Expires and therefore lives for the browser session
  // (app.py:219-226 with Flask's default session cookie). A short fixed
  // lifetime here made the token expire while an open page still held it,
  // which produced a 403 that Flask never shows.
  setCookie(event, CSRF_COOKIE, token, {
    httpOnly: false,
    secure: secureCookie(event),
    sameSite: 'lax',
    path: '/',
  })
  return token
}

export function assertSameOriginAndCsrf(event: any, suppliedToken: unknown): void {
  const origin = getHeader(event, 'origin')
  if (!origin) throw createError({ statusCode: 403, statusMessage: 'Request origin is missing.' })
  let originValue: string
  try { originValue = new URL(origin).origin }
  catch { throw createError({ statusCode: 403, statusMessage: 'Request origin is invalid.' }) }
  if (originValue !== getRequestURL(event).origin) {
    throw createError({ statusCode: 403, statusMessage: 'Cross-origin request rejected.' })
  }
  const bodyToken = typeof suppliedToken === 'string' ? suppliedToken : ''
  // The submitted token must equal one of the cookie values the browser sent.
  // Accepting any occurrence keeps the double-submit guarantee while ignoring
  // the order in which a browser lists duplicate cookies.
  const matchesCookie = !!bodyToken && getCsrfCookieValues(event).some(cookieToken => safeTextEqual(cookieToken, bodyToken))
  if (!matchesCookie) {
    throw createError({ statusCode: 403, statusMessage: 'CSRF token missing or invalid.' })
  }
}

async function derivePassword(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits'])
  const result = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256)
  return new Uint8Array(result)
}

export async function createLanternPasswordHash(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const hash = await derivePassword(password, salt, 100_000)
  return `pbkdf2-sha256-custom:100000$${toBase64Url(salt)}$${toBase64Url(hash)}`
}

export async function verifyLanternPasswordHash(storedHash: string, password: string): Promise<boolean> {
  try {
    const parts = storedHash.split('$')
    if (parts.length !== 3) return false
    const [method, saltText, hashText] = parts
    const methodMatch = /^pbkdf2-sha256-custom:(\d+)$/.exec(method ?? '')
    if (!methodMatch) return false
    const iterations = Number(methodMatch[1])
    if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 200_000) return false
    const salt = fromBase64Url(saltText ?? '')
    const expected = fromBase64Url(hashText ?? '')
    if (salt.length !== 16 || expected.length !== 32) return false
    const actual = await derivePassword(password, salt, iterations)
    let difference = 0
    for (let i = 0; i < expected.length; i++) difference |= expected[i]! ^ actual[i]!
    return difference === 0
  } catch { return false }
}

export async function burnDummyPasswordCheck(password: string): Promise<void> {
  await derivePassword(password, new Uint8Array(16).fill(0x4c), 100_000)
}

async function getHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

export async function createLanternSession(event: any, userId: number, database: LanternAuthDatabase = 'production'): Promise<void> {
  const secret = getSessionSecret(event)
  const nowSeconds = Math.floor(Date.now() / 1000)
  // Flask's session cookie is browser-session scoped, but its serializer still
  // rejects signatures older than PERMANENT_SESSION_LIFETIME (31 days by
  // default). Preserve the browser-session cookie and enforce that age here.
  const payload = toBase64Url(encoder.encode(JSON.stringify({ v: 1, uid: userId, db: database, iat: nowSeconds })))
  const key = await getHmacKey(secret)
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payload)))
  setCookie(event, SESSION_COOKIE, `${payload}.${toBase64Url(signature)}`, {
    httpOnly: true,
    secure: secureCookie(event),
    sameSite: 'lax',
    path: '/',
  })
}

export async function getLanternSessionIdentity(event: any): Promise<LanternSessionIdentity | null> {
  const token = getCookie(event, SESSION_COOKIE)
  if (!token) return null
  const secret = getSessionSecret(event)
  const parts = token.split('.')
  if (parts.length !== 2) {
    deleteCookie(event, SESSION_COOKIE, { path: '/' })
    return null
  }
  try {
    const payloadPart = parts[0]!
    const signature = fromBase64Url(parts[1]!)
    const key = await getHmacKey(secret)
    if (!await crypto.subtle.verify('HMAC', key, signature, encoder.encode(payloadPart))) throw new Error('Invalid signature')
    const payload = JSON.parse(decoder.decode(fromBase64Url(payloadPart)))
    const userId = Number(payload?.uid)
    // Older Nuxt cookies carry exp and remain valid only until that timestamp.
    // New browser-session cookies have no exp, so enforce Flask's signed-cookie
    // max_age against their signed iat claim. Reject missing, malformed, future,
    // and over-age timestamps rather than treating them as non-expiring.
    const nowSeconds = Math.floor(Date.now() / 1000)
    const hasExpiry = payload?.exp !== undefined
    const expires = Number(payload?.exp)
    const expired = hasExpiry && (!Number.isSafeInteger(expires) || expires <= nowSeconds)
    const invalidIssuedAt = !hasExpiry && (
      !Number.isSafeInteger(payload?.iat)
      || payload.iat < 0
      || payload.iat > nowSeconds
      || nowSeconds - payload.iat > FLASK_SESSION_MAX_AGE_SECONDS
    )
    // Older v1 cookies did not include db; those remain production sessions.
    if (payload?.db !== undefined && payload.db !== 'staging' && payload.db !== 'production') {
      throw new Error('Invalid session database')
    }
    const database: LanternAuthDatabase = payload?.db === 'staging' ? 'staging' : 'production'
    if (payload?.v !== 1 || !Number.isSafeInteger(userId) || userId <= 0 || expired || invalidIssuedAt) {
      throw new Error('Invalid or expired session')
    }
    return { userId, database }
  } catch {
    deleteCookie(event, SESSION_COOKIE, { path: '/' })
    return null
  }
}

export async function getLanternSessionUserId(event: any): Promise<number | null> {
  const identity = await getLanternSessionIdentity(event)
  return identity?.userId ?? null
}

export function clearLanternSession(event: any): void {
  deleteCookie(event, SESSION_COOKIE, { path: '/' })
}

export async function createLanternVerificationToken(): Promise<{ token: string; tokenHash: string }> {
  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(48)))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token)))
  return { token, tokenHash: Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') }
}

export async function hashLanternVerificationToken(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token)))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

const LANTERN_MAIL_SENDER_NAME = 'Lantern'
const LANTERN_DEFAULT_MAIL_ADDRESS = 'no-reply@lantern.local'

function firstNonEmptyEnvValue(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/**
 * Resolve the Brevo sender the way Flask does: LANTERN_MAIL_FROM, then the
 * SMTP username, then no-reply@lantern.local (app.py:86-94 and
 * lantern_email.py:22-25). A configured display name supplies the address;
 * the visible sender name stays Lantern, matching Flask's Brevo payload.
 */
export function resolveLanternMailSender(env: Record<string, any>): { name: string; email: string } {
  const configured = firstNonEmptyEnvValue(
    env?.LANTERN_MAIL_FROM,
    env?.MAIL_FROM,
    env?.LANTERN_SMTP_USERNAME,
  )
  const displayNameMatch = /^[^<>]*<\s*([^<>]+?)\s*>$/.exec(configured)
  const email = (displayNameMatch?.[1] ?? configured).trim()
  return { name: LANTERN_MAIL_SENDER_NAME, email: email || LANTERN_DEFAULT_MAIL_ADDRESS }
}

export async function sendLanternVerificationEmail(
  event: any,
  email: string,
  token: string,
  purpose: 'registration' | 'resend' = 'registration',
  displayName = '',
): Promise<boolean> {
  const env = getLanternAuthEnv(event)
  const apiKey = env.LANTERN_BREVO_API_KEY
  const sender = resolveLanternMailSender(env)

  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    console.error('[Lantern email] Missing configuration:', {
      apiKeyConfigured: typeof apiKey === 'string' && !!apiKey.trim(),
      senderConfigured: true,
    })
    return false
  }

  const configuredBase = env.LANTERN_PUBLIC_BASE_URL
  const baseUrl = typeof configuredBase === 'string' && configuredBase.trim()
    ? configuredBase.trim().replace(/\/+$/, '')
    : getRequestURL(event).origin

  // Flask sends the canonical /verify/<token> link, which verifies the token
  // immediately when the link is opened. Preserve that exact link shape.
  const verifyUrl = `${baseUrl}/verify/${encodeURIComponent(token)}`

  // Mirror Flask's distinct registration and resend messages exactly:
  // lantern_auth.py:226-247 and lantern_auth.py:385-402.
  const subject = purpose === 'resend'
    ? 'Your Lantern verification link'
    : 'Verify your Lantern account'
  const textContent = purpose === 'resend'
    ? `Hello ${displayName},\n\nHere is your new Lantern verification link:\n\n${verifyUrl}\n\nThis link expires in 24 hours.\n\n— Lantern`
    : `Welcome to Lantern.\n\nYour account has been created successfully.\n\nPlease verify your email address by opening this link:\n\n${verifyUrl}\n\nThis verification link expires in 24 hours.\n\nIf you did not create this account, you can safely ignore this email.\n\n— Lantern`

  const payload = {
    sender,
    to: [{ email }],
    subject,
    textContent,
  }

  try {
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    })

    const responseText = await response.text()
    let details: any = {}
    try { details = JSON.parse(responseText) } catch {}

    if (!response.ok) {
      const safeMessage = typeof details.message === 'string'
        ? details.message.replaceAll(sender.email, '[sender]').replaceAll(email, '[recipient]').slice(0, 400)
        : 'Brevo returned an error.'

      console.error('[Lantern email] Brevo rejected the message:', {
        status: response.status,
        code: details.code || 'UNKNOWN',
        message: safeMessage,
      })
      return false
    }

    console.info('[Lantern email] Brevo accepted the message:', {
      status: response.status,
      messageId: details.messageId || 'not provided',
    })
    return true
  } catch (error: any) {
    console.error('[Lantern email] Request failed:', {
      name: error?.name || 'Error',
      message: error?.message || 'Unknown network error',
    })
    return false
  }
}
