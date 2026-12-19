# Lantern completion sprint — 2026-12-07

**Status:** locally actionable work complete. **Release remains NOT READY.**
**Scope:** authentication completion, migration status verification, documentation
correction, release-gate review, and full local verification. No deploy, no
production write, no remote Wrangler operation, no commit or push.

## 1. Environment identity

| Item | Value |
|---|---|
| Worktree | `~/.local/share/opencode/worktree/5d95ba/lantern-t39-05-browser-verification` |
| Git state | detached `HEAD` at `6c63746` (`Integrate reviewed Task 5K.37 Lantern parity fixes`, 2026-11-30) |
| Uncommitted work | preserved (see §2); pre-existing modified and untracked paths were not reverted |
| Documented release target | `docs/release-gates.json` `sourceCommit` = `962cd95` (ancestor of `6c63746`) |
| Documented production source | Version 53 at 100% in deployment `053ded69-4ea0-478b-9f0f-aec14e091876`, recorded as built from `f62b0ab` by `516effa` on `origin/main`; Nuxt confirmed live 2026-12-13 (§18). The commit link is documented, not artifact-bound. |
| Runtime | Node `v24.21.0`, local Nitro dev server on `127.0.0.1:8791` with `wrangler.json` (`remote: false`) |
| Production access | none: no D1/R2/Worker/DNS read or write, no `.dev.vars` inspection |

Verification date: 2026-12-07 (UTC). Local evidence only; it is not a production
proof and is not attached to the release commit.

## 2. Changes made in this sprint

No application behavior changed.

| File | Change |
|---|---|
| `tests/auth-login-environment.test.ts` | Added 4 session-lifecycle regression tests (§3), for 16 tests in this file. |
| `tests/index-application-script.test.ts` | Set a per-file 20 s test budget. The cases spawn the real script with stub `npx`/`curl`; under parallel full-suite load one case exceeded the default 5 s and produced a load-dependent failure. No assertion changed. |
| `docs/PARITY_HARNESS.md` | Replaced the stale `121 passing tests / 15 files` count with the dated current result; the Production authentication policy paragraph from the earlier uncommitted edit is retained, and new coverage bullets were added. |
| `docs/CUTOVER_READINESS.md` | Added the 2026-12-07 local verification line, current test counts in the evidence table, and §9. |
| `docs/COMPLETION_SPRINT_20261207.md` | This record. |
| `docs/REMAINING_DIFFERENCES_20261121.md` | Dated 2026-12-07 addendum: preserved difference, browser-automation status, corrected counts. |

Earlier uncommitted work preserved untouched: `app/pages/login.vue`,
`server/utils/lantern-writes.ts`, `server/utils/lantern-auth.ts`,
`server/api/auth/csrf.get.ts`, `tests/auth.test.ts`,
`tests/auth-csrf-browser.test.ts`, `scripts/browser-csrf-check.mjs`,
`wrangler.json`.

## 3. Phase 1 — authentication proof matrix

Isolated fake D1/R2 only. Each environment-selection case runs two separate fake
databases and records every SQL statement sent to each binding.

| Required proof | Evidence | Result |
|---|---|---|
| Valid Staging sign-in | `tests/auth.test.ts` ("issues a staging session…"), `tests/auth-login-environment.test.ts` | VERIFIED |
| Staging database selection | `auth-login-environment`: staging receives the `users` lookup, Production receives zero statements | VERIFIED |
| Password verification | `auth.test.ts` PBKDF2 round-trip, Flask-generated hash, wrong-password 401; `lantern-auth.ts:verifyLanternPasswordHash` | VERIFIED |
| Email verification enforcement | `auth.test.ts` unverified 403 `STAGING_EMAIL_NOT_VERIFIED`; `auth-login-environment` staging and enabled-Production codes | VERIFIED |
| Session creation | `auth-login-environment`: HttpOnly, `SameSite=Lax`, `Path=/`, no `Max-Age`/`Expires` | VERIFIED |
| `/api/auth/me` resolution | `auth.test.ts:117`, `auth-login-environment` staging and enabled-Production claims | VERIFIED |
| Persistence across requests | **new** `auth-login-environment`: two sequential `/api/auth/me` calls plus `/api/studio/profile` on one cookie; no cookie re-issue | VERIFIED |
| Logout and invalidation | `auth.test.ts:215` deletion cookie; **new** test applies the deletion and proves `/api/auth/me` → `{user:null}` | VERIFIED |
| Production login rejected before access | **new** `auth-login-environment`: 409 with zero statements on either binding, no cookie, no rate-limit counter; repeated attempts and omitted `database` too | VERIFIED |
| No Production writes | `tests/write-isolation.test.ts` (190 tests) plus the statement tripwire in the new cases | VERIFIED |
| Forged session payload rejected | **new**: altered `uid` with the original signature and a malformed token both resolve to `{user:null}` | VERIFIED |

Focused auth run: **9 files / 104 tests passed** (`auth`, `auth-login-environment`,
`auth-csrf-browser`, `auth-parity-batch-20261122`, `auth-token-flows`,
`auth-middleware-cache`, `auth-middleware-session`, `rate-limits`,
`account-lifecycle-batch-20261122`).

## 4. Phase 2 — migration completion status

Existing tests were mapped to every priority area; no confirmed application
defect was found, so no application code was changed. Percentages or completion
claims are deliberately not asserted; each row names the handler and its proof.

| Domain | Handler(s) | Existing verification | Status |
|---|---|---|---|
| Registration and email verification | `auth/register.post.ts`, `auth/verify.get/post.ts` | `auth.test.ts`, `auth-token-flows.test.ts`, `account-lifecycle-batch-20261122.test.ts` | VERIFIED PARITY |
| Password reset and resend | `auth/forgot-password.post.ts`, `auth/resend-verification.post.ts`, `auth/reset-password/[token].*` | `auth-token-flows.test.ts` (issue, expiry, replay, rollback, race, CSRF) | VERIFIED PARITY |
| Studio creation, edit, delete | `studio/**` | `studio-profile-and-creation`, `work-ownership`, `novel-chapters`, `comic-episode-create` | VERIFIED PARITY |
| Episode save and publish | `comic/**`, `studio/**/publish.post.ts` | `comic-pages`, `publishing`, `comic-read-access` | VERIFIED PARITY |
| Image and video upload | `thumbnail-direct.put.ts`, `video-direct.put.ts`, `video-multipart/**` | `thumbnail-uploads`, `thumbnail-direct-parity`, `video-uploads`, `upload-edge-parity-20261122` | VERIFIED PARITY |
| D1 and R2 persistence | all mutation handlers | `write-isolation.test.ts` (190 tests, tripwired production bindings) | VERIFIED |
| Route and response parity | `docs/parity-route-map.json` | `npm run parity:routes`: 48 routes, `gap=0`, no stale evidence | VERIFIED COVERAGE (not behavioral proof) |
| Error handling and auth middleware | `app/middleware/auth.ts`, `app/error.vue`, identity helpers | `auth-middleware-session`, `auth-middleware-cache`, `missing-resource-404`, `auth-login-environment` | VERIFIED PARITY, one preserved difference (§6) |
| Template/flash copy | pages and components | `flask-template-copy`, `flask-flash-parity`, `presentation-parity`, `profile-link-parity` | VERIFIED PARITY |

