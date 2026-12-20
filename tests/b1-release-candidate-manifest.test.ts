import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PHASE_A_SIGNOFF_COMMIT,
  assessReleaseReadiness,
  isDeploymentCriticalPath,
  isReleaseAffectingPath,
  isReleaseControlCriticalPath,
  isRuntimeAffectingPath,
  buildManifest,
  writeManifest,
} from '../scripts/b1-release-candidate-manifest.mjs'
import { RELEASE_GATE_COMMIT_BEHAVIOR } from '../scripts/release-gate-core.mjs'
import { buildRelease } from '../scripts/release-build.mjs'
import {
  APPROVED_A1_MEDIA_CONFIG,
  APPROVED_A1_RELEASE_CONFIG,
  createReadyState,
  createSingleOwnerSignoff,
  createTempGitRepo,
  git,
  writeJson,
  type TempGitRepo,
  createReleaseManifest,
} from './helpers/release-fixtures'

const fixtureCleanups: Array<() => void> = []

afterEach(() => {
  while (fixtureCleanups.length) fixtureCleanups.pop()!()
})

function createManifestRepo(): TempGitRepo {
  const repo = createTempGitRepo()
  fixtureCleanups.push(repo.cleanup)
  return repo
}

function commitReleaseControls(
  repo: TempGitRepo,
  options: { sourceCommit?: string; gatePass?: boolean; withSignoff?: boolean } = {},
) {
  const sourceCommit = options.sourceCommit ?? repo.sourceCommit
  writeJson(path.join(repo.root, 'docs/release-gates.json'), createReadyState(sourceCommit, options.gatePass !== false))
  if (options.withSignoff !== false) {
    writeJson(path.join(repo.root, 'docs/release-signoff.json'), createSingleOwnerSignoff(sourceCommit))
  }
  git(repo.root, ['add', '-A'])
  git(repo.root, ['commit', '-q', '-m', 'record release controls'])
}

