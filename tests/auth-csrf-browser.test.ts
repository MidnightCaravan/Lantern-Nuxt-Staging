/**
 * Browser-shaped regression tests for the CSRF double-submit flow.
 *
 * These cover the pieces the unit suite previously skipped: token issuance,
 * cookie persistence, and the request a real browser sends on submit. A small
 * cookie jar models browser storage (host/path scoping plus the browsers'
 * longest-path-first ordering) so the tests exercise the same request shape as
 * WebKit/Safari instead of a single hand-written cookie header.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import csrfHandler from '../server/api/auth/csrf.get'
import loginHandler from '../server/api/auth/login.post'
import { createLanternPasswordHash } from '../server/utils/lantern-auth'
import { callHandler } from './helpers/handler'
import { createFakeD1 } from './helpers/fake-d1'

const SECRET = 'lantern-test-session-secret-at-least-32-chars'
const ORIGIN = 'http://localhost'

let validHash: string

type StoredCookie = { name: string; value: string; path: string }

/** Minimal browser cookie store: latest write per (name, path) wins. */
function cookieJar() {
  const stored: StoredCookie[] = []
  return {
    store(setCookie: string | null) {
      if (!setCookie) return
      for (const raw of setCookie.split(/,(?=\s*[A-Za-z0-9!#$%&'*+\-.^_`|~]+=)/)) {
        const [pair, ...attributes] = raw.split(';')
        const separator = (pair ?? '').indexOf('=')
        if (separator === -1) continue
        const name = (pair ?? '').slice(0, separator).trim()
        const value = (pair ?? '').slice(separator + 1).trim()
        const pathAttribute = attributes
          .map(attribute => attribute.trim())
          .find(attribute => attribute.toLowerCase().startsWith('path='))
        const path = pathAttribute ? pathAttribute.slice('path='.length) : '/'
        if (value === '' || /max-age=0\b/i.test(raw)) {
          const index = stored.findIndex(cookie => cookie.name === name && cookie.path === path)
          if (index !== -1) stored.splice(index, 1)
          continue
        }
        const existing = stored.findIndex(cookie => cookie.name === name && cookie.path === path)
        const entry = { name, value, path }
        if (existing === -1) stored.push(entry)
        else stored[existing] = entry
      }
    },
    /** Cookie header for a request path, longest matching path first. */
    header(requestPath: string): string {
      return stored
        .filter(cookie => requestPath.startsWith(cookie.path))
        .sort((left, right) => right.path.length - left.path.length)
        .map(cookie => `${cookie.name}=${cookie.value}`)
        .join('; ')
    },
    values(name: string): string[] {
      return stored.filter(cookie => cookie.name === name).map(cookie => cookie.value)
    },
  }
}

function envFor(production: any, staging: any) {
  return {
    LANTERN_NUXT_SESSION_SECRET: SECRET,
    LANTERN_ANONYMOUS_WRITE_DATABASE: 'staging',
    lantern_db: production,
    lantern_staging_db: staging,
  }
}

function stagingWithUser(email = 'reader@example.com') {
  return createFakeD1({
    users: [{
      id: 1,
      username: 'reader',
      email,
      password_hash: validHash,
      display_name: 'Reader',
      email_verified: 1,
    }],
  })
}

async function issueToken() {
  const result = await callHandler(csrfHandler, {
    env: envFor(createFakeD1(), createFakeD1()),
  })
  return {
    status: result.status,
    token: (result.json as { csrfToken: string }).csrfToken,
    setCookie: result.response.headers.get('set-cookie'),
    headers: result.response.headers,
  }
}

beforeAll(async () => {
  validHash = await createLanternPasswordHash('correct horse battery staple')
})

describe('GET /api/auth/csrf issuance', () => {
  it('returns a random token that matches the cookie it sets', async () => {
    const issued = await issueToken()
    expect(issued.status).toBe(200)
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(issued.setCookie).toContain(`lantern_nuxt_csrf=${issued.token}`)
  })

  it('issues a path-scoped Lax cookie without a fixed expiry, matching Flask session cookies', async () => {
    const issued = await issueToken()
    const setCookie = issued.setCookie ?? ''
    expect(setCookie).toContain('Path=/')
    expect(setCookie).toContain('SameSite=Lax')
    expect(setCookie).not.toMatch(/max-age/i)
    expect(setCookie).not.toMatch(/expires/i)
    expect(setCookie).not.toMatch(/httponly/i)
  })

  it('marks the token response as uncacheable so a browser cannot replay a stale token', async () => {
    const issued = await issueToken()
    expect(issued.headers.get('cache-control')).toContain('no-store')
  })

  it('reuses the existing cookie value instead of rotating it on every page view', async () => {
    const first = await issueToken()
    const second = await callHandler(csrfHandler, {
      env: envFor(createFakeD1(), createFakeD1()),
      headers: { cookie: `lantern_nuxt_csrf=${first.token}` },
    })
    expect((second.json as { csrfToken: string }).csrfToken).toBe(first.token)
    expect(second.response.headers.get('set-cookie')).toContain(`lantern_nuxt_csrf=${first.token}`)
  })

  it('replaces a malformed stored value rather than trusting it', async () => {
    const result = await callHandler(csrfHandler, {
      env: envFor(createFakeD1(), createFakeD1()),
      headers: { cookie: 'lantern_nuxt_csrf=short' },
    })
    const token = (result.json as { csrfToken: string }).csrfToken
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(token).not.toBe('short')
  })
})

describe('browser cookie persistence and login submit', () => {
  it('stores the issued cookie and resends it on the login request', async () => {
    const jar = cookieJar()
    const issued = await issueToken()
    jar.store(issued.setCookie)

    expect(jar.values('lantern_nuxt_csrf')).toEqual([issued.token])

    const login = await callHandler(loginHandler, {
      env: envFor(createFakeD1(), stagingWithUser()),
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: jar.header('/api/auth/login'),
        'cf-connecting-ip': 'csrf-browser-jar',
      },
      body: {
        email: 'reader@example.com',
        password: 'wrong password',
        database: 'staging',
        csrfToken: issued.token,
      },
    })

    // Reaching credential verification proves the CSRF check passed.
    expect(login.status).toBe(401)
    expect(login.json).toMatchObject({ ok: false, code: 'INVALID_CREDENTIALS' })
  })

  it('keeps the same token across page views so an open page stays valid', async () => {
    const jar = cookieJar()
    const first = await issueToken()
    jar.store(first.setCookie)

    const reload = await callHandler(csrfHandler, {
      env: envFor(createFakeD1(), createFakeD1()),
      headers: { cookie: jar.header('/api/auth/csrf') },
    })
    jar.store(reload.response.headers.get('set-cookie'))

    const login = await callHandler(loginHandler, {
      env: envFor(createFakeD1(), stagingWithUser()),
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: jar.header('/api/auth/login'),
        'cf-connecting-ip': 'csrf-browser-reload',
      },
      body: {
        email: 'reader@example.com',
        password: 'wrong password',
        database: 'staging',
        csrfToken: (reload.json as { csrfToken: string }).csrfToken,
      },
    })
    expect(login.status).toBe(401)
  })

  it('rejects the login request when the browser did not keep the cookie', async () => {
    const issued = await issueToken()
    const login = await callHandler(loginHandler, {
      env: envFor(createFakeD1(), stagingWithUser()),
      method: 'POST',
      headers: { origin: ORIGIN, 'cf-connecting-ip': 'csrf-browser-no-cookie' },
      body: {
        email: 'reader@example.com',
        password: 'correct horse battery staple',
        database: 'staging',
        csrfToken: issued.token,
      },
    })
    expect(login.status).toBe(403)
    expect(login.json).toMatchObject({ statusCode: 403, statusMessage: 'CSRF token missing or invalid.' })
  })
})

describe('token matching', () => {
  it('accepts the exact issued token', async () => {
    const token = 'a'.repeat(43)
    const login = await callHandler(loginHandler, {
      env: envFor(createFakeD1(), stagingWithUser()),
      method: 'POST',
      headers: { origin: ORIGIN, cookie: `lantern_nuxt_csrf=${token}`, 'cf-connecting-ip': 'csrf-match' },
      body: { email: 'reader@example.com', password: 'wrong password', database: 'staging', csrfToken: token },
    })
    expect(login.status).toBe(401)
  })

  it('rejects a mismatched, empty, or non-string token', async () => {
    const cookie = 'lantern_nuxt_csrf=' + 'b'.repeat(43)
    for (const [ip, csrfToken] of [
      ['csrf-mismatch', 'c'.repeat(43)],
      ['csrf-empty', ''],
      ['csrf-missing', undefined],
      ['csrf-object', { token: 'b'.repeat(43) }],
    ] as const) {
      const login = await callHandler(loginHandler, {
        env: envFor(createFakeD1(), stagingWithUser()),
        method: 'POST',
        headers: { origin: ORIGIN, cookie, 'cf-connecting-ip': ip },
        body: { email: 'reader@example.com', password: 'wrong password', database: 'staging', csrfToken },
      })
      expect(login.status).toBe(403)
    }
  })

  it('rejects a malformed cookie header prefix without throwing', async () => {
    const login = await callHandler(loginHandler, {
      env: envFor(createFakeD1(), stagingWithUser()),
      method: 'POST',
      headers: { origin: ORIGIN, cookie: 'lantern_nuxt_csrf; lantern_nuxt_csrf=%E0%A4%A', 'cf-connecting-ip': 'csrf-malformed' },
      body: { email: 'reader@example.com', password: 'wrong password', database: 'staging', csrfToken: 'a'.repeat(43) },
    })
    expect(login.status).toBe(403)
  })
})

describe('duplicate cookies with the same name', () => {
  const current = 'd'.repeat(43)
  const stale = 'e'.repeat(43)

  it('accepts the token when a stale duplicate is sent first', async () => {
    // Safari sends the more specific path first; h3 keeps only the first value.
    const login = await callHandler(loginHandler, {
      env: envFor(createFakeD1(), stagingWithUser()),
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: `lantern_nuxt_csrf=${stale}; lantern_nuxt_csrf=${current}`,
        'cf-connecting-ip': 'csrf-duplicate-first',
      },
      body: { email: 'reader@example.com', password: 'wrong password', database: 'staging', csrfToken: current },
    })
    expect(login.status).toBe(401)
    expect(login.json).toMatchObject({ code: 'INVALID_CREDENTIALS' })
  })

  it('accepts the token when the duplicate is sent last', async () => {
    const login = await callHandler(loginHandler, {
      env: envFor(createFakeD1(), stagingWithUser()),
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: `lantern_nuxt_csrf=${current}; lantern_nuxt_csrf=${stale}`,
        'cf-connecting-ip': 'csrf-duplicate-last',
      },
      body: { email: 'reader@example.com', password: 'wrong password', database: 'staging', csrfToken: current },
    })
    expect(login.status).toBe(401)
  })

  it('still rejects a token that matches none of the duplicates', async () => {
    const login = await callHandler(loginHandler, {
      env: envFor(createFakeD1(), stagingWithUser()),
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: `lantern_nuxt_csrf=${stale}; lantern_nuxt_csrf=${current}`,
        'cf-connecting-ip': 'csrf-duplicate-none',
      },
      body: { email: 'reader@example.com', password: 'wrong password', database: 'staging', csrfToken: 'f'.repeat(43) },
    })
    expect(login.status).toBe(403)
  })

  it('still rejects cross-origin requests that carry a matching token', async () => {
    const login = await callHandler(loginHandler, {
      env: envFor(createFakeD1(), stagingWithUser()),
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        cookie: `lantern_nuxt_csrf=${stale}; lantern_nuxt_csrf=${current}`,
        'cf-connecting-ip': 'csrf-duplicate-evil',
      },
      body: { email: 'reader@example.com', password: 'wrong password', database: 'staging', csrfToken: current },
    })
    expect(login.status).toBe(403)
    expect(login.json).toMatchObject({ statusCode: 403, statusMessage: 'Cross-origin request rejected.' })
  })

  it('rejects a request with no origin header even when the token matches', async () => {
    const login = await callHandler(loginHandler, {
      env: envFor(createFakeD1(), stagingWithUser()),
      method: 'POST',
      headers: { origin: '', cookie: `lantern_nuxt_csrf=${current}`, 'cf-connecting-ip': 'csrf-no-origin' },
      body: { email: 'reader@example.com', password: 'wrong password', database: 'staging', csrfToken: current },
    })
    expect(login.status).toBe(403)
    expect(login.json).toMatchObject({ statusCode: 403, statusMessage: 'Request origin is missing.' })
  })
})