Route coverage remains limited to the 48 inventoried Flask routes; legacy Worker
branches are still outside that inventory (documented limitation, unchanged).

## 5. Phase 3 — documentation corrections

1. `docs/PARITY_HARNESS.md`: stale `121 tests / 15 files` → **579 tests / 52
   files**, dated 2026-12-07 with the worktree/commit boundary and the explicit
   warning that the count is a dated observation.
2. `docs/PARITY_HARNESS.md`: Production authentication now states the implemented
   fail-closed policy (409 before Production D1 access).
3. `docs/CUTOVER_READINESS.md`: current local run recorded without rewriting the
   November evidence; gate status unchanged.
4. `docs/REMAINING_DIFFERENCES_20261121.md`: browser automation status updated
   (Safari remote automation now usable for scripted checks) and the preserved
   session difference recorded.
5. Historical A1 documents keep their dated counts (29 files / 253 tests) and are
   explicitly labelled historic; they were not rewritten.

## 6. Preserved behavioral difference (needs an owner decision, not changed)

`app/middleware/auth.ts` and `server/api/auth/me.get.ts` re-read the account row
and require `email_verified === 1` before treating a session as authenticated.
Flask's `login_required` (`src/app.py:186-203`) only checks that `user_id` exists
in the session.

- Reachability: unverified users cannot obtain a session at all (login blocks
  them), so this only differs if verification is revoked after sign-in.
- Impact: low; the Nuxt behavior is stricter and cannot grant access Flask
  denies.
- Disposition: PRESERVED. Changing it would alter approved authentication
  behavior without owner instruction; flagged for decision because the sprint
  asks for exact Flask parity.

## 7. Phase 4 — release gates

`npm run release:check` → **NOT READY**. `docs/release-gates.json` was not
modified: it describes release commit `962cd95`, and this sprint produced local
worktree evidence only.

| Gate | Status | Acceptance criteria | Why it remains open |
|---|---|---|---|
| G0 — Staging behavioral parity | **PASS** (at `962cd95`) | `npm run verify` green at the release commit | Current run is at `6c63746` with uncommitted changes; not a commit-level release proof |
| G1 — Operational readiness | **BLOCKED** | B1 closed plus verified operational evidence | B1 open |
| G2 — Release controls | **PASS** | Rollback rehearsal closed and `npm run release:check` wired | B7 closed by owner acceptance on 2026-11-27 |
| G3 — Explicit sign-off | **OPEN** | `docs/release-signoff.json` with four approved roles matching `sourceCommit` | File absent; approval must be genuine and cannot be manufactured |
| B1 — Nuxt production media Service Binding activation and runtime verification | **OPEN** | Confirm the live activation record, obtain positive Workers Cache evidence, and verify the `/media` Service Binding path at runtime | Activation is reconciled and Nuxt is confirmed live (§18); the deployed commit is documented but not artifact-bound, Workers Cache metadata is null, and the deployed tree differs from the worktree |

Production sign-in remains fail-closed: login selecting Production returns 409
before Production D1 is read or written (`LANTERN_ENABLE_PRODUCTION_WRITES`
absent).

## 8. Phase 5 — verification results (2026-12-07)

| Check | Result |
|---|---|
| Focused authentication | 9 files / **104 tests passed** |
| `npm run parity:routes` | 48 routes; `vendor=2, api=29, covered=11, alias=4, embedded=2`; **no gaps or stale evidence** |
| `npm run verify` (parity + full suite + build) | **52 files / 579 tests passed**; Nuxt build complete |
| `npm run release:check` | Runs; **NOT READY** (B1, G1, G3, missing sign-off) |
| Live local dev-server probe | `POST /api/auth/login` with `database:"production"` → HTTP 409 "Production sign-in is disabled in this Nuxt staging build."; `/login` SSR shows the corrected copy |
| `git diff --check` | clean |

No test was weakened to reach green. The only timing change is the per-file
budget in `tests/index-application-script.test.ts`, whose cases passed when run
alone before and after the change.

## 9. Owner decisions required

1. **Release commit:** choose the commit that `sourceCommit` and the sign-off
   must reference (`962cd95` today; current HEAD `6c63746` carries later,
   uncommitted work).
2. **B1 authorization:** explicitly authorize, or keep deferring, the Nuxt
   `lantern` production deployment, `LANTERN_MEDIA_ORIGIN` activation, live
   media privacy verification, and runtime proof.
3. **Session verification rule:** confirm the stricter `/api/auth/me` +
   middleware `email_verified` re-check is intended, or request Flask-exact
   behavior (which would only matter if verification were revoked mid-session).
4. **G3 sign-off:** supply genuine approvals for application owner, Cloudflare
   infrastructure, auth/security, and release manager when the release commit is
   fixed. No approval is recorded or implied by this document.
5. **Production sign-in policy:** confirm Production sign-in stays disabled until
   a separately approved cutover enables `LANTERN_ENABLE_PRODUCTION_WRITES`.

## 10. Residual limitations (unchanged, cannot be closed here)

- Real outbound verification/reset email delivery: no mail credentials were read.
- Content created after the September Flask export: no newer genuine source.
- Full human visual/browser pass: scripted Safari checks are possible now, but no
  human visual review was performed.
- Published-work display order for migrated works: original timestamps are not
  exposed by any available source.
- Legacy Worker URL inventory: `gap=0` covers the 48 inventoried Flask routes
  only.
- Live production media privacy/access settings and Nuxt production runtime:
  require authorized production work (B1).
- Production login, Production sessions, and Production mutations: intentionally
  disabled in this staging build.