function createCandidateArtifact(root: string, sourceCommit: string) {
  mkdirSync(path.join(root, '.output', 'public'), { recursive: true })
  mkdirSync(path.join(root, '.output', 'server'), { recursive: true })
  writeFileSync(path.join(root, '.output', 'public', 'index.txt'), 'approved artifact\n')
  writeFileSync(path.join(root, '.output', 'server', 'index.mjs'), 'export default {}\n')
  const manifest = createReleaseManifest(root, sourceCommit)
  writeFileSync(
    path.join(root, '.output', 'release-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )
  return manifest
}

function createReadyControlRepo() {
  const repo = createManifestRepo()
  const sourceCommit = repo.sourceCommit
  createCandidateArtifact(repo.root, sourceCommit)
  commitReleaseControls(repo, { sourceCommit })
  const controlCommit = git(repo.root, ['rev-parse', 'HEAD'])
  return { repo, sourceCommit, controlCommit }
}

const BASE_SOURCE_COMMIT = '1111111111111111111111111111111111111111'
const BASE_CONTROL_COMMIT = '2222222222222222222222222222222222222222'

const releaseControlClassifierPaths = [
  '.github/workflows/verify.yml',
  'vitest.config.ts',
  'scripts/parity-coverage.mjs',
  'scripts/release-build.mjs',
  'scripts/release-provenance.mjs',
  'scripts/release-preflight.mjs',
  'scripts/release-gate.mjs',
  'scripts/release-gate-core.mjs',
  'scripts/b1-release-candidate-manifest.mjs',
  'scripts/b1-cloudflare-readonly-preflight.sh',
  'scripts/b1_preflight_http.py',
  'scripts/b1_preflight_cache.py',
  'scripts/b1_preflight_report_storage.py',
]

const baseAssessmentInput = {
  head: BASE_CONTROL_COMMIT,
  controlCommit: BASE_CONTROL_COMMIT,
  worktreeFiles: [],
  releaseState: {
    approvalModel: 'single-owner',
    sourceCommit: BASE_SOURCE_COMMIT,
    gates: Object.fromEntries(['G0', 'G1', 'G2', 'G3'].map((id) => [id, { title: id, pass: true, evidence: 'fixture release evidence' }])),
    blockers: Object.fromEntries(['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7'].map((id) => [id, { title: id, closed: true, evidence: 'fixture release evidence' }])),
  },
  signoff: createSingleOwnerSignoff(BASE_SOURCE_COMMIT),
  artifact: {
    path: '.output/release-manifest.json',
    present: true,
    sourceCommit: BASE_SOURCE_COMMIT,
    integrityVerified: true,
    integrityProblems: [],
  },
  committedChanges: [],
  sourceCommitExists: true,
  sourceCommitIsAncestor: true,
  sourceHistoryInspectionVerified: true,
}

describe('B1 release candidate manifest assessment', () => {

  it('classifies application routes and server handlers as runtime changes', () => {
    const runtimeFiles = [
      'server/routes/media/[...key].get.ts',
      'server/api/dashboard/works/[id]/delete.post.ts',
      'server/api/staging-media.get.ts',
      'server/utils/lantern-auth.ts',
      'app/middleware/auth.ts',
      'app/pages/login.vue',
      'lantern-media-release/src/media_worker.py',
      'wrangler.release.jsonc',
      'package.json',
    ]
    for (const file of runtimeFiles) expect(isRuntimeAffectingPath(file), file).toBe(true)
    expect(isRuntimeAffectingPath('docs/MEDIA_PRIVACY_AND_CACHE_INVALIDATION.md')).toBe(false)
    expect(isRuntimeAffectingPath('tests/media-serving.test.ts')).toBe(false)
    expect(isRuntimeAffectingPath('public/css/lantern.css')).toBe(true)
    expect(isRuntimeAffectingPath('lantern-media-release/wrangler.jsonc')).toBe(true)
    expect(isRuntimeAffectingPath('lantern-media-release/pyproject.toml')).toBe(true)
    expect(isDeploymentCriticalPath('wrangler.release.jsonc')).toBe(true)
    expect(isDeploymentCriticalPath('wrangler.media-release.jsonc')).toBe(true)
    expect(isDeploymentCriticalPath('lantern-media-release/wrangler.jsonc')).toBe(true)
    expect(isDeploymentCriticalPath('lantern-media-release/pyproject.toml')).toBe(true)
    expect(isDeploymentCriticalPath('lantern-media-release/pylock.toml')).toBe(true)
    expect(isDeploymentCriticalPath('migrations/0004_video_upload.sql')).toBe(true)
    for (const file of releaseControlClassifierPaths) {
      expect(isReleaseControlCriticalPath(file), file).toBe(true)
      expect(isReleaseAffectingPath(file), file).toBe(true)
    }
    expect(isReleaseControlCriticalPath('scripts/release-control-only.mjs')).toBe(false)
    expect(isReleaseAffectingPath('scripts/release-control-only.mjs')).toBe(false)
    expect(isReleaseAffectingPath('docs/release-gates.json')).toBe(false)
    expect(isReleaseAffectingPath('tests/release-build.test.ts')).toBe(false)
  })

  it('classifies runtime, deployment, release-control, and ordinary control-only commits independently', () => {
    const cases = [
      {
        label: 'runtime-only',
        file: 'app/pages/runtime-only.vue',
        noRuntime: false,
        noReleaseControl: true,
        newCandidateApprovalRequired: true,
        status: 'blocked',
        nextAction: /runtime/,
      },
      {
        label: 'deployment-only',
        file: 'migrations/0004_video_upload.sql',
        noRuntime: false,
        noReleaseControl: true,
        newCandidateApprovalRequired: true,
        status: 'blocked',
        nextAction: /deployment/,
      },
      {
        label: 'release-control-only',
        file: 'scripts/release-gate.mjs',
        noRuntime: true,
        noReleaseControl: false,
        newCandidateApprovalRequired: true,
        status: 'blocked',
        nextAction: /release-control/,
      },
      {
        label: 'ordinary control-only',
        file: 'docs/control-only.md',
        noRuntime: true,
        noReleaseControl: true,
        newCandidateApprovalRequired: false,
        status: 'ready',
        nextAction: null,
      },
    ] as const

    for (const testCase of cases) {
      const assessment = assessReleaseReadiness({
        ...baseAssessmentInput,
        committedChanges: [{ status: 'M', path: testCase.file }],
      })
      expect(assessment.conditions.noRuntimeAffectingChangesSinceSource, testCase.label).toBe(testCase.noRuntime)
      expect(assessment.conditions.noReleaseControlChangesSinceSource, testCase.label).toBe(testCase.noReleaseControl)
      expect(assessment.status, testCase.label).toBe(testCase.status)
      expect(assessment.exactDeployableIdentity, testCase.label)
        .toBe(testCase.status === 'ready' ? BASE_SOURCE_COMMIT : null)
      expect(assessment.newCandidateApprovalRequired, testCase.label).toBe(testCase.newCandidateApprovalRequired)
      if (testCase.nextAction) {
        expect(assessment.nextRequiredAction, testCase.label).toMatch(testCase.nextAction)
      } else {
        expect(assessment.nextRequiredAction, testCase.label).toBeNull()
      }
    }
  })

  it('accepts a clean control commit that records release gates and sign-off for an earlier application source commit', async () => {
    const { repo, sourceCommit, controlCommit } = createReadyControlRepo()
    // Add allowed control-only records to the same later control history.
    writeFileSync(path.join(repo.root, 'docs', 'control-only.md'), 'control documentation\n')
    mkdirSync(path.join(repo.root, 'tests'), { recursive: true })
    writeFileSync(path.join(repo.root, 'tests', 'control-only.test.ts'), 'export {}\n')
    mkdirSync(path.join(repo.root, 'scripts'), { recursive: true })
    writeFileSync(path.join(repo.root, 'scripts', 'release-control-only.mjs'), 'export {}\n')
    git(repo.root, ['add', '-A'])
    git(repo.root, ['commit', '-q', '-m', 'document control-only changes'])
    const latestControlCommit = git(repo.root, ['rev-parse', 'HEAD'])
    expect(latestControlCommit).not.toBe(sourceCommit)

    const manifest = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    const assessment = manifest.releaseReadinessAssessment

    expect(manifest.applicationSourceCommit).toBe(sourceCommit)
    expect(manifest.controlCommit).toBe(latestControlCommit)
    expect(manifest.head.commit).toBe(latestControlCommit)
    expect(manifest.releaseGate.applicationSourceCommit).toBe(sourceCommit)
    expect(manifest.releaseGate.controlCommit).toBe(latestControlCommit)
    expect(manifest.releaseGate.sourceCommitExists).toBe(true)
    expect(manifest.releaseGate.sourceCommitIsAncestor).toBe(true)
    expect(manifest.releaseGate.sourceHistoryInspectionVerified).toBe(true)
    expect(manifest.releaseGate.effectiveCommitBehavior).toBe(RELEASE_GATE_COMMIT_BEHAVIOR)
    expect(manifest.releaseGate.effectiveCommitBehavior).not.toMatch(/could not be inspected/)
    expect(manifest.committedChangesSinceApplicationSource.historyInspectionVerified).toBe(true)
    expect(manifest.committedChangesSinceApplicationSource.files.map((file) => file.path).sort()).toEqual([
      'docs/control-only.md',
      'docs/release-gates.json',
      'docs/release-signoff.json',
      'scripts/release-control-only.mjs',
      'tests/control-only.test.ts',
    ])
    expect(manifest.candidateArtifact.sourceCommit).toBe(sourceCommit)
    expect(manifest.candidateArtifact.matchesApplicationSourceCommit).toBe(true)
    expect(manifest.candidateArtifact.integrityVerified).toBe(true)

    expect(assessment.status).toBe('ready')
    expect(assessment.applicationSourceCommit).toBe(sourceCommit)
    expect(assessment.controlCommit).toBe(latestControlCommit)
    expect(assessment.exactDeployableIdentity).toBe(sourceCommit)
    expect(assessment.exactDeployableIdentity).not.toBe(latestControlCommit)
    expect(assessment.conditions.sourceCommitIsAncestor).toBe(true)
    expect(assessment.conditions.sourceHistoryInspectionVerified).toBe(true)
    expect(assessment.conditions.noRuntimeAffectingChangesSinceSource).toBe(true)
    expect(assessment.conditions.noReleaseControlChangesSinceSource).toBe(true)
    expect(assessment.conditions.signoffMatchesApplicationSourceCommit).toBe(true)
    expect(assessment.conditions.candidateArtifactMatchesApplicationSourceCommit).toBe(true)
    expect(assessment.conditions.candidateArtifactIntegrityVerified).toBe(true)
    expect(assessment.conditions.worktreeClean).toBe(true)
    expect(assessment.newCandidateApprovalRequired).toBe(false)
    expect(assessment.phaseASignoff.approvedForApplicationSourceCommit).toBe(true)
    expect(assessment.phaseASignoff.approvedForApplicationCandidate).toBe(true)
    expect(assessment.phaseASignoff).not.toHaveProperty('approvedForCurrentHead')
    expect(assessment.reasons).toEqual([])
    expect(assessment.nextRequiredAction).toBeNull()

    expect(manifest.workingTree.clean).toBe(true)
    expect(manifest.workingTree.modifiedTrackedCount).toBe(0)
    expect(manifest.workingTree.untrackedCount).toBe(0)
    expect(manifest.priorOwnerWorktreeInventoryAtB1FollowupStart.historical).toBe(true)
    expect(manifest.priorOwnerWorktreeInventoryAtB1FollowupStart.supersededBy).toBe('workingTree')
    expect(JSON.stringify(manifest)).not.toContain('962cd95')
    expect(JSON.stringify(manifest)).not.toContain('6c63746')
    expect(controlCommit).not.toBe(sourceCommit)
  })

  it('restricts manifest output to .cache and refuses to overwrite an existing file', async () => {
    const repo = createManifestRepo()
    await expect(buildManifest(repo.root, { outputArg: '../docs/release-gates.json' }))
      .rejects.toThrow(/direct child of \.cache/)

    mkdirSync(path.join(repo.root, '.cache'), { recursive: true })
    const existing = path.join(repo.root, '.cache', 'existing.json')
    writeFileSync(existing, 'preserve this file\n')
    await expect(buildManifest(repo.root, { outputArg: '.cache/existing.json' }))
      .rejects.toThrow(/already exists/)
    expect(readFileSync(existing, 'utf8')).toBe('preserve this file\n')
  })

  it('rejects a symlinked .cache output directory', async () => {
    const repo = createManifestRepo()
    symlinkSync('docs', path.join(repo.root, '.cache'))
    await expect(buildManifest(repo.root, { outputArg: '.cache/manifest.json' }))
      .rejects.toThrow(/real directory, not a symlink/)
  })

  it('writes a manifest exclusively and refuses to overwrite it', async () => {
    const repo = createManifestRepo()
    const outputArg = '.cache/manifest.json'
    const manifest = { schema: 'test-manifest' }
    const outputPath = await writeManifest(repo.root, outputArg, manifest)

    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toEqual(manifest)
    await expect(writeManifest(repo.root, outputArg, { schema: 'replacement' }))
      .rejects.toThrow(/already exists/)
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toEqual(manifest)
  })

  it('refuses a symlinked final manifest path', async () => {
    const repo = createManifestRepo()
    mkdirSync(path.join(repo.root, '.cache'))
    const target = path.join(repo.root, 'outside-target.json')
    writeFileSync(target, 'preserve target\n')
    symlinkSync(target, path.join(repo.root, '.cache', 'manifest.json'))

    await expect(writeManifest(repo.root, '.cache/manifest.json', { schema: 'test' }))
      .rejects.toThrow(/already exists/)
    expect(readFileSync(target, 'utf8')).toBe('preserve target\n')
  })

  it('revalidates the output directory at write time and rejects a parent replaced after buildManifest', async () => {
    const repo = createManifestRepo()
    const outputArg = '.cache/b1-release-candidate-manifest.json'
    const manifest = await buildManifest(repo.root, { outputArg })
    const cacheDirectory = path.join(repo.root, '.cache')
    mkdirSync(cacheDirectory, { recursive: true })
    rmSync(cacheDirectory, { recursive: true, force: true })
    symlinkSync('docs', cacheDirectory)

    await expect(writeManifest(repo.root, outputArg, manifest))
      .rejects.toThrow(/real directory, not a symlink/)
    expect(existsSync(path.join(repo.root, 'docs', 'b1-release-candidate-manifest.json'))).toBe(false)
  })

  it('rejects symlinked or non-regular production and media configs before building a manifest', async () => {
    for (const [configName, label] of [
      ['wrangler.release.jsonc', 'production release config'],
      ['wrangler.media-release.jsonc', 'media release config'],
    ]) {
      for (const variant of ['symlink', 'directory'] as const) {
        const repo = createManifestRepo()
        const configPath = path.join(repo.root, configName)
        if (variant === 'symlink') {
          const targetPath = path.join(repo.root, 'docs', `approved-${configName}`)
          writeFileSync(targetPath, readFileSync(configPath))
          rmSync(configPath)
          symlinkSync(targetPath, configPath)
        } else {
          rmSync(configPath)
          mkdirSync(configPath)
        }

        await expect(buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' }))
          .rejects.toThrow(new RegExp(`${label} must be a regular file; symbolic links are not permitted`))
        expect(existsSync(path.join(repo.root, '.cache', 'b1-release-candidate-manifest.json'))).toBe(false)
      }
    }
  })

  it('rejects symlinked or non-regular local verification wrangler configs and reads trusted JSONC once valid', async () => {
    const validRepo = createManifestRepo()
    writeFileSync(
      path.join(validRepo.root, 'wrangler.jsonc'),
      '// local verification config\n{"name":"local-test","d1_databases":[{"remote":true}],"r2_buckets":[{"remote":false}]}\n',
    )
    const valid = await buildManifest(validRepo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    expect(valid.deploymentConfiguration.localVerificationWrangler).toMatchObject({
      name: 'local-test',
      remoteD1: true,
      remoteR2: false,
      classification: 'local-only config; does not select production release configuration',
    })

    for (const variant of ['symlink', 'directory'] as const) {
      const repo = createManifestRepo()
      const configPath = path.join(repo.root, 'wrangler.jsonc')
      if (variant === 'symlink') {
        const target = path.join(repo.root, 'docs', 'local-wrangler.jsonc')
        writeFileSync(target, '{"name":"outside"}\n')
        symlinkSync(target, configPath)
      } else {
        mkdirSync(configPath)
      }

      await expect(buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' }))
        .rejects.toThrow(/local verification wrangler config: must be a regular file/)
    }
  })

  it('records the trusted release gate entrypoint digest and rejects symlinked or non-regular entrypoints', async () => {
    const validRepo = createManifestRepo()
    const gateSource = '// trusted release gate entrypoint\nexport {}\n'
    mkdirSync(path.join(validRepo.root, 'scripts'), { recursive: true })
    writeFileSync(path.join(validRepo.root, 'scripts', 'release-gate.mjs'), gateSource)
    const valid = await buildManifest(validRepo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    expect(valid.releaseGate.effectiveCommitBehavior).toBe(RELEASE_GATE_COMMIT_BEHAVIOR)
    expect(valid.releaseGate.entrypoint).toEqual({
      path: 'scripts/release-gate.mjs',
      sha256: createHash('sha256').update(gateSource).digest('hex'),
    })

    for (const variant of ['symlink', 'directory'] as const) {
      const repo = createManifestRepo()
      const scriptsDirectory = path.join(repo.root, 'scripts')
      mkdirSync(scriptsDirectory, { recursive: true })
      const gatePath = path.join(scriptsDirectory, 'release-gate.mjs')
      if (variant === 'symlink') {
        const target = path.join(repo.root, 'docs', 'release-gate-target.mjs')
        writeFileSync(target, '// outside target\n')
        symlinkSync(target, gatePath)
      } else {
        mkdirSync(gatePath)
      }

      await expect(buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' }))
        .rejects.toThrow(/release gate script: must be a regular file/)
    }
  })

  it('rejects symlinked or non-regular release state and sign-off controls', async () => {
    for (const [fileName, label] of [
      ['release-gates.json', 'release state'],
      ['release-signoff.json', 'release sign-off'],
    ] as const) {
      for (const variant of ['symlink', 'directory'] as const) {
        const repo = createManifestRepo()
        commitReleaseControls(repo, { sourceCommit: repo.sourceCommit })
        const target = path.join(repo.root, 'docs', fileName)
        if (variant === 'symlink') {
          const targetCopy = path.join(repo.root, 'docs', `target-${fileName}`)
          writeFileSync(targetCopy, readFileSync(target))
          rmSync(target)
          symlinkSync(targetCopy, target)
        } else {
          rmSync(target)
          mkdirSync(target)
        }

        await expect(buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' }))
          .rejects.toThrow(new RegExp(
            variant === 'symlink'
              ? `${label}: must be a regular file, not a symbolic link`
              : `${label}: must be a regular file`,
          ))
        expect(existsSync(path.join(repo.root, '.cache', 'b1-release-candidate-manifest.json'))).toBe(false)
      }
    }
  })

  it('reports symlinked or non-regular candidate release manifests as unverified', async () => {
    for (const variant of ['symlink', 'directory'] as const) {
      const repo = createManifestRepo()
      commitReleaseControls(repo, { sourceCommit: repo.sourceCommit })
      const output = path.join(repo.root, '.output')
      mkdirSync(output, { recursive: true })
      writeFileSync(path.join(output, 'index.txt'), 'artifact\n')
      const manifestPath = path.join(output, 'release-manifest.json')
      if (variant === 'symlink') {
        const target = path.join(repo.root, 'docs', 'artifact-target.json')
        writeFileSync(target, '{}\n')
        symlinkSync(target, manifestPath)
      } else {
        mkdirSync(manifestPath)
      }

      const manifest = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
      expect(manifest.candidateArtifact.present, variant).toBe(false)
      expect(manifest.candidateArtifact.integrityVerified, variant).toBe(false)
      expect(manifest.candidateArtifact.integrityProblems.join('\n'), variant).toMatch(
        variant === 'symlink' ? /symbolic link/ : /must be a regular file/,
      )
      expect(manifest.releaseReadinessAssessment.status, variant).toBe('blocked')
    }
  })

  it('reports dynamic dirty worktree and failing gate reasons rather than stale fixed text', async () => {
    const repo = createManifestRepo()
    commitReleaseControls(repo, { sourceCommit: repo.sourceCommit, gatePass: false })
    writeJson(path.join(repo.root, 'untracked-note.json'), { local: true })

    const manifest = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    const assessment = manifest.releaseReadinessAssessment
    const reasons = assessment.reasons.join('\n')

    expect(assessment.conditions.worktreeClean).toBe(false)
    expect(reasons).toMatch(/worktree is not clean: 0 modified tracked file\(s\) and 1 untracked file\(s\)/)
    expect(reasons).toMatch(/G1: G1 — fixture gate blocked/)
    expect(assessment.newCandidateApprovalRequired).toBe(true)
  })

  it('becomes ready only when the approved application source, gates, sign-off, clean worktree, and candidate artifact all agree', () => {
    const ready = assessReleaseReadiness(baseAssessmentInput)

    expect(ready.status).toBe('ready')
    expect(ready.applicationSourceCommit).toBe(BASE_SOURCE_COMMIT)
    expect(ready.controlCommit).toBe(BASE_CONTROL_COMMIT)
    expect(ready.exactDeployableIdentity).toBe(BASE_SOURCE_COMMIT)
    expect(ready.exactDeployableIdentity).not.toBe(BASE_CONTROL_COMMIT)
    expect(ready.newCandidateApprovalRequired).toBe(false)
    expect(ready.reasons).toEqual([])

    const staleArtifact = assessReleaseReadiness({
      ...baseAssessmentInput,
      artifact: { ...baseAssessmentInput.artifact, sourceCommit: PHASE_A_SIGNOFF_COMMIT },
    })
    expect(staleArtifact.status).toBe('blocked')
    expect(staleArtifact.reasons.join('\n')).toMatch(/candidate release artifact was built from/)

    const unverifiedArtifact = assessReleaseReadiness({
      ...baseAssessmentInput,
      artifact: {
        ...baseAssessmentInput.artifact,
        integrityVerified: false,
        integrityProblems: ['artifact hash does not match'],
      },
    })
    expect(unverifiedArtifact.status).toBe('blocked')
    expect(unverifiedArtifact.exactDeployableIdentity).toBeNull()
    expect(unverifiedArtifact.conditions.candidateArtifactIntegrityVerified).toBe(false)
    expect(unverifiedArtifact.reasons.join('\n')).toMatch(/artifact hash does not match/)
  })

  it('verifies candidate artifact hashes before reporting artifact integrity as valid', async () => {
    const repo = createManifestRepo()
    const sourceCommit = repo.sourceCommit
    commitReleaseControls(repo, { sourceCommit })
    createCandidateArtifact(repo.root, sourceCommit)

    const verified = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    expect(verified.candidateArtifact.integrityVerified).toBe(true)
    expect(verified.candidateArtifact.integrityProblems).toEqual([])
    expect(verified.candidateArtifact.sourceCommit).toBe(sourceCommit)
    expect(verified.releaseReadinessAssessment.conditions.candidateArtifactIntegrityVerified).toBe(true)

    writeFileSync(path.join(repo.root, '.output', 'public', 'index.txt'), 'tampered artifact\n')
    const tampered = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    expect(tampered.candidateArtifact.integrityVerified).toBe(false)
    expect(tampered.candidateArtifact.integrityProblems.join('\n')).toMatch(/artifact hash does not match/)
    expect(tampered.releaseReadinessAssessment.status).toBe('blocked')
    expect(tampered.releaseReadinessAssessment.exactDeployableIdentity).toBeNull()
  })

  it('blocks when the release config violates approved rules even if its manifest hash matches', async () => {
    const repo = createManifestRepo()
    const sourceCommit = repo.sourceCommit
    commitReleaseControls(repo, { sourceCommit })
    mkdirSync(path.join(repo.root, '.output', 'public'), { recursive: true })
    mkdirSync(path.join(repo.root, '.output', 'server'), { recursive: true })
    writeFileSync(path.join(repo.root, '.output', 'public', 'index.txt'), 'approved artifact\n')
    writeFileSync(path.join(repo.root, '.output', 'server', 'index.mjs'), 'export default {}\n')

    writeJson(path.join(repo.root, 'wrangler.release.jsonc'), {
      ...APPROVED_A1_RELEASE_CONFIG,
      vars: {
        ...APPROVED_A1_RELEASE_CONFIG.vars,
        LANTERN_ENABLE_PRODUCTION_WRITES: 'true',
      },
    })
    const artifactManifest = createReleaseManifest(repo.root, sourceCommit)
    writeFileSync(
      path.join(repo.root, '.output', 'release-manifest.json'),
      `${JSON.stringify(artifactManifest, null, 2)}\n`,
    )

    const manifest = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    expect(manifest.candidateArtifact.integrityVerified).toBe(false)
    expect(manifest.candidateArtifact.integrityProblems.join('\n'))
      .toMatch(/release configuration: production config: LANTERN_ENABLE_PRODUCTION_WRITES must remain absent/)
    expect(manifest.releaseReadinessAssessment.status).toBe('blocked')
    expect(manifest.releaseReadinessAssessment.exactDeployableIdentity).toBeNull()
  })

  it('blocks when the media config violates approved rules even if its manifest hash matches', async () => {
    const repo = createManifestRepo()
    const sourceCommit = repo.sourceCommit
    commitReleaseControls(repo, { sourceCommit })
    mkdirSync(path.join(repo.root, '.output', 'public'), { recursive: true })
    mkdirSync(path.join(repo.root, '.output', 'server'), { recursive: true })
    writeFileSync(path.join(repo.root, '.output', 'public', 'index.txt'), 'approved artifact\n')
    writeFileSync(path.join(repo.root, '.output', 'server', 'index.mjs'), 'export default {}\n')

    writeJson(path.join(repo.root, 'wrangler.media-release.jsonc'), {
      ...APPROVED_A1_MEDIA_CONFIG,
      workers_dev: true,
    })
    const artifactManifest = createReleaseManifest(repo.root, sourceCommit)
    writeFileSync(
      path.join(repo.root, '.output', 'release-manifest.json'),
      `${JSON.stringify(artifactManifest, null, 2)}\n`,
    )

    const manifest = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    expect(manifest.candidateArtifact.integrityVerified).toBe(false)
    expect(manifest.candidateArtifact.integrityProblems.join('\n'))
      .toMatch(/release configuration: media config: workers_dev must remain false/)
    expect(manifest.releaseReadinessAssessment.status).toBe('blocked')
    expect(manifest.releaseReadinessAssessment.exactDeployableIdentity).toBeNull()
  })

  it('fails readiness closed when integrityProblems is missing, malformed, or non-empty despite integrityVerified', () => {
    for (const integrityProblems of [undefined, 'malformed', ['artifact hash does not match']]) {
      const assessment = assessReleaseReadiness({
        ...baseAssessmentInput,
        artifact: {
          ...baseAssessmentInput.artifact,
          integrityProblems,
        },
      })
      expect(assessment.status, String(integrityProblems)).toBe('blocked')
      expect(assessment.exactDeployableIdentity, String(integrityProblems)).toBeNull()
      expect(assessment.conditions.candidateArtifactIntegrityVerified, String(integrityProblems)).toBe(false)
    }
  })

  it('blocks on every invalid or incomplete sign-off and includes every validation failure in reasons', () => {
    const source = baseAssessmentInput.signoff
    const cases: Array<[string, Record<string, any>, RegExp]> = [
      ['missing signoff', null as any, /no release sign-off file was provided/],
      ['wrong approval model', { ...source, approvalModel: 'four-role' }, /sign-off approvalModel must be single-owner/],
      ['wrong commit', { ...source, commit: '2222222222222222222222222222222222222222' }, /does not match pinned release commit/],
      ['no independent review acknowledgement', { ...source, noIndependentHumanReview: false }, /noIndependentHumanReview must be true/],
      ['no risk acknowledgement', { ...source, acceptsInfrastructureAndSecurityRisk: false }, /acceptsInfrastructureAndSecurityRisk must be true/],
      ['missing roles', { ...source, roles: null }, /sign-off roles must contain only applicationOwner/],
      ['missing applicationOwner', { ...source, roles: {} }, /applicationOwner has not approved/],
      ['unsupported legacy role', { ...source, roles: { ...source.roles, infraCloudflare: { approved: true, name: 'Role', date: '2026-12-14' } } }, /unsupported legacy role infraCloudflare/],
      ['owner not approved', { ...source, roles: { applicationOwner: { ...source.roles.applicationOwner, approved: false } } }, /applicationOwner has not approved/],
      ['missing owner name', { ...source, roles: { applicationOwner: { ...source.roles.applicationOwner, name: '  ' } } }, /applicationOwner name is required/],
      ['invalid owner date', { ...source, roles: { applicationOwner: { ...source.roles.applicationOwner, date: '2026-02-30' } } }, /valid ISO date/],
    ]

    for (const [label, signoff, expected] of cases) {
      const assessment = assessReleaseReadiness({ ...baseAssessmentInput, signoff })
      const reasons = assessment.reasons.join('\n')
      expect(assessment.status, label).toBe('blocked')
      expect(assessment.exactDeployableIdentity, label).toBeNull()
      expect(assessment.newCandidateApprovalRequired, label).toBe(true)
      expect(reasons, label).toMatch(expected)
    }
  })

  it('includes every gate validation failure in reasons for incomplete sign-off and malformed gate state', () => {
    const state = {
      approvalModel: 'legacy',
      sourceCommit: 'abc123',
      gates: {
        G0: { title: 'G0', pass: true, evidence: 'ok' },
        G1: { title: 'G1', pass: false, evidence: 'blocked' },
        G2: { title: 'G2', pass: true },
        G3: 'malformed',
      },
      blockers: {
        B1: { title: 'B1', closed: false, evidence: 'open' },
        B2: { title: '', closed: true, evidence: 'ok' },
      },
    }
    const signoff = { ...baseAssessmentInput.signoff, noIndependentHumanReview: false }
    const assessment = assessReleaseReadiness({ ...baseAssessmentInput, releaseState: state, signoff })
    const reasons = assessment.reasons.join('\n')

    const expectedFailureFragments = [
      'B3: required blocker record is missing',
      'B4: required blocker record is missing',
      'B5: required blocker record is missing',
      'B6: required blocker record is missing',
      'B7: required blocker record is missing',
      'G1: G1 — blocked',
      'G2: gate evidence is required',
      'G3: gate record must be an object',
      'B1: B1 is not closed',
      'B2: blocker title is required',
      'approvalModel must be single-owner in release state',
      'sourceCommit must be a full 40-character lowercase hexadecimal SHA',
      'noIndependentHumanReview must be true',
    ]
    expect(assessment.status).toBe('blocked')
    expect(assessment.exactDeployableIdentity).toBeNull()
    for (const fragment of expectedFailureFragments) {
      expect(reasons, fragment).toContain(fragment)
    }
  })

  it('blocks and reports exact paths when a runtime-affecting change is committed after the pinned source', async () => {
    const repo = createManifestRepo()
    const sourceCommit = repo.sourceCommit
    createCandidateArtifact(repo.root, sourceCommit)
    const runtimeFiles = [
      'server/api/auth/runtime-change.post.ts',
      'app/pages/runtime-change.vue',
      'lantern-media-release/src/media_worker.py',
    ]
    for (const file of runtimeFiles) {
      const absolute = path.join(repo.root, file)
      mkdirSync(path.dirname(absolute), { recursive: true })
      writeFileSync(absolute, 'export default {}\n')
    }
    commitReleaseControls(repo, { sourceCommit })

    const manifest = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    const assessment = manifest.releaseReadinessAssessment
    const reasons = assessment.reasons.join('\n')

    expect(manifest.releaseGate.sourceCommitIsAncestor).toBe(true)
    expect(manifest.releaseGate.sourceHistoryInspectionVerified).toBe(true)
    expect(assessment.conditions.sourceCommitIsAncestor).toBe(true)
    expect(assessment.conditions.sourceHistoryInspectionVerified).toBe(true)
    expect(assessment.conditions.noReleaseControlChangesSinceSource).toBe(true)
    expect(assessment.conditions.noRuntimeAffectingChangesSinceSource).toBe(false)
    expect(assessment.status).toBe('blocked')
    expect(assessment.exactDeployableIdentity).toBeNull()
    expect(assessment.newCandidateApprovalRequired).toBe(true)
    expect(assessment.nextRequiredAction).toContain('runtime')
    expect(assessment.sourceChangesToReconcile.runtimeAffectingCommittedPaths)
      .toEqual(expect.arrayContaining(runtimeFiles))
    expect(reasons).toMatch(/runtime-affecting changes committed after application source commit/)
    for (const file of runtimeFiles) expect(reasons).toContain(file)
  })

  it('blocks deployment configuration changes committed after the pinned source', async () => {
    const cases: Array<{ file: string; mutate: (root: string) => void }> = [
      {
        file: 'wrangler.release.jsonc',
        mutate: (root) => {
          const config = JSON.parse(readFileSync(path.join(root, 'wrangler.release.jsonc'), 'utf8'))
          writeJson(path.join(root, 'wrangler.release.jsonc'), {
            ...config,
            compatibility_date: '2026-11-14',
          })
        },
      },
      {
        file: 'wrangler.media-release.jsonc',
        mutate: (root) => {
          const config = JSON.parse(readFileSync(path.join(root, 'wrangler.media-release.jsonc'), 'utf8'))
          writeJson(path.join(root, 'wrangler.media-release.jsonc'), {
            ...config,
            compatibility_date: '2026-11-14',
          })
        },
      },
      {
        file: 'lantern-media-release/wrangler.jsonc',
        mutate: (root) => {
          mkdirSync(path.join(root, 'lantern-media-release'), { recursive: true })
          writeFileSync(path.join(root, 'lantern-media-release', 'wrangler.jsonc'), '{ "name": "lantern-media" }\n')
        },
      },
    ]

    for (const { file, mutate } of cases) {
      const repo = createManifestRepo()
      const sourceCommit = repo.sourceCommit
      createCandidateArtifact(repo.root, sourceCommit)
      mutate(repo.root)
      commitReleaseControls(repo, { sourceCommit })

      const manifest = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
      const assessment = manifest.releaseReadinessAssessment
      const reasons = assessment.reasons.join('\n')

      expect(assessment.conditions.noRuntimeAffectingChangesSinceSource, file).toBe(false)
      expect(assessment.conditions.noReleaseControlChangesSinceSource, file).toBe(true)
      expect(assessment.status, file).toBe('blocked')
      expect(assessment.exactDeployableIdentity, file).toBeNull()
      expect(assessment.newCandidateApprovalRequired, file).toBe(true)
      expect(assessment.nextRequiredAction, file).toContain('deployment')
      expect(assessment.sourceChangesToReconcile.deploymentCriticalCommittedPaths, file).toContain(file)
      expect(reasons, file).toMatch(/deployment-critical changes committed after application source commit/)
      expect(reasons, file).toContain(file)
    }
  })

  it('blocks release-control-critical changes committed after the pinned source', async () => {
    const repo = createManifestRepo()
    const sourceCommit = repo.sourceCommit
    createCandidateArtifact(repo.root, sourceCommit)
    const releaseControlFiles = [
      'scripts/release-build.mjs',
      'scripts/release-gate.mjs',
      '.github/workflows/verify.yml',
    ]
    for (const file of releaseControlFiles) {
      const absolute = path.join(repo.root, file)
      mkdirSync(path.dirname(absolute), { recursive: true })
      writeFileSync(absolute, '// changed release-control tooling\n')
    }
    commitReleaseControls(repo, { sourceCommit })

    const manifest = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    const assessment = manifest.releaseReadinessAssessment
    const reasons = assessment.reasons.join('\n')

    expect(assessment.conditions.noReleaseControlChangesSinceSource).toBe(false)
    expect(assessment.conditions.noRuntimeAffectingChangesSinceSource).toBe(true)
    expect(assessment.status).toBe('blocked')
    expect(assessment.exactDeployableIdentity).toBeNull()
    expect(assessment.newCandidateApprovalRequired).toBe(true)
    expect(assessment.nextRequiredAction).toContain('release-control')
    expect(assessment.sourceChangesToReconcile.releaseControlCriticalCommittedPaths)
      .toEqual(expect.arrayContaining(releaseControlFiles))
    expect(reasons).toMatch(/release-control-critical changes committed after application source commit/)
    for (const file of releaseControlFiles) expect(reasons).toContain(file)

    for (const file of releaseControlClassifierPaths) {
      const direct = assessReleaseReadiness({
        ...baseAssessmentInput,
        committedChanges: [{ status: 'M', path: file }],
      })
      expect(direct.conditions.noReleaseControlChangesSinceSource, file).toBe(false)
      expect(direct.conditions.noRuntimeAffectingChangesSinceSource, file).toBe(true)
      expect(direct.status, file).toBe('blocked')
      expect(direct.exactDeployableIdentity, file).toBeNull()
      expect(direct.newCandidateApprovalRequired, file).toBe(true)
      expect(direct.nextRequiredAction, file).toContain('release-control')
      expect(direct.sourceChangesToReconcile.releaseControlCriticalCommittedPaths, file).toEqual([file])
      expect(direct.reasons.join('\n'), file).toMatch(/release-control-critical changes committed after application source commit/)
    }
  })

  it('keeps a stale Phase A sign-off from approving a newer pinned application source', () => {
    const newerSource = '3333333333333333333333333333333333333333'
    const newerControl = '4444444444444444444444444444444444444444'
    const phaseA = assessReleaseReadiness({
      ...baseAssessmentInput,
      head: newerControl,
      controlCommit: newerControl,
      releaseState: { ...baseAssessmentInput.releaseState, sourceCommit: newerSource },
      signoff: { commit: PHASE_A_SIGNOFF_COMMIT, roles: { applicationOwner: { date: '2026-11-27' } } },
      artifact: { ...baseAssessmentInput.artifact, sourceCommit: newerSource },
    })

    expect(phaseA.status).toBe('blocked')
    expect(phaseA.exactDeployableIdentity).toBeNull()
    expect(phaseA.conditions.signoffMatchesApplicationSourceCommit).toBe(false)
    expect(phaseA.phaseASignoff.approvedForPhaseACandidate).toBe(true)
    expect(phaseA.phaseASignoff.approvedForApplicationSourceCommit).toBe(false)
    expect(phaseA.phaseASignoff.approvedForApplicationCandidate).toBe(false)
    expect(phaseA.newCandidateApprovalRequired).toBe(true)
    expect(phaseA.nextRequiredAction).toContain(newerSource)
    expect(phaseA.reasons.join('\n'))
      .toMatch(/Phase A sign-off covers f62b0ab, not application source commit 3333333/)
    expect(phaseA.reasons.join('\n')).toMatch(/does not approve the current candidate/i)
  })

  it('blocks a candidate artifact built from the control commit instead of the pinned application source', async () => {
    const { repo, sourceCommit, controlCommit } = createReadyControlRepo()
    const controlArtifactManifest = createReleaseManifest(repo.root, controlCommit)
    writeFileSync(
      path.join(repo.root, '.output', 'release-manifest.json'),
      `${JSON.stringify(controlArtifactManifest, null, 2)}\n`,
    )

    const manifest = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    const assessment = manifest.releaseReadinessAssessment
    const reasons = assessment.reasons.join('\n')

    expect(manifest.candidateArtifact.sourceCommit).toBe(controlCommit)
    expect(assessment.conditions.candidateArtifactMatchesApplicationSourceCommit).toBe(false)
    expect(assessment.conditions.candidateArtifactIntegrityVerified).toBe(false)
    expect(assessment.status).toBe('blocked')
    expect(assessment.exactDeployableIdentity).toBeNull()
    expect(reasons).toMatch(
      new RegExp(`candidate release artifact was built from ${controlCommit.slice(0, 7)}, not application source commit ${sourceCommit.slice(0, 7)}`),
    )
    expect(reasons).toMatch(/source-tree hash does not match the application source commit/)
  })

  it('blocks invalid, missing, and non-ancestor application source commits', async () => {
    const invalidRepo = createManifestRepo()
    commitReleaseControls(invalidRepo, { sourceCommit: 'not-a-full-sha' })
    const invalid = await buildManifest(invalidRepo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    expect(invalid.releaseReadinessAssessment.status).toBe('blocked')
    expect(invalid.releaseReadinessAssessment.conditions.applicationSourceCommitIsValid).toBe(false)
    expect(invalid.releaseReadinessAssessment.conditions.sourceCommitIsAncestor).toBe(false)
    expect(invalid.releaseReadinessAssessment.conditions.sourceHistoryInspectionVerified).toBe(false)
    expect(invalid.releaseReadinessAssessment.reasons.join('\n')).toMatch(/full 40-character lowercase hexadecimal Git SHA/)

    const missingRepo = createManifestRepo()
    const missingSource = 'a'.repeat(40)
    commitReleaseControls(missingRepo, { sourceCommit: missingSource })
    const missing = await buildManifest(missingRepo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    expect(missing.releaseReadinessAssessment.status).toBe('blocked')
    expect(missing.releaseReadinessAssessment.applicationSourceCommit).toBe(missingSource)
    expect(missing.releaseReadinessAssessment.conditions.sourceCommitExists).toBe(false)
    expect(missing.releaseReadinessAssessment.conditions.sourceCommitIsAncestor).toBe(false)
    expect(missing.releaseReadinessAssessment.conditions.sourceHistoryInspectionVerified).toBe(false)
    expect(missing.releaseReadinessAssessment.reasons.join('\n')).toMatch(/does not exist in this repository/)

    const nonAncestorRepo = createManifestRepo()
    git(nonAncestorRepo.root, ['checkout', '-q', '-b', 'side', nonAncestorRepo.sourceCommit])
    writeFileSync(path.join(nonAncestorRepo.root, 'side.txt'), 'side branch\n')
    git(nonAncestorRepo.root, ['add', 'side.txt'])
    git(nonAncestorRepo.root, ['commit', '-q', '-m', 'side source'])
    const sideSource = git(nonAncestorRepo.root, ['rev-parse', 'HEAD'])
    git(nonAncestorRepo.root, ['checkout', '-q', 'main'])
    commitReleaseControls(nonAncestorRepo, { sourceCommit: sideSource })

    const nonAncestor = await buildManifest(nonAncestorRepo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    expect(nonAncestor.releaseReadinessAssessment.status).toBe('blocked')
    expect(nonAncestor.releaseReadinessAssessment.applicationSourceCommit).toBe(sideSource)
    expect(nonAncestor.releaseReadinessAssessment.conditions.sourceCommitExists).toBe(true)
    expect(nonAncestor.releaseReadinessAssessment.conditions.sourceCommitIsAncestor).toBe(false)
    expect(nonAncestor.releaseReadinessAssessment.conditions.sourceHistoryInspectionVerified).toBe(false)
    expect(nonAncestor.releaseReadinessAssessment.newCandidateApprovalRequired).toBe(true)
    expect(nonAncestor.releaseReadinessAssessment.reasons.join('\n'))
      .toMatch(/is not an ancestor of control commit/)
  })

  it('fails closed when source history inspection fails or committed changes are malformed', () => {
    const cases = [
      {
        ...baseAssessmentInput,
        sourceHistoryInspectionVerified: false,
      },
      {
        ...baseAssessmentInput,
        committedChanges: 'malformed' as any,
      },
      {
        ...baseAssessmentInput,
        sourceHistoryInspectionVerified: false,
        sourceHistoryProblems: ['git diff failed'],
        committedChanges: [],
      },
    ]

    for (const input of cases) {
      const assessment = assessReleaseReadiness(input)
      const reasons = assessment.reasons.join('\n')
      expect(assessment.status).toBe('blocked')
      expect(assessment.exactDeployableIdentity).toBeNull()
      expect(assessment.conditions.sourceHistoryInspectionVerified).toBe(false)
      expect(assessment.conditions.noRuntimeAffectingChangesSinceSource).toBe(false)
      expect(assessment.newCandidateApprovalRequired).toBe(true)
      expect(assessment.sourceChangesToReconcile.committedChangesInspected).toBe(false)
      expect(reasons).toMatch(/application source history|UNVERIFIED/)
    }
  })

  it('blocks a dirty worktree even when source, gates, sign-off, and artifact otherwise agree', async () => {
    const { repo } = createReadyControlRepo()
    writeFileSync(path.join(repo.root, 'untracked-local.txt'), 'dirty\n')

    const manifest = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    const assessment = manifest.releaseReadinessAssessment

    expect(assessment.status).toBe('blocked')
    expect(assessment.exactDeployableIdentity).toBeNull()
    expect(assessment.conditions.worktreeClean).toBe(false)
    expect(assessment.conditions.sourceCommitIsAncestor).toBe(true)
    expect(assessment.conditions.noRuntimeAffectingChangesSinceSource).toBe(true)
    expect(assessment.reasons.join('\n'))
      .toMatch(/worktree is not clean: 0 modified tracked file\(s\) and 1 untracked file\(s\)/)
  })

  it('keeps application source provenance distinct from control workflow provenance in release builds', async () => {
    const repo = createManifestRepo()
    const sourceCommit = repo.sourceCommit
    writeFileSync(path.join(repo.root, 'docs', 'control-only.md'), 'control commit\n')
    git(repo.root, ['add', 'docs/control-only.md'])
    git(repo.root, ['commit', '-q', '-m', 'control-only commit'])
    const controlCommit = git(repo.root, ['rev-parse', 'HEAD'])
    expect(controlCommit).not.toBe(sourceCommit)

    const runCommand = async (command: string, args: string[], options: { cwd?: string } = {}) => {
      if (command === 'git') {
        return execFileSync('git', args, {
          cwd: options.cwd ?? repo.root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      }
      if (command === 'npm') {
        if (args[0] === '--version') return '10.0.0\n'
        if (args.join(' ') === 'run verify') {
          const cwd = options.cwd ?? repo.root
          mkdirSync(path.join(cwd, '.output', 'public'), { recursive: true })
          writeFileSync(path.join(cwd, '.output', 'public', 'index.txt'), 'built from approved source\n')
          return ''
        }
        if (args.join(' ') === 'ci') return ''
      }
      throw new Error(`unexpected command ${command} ${args.join(' ')}`)
    }

    const result = await buildRelease({
      root: repo.root,
      state: { sourceCommit },
      controlShaOverride: controlCommit,
      eventSha: controlCommit,
      runCommand,
    })

    expect(result.manifest.sourceCommit).toBe(sourceCommit)
    expect(result.manifest.provenance.applicationSourceSha).toBe(sourceCommit)
    expect(result.manifest.provenance.workflowControlSha).toBe(controlCommit)
    expect(result.manifest.provenance.workflowEventSha).toBe(controlCommit)
    expect(result.manifest.provenance.applicationSourceSha)
      .not.toBe(result.manifest.provenance.workflowControlSha)
  })
})
