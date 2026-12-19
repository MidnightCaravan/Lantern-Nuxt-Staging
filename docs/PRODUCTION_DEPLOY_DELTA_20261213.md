# Production deployment reconciliation and source delta — 2026-12-13

**Status:** Production `lantern` is confirmed to be serving a Nuxt build. The
2026-11-27 activation record is reconciled: it was never contradicted, it was
absent from this branch. The source now in the worktree is **not** what
Production serves.

**Scope:** documentation reconciliation of existing local records, the
2026-12-12 sanitized preflight report, Git history, and one owner-performed
anonymous `GET` of the production homepage. No Cloudflare API call, deploy,
traffic change, cache purge, Production data access, secret access, gate-status
change, commit, or push was performed.

**Gate statuses unchanged:** `docs/release-gates.json` was not modified and no
sign-off, policy, or approval file was imported from `origin/main`.

## 1. Owner-observed live verification — 2026-12-13

| Observation | Value |
|---|---|
| URL | `https://lantern.midnightcaravans.workers.dev/` |
| HTTP status | `200` |
| `Content-Type` | `text/html;charset=utf-8` |
| Nuxt data marker | present (`true`) |
| Nuxt build asset marker | present (`true`) |
| Flask/Jinja markers | absent (`false`) |
| Request shape | anonymous; no cookie, session, or application data inspected |

This record establishes that the live Worker response is rendered by Nuxt, not
by the legacy Flask application. Its limits are narrow: it is a single
anonymous request to one route. It does not prove authenticated behavior, any
`/media/*` response, the active Worker version, cache state, or that the
serving build is byte-identical to any commit.

Independent corroboration from
`.cache/b1-cloudflare-preflight/report-20261212T142119Z.json`
(SHA-256 `ee9716b666041d90db0b642fa107381932446e2e8110985c5b4aac465b26aa6a`):
active `lantern` version `de1a66c6-d26f-46af-988f-ecb6ba3c520d` (number 53) is
at 100% in deployment `053ded69-4ea0-478b-9f0f-aec14e091876`, with an `ASSETS`
binding, production D1, R2, and the `LANTERN_MEDIA_ORIGIN` Service Binding.

## 2. Activation record reconciliation

The earlier "unresolved discrepancy" was **branch divergence, not conflicting
evidence**. Both records describe the same deployment at different times.

| Item | Value | Source |
|---|---|---|
| Active deployment | `053ded69-4ea0-478b-9f0f-aec14e091876` | preflight `deployments.items[0]`, created 2026-11-27T06:47:56Z |
| Active version | `de1a66c6-d26f-46af-988f-ecb6ba3c520d` (number 53) | preflight `versions[0]`, created 2026-11-27T06:16:12Z |
| Documented source commit | `f62b0abada1ee5b3ba1b0397ae9bfead1245e9de` | commit `516effa` ("docs: record B1 production activation evidence"), 2026-11-27 |
| Superseded deployment | `472f489c-b597-44d8-87a6-f3b59b80adbb` → version 52 `93be1fa1…` (Flask) | preflight `deployments.items[1]`, flagged rollback candidate |
| Current worktree HEAD | `6c63746cdfa16970b8b9fc09a02bf8f13186dccd` | `git rev-parse HEAD` |
| Gate file pin in this branch | `962cd95` | `docs/release-gates.json:3` |

Why the two records disagreed locally:

- `516effa`, `57066b0`, `ec7e759`, `f14da47`, `95a99e3`, `0362bb3`, `6040afe`,
  and `16857a8` are on `origin/main` and are **not ancestors of HEAD**
  (`git merge-base --is-ancestor 516effa HEAD` → not an ancestor).
