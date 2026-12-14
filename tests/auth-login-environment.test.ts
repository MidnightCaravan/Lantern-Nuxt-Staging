/**
 * Login environment selection, verified against isolated fake databases.
 *
 * The login form offers two environments. Staging is the supported sign-in in
 * this build; Production sign-in stays fail-closed behind
 * LANTERN_ENABLE_PRODUCTION_WRITES (docs/PRODUCTION_WRITE_SELECTION_20261121.md
 * §5). Every case below uses two separate fake D1 instances so the test can
 * prove which database was read, which one received the rate-limit counter, and
 * that the disabled Production path touches no database at all.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import loginHandler from '../server/api/auth/login.post'
import logoutHandler from '../server/api/auth/logout.post'
import meHandler from '../server/api/auth/me.get'
import studioProfileHandler from '../server/api/studio/profile.get'
import { createLanternPasswordHash } from '../server/utils/lantern-auth'
import { PRODUCTION_WRITE_FLAG } from '../server/utils/lantern-writes'
import { callHandler, cookieValue } from './helpers/handler'
import { createFakeD1, type FakeD1, type FakeUser } from './helpers/fake-d1'

const SECRET = 'lantern-test-session-secret-at-least-32-chars'
const CSRF = 'lantern-test-csrf-token-at-least-32-chars'
const PRODUCTION_DISABLED_MESSAGE = 'Production sign-in is disabled in this Nuxt staging build.'

let validHash: string

function account(overrides: Partial<FakeUser> = {}): FakeUser {
  return {
    id: 1,
    username: 'reader',
    email: 'reader@example.com',
    password_hash: validHash,
    display_name: 'Reader',
    email_verified: 1,
    ...overrides,
  }
}

/** Record every SQL statement a handler sends to one fake database. */
function observe(db: FakeD1): { binding: FakeD1; statements: string[] } {
  const statements: string[] = []
  const binding: FakeD1 = {
    state: db.state,
    batch: statement => db.batch(statement),
    prepare(sql: string) {
      statements.push(sql.replace(/\s+/g, ' ').trim())
      return db.prepare(sql)
    },
  }
  return { binding, statements }
}

function environment(production: any, staging: any, productionWrites = false) {
  return {
    LANTERN_NUXT_SESSION_SECRET: SECRET,
    LANTERN_ANONYMOUS_WRITE_DATABASE: 'staging',
    lantern_db: production,
    lantern_staging_db: staging,
    ...(productionWrites ? { [PRODUCTION_WRITE_FLAG]: true } : {}),
  }
}

async function login(
  env: Record<string, any>,
  body: Record<string, unknown>,
  ip: string,
) {
  return callHandler(loginHandler, {
    env,
    method: 'POST',
    headers: { cookie: `lantern_nuxt_csrf=${CSRF}`, 'cf-connecting-ip': ip },
    body: { ...body, csrfToken: CSRF },
  })
}

beforeAll(async () => {
  validHash = await createLanternPasswordHash('correct horse battery staple')
})

