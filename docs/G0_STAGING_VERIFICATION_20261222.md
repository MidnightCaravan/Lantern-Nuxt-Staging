# G0 Staging Verification Record — 2026-12-22

**Record status:** Technical G0 evidence prepared for owner review. This record
does not update `docs/release-gates.json`, `docs/release-signoff.json`, or the
source commit pin, and does not itself declare formal G0 approval.

**Executive result:** Technical G0 verification passed for the executed staging
scope. Local automated verification passed (61 test files / 769 tests, route
coverage, and build); initial deployed candidate checks passed on version #35
(smoke 9/9 and media 9/9); the baseline disposable multipart E2E passed on
restored version #33 with verified D1/R2 cleanup; the final candidate-specific
verification passed on candidate #35 (dry-run, smoke 9/9, media 9/9,
disposable multipart E2E, and verified cleanup); and original version #33 was
restored exactly at 100% with post-restore smoke 9/9. Existing published
content was not modified, and all temporary D1/R2 fixtures were removed. This
is technical evidence only; formal release-gate approval remains unchanged.

## 1. Tested source and worktree

| Field | Value |
|---|---|
| Repository | `MidnightCaravan/Lantern-Nuxt-Staging` |
| Tested base commit | `ac0733b2bfed9c3a8bec735962a51c901eb493a8` |
| Branch | `fix/g0-staging-media-verification-20261222` |
| Isolated worktree | `$HOME/.local/share/opencode/worktree/lantern-g0-staging-media-20261222` |
| Patch applied | `$HOME/Downloads/lantern-g0-staging-verification.patch` |
| Patch state | Applied to the worktree; uncommitted |

The base commit was verified before patch application:

```sh
git rev-parse HEAD
# ac0733b2bfed9c3a8bec735962a51c901eb493a8
git apply --check "$HOME/Downloads/lantern-g0-staging-verification.patch"
git apply "$HOME/Downloads/lantern-g0-staging-verification.patch"
node --check scripts/staging-media-check.mjs
```

Changes present in the worktree (all uncommitted, HEAD unchanged):

| Path | Change |
|---|---|
| `wrangler.rehearsal.jsonc` | Added `"preview_urls": false` for `lantern-nuxt-rehearsal` |
| `tests/environment-configs.test.ts` | Asserted rehearsal `preview_urls === false` |
| `package.json` | Added `staging:media-check` and `staging:multipart-e2e` npm scripts |
| `scripts/staging-media-check.mjs` | Added read-only GET/HEAD staging media verifier |
| `scripts/staging-multipart-e2e.mjs` | Added reusable staging-only disposable multipart E2E procedure with `--dry-run`, strict target/resource guards, and later the `--candidate` target guard used in §7 |
| `docs/G0_STAGING_VERIFICATION_20261222.md` | This evidence record |

No application source, authorization logic, production configuration, release
gate, sign-off, or source commit pin was changed.

## 2. Automated local verification

These checks are local/automated checks, not live staging runtime evidence.

| Command | Result |
|---|---|
| `npm ci` | PASS — 597 packages added, 599 audited, 0 vulnerabilities |
| `node --check scripts/staging-media-check.mjs` | PASS |
| `node --check scripts/staging-multipart-e2e.mjs` | PASS |
| `npm run staging:multipart-e2e -- --dry-run` | PASS — full target/isolation preflight, no mutation |
| `npm run parity:routes` | PASS — 48 Flask routes reviewed, no route gaps or stale evidence (coverage check only, not behavioral parity) |
| `npm test` | PASS — 61 test files, 769 tests |
| `npm run build` | PASS — Nuxt Cloudflare build complete |
| `npm run verify` | PASS — includes `parity:routes`, `npm test`, and `npm run build` |
| `git diff --check` | PASS — exit `0` |

`npm test` was rerun after the `--candidate` script update and again after final
evidence cleanup: **61 test files, 769 tests passed** each time. This includes
media authorization, HEAD, and range tests; multipart video upload tests;
environment configuration tests; and upload edge-parity tests.

## 3. Initial staging preflight and bindings

Live checks used the rehearsal Worker only:
`https://lantern-nuxt-rehearsal.midnightcaravans.workers.dev`.

### 3.1 Account and identity

- Wrangler version: `4.176.0`
- Authenticated account: `976a3a206836442db1102c6e5d7a0cf5`
- Account email: `midnightcaravans@gmail.com`
- Target Worker: `lantern-nuxt-rehearsal`

### 3.2 Recorded initial active state before first candidate deployment

| Worker | Deployment ID | Version ID | Version number | Traffic | Created |
|---|---|---|---|---:|---|
| `lantern-nuxt-rehearsal` | `73b0ec20-f897-4c05-9ca3-b98f5215697d` | `ca2ee262-e979-4127-9b5b-c7ef5089cd10` | 33 | 100% | `2026-12-21T21:14:33.044635Z` |
| `lantern-media-rehearsal` | `dbe289a8-cf24-4afd-a2ff-18cd0a242157` | `e0179b82-45b9-44e8-84cb-201e9b313995` | 1 | 100% | `2026-11-20T17:21:32.201495Z` |

### 3.3 Verified staging bindings

`lantern-nuxt-rehearsal` version `ca2ee262-e979-4127-9b5b-c7ef5089cd10`:

| Binding | Type | Target / value |
|---|---|---|
| `ASSETS` | Assets | `ASSETS` |
| `LANTERN_ANONYMOUS_WRITE_DATABASE` | Plain text | `staging` |
| `LANTERN_BREVO_API_KEY` | Secret | name only; value not requested or recorded |
| `LANTERN_MAIL_FROM` | Secret | name only; value not requested or recorded |
| `LANTERN_MEDIA_ORIGIN` | Service binding | `lantern-media-rehearsal` |
| `LANTERN_NUXT_SESSION_SECRET` | Secret | name only; value not requested or recorded |
| `LANTERN_PUBLIC_READ_DATABASE` | Plain text | `staging` |
| `lantern_staging_db` | D1 | database ID `5ce6be03-45c1-465e-a461-20e40148404e` |
| `lantern_staging_media` | R2 | bucket `lantern-staging-media` |

`lantern-media-rehearsal` version `e0179b82-45b9-44e8-84cb-201e9b313995`:

