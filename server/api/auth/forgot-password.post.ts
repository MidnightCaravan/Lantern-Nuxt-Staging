import { createError, getRequestURL, readBody, setResponseHeader } from 'h3'
import { assertSameOriginAndCsrf, resolveLanternMailSender } from '../../utils/lantern-auth'
import { checkAuthRateLimit } from '../../utils/lantern-rate-limits'
import { studioEnv, studioNow } from '../../utils/lantern-studio'
import { getAnonymousMutationDatabase } from '../../utils/lantern-writes'

function b64url(bytes: Uint8Array): string { let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte); return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '') }
async function sha256(value: string): Promise<string> { const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))); return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('') }

function safeErrorName(error: any): string {
  return typeof error?.name === 'string' && error.name.trim() ? error.name.trim() : 'Error'
}

function backgroundWaitUntil(event: any): ((promise: Promise<unknown>) => void) | null {
  const cloudflareContext = event?.context?.cloudflare?.context
  if (cloudflareContext && typeof cloudflareContext.waitUntil === 'function') {
    return (promise) => cloudflareContext.waitUntil(promise)
  }
  const context = event?.context
  if (context && typeof context.waitUntil === 'function') {
    return (promise) => context.waitUntil(promise)
  }
  return null
}

async function sendMail(event: any, email: string, subject: string, body: string): Promise<boolean> {
  const env = studioEnv(event)
  const apiKey = env.LANTERN_BREVO_API_KEY
  const sender = resolveLanternMailSender(env)
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    console.error('[Lantern email] Missing configuration:', {
      apiKeyConfigured: typeof apiKey === 'string' && !!apiKey.trim(),
      senderConfigured: true,
    })
    return false
  }
  try {
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': String(apiKey), 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sender, to: [{ email }], subject, textContent: body }),
    })
    if (!response.ok) {
      console.error('[Lantern email] Password reset delivery failed:', response.status)
      return false
    }
    return true
  } catch (error: any) {
    console.error('[Lantern email] Password reset request failed:', {
      name: safeErrorName(error),
    })
    return false
  }
}

export default defineEventHandler(async (event) => {
  const body = await readBody<{ email?: unknown; csrfToken?: unknown }>(event)
  assertSameOriginAndCsrf(event, body?.csrfToken)
  const db = getAnonymousMutationDatabase(event)

  const limit = await checkAuthRateLimit(event, 'forgot_password', db)
  if (!limit.allowed) {
    setResponseHeader(event, 'Retry-After', String(limit.retryAfter))
    throw createError({ statusCode: 429, statusMessage: 'Too many attempts. Please wait before trying again.' })
  }

  // Flask only strips/lowercases the value (lantern_auth.py:565-570); every
  // POST returns the same privacy-preserving result regardless of its shape.
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : ''
  const origin = getRequestURL(event).origin
  await runOrDeferPasswordReset(event, processPasswordResetRequest(event, db, email, origin))

  // Do not reveal whether the email exists.
  return { ok: true, message: 'If an account matches that email, a reset link has been sent.' }
})

async function processPasswordResetRequest(event: any, db: any, email: string, origin: string): Promise<void> {
  try {
    const user = await db.prepare('SELECT id, email, display_name FROM users WHERE lower(email) = ? LIMIT 1').bind(email).first<any>()
    if (!user) return

    const random = crypto.getRandomValues(new Uint8Array(48))
    const token = b64url(random)
    const tokenHash = await sha256(token)
    const now = new Date()
    const expires = new Date(now.getTime() + 60 * 60 * 1000).toISOString()
    await db.prepare("UPDATE email_tokens SET used = 1 WHERE user_id = ? AND token_type = 'password_reset' AND used = 0").bind(Number(user.id)).run()
    await db.prepare("INSERT INTO email_tokens (user_id, token_hash, token_type, expires_at, created_at) VALUES (?, ?, 'password_reset', ?, ?)").bind(Number(user.id), tokenHash, expires, studioNow()).run()
    const resetUrl = new URL(`/reset-password/${token}`, origin).toString()
    const name = String(user.display_name || 'there')
    await sendMail(event, email, 'Reset your Lantern password', `Hello ${name},\n\nSomeone requested a password reset for your Lantern account.\n\nReset your password here:\n${resetUrl}\n\nThis link expires in 1 hour.\n\nIf you did not request this, you can safely ignore this email.\n\n— Lantern`)
  } catch (error: any) {
    // Never log the submitted email, reset token, URL, or raw error details.
    console.error('[Lantern password reset] Background request failed:', { name: safeErrorName(error) })
  }
}

async function runOrDeferPasswordReset(event: any, work: Promise<void>): Promise<void> {
  const waitUntil = backgroundWaitUntil(event)
  if (waitUntil) {
    try {
      waitUntil(work)
      return
    } catch (error: any) {
      console.error('[Lantern password reset] Could not defer background request; awaiting inline:', { name: safeErrorName(error) })
    }
  }
  // Never discard reset work when background execution is unavailable.
  await work
}
