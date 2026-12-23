#!/usr/bin/env node
/*
 * Lantern G0 staging-only multipart video upload E2E procedure.
 *
 * Exercises the deployed staging Worker's real application flow:
 *   fixture user (staging D1) -> CSRF -> login (staging session) ->
 *   create draft Video work (studio API) -> multipart start ->
 *   upload two valid parts -> complete -> D1 media reference ->
 *   media route GET/HEAD/range -> API delete -> verify D1/R2 cleanup ->
 *   restore the pre-run auth_rate_limits snapshot.
 *
 * Strict target guard: only lantern-nuxt-rehearsal, staging D1
 * 5ce6be03-45c1-465e-a461-20e40148404e, and R2 lantern-staging-media are
 * permitted. Every temporary identifier includes a random run suffix and all
 * cleanup is by exact identifier. No secret values are read or printed.
 *
 * Usage:
 *   node scripts/staging-multipart-e2e.mjs --dry-run
 *   node scripts/staging-multipart-e2e.mjs
 *   node scripts/staging-multipart-e2e.mjs --candidate --dry-run
 *   node scripts/staging-multipart-e2e.mjs --candidate
 */

import { createHash, pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WRANGLER_CONFIG = path.join(REPO_ROOT, 'wrangler.rehearsal.jsonc')
const WRANGLER_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'wrangler')

const EXPECTED = Object.freeze({
  accountId: '976a3a206836442db1102c6e5d7a0cf5',
  accountEmail: 'midnightcaravans@gmail.com',
  worker: 'lantern-nuxt-rehearsal',
  baseUrl: 'https://lantern-nuxt-rehearsal.midnightcaravans.workers.dev',
  originalVersion: 'ca2ee262-e979-4127-9b5b-c7ef5089cd10',
  candidateVersion: '1486d440-2c6d-42be-88ae-ac92315d0ff0',
  d1Binding: 'lantern_staging_db',
  d1Name: 'lantern-staging-db',
  d1Id: '5ce6be03-45c1-465e-a461-20e40148404e',
  r2Binding: 'lantern_staging_media',
  r2Bucket: 'lantern-staging-media',
  mediaBinding: 'LANTERN_MEDIA_ORIGIN',
  mediaService: 'lantern-media-rehearsal',
})

const PART_SIZE = 16 * 1024 * 1024
const TAIL_BYTES = 4097
const VIDEO_SIZE = PART_SIZE + TAIL_BYTES
const BASE_ORIGIN = new URL(EXPECTED.baseUrl).origin

const args = process.argv.slice(2)
const unknownArgs = args.filter((arg) => !['--dry-run', '--help', '--candidate'].includes(arg))
if (args.includes('--help')) {
  console.log('Usage: node scripts/staging-multipart-e2e.mjs [--candidate] [--dry-run]')
  process.exit(0)
}
if (unknownArgs.length) {
  console.error(`Unknown argument(s): ${unknownArgs.join(' ')}`)
  process.exit(64)
}
const DRY_RUN = args.includes('--dry-run')
const TARGET_CANDIDATE = args.includes('--candidate')
const TARGET_VERSION = TARGET_CANDIDATE ? EXPECTED.candidateVersion : EXPECTED.originalVersion
const TARGET_NUMBER = TARGET_CANDIDATE ? 35 : 33
const RESTORE_VERSION = TARGET_CANDIDATE ? EXPECTED.originalVersion : EXPECTED.candidateVersion
const TARGET_LABEL = TARGET_CANDIDATE ? 'candidate version #35' : 'restored staging version #33'

let checkCount = 0

function stripAnsi(value) {
  return String(value ?? '').replace(/\u001b\[[0-9;]*m/g, '')
}

function pass(name, detail) {
  checkCount += 1
  console.log(`PASS  ${name}: ${detail}`)
}

function info(name, detail) {
  console.log(`INFO  ${name}: ${detail}`)
}

function failMessage(name, detail) {
  checkCount += 1
  console.log(`FAIL  ${name}: ${detail}`)
}

function assertCheck(name, condition, detail) {
  if (!condition) {
    const error = new Error(`${name}: ${detail}`)
    error.alreadyLogged = true
    failMessage(name, detail)
    throw error
  }
  pass(name, detail)
}

function stripJsonComments(text) {
  let out = ''
  let inString = false
  let escaped = false
  let lineComment = false
  let blockComment = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (lineComment) {
      if (ch === '\n') {
        lineComment = false
        out += ch
      }
      continue
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false
        i += 1
      }
      continue
    }
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
    } else if (ch === '/' && next === '/') {
      lineComment = true
      i += 1
    } else if (ch === '/' && next === '*') {
      blockComment = true
      i += 1
    } else {
      out += ch
    }
  }
  return out
}

function loadRehearsalConfig() {
  const raw = readFileSync(WRANGLER_CONFIG, 'utf8')
  const parsed = JSON.parse(stripJsonComments(raw))
  if (parsed.name !== EXPECTED.worker) throw new Error(`unexpected Worker in rehearsal config: ${String(parsed.name)}`)
  if (parsed.preview_urls !== false) throw new Error('rehearsal config must keep preview URLs disabled')
  if (parsed.routes !== undefined || parsed.triggers !== undefined) throw new Error('rehearsal config must not contain routes or triggers')
  if (parsed.vars?.LANTERN_ANONYMOUS_WRITE_DATABASE !== 'staging' || parsed.vars?.LANTERN_PUBLIC_READ_DATABASE !== 'staging') {
    throw new Error('rehearsal config public/anonymous targets are not both staging')
  }
  if (!Array.isArray(parsed.d1_databases) || parsed.d1_databases.length !== 1) throw new Error('rehearsal config must bind exactly one D1 database')
  const d1 = parsed.d1_databases[0]
  if (d1.binding !== EXPECTED.d1Binding || d1.database_name !== EXPECTED.d1Name || d1.database_id !== EXPECTED.d1Id || d1.remote !== true) {
    throw new Error('rehearsal config D1 binding does not match the authorized staging database')
  }
  if (!Array.isArray(parsed.r2_buckets) || parsed.r2_buckets.length !== 1) throw new Error('rehearsal config must bind exactly one R2 bucket')
  const r2 = parsed.r2_buckets[0]
  if (r2.binding !== EXPECTED.r2Binding || r2.bucket_name !== EXPECTED.r2Bucket || r2.remote !== true) {
    throw new Error('rehearsal config R2 binding does not match the authorized staging bucket')
  }
  if (!Array.isArray(parsed.services) || parsed.services.length !== 1) throw new Error('rehearsal config must bind exactly one service')
  const service = parsed.services[0]
  if (service.binding !== EXPECTED.mediaBinding || service.service !== EXPECTED.mediaService) {
    throw new Error('rehearsal config media Service Binding does not match the authorized staging media origin')
  }
  return parsed
}

