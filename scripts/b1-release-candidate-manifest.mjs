#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { readFile, mkdir, open, realpath, stat, lstat } from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  ARTIFACT_DIRECTORY,
  ARTIFACT_MANIFEST_NAME,
  MEDIA_RELEASE_CONFIG_PATH,
  RELEASE_CONFIG_PATH,
  collectDeterministicFiles,
  computeArtifactHash,
  computeFileHash,
  computeSourceTreeHash,
  manifestsMatch,
  validateManifestShape,
  validateProductionConfig,
} from './release-provenance.mjs'
import {
  REQUIRED_BLOCKERS,
  REQUIRED_GATES,
  evaluateReleaseGates,
} from './release-gate-core.mjs'

export const PHASE_A_SIGNOFF_COMMIT = 'f62b0abada1ee5b3ba1b0397ae9bfead1245e9de'

const runtimePathPatterns = [
  /^app\//,
  /^server\//,
  /^lantern-media-release\/src\//,
  /^(?:nuxt\.config\.ts|package\.json|package-lock\.json|wrangler\.release\.jsonc|wrangler\.media-release\.jsonc)$/,
]

export function isRuntimeAffectingPath(file) {
  return typeof file === 'string' && runtimePathPatterns.some((pattern) => pattern.test(file))
}
const deploymentPaths = [
  'wrangler.release.jsonc',
  'wrangler.media-release.jsonc',
  'lantern-media-release/wrangler.jsonc',
  'lantern-media-release/pyproject.toml',
  'lantern-media-release/pylock.toml',
]

function git(root, args, options = {}) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', ...options })
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function short(commit) {
  return typeof commit === 'string' ? commit.slice(0, 7) : null
}

