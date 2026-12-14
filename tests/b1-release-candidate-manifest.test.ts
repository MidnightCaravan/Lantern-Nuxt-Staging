import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PHASE_A_SIGNOFF_COMMIT,
  assessReleaseReadiness,
  buildManifest,
} from '../scripts/b1-release-candidate-manifest.mjs'
import {
  createReadyState,
  createSingleOwnerSignoff,
  createTempGitRepo,
  git,
  writeJson,
  type TempGitRepo,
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

const baseAssessmentInput = {
  head: '1111111111111111111111111111111111111111',
  worktreeFiles: [],
  releaseState: {
    sourceCommit: '1111111111111111111111111111111111111111',
    gates: { G0: { pass: true }, G1: { pass: true }, G2: { pass: true }, G3: { pass: true } },
    blockers: { B1: { closed: true } },
  },
  signoff: { commit: '1111111111111111111111111111111111111111', roles: { applicationOwner: { date: '2026-12-14' } } },
  artifact: { path: '.output/release-manifest.json', present: true, sourceCommit: '1111111111111111111111111111111111111111' },
  committedChanges: [],
}

describe('B1 release candidate manifest assessment', () => {
  it('does not report a clean reconciled branch as dirty or as having open B1/G1, but still requires new candidate approval', async () => {
    const repo = createManifestRepo()
    commitReleaseControls(repo, { sourceCommit: PHASE_A_SIGNOFF_COMMIT })

    const manifest = await buildManifest(repo.root, { outputArg: '.cache/b1-release-candidate-manifest.json' })
    const assessment = manifest.releaseReadinessAssessment
    const reasons = assessment.reasons.join('\n')

    expect(manifest.workingTree.clean).toBe(true)
    expect(manifest.workingTree.modifiedTrackedCount).toBe(0)
    expect(manifest.workingTree.untrackedCount).toBe(0)
    expect(assessment.conditions.worktreeClean).toBe(true)
    expect(assessment.conditions.b1Closed).toBe(true)
    expect(assessment.conditions.g1Passing).toBe(true)
    expect(assessment.conditions.allGatesPassing).toBe(true)

    expect(reasons).not.toMatch(/worktree is not clean/i)
    expect(reasons).not.toMatch(/\bB1\b/)
    expect(reasons).not.toMatch(/\bG1\b/)
    expect(reasons).not.toMatch(/modified tracked|untracked/i)

    expect(assessment.status).toBe('blocked')
    expect(assessment.exactDeployableIdentity).toBeNull()
    expect(assessment.phaseASignoff.recordedCommit).toBe(PHASE_A_SIGNOFF_COMMIT)
    expect(assessment.phaseASignoff.approvedForPhaseACandidate).toBe(true)
    expect(assessment.phaseASignoff.approvedForCurrentHead).toBe(false)
    expect(assessment.newCandidateApprovalRequired).toBe(true)
    expect(assessment.nextRequiredAction).toContain(manifest.head.commit)
    expect(reasons).toMatch(/Phase A sign-off/)
    expect(reasons).toMatch(/does not approve the current candidate/)
    expect(assessment.nextRequiredAction).toMatch(/fresh single-owner sign-off/i)
    expect(reasons).toMatch(/candidate release artifact .* is missing/i)

    expect(manifest.priorOwnerWorktreeInventoryAtB1FollowupStart.historical).toBe(true)
    expect(manifest.priorOwnerWorktreeInventoryAtB1FollowupStart.supersededBy).toBe('workingTree')
    expect(JSON.stringify(manifest)).not.toContain('962cd95')
    expect(JSON.stringify(manifest)).not.toContain('6c63746')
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
    expect(reasons).toMatch(/G1: G1 is not passing/)
    expect(assessment.newCandidateApprovalRequired).toBe(true)
  })

  it('becomes ready only when HEAD, gates, sign-off, clean worktree, and candidate artifact all agree', () => {
    const ready = assessReleaseReadiness(baseAssessmentInput)

    expect(ready.status).toBe('ready')
    expect(ready.exactDeployableIdentity).toBe(baseAssessmentInput.head)
    expect(ready.newCandidateApprovalRequired).toBe(false)
    expect(ready.reasons).toEqual([])

    const staleArtifact = assessReleaseReadiness({
      ...baseAssessmentInput,
      artifact: { ...baseAssessmentInput.artifact, sourceCommit: PHASE_A_SIGNOFF_COMMIT },
    })
    expect(staleArtifact.status).toBe('blocked')
    expect(staleArtifact.reasons.join('\n')).toMatch(/candidate release artifact was built from/)
  })

  it('keeps a Phase A sign-off distinct from approval of a newer candidate', () => {
    const phaseA = assessReleaseReadiness({
      ...baseAssessmentInput,
      head: '2222222222222222222222222222222222222222',
      releaseState: { ...baseAssessmentInput.releaseState, sourceCommit: PHASE_A_SIGNOFF_COMMIT },
      signoff: { commit: PHASE_A_SIGNOFF_COMMIT, roles: { applicationOwner: { date: '2026-11-27' } } },
      artifact: { ...baseAssessmentInput.artifact, sourceCommit: '2222222222222222222222222222222222222222' },
    })

    expect(phaseA.status).toBe('blocked')
    expect(phaseA.phaseASignoff.approvedForPhaseACandidate).toBe(true)
    expect(phaseA.phaseASignoff.approvedForCurrentHead).toBe(false)
    expect(phaseA.newCandidateApprovalRequired).toBe(true)
    expect(phaseA.reasons.join('\n')).toMatch(/Phase A sign-off covers f62b0ab, not worktree HEAD 2222222/)
  })
})