function wrangler(argsList, { label, allowFailure = false, sensitiveFailure = false } = {}) {
  const fullArgs = [...argsList]
  if (!fullArgs.includes('--config')) fullArgs.push('--config', WRANGLER_CONFIG)
  const result = spawnSync(WRANGLER_BIN, fullArgs, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      WRANGLER_HIDE_BANNER: 'true',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      CLOUDFLARE_ACCOUNT_ID: EXPECTED.accountId,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0 && !allowFailure) {
    const detail = sensitiveFailure
      ? `wrangler exited ${String(result.status)}`
      : stripAnsi(`${result.stderr ?? ''}\n${result.stdout ?? ''}`).trim().slice(0, 700)
    throw new Error(`${label ?? 'wrangler'} failed (${String(result.status)}): ${detail}`)
  }
  return result
}

function parseJsonResult(text, label) {
  const raw = stripAnsi(text ?? '').trim()
  try {
    return JSON.parse(raw)
  } catch {
    const start = raw.search(/[[{]/)
    if (start >= 0) {
      try { return JSON.parse(raw.slice(start)) } catch {}
    }
    throw new Error(`${label} did not return parseable JSON`)
  }
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

async function d1Execute(sql, { label = 'D1 statement', sensitiveFailure = false } = {}) {
  const result = wrangler(
    ['d1', 'execute', EXPECTED.d1Binding, '--remote', '--json', '--command', sql],
    { label, sensitiveFailure },
  )
  const parsed = parseJsonResult(result.stdout, label)
  const first = Array.isArray(parsed) ? parsed[0] : parsed
  if (!first?.success) throw new Error(`${label} did not report success`)
  return first
}

async function d1Query(sql, { label = 'D1 query' } = {}) {
  const result = await d1Execute(sql, { label })
  return Array.isArray(result.results) ? result.results : []
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function makePayload(size) {
  const bytes = Buffer.allocUnsafe(size)
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 31 + 17) & 0xff
  return bytes
}

function makePasswordHash(password) {
  const salt = randomBytes(16)
  const derived = pbkdf2Sync(password, salt, 100_000, 32, 'sha256')
  return `pbkdf2-sha256-custom:100000$${salt.toString('base64url')}$${derived.toString('base64url')}`
}

class CookieJar {
  constructor() {
    this.cookies = new Map()
  }

  update(response) {
    const cookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean)
    for (const cookie of cookies) {
      const first = String(cookie).split(';', 1)[0]
      const separator = first.indexOf('=')
      if (separator <= 0) continue
      this.cookies.set(first.slice(0, separator).trim(), first.slice(separator + 1).trim())
    }
  }

  header() {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  }

  has(name) {
    return this.cookies.has(name)
  }
}

async function fetchRequest(pathname, { method = 'GET', headers = {}, json, body, jar, origin = false, timeout = 180_000 } = {}) {
  const requestHeaders = { ...headers }
  if (origin) requestHeaders.origin = BASE_ORIGIN
  if (jar?.header()) requestHeaders.cookie = jar.header()
  let requestBody = body
  if (json !== undefined) {
    requestHeaders['content-type'] = 'application/json'
    requestBody = JSON.stringify(json)
  }
  const response = await fetch(new URL(pathname, EXPECTED.baseUrl), {
    method,
    headers: requestHeaders,
    body: requestBody,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeout),
  })
  if (jar) jar.update(response)
  return response
}

async function readJsonResponse(response, label) {
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  if (json === null) {
    const error = new Error(`${label} returned non-JSON body (HTTP ${response.status})`)
    error.alreadyLogged = true
    throw error
  }
  return json
}

function cacheHasNoStore(response) {
  return /(?:^|,)\s*no-store\b/i.test(response.headers.get('cache-control') ?? '')
}

async function readRateLimits() {
  const rows = await d1Query(
    'SELECT key_hash, window_started_at, attempts, expires_at FROM auth_rate_limits ORDER BY key_hash',
    { label: 'rate-limit snapshot query' },
  )
  return rows.map((row) => ({
    key_hash: String(row.key_hash),
    window_started_at: Number(row.window_started_at),
    attempts: Number(row.attempts),
    expires_at: Number(row.expires_at),
  }))
}

function rateLimitsEqual(left, right) {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (!b || a.key_hash !== b.key_hash || a.window_started_at !== b.window_started_at
      || a.attempts !== b.attempts || a.expires_at !== b.expires_at) return false
  }
  return true
}

function r2ObjectGet(key) {
  return wrangler(
    ['r2', 'object', 'get', `${EXPECTED.r2Bucket}/${key}`, '--remote', '--pipe'],
    { label: 'R2 object read probe', allowFailure: true },
  )
}

async function verifyR2ObjectMissing(key, label) {
  const result = r2ObjectGet(key)
  const combined = stripAnsi(`${result.stderr ?? ''}\n${result.stdout ?? ''}`)
  const missing = result.status !== 0 && /the specified key does not exist/i.test(combined)
  assertCheck(label, missing, missing
    ? `exit=${String(result.status)} "The specified key does not exist."`
    : `exit=${String(result.status)} object may still exist or error was not a not-found response`)
}

