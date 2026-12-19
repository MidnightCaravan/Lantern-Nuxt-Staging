import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runReleasePreflight } from '../scripts/release-preflight.mjs'
import { TEST_OTHER_COMMIT, createReleaseControlFixture, writeJson } from './helpers/release-fixtures'

interface PreflightFixture {
  root: string
  sourceCommit: string
  cleanup: () => void
}

let fixture: PreflightFixture | undefined

afterEach(() => {
  fixture?.cleanup()
  fixture = undefined
})

function useFixture(options: Parameters<typeof createReleaseControlFixture>[0] = {}) {
  const created = createReleaseControlFixture(options)
  fixture = { root: created.root, sourceCommit: created.sourceCommit, cleanup: created.cleanup }
  return created
}

describe('release preflight', () => {
  it('passes with matching single-owner gates, source identity, and artifact identity', async () => {
    useFixture()
    expect(await runReleasePreflight({ root: fixture!.root })).toEqual([])
  })

  it('fails when an authoritative control file has uncommitted changes', async () => {
    useFixture()
    writeFileSync(path.join(fixture!.root, 'docs/release-signoff.json'), '{"changed":true}\n')
    const problems = await runReleasePreflight({ root: fixture!.root })
    expect(problems.some((item: string) => item.includes('docs/release-signoff.json has uncommitted changes'))).toBe(true)
  })

  it('fails when the artifact is modified after a successful preflight', async () => {
    useFixture()
    expect(await runReleasePreflight({ root: fixture!.root })).toEqual([])

    writeFileSync(path.join(fixture!.root, '.output', 'public', 'index.txt'), 'stale or modified\n')
    const problems = await runReleasePreflight({ root: fixture!.root })
    expect(problems.some((item: string) => item.includes('recomputed hash'))).toBe(true)
  })

  it('fails when a manually reviewed manifest copy disagrees with the artifact', async () => {
    const created = useFixture()
    const reviewedPath = path.join(created.root, 'docs/release-artifact.json')
    const reviewed = { ...created.manifest, buildId: 'different-build' }
    writeJson(reviewedPath, reviewed)

    const problems = await runReleasePreflight({
      root: created.root,
      controlManifestPath: 'docs/release-artifact.json',
    })
    expect(problems.some((item: string) => item.includes('manually reviewed manifest and deployed artifact manifest do not match'))).toBe(true)
  })

  it('fails when an artifact manifest introduces a tag/sourceRef', async () => {
    const created = useFixture()
    const manifestPath = path.join(created.root, '.output', 'release-manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    writeJson(manifestPath, { ...manifest, sourceRef: 'refs/tags/v1' })
    const problems = await runReleasePreflight({ root: created.root })
    expect(problems.some((item: string) => item.includes('sourceRef is not permitted'))).toBe(true)
  })

  it('fails for a wrong approved source SHA', async () => {
    const created = useFixture()
    const statePath = path.join(created.root, 'docs/release-gates.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    state.sourceCommit = TEST_OTHER_COMMIT
    writeJson(statePath, state)

    const problems = await runReleasePreflight({ root: created.root })
    expect(problems.some((item: string) => item.includes('does not match pinned release commit'))).toBe(true)
    expect(problems.some((item: string) => item.includes('does not match approved sourceCommit'))).toBe(true)
  })

  it('fails when production writes are enabled in the release config', async () => {
    useFixture()
    const configPath = path.join(fixture!.root, 'wrangler.release.jsonc')
    const source = readFileSync(configPath, 'utf8')
    writeFileSync(configPath, source.replace(
      '"LANTERN_PUBLIC_READ_DATABASE": "production"',
      '"LANTERN_PUBLIC_READ_DATABASE": "production",\n    "LANTERN_ENABLE_PRODUCTION_WRITES": "1"',
    ))
    const problems = await runReleasePreflight({ root: fixture!.root })
    expect(problems.some((item: string) => item.includes('LANTERN_ENABLE_PRODUCTION_WRITES'))).toBe(true)
  })

  it('fails when the artifact directory is missing', async () => {
    useFixture()
    rmSync(path.join(fixture!.root, '.output'), { recursive: true, force: true })
    expect(existsSync(path.join(fixture!.root, '.output'))).toBe(false)
    const problems = await runReleasePreflight({ root: fixture!.root })
    expect(problems.some((item: string) => item.includes('artifact manifest: file is missing'))).toBe(true)
  })

  it('fails when the artifact manifest is missing from an existing directory', async () => {
    useFixture()
    rmSync(path.join(fixture!.root, '.output', 'release-manifest.json'), { force: true })
    expect(existsSync(path.join(fixture!.root, '.output'))).toBe(true)
    const problems = await runReleasePreflight({ root: fixture!.root })
    expect(problems.some((item: string) => item.includes('artifact manifest: file is missing'))).toBe(true)
  })

  it('fails when a different artifact directory is supplied to preflight', async () => {
    useFixture()
    const problems = await runReleasePreflight({ root: fixture!.root, artifactDirectory: '.verified-output' })
    expect(problems.some((item: string) => item.includes('artifact manifest: file is missing'))).toBe(true)
  })

  it('rejects symlinked or non-regular production and media configs during hash checks', async () => {
    for (const [configName, label] of [
      ['wrangler.release.jsonc', 'production config'],
      ['wrangler.media-release.jsonc', 'media config'],
    ]) {
      for (const variant of ['symlink', 'directory'] as const) {
        useFixture()
        const configPath = path.join(fixture!.root, configName)
        if (variant === 'symlink') {
          const targetPath = path.join(fixture!.root, 'docs', `approved-${configName}`)
          writeFileSync(targetPath, readFileSync(configPath))
          rmSync(configPath)
          symlinkSync(targetPath, configPath)
        } else {
          rmSync(configPath)
          mkdirSync(configPath)
        }

        const problems = await runReleasePreflight({ root: fixture!.root })
        const combined = problems.join('\n')
        expect(combined).toContain(`${label}: ${configName}`)
        expect(combined).toMatch(
          variant === 'symlink' ? /must be a regular file, not a symbolic link/ : /must be a regular file/,
        )
        if (variant === 'symlink') {
          expect(combined).toMatch(/current configuration file could not be hashed.*symbolic link/)
        }
        fixture?.cleanup()
        fixture = undefined
      }
    }
  })

  it('rejects symlinked or non-regular release state, sign-off, and artifact manifests', async () => {
    for (const [relativePath, label] of [
      ['docs/release-gates.json', 'release state'],
      ['docs/release-signoff.json', 'release sign-off'],
      ['.output/release-manifest.json', 'artifact manifest'],
    ] as const) {
      for (const variant of ['symlink', 'directory'] as const) {
        const created = useFixture()
        try {
          const target = path.join(created.root, relativePath)
          if (variant === 'symlink') {
            const targetCopy = path.join(created.root, 'docs', `target-${path.basename(relativePath)}`)
            writeFileSync(targetCopy, readFileSync(target))
            rmSync(target)
            symlinkSync(targetCopy, target)
          } else {
            rmSync(target)
            mkdirSync(target)
          }

          const problems = await runReleasePreflight({ root: created.root })
          const combined = problems.join('\n')
          expect(combined, `${label} ${variant}`).toContain(`${label}:`)
          expect(combined, `${label} ${variant}`).toMatch(
            variant === 'symlink' ? /must be a regular file, not a symbolic link/ : /must be a regular file/,
          )
        } finally {
          created.cleanup()
          fixture = undefined
        }
      }
    }
  })

  it('rejects directory, symlinked, absolute, and escaping manually reviewed manifests', async () => {
    const created = useFixture()
    const outside = mkdtempSync(path.join(tmpdir(), 'lantern-preflight-outside-'))
    try {
      writeJson(path.join(outside, 'reviewed.json'), created.manifest)

      const directory = await runReleasePreflight({ root: created.root, controlManifestPath: 'docs' })
      expect(directory.join('\n')).toContain('manually reviewed manifest: must be a regular file')

      const absolute = await runReleasePreflight({
        root: created.root,
        controlManifestPath: path.join(outside, 'reviewed.json'),
      })
      expect(absolute.join('\n')).toContain('manually reviewed manifest: path must be repository-relative')

      const escaping = await runReleasePreflight({
        root: created.root,
        controlManifestPath: path.relative(created.root, path.join(outside, 'reviewed.json')),
      })
      expect(escaping.join('\n')).toContain('manually reviewed manifest: path escapes the repository')

      const target = path.join(created.root, 'docs', 'reviewed-target.json')
      writeJson(target, created.manifest)
      symlinkSync(target, path.join(created.root, 'docs', 'reviewed-link.json'))
      const linked = await runReleasePreflight({
        root: created.root,
        controlManifestPath: 'docs/reviewed-link.json',
      })
      expect(linked.join('\n')).toContain('manually reviewed manifest: must be a regular file, not a symbolic link')
    } finally {
      created.cleanup()
      fixture = undefined
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('fails when the approved A1 media Worker config is missing', async () => {
    useFixture()
    rmSync(path.join(fixture!.root, 'wrangler.media-release.jsonc'), { force: true })
    const problems = await runReleasePreflight({ root: fixture!.root })
    expect(problems.some((item: string) => item.includes('media config: wrangler.media-release.jsonc is missing'))).toBe(true)
  })

  it('fails when the single-owner sign-off is absent', async () => {
    useFixture({ withSignoff: false })
    const problems = await runReleasePreflight({ root: fixture!.root })
    expect(problems.some((item: string) => item.includes('no release sign-off file was provided'))).toBe(true)
    expect(problems.some((item: string) => item.includes('control file: docs/release-signoff.json is missing'))).toBe(false)
  })

  it('fails when a release gate is not passing', async () => {
    useFixture({ gatePass: false })
    const problems = await runReleasePreflight({ root: fixture!.root })
    expect(problems.some((item: string) => item.startsWith('G1:'))).toBe(true)
  })
})
