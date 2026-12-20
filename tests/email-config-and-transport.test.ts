import { afterEach, describe, expect, it, vi } from 'vitest'
import forgotHandler from '../server/api/auth/forgot-password.post'
import resendHandler from '../server/api/auth/resend-verification.post'
import {
  resolveLanternMailSender,
  sendLanternVerificationEmail,
} from '../server/utils/lantern-auth'
import { callHandler } from './helpers/handler'
import { createFakeD1, type FakeD1, type FakeUser } from './helpers/fake-d1'
import { TEST_CSRF, csrfHeaders, testEnv } from './helpers/session'

const FIXED_NOW = new Date('2026-11-28T12:00:00.000Z')
const FUTURE = new Date(FIXED_NOW.getTime() + 60 * 60 * 1000).toISOString()

let ipCounter = 0
const uniqueIp = () => `email-parity-${++ipCounter}`

const user = (overrides: Partial<FakeUser> = {}): FakeUser => ({
  id: 7,
  username: 'author',
  email: 'author@example.com',
  password_hash: 'old-hash',
  display_name: 'Author',
  email_verified: 0,
  ...overrides,
})

function envFor(staging: FakeD1, overrides: Record<string, any> = {}) {
  return {
    ...testEnv(createFakeD1(), staging),
    LANTERN_BREVO_API_KEY: 'test-brevo-key',
    LANTERN_PUBLIC_BASE_URL: 'https://lantern.test',
    ...overrides,
  }
}

function stubFetch(implementation?: (...args: any[]) => any) {
  const fetchMock = vi.fn(implementation ?? (async () => ({
    ok: true,
    status: 202,
    text: async () => '{"messageId":"test"}',
  })))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function payloadFrom(fetchMock: ReturnType<typeof stubFetch>, index = 0) {
  return JSON.parse(String(fetchMock.mock.calls[index]![1]?.body))
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Flask-compatible sender resolution (app.py:86-94)', () => {
  it('uses a bare LANTERN_MAIL_FROM address', () => {
    expect(resolveLanternMailSender({ LANTERN_MAIL_FROM: 'sender@example.com' })).toEqual({
      name: 'Lantern',
      email: 'sender@example.com',
    })
  })

  it('extracts the address from a display-name sender and keeps the Lantern name', () => {
    expect(resolveLanternMailSender({
      LANTERN_MAIL_FROM: '"Lantern Ops" <ops@example.com>',
    })).toEqual({ name: 'Lantern', email: 'ops@example.com' })
  })

  it('falls back to LANTERN_SMTP_USERNAME', () => {
    expect(resolveLanternMailSender({ LANTERN_SMTP_USERNAME: 'smtp@example.com' })).toEqual({
      name: 'Lantern',
      email: 'smtp@example.com',
    })
  })

  it('uses the Flask default when neither sender setting is configured', () => {
    expect(resolveLanternMailSender({})).toEqual({
      name: 'Lantern',
      email: 'no-reply@lantern.local',
    })
  })

  it('retains MAIL_FROM compatibility without overriding LANTERN_MAIL_FROM', () => {
    expect(resolveLanternMailSender({ MAIL_FROM: 'legacy@example.com' }).email).toBe('legacy@example.com')
    expect(resolveLanternMailSender({
      LANTERN_MAIL_FROM: 'primary@example.com',
      MAIL_FROM: 'legacy@example.com',
    }).email).toBe('primary@example.com')
  })
})

