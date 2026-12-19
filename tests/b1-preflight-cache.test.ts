import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const MODULE_PATH = path.resolve(process.cwd(), 'scripts/b1_preflight_cache.py')
const SCRIPT_PATH = path.resolve(process.cwd(), 'scripts/b1-cloudflare-readonly-preflight.sh')

function runPython<T>(body: string, payload: unknown): T {
  const code = `
import importlib.util, json, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("b1_preflight_cache", ${JSON.stringify(MODULE_PATH)})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
payload = json.loads(${JSON.stringify(JSON.stringify(payload))})
result = (${body})
print(json.dumps(result))
`
  const output = execFileSync('python3', ['-c', code], { encoding: 'utf8' })
  return JSON.parse(output) as T
}

interface CacheSummary {
  status: string
  disabled_verified: boolean
  effective_entrypoints: Array<{
    entrypoint: string | null
    effective_enabled: boolean | null
    source: string
    status: string
    override_enabled: boolean | null
  }>
  active_versions: Array<{ version_id: string; metadata_status: string }>
  unverified_active_versions: string[]
  reason: string
}

function summarizeCache(settingsCache: unknown, activeVersions: unknown[]) {
  return runPython<CacheSummary>(
    'module.summarize_worker_cache(payload["settings"], payload["activeVersions"])',
    { settings: settingsCache, activeVersions },
  )
}

interface VersionSummary {
  status: string
  version_id: string
  cache_options: unknown
  entrypoints: Array<{
    entrypoint: string | null
    effective_enabled: boolean | null
    source: string
    status: string
    override_enabled: boolean | null
    inherited_enabled: boolean | null
  }>
  reason?: string
  list_complete?: boolean
  pages_inspected?: number
}

function summarizeVersion(versionId: string, pageState: unknown, settingsCache: unknown) {
  return runPython<VersionSummary>(
    'module.summarize_version_cache(payload["versionId"], payload["pageState"], payload["settings"])',
    { versionId, pageState, settings: settingsCache },
  )
}

function version(versionId: string, metadata: unknown) {
  return { version_id: versionId, percentage: 100, metadata }
}