describe('explicit staging selection', () => {
  it('looks the account up in staging D1 only and leaves production untouched', async () => {
    const production = createFakeD1({ users: [account({ password_hash: 'scrypt:legacy-production-hash' })] })
    const staging = createFakeD1({ users: [account()] })
    const watchedProduction = observe(production)
    const watchedStaging = observe(staging)
    const env = environment(watchedProduction.binding, watchedStaging.binding)

    const result = await login(env, {
      email: 'reader@example.com',
      password: 'correct horse battery staple',
      database: 'staging',
    }, 'staging-lookup')

    expect(result.status).toBe(200)
    expect(result.json).toMatchObject({ ok: true, user: { id: 1, username: 'reader' } })
    expect(watchedStaging.statements).toContain('SELECT id, username, email, password_hash, display_name, email_verified FROM users WHERE LOWER(email) = ? LIMIT 1')
    expect(watchedProduction.statements).toEqual([])
    expect(staging.state.rateLimits.length).toBeGreaterThan(0)
    expect(production.state.rateLimits).toEqual([])
  })

  it('creates a staging session that /api/auth/me resolves from staging D1', async () => {
    const production = createFakeD1({ users: [account({ display_name: 'Production Row' })] })
    const staging = createFakeD1({ users: [account({ display_name: 'Staging Row' })] })
    const env = environment(production, staging)

    const result = await login(env, {
      email: 'reader@example.com',
      password: 'correct horse battery staple',
      database: 'staging',
    }, 'staging-session')
    const session = cookieValue(result.headers.get('set-cookie'), 'lantern_nuxt_session')
    expect(session).toBeTruthy()

    const me = await callHandler(meHandler, {
      env,
      headers: { cookie: `lantern_nuxt_session=${session}` },
    })
    expect(me.status).toBe(200)
    expect(me.json).toMatchObject({
      database: 'staging',
      user: { id: 1, username: 'reader', displayName: 'Staging Row' },
    })
  })

  it('does not fall back to production when staging has no such account', async () => {
    const production = createFakeD1({ users: [account()] })
    const staging = createFakeD1()
    const watchedProduction = observe(production)
    const env = environment(watchedProduction.binding, watchBinding(staging))

    const result = await login(env, {
      email: 'reader@example.com',
      password: 'correct horse battery staple',
      database: 'staging',
    }, 'staging-no-fallback')

    expect(result.status).toBe(401)
    expect(result.json).toMatchObject({ ok: false, code: 'INVALID_CREDENTIALS' })
    expect(watchedProduction.statements).toEqual([])
  })

  it('verifies the password, legacy hash, and email verification inside staging', async () => {
    const wrongPassword = await login(environment(createFakeD1(), createFakeD1({ users: [account()] })), {
      email: 'reader@example.com', password: 'wrong password', database: 'staging',
    }, 'staging-wrong-password')
    expect(wrongPassword.status).toBe(401)
    expect(wrongPassword.json).toMatchObject({ code: 'INVALID_CREDENTIALS' })

    const legacyHash = await login(environment(createFakeD1(), createFakeD1({ users: [account({ password_hash: 'scrypt:legacy' })] })), {
      email: 'reader@example.com', password: 'correct horse battery staple', database: 'staging',
    }, 'staging-legacy-hash')
    expect(legacyHash.status).toBe(409)
    expect(legacyHash.json).toMatchObject({ code: 'PASSWORD_RESET_REQUIRED' })

    const unverified = await login(environment(createFakeD1(), createFakeD1({ users: [account({ email_verified: 0 })] })), {
      email: 'reader@example.com', password: 'correct horse battery staple', database: 'staging',
    }, 'staging-unverified')
    expect(unverified.status).toBe(403)
    expect(unverified.json).toMatchObject({ code: 'STAGING_EMAIL_NOT_VERIFIED' })
    expect(unverified.headers.get('set-cookie')).toBeNull()
  })
})

describe('production selection while production writes are disabled', () => {
  it('returns 409 before reading or writing either database', async () => {
    // The production row would authenticate successfully, so a 200 here would
    // prove the account was read. It must not be read at all.
    const production = createFakeD1({ users: [account()] })
    const staging = createFakeD1()
    const watchedProduction = observe(production)
    const watchedStaging = observe(staging)
    const env = environment(watchedProduction.binding, watchedStaging.binding)

    const result = await login(env, {
      email: 'reader@example.com',
      password: 'correct horse battery staple',
      database: 'production',
    }, 'production-disabled')

    expect(result.status).toBe(409)
    expect(result.json.statusMessage).toBe(PRODUCTION_DISABLED_MESSAGE)
    expect(result.headers.get('set-cookie')).toBeNull()
    expect(watchedProduction.statements).toEqual([])
    expect(watchedStaging.statements).toEqual([])
    expect(production.state.rateLimits).toEqual([])
    expect(staging.state.rateLimits).toEqual([])
  })

  it('keeps the gate closed before the rate limiter for repeated attempts', async () => {
    const production = createFakeD1({ users: [account()] })
    const staging = createFakeD1()
    const env = environment(production, staging)

    for (const ip of ['production-disabled-1', 'production-disabled-2', 'production-disabled-3']) {
      const result = await login(env, {
        email: 'reader@example.com',
        password: 'correct horse battery staple',
        database: 'production',
      }, ip)
      expect(result.status).toBe(409)
      expect(result.json.statusMessage).toBe(PRODUCTION_DISABLED_MESSAGE)
    }

    // A 429 would mean the durable counter ran; a production login must never
    // reach that write while the flag is off.
    expect(production.state.rateLimits).toEqual([])
    expect(staging.state.rateLimits).toEqual([])
  })

  it('keeps the legacy production default blocked when database is omitted', async () => {
    const production = createFakeD1({ users: [account()] })
    const staging = createFakeD1()
    const watchedProduction = observe(production)
    const env = environment(watchedProduction.binding, watchBinding(staging))

    const result = await login(env, {
      email: 'reader@example.com',
      password: 'correct horse battery staple',
    }, 'production-default')

    expect(result.status).toBe(409)
    expect(result.json.statusMessage).toBe(PRODUCTION_DISABLED_MESSAGE)
    expect(watchedProduction.statements).toEqual([])
  })

  it('rejects an unknown environment before reading either database', async () => {
    const production = createFakeD1({ users: [account()] })
    const staging = createFakeD1({ users: [account()] })
    const watchedProduction = observe(production)
    const watchedStaging = observe(staging)
    const env = environment(watchedProduction.binding, watchedStaging.binding)

    const result = await login(env, {
      email: 'reader@example.com',
      password: 'correct horse battery staple',
      database: 'PRODUCTION',
    }, 'production-invalid')

    expect(result.status).toBe(403)
    expect(result.json.statusMessage).toBe('The requested account database is invalid.')
    expect(watchedProduction.statements).toEqual([])
    expect(watchedStaging.statements).toEqual([])
  })
})

