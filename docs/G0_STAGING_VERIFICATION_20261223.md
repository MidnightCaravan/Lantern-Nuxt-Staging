# G0 Staging Verification Record — 2026-12-23

**Record status:** Candidate-specific technical evidence prepared for owner review. Formal G0 gate acceptance remains a separate owner decision. This record does not grant production deployment authority.

## 1. Source and build identity

| Field | Value |
|---|---|
| Repository | `MidnightCaravan/Lantern-Nuxt-Staging` |
| Application source commit | `3e315b1f1b1eaf04b26e97c7af06ade09385e293` |
| Source tree hash | `sha256:cdf57faffe7f0c6e112c27f7d816d20260200324bb4dab30be6a72cdaeb6c0ee` |
| Build ID | `lantern-2026-12-23T05-37-35-699Z-3e315b1f1b1e-83e7803b-e470-4ea0-a200-ccac5d374bd3` |
| Build time | `2026-12-23T05:37:35.699Z` |
| Artifact hash | `sha256:46ab7c1d70e758285adc4ae1693380e45d7806c653d1798d9a1c317d7041ed38` |
| Artifact files / bytes | 313 / 6,797,259 |
| Node / npm | `v22.23.1` / `11.19.0` |
| Verification command | `npm run verify` |
| Control checkout SHA recorded in manifest | `2321b1fbddfb4e6fdb583d7d34d9b3d291c9e5f7` |
| Provenance provider | `local` |

The release build script completed successfully and created `.output/release-manifest.json`. The manifest records the exact source, source-tree hash, artifact hash, file list, production configuration hash, and media configuration hash. The Cloudflare upload was initiated from this candidate worktree. The Cloudflare version annotation records the source short SHA and artifact-hash prefix; this is an operator-recorded upload chain, not an independently signed build attestation.

## 2. Staging target and candidate deployment

Only the separate rehearsal Worker was used:

- Worker: `lantern-nuxt-rehearsal`
- Rehearsal origin: `https://lantern-nuxt-rehearsal.midnightcaravans.workers.dev`
- Staging D1: `lantern-staging-db`, ID `5ce6be03-45c1-465e-a461-20e40148404e`
- Staging R2: `lantern-staging-media`
- Media Service Binding: `LANTERN_MEDIA_ORIGIN` → `lantern-media-rehearsal`
- Anonymous-write and public-read database selectors: `staging`

Before activation, baseline version #33 (`ca2ee262-e979-4127-9b5b-c7ef5089cd10`) was confirmed at 100% in deployment `c815f2cf-40ca-4b9b-9a75-72b603a0839e`.

The candidate upload created:

| Field | Value |
|---|---|
| Worker version | #36 |
| Version ID | `6d025e66-3485-4e4f-97c2-f43ed0324991` |
| Uploaded | `2026-12-23T05:56:32.361875Z` |
| Script etag | `e24c545b899d8869b5b5823d58ad3344e5ab61204af2a610727d9d0314455495` |
| Upload annotation | `G0 candidate source 3e315b1; verified artifact 46ab7c1d` |

Candidate #36 was activated at 100% in rehearsal deployment `d591791b-fcb7-446e-91df-313b4f023500`, created `2026-12-23T06:02:10.940178Z`.

The uploaded version's binding inspection confirmed the expected staging D1, staging R2, rehearsal media service, Assets, public/anonymous staging selectors, and required secret binding names. Secret values were not requested or recorded. No production D1 or R2 binding was present in the inspected version binding list.

## 3. Candidate runtime checks

All checks below were run against candidate #36 while it was active at 100%.

| Check | Result |
|---|---|
| Rehearsal application smoke | PASS — 9/9 |
| Published-media verifier | PASS — 9 checks, 0 failures, 0 skipped |
| Public catalog source | `source=staging`, 4 works |
| Published cover GET/HEAD | PASS for works 11, 9, and 10 |
| Published video range | PASS — HTTP 206, 4 bytes, valid Content-Range |
| Unknown/unreferenced media | PASS — HTTP 404, `Media not found.` |
| Multipart verifier dry-run | PASS — all 16 environment/isolation checks; no mutation |