function validateBindings(view) {
  const bindings = view?.resources?.bindings
  if (!Array.isArray(bindings)) throw new Error('active version did not report bindings')
  const byName = new Map(bindings.map((binding) => [binding.name, binding]))
  const expectedNames = [
    'ASSETS',
    'LANTERN_ANONYMOUS_WRITE_DATABASE',
    'LANTERN_BREVO_API_KEY',
    'LANTERN_MAIL_FROM',
    'LANTERN_MEDIA_ORIGIN',
    'LANTERN_NUXT_SESSION_SECRET',
    'LANTERN_PUBLIC_READ_DATABASE',
    EXPECTED.d1Binding,
    EXPECTED.r2Binding,
  ].sort()
  const actualNames = [...byName.keys()].sort()
  assertCheck('active version binding set', JSON.stringify(actualNames) === JSON.stringify(expectedNames),
    `bindings=${actualNames.join(',')}`)
  const assets = byName.get('ASSETS')
  const anonymous = byName.get('LANTERN_ANONYMOUS_WRITE_DATABASE')
  const publicRead = byName.get('LANTERN_PUBLIC_READ_DATABASE')
  const media = byName.get('LANTERN_MEDIA_ORIGIN')
  const d1 = byName.get(EXPECTED.d1Binding)
  const r2 = byName.get(EXPECTED.r2Binding)
  const secretNames = ['LANTERN_BREVO_API_KEY', 'LANTERN_MAIL_FROM', 'LANTERN_NUXT_SESSION_SECRET']
  assertCheck('active version staging/secret bindings',
    assets?.type === 'assets'
      && anonymous?.type === 'plain_text' && anonymous?.text === 'staging'
      && publicRead?.type === 'plain_text' && publicRead?.text === 'staging'
      && media?.type === 'service' && media?.service === EXPECTED.mediaService
      && secretNames.every((name) => byName.get(name)?.type === 'secret_text'),
    `public/anonymous=staging media=${String(media?.service)} secrets=${secretNames.join(',')} (names only)`)
  assertCheck('active version D1/R2 bindings',
    d1?.type === 'd1' && d1?.database_id === EXPECTED.d1Id && d1?.id === EXPECTED.d1Id && d1?.name === EXPECTED.d1Binding
      && r2?.type === 'r2_bucket' && r2?.bucket_name === EXPECTED.r2Bucket && r2?.name === EXPECTED.r2Binding,
    `D1=${String(d1?.name)}=${String(d1?.database_id)} R2=${String(r2?.name)}=${String(r2?.bucket_name)}`)
}

async function preflight(run) {
  console.log(`Lantern G0 staging multipart E2E — ${DRY_RUN ? 'DRY RUN' : 'EXECUTION'}`)
  console.log(`Run identifier: ${run.runId}`)
  console.log(`Target Worker: ${EXPECTED.worker} (${EXPECTED.baseUrl})`)
  console.log(`Target version: ${TARGET_VERSION} (${TARGET_LABEL})\n`)

  try {
    loadRehearsalConfig()
    pass('rehearsal config isolation', `${EXPECTED.worker} -> staging D1/R2 + ${EXPECTED.mediaService} only`)

    const who = parseJsonResult(wrangler(['whoami', '--json'], { label: 'wrangler whoami' }).stdout, 'whoami')
    const account = Array.isArray(who.accounts) ? who.accounts.find((entry) => entry.id === EXPECTED.accountId) : null
    assertCheck('Wrangler identity',
      who.loggedIn === true && who.email === EXPECTED.accountEmail && !!account,
      `account=${EXPECTED.accountId} email=${EXPECTED.accountEmail}`)

    const deployment = parseJsonResult(
      wrangler(['deployments', 'status', '--name', EXPECTED.worker, '--json'], { label: 'deployment status' }).stdout,
      'deployment status',
    )
    const activeVersions = Array.isArray(deployment.versions) ? deployment.versions : []
    assertCheck('active staging deployment',
      activeVersions.length === 1
        && activeVersions[0].version_id === TARGET_VERSION
        && Number(activeVersions[0].percentage) === 100,
      `deployment=${String(deployment.id)} active=${activeVersions.map((v) => `${String(v.version_id)}@${String(v.percentage)}%`).join(',')}`)

    const versionList = parseJsonResult(
      wrangler(['versions', 'list', '--name', EXPECTED.worker, '--json'], { label: 'versions list' }).stdout,
      'versions list',
    )
    const restoreTarget = Array.isArray(versionList)
      ? versionList.find((entry) => entry.id === RESTORE_VERSION)
      : null
    assertCheck(TARGET_CANDIDATE ? 'restoration target version available' : 'candidate version available but not required',
      !!restoreTarget,
      TARGET_CANDIDATE
        ? `restorationTarget=${RESTORE_VERSION} (#${String(restoreTarget?.number ?? 'missing')}) available for exact restore`
        : `candidate=${RESTORE_VERSION} (#${String(restoreTarget?.number ?? 'missing')}); no candidate activation required`)

    const activeView = parseJsonResult(
      wrangler(['versions', 'view', TARGET_VERSION, '--name', EXPECTED.worker, '--json'], { label: 'active version view' }).stdout,
      'active version view',
    )
    assertCheck('active version identity', activeView.id === TARGET_VERSION && Number(activeView.number) === TARGET_NUMBER,
      `version=${String(activeView.id)} number=${String(activeView.number)} expectedNumber=${TARGET_NUMBER}`)
    validateBindings(activeView)

    const d1Info = parseJsonResult(
      wrangler(['d1', 'info', EXPECTED.d1Binding, '--json'], { label: 'D1 info' }).stdout,
      'D1 info',
    )
    assertCheck('staging D1 identity',
      d1Info.uuid === EXPECTED.d1Id && d1Info.name === EXPECTED.d1Name,
      `binding=${EXPECTED.d1Binding} name=${String(d1Info.name)} id=${String(d1Info.uuid)}`)

    const tableRows = await d1Query(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      { label: 'D1 table query' },
    )
    const tables = new Set(tableRows.map((row) => String(row.name)))
    const requiredTables = ['users', 'works', 'chapters', 'comic_episodes', 'comic_pages', 'comments', 'email_tokens', 'auth_rate_limits']
    assertCheck('staging D1 schema', requiredTables.every((name) => tables.has(name)),
      `required tables present=${requiredTables.length}`)
    const worksColumns = await d1Query('PRAGMA table_info(works)', { label: 'works schema query' })
    const columnNames = new Set(worksColumns.map((row) => String(row.name)))
    assertCheck('works.video_path column', columnNames.has('video_path') && columnNames.has('creator_id'),
      'works.creator_id + works.video_path present')

    const bucketInfo = stripAnsi(wrangler(['r2', 'bucket', 'info', EXPECTED.r2Bucket], { label: 'R2 bucket info' }).stdout)
    assertCheck('staging R2 bucket identity',
      new RegExp(`(?:^|\\n)name:\\s+${EXPECTED.r2Bucket}(?:\\n|$)`).test(bucketInfo),
      `bucket=${EXPECTED.r2Bucket}`)

    const probeKey = `g0-mp-preflight-${run.runId}-${randomBytes(4).toString('hex')}.bin`
    const probe = r2ObjectGet(probeKey)
    const probeText = stripAnsi(`${probe.stderr ?? ''}\n${probe.stdout ?? ''}`)
    assertCheck('R2 read-only probe',
      probe.status !== 0 && /the specified key does not exist/i.test(probeText),
      'nonexistent preflight key returned not-found (no R2 write performed)')

    const healthResponse = await fetchRequest('/api/public/health', { timeout: 30_000 })
    const health = await readJsonResponse(healthResponse, 'health endpoint')
    assertCheck('staging Worker health', healthResponse.status === 200 && health?.source === 'staging',
      `HTTP ${healthResponse.status} source=${String(health?.source)}`)

    const anonymousMe = await fetchRequest('/api/auth/me', { timeout: 30_000 })
    const anonymousMeJson = await readJsonResponse(anonymousMe, 'anonymous me endpoint')
    assertCheck('staging Worker auth endpoint', anonymousMe.status === 200 && anonymousMeJson?.user === null,
      `HTTP ${anonymousMe.status} user=${String(anonymousMeJson?.user)}`)

    const existingUsers = await d1Query(
      `SELECT COUNT(*) AS n FROM users WHERE email = ${sqlLiteral(run.email)} OR username = ${sqlLiteral(run.username)}`,
      { label: 'unique fixture user check' },
    )
    const existingWorks = await d1Query(
      `SELECT COUNT(*) AS n FROM works WHERE title = ${sqlLiteral(run.title)}`,
      { label: 'unique fixture work check' },
    )
    assertCheck('unique fixture identifiers available',
      Number(existingUsers[0]?.n) === 0 && Number(existingWorks[0]?.n) === 0,
      `existing user=0 existing work=0 (run=${run.runId})`)

    const rateRows = await readRateLimits()
    info('auth_rate_limits baseline', `rows=${rateRows.length}; exact snapshot will be restored if execution proceeds`)

    if (DRY_RUN) {
      console.log('\nDRY RUN COMPLETE: all environment/isolation checks passed; no D1, R2, or Worker mutation performed.')
      return { deployment, restoreTarget }
    }
    return { deployment, restoreTarget, rateRows }
  } catch (error) {
    if (!error?.alreadyLogged) failMessage('preflight', error?.message ?? String(error))
    throw error
  }
}