- Some referenced public-catalog evidence (`docs/public-catalog-20261122/POST_RESTORATION_PUBLIC_VERIFICATION.md`
  and `scripts/final-public-delivery-verification.mjs`) exists only as untracked
  files in the main checkout, not in this worktree. It was not copied or
  re-run, because that evidence predates this sprint and re-running it would
  read a remote staging deployment outside this sprint's authorization.

## 11. Verdict

**NOT READY** for production cutover. All locally actionable authentication,
verification, and documentation work in this sprint is complete and evidenced;
release readiness is blocked only by the owner-authorized production items B1/G1
and the genuine G3 sign-off.

## 12. B1 production cutover preparation follow-up — 2026-12-08

**Status: preparation advanced; production remains NOT READY and unchanged.**
This follow-up records local evidence only. No Cloudflare remote command,
production request, deployment, secret inspection, data access, commit, or push
was performed.

### Worktree and source reconciliation

- Worktree: `lantern-t39-05-browser-verification`, detached `HEAD`
  `6c63746cdfa16970b8b9fc09a02bf8f13186dccd`, associated local branch pointer
  `lantern/release-candidate-task5k39-20261130`.
- `docs/release-gates.json` still selects `962cd95`. It is an ancestor of
  `6c63746`, not the current worktree commit. The worktree has nine modified
  tracked files and five untracked files; all were present before this follow-up
  and preserved.
- The intended A1 deploy configuration is `wrangler.release.jsonc` plus the
  built Nuxt output. It declares Worker `lantern`, production D1
  `bf50e1be-81d7-4cd1-b082-8aa03a784860`, production R2 `lantern-media`,
  `LANTERN_MEDIA_ORIGIN` → `lantern-media`, `workers_dev: true`,
  `preview_urls: false`, and no production-write flag. These are template
  declarations, not verification of current live production bindings.
- `wrangler.media-release.jsonc` declares private Worker `lantern-media` with
  only R2 `lantern-media`, `workers_dev: false`, `preview_urls: false`, and no
  D1, Service Binding, route, domain, or trigger. Its source hash is
  `c422792e97527bb298a885f9ad38a75fd5237047733c14aee3257ae5b27c86d6`, equal
  to the rehearsal source hash; `cmp` confirmed byte identity.
- There is no clean, commit-matched release artifact: the selected release
  commit is stale relative to HEAD, and HEAD has local changes. Choosing the
  source commit and producing a clean approved artifact remain release-owner
  actions; no local change was committed to manufacture one.

### Local verification and security review

- `npm run parity:routes`: 48 Flask routes, no route gaps or stale evidence.
- Standard `npm run verify` could not start Vitest because shared
  `node_modules/.vite-temp` is not writable in this worktree. Running
  `npm test -- --configLoader runner` avoided that tool-cache write: **52 test
  files / 579 tests passed**, including auth, browser CSRF, release
  configuration, Service Binding configuration, and production write-isolation
  coverage.
- `npm run build` was attempted but Nuxt could not create its lock file under
  shared `node_modules/.cache/nuxt/.nuxt` (`EPERM`). No build-green result is
  claimed for this follow-up. The 2026-12-07 build belongs to the then-current
  worktree state and is not evidence for an exact release artifact.
- `npm run release:check`: **NOT READY**, as intended. G1/B1 remains open because
  live `lantern-media` privacy/access settings and production Nuxt
  binding/runtime evidence are absent. G3 remains open because
  `docs/release-signoff.json` is absent. This gate result did not deploy
  anything.
- Authentication and media privacy review: local evidence confirms production
  login/write paths fail closed unless production writes are enabled; auth tests
  cover password/session/cookie, CSRF, login isolation, and production-write
  tripwires. The production session-secret name was reported absent from the
  2026-11-25 inventory and must be rechecked by an authorized operator without
  revealing its value. The release template omits the write-enable flag. Media
  forwarding uses `LANTERN_MEDIA_ORIGIN` when present, and the production media
  Worker template is R2-only. These local checks do not verify live Cloudflare
  settings, production secret presence, account-level exposure, deployed-version
  binding metadata, or an end-to-end production media response.

### Deployment, health, and rollback preparation

The existing `docs/CUTOVER_RUNBOOK.md` contains the approved A1 sequence,
post-activation root/login/auth/media/verification-alias health checks,
monitoring triggers, and same-Worker rollback procedure. The recorded rollback
target `93be1fa1-8ac2-49c7-adf3-2682b3be8365` is historical and must be confirmed
against live deployment state immediately before any separately approved
window. Runbook execution, production health requests, and rollback remain
unperformed.

### Current gate and exact prerequisites

- **B1: OPEN.** Read-only Cloudflare verification is required for current
  production Worker versions/bindings, media Worker privacy/access settings,
  and the production session-secret name's presence (never its value). After a
  clean commit-matched artifact is selected and G3 approvals are recorded, a
  separately approved deployment window must activate the Service Binding and
  collect the approved runtime smoke evidence.
- **G1: BLOCKED.** Live configuration and production runtime evidence are
  outstanding.
- **G3: PENDING.** Genuine approvals from application owner, Cloudflare
  infrastructure, auth/security, and release manager must be bound to the exact
  chosen commit in `docs/release-signoff.json`.
- No production configuration or data was changed. The release gate remains
  fail-closed; this record grants no authorization to deploy, switch traffic,
  alter secrets, enable writes, or roll back.

## 13. Local verification recovery and Cloudflare preflight — 2026-12-08

### Shared dependency/cache diagnosis and fix

- `node_modules` is a symlink to
  `/Users/christian/.local/share/opencode/worktree/5d95ba/lantern-email-compat-bfdba09/node_modules`.
  Its `.vite-temp` and Nuxt lock/cache directories resolve into that shared
  target, which is not writable from this worktree. The symlink and installed
  dependencies were left intact; no chmod, chown, or package installation was
  performed.
- `vitest.config.ts` now sets Vite `cacheDir` to `.cache/vitest`, and the test
  script uses Vitest's supported `--configLoader runner` option to avoid Vite's
  bundled-config temporary file under `node_modules/.vite-temp`.
- `nuxt.config.ts` now supports `LANTERN_NUXT_BUILD_DIR` and
  `LANTERN_NITRO_OUTPUT_DIR`, defaulting to the normal `.nuxt` and `.output`
  locations. This allows verification builds to isolate their generated files
  from a running dev server and from the shared dependency cache.
- The verification invocation used
  `NUXT_IGNORE_LOCK=1 LANTERN_NUXT_BUILD_DIR=.cache/b1-nuxt-build LANTERN_NITRO_OUTPUT_DIR=.cache/b1-nitro-output npm run verify`.
  Locking was disabled only for this build because Nuxt stores output locks
  under shared `node_modules`; the build and Nitro output directories were
  unique local paths, so they did not overlap the active server or existing
  `.output` artifact.