async function readJsonIfPresent(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

async function readTextIfPresent(file) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

async function readConfigTextIfPresent(file, label) {
  let fileStat
  try {
    fileStat = await lstat(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new Error(`${label} must be a regular file; symbolic links are not permitted`)
  }
  return readFile(file, 'utf8')
}

function parseJsonc(source) {
  if (typeof source !== 'string') return null
  return JSON.parse(source.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n'))
}

async function collectArtifactState(root, head) {
  const relativePath = ARTIFACT_DIRECTORY + '/' + ARTIFACT_MANIFEST_NAME
  const manifestPath = path.join(root, relativePath)
  let manifest
  try {
    const manifestStat = await lstat(manifestPath)
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      throw new Error('candidate release manifest must be a regular file; symlinks are not permitted')
    }
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    const missing = error?.code === 'ENOENT'
    return {
      path: relativePath,
      present: false,
      sourceCommit: null,
      buildId: null,
      artifactDirectory: null,
      matchesHead: false,
      integrityVerified: false,
      integrityProblems: [missing ? 'candidate release manifest is missing' : (error?.message ?? 'unreadable_or_invalid_json')],
      problem: missing ? 'missing' : 'unreadable_or_invalid_json',
    }
  }

  const integrityProblems = validateManifestShape(manifest, { expectedArtifactDirectory: ARTIFACT_DIRECTORY })
  const addProblem = (message) => {
    if (!integrityProblems.includes(message)) integrityProblems.push(message)
  }
  const artifactRoot = path.join(root, ARTIFACT_DIRECTORY)

  try {
    const actual = computeArtifactHash(artifactRoot)
    if (manifest.artifactHash !== actual.artifactHash) {
      addProblem('artifact hash does not match the files currently in .output')
    }
    if (manifest.artifactFileCount !== actual.fileCount) {
      addProblem('artifact file count does not match the release manifest')
    }
    if (manifest.artifactByteCount !== actual.byteCount) {
      addProblem('artifact byte count does not match the release manifest')
    }

    const actualFiles = collectDeterministicFiles(artifactRoot, {
      excludedPaths: [ARTIFACT_MANIFEST_NAME],
      label: 'candidate artifact',
    })
    if (!manifestsMatch(manifest.artifactFiles, actualFiles)) {
      addProblem('per-file artifact hashes do not match the release manifest')
    }

    const sourceTreeHash = computeSourceTreeHash(root, head)
    if (manifest.sourceTreeHash !== sourceTreeHash) {
      addProblem('artifact source-tree hash does not match the current HEAD tree')
    }

    const productionConfigHash = computeFileHash(path.join(root, RELEASE_CONFIG_PATH))
    if (manifest.productionConfig?.sha256 !== productionConfigHash.sha256
      || manifest.productionConfig?.size !== productionConfigHash.size) {
      addProblem('production configuration hash does not match the release manifest')
    }
    const mediaConfigHash = computeFileHash(path.join(root, MEDIA_RELEASE_CONFIG_PATH))
    if (manifest.mediaConfig?.sha256 !== mediaConfigHash.sha256
      || manifest.mediaConfig?.size !== mediaConfigHash.size) {
      addProblem('media configuration hash does not match the release manifest')
    }

    for (const problem of validateProductionConfig(root)) {
      addProblem(`release configuration: ${problem}`)
    }
  } catch (error) {
    addProblem(`artifact integrity could not be verified (${error?.message ?? error})`)
  }

  return {
    path: relativePath,
    present: true,
    sourceCommit: typeof manifest?.sourceCommit === 'string' ? manifest.sourceCommit : null,
    buildId: typeof manifest?.buildId === 'string' ? manifest.buildId : null,
    artifactDirectory: typeof manifest?.artifactDirectory === 'string' ? manifest.artifactDirectory : null,
    matchesHead: manifest?.sourceCommit === head,
    artifactHash: typeof manifest?.artifactHash === 'string' ? manifest.artifactHash : null,
    integrityVerified: integrityProblems.length === 0,
    integrityProblems,
    problem: integrityProblems.length ? 'integrity_verification_failed' : null,
  }
}

/**
 * Derives the candidate assessment from the current tree instead of fixed
 * historical facts. `gates` and `blockers` are evaluated as recorded; the
 * configured `sourceCommit` and the sign-off commit are compared with HEAD so a
 * Phase A approval is never presented as approval of a later candidate.
 */
export function assessReleaseReadiness({
  head,
  worktreeFiles,
  releaseState,
  signoff,
  artifact,
  committedChanges,
}) {
  const gates = releaseState?.gates && typeof releaseState.gates === 'object' ? releaseState.gates : {}
  const blockers = releaseState?.blockers && typeof releaseState.blockers === 'object' ? releaseState.blockers : {}
  const configuredSourceCommit = typeof releaseState?.sourceCommit === 'string' ? releaseState.sourceCommit : null
  const releaseGateProblems = evaluateReleaseGates(releaseState, signoff)

  const modifiedTrackedCount = worktreeFiles.filter((file) => file.status !== '??').length
  const untrackedCount = worktreeFiles.filter((file) => file.status === '??').length
  const seen = new Set()
  const reasons = []
  const addReason = (reason) => {
    if (!seen.has(reason)) {
      seen.add(reason)
      reasons.push(reason)
    }
  }

  if (worktreeFiles.length) {
    addReason(`worktree is not clean: ${modifiedTrackedCount} modified tracked file(s) and ${untrackedCount} untracked file(s)`)
  }
  for (const problem of releaseGateProblems) addReason(problem)

  const signoffCommit = typeof signoff?.commit === 'string' ? signoff.commit : null
  const signoffPresent = signoff !== null && signoff !== undefined
  const signoffMatchesConfiguredSourceCommit = Boolean(
    signoffCommit && configuredSourceCommit && signoffCommit === configuredSourceCommit,
  )
  const signoffMatchesHead = Boolean(signoffCommit && signoffCommit === head)
  const configuredSourceCommitMatchesHead = Boolean(configuredSourceCommit && configuredSourceCommit === head)

  if (!signoffPresent) {
    addReason(`no release sign-off file exists; a new single-owner sign-off bound to HEAD ${short(head)} is required`)
  } else if (!signoffMatchesHead) {
    if (signoffCommit === PHASE_A_SIGNOFF_COMMIT) {
      addReason(`Phase A sign-off covers ${short(signoffCommit)}, not worktree HEAD ${short(head)}; it does not approve the current candidate`)
    } else {
      addReason(`sign-off commit ${short(signoffCommit) ?? 'missing'} does not match worktree HEAD ${short(head)}`)
    }
  }
  if (!configuredSourceCommitMatchesHead) {
    addReason(`release gate sourceCommit ${short(configuredSourceCommit) ?? 'missing'} differs from worktree HEAD ${short(head)}`)
  }
  if (signoffPresent && configuredSourceCommitMatchesHead && !signoffMatchesConfiguredSourceCommit) {
    addReason(`sign-off commit ${short(signoffCommit) ?? 'missing'} does not match configured sourceCommit ${short(configuredSourceCommit)}`)
  }

  const artifactPresent = artifact?.present === true
  const artifactMatchesHead = artifactPresent && artifact?.sourceCommit === head
  const artifactIntegrityProblems = Array.isArray(artifact?.integrityProblems) ? artifact.integrityProblems : null
  const artifactIntegrityVerified = artifactPresent
    && artifact?.integrityVerified === true
    && artifactIntegrityProblems !== null
    && artifactIntegrityProblems.length === 0
  if (!artifactPresent) {
    addReason(`candidate release artifact ${artifact?.path ?? '.output/release-manifest.json'} is missing for HEAD ${short(head)}`)
  } else if (!artifactMatchesHead) {
    addReason(`candidate release artifact was built from ${short(artifact.sourceCommit) ?? 'an unknown commit'}, not worktree HEAD ${short(head)}`)
  }
  for (const problem of artifactIntegrityProblems ?? []) {
    addReason(`candidate release artifact integrity: ${problem}`)
  }
  if (artifactPresent && !artifactIntegrityVerified && !(artifactIntegrityProblems?.length)) {
    addReason('candidate release artifact integrity has not been verified')
  }

  const conditions = {
    worktreeClean: worktreeFiles.length === 0,
    releaseGateValidationPassing: releaseGateProblems.length === 0,
    allGatesPassing: REQUIRED_GATES.every((id) => gates?.[id]?.pass === true),
    allBlockersClosed: REQUIRED_BLOCKERS.every((id) => blockers?.[id]?.closed === true),
    b1Closed: blockers?.B1?.closed === true,
    g1Passing: gates?.G1?.pass === true,
    configuredSourceCommitMatchesHead,
    signoffPresent,
    signoffMatchesConfiguredSourceCommit,
    signoffMatchesHead,
    candidateArtifactPresent: artifactPresent,
    candidateArtifactMatchesHead: artifactMatchesHead,
    candidateArtifactIntegrityVerified: artifactIntegrityVerified,
  }
  const ready = Object.values(conditions).every(Boolean)
  const signoffApprovesHead = releaseGateProblems.length === 0 && signoffMatchesHead
  const newCandidateApprovalRequired = !(signoffApprovesHead && configuredSourceCommitMatchesHead)

  return {
    status: ready ? 'ready' : 'blocked',
    exactDeployableIdentity: ready ? head : null,
    conditions,
    releaseGateProblems,
    phaseASignoff: {
      historicalCommit: PHASE_A_SIGNOFF_COMMIT,
      recordedCommit: signoffCommit,
      recordedDate: signoff?.roles?.applicationOwner?.date ?? null,
      approvedForPhaseACandidate: signoffCommit === PHASE_A_SIGNOFF_COMMIT,
      approvedForCurrentHead: signoffApprovesHead,
      note: signoffApprovesHead
        ? 'The recorded sign-off commit matches the current worktree HEAD.'
        : 'A Phase A sign-off, or any sign-off bound to a different commit, does not approve the current candidate.',
    },
    newCandidateApprovalRequired,
    nextRequiredAction: newCandidateApprovalRequired
      ? `Record a fresh single-owner sign-off pinned to the full current HEAD ${head ?? 'commit'} before release.`
      : null,
    reasons,
    sourceChangesToReconcile: {
      runtimeAffectingCommittedPaths: committedChanges.map((change) => change.path).filter((file) => isRuntimeAffectingPath(file)),
      runtimeAffectingLocalPaths: worktreeFiles.map((file) => file.path).filter((file) => isRuntimeAffectingPath(file)),
      deploymentCriticalCommittedPaths: committedChanges.map((change) => change.path).filter((file) => deploymentPaths.includes(file)),
      deploymentCriticalLocalPaths: worktreeFiles.map((file) => file.path).filter((file) => deploymentPaths.includes(file)),
      allOtherCommittedDiffPathsAreRecordedAbove: true,
      localTestsDocsAndConfigurationAreRecordedByStatusAndSha256: true,
    },
  }
}

async function resolveManifestOutput(root, outputArg) {
  const outputParts = typeof outputArg === 'string' ? outputArg.split('/') : []
  if (typeof outputArg !== 'string' || path.isAbsolute(outputArg) || outputArg.includes('\\')
    || outputParts.length !== 2 || outputParts[0] !== '.cache'
    || !outputParts[1] || outputParts[1] === '.' || outputParts[1] === '..') {
    throw new Error('Manifest output must be a direct child of .cache.')
  }
  const rootPath = path.resolve(root)
  const cacheDirectory = path.join(rootPath, '.cache')
  try {
    const cacheStat = await lstat(cacheDirectory)
    if (cacheStat.isSymbolicLink() || !cacheStat.isDirectory()) {
      throw new Error('Manifest output directory .cache must be a real directory, not a symlink.')
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const outputPath = path.join(cacheDirectory, outputParts[1])
  try {
    await lstat(outputPath)
    throw new Error(`Manifest output already exists; refusing to overwrite ${outputArg}.`)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  return { rootPath, cacheDirectory, outputPath }
}

/**
 * Writes the manifest through a revalidated `.cache` directory and an
 * exclusive final file. Node does not expose a portable openat/dirfd path API,
 * so a same-user process can still race the final realpath/open pair; run this
 * in a trusted worktree without concurrent local writers.
 */
export async function writeManifest(root, outputArg, manifest) {
  const { rootPath, cacheDirectory, outputPath } = await resolveManifestOutput(root, outputArg)
  try {
    await mkdir(cacheDirectory)
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
  const cacheStat = await lstat(cacheDirectory)
  if (cacheStat.isSymbolicLink() || !cacheStat.isDirectory()) {
    throw new Error('Manifest output directory .cache must be a real directory, not a symlink.')
  }
  const expectedCache = path.join(await realpath(rootPath), '.cache')
  const actualCache = await realpath(cacheDirectory)
  if (actualCache !== expectedCache) {
    throw new Error('Manifest output directory .cache must resolve inside the worktree.')
  }
  const handle = await open(outputPath, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(manifest, null, 2) + '\n')
    await handle.sync()
  } finally {
    await handle.close()
  }
  return outputPath
}

export async function buildManifest(root, options = {}) {
  const outputArg = options.outputArg ?? '.cache/b1-release-candidate-manifest.json'
  await resolveManifestOutput(root, outputArg)
  const releaseWrangler = parseJsonc(await readConfigTextIfPresent(
    path.join(root, 'wrangler.release.jsonc'),
    'production release config',
  ))
  const mediaWrangler = parseJsonc(await readConfigTextIfPresent(
    path.join(root, 'wrangler.media-release.jsonc'),
    'media release config',
  ))

  const head = git(root, ['rev-parse', 'HEAD']).trim()
  const branch = git(root, ['branch', '--show-current']).trim() || null
  const releaseState = (await readJsonIfPresent(path.join(root, 'docs/release-gates.json'))) ?? {}
  const signoff = await readJsonIfPresent(path.join(root, 'docs/release-signoff.json'))
  const configuredSourceCommit = typeof releaseState.sourceCommit === 'string' ? releaseState.sourceCommit : null

  let sourceCommitIsAncestor = false
  if (configuredSourceCommit) {
    try {
      execFileSync('git', ['-C', root, 'merge-base', '--is-ancestor', configuredSourceCommit, head], { stdio: 'ignore' })
      sourceCommitIsAncestor = true
    } catch {}
  }

  let committed = []
  if (configuredSourceCommit) {
    try {
      committed = git(root, ['diff', '--name-status', `${configuredSourceCommit}..${head}`], {
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .trim().split('\n').filter(Boolean).map((line) => {
          const tab = line.indexOf('\t')
          return { status: line.slice(0, tab), path: line.slice(tab + 1) }
        })
    } catch {}
  }

  const statusRaw = execFileSync('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { encoding: 'buffer' })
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
      const headBytes = execFileSync('git', ['-C', root, 'show', `HEAD:${relativePath}`], { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      headContentSha256 = sha256(headBytes)
    } catch {}
    let diffSha256 = null
    if (status !== '??') {
      const diffBytes = execFileSync('git', ['-C', root, 'diff', '--binary', '--', relativePath], { maxBuffer: 64 * 1024 * 1024 })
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

  const rootWrangler = await readJsonIfPresent(path.join(root, 'wrangler.json'))
  const gateCheckSource = await readTextIfPresent(path.join(root, 'scripts/release-gate.mjs'))
  const artifact = await collectArtifactState(root, head)
  const localRuntimeChanges = worktreeFiles.filter((file) => isRuntimeAffectingPath(file.path)).map((file) => file.path)

  const manifest = {
    schema: 'lantern-b1-release-candidate-manifest/v1',
    generatedAtUtc: new Date().toISOString(),
    worktree: path.basename(root),
    head: { commit: head, shortCommit: short(head), branch, detached: branch === null },
    releaseGate: {
      configuredSourceCommit,
      sourceCommitIsAncestor,
      effectiveCommitBehavior: gateCheckSource?.includes('rev-parse')
        ? 'release:check evaluates the pinned docs/release-gates.json and sign-off without substituting the current HEAD'
        : 'release-gate behavior could not be inspected; verify docs/release-gates.json sourceCommit directly',
      signoffPresent: signoff !== null,
      signoffCommit: typeof signoff?.commit === 'string' ? signoff.commit : null,
      gates: Object.fromEntries(Object.entries(releaseState.gates ?? {}).map(([id, gate]) => [id, { pass: gate.pass, blockers: gate.blockers ?? [] }])),
      b1: { closed: releaseState.blockers?.B1?.closed ?? null },
      g1: { pass: releaseState.gates?.G1?.pass ?? null },
    },
    committedChangesSinceConfiguredSource: {
      count: committed.length,
      files: committed,
    },
    // Historical snapshot only. It is retained for traceability and is not a
    // statement about the current worktree; see `workingTree` for live status.
    priorOwnerWorktreeInventoryAtB1FollowupStart: {
      historical: true,
      capturedFor: 'B1 follow-up start, 2026-12-08',
      supersededBy: 'workingTree',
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
      note: 'Historical inventory captured before cache recovery and B1 release-manifest/preflight tooling was added. It does not describe the current worktree.',
    },
    workingTree: {
      clean: worktreeFiles.length === 0,
      modifiedTrackedCount: worktreeFiles.filter((file) => file.status !== '??').length,
      untrackedCount: worktreeFiles.filter((file) => file.status === '??').length,
      files: worktreeFiles,
    },
    candidateArtifact: artifact,
    deploymentConfiguration: {
      localVerificationWrangler: rootWrangler
        ? {
            name: rootWrangler.name,
            remoteD1: (rootWrangler.d1_databases ?? []).some((db) => db.remote === true),
            remoteR2: (rootWrangler.r2_buckets ?? []).some((bucket) => bucket.remote === true),
            classification: 'local-only config; does not select production release configuration',
          }
        : {
            present: false,
            classification: 'local-only config is absent; it is not required for the release candidate',
          },
      releaseNuxt: releaseWrangler
        ? {
            name: releaseWrangler.name,
            main: releaseWrangler.main,
            assetsDirectory: releaseWrangler.assets?.directory,
            serviceBindings: releaseWrangler.services ?? [],
            productionWriteFlagPresent: Object.hasOwn(releaseWrangler.vars ?? {}, 'LANTERN_ENABLE_PRODUCTION_WRITES'),
            workersDev: releaseWrangler.workers_dev,
            previewUrls: releaseWrangler.preview_urls,
          }
        : null,
      releaseMedia: mediaWrangler
        ? {
            name: mediaWrangler.name,
            main: mediaWrangler.main,
            workersDev: mediaWrangler.workers_dev,
            previewUrls: mediaWrangler.preview_urls,
            d1BindingsDeclared: Boolean(mediaWrangler.d1_databases?.length),
            r2Bindings: mediaWrangler.r2_buckets ?? [],
          }
        : null,
      verificationBuildNotReleaseArtifact: {
        configuredOutputPath: '.cache/b1-nitro-output',
        releaseConfigExpectedOutputPath: releaseWrangler?.main ?? null,
        deployable: false,
        reason: 'isolated verification output does not populate the release config .output entrypoint/assets paths',
      },
    },
    releaseReadinessAssessment: assessReleaseReadiness({
      head,
      worktreeFiles,
      releaseState,
      signoff,
      artifact,
      committedChanges: committed,
    }),
  }

  if (localRuntimeChanges.length !== manifest.releaseReadinessAssessment.sourceChangesToReconcile.runtimeAffectingLocalPaths.length) {
    throw new Error('release readiness assessment did not record every local runtime change')
  }

  return manifest
}

async function main() {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const root = path.resolve(here, '..')
  const outputArg = process.argv[2] ?? '.cache/b1-release-candidate-manifest.json'
  const manifest = await buildManifest(root, { outputArg })
  const outputPath = await writeManifest(root, outputArg, manifest)
  console.log(path.relative(root, outputPath))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`B1 release candidate manifest failed: ${error?.message ?? error}`)
    process.exit(1)
  })
}