describe('B1 preflight Workers Cache evaluation', () => {
  it('reports disabled only when every active version and entrypoint is verified disabled', () => {
    const result = summarizeCache({ enabled: false }, [
      version('v1', {
        cache_options: { enabled: false },
        exports: { fetch: {}, queue: { cache: { enabled: false } } },
      }),
    ])

    expect(result.status).toBe('disabled')
    expect(result.disabled_verified).toBe(true)
    expect(result.effective_entrypoints).toEqual([
      expect.objectContaining({ entrypoint: 'fetch', effective_enabled: false, source: 'version_global', status: 'disabled' }),
      expect.objectContaining({ entrypoint: 'queue', effective_enabled: false, source: 'entrypoint_override', status: 'disabled' }),
    ])
  })

  it('evaluates every active version, not only the first', () => {
    const result = summarizeCache({ enabled: false }, [
      version('v1', { cache_options: { enabled: false }, exports: { fetch: {} } }),
      version('v2', { cache_options: { enabled: true }, exports: { fetch: {} } }),
    ])

    expect(result.status).toBe('enabled')
    expect(result.disabled_verified).toBe(false)
    expect(result.effective_entrypoints).toEqual([
      expect.objectContaining({ entrypoint: 'fetch', effective_enabled: false, source: 'version_global' }),
      expect.objectContaining({ entrypoint: 'fetch', effective_enabled: true, source: 'version_global' }),
    ])
  })

  it('stays UNVERIFIED when any active version metadata is unavailable', () => {
    const result = summarizeCache({ enabled: false }, [
      version('v1', { cache_options: { enabled: false }, exports: { fetch: {} } }),
      version('v2', null),
    ])

    expect(result.status).toBe('UNVERIFIED')
    expect(result.disabled_verified).toBe(false)
    expect(result.unverified_active_versions).toEqual(['v2'])
  })

  it('honors an explicit entrypoint override that re-enables cache over a global false', () => {
    const result = summarizeCache({ enabled: false }, [
      version('v1', {
        cache_options: { enabled: false },
        exports: {
          fetch: { cache: { enabled: true } },
          assets: {},
        },
      }),
    ])

    expect(result.status).toBe('enabled')
    expect(result.disabled_verified).toBe(false)
    expect(result.effective_entrypoints).toEqual([
      expect.objectContaining({
        entrypoint: 'fetch',
        override_enabled: true,
        effective_enabled: true,
        source: 'entrypoint_override',
        status: 'enabled',
      }),
      expect.objectContaining({
        entrypoint: 'assets',
        override_enabled: null,
        effective_enabled: false,
        source: 'version_global',
        status: 'disabled',
      }),
    ])
  })

  it('reports disabled when a global true is overridden to false for every entrypoint', () => {
    const result = summarizeCache({ enabled: true }, [
      version('v1', {
        cache_options: { enabled: true },
        exports: {
          fetch: { cache: { enabled: false } },
          queue: { cache: { enabled: false } },
        },
      }),
    ])

    expect(result.status).toBe('disabled')
    expect(result.disabled_verified).toBe(true)
  })

  it('lets version-level global cache state take precedence over worker settings', () => {
    const result = summarizeCache({ enabled: true }, [
      version('v1', { cache_options: { enabled: false }, exports: { fetch: {} } }),
    ])

    expect(result.status).toBe('disabled')
    expect(result.effective_entrypoints[0]).toEqual(expect.objectContaining({
      effective_enabled: false,
      source: 'version_global',
    }))
  })

  it('keeps malformed version-level cache metadata UNVERIFIED instead of falling back to worker settings', () => {
    const result = summarizeCache({ enabled: false }, [
      version('v1', { cache_options: { enabled: 'false' }, exports: { fetch: {} } }),
    ])

    expect(result.status).toBe('UNVERIFIED')
    expect(result.disabled_verified).toBe(false)
    expect(result.effective_entrypoints).toEqual([
      expect.objectContaining({
        effective_enabled: null,
        source: 'version_global_invalid',
        status: 'UNVERIFIED',
      }),
    ])
  })

  it('keeps malformed entrypoint overrides UNVERIFIED instead of inheriting a global false', () => {
    const result = summarizeCache({ enabled: false }, [
      version('v1', {
        cache_options: { enabled: false },
        exports: { fetch: { cache: { enabled: 'false' } } },
      }),
    ])

    expect(result.status).toBe('UNVERIFIED')
    expect(result.disabled_verified).toBe(false)
    expect(result.effective_entrypoints).toEqual([
      expect.objectContaining({
        override_enabled: null,
        effective_enabled: null,
        source: 'entrypoint_override_invalid',
        status: 'UNVERIFIED',
      }),
    ])
  })

  it('keeps malformed worker settings UNVERIFIED when the version has no cache setting', () => {
    const result = summarizeCache({ enabled: 'false' }, [
      version('v1', { exports: { fetch: {} } }),
    ])

    expect(result.status).toBe('UNVERIFIED')
    expect(result.disabled_verified).toBe(false)
    expect(result.effective_entrypoints[0]).toEqual(expect.objectContaining({
      effective_enabled: null,
      source: 'worker_settings_invalid',
      status: 'UNVERIFIED',
    }))
  })

  it('keeps non-dictionary export values UNVERIFIED instead of inheriting a global false', () => {
    const dictValue = summarizeCache({ enabled: false }, [
      version('v1', {
        cache_options: { enabled: false },
        exports: { fetch: 'not-an-object' },
      }),
    ])
    expect(dictValue.status).toBe('UNVERIFIED')
    expect(dictValue.disabled_verified).toBe(false)
    expect(dictValue.effective_entrypoints).toEqual([
      expect.objectContaining({
        entrypoint: 'fetch',
        effective_enabled: null,
        source: 'entrypoint_override_invalid',
        status: 'UNVERIFIED',
      }),
    ])

    const listValue = summarizeCache({ enabled: false }, [
      version('v1', {
        cache_options: { enabled: false },
        exports: ['not-an-object'],
      }),
    ])
    expect(listValue.status).toBe('UNVERIFIED')
    expect(listValue.disabled_verified).toBe(false)
    expect(listValue.effective_entrypoints).toEqual([
      expect.objectContaining({
        entrypoint: null,
        effective_enabled: null,
        source: 'entrypoint_override_invalid',
        status: 'UNVERIFIED',
      }),
    ])
  })

  it('keeps a scalar exports container UNVERIFIED instead of falling back to the global setting', () => {
    const result = summarizeCache({ enabled: false }, [
      version('v1', {
        cache_options: { enabled: false },
        exports: 'not-an-object',
      }),
    ])

    expect(result.status).toBe('UNVERIFIED')
    expect(result.disabled_verified).toBe(false)
    expect(result.effective_entrypoints).toEqual([
      expect.objectContaining({
        entrypoint: null,
        effective_enabled: null,
        source: 'entrypoint_override_invalid',
        status: 'UNVERIFIED',
      }),
    ])
  })

  it('treats conflicting cache and cache_options fields as UNVERIFIED but accepts equivalent aliases', () => {
    const conflicting = summarizeCache({ enabled: false }, [
      version('v1', {
        cache_options: { enabled: false },
        exports: {
          fetch: {
            cache: { enabled: false },
            cache_options: { enabled: true },
          },
        },
      }),
    ])
    expect(conflicting.status).toBe('UNVERIFIED')
    expect(conflicting.disabled_verified).toBe(false)
    expect(conflicting.effective_entrypoints).toEqual([
      expect.objectContaining({
        entrypoint: 'fetch',
        effective_enabled: null,
        source: 'entrypoint_override_invalid',
        status: 'UNVERIFIED',
      }),
    ])

    const crossVersionConflict = summarizeCache({ enabled: false }, [
      version('v1', {
        cache_options: { enabled: false },
        exports: {
          fetch: {
            cache: { enabled: false, cross_version_cache: false },
            cache_options: { enabled: false, cross_version_cache: true },
          },
        },
      }),
    ])
    expect(crossVersionConflict.status).toBe('UNVERIFIED')

    const equivalent = summarizeCache({ enabled: false }, [
      version('v1', {
        cache_options: { enabled: false },
        exports: {
          fetch: {
            cache: { enabled: false },
            cache_options: { enabled: false },
          },
        },
      }),
    ])
    expect(equivalent.status).toBe('disabled')
    expect(equivalent.disabled_verified).toBe(true)
    expect(equivalent.effective_entrypoints[0]).toEqual(expect.objectContaining({
      effective_enabled: false,
      source: 'entrypoint_override',
      status: 'disabled',
    }))
  })

  it('does not infer disabled or enabled when cache metadata is absent', () => {
    const missingGlobal = summarizeCache(null, [
      version('v1', { exports: { fetch: {} } }),
    ])
    expect(missingGlobal.status).toBe('UNVERIFIED')
    expect(missingGlobal.disabled_verified).toBe(false)

    const noActiveVersions = summarizeCache({ enabled: false }, [])
    expect(noActiveVersions.status).toBe('UNVERIFIED')
    expect(noActiveVersions.disabled_verified).toBe(false)
  })

  it('inherits sanitized worker-settings cache metadata in per-version summaries', () => {
    const pageState = {
      index: {
        v1: { id: 'v1', exports: { fetch: {}, assets: {} } },
        v2: { id: 'v2', cache_options: { enabled: true }, exports: { fetch: {} } },
      },
      complete: true,
      pages_inspected: 1,
    }

    const inheritedDisabled = summarizeVersion('v1', pageState, { enabled: false })
    expect(inheritedDisabled.status).toBe('verified_from_metadata_list')
    expect(inheritedDisabled.cache_options).toBeNull()
    expect(inheritedDisabled.entrypoints).toEqual([
      expect.objectContaining({
        entrypoint: 'fetch',
        effective_enabled: false,
        inherited_enabled: false,
        source: 'worker_settings',
        status: 'disabled',
      }),
      expect.objectContaining({
        entrypoint: 'assets',
        effective_enabled: false,
        inherited_enabled: false,
        source: 'worker_settings',
        status: 'disabled',
      }),
    ])

    const inheritedEnabled = summarizeVersion('v1', pageState, { enabled: true })
    expect(inheritedEnabled.entrypoints.every((entry) => entry.effective_enabled === true)).toBe(true)
    expect(inheritedEnabled.entrypoints.every((entry) => entry.source === 'worker_settings')).toBe(true)

    const versionOverride = summarizeVersion('v2', pageState, { enabled: false })
    expect(versionOverride.entrypoints[0]).toEqual(expect.objectContaining({
      effective_enabled: true,
      inherited_enabled: true,
      source: 'version_global',
      status: 'enabled',
    }))
  })

  it('keeps malformed per-version or worker-settings cache metadata UNVERIFIED in version summaries', () => {
    const malformedSettings = summarizeVersion('v1', {
      index: { v1: { id: 'v1', exports: { fetch: {} } } },
      complete: true,
      pages_inspected: 1,
    }, { enabled: 'false' })
    expect(malformedSettings.entrypoints[0]).toEqual(expect.objectContaining({
      effective_enabled: null,
      source: 'worker_settings_invalid',
      status: 'UNVERIFIED',
    }))

    const malformedVersion = summarizeVersion('v1', {
      index: { v1: { id: 'v1', cache_options: { enabled: 'false' }, exports: { fetch: {} } } },
      complete: true,
      pages_inspected: 1,
    }, { enabled: false })
    expect(malformedVersion.entrypoints[0]).toEqual(expect.objectContaining({
      effective_enabled: null,
      source: 'version_global_invalid',
      status: 'UNVERIFIED',
    }))
  })

  it('keeps versions missing from the metadata-only page index UNVERIFIED', () => {
    const missing = summarizeVersion('v-missing', { index: {}, complete: false, pages_inspected: 20 }, { enabled: false })
    expect(missing.status).toBe('UNVERIFIED')
    expect(missing.reason).toMatch(/not present in the retrieved metadata-only version list pages/)
    expect(missing.list_complete).toBe(false)
    expect(missing.pages_inspected).toBe(20)
  })
})

