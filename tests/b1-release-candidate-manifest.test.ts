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
    approvalModel: 'single-owner',
    sourceCommit: '1111111111111111111111111111111111111111',
    gates: Object.fromEntries(['G0', 'G1', 'G2', 'G3'].map((id) => [id, { title: id, pass: true, evidence: 'fixture release evidence' }])),
    blockers: Object.fromEntries(['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7'].map((id) => [id, { title: id, closed: true, evidence: 'fixture release evidence' }])),
  },
  signoff: createSingleOwnerSignoff('1111111111111111111111111111111111111111'),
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
    expect(reasons).toMatch(/G1: G1 — fixture gate blocked/)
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