async function captureRateLimitTouch(state) {
  if (state.rateTouched || !state.loginAttempted) return
  const after = await readRateLimits()
  const beforeMap = new Map(state.rateBefore.map((row) => [row.key_hash, row]))
  const changed = after.filter((row) => {
    const prior = beforeMap.get(row.key_hash)
    return !prior
      || prior.window_started_at !== row.window_started_at
      || prior.attempts !== row.attempts
      || prior.expires_at !== row.expires_at
  })
  if (changed.length === 1) {
    const row = changed[0]
    state.rateTouched = {
      key_hash: row.key_hash,
      prior: beforeMap.get(row.key_hash) ?? null,
    }
  } else if (changed.length > 1) {
    state.cleanupErrors.push(`could not isolate login rate-limit row: ${changed.length} rows changed`)
  }
}

async function cleanupState(state) {
    const errors = state.cleanupErrors
    const note = (name, detail) => pass(name, detail)

    // 1. Abort any unfinished multipart upload through the application route.
    if (state.uploadId && state.key && !state.completed) {
      if (state.workId && state.csrf && state.jar.has('lantern_nuxt_session')) {
        try {
          const response = await fetchRequest(
            `/api/studio/works/${state.workId}/video-multipart/abort`,
            {
              method: 'POST',
              origin: true,
              jar: state.jar,
              json: { key: state.key, uploadId: state.uploadId, csrfToken: state.csrf },
            },
          )
          const json = await readJsonResponse(response, 'multipart abort')
          if (response.status === 200 && json?.ok === true) {
            note('unfinished multipart abort', 'abort route accepted and returned ok')
            state.aborted = true
          } else {
            errors.push(`multipart abort returned HTTP ${response.status}`)
          }
        } catch (error) {
          errors.push(`multipart abort failed: ${error?.message ?? String(error)}`)
        }
      } else {
        errors.push('unfinished multipart upload exists but no authenticated abort path is available')
      }
    }

    // 2. Delete the disposable draft work through the application API, with
    //    exact-identifier fallback if the API call failed.
    if (state.workId) {
      // Snapshot episode IDs before API/fallback deletion so the final page
      // check still detects orphaned comic_pages after episodes are removed.
      try {
        const episodeRows = await d1Query(
          `SELECT id FROM comic_episodes WHERE work_id = ${Number(state.workId)}`,
          { label: 'episode cleanup snapshot query' },
        )
        const episodeIds = episodeRows.map((row) => Number(row.id))
        if (!episodeIds.every((id) => Number.isSafeInteger(id) && id > 0)) {
          throw new Error('episode snapshot contained an invalid ID')
        }
        state.episodeIds = episodeIds
      } catch (error) {
        errors.push(`episode cleanup snapshot failed: ${error?.message ?? String(error)}`)
      }

      let workExists = true
      if (state.csrf && state.jar.has('lantern_nuxt_session')) {
        try {
          const response = await fetchRequest(
            `/api/studio/works/${state.workId}/delete`,
            {
              method: 'POST',
              origin: true,
              jar: state.jar,
              json: { csrfToken: state.csrf },
            },
          )
          const json = await readJsonResponse(response, 'work delete')
          if (response.status === 200 && json?.ok === true) {
            note('draft work API delete', `HTTP ${response.status} workId=${state.workId}`)
          } else if (response.status !== 404) {
            errors.push(`draft work API delete returned HTTP ${response.status}`)
          }
        } catch (error) {
          errors.push(`draft work API delete failed: ${error?.message ?? String(error)}`)
        }
      }
      try {
        const remaining = await d1Query(
          `SELECT id FROM works WHERE id = ${Number(state.workId)}`,
          { label: 'work cleanup verification query' },
        )
        workExists = remaining.length > 0
      } catch (error) {
        errors.push(`work row verification failed: ${error?.message ?? String(error)}`)
      }

      if (workExists) {
        // Fallback: exact key delete if known and exact rows only.
        if (state.key) {
          if (state.workId && new RegExp(`^uploads/videos/${state.workId}/video-[0-9a-f]{24}\\.(mp4|webm|mov)$`).test(state.key)) {
            try {
              wrangler(
                ['r2', 'object', 'delete', `${EXPECTED.r2Bucket}/${state.key}`, '--remote'],
                { label: 'exact R2 cleanup delete' },
              )
              state.r2DeletedByCli = true
            } catch (error) {
              errors.push(`exact R2 cleanup delete failed: ${error?.message ?? String(error)}`)
            }
          } else {
            errors.push('refusing R2 cleanup: generated object key failed exact pattern validation')
          }
        }
        try {
          await d1Execute(
            `DELETE FROM comic_pages WHERE episode_id IN (SELECT id FROM comic_episodes WHERE work_id = ${Number(state.workId)})`,
            { label: 'exact comic page cleanup' },
          )
          await d1Execute(
            `DELETE FROM comic_episodes WHERE work_id = ${Number(state.workId)}`,
            { label: 'exact comic episode cleanup' },
          )
          await d1Execute(
            `DELETE FROM chapters WHERE work_id = ${Number(state.workId)}`,
            { label: 'exact chapter cleanup' },
          )
          await d1Execute(
            `DELETE FROM works WHERE id = ${Number(state.workId)} AND creator_id = ${Number(state.userId)}`,
            { label: 'exact work row cleanup' },
          )
        } catch (error) {
          errors.push(`exact D1 work cleanup failed: ${error?.message ?? String(error)}`)
        }
      }
    }

    // 3. Verify/delete the exact R2 object if a key was returned by start.
    if (state.key) {
      const keyPattern = new RegExp(`^uploads/videos/${state.workId}/video-[0-9a-f]{24}\\.(mp4|webm|mov)$`)
      if (!keyPattern.test(state.key)) {
        errors.push(`R2 verification refused: key failed exact pattern validation: ${state.key}`)
      } else {
        try {
          const probe = r2ObjectGet(state.key)
          const probeText = stripAnsi(`${probe.stderr ?? ''}\n${probe.stdout ?? ''}`)
          const missing = probe.status !== 0 && /the specified key does not exist/i.test(probeText)
          if (!missing) {
            wrangler(
              ['r2', 'object', 'delete', `${EXPECTED.r2Bucket}/${state.key}`, '--remote'],
              { label: 'exact R2 cleanup delete' },
            )
            state.r2DeletedByCli = true
          }
          const finalProbe = r2ObjectGet(state.key)
          const finalText = stripAnsi(`${finalProbe.stderr ?? ''}\n${finalProbe.stdout ?? ''}`)
          if (finalProbe.status !== 0 && /the specified key does not exist/i.test(finalText)) {
            note('R2 object cleanup verified', `key=${state.key} absent (exact-key check)`)
            state.r2VerifiedGone = true
          } else {
            errors.push(`R2 object cleanup could not be verified for ${state.key}`)
          }
        } catch (error) {
          errors.push(`R2 object cleanup verification failed: ${error?.message ?? String(error)}`)
        }
      }
    } else if (state.flowSucceeded) {
      errors.push('no R2 object key recorded after successful start')
    }

    // 4. Delete the disposable user by unique email + username and verify no
    //    dependent rows remain.
    try {
      await d1Execute(
        `DELETE FROM users WHERE email = ${sqlLiteral(state.email)} AND username = ${sqlLiteral(state.username)}`,
        { label: 'exact fixture user cleanup' },
      )
      let workIdExpr = 'NULL'
      let userIdExpr = 'NULL'
      if (state.workId) workIdExpr = String(Number(state.workId))
      if (state.userId) userIdExpr = String(Number(state.userId))
      const pageEpisodeIds = state.episodeIds.length
        ? state.episodeIds.join(',')
        : '-1'
      const remaining = await d1Query(`
        SELECT
          (SELECT COUNT(*) FROM users WHERE email = ${sqlLiteral(state.email)} OR username = ${sqlLiteral(state.username)}) AS users,
          (SELECT COUNT(*) FROM works WHERE ${state.workId ? `id = ${Number(state.workId)} OR ` : ''}${state.userId ? `creator_id = ${Number(state.userId)}` : '0'}) AS works,
          (SELECT COUNT(*) FROM chapters WHERE work_id = ${state.workId ? Number(state.workId) : -1}) AS chapters,
          (SELECT COUNT(*) FROM comic_episodes WHERE work_id = ${state.workId ? Number(state.workId) : -1}) AS episodes,
          (SELECT COUNT(*) FROM comic_pages WHERE episode_id IN (${pageEpisodeIds})) AS comic_pages,
          (SELECT COUNT(*) FROM comments WHERE user_id = ${state.userId ? Number(state.userId) : -1}) AS comments,
          (SELECT COUNT(*) FROM email_tokens WHERE user_id = ${state.userId ? Number(state.userId) : -1}) AS email_tokens
      `, { label: 'fixture D1 cleanup verification query' })
       const counts = remaining[0] ?? {}
      const total = Number(counts.users ?? -1) + Number(counts.works ?? -1) + Number(counts.chapters ?? -1)
        + Number(counts.episodes ?? -1) + Number(counts.comic_pages ?? -1)
        + Number(counts.comments ?? -1) + Number(counts.email_tokens ?? -1)
      if (total === 0) {
        note('D1 fixture cleanup verified',
          `users=0 works=0 chapters=0 episodes=0 comic_pages=0 comments=0 email_tokens=0 (workId=${String(workIdExpr)} userId=${String(userIdExpr)})`)
        state.d1VerifiedGone = true
      } else {
        errors.push(`D1 fixture rows remain: ${JSON.stringify(counts)}`)
      }
    } catch (error) {
      errors.push(`D1 fixture cleanup verification failed: ${error?.message ?? String(error)}`)
    }

    // 5. Restore the exact pre-login auth_rate_limits snapshot.
    try {
      await captureRateLimitTouch(state)
      if (state.loginAttempted && !state.rateTouched) {
        errors.push('login rate-limit row could not be uniquely identified for restoration')
      }
      if (state.rateTouched) {
        const { key_hash: keyHash, prior } = state.rateTouched
        if (prior) {
          await d1Execute(
            `UPDATE auth_rate_limits SET window_started_at = ${prior.window_started_at}, attempts = ${prior.attempts}, expires_at = ${prior.expires_at} WHERE key_hash = ${sqlLiteral(keyHash)}`,
            { label: 'auth rate-limit restore' },
          )
        } else {
          await d1Execute(
            `DELETE FROM auth_rate_limits WHERE key_hash = ${sqlLiteral(keyHash)}`,
            { label: 'auth rate-limit cleanup' },
          )
        }
        const afterRate = await readRateLimits()
        if (rateLimitsEqual(state.rateBefore, afterRate)) {
          note('auth_rate_limits restored', `rows=${afterRate.length} identical to pre-run snapshot`)
          state.rateLimitRestored = true
        } else {
          errors.push('auth_rate_limits table does not match the pre-run snapshot after restoration')
        }
      } else if (!state.loginAttempted) {
        note('auth_rate_limits unchanged', 'login was not attempted')
        state.rateLimitRestored = true
      }
    } catch (error) {
      errors.push(`auth_rate_limits restoration failed: ${error?.message ?? String(error)}`)
    }

    // 6. Best-effort logout (stateless session cookie; no D1 effect).
    if (state.loginSucceeded && state.csrf && state.jar.has('lantern_nuxt_session')) {
      try {
        await fetchRequest('/api/auth/logout', {
          method: 'POST',
          origin: true,
          jar: state.jar,
          json: { csrfToken: state.csrf },
        })
      } catch {
        // Session cookies are stateless; logout failure does not leave D1/R2 state.
      }
    }

    if (errors.length) {
      for (const error of errors) failMessage('cleanup', error)
      throw new Error(`cleanup not fully verified: ${errors.join('; ')}`)
    }
    if (state.flowSucceeded) {
      if (!state.r2VerifiedGone) throw new Error('cleanup state incomplete: R2 cleanup was not verified')
      if (!state.d1VerifiedGone) throw new Error('cleanup state incomplete: D1 cleanup was not verified')
      if (!state.rateLimitRestored) throw new Error('cleanup state incomplete: rate-limit restoration was not verified')
    }
}