describe('B1 preflight binding verification', () => {

  function checkProductionWriteFlag(bindings: unknown) {
    return runPython<{ status: string; binding_types: string[] }>(
      'module.production_write_flag_status(payload, "LANTERN_ENABLE_PRODUCTION_WRITES")',
      bindings,
    )
  }

  it('detects the production write flag by name without reading its value', () => {
    expect(checkProductionWriteFlag([]).status).toBe('absent_from_worker_settings_metadata')
    expect(checkProductionWriteFlag([
      { name: 'LANTERN_ENABLE_PRODUCTION_WRITES', type: 'plain_text' },
    ])).toEqual({
      status: 'present_in_worker_settings_metadata',
      binding_types: ['plain_text'],
    })
    expect(checkProductionWriteFlag([
      { name: 'LANTERN_ENABLE_PRODUCTION_WRITES', type: 'secret_text' },
    ])).toEqual({
      status: 'present_in_worker_settings_metadata',
      binding_types: ['secret_text'],
    })
  })

  it('keeps incomplete or malformed Worker settings metadata UNVERIFIED', () => {
    expect(checkProductionWriteFlag(null).status).toBe('UNVERIFIED')
    expect(checkProductionWriteFlag([{}]).status).toBe('UNVERIFIED')
    expect(checkProductionWriteFlag([null]).status).toBe('UNVERIFIED')
  })
  const EXPECTED_D1_ID = 'bf50e1be-81d7-4cd1-b082-8aa03a784860'

  function checkD1(bindings: unknown) {
    return runPython<{
      status: string
      identifier_matches_other_name: boolean
    }>('module.binding_status(payload["bindings"], "d1", "lantern_db", ["database_id", "id"], payload["id"])', {
      bindings,
      id: EXPECTED_D1_ID,
    })
  }

  it('verifies only the exact binding name and expected database identifier', () => {
    expect(checkD1([{ name: 'lantern_db', type: 'd1', database_id: EXPECTED_D1_ID }]).status).toBe('verified')
  })

  it('reports mismatches for a wrong database identifier under the expected name', () => {
    expect(checkD1([{ name: 'lantern_db', type: 'd1', database_id: 'wrong-database-id' }]).status).toBe('mismatch')
  })

  it('reports mismatches for the expected database identifier under a different name', () => {
    const result = checkD1([{ name: 'other_db', type: 'd1', database_id: EXPECTED_D1_ID }])
    expect(result.status).toBe('mismatch')
    expect(result.identifier_matches_other_name).toBe(true)
  })

  it('distinguishes an absent binding from missing metadata', () => {
    expect(checkD1([]).status).toBe('absent')
    expect(checkD1(null).status).toBe('UNVERIFIED')
  })

  it('requires the exact R2 binding name and expected bucket', () => {
    const check = (bindings: unknown) => runPython<{ status: string }>(
      'module.binding_status(payload["bindings"], "r2_bucket", "lantern_media", ["bucket_name"], "lantern-media")',
      { bindings },
    )

    expect(check([{ name: 'lantern_media', type: 'r2_bucket', bucket_name: 'lantern-media' }]).status).toBe('verified')
    expect(check([{ name: 'lantern_media', type: 'r2_bucket', bucket_name: 'other-bucket' }]).status).toBe('mismatch')
    expect(check([{ name: 'other_binding', type: 'r2_bucket', bucket_name: 'lantern-media' }]).status).toBe('mismatch')
    expect(check([]).status).toBe('absent')
  })

  it('never upgrades a mismatch when aggregating worker statuses', () => {
    const aggregate = (statuses: string[]) => runPython<string>(
      'module.summarize_binding_statuses(payload)',
      statuses,
    )

    expect(aggregate(['verified', 'verified'])).toBe('verified')
    expect(aggregate(['verified', 'mismatch'])).toBe('mismatch')
    expect(aggregate(['verified', 'absent'])).toBe('absent')
    expect(aggregate(['verified', 'UNVERIFIED'])).toBe('UNVERIFIED')
    expect(aggregate([])).toBe('UNVERIFIED')
  })
})

