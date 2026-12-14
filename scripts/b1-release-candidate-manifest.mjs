#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { readFile, mkdir, writeFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const outputArg = process.argv[2] ?? '.cache/b1-release-candidate-manifest.json'
const outputPath = path.resolve(root, outputArg)
if (outputPath !== root && !outputPath.startsWith(root + path.sep)) {
  throw new Error('Manifest output must remain inside this worktree.')
}

function git(args, options = {}) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', ...options })
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

const head = git(['rev-parse', 'HEAD']).trim()
const branch = git(['branch', '--show-current']).trim() || null
const releaseState = JSON.parse(await readFile(path.join(root, 'docs/release-gates.json'), 'utf8'))
const configuredSourceCommit = releaseState.sourceCommit
let sourceCommitIsAncestor = false
try {
  execFileSync('git', ['merge-base', '--is-ancestor', configuredSourceCommit, head], { cwd: root, stdio: 'ignore' })
  sourceCommitIsAncestor = true
} catch {}

const committed = git(['diff', '--name-status', `${configuredSourceCommit}..${head}`])
  .trim().split('\n').filter(Boolean).map(line => {
    const tab = line.indexOf('\t')
    return { status: line.slice(0, tab), path: line.slice(tab + 1) }
  })

const statusRaw = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root })
const statusEntries = statusRaw.toString('utf8').split('\0').filter(Boolean)
const worktreeFiles = []
for (let i = 0; i < statusEntries.length; i++) {
  const entry = statusEntries[i]
  const status = entry.slice(0, 2)
  let relativePath = entry.slice(3)
  if (status.includes('R') || status.includes('C')) {
    i++
    relativePath = statusEntries[i]
  }
  if (!relativePath || relativePath === outputArg) continue
  const fullPath = path.resolve(root, relativePath)
  if (!fullPath.startsWith(root + path.sep)) throw new Error(`Unsafe path in Git status: ${relativePath}`)
  const contents = await readFile(fullPath)
  const fileStat = await stat(fullPath)
  let headContentSha256 = null
  try {
    const headBytes = execFileSync('git', ['show', `HEAD:${relativePath}`], { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
    headContentSha256 = sha256(headBytes)
  } catch {}
  let diffSha256 = null
  if (status !== '??') {
    const diffBytes = execFileSync('git', ['diff', '--binary', '--', relativePath], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
    diffSha256 = sha256(diffBytes)
  }
  worktreeFiles.push({
    status,
    path: relativePath,
    workingFileMode: (fileStat.mode & 0o111) !== 0 ? 'executable' : 'regular',
    headContentSha256,
    workingContentSha256: sha256(contents),
    unstagedDiffSha256: diffSha256,
  })
}

const rootWrangler = JSON.parse(await readFile(path.join(root, 'wrangler.json'), 'utf8'))
const releaseWrangler = JSON.parse((await readFile(path.join(root, 'wrangler.release.jsonc'), 'utf8'))
  .split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n'))
const mediaWrangler = JSON.parse((await readFile(path.join(root, 'wrangler.media-release.jsonc'), 'utf8'))
  .split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n'))
const gateCheckSource = await readFile(path.join(root, 'scripts/release-gate.mjs'), 'utf8')
const signoffExists = await readFile(path.join(root, 'docs/release-signoff.json'), 'utf8').then(() => true).catch(() => false)

const runtimePaths = [
  'app/middleware/auth.ts',
  'app/pages/login.vue',
  'server/api/auth/forgot-password.post.ts',
  'server/api/auth/csrf.get.ts',
  'server/api/studio/works/[workId]/delete.post.ts',
  'server/utils/lantern-auth.ts',
  'server/utils/lantern-writes.ts',
  'lantern-media-release/src/media_worker.py',
]
const deploymentPaths = [
  'wrangler.release.jsonc',
  'wrangler.media-release.jsonc',
  'lantern-media-release/wrangler.jsonc',
  'lantern-media-release/pyproject.toml',
  'lantern-media-release/pylock.toml',
]
const localRuntimeChanges = worktreeFiles.filter(file => runtimePaths.includes(file.path)).map(file => file.path)
const manifest = {
  schema: 'lantern-b1-release-candidate-manifest/v1',
  generatedAtUtc: new Date().toISOString(),
  worktree: path.basename(root),
  head: { commit: head, shortCommit: head.slice(0, 7), branch, detached: branch === null },
  releaseGate: {
    configuredSourceCommit,
    sourceCommitIsAncestor,
    effectiveCommitBehavior: gateCheckSource.includes("rev-parse', '--short', 'HEAD'")
      ? 'release:check replaces docs/release-gates.json sourceCommit with current HEAD before validating sign-off'
      : 'inspect scripts/release-gate.mjs',
    signoffPresent: signoffExists,
    gates: Object.fromEntries(Object.entries(releaseState.gates ?? {}).map(([id, gate]) => [id, { pass: gate.pass, blockers: gate.blockers ?? [] }])),
    b1: { closed: releaseState.blockers?.B1?.closed ?? null },
  },
  committedChangesSinceConfiguredSource: {
    count: committed.length,
    files: committed,
  },
  priorOwnerWorktreeInventoryAtB1FollowupStart: {
    modifiedTrackedCount: 9,
    modifiedTracked: [
      'app/pages/login.vue',
      'docs/CUTOVER_READINESS.md',
      'docs/PARITY_HARNESS.md',
      'docs/REMAINING_DIFFERENCES_20261121.md',
      'server/api/auth/csrf.get.ts',
      'server/utils/lantern-auth.ts',
      'server/utils/lantern-writes.ts',
      'tests/auth.test.ts',
      'tests/index-application-script.test.ts',
    ],
    untrackedCount: 5,
    untracked: [
      'docs/COMPLETION_SPRINT_20261207.md',
      'scripts/browser-csrf-check.mjs',
      'tests/auth-csrf-browser.test.ts',
      'tests/auth-login-environment.test.ts',
      'wrangler.json',
    ],
    note: 'These files were present before cache recovery and B1 release-manifest/preflight tooling was added; all are included in the current worktree inventory below.',
  },
  workingTree: {
    clean: worktreeFiles.length === 0,
    modifiedTrackedCount: worktreeFiles.filter(file => file.status !== '??').length,
    untrackedCount: worktreeFiles.filter(file => file.status === '??').length,
    files: worktreeFiles,
  },
  deploymentConfiguration: {
    localVerificationWrangler: {
      name: rootWrangler.name,
      remoteD1: (rootWrangler.d1_databases ?? []).some(db => db.remote === true),
      remoteR2: (rootWrangler.r2_buckets ?? []).some(bucket => bucket.remote === true),
      classification: 'local-only config; does not select production release configuration',
    },
    releaseNuxt: {
      name: releaseWrangler.name,
      main: releaseWrangler.main,
      assetsDirectory: releaseWrangler.assets?.directory,
      serviceBindings: releaseWrangler.services ?? [],
      productionWriteFlagPresent: Object.hasOwn(releaseWrangler.vars ?? {}, 'LANTERN_ENABLE_PRODUCTION_WRITES'),
      workersDev: releaseWrangler.workers_dev,
      previewUrls: releaseWrangler.preview_urls,
    },
    releaseMedia: {
      name: mediaWrangler.name,
      main: mediaWrangler.main,
      workersDev: mediaWrangler.workers_dev,
      previewUrls: mediaWrangler.preview_urls,
      d1BindingsDeclared: Boolean(mediaWrangler.d1_databases?.length),
      r2Bindings: mediaWrangler.r2_buckets ?? [],
    },
    verificationBuildNotReleaseArtifact: {
      configuredOutputPath: '.cache/b1-nitro-output',
      releaseConfigExpectedOutputPath: releaseWrangler.main,
      deployable: false,
      reason: 'isolated verification output does not populate the release config .output entrypoint/assets paths',
    },
  },
  releaseReadinessAssessment: {
    exactDeployableIdentity: null,
    status: 'blocked',
    reasons: [
      'release gate sourceCommit remains 962cd95 while worktree HEAD is 6c63746',
      'worktree contains modified tracked and untracked files',
      'no genuine commit-matched release sign-off exists',
      'B1/G1 production metadata and runtime activation evidence remain open',
    ],
    sourceChangesToReconcile: {
      runtimeAffectingCommittedPaths: committed.map(change => change.path).filter(file => runtimePaths.includes(file)),
      runtimeAffectingLocalPaths: localRuntimeChanges,
      deploymentCriticalCommittedPaths: committed.map(change => change.path).filter(file => deploymentPaths.includes(file)),
      deploymentCriticalLocalPaths: worktreeFiles.map(file => file.path).filter(file => deploymentPaths.includes(file)),
      allOtherCommittedDiffPathsAreRecordedAbove: true,
      localTestsDocsAndConfigurationAreRecordedByStatusAndSha256: true,
    },
  },
}

await mkdir(path.dirname(outputPath), { recursive: true })
await writeFile(outputPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'w', mode: 0o600 })
console.log(path.relative(root, outputPath))