Smoke checks covered the rehearsal health endpoint, application shell, login, discovery, public works API, anonymous session state, legacy verification alias, logout parity, and missing-media behavior.

The media verifier performed GET/HEAD checks for published covers, one bounded video-range request, and an unknown/unreferenced media denial check. No published media was modified.

## 4. Candidate multipart upload end-to-end test

The temporary candidate-specific verifier targeted exact version #36 and retained baseline #33 as its restoration target.

- Run ID: `mxzql6a0-8277082c3b7f`
- Disposable staging user ID: `17`
- Disposable draft Video work ID: `32`
- R2 key: `uploads/videos/32/video-fffecc8956c84e1782c09588.mp4`
- Payload: `16,781,313` bytes (`16,777,216` + `4,097`)

Results:

| Stage | Observed result |
|---|---|
| Disposable user creation | PASS — staging D1 only |
| CSRF and staging login | PASS — HTTP 200; session identified staging database |
| Draft Video work creation | PASS — HTTP 200; draft row initially had `video_path=null` |
| Multipart start | PASS — HTTP 201; 16 MiB part size |
| Part 1 | PASS — HTTP 200; 16,777,216 bytes |
| Part 2 | PASS — HTTP 200; 4,097 bytes |
| Multipart completion | PASS — HTTP 200; expected media path returned |
| D1 media reference | PASS — draft `works.video_path` matched returned path |
| Studio media reference | PASS — HTTP 200; `videoUrl` matched and `writable=true` |
| Full media GET | PASS — HTTP 200; 16,781,313 bytes; SHA-256 matched generated payload |
| Media HEAD | PASS — HTTP 200; empty body; Nitro-stripped `Content-Length`; correct media type and range support |
| Boundary-spanning range | PASS — HTTP 206; 16 bytes matched payload across multipart boundary |
| Anonymous draft access | PASS — HTTP 404; `Media not found.` |

## 5. Cleanup verification

The test cleanup completed successfully:

- Draft work deletion through the application API returned HTTP 200.
- Exact R2 object probe confirmed the generated object key was absent.
- D1 cleanup verification returned zero for users, works, chapters, episodes, comic pages, comments, and email tokens associated with the disposable fixture.
- `auth_rate_limits` was restored to the exact pre-run snapshot: 4 rows, with matching prior values.
- The verifier reported `SUCCESS: multipart E2E passed and cleanup was verified`.

No existing published work or media object was used as a fixture or modified.

## 6. Baseline restoration and post-restore checks

After candidate verification, exact baseline version #33 was restored to 100% in deployment:

`aaa6c2b4-4242-4c81-939c-f82b81d54682`

The deployment was created `2026-12-23T06:17:42.750131Z`. A fresh deployment-status check confirmed version #33 at 100%.

Post-restoration checks:

| Check | Result |
|---|---|
| Rehearsal smoke | PASS — 9/9 |
| Published-media verifier | PASS — 9 checks, 0 failures, 0 skipped |
| Public staging catalog | PASS — 4 works |
| Published video range | PASS — HTTP 206 |
| Unknown/unreferenced media denial | PASS — HTTP 404 |

Candidate #36 is no longer receiving rehearsal traffic. Baseline #33 is restored at 100%.

## 7. Scope limitations

- The multipart abort route was not exercised because the upload completed successfully. The verifier contains an abort cleanup path for unfinished uploads, but this live run did not invoke it.
- The live fixture was a Video work. The cleanup query asserted zero related `comic_pages` rows, but this run did not create a non-empty comic episode/page fixture and therefore did not exercise deletion of existing comic-page rows.
- This run did not exercise registration, email verification, password reset, or other account/content write flows outside the multipart upload scope.
- Candidate-to-artifact provenance is documented from the local manifest, upload command, and Cloudflare annotation. No independent signed build attestation was produced.

## 8. Approval and production boundary

This record documents technical staging evidence for source `3e315b1f1b1eaf04b26e97c7af06ade09385e293`. It does not itself mark G0 passed, provide G3 sign-off, or authorize production activity.

No production Worker was deployed or activated. No production D1/R2 resource, secret value, production traffic, DNS, route, custom domain, trigger, or production-write setting was changed. Formal gate state and owner sign-off remain separate release-control decisions.