- HEAD `6c63746` is `f62b0ab` plus one commit ("Integrate reviewed Task 5K.37
  Lantern parity fixes").
- This branch's `docs/release-gates.json` therefore still carries the
  pre-activation 2026-11-25 text. It is stale, not evidence of a conflict.

**Evidence strength, stated precisely:**

- *Nuxt is serving:* confirmed by two independent lines — the 2026-12-13 live
  anonymous GET (Nuxt markers present, Flask markers absent) and the 2026-12-12
  deployment metadata (version 53 active with `ASSETS`, D1, R2, Service
  Binding). The Flask version remains only as the rollback candidate.
- *Version 53 contains `f62b0ab`'s tree:* documented, not artifact-bound. The
  binding is a contemporaneous committed execution report recorded about three
  hours after deployment. No `release-manifest.json`, artifact hash, or upload
  log exists, and the provenance tooling (`scripts/release-provenance.mjs` /
  `release-build.mjs`) was introduced in `26106f2`, which is not an ancestor of
  `f62b0ab`. Deployed module hashes would require Workers Content Read, which
  the preflight deliberately excluded.

Consequence: Production does **not** contain HEAD `6c63746`'s parity fixes and
does **not** contain any of the current uncommitted worktree changes.

## 3. Delta inventory: deployed `f62b0ab` → current worktree

27 tracked source, config, and test files differ (plus documentation): 6 changed
only by the reviewed commit, 21 carrying uncommitted edits, and one
(`server/utils/lantern-auth.ts`) in both. Two distinct layers:

| Layer | Files | Release significance |
|---|---|---|
| Committed `f62b0ab..HEAD` (reviewed Task 5K.37) | `app/middleware/auth.ts`, `server/api/auth/forgot-password.post.ts`, `server/api/studio/works/[workId]/delete.post.ts`, `server/utils/lantern-auth.ts`, 3 test files | Reviewed commit, unreleased |
| Uncommitted worktree | `server/routes/media/[...key].get.ts`, `server/api/staging-media.get.ts`, `server/api/auth/csrf.get.ts`, `server/utils/lantern-auth.ts` (CSRF portion), `app/pages/login.vue`, `server/utils/lantern-writes.ts`, `nuxt.config.ts`, `package.json`, `vitest.config.ts`, 3 Wrangler configs, 9 test files, docs, untracked local `wrangler.json` (21 tracked files total) | Not reviewed as a commit, not released |

Runtime-relevant deltas are the media gate, cache declarations, CSRF handling,
auth middleware, email sender resolution, and draft-delete cleanup. Build/test
configuration (`nuxt.config.ts` output dirs, `vitest.config.ts` cache dir,
`package.json` test loader) has no production runtime effect.

## 4. Media draft/unpublished ownership protection

This is the largest production behavior change and it is **unreleased**.
Deployed `f62b0ab` still uses the key-only Flask-compatible branch for
production media; only staging sessions had an ownership check.

| Request (production database) | Deployed `f62b0ab` | Current worktree |
|---|---|---|
| Anonymous `GET /media/<draft cover key>` | `200`; origin headers passed through (`public, max-age=31536000`) | `404` before any R2 or Service Binding call |
| Owner session, unpublished work | `200` public-cacheable | `200` with `Cache-Control: private, no-store` |
| Non-owner session, unpublished work | `200` | `404` |
| Published work cover/video, or comic page with both parent statuses published | `200` public | `200` `public, max-age=31536000` (unchanged) |
| Unknown/unreferenced key | `200` if the R2 object exists | `404` |
| `%`-encoded or `//`-prefixed key alias | Guard does not decode or reject; the incoming `/media/...` Request is forwarded verbatim to the origin, which decides resolution | `404` at the Nuxt gate; no origin or R2 call |
| Staging session requesting a production key | No cross-database check in the production path | Queries only the session's database; bucket chosen from the same target |
| Service Binding invocation | `fetch(request)`; origin cache policy respected | `fetch(request, { cache: 'no-store' })`, private responses rewritten to `private, no-store` |

Implementation anchors (current worktree):
`server/routes/media/[...key].get.ts:56` (key rejection),
`:91-99` (public/owner decision, 404 otherwise),
`:109` (no-store binding fetch), `:114` (private header override),
`:162` (public/private cache split).

Related deltas:

- `server/api/staging-media.get.ts:21-26,36` — staging preview now requires a
  `works.cover` reference owned by the session and returns `private, no-store`
  (was `private, max-age=300` with no ownership check).
- `server/api/studio/works/[workId]/delete.post.ts` and
  `server/api/dashboard/works/[id]/delete.post.ts` — draft deletion removes
  comic pages only when they use the canonical nested layout
  `uploads/comics/<workId>/<episodeId>/page-<n>-<16 hex>.<ext>`, plus strictly
  validated single-segment cover and `video_path` keys. Both handlers fail
  closed before the ordered D1 deletion batch
  (`lantern_works.py:513-558`) if R2 cleanup fails, leaving the draft rows
  intact. Draft video objects are therefore removed rather than orphaned in R2.

Security effect: the deployed build makes every existing R2 key that the
Flask media origin can resolve publicly readable for one year, including
draft, unpublished, and unreferenced objects. The worktree closes that for new
responses only. It cannot recall bytes already cached or downloaded under the
deployed policy (§5).

## 5. Cache behavior and Workers Cache

| Aspect | Deployed `f62b0ab` | Current worktree |
|---|---|---|
| Wrangler `cache` block | Absent in `wrangler.release.jsonc`, `wrangler.media-release.jsonc`, `lantern-media-release/wrangler.jsonc` | `cache.enabled: false` in all three |
| Worker-produced media header | `public, max-age=31536000` for non-staging objects, including drafts | `private, no-store` when private; `public, max-age=31536000` when published |
| Service Binding origin response | Returned verbatim, including the Flask Worker's public caching | Fetched with `cache: 'no-store'`; private responses rewritten |
| CSRF token endpoint | No cache headers | `no-store, no-cache, must-revalidate, private`, `Pragma: no-cache`, `Expires: 0` |
| Staging preview | `private, max-age=300` | `private, no-store` |

Two separate facts must not be conflated:

1. **Live Workers Cache state is still `UNVERIFIED`.** The 2026-12-12 preflight
   returned `cache_options: null` for both Workers' settings and for the active
   versions, with empty entrypoint `exports`. Null is missing evidence; it is
   not "disabled". The deployed templates at `f62b0ab` contain no cache block,
   which means Workers Cache was not enabled by that uploaded configuration,
   but templates are not deployed-state evidence.
2. **Public caching did occur regardless of Workers Cache.** The deployed
   handler forwards the Flask media origin's `Cache-Control: public,
   max-age=31536000` verbatim, and its direct-R2 fallback sets the same header.
   Those responses are cacheable by browsers and any site CDN. Adding
   `private, no-store` in the worktree affects only responses produced after
   that code is deployed.

Therefore, before the media privacy gate is deployed, previously public draft
keys need an explicit invalidation plan: identify affected keys from D1
references, purge any Workers Cache entrypoint that could have cached them (a
zone purge does not clear Workers Cache), purge the zone/CDN layer separately,
and accept that already-downloaded copies cannot be recalled. No purge was
performed. See `docs/MEDIA_PRIVACY_AND_CACHE_INVALIDATION.md` §"Cache policy and
transition procedure".

## 6. Authentication and session changes

| Area | Deployed `f62b0ab` | Current worktree |
|---|---|---|
| Route guard after logout | `if (auth.loaded.value) return` — an already-resolved anonymous cache skips the login redirect | `if (auth.loaded.value && auth.user.value) return` (`app/middleware/auth.ts:13`), so protected routes re-resolve and redirect |
| CSRF cookie read | `getCookie()` returns the first duplicate-name value; a stale deeper-path cookie shadows the current token | All sent values parsed (`server/utils/lantern-auth.ts:77`); any matching value satisfies the double-submit check (`:124`) |
| CSRF token lifetime | Fixed `maxAge: 7200` (2 h) | No `Max-Age`; browser-session cookie, matching Flask's signed session cookie |
| CSRF endpoint caching | None | `no-store` response headers (`server/api/auth/csrf.get.ts:8`) |
| Session cookie, HMAC signing, `database` claim | Unchanged | Unchanged |
| Login environment gate | Production selection fails closed via `LANTERN_ENABLE_PRODUCTION_WRITES` | Identical gate and status (`409`); only wording changed (`server/utils/lantern-writes.ts:150`, `app/pages/login.vue`) |

Effect on the deployed build: browsers that still hold an older CSRF cookie at
a deeper path can receive `403 CSRF token missing or invalid` despite a valid
in-page token, and long-open pages can fail after two hours. After logout, a
protected route can render without redirecting. These are functional defects
in the deployed build that the worktree fixes; they are not security
weakening in either direction.

## 7. Uploads, publishing, email, production writes

- **Uploads:** no producer changed. Thumbnail, video-direct, video-multipart,
  and comic-page upload endpoints are byte-identical to `f62b0ab`. The only
  upload-adjacent delta is the draft-delete cleanup described in §4.
- **Publishing:** publish/unpublish endpoints are unchanged. Effective
  publishing behavior changes only through the media gate: once deployed,
  unpublishing revokes anonymous media access that the deployed build grants
  permanently by key, subject to the cache limits in §5.
- **Email:** sender resolution is centralized in
  `resolveLanternMailSender` (`server/utils/lantern-auth.ts:260`):
  `LANTERN_MAIL_FROM` → `MAIL_FROM` → `LANTERN_SMTP_USERNAME` →
  `no-reply@lantern.local`, with the visible name fixed to `Lantern`.
  Password-reset mail now catches network/HTTP failures and returns `false`
  instead of propagating, and Brevo error text redacts sender and recipient.
  Deployed code required an explicit `LANTERN_MAIL_FROM` or `MAIL_FROM`;
  production binds `LANTERN_MAIL_FROM`, so the practical delta is graceful
  degradation, not a new behavior.
- **Production writes:** unchanged. `LANTERN_ENABLE_PRODUCTION_WRITES` remains
  absent and production mutations (including production sign-in) still fail
  closed before D1 access. No delta enables writes.

## 8. Verification accompanying the delta

| Layer | Tests |
|---|---|
| Committed Task 5K.37 | `tests/auth-middleware-cache.test.ts` (+128), `tests/email-config-and-transport.test.ts` (+203), `tests/work-ownership.test.ts` (+54) |
| Uncommitted | `tests/media-serving.test.ts` (rewritten, 439 changed), `tests/media-release-config.test.ts` (+97), `tests/auth-csrf-browser.test.ts` (new), `tests/auth-login-environment.test.ts` (new), `tests/helpers/fake-d1.ts` (+25), media HEAD/range/origin tests |

Last full local run: 2026-12-07, `npm run verify` — 48 routes `gap=0`,
52 test files / 579 tests, build green at worktree `6c63746` with uncommitted
changes. That is a dated local observation, not a commit-level release proof,
and it was not re-run for this documentation update.

## 9. Prioritized remaining work

1. **Select and commit a release source.** Production runs `f62b0ab`; the
   worktree carries reviewed-but-unpublished Task 5K.37 fixes plus uncommitted
   media-privacy and cache work. Nothing can be released until a single commit
   is chosen and the tree is committed. Requires owner authorization.
2. **Decide the media-privacy cutover sequence.** Deploying the gate without
   an invalidation plan leaves already-public draft URLs live in browser/CDN
   caches. Resolve §5 first: affected-key inventory, Workers Cache purge (if
   any), zone purge, and residual-copy acceptance.
3. **Obtain positive Workers Cache evidence.** Metadata returns null for both
   Workers. Needs a documented boolean or an owner-observed dashboard cache
   setting; do not infer "disabled".
4. **Verify the live media path at runtime.** The 2026-12-13 GET proves the
   homepage only. A separately approved read-only check of one published
   `/media/*` object through the Service Binding would close the remaining
   runtime gap.
5. **Reconcile this branch's gate record.** `docs/release-gates.json` still
   pins `962cd95` and the four-role sign-off model, while `origin/main` holds
   the 2026-11-27 single-owner records. Importing them is a gate-state change
   and needs explicit authorization; nothing was imported.
6. **Draft-delete video cleanup is resolved.** The current worktree restores
   strict cleanup of `video_path` objects (alongside cover and canonical
   comic-page keys) in both deletion handlers before rows are deleted; no
   orphaned draft-video decision remains.
7. **Produce artifact-bound provenance for the next candidate.** Build a
   pinned commit with the now-available provenance tooling and retain
   `release-manifest.json`, so a future deployment can be tied to code by hash
   rather than by a written report.