| Binding | Type | Target |
|---|---|---|
| `lantern_media` | R2 | bucket `lantern-staging-media` |

No production bindings were present in the audited rehearsal targets. Later
metadata comparison for candidate #35 showed the same bindings, handlers, and
script-runtime metadata as #33 (but a different script etag; see §7.1).

## 4. Deployment and restoration history

All staging deployment operations used `wrangler.rehearsal.jsonc` only; no
`--yes` was used. The complete chronological sequence for
`lantern-nuxt-rehearsal` was:

| # | Event | Deployment ID | Version at 100% | Created (UTC) | Verification |
|---:|---|---|---|---|---|
| 1 | Initial active state before G0 changes | `73b0ec20-f897-4c05-9ca3-b98f5215697d` | #33 `ca2ee262-e979-4127-9b5b-c7ef5089cd10` | `2026-12-21T21:14:33.044635Z` | Initial preflight and bindings (§3) |
| 2 | Initial candidate deployment (`wrangler deploy`) | `78b6cca4-ef86-425a-8f54-b3145bfc7a81` | #35 `1486d440-2c6d-42be-88ae-ac92315d0ff0` | `2026-12-21T22:05:24.036651Z` | Candidate smoke 9/9 and media 9/9 (§5) |
| 3 | Restore original version after initial candidate checks | `0e9024a6-ee1c-4282-8ddc-dbd95e3f89c5` | #33 `ca2ee262-e979-4127-9b5b-c7ef5089cd10` | `2026-12-21T22:09:01.942467Z` | Post-restore smoke 9/9; baseline multipart E2E on #33 (§6) |
| 4 | Activate candidate #35 for final candidate-specific verification | `04d38f90-153e-4824-8caf-0ce638603201` | #35 `1486d440-2c6d-42be-88ae-ac92315d0ff0` | `2026-12-21T23:13:05.77401Z` | Candidate dry-run, smoke 9/9, media 9/9, multipart E2E and verified cleanup (§7) |
| 5 | Restore exact original version #33 after candidate verification | `c4e52026-cce5-4ae1-a96c-1f6aa40c47c3` | #33 `ca2ee262-e979-4127-9b5b-c7ef5089cd10` | `2026-12-21T23:36:24.883425Z` | Deployment status confirmed, post-restore smoke 9/9, D1 totals unchanged (§7.4) |

Additional deployment facts:

- Initial candidate deployment command:
  `npx wrangler deploy --config wrangler.rehearsal.jsonc`. It targeted only
  `lantern-nuxt-rehearsal`, reported the same staging bindings listed in §3,
  and reported no Preview URLs enablement warning (`"preview_urls": false`).
- Candidate #35 was active twice: first in deployment
  `78b6cca4-ef86-425a-8f54-b3145bfc7a81` for initial smoke/media checks, and
  later in deployment `04d38f90-153e-4824-8caf-0ce638603201` for final
  candidate-specific verification.
- Deployment at completion of the original G0 sequence was
  `c4e52026-cce5-4ae1-a96c-1f6aa40c47c3`, serving version #33 at 100%.
  The same #33 version was subsequently reconfirmed at 100% under deployment
  `c815f2cf-40ca-4b9b-9a75-72b603a0839e` on 2026-12-23 (Addendum A).
- `lantern-media-rehearsal` remained on deployment
  `dbe289a8-cf24-4afd-a2ff-18cd0a242157`, version
  `e0179b82-45b9-44e8-84cb-201e9b313995` at 100%, unchanged throughout.

## 5. Initial candidate deployment checks

### 5.1 Initial smoke check on version #35

Command:

```sh
node scripts/rehearsal-smoke-check.mjs https://lantern-nuxt-rehearsal.midnightcaravans.workers.dev
```

Result: **9/9 passed**, exit code `0`, against deployed version
`1486d440-2c6d-42be-88ae-ac92315d0ff0` in deployment
`78b6cca4-ef86-425a-8f54-b3145bfc7a81`.

| Check | Observed | Result |
|---|---|---|
| Rehearsal health (staging DB) | `200`, `source: staging` | PASS |
| Application shell (`/`) | `200` | PASS |
| Login page (`/login`) | `200` | PASS |
| Discovery page (`/discover`) | `200` | PASS |
| Public works API (staging DB) | `200`, `source: staging` | PASS |
| Anonymous session state (`/api/auth/me`) | `200` | PASS |
| Legacy verification alias | `200` | PASS |
| Logout parity (`/logout`) | `405` | PASS |
| Media (staging media origin) | `404` | PASS |

### 5.2 Initial media check on version #35

Command:

```sh
npm run staging:media-check -- https://lantern-nuxt-rehearsal.midnightcaravans.workers.dev
```

Result: **9 checks passed, 0 failed, 0 skipped**, exit code `0`, against
deployed version `1486d440-2c6d-42be-88ae-ac92315d0ff0` in deployment
`78b6cca4-ef86-425a-8f54-b3145bfc7a81`.

All media-check requests were read-only GET/HEAD requests. The verifier
discovered published staging media URLs through the public staging catalog
APIs rather than guessing object keys or writing fixtures.

| Check | Observed | Result |
|---|---|---|
| Public catalog is staging-sourced | `source=staging`, `works=4` | PASS |
| GET published cover for work 11 | `200`, `2,653,781` bytes, `image/png`, `Cache-Control: no-store` | PASS |
| HEAD published cover for work 11 | `200`, 0 body bytes, `image/png`, `Cache-Control: no-store` | PASS |
| GET published cover for work 9 | `200`, `323,200` bytes, `image/jpeg`, `Cache-Control: no-store` | PASS |
| HEAD published cover for work 9 | `200`, 0 body bytes, `image/jpeg`, `Cache-Control: no-store` | PASS |
| GET published cover for work 10 | `200`, `2,332,318` bytes, `image/png`, `Cache-Control: no-store` | PASS |
| HEAD published cover for work 10 | `200`, 0 body bytes, `image/png`, `Cache-Control: no-store` | PASS |
| Video Range for published video for work 10 | `206`, 4 body bytes, `Content-Range: bytes 0-3/784755576`, `Cache-Control: no-store` | PASS |
| Unknown/unreferenced media is denied | `404`, JSON message `Media not found.`, `Cache-Control: no-store` | PASS |

## 6. Baseline multipart E2E on restored version #33