async function execute(state, preflightResult) {
  let flowError = null
  try {
    state.rateBefore = preflightResult.rateRows

    // Fixture user in staging D1 (unique identifiers, verified login).
    const password = randomBytes(32).toString('base64url')
    const passwordHash = makePasswordHash(password)
    const nowIso = new Date().toISOString()
    await d1Execute(
      `INSERT INTO users (username, email, password_hash, display_name, created_at, email_verified)
       VALUES (${sqlLiteral(state.username)}, ${sqlLiteral(state.email)}, ${sqlLiteral(passwordHash)}, ${sqlLiteral(state.displayName)}, ${sqlLiteral(nowIso)}, 1)`,
      { label: 'fixture user insert', sensitiveFailure: true },
    )
    const userRows = await d1Query(
      `SELECT id, username, email, email_verified FROM users WHERE email = ${sqlLiteral(state.email)} AND username = ${sqlLiteral(state.username)}`,
      { label: 'fixture user lookup' },
    )
    assertCheck('fixture user created', userRows.length === 1 && Number(userRows[0].email_verified) === 1,
      `userId=${String(userRows[0]?.id)} username=${state.username} email=${state.email} staging D1 only`)
    state.userId = Number(userRows[0].id)

    // CSRF + real staging login through the deployed application.
    const csrfResponse = await fetchRequest('/api/auth/csrf', { jar: state.jar })
    const csrfJson = await readJsonResponse(csrfResponse, 'CSRF endpoint')
    assertCheck('staging CSRF endpoint', csrfResponse.status === 200 && typeof csrfJson.csrfToken === 'string' && csrfJson.csrfToken.length >= 32 && state.jar.has('lantern_nuxt_csrf'),
      `HTTP ${csrfResponse.status} token/cookie present (value not recorded)`)
    state.csrf = csrfJson.csrfToken

    state.loginAttempted = true
    const loginResponse = await fetchRequest('/api/auth/login', {
      method: 'POST',
      origin: true,
      jar: state.jar,
      json: { email: state.email, password, database: 'staging', csrfToken: state.csrf },
    })
    const loginJson = await readJsonResponse(loginResponse, 'login endpoint')
    await captureRateLimitTouch(state)
    if (loginResponse.status === 200 && loginJson?.ok === true && state.jar.has('lantern_nuxt_session')) {
      state.loginSucceeded = true
    }
    assertCheck('staging login/session',
      state.loginSucceeded && Number(loginJson?.user?.id) === state.userId,
      `HTTP ${loginResponse.status} userId=${String(loginJson?.user?.id)} database=staging session-cookie=present`)
    assertCheck('login rate-limit row identified',
      !!state.rateTouched,
      state.rateTouched
        ? `one exact row captured; pre-run snapshot retained (hash not recorded)`
        : 'login did not produce an isolated rate-limit change')

    const meResponse = await fetchRequest('/api/auth/me', { jar: state.jar })
    const meJson = await readJsonResponse(meResponse, 'session me endpoint')
    assertCheck('session identity is staging', meResponse.status === 200 && meJson?.database === 'staging' && Number(meJson?.user?.id) === state.userId,
      `HTTP ${meResponse.status} database=${String(meJson?.database)} userId=${String(meJson?.user?.id)}`)

    // Create a uniquely named disposable draft Video work through the studio API.
    const createResponse = await fetchRequest('/api/studio/works', {
      method: 'POST',
      origin: true,
      jar: state.jar,
      json: { title: state.title, description: state.description, type: 'video', csrfToken: state.csrf },
    })
    const createJson = await readJsonResponse(createResponse, 'work creation')
    const workId = Number(createJson?.workId)
    if (Number.isSafeInteger(workId) && workId > 0) state.workId = workId
    assertCheck('draft Video work created', createResponse.status === 200 && createJson?.ok === true && Number.isSafeInteger(workId) && workId > 0 && createJson?.type === 'Video',
      `HTTP ${createResponse.status} workId=${String(workId)} type=${String(createJson?.type)} title=${state.title}`)

    const workRows = await d1Query(
      `SELECT id, creator_id, title, type, status, video_path FROM works WHERE id = ${Number(state.workId)}`,
      { label: 'work D1 verification' },
    )
    assertCheck('work D1 fixture', workRows.length === 1 && Number(workRows[0].creator_id) === state.userId && workRows[0].type === 'Video' && workRows[0].status === 'draft' && workRows[0].video_path === null,
      `creator_id=${String(workRows[0]?.creator_id)} type=${String(workRows[0]?.type)} status=${String(workRows[0]?.status)} video_path=${String(workRows[0]?.video_path)}`)

    // Multipart start.
    const startResponse = await fetchRequest(`/api/studio/works/${state.workId}/video-multipart/start`, {
      method: 'POST',
      origin: true,
      jar: state.jar,
      json: { extension: 'mp4', size: VIDEO_SIZE, csrfToken: state.csrf },
    })
    const startJson = await readJsonResponse(startResponse, 'multipart start')
    const key = typeof startJson?.key === 'string' ? startJson.key : ''
    const uploadId = typeof startJson?.uploadId === 'string' ? startJson.uploadId : ''
    if (key) state.key = key
    if (uploadId) state.uploadId = uploadId
    assertCheck('multipart start', startResponse.status === 201
      && startJson?.partSize === PART_SIZE
      && uploadId.length > 0 && uploadId.length <= 1024
      && new RegExp(`^uploads/videos/${state.workId}/video-[0-9a-f]{24}\\.mp4$`).test(key)
      && startResponse.headers.get('cache-control') === 'no-store',
    `HTTP ${startResponse.status} key=${key} partSize=${String(startJson?.partSize)} uploadIdLength=${uploadId.length} cache-control=${String(startResponse.headers.get('cache-control'))}`)

    const payload = makePayload(VIDEO_SIZE)
    const payloadHash = sha256Hex(payload)

    // Upload part 1 (full 16 MiB part) and part 2 (4,097-byte final part).
    const part1 = await fetchRequest(`/api/studio/works/${state.workId}/video-multipart/part`, {
      method: 'PUT',
      origin: true,
      jar: state.jar,
      headers: {
        'x-csrf-token': state.csrf,
        'x-lantern-video-key': state.key,
        'x-lantern-upload-id': state.uploadId,
        'x-lantern-file-size': String(VIDEO_SIZE),
        'x-lantern-part-number': '1',
        'content-length': String(PART_SIZE),
      },
      body: payload.subarray(0, PART_SIZE),
    })
    const part1Json = await readJsonResponse(part1, 'multipart part 1')
    assertCheck('multipart part 1', part1.status === 200 && part1Json?.partNumber === 1 && typeof part1Json?.etag === 'string' && part1Json.etag.length > 0 && part1.headers.get('cache-control') === 'no-store',
      `HTTP ${part1.status} partNumber=${String(part1Json?.partNumber)} bytes=${PART_SIZE} etagPresent=${Boolean(part1Json?.etag)} cache-control=${String(part1.headers.get('cache-control'))}`)

    const part2 = await fetchRequest(`/api/studio/works/${state.workId}/video-multipart/part`, {
      method: 'PUT',
      origin: true,
      jar: state.jar,
      headers: {
        'x-csrf-token': state.csrf,
        'x-lantern-video-key': state.key,
        'x-lantern-upload-id': state.uploadId,
        'x-lantern-file-size': String(VIDEO_SIZE),
        'x-lantern-part-number': '2',
        'content-length': String(TAIL_BYTES),
      },
      body: payload.subarray(PART_SIZE),
    })
    const part2Json = await readJsonResponse(part2, 'multipart part 2')
    assertCheck('multipart part 2', part2.status === 200 && part2Json?.partNumber === 2 && typeof part2Json?.etag === 'string' && part2Json.etag.length > 0 && part2.headers.get('cache-control') === 'no-store',
      `HTTP ${part2.status} partNumber=${String(part2Json?.partNumber)} bytes=${TAIL_BYTES} etagPresent=${Boolean(part2Json?.etag)} cache-control=${String(part2.headers.get('cache-control'))}`)

    // Complete and verify the resulting D1 media reference.
    const completeResponse = await fetchRequest(`/api/studio/works/${state.workId}/video-multipart/complete`, {
      method: 'POST',
      origin: true,
      jar: state.jar,
      json: {
        key: state.key,
        uploadId: state.uploadId,
        size: VIDEO_SIZE,
        parts: [
          { partNumber: 1, etag: part1Json.etag },
          { partNumber: 2, etag: part2Json.etag },
        ],
        csrfToken: state.csrf,
      },
    })
    const completeJson = await readJsonResponse(completeResponse, 'multipart complete')
    const expectedVideoPath = `/media/${state.key}`
    if (completeResponse.status === 200 && completeJson?.ok === true) state.completed = true
    state.videoPath = typeof completeJson?.videoPath === 'string' ? completeJson.videoPath : ''
    assertCheck('multipart complete', completeResponse.status === 200 && completeJson?.ok === true && completeJson?.videoPath === expectedVideoPath,
      `HTTP ${completeResponse.status} videoPath=${String(completeJson?.videoPath)} bytes=${VIDEO_SIZE}`)

    const savedRows = await d1Query(
      `SELECT video_path, status, updated_at FROM works WHERE id = ${Number(state.workId)} AND creator_id = ${Number(state.userId)}`,
      { label: 'saved D1 media reference query' },
    )
    assertCheck('D1 media reference', savedRows.length === 1 && savedRows[0].video_path === expectedVideoPath && savedRows[0].status === 'draft',
      `video_path=${String(savedRows[0]?.video_path)} status=${String(savedRows[0]?.status)} updated_at=${String(savedRows[0]?.updated_at)}`)

    const studioResponse = await fetchRequest(`/api/studio/works/${state.workId}`, { jar: state.jar })
    const studioJson = await readJsonResponse(studioResponse, 'studio work read')
    assertCheck('studio media reference', studioResponse.status === 200 && studioJson?.work?.videoUrl === expectedVideoPath && studioJson?.writable === true,
      `HTTP ${studioResponse.status} videoUrl=${String(studioJson?.work?.videoUrl)} writable=${String(studioJson?.writable)}`)

    // Retrieve through the staging media route: full GET, HEAD, and range
    // spanning the multipart boundary, plus anonymous draft denial.
    const fullResponse = await fetchRequest(state.videoPath, { jar: state.jar })
    const fullBytes = Buffer.from(await fullResponse.arrayBuffer())
    const fullHash = sha256Hex(fullBytes)
    assertCheck('media route full GET', fullResponse.status === 200
      && fullBytes.length === VIDEO_SIZE
      && fullHash === payloadHash
      && (fullResponse.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() === 'video/mp4'
      && fullResponse.headers.get('content-length') === String(VIDEO_SIZE)
      && fullResponse.headers.get('accept-ranges') === 'bytes'
      && cacheHasNoStore(fullResponse)
      && /(?:^|,)\s*private\b/i.test(fullResponse.headers.get('cache-control') ?? ''),
    `HTTP ${fullResponse.status} bytes=${fullBytes.length} sha256Match=${fullHash === payloadHash} content-type=${String(fullResponse.headers.get('content-type'))} cache-control=${String(fullResponse.headers.get('cache-control'))}`)

    const headResponse = await fetchRequest(state.videoPath, { method: 'HEAD', jar: state.jar })
    const headBytes = Buffer.from(await headResponse.arrayBuffer())
    // Nitro's deployed HEAD adapter strips Content-Length even when the media
    // handler sets it; this is recorded and tested in tests/media-head-parity.test.ts:182-225.
    assertCheck('media route HEAD', headResponse.status === 200
      && headBytes.length === 0
      && headResponse.headers.get('content-length') === null
      && (headResponse.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() === 'video/mp4'
      && headResponse.headers.get('accept-ranges') === 'bytes'
      && cacheHasNoStore(headResponse)
      && /(?:^|,)\s*private\b/i.test(headResponse.headers.get('cache-control') ?? ''),
    `HTTP ${headResponse.status} bodyBytes=${headBytes.length} content-length=${String(headResponse.headers.get('content-length'))} (Nitro-stripped) content-type=${String(headResponse.headers.get('content-type'))} accept-ranges=${String(headResponse.headers.get('accept-ranges'))} cache-control=${String(headResponse.headers.get('cache-control'))}`)

    const rangeStart = PART_SIZE - 8
    const rangeEnd = PART_SIZE + 7
    const rangeResponse = await fetchRequest(state.videoPath, {
      jar: state.jar,
      headers: { range: `bytes=${rangeStart}-${rangeEnd}` },
    })
    const rangeBytes = Buffer.from(await rangeResponse.arrayBuffer())
    const expectedRange = payload.subarray(rangeStart, rangeEnd + 1)
    assertCheck('media route boundary range GET', rangeResponse.status === 206
      && rangeBytes.length === expectedRange.length
      && sha256Hex(rangeBytes) === sha256Hex(expectedRange)
      && rangeResponse.headers.get('content-range') === `bytes ${rangeStart}-${rangeEnd}/${VIDEO_SIZE}`
      && rangeResponse.headers.get('content-length') === String(expectedRange.length)
      && rangeResponse.headers.get('accept-ranges') === 'bytes'
      && cacheHasNoStore(rangeResponse)
      && /(?:^|,)\s*private\b/i.test(rangeResponse.headers.get('cache-control') ?? ''),
    `HTTP ${rangeResponse.status} bytes=${rangeBytes.length} content-range=${String(rangeResponse.headers.get('content-range'))} boundaryMatch=${sha256Hex(rangeBytes) === sha256Hex(expectedRange)}`)

    const anonymousResponse = await fetchRequest(state.videoPath)
    const anonymousJson = await readJsonResponse(anonymousResponse, 'anonymous draft media response')
    assertCheck('draft media remains private', anonymousResponse.status === 404 && anonymousJson?.message === 'Media not found.' && cacheHasNoStore(anonymousResponse),
      `anonymous HTTP ${anonymousResponse.status} message=${String(anonymousJson?.message)} cache-control=${String(anonymousResponse.headers.get('cache-control'))}`)

    state.flowSucceeded = true
  } catch (error) {
    flowError = error
    if (!error?.alreadyLogged) failMessage('execution', error?.message ?? String(error))
  } finally {
    try {
      await cleanupState(state)
    } catch (cleanupError) {
      if (!flowError) flowError = cleanupError
      else info('cleanup error', cleanupError?.message ?? String(cleanupError))
    }
  }
  if (flowError) throw flowError
}

function makeRun() {
  const shortId = randomBytes(6).toString('hex')
  const runId = `${Date.now().toString(36)}-${shortId}`
  const uuidPart = randomUUID().replaceAll('-', '').slice(0, 12)
  return {
    runId,
    username: `g0mp_${shortId}`,
    email: `g0mp-${shortId}@g0.invalid`,
    displayName: `G0 Multipart E2E ${shortId}`,
    title: `G0 multipart disposable ${uuidPart}`,
    description: `Disposable G0 staging multipart E2E fixture ${runId}; created for verification and removed by the procedure.`,
    jar: new CookieJar(),
    csrf: null,
    userId: null,
    workId: null,
    key: null,
    uploadId: null,
    videoPath: '',
    completed: false,
    flowSucceeded: false,
    loginAttempted: false,
    loginSucceeded: false,
    rateBefore: [],
    episodeIds: [],
    rateTouched: null,
    cleanupErrors: [],
    r2VerifiedGone: false,
    d1VerifiedGone: false,
    rateLimitRestored: false,
  }
}

const run = makeRun()
let preflightResult
try {
  preflightResult = await preflight(run)
  if (!DRY_RUN) {
    console.log('')
    await execute(run, preflightResult)
    console.log(`\nSUCCESS: multipart E2E passed and cleanup was verified. Run=${run.runId}`)
    console.log(`Target version: ${TARGET_VERSION} (${TARGET_LABEL})`)
    console.log(`Temporary identifiers removed: userId=${String(run.userId)} workId=${String(run.workId)} key=${String(run.key)}`)
  }
} catch (error) {
  console.error(`\nFAILED: ${error?.message ?? String(error)}`)
  process.exit(1)
}