describe('sender consistency across email paths', () => {
  it('uses the resolved sender for verification email', async () => {
    const fetchMock = stubFetch()
    const result = await callHandler(
      (event: any) => sendLanternVerificationEmail(event, 'to@example.com', 'token', 'registration', 'Author'),
      {
        env: envFor(createFakeD1(), {
          LANTERN_MAIL_FROM: '"Lantern Ops" <ops@example.com>',
        }),
      },
    )

    expect(result.json).toBe(true)
    expect(payloadFrom(fetchMock).sender).toEqual({ name: 'Lantern', email: 'ops@example.com' })
  })

  it('uses the SMTP fallback sender for resend-verification', async () => {
    const fetchMock = stubFetch()
    const staging = createFakeD1({ users: [user()], emailTokens: [] })
    const result = await callHandler(resendHandler, {
      env: envFor(staging, { LANTERN_SMTP_USERNAME: 'smtp@example.com' }),
      method: 'POST',
      headers: csrfHeaders('', { 'cf-connecting-ip': uniqueIp() }),
      body: { email: 'author@example.com', csrfToken: TEST_CSRF },
    })

    expect(result.status).toBe(200)
    expect(result.json.emailSent).toBe(true)
    expect(payloadFrom(fetchMock).sender).toEqual({ name: 'Lantern', email: 'smtp@example.com' })
  })

  it('uses the resolved sender for forgot-password', async () => {
    const fetchMock = stubFetch()
    const staging = createFakeD1({ users: [user()], emailTokens: [] })
    const result = await callHandler(forgotHandler, {
      env: envFor(staging, { LANTERN_MAIL_FROM: '"Lantern Ops" <ops@example.com>' }),
      method: 'POST',
      headers: csrfHeaders('', { 'cf-connecting-ip': uniqueIp() }),
      body: { email: 'author@example.com', csrfToken: TEST_CSRF },
    })

    expect(result.status).toBe(200)
    expect(payloadFrom(fetchMock).sender).toEqual({ name: 'Lantern', email: 'ops@example.com' })
  })
})

describe('forgot-password transport failure parity', () => {
  it('returns the privacy-preserving result when the provider rejects the message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetchMock = stubFetch(async () => ({ ok: false, status: 500, text: async () => 'provider rejected' }))
    const staging = createFakeD1({ users: [user()], emailTokens: [] })
    const result = await callHandler(forgotHandler, {
      env: envFor(staging),
      method: 'POST',
      headers: csrfHeaders('', { 'cf-connecting-ip': uniqueIp() }),
      body: { email: 'author@example.com', csrfToken: TEST_CSRF },
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.status).toBe(200)
    expect(result.json).toEqual({
      ok: true,
      message: 'If an account matches that email, a reset link has been sent.',
    })
  })

  it('does not leak account existence on a network error and preserves token behavior', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(FIXED_NOW)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetchMock = stubFetch(async () => { throw new Error('network down') })
    const previousToken = {
      id: 1,
      user_id: 7,
      token_hash: 'previous-token-hash',
      token_type: 'password_reset',
      expires_at: FUTURE,
      used: 0,
      created_at: FIXED_NOW.toISOString(),
    }
    const existing = createFakeD1({ users: [user()], emailTokens: [previousToken] })
    const missing = createFakeD1()

    const existingResult = await callHandler(forgotHandler, {
      env: envFor(existing),
      method: 'POST',
      headers: csrfHeaders('', { 'cf-connecting-ip': uniqueIp() }),
      body: { email: 'author@example.com', csrfToken: TEST_CSRF },
    })
    const missingResult = await callHandler(forgotHandler, {
      env: envFor(missing),
      method: 'POST',
      headers: csrfHeaders('', { 'cf-connecting-ip': uniqueIp() }),
      body: { email: 'nobody@example.com', csrfToken: TEST_CSRF },
    })

    expect(existingResult.status).toBe(200)
    expect(missingResult.status).toBe(200)
    expect(existingResult.json).toEqual(missingResult.json)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const burned = existing.state.emailTokens.find((token) => token.id === previousToken.id)
    const created = existing.state.emailTokens.filter((token) => token.token_type === 'password_reset' && token.used === 0)
    expect(burned?.used).toBe(1)
    expect(created).toHaveLength(1)
    expect(created[0]!.user_id).toBe(7)
    expect(created[0]!.expires_at).toBe(new Date(FIXED_NOW.getTime() + 60 * 60 * 1000).toISOString())
    expect(missing.state.emailTokens).toHaveLength(0)
  })
})