describe('production selection when production writes are explicitly enabled', () => {
  it('reads production D1, counts the attempt there, and issues a production session', async () => {
    const production = createFakeD1({ users: [account()] })
    const staging = createFakeD1({ users: [account({ display_name: 'Staging Row' })] })
    const watchedProduction = observe(production)
    const watchedStaging = observe(staging)
    const env = environment(watchedProduction.binding, watchedStaging.binding, true)

    const result = await login(env, {
      email: 'reader@example.com',
      password: 'correct horse battery staple',
      database: 'production',
    }, 'production-enabled')

    expect(result.status).toBe(200)
    expect(result.json).toMatchObject({ ok: true, user: { id: 1, username: 'reader' } })
    expect(watchedProduction.statements).toContain('SELECT id, username, email, password_hash, display_name, email_verified FROM users WHERE LOWER(email) = ? LIMIT 1')
    expect(watchedStaging.statements).toEqual([])
    expect(production.state.rateLimits.length).toBeGreaterThan(0)
    expect(staging.state.rateLimits).toEqual([])

    const session = cookieValue(result.headers.get('set-cookie'), 'lantern_nuxt_session')
    const me = await callHandler(meHandler, {
      env,
      headers: { cookie: `lantern_nuxt_session=${session}` },
    })
    expect(me.status).toBe(200)
    expect(me.json).toMatchObject({
      database: 'production',
      user: { id: 1, username: 'reader', displayName: 'Reader' },
    })
  })

  it('applies Flask password, legacy-hash, and verification rules to production accounts', async () => {
    const enabled = (production: FakeD1) => environment(production, createFakeD1(), true)

    const wrongPassword = await login(enabled(createFakeD1({ users: [account()] })), {
      email: 'reader@example.com', password: 'wrong password', database: 'production',
    }, 'production-enabled-wrong-password')
    expect(wrongPassword.status).toBe(401)
    expect(wrongPassword.json).toMatchObject({ code: 'INVALID_CREDENTIALS' })

    const legacyHash = await login(enabled(createFakeD1({ users: [account({ password_hash: 'scrypt:legacy' })] })), {
      email: 'reader@example.com', password: 'correct horse battery staple', database: 'production',
    }, 'production-enabled-legacy-hash')
    expect(legacyHash.status).toBe(409)
    expect(legacyHash.json).toMatchObject({ code: 'PASSWORD_RESET_REQUIRED' })

    const unverified = await login(enabled(createFakeD1({ users: [account({ email_verified: 0 })] })), {
      email: 'reader@example.com', password: 'correct horse battery staple', database: 'production',
    }, 'production-enabled-unverified')
    expect(unverified.status).toBe(403)
    expect(unverified.json).toMatchObject({ code: 'EMAIL_NOT_VERIFIED' })
    expect(unverified.headers.get('set-cookie')).toBeNull()
  })
})

/** Plain binding for the database whose statements are not asserted. */
function watchBinding(db: FakeD1): FakeD1 {
  return observe(db).binding
}

