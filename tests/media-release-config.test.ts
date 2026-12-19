import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const MEDIA_RELEASE_CONFIG = 'wrangler.media-release.jsonc'
const MEDIA_WORKER_SOURCE = 'lantern-media-release/src/media_worker.py'
const REHEARSAL_MEDIA_SOURCE = 'lantern-media-rehearsal/src/media_worker.py'
const RELEASE_CONFIG = 'wrangler.release.jsonc'
const MEDIA_PROJECT_DIR = 'lantern-media-release'
const MEDIA_PROJECT_CONFIG = `${MEDIA_PROJECT_DIR}/wrangler.jsonc`
const MEDIA_PYPROJECT = `${MEDIA_PROJECT_DIR}/pyproject.toml`
const MEDIA_PYLOCK = `${MEDIA_PROJECT_DIR}/pylock.toml`

function enabledCacheOverrides(value: unknown, path = '$'): string[] {
  if (!value || typeof value !== 'object') return []
  const record = value as Record<string, unknown>
  const found = record.cache && typeof record.cache === 'object'
    && (record.cache as Record<string, unknown>).enabled === true
    ? [`${path}.cache.enabled`]
    : []
  return [...found, ...Object.entries(record).flatMap(([key, child]) => enabledCacheOverrides(child, `${path}.${key}`))]
}

const STAGING_DB_ID = '5ce6be03-45c1-465e-a461-20e40148404e'
const STAGING_BUCKET = 'lantern-staging-media'
const PRODUCTION_DB_ID = 'bf50e1be-81d7-4cd1-b082-8aa03a784860'
const PRODUCTION_DB_NAME = 'lantern-db'