interface R2PublicAccessResult {
  status: string
  verified: boolean
  managed_enabled: boolean | null
  custom_domains: Array<{ domain: string; enabled: boolean }>
  custom_domains_complete: boolean
}

function checkR2PublicAccess(
  managedCheck: unknown,
  managedResult: unknown,
  customCheck: unknown,
  customResult: unknown,
) {
  return runPython<R2PublicAccessResult>(
    'module.r2_public_access_status(payload["managedCheck"], payload["managedResult"], payload["customCheck"], payload["customResult"])',
    { managedCheck, managedResult, customCheck, customResult },
  )
}

function checkBindingsMetadataComplete(settingsOk: unknown, bindings: unknown) {
  return runPython<boolean>(
    'module.is_bindings_metadata_complete(payload["settingsOk"], payload["bindings"])',
    { settingsOk, bindings },
  )
}

function completeBindingsOrNone(metadataComplete: unknown, bindings: unknown) {
  return runPython<unknown>(
    'module.complete_bindings_or_none(payload["metadataComplete"], payload["bindings"])',
    { metadataComplete, bindings },
  )
}

describe('B1 preflight R2 public access evaluation', () => {
  const ok = { http_status: 200, ok: true }

  it('reports no public access only when managed and custom-domain metadata are complete and disabled', () => {
    expect(checkR2PublicAccess(
      ok,
      { enabled: false, domain: 'lantern-media.example.workers.dev' },
      ok,
      { domains: [] },
    )).toEqual({
      status: 'no_public_access_enabled',
      verified: true,
      managed_enabled: false,
      custom_domains: [],
      custom_domains_complete: true,
    })

    const disabledCustom = checkR2PublicAccess(
      ok,
      { enabled: false, domain: 'lantern-media.example.workers.dev' },
      ok,
      {
        domains: [
          { domain: 'media.lantern.example', enabled: false, secret: 'do-not-copy' },
          { domain: 'alt.lantern.example', enabled: false },
        ],
      },
    )
    expect(disabledCustom.status).toBe('no_public_access_enabled')
    expect(disabledCustom.custom_domains).toEqual([
      { domain: 'media.lantern.example', enabled: false },
      { domain: 'alt.lantern.example', enabled: false },
    ])
  })

  it('reports enabled public access when managed r2.dev or any custom domain is enabled', () => {
    expect(checkR2PublicAccess(
      ok,
      { enabled: true, domain: 'lantern-media.example.workers.dev' },
      ok,
      { domains: [] },
    ).status).toBe('public_access_enabled')

    expect(checkR2PublicAccess(
      ok,
      { enabled: false, domain: 'lantern-media.example.workers.dev' },
      ok,
      { domains: [{ domain: 'media.lantern.example', enabled: true }] },
    ).status).toBe('public_access_enabled')
  })

  it('stays UNVERIFIED when the custom-domain response lacks an actual domains array', () => {
    const managed = { enabled: false, domain: 'lantern-media.example.workers.dev' }
    for (const customResult of [
      null,
      {},
      { domains: null },
      { domains: {} },
      { domains: 'empty' },
      [{ domain: 'media.lantern.example', enabled: false }],
    ]) {
      const result = checkR2PublicAccess(ok, managed, ok, customResult)
      expect(result.status, JSON.stringify(customResult)).toBe('UNVERIFIED')
      expect(result.verified, JSON.stringify(customResult)).toBe(false)
      expect(result.custom_domains_complete).toBe(false)
    }
  })

  it('stays UNVERIFIED when any custom-domain entry is malformed or incomplete', () => {
    const managed = { enabled: false, domain: 'lantern-media.example.workers.dev' }
    for (const customResult of [
      { domains: [null] },
      { domains: ['media.lantern.example'] },
      { domains: [{}] },
      { domains: [{ domain: 'media.lantern.example' }] },
      { domains: [{ enabled: false }] },
      { domains: [{ domain: '', enabled: false }] },
      { domains: [{ domain: '   ', enabled: false }] },
      { domains: [{ domain: 123, enabled: false }] },
      { domains: [{ domain: 'media.lantern.example', enabled: 'false' }] },
      { domains: [{ domain: 'media.lantern.example', enabled: 0 }] },
      { domains: [
        { domain: 'media.lantern.example', enabled: false },
        { domain: 'broken.lantern.example' },
      ] },
    ]) {
      const result = checkR2PublicAccess(ok, managed, ok, customResult)
      expect(result.status, JSON.stringify(customResult)).toBe('UNVERIFIED')
      expect(result.custom_domains_complete).toBe(false)
    }
  })

  it('stays UNVERIFIED when either managed or custom-domain request or metadata is incomplete', () => {
    const managed = { enabled: false, domain: 'lantern-media.example.workers.dev' }
    const custom = { domains: [] }
    const failed = { http_status: 403, ok: false, cloudflare_error_codes: [10000] }

    for (const [managedCheck, managedResult, customCheck, customResult] of [
      [failed, managed, ok, custom],
      [ok, null, ok, custom],
      [ok, {}, ok, custom],
      [ok, { enabled: 'false' }, ok, custom],
      [ok, { enabled: 0 }, ok, custom],
      [ok, managed, failed, custom],
      [ok, managed, ok, null],
      [ok, managed, ok, {}],
    ] as Array<[unknown, unknown, unknown, unknown]>) {
      const result = checkR2PublicAccess(managedCheck, managedResult, customCheck, customResult)
      expect(result.status).toBe('UNVERIFIED')
      expect(result.verified).toBe(false)
    }
  })
})