- Result: **passed** — 48 route dispositions / no gaps, **52 test files / 579
  tests**, and successful Nuxt/Nitro Cloudflare Module build. Build and Vite
  caches resolve under this worktree's `.cache/`; generated Wrangler metadata
  resolves under this worktree's `.wrangler/`. `git diff --check` passed.

### Cloudflare read-only preflight attempt

- No Cloudflare integration tool is available in this session. `npx wrangler
  whoami` attempted local CLI authentication but returned that the saved auth
  token is expired and could not be refreshed because the Cloudflare auth server
  could not be reached. Wrangler also could not write its ordinary log under
  the restricted user Preferences directory. No credentials were inspected or
  changed, and no read-only account query was reached.
- Therefore current production Worker/deployment identities, D1/R2 bindings,
  media Worker privacy/access settings, live `LANTERN_MEDIA_ORIGIN` binding,
  secret-name presence, and rollback version remain **UNABLE TO VERIFY** from
  this session. The 2026-11-24/25 values elsewhere in this document remain
  dated historical evidence, not current confirmation.
- To complete that preflight, restore authorized Cloudflare API connectivity
  and an unexpired read-only Wrangler login, scoped to view Workers deployments,
  versions, bindings and privacy settings; D1/R2 binding metadata; and secret
  names only. No write, deploy, secret-value, database-content, or object access
  permission is required for the preflight.

### Release artifact status

`sourceCommit` remains `962cd95`; the checked-out release-candidate pointer is
`6c63746cdfa16970b8b9fc09a02bf8f13186dccd`, with the nine modified tracked and
five untracked files recorded in section 12. This verification run added local
changes to `nuxt.config.ts`, `package.json`, and `vitest.config.ts`; it did not
alter any of the pre-existing paths. The successful build output is an isolated
verification artifact under `.cache/b1-nitro-output`, not the standard
`.output` deployment package and not a commit-matched release artifact. No
release identity was selected, and no commit or push was made.

**B1/G1 remain open. G3 remains pending** for genuine four-role approval bound
to the selected commit. Live Cloudflare evidence and a clean, commit-matched
artifact are still required before any deployment window.

## 15. Media privacy and release safety review — 2026-12-08

**Historical pre-decision review.** Its recommendation and approval request
below are superseded by the owner decision and implementation recorded in §16.

Read-only local review only. No Production requests, D1 queries, R2 object
reads, deployments, traffic changes, data changes, or code behavior changes
were made. Existing public media behavior is not changed by this review.

### Producers and stored object categories

| Media category | Producer and key shape | Intended classification | Evidence/notes |
|---|---|---|---|
| Work cover/thumbnail | Authenticated, same-origin/CSRF-protected dashboard or studio upload; `uploads/covers/<workId>/cover.<ext>` | Public by design after publication; **Private/restricted while the work is draft** | `server/api/dashboard/works/[id]/thumbnail.put.ts`, `server/api/studio/works/[workId]/thumbnail-direct.put.ts`; first-comic-page thumbnail copy in `thumbnail.post.ts` also creates a cover. The key is predictable from work ID and extension. |
| Comic page image | Authenticated owner upload of an owned episode; `uploads/comics/<workId>/<episodeId>/page-<number>-<clientId>.<ext>` | Public by design only when work and episode are published; **Private/restricted while either is unpublished** | `server/api/comic/episodes/[episodeId]/pages.put.ts`; `clientId` is a 16-hex request value, not an authorization token. |
| Work video | Authenticated owner direct upload or multipart start/part/complete; `uploads/videos/<workId>/video-<24hex>.<ext>` | Public by design after video publication; **Private/restricted while draft** | `server/api/studio/works/[workId]/video-direct.put.ts` and `video-multipart/{start,part,complete,abort}.post/put.ts`; the 24-hex suffix makes blind guessing harder but is not access control. |
| Novel/chapter text | Saved in D1, not R2 | Published chapters are public; drafts are restricted by chapter/work routes | No novel/chapter media object producer was found. Public chapter handlers require published work and chapter status. |
| Profile avatar | User enters a trimmed external URL in profile edit; no R2 upload | Public by design on public profile/comment surfaces | `server/api/studio/profile.put.ts` stores the URL; profile GET returns it. Arbitrary external URLs are outside the R2 media Worker. |
| Account-private files | No app R2 producer or retrieval route found | **Unknown** for pre-existing/unreferenced bucket objects; no supported category established | No Production object inventory was read. Orphaned/legacy R2 keys cannot be classified from local code alone. |

### Retrieval paths and authorization

- `GET` and `HEAD /media/:key` are the general media handlers. The Nuxt
  handler validates path segments and selects special staging behavior, but
  when `LANTERN_MEDIA_ORIGIN.fetch` exists and the request is not routed to a
  staging object, it forwards the request immediately. It does not query
  Production D1 for object references, work ownership, work publication,
  episode publication, or chapter status.
- The private `lantern-media` Worker removes `/media/` and calls R2 `get(key)`
  (or `head/get` for video ranges). It has no D1 binding, session validation,
  owner check, or publish-status check. A caller who knows a key can retrieve
  the object through the public Nuxt `/media` URL. The same applies to
  `HEAD /media/:key`.
- The Nuxt proxy forwards the incoming `/media` Request unchanged when
  possible, including its headers. The media Worker consumes the URL and
  `Range`; it does not treat forwarded cookies or authorization headers as
  access control. No header-forwarding change was made because the Flask
  compatibility behavior (including non-video Range semantics) depends on
  request headers.
- Public metadata APIs are more restrictive: public works, profiles,
  chapters, comic episodes, and their page references filter to published
  records. This does **not** protect a directly requested media key.
- Authenticated owner previews exist for staging: `/api/staging-media` for
  cover keys and `/api/comic/pages/:pageId/media` for owned page IDs. The comic
  endpoint is staging-only. Production studio APIs return media URLs, but do
  not convert `/media/:key` into an authenticated retrieval route.
- Thus, a draft cover is retrievable without a session by requesting its
  predictable key; draft videos/pages are retrievable by anyone who learns or
  receives the URL. Randomized names reduce guessing probability but do not
  enforce authorization. No app-supported account-private R2 file flow was
  found. Content is not guaranteed confidential merely because the media
  Worker is private.

### Comparison with original Flask behavior