describe('staging session lifecycle after login', () => {
  async function freshStagingLogin(ip: string) {
    const production = createFakeD1({ users: [account({ display_name: 'Production Row' })] })
    const staging = createFakeD1({ users: [account({ display_name: 'Staging Row' })] })
    const watchedProduction = observe(production)
    const env = environment(watchedProduction.binding, watchBinding(staging))
    const response = await login(env, {
      email: 'reader@example.com',
      password: 'correct horse battery staple',
      database: 'staging',
    }, ip)
    expect(response.status).toBe(200)
    const setCookie = response.headers.get('set-cookie') ?? ''
    const session = cookieValue(setCookie, 'lantern_nuxt_session')
    expect(session).toBeTruthy()
    return { env, session: session!, watchedProduction, setCookie }
  }

  it('issues an HttpOnly browser-session cookie scoped to the whole site', async () => {
    const { setCookie } = await freshStagingLogin('lifecycle-cookie-flags')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Lax')
    expect(setCookie).toContain('Path=/')
    expect(setCookie).not.toMatch(/Max-Age/i)
    expect(setCookie).not.toMatch(/Expires/i)
  })

  it('keeps the same session valid across sequential authenticated requests', async () => {
    const { env, session, watchedProduction } = await freshStagingLogin('lifecycle-persistence')
    const cookie = `lantern_nuxt_session=${session}`

    const first = await callHandler(meHandler, { env, headers: { cookie } })
    const second = await callHandler(meHandler, { env, headers: { cookie } })
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(first.json).toMatchObject({ database: 'staging', user: { username: 'reader' } })
    expect(second.json).toEqual(first.json)
    // A resolved session must not re-issue a cookie on every read.
    expect(second.headers.get('set-cookie')).toBeNull()

    // The same cookie authenticates a separate protected handler, not just /me.
    const studio = await callHandler(studioProfileHandler, { env, headers: { cookie } })
    expect(studio.status).toBe(200)
    expect(studio.json).toMatchObject({
      profile: { id: 1, username: 'reader', email: 'reader@example.com' },
      writable: true,
    })
    expect(watchedProduction.statements).toEqual([])
  })

  it('logout expires the cookie and the session stops resolving', async () => {
    const { env, session } = await freshStagingLogin('lifecycle-logout')

    const loggedOut = await callHandler(logoutHandler, {
      env,
      method: 'POST',
      headers: { cookie: `lantern_nuxt_session=${session}; lantern_nuxt_csrf=${CSRF}` },
      body: { csrfToken: CSRF },
    })
    expect(loggedOut.status).toBe(200)
    const deletion = loggedOut.headers.get('set-cookie') ?? ''
    expect(deletion).toContain('Path=/')

    // A browser applies the deletion, so the next request carries no session.
    const expiredValue = cookieValue(loggedOut.headers.get('set-cookie'), 'lantern_nuxt_session')
    expect(expiredValue || '').toBe('')
    const after = await callHandler(meHandler, {
      env,
      headers: { cookie: 'lantern_nuxt_session=' },
    })
    expect(after.status).toBe(200)
    expect(after.json).toEqual({ user: null })
  })

  it('rejects a tampered session cookie instead of trusting its payload', async () => {
    const { env, session } = await freshStagingLogin('lifecycle-tamper')
    const [payloadPart, signaturePart] = session.split('.')
    // Keep a valid shape but change the signed user id from 1 to 2.
    const decoded = JSON.parse(Buffer.from(payloadPart!, 'base64url').toString('utf8'))
    const forgedPayload = Buffer.from(JSON.stringify({ ...decoded, uid: 2 }), 'utf8').toString('base64url')
    for (const cookie of [`lantern_nuxt_session=${forgedPayload}.${signaturePart}`, 'lantern_nuxt_session=not-a-session']) {
      const response = await callHandler(meHandler, { env, headers: { cookie } })
      expect(response.status).toBe(200)
      expect(response.json).toEqual({ user: null })
    }
  })
})

describe('login page copy matches the fail-closed Production policy', () => {
  const loginPage = readFileSync(path.join(process.cwd(), 'app/pages/login.vue'), 'utf8')

  it('states that Production sign-in is disabled in this staging build', () => {
    expect(loginPage).toContain('Production — live account (sign-in disabled here)')
    expect(loginPage).toContain('cannot sign in on this staging build')
    expect(loginPage).toContain('This staging build only accepts Staging sign-in above.')
  })

  it('no longer promises that Production can be accessed by signing in', () => {
    expect(loginPage).not.toContain('Production — live account (read-only here)')
    expect(loginPage).not.toContain('Choose which database to access above')
    expect(loginPage).not.toContain('Choose Staging when testing edits. Production remains unchanged.')
  })
})