describe('B1 preflight binding metadata completeness', () => {
  it('accepts only complete binding lists with non-empty string names and types', () => {
    expect(checkBindingsMetadataComplete(true, [])).toBe(true)
    expect(checkBindingsMetadataComplete(true, [
      { name: 'lantern_db', type: 'd1', database_id: 'id' },
      { name: 'lantern_media', type: 'r2_bucket', bucket_name: 'lantern-media' },
      { name: 'LANTERN_MEDIA_ORIGIN', type: 'service', service: 'lantern-media' },
    ])).toBe(true)
  })

  it('marks failed settings reads, malformed lists, and malformed entries incomplete', () => {
    for (const [settingsOk, bindings] of [
      [false, []],
      [null, []],
      [1, []],
      [true, null],
      [true, {}],
      [true, 'bindings'],
      [true, ['lantern_db']],
      [true, [null]],
      [true, [{}]],
      [true, [{ name: 'lantern_db' }]],
      [true, [{ type: 'd1' }]],
      [true, [{ name: '', type: 'd1' }]],
      [true, [{ name: '   ', type: 'd1' }]],
      [true, [{ name: 'lantern_db', type: '   ' }]],
      [true, [{ name: 1, type: 'd1' }]],
      [true, [{ name: 'lantern_db', type: 1 }]],
      [true, [{ name: 'lantern_db', type: 'd1' }, null]],
    ] as Array<[unknown, unknown]>) {
      expect(checkBindingsMetadataComplete(settingsOk, bindings), JSON.stringify([settingsOk, bindings])).toBe(false)
    }
  })

  it('exposes bindings to binding verification only when metadata is complete', () => {
    const bindings = [{ name: 'lantern_db', type: 'd1', database_id: 'id' }]
    expect(completeBindingsOrNone(true, bindings)).toEqual(bindings)
    expect(completeBindingsOrNone(true, [])).toEqual([])
    expect(completeBindingsOrNone(false, bindings)).toBeNull()
    expect(completeBindingsOrNone(null, bindings)).toBeNull()
    expect(completeBindingsOrNone(1, bindings)).toBeNull()
    expect(completeBindingsOrNone(true, null)).toBeNull()
    expect(completeBindingsOrNone(true, {})).toBeNull()
  })
})