The preserved original Flask `/media/*` branch fixture
`tests/fixtures/flask-worker-media-branch-20261118.py` is compared byte-for-byte
with the extracted production media Worker branch by
`tests/lantern-media-rehearsal.test.ts`. That Flask branch has no method,
session, owner, D1-reference, or publication check: any existing R2 key
requested under `/media/` is served. It also sets
`Cache-Control: public, max-age=31536000` for all such objects. The Nuxt
Service-Binding path preserves that behavior. Historical staging review
`docs/A1_STAGING_REHEARSAL_20261120.md` §4 explicitly recorded the same
known-key unauthenticated consequence for staging; it did not verify
Production content or approve Production draft privacy.

This is **verified behavioral parity** and a **confirmed privacy risk** if
draft or otherwise restricted media is expected to remain confidential. The
full original Flask source bundle is not present in this worktree; upload
producer mappings rely on the migration's recorded original Worker line
references and local parity evidence. No production data or objects were used
to infer which categories actually exist in the bucket.

### Cache and `workers_dev` assessment

- Public one-year caching is suitable only for media intentionally public by
  design. It is inappropriate for draft/restricted media. Current Flask parity
  applies the public header to every object. Cover uploads reuse
  `uploads/covers/<workId>/cover.<ext>`, so replacing a cover at the same key
  can also leave stale cached content; videos and comic page keys are unique.
- Because a draft response is currently public-cacheable, a later policy fix
  may not retract already cached copies. If confidential content is confirmed,
  security approval must cover cache purge/invalidation and handling of prior
  public copies; no purge was attempted.
- `workers_dev: true` in `wrangler.release.jsonc` makes the existing `lantern`
  Worker available at its `workers.dev` hostname. The release template
  explicitly retains the canonical public hostname, so this is intentional
  for the approved public app architecture, not a separate media Worker
  exposure setting. It is nevertheless an internet-reachable path to the
  entire app and `/media/*`; a custom-domain-only access control would be
  bypassed unless Cloudflare Access also covers the workers.dev hostname.
- `wrangler.media-release.jsonc` describes `lantern-media` with
  `workers_dev: false`, `preview_urls: false`, no route/domain declarations,
  and only the R2 binding. `LANTERN_MEDIA_ORIGIN` in the Nuxt release template
  targets that Worker. These are templates only. Live Worker custom domains,
  routes, R2 public domain settings, and Service Binding state remain
  unverified. The Nuxt route also falls back to direct bound-R2 reads if the
  Service Binding is absent, so missing binding metadata would not itself
  enforce media privacy.

### Smallest correction proposal and required approval

Do not disable public media globally or turn off `workers_dev`; either would
break approved public media/application behavior. If the security owner
confirms draft privacy is required, the smallest targeted correction is a
Nuxt `/media` authorization gate before Service Binding forwarding:

1. Allow anonymous access with existing public cache behavior only when the
   key is referenced by a published work, and for comic pages only when both
   the work and episode are published.
2. Allow a draft object's owner to preview it only through a verified session
   and ownership reference, with `private, no-store` cache headers. Return 404
   for non-owner, unpublished-to-public, unreferenced, or unknown keys.
3. Keep `lantern-media` reachable only through the Service Binding and verify
   that no live Worker custom domain/route or R2 public domain bypasses that
   boundary.

This changes the original Flask behavior for known draft/unreferenced keys and
must not be implemented until the security owner approves that product/security
decision. The security owner must state whether **all uploaded media is public
by key, including drafts**, or whether the targeted gate is required. If the
first policy is approved, record it explicitly as an accepted risk and verify
the live private-origin/R2 boundary. If the gate is approved, separately
approve the behavior change, publication predicate, cache policy, and cleanup
for any previously public cached draft objects. No source change is proposed
as already approved.

### Release artifact exclusions

- The production Nuxt Worker payload is generated from the selected, signed
  source into `.output/server/index.mjs` and `.output/public/`. The existing
  `.cache/b1-nitro-output` remains verification-only and is not deployable by
  `wrangler.release.jsonc`.
- `wrangler.release.jsonc` and `wrangler.media-release.jsonc` are deployment
  configuration inputs, not uploaded application assets. The media Worker
  source/package is a separate Worker artifact; do not bundle it into the Nuxt
  static assets.
- Exclude local `wrangler.json`, `.cache/`, `.wrangler/`, test files, browser
  verification scripts, evidence documents, and manifest tooling from Worker
  payloads. Keep tests/docs in the signed source repository where applicable;
  they are not public assets. Never package credential files or secret values.
- Do not add the proposed media authorization gate to the release source until
  the security owner approves it. The current manifest continues to capture
  exact local working hashes; regenerate with
  `node scripts/b1-release-candidate-manifest.mjs` after any approved source
  decision.

No production change occurred. B1/G1 remain open until the media privacy policy,
live exposure settings, exact release artifact, and runtime evidence are
resolved; G3 still requires genuine four-role approval bound to the selected
revision.

## 14. B1 local release assembly and read-only preflight — 2026-12-08

This addendum records local preparation only. No Cloudflare API request,
Production data access, deployment, traffic activation, configuration change,
secret inspection, commit, or push occurred.

The owner has authorized beginning B1 deployment and Service Binding
activation work, subject to security checks and release approvals. That
authorization permits preparation; it does not satisfy G1/G3 or authorize a
production mutation before the release gates pass.

### Read-only preflight validation

- `scripts/b1-cloudflare-readonly-preflight.sh` is the local preflight entry
  point. It accepts only account and production zone IDs as arguments, clears
  inherited `CLOUDFLARE_API_TOKEN`, and requests a token through a hidden TTY
  prompt. It makes HTTP `GET` requests only and enforces a fixed endpoint
  allowlist.
- Permission set: Workers Metadata Read-Only scoped to existing Workers
  `lantern` and `lantern-media`; Workers R2 Storage Metadata Read scoped to the
  `lantern-media` bucket; and Workers Routes Read scoped to the relevant
  production zone. It requests no Account Settings Read, D1 permission,
  Content Read-Only, or Editor permission.
