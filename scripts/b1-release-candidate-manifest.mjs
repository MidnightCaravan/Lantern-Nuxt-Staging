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
  isValidCommitSha,
  manifestsMatch,
  readTrustedFile,
  readTrustedJson,
  validateManifestShape,
  validateProductionConfig,
} from './release-provenance.mjs'
import {
  RELEASE_GATE_COMMIT_BEHAVIOR,
  REQUIRED_BLOCKERS,
  REQUIRED_GATES,
  evaluateReleaseGates,
} from './release-gate-core.mjs'

export const PHASE_A_SIGNOFF_COMMIT = 'f62b0abada1ee5b3ba1b0397ae9bfead1245e9de'

const runtimePathPatterns = [
  /^app\//,
  /^public\//,
  /^server\//,
  /^lantern-media-release\//,
  /^(?:nuxt\.config\.ts|\.node-version|package\.json|package-lock\.json|wrangler\.release\.jsonc|wrangler\.media-release\.jsonc)$/,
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

const deploymentPathPatterns = [
  /^migrations\//,
  /^(?:scripts\/deploy-guard\.mjs|scripts\/migrate\.mjs|scripts\/migrations-core\.mjs)$/,
]

export function isDeploymentCriticalPath(file) {
  return typeof file === 'string'
    && (deploymentPaths.includes(file) || deploymentPathPatterns.some((pattern) => pattern.test(file)))
}

// Release-control-critical files construct the artifact, evaluate approval
// state, or verify a candidate. A control commit may update release records,
// documentation, tests, or unrelated helpers after the pinned application
// source, but changes to this explicit trust boundary require a fresh
// application source pin and owner sign-off before readiness can pass.
const releaseControlCriticalPaths = new Set([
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
])

export function isReleaseControlCriticalPath(file) {
  return typeof file === 'string' && releaseControlCriticalPaths.has(file)
}

export function isReleaseAffectingPath(file) {
  return isRuntimeAffectingPath(file)
    || isDeploymentCriticalPath(file)
    || isReleaseControlCriticalPath(file)
}

function git(root, args, options = {}) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', ...options })
}

function parseNameStatusZ(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '')
  if (!text) return []
  const tokens = text.split('\0')
  if (tokens.at(-1) === '') tokens.pop()
  if (tokens.length % 2 !== 0) throw new Error('git diff returned an incomplete name-status record')
  const changes = []
  for (let index = 0; index < tokens.length; index += 2) {
    const status = tokens[index]
    const relativePath = tokens[index + 1]
    if (!status || !/^[A-Z][0-9]*$/.test(status) || !relativePath) {
      throw new Error('git diff returned a malformed name-status record')
    }
    changes.push({ status, path: relativePath })
  }
  return changes
}