function parseJsonc(source: string) {
  return JSON.parse(source.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n'))
}

async function read(file: string) {
  return readFile(path.resolve(process.cwd(), file), 'utf8')
}

describe('A1 production media Worker', () => {
  it('binds only the production R2 bucket and has no public endpoint', async () => {
    const source = await read(MEDIA_RELEASE_CONFIG)
    const config = parseJsonc(source)
    const serialized = JSON.stringify(config)

    expect(config.name).toBe('lantern-media')
    expect(config.main).toBe('lantern-media-release/src/media_worker.py')
    expect(config.compatibility_flags).toEqual(['python_workers'])
    expect(config.workers_dev).toBe(false)
    expect(config.preview_urls).toBe(false)
    expect(config.cache).toEqual({ enabled: false })
    expect(enabledCacheOverrides(config)).toEqual([])
    expect(config.routes).toBeUndefined()
    expect(config.route).toBeUndefined()
    expect(config.domains).toBeUndefined()
    expect(config.triggers).toBeUndefined()
    expect(config.d1_databases).toBeUndefined()
    expect(config.services).toBeUndefined()
    expect(config.vars).toBeUndefined()
    expect(config.secrets).toBeUndefined()
    expect(config.r2_buckets).toEqual([{
      binding: 'lantern_media',
      bucket_name: 'lantern-media',
      remote: true,
    }])

    // No binding category beyond the verified Python compatibility settings,
    // the private endpoint flags, and the single production R2 binding.
    const allowedKeys = new Set([
      '$schema',
      'name',
      'main',
      'compatibility_date',
      'compatibility_flags',
      'workers_dev',
      'preview_urls',
      'cache',
      'r2_buckets',
    ])
    for (const key of Object.keys(config)) {
      expect(allowedKeys.has(key), `unexpected media Worker config key: ${key}`).toBe(true)
    }

    for (const forbidden of [
      STAGING_DB_ID,
      STAGING_BUCKET,
      'lantern-staging-db',
      'lantern_staging_db',
      'lantern_staging_media',
      PRODUCTION_DB_ID,
      PRODUCTION_DB_NAME,
      'lantern_db',
      'lantern-nuxt-rehearsal',
      'lantern-media-rehearsal',
    ]) {
      expect(source, `media release source must not contain ${forbidden}`).not.toContain(forbidden)
      expect(serialized, `media release config must not contain ${forbidden}`).not.toContain(forbidden)
    }
  })

  it('uses the verified Flask media implementation verbatim', async () => {
    const releaseWorker = await read(MEDIA_WORKER_SOURCE)
    const rehearsalWorker = await read(REHEARSAL_MEDIA_SOURCE)

    expect(releaseWorker).toBe(rehearsalWorker)
    expect(releaseWorker).toContain('BEGIN VERBATIM FLASK MEDIA BRANCH')
    expect(releaseWorker).toContain('END VERBATIM FLASK MEDIA BRANCH')
    expect(releaseWorker).toContain('key = url.path[len("/media/"):]')
  })

  it('matches the Service Binding declared by the Nuxt release Worker', async () => {
    const releaseConfig = parseJsonc(await read(RELEASE_CONFIG))
    const mediaConfig = parseJsonc(await read(MEDIA_RELEASE_CONFIG))

    expect(releaseConfig.services).toEqual([{
      binding: 'LANTERN_MEDIA_ORIGIN',
      service: 'lantern-media',
    }])
    expect(mediaConfig.name).toBe(releaseConfig.services[0].service)
  })

  it('explicitly disables Workers Cache for both production Workers without environment or entrypoint re-enablement', async () => {
    const releaseConfig = parseJsonc(await read(RELEASE_CONFIG))
    const mediaConfig = parseJsonc(await read(MEDIA_RELEASE_CONFIG))

    expect(releaseConfig.cache).toEqual({ enabled: false })
    expect(mediaConfig.cache).toEqual({ enabled: false })
    expect(enabledCacheOverrides(releaseConfig)).toEqual([])
    expect(enabledCacheOverrides(mediaConfig)).toEqual([])
    expect(releaseConfig.env).toBeUndefined()
    expect(mediaConfig.env).toBeUndefined()
    expect(releaseConfig.exports).toBeUndefined()
    expect(mediaConfig.exports).toBeUndefined()

    const wranglerPackage = JSON.parse(await readFile(path.resolve(process.cwd(), 'node_modules/wrangler/package.json'), 'utf8'))
    const wranglerSchema = JSON.parse(await readFile(path.resolve(process.cwd(), 'node_modules/wrangler/config-schema.json'), 'utf8'))
    expect(wranglerPackage.version).toBe('4.162.0')
    expect(wranglerSchema.definitions.RawConfig.properties.cache.$ref).toBe('#/definitions/CacheOptions')
    expect(wranglerSchema.definitions.RawEnvironment.properties.cache.$ref).toBe('#/definitions/CacheOptions')
    expect(wranglerSchema.definitions.CacheOptions.properties.enabled.type).toBe('boolean')
    expect(wranglerSchema.definitions.CacheOptions.required).toContain('enabled')
  })

  it('reports cache and ingress evidence limits without widening the Cloudflare preflight allowlist', async () => {
    const script = await read('scripts/b1-cloudflare-readonly-preflight.sh')
    const httpBoundary = await read('scripts/b1_preflight_http.py')
    expect(script).toContain('worker_routes_for_supplied_zone')
    expect(script).toContain('matching_routes_status')
    expect(script).toContain('worker_custom_domains')
    expect(script).toContain('workers_cache')
    expect(script).toContain('deployment_urls')
    expect(script).toContain('production_r2_public_access')
    expect(script).toContain('other_account_zones_are_UNVERIFIED')
    expect(script).toContain('status": "UNVERIFIED"')
    expect(script).not.toContain('/workers/scripts/lantern/secrets')
    expect(script).not.toContain('/d1/database/')
    expect(script).not.toContain('/r2/buckets/lantern-media/objects')
    expect(httpBoundary).not.toContain('/workers/scripts/lantern/secrets')
    expect(httpBoundary).not.toContain('/d1/database/')
    expect(httpBoundary).not.toContain('/r2/buckets/lantern-media/objects')
  })

  it('inspects only the metadata-only version list and keeps GET-only, UNVERIFIED semantics', async () => {
    const script = await read('scripts/b1-cloudflare-readonly-preflight.sh')
    const cacheHelpers = await read('scripts/b1_preflight_cache.py')
    const httpBoundary = await read('scripts/b1_preflight_http.py')
    const embedded = script.split("python3 - <<'PY'")[1] ?? ''

    // Version metadata comes from the list endpoint that accepts Workers
    // Metadata Read-Only; the per-version detail endpoint is excluded because
    // it requires Workers Content Read-Only and can return module code.
    expect(embedded).toContain('/versions?per_page=100')
    expect(httpBoundary).toContain('versions\\?per_page=100')
    expect(embedded).not.toContain('versions/{version_id}')
    expect(embedded).not.toContain('versions/[A-Za-z0-9-]+')
    expect(embedded).not.toContain('include=modules')
    expect(httpBoundary).not.toContain('versions/{version_id}')
    expect(httpBoundary).not.toContain('include=modules')

    // Workers Cache is read from the documented metadata fields only.
    expect(embedded).toContain('cache_options')
    expect(embedded).toContain('cross_version_cache')
    expect(embedded).toContain('summarize_version_cache')
    expect(cacheHelpers).toContain('exports')

    // Zone checks are optional and explicitly not applicable when no zone is
    // supplied; the workers.dev-only release template does not need them.
    expect(embedded).toContain('not_applicable')
    expect(embedded).toContain('optional')
    expect(embedded).toContain('other_account_zones_are_UNVERIFIED')

    // Every request remains GET-only.
    expect(embedded).toContain('fetch_metadata_json(path, TOKEN, ACCOUNT_ID, ZONE_ID, opener=OPENER)')
    const methods = httpBoundary.match(/method="[A-Z]+"/g) ?? []
    expect(methods.length).toBeGreaterThan(0)
    expect(methods.every((method) => method === 'method="GET"')).toBe(true)

    // Unavailable metadata is never reported as NOT FOUND.
    expect(script.toUpperCase()).not.toContain('NOT FOUND')

    // No D1 content, R2 object, or secret endpoint is reachable.
    expect(embedded).not.toContain('/d1/database/')
    expect(embedded).not.toContain('/r2/buckets/lantern-media/objects')
    expect(embedded).not.toContain('/secrets')
    expect(httpBoundary).not.toContain('/d1/database/')
    expect(httpBoundary).not.toContain('/r2/buckets/lantern-media/objects')
    expect(httpBoundary).not.toContain('/secrets')
  })

  it('does not declare a direct public ingress for the key-only media Worker', async () => {
    const config = parseJsonc(await read(MEDIA_RELEASE_CONFIG))
    expect(config.workers_dev).toBe(false)
    expect(config.preview_urls).toBe(false)
    expect(config.routes).toBeUndefined()
    expect(config.route).toBeUndefined()
    expect(config.domains).toBeUndefined()
    expect(config.triggers).toBeUndefined()
  })

  it('pins the supported PyWrangler packaging and bundles the runtime SDK', async () => {
    const pyproject = await read(MEDIA_PYPROJECT)
    const pylock = await read(MEDIA_PYLOCK)
    const sdkPin = pyproject.match(/"workers-runtime-sdk==([^"]+)"/)

    expect(pyproject).toContain('name = "lantern-media-release"')
    expect(pyproject).toContain('dependencies = []')
    expect(pyproject).toContain('"workers-py==1.17.9"')
    expect(sdkPin).not.toBeNull()

    const sdkVersion = sdkPin![1]
    expect(pylock).toContain('lock-version = "1.0"')
    expect(pylock).toContain('created-by = "uv"')
    expect(pylock).toContain('name = "workers-runtime-sdk"')
    expect(pylock).toContain(`version = "${sdkVersion}"`)
    expect(pylock).toContain(`workers_runtime_sdk-${sdkVersion}-py3-none-any.whl`)
    expect(pylock).toMatch(/hashes = \{ sha256 = "[a-f0-9]{64}" \}/)
    expect(pyproject).not.toContain('disable_python_external_sdk')
    expect(pylock).not.toContain('disable_python_external_sdk')
  })

  it('keeps the PyWrangler project config equivalent to the approved production template', async () => {
    const projectSource = await read(MEDIA_PROJECT_CONFIG)
    const approved = parseJsonc(await read(MEDIA_RELEASE_CONFIG))
    const project = parseJsonc(projectSource)

    const approvedSettings: Record<string, unknown> = { ...approved }
    const projectSettings: Record<string, unknown> = { ...project }
    delete approvedSettings.main
    delete projectSettings.main
    delete approvedSettings.$schema
    delete projectSettings.$schema

    expect(Object.keys(project).sort()).toEqual(Object.keys(approved).sort())
    expect(projectSettings).toEqual(approvedSettings)
    expect(project.main).toBe('src/media_worker.py')
    expect(project.r2_buckets).toEqual(approved.r2_buckets)
    expect(JSON.stringify(project)).not.toContain('d1_databases')
    expect(JSON.stringify(project)).not.toContain('disable_python_external_sdk')

    for (const forbidden of [
      STAGING_DB_ID,
      STAGING_BUCKET,
      'lantern-staging-db',
      'lantern_staging_db',
      'lantern_staging_media',
      PRODUCTION_DB_ID,
      PRODUCTION_DB_NAME,
      'lantern_db',
      'lantern-media-rehearsal',
    ]) {
      expect(projectSource, `PyWrangler config must not contain ${forbidden}`).not.toContain(forbidden)
    }
  })
})