describe('B1 preflight script structure', () => {
  it('imports the shared evaluator and keeps the GET-only metadata allowlist', () => {
    const script = readFileSync(SCRIPT_PATH, 'utf8')
    const httpBoundary = readFileSync(path.resolve(process.cwd(), 'scripts/b1_preflight_http.py'), 'utf8')
    expect(script).toContain('from b1_preflight_http import')
    expect(script).toContain('from b1_preflight_cache import')
    expect(script).toContain('summarize_worker_cache(')
    expect(script).toContain('summarize_version_cache(')
    const settingsIndex = script.indexOf('safe_cache_options_value = safe_cache_options(')
    const versionDetailsIndex = script.indexOf('version_details = [')
    expect(settingsIndex).toBeGreaterThan(-1)
    expect(versionDetailsIndex).toBeGreaterThan(settingsIndex)
    expect(script).toContain('summarize_version_cache(version_id, version_page_state, safe_cache_options_value)')
    expect(script).toContain('summarize_version_cache(\n            historic_rollback_id,')
    expect(script).toContain('binding_status(')
    expect(script).toContain('summarize_binding_statuses(')
    expect(script).toContain('production_write_flag_status(')
    expect(script).toContain('r2_public_access_status(')
    expect(script).toContain('is_bindings_metadata_complete(')
    expect((script.match(/complete_bindings_or_none\(/g) ?? []).length).toBeGreaterThanOrEqual(3)
    expect(script).toContain('"configured_value_requested": False')
    expect(script).not.toContain('verified_from_worker_settings')
    expect(script).not.toContain('/d1/database/')
    expect(script).not.toContain('/r2/buckets/lantern-media/objects')
    expect(script).not.toContain('/secrets')
    expect(httpBoundary).not.toContain('/d1/database/')
    expect(httpBoundary).not.toContain('/r2/buckets/lantern-media/objects')
    expect(httpBoundary).not.toContain('/secrets')

    const embedded = script.split("python3 - <<'PY'")[1].split('\nPY')[0]
    const methods = httpBoundary.match(/method="[A-Z]+"/g) ?? []
    expect(methods.length).toBeGreaterThan(0)
    expect(methods.every((method) => method === 'method="GET"')).toBe(true)
    expect(embedded).toContain('fetch_metadata_json(path, TOKEN, ACCOUNT_ID, ZONE_ID, opener=OPENER)')

    execFileSync('python3', ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'], {
      input: embedded,
      encoding: 'utf8',
    })
  })
})