function inspectSourceHistory(root, applicationSourceCommit, controlCommit) {
  const result = {
    sourceCommitExists: false,
    sourceCommitIsAncestor: false,
    sourceHistoryInspectionVerified: false,
    committedChanges: [],
    sourceHistoryProblems: [],
  }
  if (!isValidCommitSha(applicationSourceCommit)) {
    result.sourceHistoryProblems.push('application source commit must be a full 40-character lowercase hexadecimal Git SHA')
    return result
  }
  if (!isValidCommitSha(controlCommit)) {
    result.sourceHistoryProblems.push('control commit could not be resolved to a full Git SHA')
    return result
  }

  try {
    execFileSync('git', ['-C', root, 'cat-file', '-e', `${applicationSourceCommit}^{commit}`], { stdio: 'ignore' })
    result.sourceCommitExists = true
  } catch (error) {
    result.sourceHistoryProblems.push(`application source commit ${short(applicationSourceCommit)} does not exist in this repository (${error?.message ?? error})`)
    return result
  }

  try {
    execFileSync(
      'git',
      ['-C', root, 'merge-base', '--is-ancestor', applicationSourceCommit, controlCommit],
      { stdio: 'ignore' },
    )
    result.sourceCommitIsAncestor = true
  } catch (error) {
    if (error?.status !== 1) {
      result.sourceHistoryProblems.push(`ancestor comparison failed (${error?.message ?? error})`)
    }
    return result
  }

  try {
    const raw = execFileSync(
      'git',
      [
        '-C', root, 'diff', '--name-status', '--no-renames', '-z',
        `${applicationSourceCommit}..${controlCommit}`,
      ],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    result.committedChanges = parseNameStatusZ(raw)
    result.sourceHistoryInspectionVerified = true
  } catch (error) {
    result.sourceHistoryProblems.push(`committed changes could not be enumerated (${error?.message ?? error})`)
  }
  return result
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function short(commit) {
  return typeof commit === 'string' ? commit.slice(0, 7) : null
}

function readTrustedJsonIfPresent(root, relativePath, label) {
  try {
    return readTrustedJson(root, relativePath, label)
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

function readTrustedTextIfPresent(root, relativePath, label) {
  try {
    return readTrustedFile(root, relativePath, label)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

async function collectArtifactState(root, applicationSourceCommit) {
  const relativePath = ARTIFACT_DIRECTORY + '/' + ARTIFACT_MANIFEST_NAME
  let manifest
  try {
    manifest = readTrustedJson(root, relativePath, 'candidate release manifest')
  } catch (error) {
    const missing = error?.code === 'ENOENT'
    return {
      path: relativePath,
      present: false,
      sourceCommit: null,
      buildId: null,
      artifactDirectory: null,
      matchesApplicationSourceCommit: false,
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

    const sourceTreeHash = computeSourceTreeHash(root, applicationSourceCommit)
    if (manifest.sourceTreeHash !== sourceTreeHash) {
      addProblem(`artifact source-tree hash does not match the application source commit ${short(applicationSourceCommit)} tree`)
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
    matchesApplicationSourceCommit: isValidCommitSha(applicationSourceCommit)
      && manifest?.sourceCommit === applicationSourceCommit,
    artifactHash: typeof manifest?.artifactHash === 'string' ? manifest.artifactHash : null,
    integrityVerified: integrityProblems.length === 0,
    integrityProblems,
    problem: integrityProblems.length ? 'integrity_verification_failed' : null,
  }
}

/**
 * Derives the candidate assessment from the pinned application source commit
 * and the current control checkout. The control commit may legitimately add
 * release records, documentation, tests, or unrelated helpers after the
 * immutable application source. It must not be substituted for that source,
 * and changes to runtime, deployment, or release-control-critical paths after
 * the source pin require a new source pin and owner sign-off.
 */
export function assessReleaseReadiness({
  head,
  controlCommit: controlCommitInput,
  worktreeFiles,
  releaseState,
  signoff,
  artifact,
  committedChanges,
  sourceCommitExists: sourceCommitExistsInput,
  sourceCommitIsAncestor: sourceCommitIsAncestorInput,
  sourceHistoryInspectionVerified: sourceHistoryInspectionVerifiedInput,
  sourceHistoryProblems,
}) {
  const gates = releaseState?.gates && typeof releaseState.gates === 'object' ? releaseState.gates : {}
  const blockers = releaseState?.blockers && typeof releaseState.blockers === 'object' ? releaseState.blockers : {}
  const applicationSourceCommit = typeof releaseState?.sourceCommit === 'string' ? releaseState.sourceCommit : null
  const controlCommit = typeof controlCommitInput === 'string'
    ? controlCommitInput
    : (typeof head === 'string' ? head : null)
  const releaseGateProblems = evaluateReleaseGates(releaseState, signoff)
  const worktreeEntries = Array.isArray(worktreeFiles)
    ? worktreeFiles.filter((file) => file && typeof file.path === 'string')
    : null

  const modifiedTrackedCount = worktreeEntries?.filter((file) => file.status !== '??').length ?? 0
  const untrackedCount = worktreeEntries?.filter((file) => file.status === '??').length ?? 0
  const seen = new Set()
  const reasons = []
  const addReason = (reason) => {
    if (!seen.has(reason)) {
      seen.add(reason)
      reasons.push(reason)
    }
  }

  if (!worktreeEntries) {
    addReason('working-tree status could not be determined; the worktree is UNVERIFIED')
  } else if (worktreeEntries.length) {
    addReason(`worktree is not clean: ${modifiedTrackedCount} modified tracked file(s) and ${untrackedCount} untracked file(s)`)
  }
  for (const problem of releaseGateProblems) addReason(problem)

  const applicationSourceCommitIsValid = isValidCommitSha(applicationSourceCommit)
  const controlCommitIsValid = isValidCommitSha(controlCommit)
  const sourceCommitExists = applicationSourceCommitIsValid && sourceCommitExistsInput === true
  const sourceCommitIsAncestor = applicationSourceCommitIsValid
    && controlCommitIsValid
    && sourceCommitExists
    && sourceCommitIsAncestorInput === true
  const committedChangeList = Array.isArray(committedChanges)
    && committedChanges.every((change) => change
      && typeof change.status === 'string'
      && typeof change.path === 'string'
      && change.path.length > 0)
    ? committedChanges
    : null
  const sourceHistoryInspectionVerified = applicationSourceCommitIsValid
    && controlCommitIsValid
    && sourceCommitExists
    && sourceCommitIsAncestor
    && sourceHistoryInspectionVerifiedInput === true
    && committedChangeList !== null
  const committedRuntimePaths = committedChangeList
    ? committedChangeList.map((change) => change.path).filter((file) => isRuntimeAffectingPath(file))
    : []
  const committedDeploymentPaths = committedChangeList
    ? committedChangeList.map((change) => change.path).filter((file) => isDeploymentCriticalPath(file))
    : []
  const committedReleaseControlPaths = committedChangeList
    ? committedChangeList.map((change) => change.path).filter((file) => isReleaseControlCriticalPath(file))
    : []
  const noReleaseControlChangesSinceSource = sourceHistoryInspectionVerified
    && committedReleaseControlPaths.length === 0
  const noRuntimeAffectingChangesSinceSource = sourceHistoryInspectionVerified
    && committedRuntimePaths.length === 0
    && committedDeploymentPaths.length === 0

  if (!applicationSourceCommitIsValid) {
    addReason(applicationSourceCommit
      ? `release gate sourceCommit ${short(applicationSourceCommit)} must be a full 40-character lowercase hexadecimal Git SHA`
      : 'release gate sourceCommit is missing; the application source identity is UNVERIFIED')
  } else if (!sourceCommitExists) {
    addReason(`application source commit ${short(applicationSourceCommit)} does not exist in this repository`)
  } else if (!controlCommitIsValid) {
    addReason('control commit could not be resolved to a full 40-character lowercase hexadecimal Git SHA; source history comparison is UNVERIFIED')
  } else if (!sourceCommitIsAncestor) {
    addReason(`application source commit ${short(applicationSourceCommit)} is not an ancestor of control commit ${short(controlCommit)}`)
  }
  if (applicationSourceCommitIsValid && sourceCommitExists && !sourceHistoryInspectionVerified) {
    const historyProblems = Array.isArray(sourceHistoryProblems)
      ? sourceHistoryProblems.filter((problem) => typeof problem === 'string' && problem.length > 0)
      : []
    for (const problem of historyProblems) addReason(`application source history: ${problem}`)
    if (!historyProblems.length) {
      addReason(`committed changes between application source commit ${short(applicationSourceCommit)} and control commit ${short(controlCommit)} could not be enumerated; source history comparison is UNVERIFIED`)
    }
  }
  if (sourceHistoryInspectionVerified && committedRuntimePaths.length) {
    addReason(`runtime-affecting changes committed after application source commit ${short(applicationSourceCommit)}: ${committedRuntimePaths.join(', ')}; a new application source pin and owner sign-off are required`)
  }
  if (sourceHistoryInspectionVerified && committedDeploymentPaths.length) {
    addReason(`deployment-critical changes committed after application source commit ${short(applicationSourceCommit)}: ${committedDeploymentPaths.join(', ')}; a new application source pin and owner sign-off are required`)
  }
  if (sourceHistoryInspectionVerified && committedReleaseControlPaths.length) {
    addReason(`release-control-critical changes committed after application source commit ${short(applicationSourceCommit)}: ${committedReleaseControlPaths.join(', ')}; a new application source pin and owner sign-off are required`)
  }

  const signoffCommit = typeof signoff?.commit === 'string' ? signoff.commit : null
  const signoffPresent = signoff !== null && signoff !== undefined
  const signoffMatchesApplicationSourceCommit = Boolean(
    signoffCommit && applicationSourceCommit && signoffCommit === applicationSourceCommit,
  )

  if (!signoffPresent) {
    addReason(`no release sign-off file exists; a new single-owner sign-off bound to application source commit ${short(applicationSourceCommit) ?? 'missing'} is required`)
  } else if (!signoffMatchesApplicationSourceCommit) {
    if (signoffCommit === PHASE_A_SIGNOFF_COMMIT) {
      addReason(`Phase A sign-off covers ${short(signoffCommit)}, not application source commit ${short(applicationSourceCommit) ?? 'missing'}; it does not approve the current candidate`)
    } else {
      addReason(`sign-off commit ${short(signoffCommit) ?? 'missing'} does not match application source commit ${short(applicationSourceCommit) ?? 'missing'}`)
    }
  }

  const artifactPresent = artifact?.present === true
  const artifactMatchesApplicationSourceCommit = artifactPresent
    && applicationSourceCommitIsValid
    && artifact?.sourceCommit === applicationSourceCommit
  const artifactIntegrityProblems = Array.isArray(artifact?.integrityProblems) ? artifact.integrityProblems : null
  const artifactIntegrityVerified = artifactPresent
    && artifact?.integrityVerified === true
    && artifactIntegrityProblems !== null
    && artifactIntegrityProblems.length === 0
  if (!artifactPresent) {
    addReason(`candidate release artifact ${artifact?.path ?? '.output/release-manifest.json'} is missing for application source commit ${short(applicationSourceCommit) ?? 'missing'}`)
  } else if (!artifactMatchesApplicationSourceCommit) {
    addReason(`candidate release artifact was built from ${short(artifact.sourceCommit) ?? 'an unknown commit'}, not application source commit ${short(applicationSourceCommit) ?? 'missing'}`)
  }
  for (const problem of artifactIntegrityProblems ?? []) {
    addReason(`candidate release artifact integrity: ${problem}`)
  }
  if (artifactPresent && !artifactIntegrityVerified && !(artifactIntegrityProblems?.length)) {
    addReason('candidate release artifact integrity has not been verified')
  }

  const conditions = {
    worktreeClean: worktreeEntries !== null && worktreeEntries.length === 0,
    releaseGateValidationPassing: releaseGateProblems.length === 0,
    allGatesPassing: REQUIRED_GATES.every((id) => gates?.[id]?.pass === true),
    allBlockersClosed: REQUIRED_BLOCKERS.every((id) => blockers?.[id]?.closed === true),
    b1Closed: blockers?.B1?.closed === true,
    g1Passing: gates?.G1?.pass === true,
    applicationSourceCommitIsValid,
    controlCommitIsValid,
    sourceCommitExists,
    sourceCommitIsAncestor,
    sourceHistoryInspectionVerified,
    noRuntimeAffectingChangesSinceSource,
    noReleaseControlChangesSinceSource,
    signoffPresent,
    signoffMatchesApplicationSourceCommit,
    candidateArtifactPresent: artifactPresent,
    candidateArtifactMatchesApplicationSourceCommit: artifactMatchesApplicationSourceCommit,
    candidateArtifactIntegrityVerified: artifactIntegrityVerified,
  }
  const ready = Object.values(conditions).every(Boolean)
  const signoffApprovesApplicationSource = releaseGateProblems.length === 0 && signoffMatchesApplicationSourceCommit
  const sourceHistoryIsApproved = applicationSourceCommitIsValid
    && sourceCommitExists
    && sourceCommitIsAncestor
    && sourceHistoryInspectionVerified
    && noRuntimeAffectingChangesSinceSource
    && noReleaseControlChangesSinceSource
  const newCandidateApprovalRequired = !(signoffApprovesApplicationSource && sourceHistoryIsApproved)

  let nextRequiredAction = null
  if (newCandidateApprovalRequired) {
    if (!applicationSourceCommitIsValid || !sourceCommitExists) {
      nextRequiredAction = 'Correct docs/release-gates.json#sourceCommit to a full existing application source commit and record a fresh single-owner sign-off pinned to that commit before release.'
    } else if (!sourceCommitIsAncestor || !sourceHistoryInspectionVerified) {
      nextRequiredAction = `Verify the application source history against control commit ${controlCommit ?? 'commit'} and record a fresh single-owner sign-off pinned to the full application source commit ${applicationSourceCommit} before release.`
    } else if (!noRuntimeAffectingChangesSinceSource || !noReleaseControlChangesSinceSource) {
      nextRequiredAction = 'Pin a new full application source commit containing the approved runtime, deployment, or release-control changes and record a fresh single-owner sign-off bound to that commit before release.'
    } else {
      nextRequiredAction = `Record a fresh single-owner sign-off pinned to the full application source commit ${applicationSourceCommit} before release.`
    }
  }

  return {
    status: ready ? 'ready' : 'blocked',
    applicationSourceCommit,
    controlCommit,
    exactDeployableIdentity: ready ? applicationSourceCommit : null,
    conditions,
    releaseGateProblems,
    phaseASignoff: {
      historicalCommit: PHASE_A_SIGNOFF_COMMIT,
      recordedCommit: signoffCommit,
      recordedDate: signoff?.roles?.applicationOwner?.date ?? null,
      approvedForPhaseACandidate: signoffCommit === PHASE_A_SIGNOFF_COMMIT,
      approvedForApplicationSourceCommit: signoffApprovesApplicationSource,
      approvedForApplicationCandidate: signoffApprovesApplicationSource,
      note: signoffApprovesApplicationSource
        ? `The recorded sign-off commit matches the approved application source commit ${short(applicationSourceCommit)}; later clean control commits do not invalidate that approval.`
        : 'A Phase A sign-off, or any sign-off bound to a different application source commit, does not approve the current application candidate.',
    },
    newCandidateApprovalRequired,
    nextRequiredAction,
    reasons,
    sourceChangesToReconcile: {
      runtimeAffectingCommittedPaths: committedRuntimePaths,
      runtimeAffectingLocalPaths: worktreeEntries?.map((file) => file.path).filter((file) => isRuntimeAffectingPath(file)) ?? [],
      deploymentCriticalCommittedPaths: committedDeploymentPaths,
      deploymentCriticalLocalPaths: worktreeEntries?.map((file) => file.path).filter((file) => isDeploymentCriticalPath(file)) ?? [],
      releaseControlCriticalCommittedPaths: committedReleaseControlPaths,
      releaseControlCriticalLocalPaths: worktreeEntries?.map((file) => file.path).filter((file) => isReleaseControlCriticalPath(file)) ?? [],
      committedChangesInspected: sourceHistoryInspectionVerified,
      allOtherCommittedDiffPathsAreRecordedAbove: sourceHistoryInspectionVerified,
      localTestsDocsAndConfigurationAreRecordedByStatusAndSha256: worktreeEntries !== null,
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
  const rootWranglerSource = readTrustedTextIfPresent(
    root,
    'wrangler.jsonc',
    'local verification wrangler config',
  )
  const rootWrangler = rootWranglerSource === null ? null : parseJsonc(rootWranglerSource)
  // Validate the release gate entrypoint through the trusted regular-file
  // helper as well; evaluation itself imports release-gate-core directly, so
  // this digest is provenance evidence rather than a substring heuristic.
  const releaseGateScript = readTrustedTextIfPresent(
    root,
    'scripts/release-gate.mjs',
    'release gate script',
  )

  const controlCommit = git(root, ['rev-parse', 'HEAD']).trim()
  const branch = git(root, ['branch', '--show-current']).trim() || null
  const releaseState = readTrustedJsonIfPresent(root, 'docs/release-gates.json', 'release state') ?? {}
  const signoff = readTrustedJsonIfPresent(root, 'docs/release-signoff.json', 'release sign-off')
  const applicationSourceCommit = typeof releaseState.sourceCommit === 'string' ? releaseState.sourceCommit : null
  const sourceHistory = inspectSourceHistory(root, applicationSourceCommit, controlCommit)
  const committed = sourceHistory.committedChanges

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

  const artifact = await collectArtifactState(root, applicationSourceCommit)
  const localRuntimeChanges = worktreeFiles.filter((file) => isRuntimeAffectingPath(file.path)).map((file) => file.path)
  const localDeploymentChanges = worktreeFiles.filter((file) => isDeploymentCriticalPath(file.path)).map((file) => file.path)
  const localReleaseControlChanges = worktreeFiles.filter((file) => isReleaseControlCriticalPath(file.path)).map((file) => file.path)

  const manifest = {
    schema: 'lantern-b1-release-candidate-manifest/v1',
    generatedAtUtc: new Date().toISOString(),
    worktree: path.basename(root),
    applicationSourceCommit,
    controlCommit,
    head: { commit: controlCommit, shortCommit: short(controlCommit), branch, detached: branch === null },
    releaseGate: {
      applicationSourceCommit,
      controlCommit,
      sourceCommitExists: sourceHistory.sourceCommitExists,
      sourceCommitIsAncestor: sourceHistory.sourceCommitIsAncestor,
      sourceHistoryInspectionVerified: sourceHistory.sourceHistoryInspectionVerified,
      sourceHistoryProblems: sourceHistory.sourceHistoryProblems,
      effectiveCommitBehavior: RELEASE_GATE_COMMIT_BEHAVIOR,
      entrypoint: {
        path: 'scripts/release-gate.mjs',
        sha256: releaseGateScript === null ? null : sha256(Buffer.from(releaseGateScript)),
      },
      signoffPresent: signoff !== null,
      signoffCommit: typeof signoff?.commit === 'string' ? signoff.commit : null,
      gates: Object.fromEntries(Object.entries(releaseState.gates ?? {}).map(([id, gate]) => [id, { pass: gate.pass, blockers: gate.blockers ?? [] }])),
      b1: { closed: releaseState.blockers?.B1?.closed ?? null },
      g1: { pass: releaseState.gates?.G1?.pass ?? null },
    },
    committedChangesSinceApplicationSource: {
      historyInspectionVerified: sourceHistory.sourceHistoryInspectionVerified,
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
      controlCommit,
      head: controlCommit,
      worktreeFiles,
      releaseState,
      signoff,
      artifact,
      committedChanges: committed,
      sourceCommitExists: sourceHistory.sourceCommitExists,
      sourceCommitIsAncestor: sourceHistory.sourceCommitIsAncestor,
      sourceHistoryInspectionVerified: sourceHistory.sourceHistoryInspectionVerified,
      sourceHistoryProblems: sourceHistory.sourceHistoryProblems,
    }),
  }

  if (localRuntimeChanges.length !== manifest.releaseReadinessAssessment.sourceChangesToReconcile.runtimeAffectingLocalPaths.length) {
    throw new Error('release readiness assessment did not record every local runtime change')
  }
  if (localDeploymentChanges.length !== manifest.releaseReadinessAssessment.sourceChangesToReconcile.deploymentCriticalLocalPaths.length) {
    throw new Error('release readiness assessment did not record every local deployment-critical change')
  }
  if (localReleaseControlChanges.length !== manifest.releaseReadinessAssessment.sourceChangesToReconcile.releaseControlCriticalLocalPaths.length) {
    throw new Error('release readiness assessment did not record every local release-control-critical change')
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