After the initial candidate checks, version #33 was restored in deployment
`0e9024a6-ee1c-4282-8ddc-dbd95e3f89c5` (§4 row 3), with post-restore smoke
passing 9/9. The baseline disposable multipart E2E then ran against that
restored version.

### 6.1 Procedure

`scripts/staging-multipart-e2e.mjs` (npm: `staging:multipart-e2e`) was added
under the authorized worktree with HEAD unchanged at
`ac0733b2bfed9c3a8bec735962a51c901eb493a8`. The procedure:

- Hard-codes the authorized target: Worker `lantern-nuxt-rehearsal`, staging D1
  binding `lantern_staging_db` / ID `5ce6be03-45c1-465e-a461-20e40148404e`,
  staging R2 bucket `lantern-staging-media`, and Service Binding
  `LANTERN_MEDIA_ORIGIN` → `lantern-media-rehearsal`.
- Fails closed unless `wrangler.rehearsal.jsonc`, Wrangler account identity,
  active deployment/version, active version bindings, D1 identity/schema, R2
  bucket identity, and read-only R2 probe all match. No `--yes` is used.
- Generates a unique run identifier and derives unique disposable username,
  email, work title, and server-generated video key. It creates one staging D1
  fixture user (generated disposable password hash, `email_verified = 1`), then
  performs the real `/api/auth/csrf` and `/api/auth/login` flow with
  `database: 'staging'` to obtain a real staging session. No secret value,
  password, CSRF token, or session cookie is printed.
- Exercises the actual application multipart routes: create draft Video work
  through `POST /api/studio/works`, `POST .../video-multipart/start`,
  `PUT .../video-multipart/part` for two ordered parts, and
  `POST .../video-multipart/complete`.
- Uses a deterministic 16,781,313-byte test payload (16,777,216-byte full part
  plus a 4,097-byte final part) and verifies the resulting D1 `works.video_path`,
  studio media URL, full media GET SHA-256, HEAD, a range spanning the multipart
  boundary, and anonymous draft denial.
- Cleans up with the application delete route for the draft work (which removes
  the exact R2 object), exact-key/row fallbacks only, deletion of the unique
  fixture user, verification that all temporary D1 rows and the R2 object are
  absent, and restoration of the exact pre-login `auth_rate_limits` snapshot.
  No broad bucket-prefix deletion or existing published work/media key is used.

Earlier inspected candidate material (`upload-large-staging-video.py` and the
historical Task 5K.20 report) was not executed or reused; the new procedure
implements the authorized current staging flow directly.

### 6.2 Environment validation and dry run

`npm run staging:multipart-e2e -- --dry-run` passed all preflight checks with no
D1, R2, or Worker mutation (dry-run IDs `mxxveia0-a6eb1c7bbaa0` and final
`mxxvjei4-2dfc36027431`). Verified:

- Active deployment `0e9024a6-ee1c-4282-8ddc-dbd95e3f89c5`, version
  `ca2ee262-e979-4127-9b5b-c7ef5089cd10` (#33) at 100%.
- Candidate `1486d440-2c6d-42be-88ae-ac92315d0ff0` (#35) existed and was
  available; this baseline run intentionally targeted restored #33.
- Active bindings exposed staging public/anonymous mode, staging D1, staging R2,
  `LANTERN_MEDIA_ORIGIN` → `lantern-media-rehearsal`, and secret names only.
- D1 schema included `works.video_path` and all required tables; R2 bucket was
  `lantern-staging-media`; health returned `source=staging` and anonymous
  `/api/auth/me` returned `user=null`.
- The generated fixture identifiers were absent before mutation (`existing
  user=0`, `existing work=0`), and the read-only R2 probe returned not-found.

### 6.3 Execution attempt 1 and correction

First execution run `mxxvfovr-bde0b41604e0` (temporary userId `11`, workId `26`,
R2 key `uploads/videos/26/video-2372f994848047bd945e7d17.mp4`) successfully
created the fixture user, logged in with a staging session, created the draft
Video work, started multipart upload, uploaded both parts, completed the upload,
verified D1/studio references and full media GET, and then failed the
procedure's HEAD assertion because the assertion expected a non-null
`Content-Length`.

Review showed deployed Nitro strips `Content-Length` from HEAD responses even
when the media handler sets it (`tests/media-head-parity.test.ts:182-225`); the
existing published work 10 video also returns HEAD `200` without `Content-Length`.
This was a procedure expectation correction, not an application change. The
procedure was updated to expect Nitro's deployed HEAD behavior and rerun.
Cleanup from attempt 1 was verified: draft work API delete `200`, R2 key absent,
all targeted D1 fixture counts `0`, and `auth_rate_limits` restored to the
pre-run snapshot (`rows=2`). No application authorization or source was changed.

### 6.4 Successful baseline execution on version #33

Execution run `mxxvhgh8-f5f42fa6b8c6` against restored version
`ca2ee262-e979-4127-9b5b-c7ef5089cd10` (#33) passed all checks and verified
cleanup.

Temporary fixture identifiers (no secrets):

| Item | Identifier |
|---|---|
| Run ID | `mxxvhgh8-f5f42fa6b8c6` |
| Disposable D1 user | id `12`, username `g0mp_f5f42fa6b8c6`, email `g0mp-f5f42fa6b8c6@g0.invalid` |
| Disposable work | id `27`, title `G0 multipart disposable 5d44014ecf50`, draft `Video` |
| R2 object | `uploads/videos/27/video-9e05341598034b62b0f992b7.mp4` |
| Media path | `/media/uploads/videos/27/video-9e05341598034b62b0f992b7.mp4` |
| Payload | `16,781,313` bytes (`16,777,216` + `4,097`) |

| Stage | Observed result | Status |
|---|---|---|
| Staging auth | CSRF token/cookie present; login `200`, user `12`, database `staging`, session cookie present; `/api/auth/me` confirmed staging user `12` | PASS |
| Create disposable work | `POST /api/studio/works` `200`, workId `27`, type `Video`; staging D1 row was draft with `video_path=null` | PASS |
| Multipart start | `POST .../start` `201`, key matches `uploads/videos/27/video-[0-9a-f]{24}.mp4`, `partSize=16777216`, uploadId length `343`, `Cache-Control: no-store` | PASS |
| Part 1 | `PUT .../part` `200`, partNumber `1`, `16,777,216` bytes, ETag present, `Cache-Control: no-store` | PASS |
| Part 2 | `PUT .../part` `200`, partNumber `2`, `4,097` bytes, ETag present, `Cache-Control: no-store` | PASS |
| Complete | `POST .../complete` `200`, `videoPath=/media/uploads/videos/27/video-9e05341598034b62b0f992b7.mp4` | PASS |
| D1 media reference | `works.video_path` equals the returned path, `status=draft`, `updated_at=2026-12-21T22:55:41.499Z` | PASS |
| Studio reference | `GET /api/studio/works/27` `200`, `videoUrl` equals returned path, `writable=true` | PASS |
| Media full GET | `200`, `16,781,313` bytes, SHA-256 matched full generated payload, `Content-Type: video/mp4`, `Cache-Control: private, no-store` | PASS |
| Media HEAD | `200`, `0` body bytes, `Content-Length: null` (Nitro-stripped), `Content-Type: video/mp4`, `Accept-Ranges: bytes`, `Cache-Control: private, no-store` | PASS |
| Media boundary range GET | `Range: bytes=16777208-16777223` → `206`, `16` bytes, `Content-Range: bytes 16777208-16777223/16781313`, bytes matched payload across the multipart boundary | PASS |
| Anonymous draft media | `404`, JSON message `Media not found.`, `Cache-Control: no-store` | PASS |

### 6.5 Baseline cleanup and before/after evidence

| Cleanup check | Observed | Status |
|---|---|---|
| Draft work delete | `POST /api/studio/works/27/delete` `200`; work row removed | PASS |
| R2 object cleanup | Exact-key probe after deletion returned exit `1` with `The specified key does not exist.` for `uploads/videos/27/video-9e05341598034b62b0f992b7.mp4` | PASS |
| D1 fixture cleanup | Targeted query for run `27`/user `12`: `users=0`, `works=0`, `chapters=0`, `episodes=0`, `comments=0`, `email_tokens=0`; wildcard checks for `g0mp_*` users and `G0 multipart disposable *` works returned `0` | PASS |
| Rate-limit cleanup | `auth_rate_limits` restored to the exact pre-login snapshot: `rows=2`, matching prior key hashes, windows, attempts, and expiry values (values not reproduced here) | PASS |
| Existing content | Post-run `npm run staging:media-check` passed `9/9`; public catalog remained `works=4` | PASS |
| D1 totals | Before: users `7`, works `6`, auth_rate_limits `2`; after: users `7`, works `6`, auth_rate_limits `2` | PASS |
| Worker state | No deployment change during this run; remained deployment `0e9024a6-ee1c-4282-8ddc-dbd95e3f89c5` / version #33 at 100%; media-origin unchanged | PASS |

No production resource, secret, published work, existing media key, release
gate, or sign-off file was accessed or modified.

## 7. Final candidate-specific verification on version #35

### 7.1 Metadata comparison and targeting decision

Cloudflare metadata was compared before activation:

| Version | Version number | Script etag |
|---|---:|---|
| `ca2ee262-e979-4127-9b5b-c7ef5089cd10` | 33 | `faa4b98479984500aa2c6abb2b9374bfe6ccac38f8f0ecbfbb9cb0536e44d158` |
| `1486d440-2c6d-42be-88ae-ac92315d0ff0` | 35 | `4b678e6341fd365515f7444d0be5950b07f845039f883fef9b850a5c876286da` |

The script etags differ, so Cloudflare metadata did not prove identical
application code. Bindings, handlers, and script-runtime metadata were
identical, and both versions were listed by `wrangler versions list`. Because
code identity was not proven, the multipart E2E was repeated against candidate
#35, which required activating #35.

Before activation, the exact target was verified and archived:

- Worker `lantern-nuxt-rehearsal`; account `976a3a206836442db1102c6e5d7a0cf5`
  (`midnightcaravans@gmail.com`).
- D1 binding `lantern_staging_db` → `lantern-staging-db` /
  `5ce6be03-45c1-465e-a461-20e40148404e`.
- R2 binding `lantern_staging_media` → `lantern-staging-media`.
- Service binding `LANTERN_MEDIA_ORIGIN` → `lantern-media-rehearsal`.
- Both versions exposed staging public/anonymous mode, the same D1/R2/service
  targets, and secret names only; no production bindings were present.
- Current deployment was `0e9024a6-ee1c-4282-8ddc-dbd95e3f89c5` with version
  #33 at 100%, and both #33 and #35 were available.
- The default `--dry-run` against active #33 passed all preflight checks with
  no mutation.
- D1 baseline totals were users `7`, works `6`, auth_rate_limits `2`, with no
  existing `g0mp_*` users or `G0 multipart disposable *` works.

### 7.2 Candidate activation and pre-E2E checks

Candidate #35 was activated at 100% in deployment
`04d38f90-153e-4824-8caf-0ce638603201` at `2026-12-21T23:13:05.77401Z`
(§4 row 4), using only `wrangler.rehearsal.jsonc` and no `--yes`:

```sh
CLOUDFLARE_ACCOUNT_ID=976a3a206836442db1102c6e5d7a0cf5 \
  npx wrangler versions deploy 1486d440-2c6d-42be-88ae-ac92315d0ff0@100% \
  --name lantern-nuxt-rehearsal --config wrangler.rehearsal.jsonc \
  --message "G0 final candidate-specific verification: activate version #35 for disposable multipart E2E"
```

After activation, `wrangler deployments status` confirmed #35 at 100%, and
`node scripts/staging-multipart-e2e.mjs --candidate --dry-run` passed all
target/isolation checks (run `mxxwv9zd-ed3d2dd284b3`) with active deployment
`04d38f90-153e-4824-8caf-0ce638603201`, version #35, and restoration target #33
available.

The first candidate dry-run, smoke, and media attempts encountered a transient
Cloudflare connectivity failure (`fetch failed` / Wrangler "A fetch request
failed, likely due to a connectivity issue"). The failure outputs were
preserved, and a direct health probe returned `200`. Sequential reruns then
passed:

| Check | Observed result | Status |
|---|---|---|
| Candidate dry-run | All preflight checks passed; no mutation | PASS |
| Rehearsal smoke check | `9/9` passed, exit `0` | PASS |
| Staging media check | `9/9` passed, exit `0`, `works=4` | PASS |

### 7.3 Candidate multipart E2E

`node scripts/staging-multipart-e2e.mjs --candidate` passed on candidate #35
(run `mxxwwcmq-f88209a1d76a`) in deployment
`04d38f90-153e-4824-8caf-0ce638603201`.

Temporary fixture identifiers (no secrets):

| Item | Identifier |
|---|---|
| Run ID | `mxxwwcmq-f88209a1d76a` |
| Disposable D1 user | id `13`, username `g0mp_f88209a1d76a`, email `g0mp-f88209a1d76a@g0.invalid` |
| Disposable work | id `28`, title `G0 multipart disposable e7b6d4cd4ae2`, draft `Video` |
| R2 object | `uploads/videos/28/video-438b4221d7ef486ea0638137.mp4` |
| Media path | `/media/uploads/videos/28/video-438b4221d7ef486ea0638137.mp4` |
| Payload | `16,781,313` bytes (`16,777,216` + `4,097`) |

| Stage | Observed result | Status |
|---|---|---|
| Staging auth | CSRF token/cookie present; login `200`, user `13`, database `staging`; staging session confirmed by `/api/auth/me` | PASS |
| Create disposable work | `POST /api/studio/works` `200`, workId `28`, type `Video`; D1 row draft with `video_path=null` | PASS |
| Multipart start | `POST .../start` `201`, valid key pattern, `partSize=16777216`, uploadId length `343`, `Cache-Control: no-store` | PASS |
| Part 1 | `PUT .../part` `200`, partNumber `1`, `16,777,216` bytes, ETag present, `Cache-Control: no-store` | PASS |
| Part 2 | `PUT .../part` `200`, partNumber `2`, `4,097` bytes, ETag present, `Cache-Control: no-store` | PASS |
| Complete | `POST .../complete` `200`, returned expected `videoPath`, `16,781,313` bytes | PASS |
| D1 media reference | `works.video_path` equals returned path, `status=draft`, `updated_at=2026-12-21T23:35:39.332Z` | PASS |
| Studio reference | `GET /api/studio/works/28` `200`, `videoUrl` matches, `writable=true` | PASS |
| Media full GET | `200`, `16,781,313` bytes, SHA-256 matched generated payload, `video/mp4`, `private, no-store` | PASS |
| Media HEAD | `200`, `0` body bytes, `Content-Length: null` (Nitro-stripped), `video/mp4`, `Accept-Ranges: bytes`, `private, no-store` | PASS |
| Media boundary range GET | `Range: bytes=16777208-16777223` → `206`, `16` bytes, `Content-Range: bytes 16777208-16777223/16781313`, bytes matched across boundary | PASS |
| Anonymous draft media | `404`, `Media not found.`, `Cache-Control: no-store` | PASS |

### 7.4 Candidate cleanup and restoration

Independent post-E2E checks confirmed cleanup and unchanged totals:

| Cleanup check | Observed | Status |
|---|---|---|
| Draft work delete | `POST /api/studio/works/28/delete` `200`; work row removed | PASS |
| R2 object cleanup | Exact-key probe returned exit `1` with `The specified key does not exist.` for `uploads/videos/28/video-438b4221d7ef486ea0638137.mp4` | PASS |
| D1 fixture cleanup | Targeted rows absent: fixture user `0`, fixture work `0`, chapters `0`, episodes `0`, comments `0`, email_tokens `0`; wildcard `g0mp_*` users `0`, `G0 multipart disposable *` works `0` | PASS |
| Rate-limit cleanup | `auth_rate_limits` restored to exact pre-run snapshot: `rows=2`, matching windows/attempts/expiry values | PASS |
| D1 totals | Before and after: users `7`, works `6`, auth_rate_limits `2` | PASS |
| Existing content | Candidate media check passed `9/9`; public catalog remained `works=4` | PASS |

Version #33 was restored exactly at 100% in deployment
`c4e52026-cce5-4ae1-a96c-1f6aa40c47c3` at `2026-12-21T23:36:24.883425Z`
(§4 row 5), using only `wrangler.rehearsal.jsonc` and no `--yes`:

```sh
CLOUDFLARE_ACCOUNT_ID=976a3a206836442db1102c6e5d7a0cf5 \
  npx wrangler versions deploy ca2ee262-e979-4127-9b5b-c7ef5089cd10@100% \
  --name lantern-nuxt-rehearsal --config wrangler.rehearsal.jsonc \
  --message "G0 final candidate verification: restore exact prior staging version #33"
```

Post-restore verification:

- `wrangler deployments status` confirmed #33 at 100% in deployment
  `c4e52026-cce5-4ae1-a96c-1f6aa40c47c3`.
- Post-restore `node scripts/rehearsal-smoke-check.mjs` passed **9/9**, exit
  `0`.
- Post-restore D1 totals remained users `7`, works `6`, auth_rate_limits `2`,
  with `g0mp_*` users `0` and `G0 multipart disposable *` works `0`.
- `lantern-media-rehearsal` remained on deployment
  `dbe289a8-cf24-4afd-a2ff-18cd0a242157`, version
  `e0179b82-45b9-44e8-84cb-201e9b313995` at 100%, unchanged.
- No secret value, password, CSRF token, session cookie, production resource,
  published work, release gate, or sign-off file was touched.

**Candidate-specific disposition:** PASS for candidate #35; cleanup verified;
original version #33 restored exactly at 100% with post-restore smoke passing
9/9.

## 8. Historical B7 legacy media fixture review

The closed B7 record (`docs/B7_STAGING_REHEARSAL_WINDOW_20261126_02.md`) lists
three strict media assertions in §7 (`:259-267`) and records that all three
passed on 2026-11-26 (`:358-374`). Those assertions are historical fixture
expectations tied to the media route and fixture state at that time.

### 8.1 Observed responses on the restored current route

Read-only GET requests against the restored staging rehearsal Worker on
2026-12-22 produced:

| Request | B7 historical expectation | Current observed response |
|---|---|---|
| `GET /media/a1-rehearsal/cover.png` | `200`, `Content-Type: image/png`, 11 bytes, SHA-256 `2c8648d1...3a90c` | `404`, `Content-Type: application/json`, `Cache-Control: no-store`, Nuxt JSON error body `message: "Media not found."` |
| `GET /media/smoke-missing-object` | `404`, plain body `Media not found.` | `404`, `Content-Type: application/json`, `Cache-Control: no-store`, JSON body with `statusCode: 404`, `statusMessage: "Media not found."`, `message: "Media not found."` |
| `GET /media/a1-rehearsal/video.mp4` with `Range: bytes=2-5` | `206`, body `cdef`, `Content-Range: bytes 2-5/10` | `404`, `Content-Type: application/json`, `Cache-Control: no-store`, no `Content-Range`, `message: "Media not found."` |

None returned `503`.

### 8.2 Why the B7 assumptions do not apply to the current Nuxt route

The B7 audit (`docs/B7_STAGING_REHEARSAL_WINDOW_20261126_02.md:81,89-93`)
assumed each `/media/*` request was forwarded to `LANTERN_MEDIA_ORIGIN`
(`lantern-media-rehearsal`) and answered by the Flask `media_worker.py` through
R2 `head`/`get`, with the `a1-rehearsal` fixture objects present in staging R2.
The current Nuxt route has several structural behaviors that invalidate that
historical assumption:

1. **D1 reference authorization happens before storage access.**
   `server/routes/media/[...key].get.ts:179-209` resolves the request database
   and queries staging D1 for `works.cover`, `works.video_path`, and
   `comic_pages.image_path`. A key is served only when referenced by a published
   work/episode or by the authenticated owner. Unreferenced keys are rejected
   with 404 before any R2 read, even if an object exists in R2. This behavior is
   explicitly covered by `tests/media-serving.test.ts:168-175` (“rejects
   unreferenced and unknown object keys even if R2 contains them”) and by the
   HEAD/range authorization parity test at `:189-212`. The legacy
   `a1-rehearsal/*` keys are not among the current staging catalog's published
   media references, so they are denied at this gate.
2. **Staging does not forward to the Flask media origin.** At
   `server/routes/media/[...key].get.ts:211-227`, the `LANTERN_MEDIA_ORIGIN`
   branch is used only when `!stagingObject`. For `databaseName === 'staging'`,
   `stagingObject` is true and the route reads staging R2 directly through
   `env.lantern_staging_media`. The current staging route therefore no longer
   provides the legacy Flask-origin response contract described by B7.
3. **Error bodies are Nuxt JSON, not legacy plain text.** `mediaErrorResponse`
   at `server/routes/media/[...key].get.ts:88-151` deliberately returns a
   controlled JSON envelope with `Cache-Control: no-store`; it does not return
   the historical plain body `Media not found.`. Consequently even the missing
   object probe cannot match B7's exact-body expectation.
4. **Range handling is never reached after authorization failure.** The video
   Range branch (`server/routes/media/[...key].get.ts:232-246`) is only reached
   after the D1 reference/authorization gate succeeds. The legacy fixture video
   returns 404 at that gate, so it cannot yield `206` or `Content-Range`.
   Real published staging media does work: `npm run staging:media-check`
   returned `206`, 4 bytes, `Content-Range: bytes 0-3/784755576` for the
   published work 10 video.

The application smoke check still passes **9/9** because its media check
accepts either `404` or `503` for `/media/smoke-missing-object`; it does not
assert the B7 strict fixture bodies or the legacy fixture keys.

### 8.3 B7 legacy fixture disposition

**B7 disposition: NOT APPLICABLE TO THE CURRENT NUXT ROUTE / LEGACY FIXTURE
MISMATCH.** The B7 strict media fixtures are legacy staging-rehearsal fixture
expectations, not current published staging catalog media. They do not apply
unchanged to the current Nuxt staging route because that route authorizes D1
references and does not forward staging requests to the Flask media origin.
Making the legacy fixtures pass would require altering staging D1/R2 fixture
data or weakening media authorization/route behavior; neither was performed or
authorized. Existing published staging media was not modified, and these
responses are recorded as legacy fixture/endpoint mismatches rather than
current-route application failures. The current read-only
`npm run staging:media-check` remains the applicable live media check and
reported **9/9 passed, 0 failed, 0 skipped**.

## 9. Scope boundaries, limitations, and untested operations

The following were intentionally **not** tested or performed:

- Registration, email verification, forgot/reset password, email delivery, or
  verification-link workflows. The disposable E2E user was inserted directly in
  staging D1 with `email_verified = 1` so the real staging login/session flow
  could be used without sending email.
- Comments, likes, reports, chapter/comic/episode workflows, thumbnail/direct
  video upload, publishing actions, or account/profile edits.
- **The multipart abort route itself was not exercised.** All three multipart E2E
  execution attempts (baseline attempt 1, baseline attempt 2, and candidate #35)
  completed their uploads, so the cleanup path never called
  `POST .../video-multipart/abort`. The script includes an application abort
  fallback if an upload is left unfinished, but that route was not invoked in
  these live runs. Wrangler CLI does not expose a multipart-upload listing
  command, so verification relies on completion closing the upload and
  exact-key object absence probes; no direct R2 multipart-upload list was
  performed.
- B7 strict fixture repair: no legacy `a1-rehearsal` objects were created or
  restored, no staging D1 rows were altered, and no authorization or media route
  behavior was weakened to force a pass.
- Staging D1/R2 mutations outside the unique disposable E2E fixture records and
  objects described in §§6–7. All such temporary records/objects were verified
  removed, and the pre-run `auth_rate_limits` snapshots were restored exactly.
- Production Workers, production D1, production R2, production secrets,
  production routes/domains, or production traffic.
- Preview URL behavior beyond the rehearsal config assertion and deployment
  output review.

The read-only verification checks used GET/HEAD requests and read-only CLI
queries. Live staging activity was not wholly read-only: the executed scope
included the disposable multipart fixture workflows in §§6–7 and their
exact-identifier cleanup/verification, the `auth_rate_limits` snapshot
restorations, and the staging deployment/activation/restoration operations in
§4 and §§5–7. All deployment operations used only `wrangler.rehearsal.jsonc`
and no `--yes`. Existing published content and media were not modified; post-run
media checks passed `9/9`.

One candidate verification attempt encountered a transient Cloudflare
connectivity failure during pre-E2E dry-run/smoke/media checks; those failed
outputs were preserved, and the sequentially rerun checks passed as recorded in
§7.2.

## 10. Archived evidence

Exact command outputs and Wrangler metadata JSON archived outside the
repository at:

```text
$HOME/.local/share/opencode/worktrees-evidence/lantern-g0-media-20261222
```

Key archived files:

- `pre-nuxt-status.json`, `pre-nuxt-version.json`
- `pre-media-status.json`, `pre-media-version.json`
- `deployed-status.json`, `deployed-version.json`, `deployed-deployments.json`
- `smoke-deployed.txt`, `media-deployed.txt`
- `restored-status.json`, `smoke-restored.txt`
- `b7-strict-current.txt` (post-restoration read-only B7 strict-fixture responses)
- `multipart-e2e-dry-run.txt`, `multipart-e2e-dry-run-final.txt`
- `multipart-e2e-execution-attempt1.txt` (first attempt with HEAD assertion failure; cleanup verified)
- `multipart-e2e-execution-attempt2.txt` (successful baseline run with verified cleanup)
- `multipart-post-run-state.txt` (active deployments, D1 totals/cleanup checks, R2 exact-key probes)
- `multipart-post-run-media-check.txt` (post-run `9/9` read-only media check)
- `multipart-post-run-npm-test.txt` (post-run `61 files / 769 tests`)
- `final-pre-whoami.json`, `final-pre-active-deployment.json`, `final-pre-versions-list.json`
- `final-pre-version-33.json`, `final-pre-version-35.json`
- `final-pre-d1-info.json`, `final-pre-r2-bucket-info.txt`
- `final-pre-dry-run-active-33.txt`, `final-pre-d1-totals.json`
- `final-activate-candidate.txt`, `final-candidate-active-deployment.json`
- `final-candidate-dry-run-attempt1-network-failure.txt`
- `final-candidate-smoke-attempt1-network-failure.txt`
- `final-candidate-media-check-attempt1-network-failure.txt`
- `final-candidate-dry-run.txt`, `final-candidate-smoke.txt`, `final-candidate-media-check.txt`
- `final-candidate-multipart-e2e.txt`
- `final-candidate-post-e2e-state.txt`, `final-candidate-r2-probe-stderr.txt`
- `final-restore-version-33.txt`, `final-restored-deployment-status.json`
- `final-post-restore-smoke.txt`, `final-post-restore-d1-totals.json`
- `final-cleanup-npm-test.txt` (final cleanup `61 files / 769 tests` rerun)

No secret values, passwords, CSRF tokens, or session cookies are included in
this record or the archived evidence.

## 11. Final technical status and release-gate boundary

### 11.1 Technical G0 evidence status

| Item | Final status |
|---|---|
| Local automated checks | PASS — 61 test files / 769 tests, route coverage, build, syntax checks, `git diff --check` exit `0` |
| Initial deployed candidate checks on #35 | PASS — smoke 9/9, media 9/9 (§5) |
| Baseline multipart E2E on restored #33 | PASS — start, parts, complete, D1/studio references, media GET/HEAD/boundary range, draft privacy, cleanup verified (§6) |
| Final candidate-specific verification on #35 | PASS — dry-run, smoke 9/9, media 9/9, multipart E2E, cleanup verified (§7) |
| Candidate #35 current traffic state | Not active; verified and then replaced by exact #33 restoration |
| Final active staging version | #33 `ca2ee262-e979-4127-9b5b-c7ef5089cd10` at 100% in deployment `c815f2cf-40ca-4b9b-9a75-72b603a0839e` (reconfirmed 2026-12-23; Addendum A) |
| Post-restore smoke | PASS — 9/9, exit `0` (§7.4) |
| D1 totals before/after | users `7`, works `6`, auth_rate_limits `2`; no temporary `g0mp_*` users or `G0 multipart disposable *` works remain |
| Staging R2 temporary objects | None remain; exact candidate key probe returned `The specified key does not exist.` |
| Published staging content/media | Unchanged; post-run read-only media checks passed `9/9`, catalog `works=4` |
| Media-origin Worker | Unchanged at deployment `dbe289a8-cf24-4afd-a2ff-18cd0a242157` / version `e0179b82-45b9-44e8-84cb-201e9b313995` at 100% |
| Technical G0 evidence disposition | COMPLETE for the executed staging scope; candidate #35 verified PASS and #33 restored |

### 11.2 Formal release-gate boundary and final worktree

This document is evidence for owner review only and does **not** grant formal
release-gate approval:

- `docs/release-gates.json`: **unchanged**.
- `docs/release-signoff.json`: **unchanged**.
- G0 is **not** changed to passed by this document; formal release-gate approval
  remains a separate owner decision.
- Source commit pin remains `ac0733b2bfed9c3a8bec735962a51c901eb493a8`.
- No commit, push, merge, or production operation was performed during the verification sequence before this evidence-package commit.
- No persistent staging fixture or candidate traffic remains; staging is on
  original version #33 at 100%.

Pre-commit worktree status snapshot (recorded immediately before the evidence-package commit, when HEAD was `ac0733b2bfed9c3a8bec735962a51c901eb493a8`):

```text
 M package.json
 M tests/environment-configs.test.ts
 M wrangler.rehearsal.jsonc
?? docs/G0_STAGING_VERIFICATION_20261222.md
?? scripts/staging-media-check.mjs
?? scripts/staging-multipart-e2e.mjs
```

## Addendum A — Post-review checks (2026-12-23)

This addendum records verification performed after the original G0 evidence
sequence. It supplements, rather than rewrites, the historical deployment
timeline above.

### A.1 Current rehearsal deployment

- Worker: `lantern-nuxt-rehearsal`.
- Active deployment: `c815f2cf-40ca-4b9b-9a75-72b603a0839e`.
- Active version: original baseline #33,
  `ca2ee262-e979-4127-9b5b-c7ef5089cd10`, at 100%.
- Candidate #35 remained available but inactive.
- The multipart E2E dry-run passed all 16 preflight checks. It confirmed the
  rehearsal account, exact staging D1/R2 bindings, media service, schema,
  health endpoint, and anonymous authentication response.
- The dry-run explicitly performed no D1, R2, or Worker mutation.

The latest dry-run observed four rows in `auth_rate_limits`. This is a
subsequent read-only observation; the earlier §11.1 count of two is retained
as the historical post-E2E snapshot and is not represented as the later count.

### A.2 Read-only media verification and hostname guard

- The baseline media check passed 9/9 checks, with zero failures and zero
  skipped checks.
- Published staging cover GET/HEAD requests passed.
- Published video byte-range delivery returned HTTP 206 with the expected
  four bytes and Content-Range.
- Unknown/unreferenced media returned HTTP 404 with `Media not found.`
- The media verifier now rejects any target other than the exact rehearsal
  origin `https://lantern-nuxt-rehearsal.midnightcaravans.workers.dev/`.
- Negative test using `https://example.com/` was rejected with exit code 64.

These media checks were read-only and did not upload or delete media objects.

### A.3 Multipart cleanup verifier hardening

The multipart E2E script's final D1 cleanup verification now also counts
`comic_pages` belonging to the disposable work's episodes. The cleanup report
includes that count.

After this code change:

- Both staging scripts passed `node --check`.
- The rehearsal-only multipart dry-run passed all 16 preflight checks.
- No additional live multipart E2E was run after this particular cleanup
  assertion was added. The live multipart E2E results remain those recorded
  in §§6–7; the new assertion is syntax-checked but not yet live-exercised.

### A.4 Latest local verification

| Check | Result |
|---|---|
| `npm run verify` | PASS — 48 route dispositions, 61 test files, 769 tests, Cloudflare Nitro production build |
| `node --check scripts/staging-media-check.mjs` | PASS |
| `node --check scripts/staging-multipart-e2e.mjs` | PASS |
| Wrong-host rejection test | PASS — exit code 64 |
| Multipart staging dry-run | PASS — 16 preflight checks; no mutation |
| Baseline read-only media check | PASS — 9/9; zero skipped |
| `git diff --check` | PASS — no whitespace errors |

### A.5 Scope and approval boundary

No deployment, candidate activation, D1/R2 mutation, production operation,
release-gate edit, or sign-off edit was performed during these post-review
checks.

The rehearsal Worker remains on original baseline #33 at 100%. The
`comic_pages` assertion has not been re-exercised in a live multipart run.

This addendum does not itself grant formal G0 approval or change the
application source pin, `docs/release-gates.json`, or
`docs/release-signoff.json`.


## Addendum B — Evidence package commit (2026-12-23)

- Branch: `fix/g0-staging-media-verification-20261222`.
- Local evidence commit: `79191a6bab17b133137c6eba9e1ce19ff7eb2fbd`.
- Parent commit: `ac0733b2bfed9c3a8bec735962a51c901eb493a8`.
- Commit message: `test(staging): add isolated G0 verification tools`.
- The six-file evidence package was committed locally; the working tree was
  clean immediately afterward.
- This commit has not been pushed, merged, or deployed.
- The application source pin remains
  `ac0733b2bfed9c3a8bec735962a51c901eb493a8`.
- `docs/release-gates.json` and `docs/release-signoff.json` remain unchanged.
- This commit does not grant formal G0 approval. Source pin and candidate
  provenance must be reconciled separately before a release candidate is
  approved or deployed.

## Addendum C — Live multipart cleanup assertion exercised (2026-12-23)

This addendum records the live staging run performed after Addenda A and B.
It supersedes the earlier forward-looking statements in Addendum A.3 and A.5
that the new `comic_pages` cleanup assertion had not yet been exercised.

### C.1 Environment and preflight

- Run identifier: `mxzj8wcw-802efaf4c76d`.
- Worker: `lantern-nuxt-rehearsal`.
- Active deployment: `c815f2cf-40ca-4b9b-9a75-72b603a0839e`.
- Active version: baseline #33,
  `ca2ee262-e979-4127-9b5b-c7ef5089cd10`, at 100%.
- Staging D1: `lantern-staging-db`,
  `5ce6be03-45c1-465e-a461-20e40148404e`.
- Staging R2: `lantern-staging-media`.
- All 16 preflight checks passed. The script confirmed the rehearsal
  configuration, account identity, active deployment/version, bindings,
  staging schema, R2 identity, health endpoint, and anonymous auth state.
- The pre-run `auth_rate_limits` snapshot contained four rows.

### C.2 Live multipart and access-control results

- Disposable staging user created and authenticated successfully.
- Disposable draft Video created as work ID `31`.
- Multipart start and both parts succeeded: 16,777,216 bytes and 4,097 bytes.
- Multipart completion succeeded; total uploaded size was 16,781,313 bytes.
- D1 `video_path` and the Studio media reference matched the completed upload.
- Full media GET returned HTTP 200 and matched the expected SHA-256.
- HEAD returned HTTP 200 with the expected media type and byte-range support.
  Nitro stripped the Content-Length header on this response.
- Boundary-range GET returned HTTP 206 with the expected 16 bytes and
  Content-Range.
- Anonymous access to the draft media remained private and returned HTTP 404.

### C.3 Cleanup verification

- Draft work deletion returned HTTP 200.
- The exact temporary R2 object key was confirmed absent.
- D1 cleanup verification returned zero for every checked fixture category:
  users, works, chapters, episodes, `comic_pages`, comments, and email tokens.
- `auth_rate_limits` was restored and verified identical to its exact
  four-row pre-run snapshot.
- Temporary fixture identifiers removed:
  user ID `16`, work ID `31`, and the exact upload object recorded in the
  execution output.
- The live run ended with `SUCCESS: multipart E2E passed and cleanup was verified`.

This live run exercises the `comic_pages` cleanup assertion that had
previously only passed syntax and dry-run checks. It was performed against
the restored baseline #33, not candidate #35.

### C.4 Scope and approval boundary

The live test made temporary, isolated staging D1 and R2 changes and verified
their cleanup. It did not deploy or activate a Worker version, change traffic,
modify production, or edit release-gate/sign-off files. Baseline #33 remained
active at 100%.

Addendum B's statement that the evidence commit had not yet been pushed is
retained as a snapshot of the state at the time it was written. Subsequently,
the branch was pushed and draft PR #22 was opened:
https://github.com/MidnightCaravan/Lantern-Nuxt-Staging/pull/22

This addendum records technical staging evidence only. It does not grant
formal G0 approval, validate candidate #35's source provenance, change the
application source pin, or modify `docs/release-gates.json` or
`docs/release-signoff.json`. Final candidate-specific verification and
release-owner approval remain separate gates.