- Permission and endpoint scopes were checked against current Cloudflare
  documentation: [Workers roles and scopes](https://developers.cloudflare.com/workers/authorization/),
  [Worker metadata permissions](https://developers.cloudflare.com/workers/authorization/workers/),
  [R2 custom-domain metadata](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/domains/subresources/custom/methods/list/),
  [R2 managed-domain metadata](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/domains/subresources/managed/methods/list/),
  and [Worker route listing](https://developers.cloudflare.com/api/resources/workers/subresources/routes/methods/list/).
- No D1 endpoint is called. D1/R2 binding names and identifiers are read only
  from the selected Workers' settings metadata and reduced to allowlisted
  fields. No R2 object endpoint is called. R2 public-access metadata reads
  cover managed `r2.dev` and custom-domain settings. Neither secret-list nor
  individual secret endpoints are called; session-secret presence is recorded
  only if safe Worker settings metadata exposes its name/type, otherwise it is
  `UNVERIFIED`.
- Live Worker custom-domain enumeration is explicitly `UNVERIFIED` in the
  report. Cloudflare documents the Worker domains listing API as account-level,
  while custom domains do not support per-Worker role scoping. This preflight
  does not broaden access from the two named Worker scopes to account-wide
  Worker metadata merely to inspect that list. The supplied production-zone
  route list, worker.dev/preview settings, and R2 public domains are checked
  separately. See Cloudflare's [Worker domains list API](https://developers.cloudflare.com/api/resources/workers/subresources/domains/methods/list/)
  and [Worker scope limitations](https://developers.cloudflare.com/workers/authorization/workers/).
- The report contains selected metadata and request statuses only; raw API
  response bodies are not written. Output is created under
  `.cache/b1-cloudflare-preflight/` with restrictive local permissions.
- Validation completed locally: shell syntax, embedded Python syntax, and
  static checks for GET-only enforcement, endpoint allowlisting, no D1/object/
  secret endpoints, settings-only bindings, and hidden token input passed.
  The preflight was not executed because Cloudflare OAuth access is expired;
  all live values remain unverified. The script does not refresh OAuth or
  inspect credential files.

### Release assembly inventory and plan

- `scripts/b1-release-candidate-manifest.mjs` generated
  `.cache/b1-release-candidate-manifest.json`, recording the full
  `962cd95..6c63746` committed path delta and SHA-256 hashes for all current
  uncommitted tracked/untracked files. Regenerate it with
  `node scripts/b1-release-candidate-manifest.mjs`.
- Base HEAD is detached `6c63746cdfa16970b8b9fc09a02bf8f13186dccd`; gate
  `sourceCommit` remains `962cd95f4d0bf11dc4fdd11442fee0162659b032` (an
  ancestor). The current inventory is 12 modified tracked files and 7
  untracked files, with no staged changes. The earlier 9/5 inventory remains
  recorded in section 12 as a dated snapshot. All files are preserved.
- Runtime changes in the local delta are `app/pages/login.vue`,
  `server/api/auth/csrf.get.ts`, `server/utils/lantern-auth.ts`, and
  `server/utils/lantern-writes.ts`. `nuxt.config.ts` and `package.json` carry
  isolated build/cache changes; `vitest.config.ts` isolates Vitest cache.
  Their exact working hashes and diffs are in the manifest.
- Tests and evidence additions are `tests/auth.test.ts`,
  `tests/index-application-script.test.ts`,
  `tests/auth-csrf-browser.test.ts`, `tests/auth-login-environment.test.ts`,
  and `scripts/browser-csrf-check.mjs`. Documentation additions/changes are
  recorded in the manifest. Untracked `wrangler.json` is local-only and must
  not select the production release configuration. `.cache/` and `.wrangler/`
  are worktree-local generated artifacts, not production source payload.
- Release assembly must use one owner-selected source revision containing the
  approved source and build changes, with its sign-off bound to that exact
  revision. Build `wrangler.release.jsonc`'s expected `.output/server/index.mjs`
  and `.output/public/` from that selected source. The existing successful
  isolated verification output `.cache/b1-nitro-output` is not deployable by
  that config. No clean commit-matched release artifact currently exists.
- After source selection and a clean release worktree exist, the supported
  isolated build shape is
  `NUXT_IGNORE_LOCK=1 LANTERN_NUXT_BUILD_DIR=.cache/b1-release-nuxt-build LANTERN_NITRO_OUTPUT_DIR=.output npm run build`;
  then verify `.output/server/index.mjs` and `.output/public/` are present and
  build provenance matches the selected commit. This command was not run here
  because the source revision is unresolved and `.output` is the deployment
  config's target directory.
- Owner decisions still required: select whether the release basis is
  `962cd95`, `6c63746`, or a later revision incorporating approved work; approve
  the final source delta; and provide genuine four-role G3 sign-off for that
  exact revision. No commit was created to make this decision implicitly.

### Production configuration and security boundary

- `wrangler.release.jsonc` is a template for Worker `lantern`: production D1
  `lantern_db`, production R2 `lantern_media`, Service Binding
  `LANTERN_MEDIA_ORIGIN` → `lantern-media`, `workers_dev: true`,
  `preview_urls: false`, and no `LANTERN_ENABLE_PRODUCTION_WRITES`.
- `wrangler.media-release.jsonc` is a template for `lantern-media`: Python
  Worker, only R2 `lantern_media`, no D1/secrets/routes/domains/triggers,
  `workers_dev: false`, and `preview_urls: false`. These are local template
  declarations, not live deployment evidence.
- The media source serves `/media/*` by object key and sets public cache
  headers, matching the original Flask media branch. Its intended privacy
  boundary is that the Worker is not independently exposed and R2 public
  domains remain disabled; the Service Binding does not add per-object user
  authorization. Treat private-media authorization as outside the proven
  behavior and require security sign-off that the migrated media set is public
  by design before activation.
- The runbook already defines post-activation health checks for `/`, `/login`,
  login/session behavior, `/media/:key`, and `/verify/:token`, monitoring
  triggers, and same-Worker rollback. Historical rollback version
  `93be1fa1-8ac2-49c7-adf3-2682b3be8365` is now included in the preflight
  metadata lookup, but remains unconfirmed live. Do not use it until verified.
- B1/G1 remain **OPEN/BLOCKED** pending live metadata/privacy evidence, an exact
  release assembly, authorized activation, and runtime checks. G3 remains
  **PENDING** four genuine approvals. No production changes occurred.

## 16. Owner-approved media privacy implementation — 2026-12-08

The project owner approved Option 2: published covers/videos remain public;
comic pages are public only when both work and episode are published; draft or
unpublished referenced media is available only to its owner through a valid
session. The implementation is in `server/routes/media/[...key].get.ts` and
the staging cover preview route `server/api/staging-media.get.ts`. The shared
GET/HEAD handler applies reference and ownership checks before Service Binding
forwarding, direct R2 fallback, object metadata access, or ranged reads. It
queries only the session's Production or Staging D1 database; anonymous access
uses the configured public-read database. Owner-only responses use
`private, no-store`; published media retains the original public cache header.

The review found and closed a second staging retrieval gap: `/api/staging-media`
previously accepted any staging session with a cover key. It now verifies the
session user owns a work that references that cover and returns 404 otherwise.
The page-ID staging preview already joined the page to the owning work and
uses private no-store caching.

This is an explicit approved Flask behavioral deviation. The original Flask
media branch serves any existing key without D1/session/publication checks and
marks every response public for one year. The approved Nuxt gate changes only
unpublished, unreferenced, and unknown-key access; published media remains
public by design. The media Worker source remains the key-only Flask branch
and must have no public ingress because it cannot enforce the owner policy on
its own.

Evidence: `tests/media-serving.test.ts` covers public published cover/video,
published comic page, owner previews for draft cover/video/page, anonymous and
non-owner denials, unpublished episode/work behavior, unknown/unreferenced
keys, cross-database isolation, GET/HEAD/range parity, public/private cache
headers, gate-before-Service-Binding behavior, and staging-cover ownership.
`tests/media-origin-proxy.test.ts`, `tests/media-head-parity.test.ts`,
`tests/media-range-parity.test.ts`, and `tests/media-release-config.test.ts`
cover retained Flask proxy behavior, HEAD/ranges, and private template ingress
settings. The focused media set passed 40/40 tests; focused authentication
passed 49/49; the full `npm run verify` passed with isolated worktree output
paths (48 route dispositions and 585 tests across 52 files). The build output
is under `.cache/b1-media-nuxt-build` and `.cache/b1-media-nitro-output`, not
the release `.output` path. All fixtures are fake D1/R2. They do not establish Production data,
objects, deployed Worker ingress, Service Binding state, or cache settings.

Cache transition guidance, including exact Worker Cache purge scope and its
limits for browser-cached copies, is recorded in
`docs/MEDIA_PRIVACY_AND_CACHE_INVALIDATION.md`. No purge was performed. The
release templates disable direct `lantern-media` workers.dev and Preview URLs
and declare no routes/domains; this is not live evidence. Verify live media
Worker ingress, Nuxt/media versions and bindings, and Worker Cache settings
through approved read-only Cloudflare access before activation. Previously
public browser copies cannot be recalled; that residual must be included in
security-owner acceptance for any affected prior draft URL.

No Production D1/R2 access, deployment, traffic change, cache purge, commit, or
push occurred. B1 remains open pending live Cloudflare verification, approved
cache invalidation/transition steps where applicable, health-check evidence,
and the gated production deployment. G1 and G3 remain outstanding; the owner
policy decision approves the media behavior only and does not substitute for
release-gate approvals.

## 17. B1 read-only preflight metadata corrections — 2026-12-10

This is a local correction to the untracked preflight script. No Cloudflare API
request, Production access, credential inspection, deployment, traffic change,
or cache purge was performed.

Five corrections were applied to `scripts/b1-cloudflare-readonly-preflight.sh`:

1. Worker versions are read only from the metadata-only list endpoint
   `GET /accounts/{account}/workers/workers/{worker}/versions?per_page=100`,
   bounded to 20 pages. The per-version detail endpoint was removed because it
   does not accept Workers Metadata Read-Only and can expose module content.
   Deployment and historic-rollback version IDs are resolved against that
   index; a miss is reported as `UNVERIFIED` with `list_complete` and
   `pages_inspected`, never as NOT FOUND.
2. The optional zone argument now produces `not_applicable` when no zone is
   supplied, which is the expected case for the `workers.dev`-only release
   template. Workers Routes Read is listed in required permissions only when a
   zone ID is provided. Account-wide custom-domain exposure remains
   `UNVERIFIED`.
3. Workers Cache metadata uses `cache_options.enabled` and
   `cache_options.cross_version_cache` from Worker settings and active version
   metadata. Per-entrypoint cache is read from `exports.<entrypoint>.cache` on
   version metadata. Absent or non-boolean fields remain `UNVERIFIED`; disabled
   state is never inferred.
4. Every request remains GET-only. The allowlist now admits only the bounded
   version list query and still excludes version detail/content, D1, R2
   objects, and secret endpoints.
5. Unavailable metadata is reported as `UNVERIFIED`; the report contains no
   "NOT FOUND" status.

Focused validation for this correction:

- `bash -n` and embedded Python `ast.parse` passed.
- `tests/media-release-config.test.ts` and `tests/release-config.test.ts`
  passed, including new static assertions for the list endpoint, GET-only
  requests, `cache_options`/`exports`, optional zone handling, and the absence
  of NOT FOUND.
- `npm run release:check` still reports **NOT READY**.
- No release gate changed. B1, G1, and G3 remain open as recorded in §14/§16.

## 18. Owner-observed ingress evidence, Workers Cache limits, and activation reconciliation — 2026-12-12/13

Source: two owner-performed Cloudflare dashboard inspections on 2026-12-12,
recorded here on 2026-12-13, plus the sanitized read-only preflight report
`.cache/b1-cloudflare-preflight/report-20261212T142119Z.json`
(SHA-256 `ee9716b666041d90db0b642fa107381932446e2e8110985c5b4aac465b26aa6a`,
generated `2026-12-12T14:20:57Z`), plus one owner-performed anonymous `GET` of
the production homepage on 2026-12-13. No Cloudflare setting was changed and no
API call was made for this documentation update.

### Owner-observed dashboard evidence

| Resource | Observation on 2026-12-12 |
|---|---|
| `lantern` Worker | production `workers.dev` URL enabled at `lantern.midnightcaravans.workers.dev`; Preview URL disabled; Custom Domains list empty; Routes list empty |
| `lantern-media` Worker | production `workers.dev` URL disabled; Preview URL disabled; Custom Domains list empty; Routes list empty |
| R2 bucket `lantern-media` | no custom domain assigned; Public Development URL disabled |

Scope limit: each observation covers the named Worker or bucket as shown in its
own dashboard view. It is **not** an account-wide enumeration and does not prove
that no other Worker, zone, route, custom domain, or bucket-adjacent hostname
exists. The preflight corroborates the two Worker subdomain flags
(`lantern`: `enabled: true`, `previews_enabled: false`; `lantern-media`:
`enabled: false`, `previews_enabled: false`). The R2 bucket-domain metadata
calls returned HTTP 403 with error code 10000, so the dashboard observation is
the evidence source for the bucket's public-access settings.

### Preflight metadata corroboration

- `LANTERN_MEDIA_ORIGIN` is a `production` Service Binding targeting
  `lantern-media` (`confirmed_in_worker_settings`).
- `lantern` binds `lantern_db` to D1 `bf50e1be-81d7-4cd1-b082-8aa03a784860`
  and `lantern_media` to bucket `lantern-media`; `lantern-media` binds the same
  bucket. Both R2 binding records match the release configuration.
- `LANTERN_NUXT_SESSION_SECRET` is present by name in secret binding metadata;
  no secret value was requested or written.
- Active `lantern` deployment `053ded69-4ea0-478b-9f0f-aec14e091876` serves
  version `de1a66c6-d26f-46af-988f-ecb6ba3c520d` at 100%. Active
  `lantern-media` deployment `179c3f11-c97b-4ab0-bfa0-007225156ac9` serves
  version `0b49a4af-8ad8-447d-b29b-2358ebe2e3af` at 100%.
- Historic rollback target `93be1fa1-8ac2-49c7-adf3-2682b3be8365` appears in
  the complete version list (number 52, created 2026-10-26). Presence does not
  establish current rollback approval.

### Workers Cache investigation

Local investigation asked whether active deployment metadata can establish the
deployed cache state:

- The preflight's deployment record contains only deployment ID, creation
  time, and version/percentage entries; it has no cache field.
- The active version metadata from the metadata-only list returned
  `cache_options: null` and empty entrypoint `exports` for both Workers.
- Worker `/settings` also returned `cache_options: null` for both Workers.
- The local release templates set `cache.enabled: false`, but templates are not
  deployed-state evidence. The preflight script correctly reports `UNVERIFIED`
  and never infers "disabled" from missing metadata.

Conclusion: the active deployment metadata cannot establish Workers Cache
state. Workers Cache remains **UNVERIFIED** until a documented boolean or an
owner-observed dashboard cache setting provides positive evidence.

### Activation record reconciliation — branch divergence

The earlier "unresolved active-version discrepancy" is resolved. The two
records were never in conflict; they describe the same deployment and differ
only because the activation record is missing from this branch.

- The 2026-11-27 activation record is commit
  `516effac65163b051c37d2d09293d4db18aec0fb`, "docs: record B1 production
  activation evidence". It states that deployment
  `472f489c-b597-44d8-87a6-f3b59b80adbb` held Flask version
  `93be1fa1-8ac2-49c7-adf3-2682b3be8365` at 100% and that activation created
  deployment `053ded69-4ea0-478b-9f0f-aec14e091876` serving candidate
  `de1a66c6-d26f-46af-988f-ecb6ba3c520d` (version 53) at 100%, built from
  worktree HEAD `f62b0abada1ee5b3ba1b0397ae9bfead1245e9de`.
- `516effa` and the later single-owner gate commits are on `origin/main` and
  are **not ancestors of this worktree's HEAD** `6c63746`
  (`git merge-base --is-ancestor 516effa HEAD` fails). HEAD `6c63746` is
  `f62b0ab` plus one commit, "Integrate reviewed Task 5K.37 Lantern parity
  fixes".
- This branch's `docs/release-gates.json` therefore still carries the
  2026-11-25 pre-activation text and pins `962cd95`. That text is stale, not
  contradicted. No gate file was modified and no approval or policy file was
  imported from `origin/main`.

Timestamp ordering is consistent with the record: `f62b0ab` committed
2026-11-27T04:41:42Z, version 53 created 2026-11-27T06:16:12Z, deployment
`053ded69` created 2026-11-27T06:47:56Z.

Evidence strength must be stated in two parts:

- **Nuxt is serving:** confirmed by the live anonymous homepage response below
  and by the 2026-12-12 metadata (version 53 active with `ASSETS`, D1, R2, and
  the `LANTERN_MEDIA_ORIGIN` Service Binding).
- **Version 53 contains `f62b0ab`'s tree:** documented, not artifact-bound. No
  `release-manifest.json`, artifact hash, or upload log exists, and the
  provenance tooling (`scripts/release-provenance.mjs` / `release-build.mjs`)
  was introduced in `26106f2`, which is not an ancestor of `f62b0ab`. Deployed
  module hashes would require Workers Content Read, which the preflight
  deliberately excluded.

### Live production verification — 2026-12-13

| Observation | Value |
|---|---|
| URL | `https://lantern.midnightcaravans.workers.dev/` |
| HTTP status | `200` |
| `Content-Type` | `text/html;charset=utf-8` |
| Nuxt data marker | present |
| Nuxt build asset marker | present |
| Flask/Jinja markers | absent |
| Request shape | anonymous; no session, no application data inspected |

Limits: one anonymous request to one route. It does not establish
authenticated behavior, any `/media/*` response, cache state, the active
version by content, or byte-identity with `f62b0ab`.

### Deployed-versus-worktree delta

The deployed tree (`f62b0ab`) and the current worktree differ in 27 tracked
source, config, and test files (plus documentation), including an unreleased
media authorization gate, cache declarations, CSRF handling, an auth-middleware
redirect fix, email sender resolution, and draft-delete cleanup. The full
comparison, including media draft/unpublished ownership protection, cache
behavior, authentication, uploads, publishing, email, and production-write
effects, is in `docs/PRODUCTION_DEPLOY_DELTA_20261213.md`.

### Revised B1 findings

- **INGRESS EVIDENCE SATISFIED FOR THE NAMED RESOURCES (owner-observed):** no
  direct public ingress was observed for `lantern-media`, and the Nuxt `lantern`
  ingress is limited to its intentional `workers.dev` production URL with
  Preview disabled. R2 `lantern-media` showed no custom domain and Public
  Development URL disabled. This does not enumerate other resources.
- **ACTIVATION CONFIRMED AND RECONCILED:** Production `lantern` serves Nuxt
  (live 2026-12-13) via version 53 in deployment `053ded69…`. The prior
  "conflict" was branch divergence. The exact serving commit is documented but
  not artifact-bound.
- **STILL OPEN:** Workers Cache state is unverified (metadata returned null
  `cache_options`); runtime verification of the `/media` Service Binding path is
  outstanding; no commit-bound release artifact exists; and the worktree source
  differs from the deployed tree, so no local test run describes Production.
- **UNCHANGED:** G1 remains blocked and G3 remains pending. `docs/release-gates.json`
  was not modified by this evidence update; B1/G1/G3 remain open or pending.
- No deployment, traffic change, cache purge, credential access, secret
  inspection, Production data access, commit, or push occurred.
