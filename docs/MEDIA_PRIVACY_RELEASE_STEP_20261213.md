# Media privacy release step — inventory and cache invalidation plan, 2026-12-13

**Status:** the approved read-only Production D1 media inventory has been
**executed and reviewed** (2026-12-13); results are recorded in
"Production inventory execution results — 2026-12-13" below. The media privacy
release itself is **not deployed** and remains incomplete.
**Approval required before any step below:** see §6.
**Non-actions:** no Cloudflare API call, deploy, purge, setting change, commit,
or push; no release gate was modified. The only Production operation performed
was the approved `SELECT`-only D1 inventory (invocations are itemized in
"Execution notes" below).

This is the next concrete step for releasing the media privacy gate that
already exists in the worktree but is not deployed.

## Amendment — 2026-12-19: response cache policy

This amendment records a later worktree change. It does **not** revise the
historical evidence above or in §5, which describes the deployed `f62b0ab`
build and the `public, max-age=31536000` header emitted by that build and by
the Flask media origin.

- The Nuxt media gate now returns `Cache-Control: no-store` for published
  media. Published media remains publicly accessible; it is simply no longer
  cached by clients.
- Owner-only (draft/unpublished) media returns `Cache-Control: private, no-store`.
- Anonymous and non-owner requests for private media return `404`.
- The policy applies to both direct R2 responses and Service Binding responses.
  For Service Binding responses, the gate clones the origin headers and removes
  upstream `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`,
  `Surrogate-Control`, and `Expires` before returning the response, preserving
  status, content headers, range headers, and streaming.
- Error responses, including `404`, `416`, and `503`, also return
  `Cache-Control: no-store`.
- The Flask media origin's historical `public, max-age=31536000` header is not
  the response policy enforced through the Nuxt gate.
- `no-store` cannot recall previously downloaded browser copies or purge
  existing Workers Cache entries. The Workers Cache and zone-cache purge
  requirements in §5 remain unchanged and still require separate review and
  approval. This amendment adds no public purge endpoint and performs no
  Cloudflare operation.
- Future read-only verification criteria are updated in §5.4 step 6:
  published media returns `200` with `Cache-Control: no-store`; owner-only media
  returns `200` with `Cache-Control: private, no-store`; anonymous and non-owner
  private requests return `404`.
- This change is local to the worktree and not deployed.

## Production inventory execution results — 2026-12-13

The inventory approval in §6 was granted and used for the 2026-12-13
execution. This section records execution evidence only; it changes no
approval boundary, no step of the cache-invalidation sequence in §5, and no
remaining approval requirement.

### Execution target

| Item | Value |
|---|---|
| Database | `lantern_db` |
| Database ID | `bf50e1be-81d7-4cd1-b082-8aa03a784860` |
| Environment | Production / remote |
| Wrangler configuration | `wrangler.release.jsonc` |
| Statement type | both statements `SELECT`-only |
| Database writes | zero; `changed_db: false` |

### Query 1 results — canonical media keys

| Metric | Result |
|---|---|
| Total canonical media keys | 1,570 |
| Covers | 4 |
| Videos | 1 |
| Comic pages | 1,565 |
| `public` | 1,570 |
| `private_only` | 0 |
| Duplicate references (`reference_count > 1`) | 0 |
| Cross-work references (`work_count > 1`) | 0 |
| Mixed media types (`media_type = 'mixed'`) | 0 |

### Query 2 results — invalid references

| Metric | Result |
|---|---|
| Total invalid references | 0 |
| `https_url` | 0 |
| `http_url` | 0 |
| `invalid_uploads_key` | 0 |
| `unexpected_path` | 0 |
| `other_non_uploads` | 0 |

### Privacy validation

- All 1,570 returned keys passed canonical grammar validation for their
  declared media type.
- Zero fragments, query strings, percent encoding, backslashes, traversal
  segments, unexpected characters, uppercase characters, or malformed
  extensions.
- The earlier internal message `raw-fragment leak in keys: True` was a
  false-positive label caused by a negated `not any(...)` expression. The
  expression counted zero matches, so there were zero actual matches and no
  key needed correction.
- No raw invalid values were returned, because Query 2 produced zero rows.
- The exact result artifact was inspected locally and remains unchanged.

### Result artifact

`.cache/production-media-key-inventory/media-key-inventory-rows-20261213T142320Z.json`

| Property | Value |
|---|---|
| Size | 638,702 bytes |
| Permissions | `0600` |
| SHA-256 | `22e8b59a02aea91e1937b420680aaa36e30b10c9814f1ca404c37e67015a83f2` |

The artifact is local-only and must not be committed or uploaded. It contains
canonical keys plus row ids, counts, and status strings — no user content.

### Execution notes

- Wrangler `--file --json` returned an execution summary rather than result
  rows.
- The same two approved `SELECT` statements were subsequently executed with
  `--command` to capture the result sets.
- D1 rejected the original long `GLOB` patterns as too complex. They were
  replaced with equivalent shorter length/offset/character checks, then
  locally validated before the successful data-bearing execution.
- The data-bearing execution reported 7,845 and 1,576 rows read across the two
  statements, zero rows written, and `changed_db: false`.

### Important coverage limitations

- `NULL` and whitespace-only media-column values were excluded by the query and
  were not inventoried.
- Unreferenced R2 objects were not inspected.
- URLs embedded in prose, avatars, legacy storage schemes, aliases, incomplete
  multipart uploads, and external copies were not inventoried.
- This is a D1 reference inventory, **not** a complete R2 object inventory.
- The media privacy gate remains unreleased.
- Workers Cache state remains `UNVERIFIED`.
- No cache invalidation, deployment, or purge has been performed.

This section satisfies the inventory approval described in §6 and nothing
further. The Workers Cache evidence, purge mechanism, deployment, verification,
and residual-risk acceptance in §5.4 are still unexecuted and require their own
approval.

## 1. Evidence basis

| Fact | Source |
|---|---|
| Production serves the `f62b0ab` build (version 53, deployment `053ded69…`) | `docs/PRODUCTION_DEPLOY_DELTA_20261213.md` §1-§2 |
| The deployed media handler authorizes nothing and forwards the origin response verbatim | `f62b0ab:server/routes/media/[...key].get.ts:101-103` |
| The Flask media origin marks every object `public, max-age=31536000` | `tests/fixtures/flask-worker-media-branch-20261118.py`, `docs/MEDIA_PRIVACY_AND_CACHE_INVALIDATION.md` §"Flask behavioral deviation" |
| The worktree adds a D1 gate and `private, no-store` for non-public objects | `server/routes/media/[...key].get.ts:56,76-99,109-114,162` |
| Schema has exactly three media-key columns | `migrations/0001_initial_schema.sql:20,64`, `migrations/0004_video_upload.sql:1` |
| Producers write three key shapes | §2 below |

## 2. Producers and stored key forms (verified in this worktree)

| Media type | Producer(s) | R2 key shape | Column value as stored |
|---|---|---|---|
| Cover | `server/api/dashboard/works/[id]/thumbnail.put.ts:66-70`, `server/api/studio/works/[workId]/thumbnail-direct.put.ts:20-26`, `server/api/dashboard/works/[id]/thumbnail.post.ts:104-109` | `uploads/covers/<workId>/cover.<png\|jpg\|jpeg\|webp\|gif>` | `/media/uploads/covers/…` (prefix included) |
| Video | `server/api/studio/works/[workId]/video-direct.put.ts:31,39`, `server/api/studio/works/[workId]/video-multipart/start.post.ts:26` + `complete.post.ts:63` | `uploads/videos/<workId>/video-<24 hex>.<mp4\|webm\|mov>` | `/media/uploads/videos/…` (prefix included) |
| Comic page | `server/api/comic/episodes/[episodeId]/pages.put.ts:44,72,79` | `uploads/comics/<workId>/<episodeId>/page-<n>-<16 hex>.<png\|jpg\|jpeg\|webp\|gif>` | bare key, no `/media/` prefix |

No other R2 producer exists: the only `bucket.put` calls in `server/` are the
three cover writers, `video-direct.put.ts`, and `pages.put.ts`; multipart video
uses R2 part uploads. `users.avatar` (`server/api/studio/profile.put.ts:20`) is
a free-text external URL, not an R2 upload.

The gate compares each request against both `key` and `/media/${key}`
(`server/routes/media/[...key].get.ts:76-87`), so the inventory accepts exactly
those two stored forms for every type. Nothing else is accepted — a leading
slash that is not `/media/`, a trailing slash, whitespace, a query string, a
fragment, an extra path segment, an uppercase character, or an unlisted
extension makes the reference invalid.

Canonical grammar enforced by the SQL (lowercase, exact producer formats):

| Type | Accepted stored forms | Canonical key |
|---|---|---|
| Cover | `<key>` or `/media/<key>` | `uploads/covers/<digits>/cover.(png\|jpg\|jpeg\|webp\|gif)` |
| Video | `<key>` or `/media/<key>` | `uploads/videos/<digits>/video-<24 lowercase hex>.(mp4\|webm\|mov)` |
| Comic page | `<key>` or `/media/<key>` | `uploads/comics/<digits>/<digits>/page-<digits>-<16 lowercase hex>.(png\|jpg\|jpeg\|webp\|gif)` |

`<digits>` is one or more decimal digits, no sign and no whitespace. Hex runs
are fixed length. Validation is done by extracting path segments with
`instr`/`substr` and matching with `GLOB`, which SQLite evaluates
case-sensitively, so an uppercase extension or hex digit is rejected rather
than normalized.

The `/media/uploads/` prefix is checked with an exact case-sensitive
`substr(raw_value, 1, 15) = '/media/uploads/'` comparison. It is deliberately
not `LIKE`: SQLite's `LIKE` is ASCII case-insensitive by default and would
accept `/MEDIA/uploads/...`, `/Media/uploads/...`, and
`/media/Uploads/...`, none of which are canonical. Those values are rejected
and appear in Query 2 as `unexpected_path`.

## 3. Proposed read-only SQL

Saved at **`scripts/production-media-key-inventory.sql`**. Two `SELECT`-only
statements; no PRAGMA, DDL, or DML. Each statement is self-contained: the
shared CTE chain (`raw_refs` → `refs` → `segmented` → `parts` → `parts2` →
`parts3` → `parsed` → `validated`) is repeated before both `SELECT`s, so
either can be run alone. Validated against the real migrations in a local
in-memory SQLite database with valid keys of all three types, external URLs
with token parameters, malformed `uploads/` keys, path traversal, extra path
segments, wrong extensions, uppercase filenames, legitimate keys carrying a
`/media/` prefix, and `/MEDIA/`, `/Media/`, and `/media/Uploads/` prefix
variants for covers, videos, and pages.

### Query 1 — key inventory

Structure: `raw_refs` unions the three reference sources into one row per
reference; `refs` normalizes the stored value to an object key; the
`segmented`/`parts`/`parts2`/`parts3`/`parsed` stages extract path segments;
`validated` applies the per-type grammar and marks each reference valid or
invalid; `per_key` aggregates only valid references by `media_key`.

The validation gate is the privacy control: Query 1 projects a raw key only
when `is_valid = 1`. Invalid references are **excluded**, not masked into a
placeholder — a placeholder would merge unrelated references and corrupt the
counts. Every excluded reference appears once in Query 2 instead.

Joins and why each is needed:

| Source | Joins | Reason |
|---|---|---|
| Covers | `works` only | `works.status` is the entire publication rule for a cover |
| Videos | `works` only | same rule for `video_path` |
| Comic pages | `comic_pages` → `comic_episodes` on `id = episode_id` → `works` on `id = work_id` (both **LEFT** joins) | page visibility requires **both** parent statuses, and the work join supplies `work_id` and `work_status`; LEFT joins keep an orphan page row in the inventory (as `private_only` with `NULL` work) instead of silently dropping it |

Deliberate omissions: `users` is never joined (no usernames, emails, hashes);
`chapters.comments`/`comments.body` are never read; no `works.title`,
`description`, or `comic_episodes.title` is selected.

Output columns (Query 1):

| Column | Meaning |
|---|---|
| `media_key` | Canonical R2 object key that passed validation, e.g. `uploads/comics/12/34/page-1-ab12cd34ef567890.png`. No `/media/` prefix, no leading slash. This is the exact purge path suffix. |
| `media_type` | `cover`, `video`, or `comic_page`. `mixed` is retained as a defensive fallback but cannot occur while validation is strict, because the three grammars have different prefixes. |
| `reference_count` | Number of valid application rows referencing this key. `>1` means duplicated references (e.g. the same comic page inserted twice). Invalid references are excluded here and listed in Query 2. |
| `public_reference_count` | How many of those references satisfy the publication rule. |
| `serving_state` | `public` when `public_reference_count > 0` (any public reference exposes the object), otherwise `private_only`. Mirrors the gate exactly. |
| `work_id` | Lowest referencing `works.id`, for operator context. |
| `work_count` | Distinct works referencing the key. `>1` is unexpected and indicates cross-work reuse. |
| `work_statuses` | Distinct `works.status` values, comma-separated (`draft`, `published`). |
| `episode_id` | Lowest referencing `comic_episodes.id`; `NULL` for covers and videos. |
| `episode_count` | Distinct episodes referencing the key; `0` for covers and videos. |
| `episode_statuses` | Distinct `comic_episodes.status` values; `NULL`/empty for covers and videos. |

Ordering is `serving_state`, `media_type`, `media_key`, so `private_only`
objects — the ones whose public exposure the gate is meant to end — sort first.

### Query 2 — invalid references (classifier only)

Returns one row per reference that fails the canonical-form validation for its
media type. This covers malformed values that begin with `uploads/`, values
whose `/media/` prefix does not resolve to a canonical key, external URLs, path
traversal, extra path segments, unknown extensions, uppercase characters, and
opaque token-like values. None of these are included in a purge scope without
review.

The raw value is read only to derive a label; the statement projects four
columns and never the stored value.

Output columns (Query 2):

| Column | Meaning |
|---|---|
| `media_type` | `cover`, `video`, or `comic_page` — which column produced the anomaly |
| `work_id` | Referencing `works.id`, for operator follow-up; `NULL` for an orphan page |
| `work_status` | `works.status` for that row; `NULL` for an orphan page |
| `value_kind` | Fixed label; one of the five values below |

`value_kind` rules, evaluated in this order:

1. `https_url` — trimmed value begins with `https://`
2. `http_url` — trimmed value begins with `http://`
3. `invalid_uploads_key` — normalized key begins with `uploads/`, but the rest
   fails the grammar for its media type (query string, traversal segment,
   extra path segment, wrong or uppercase extension, wrong hex length, a
   page-shaped key in a cover column, and so on)
4. `unexpected_path` — normalized key contains `/` or `\`, or begins with `.`
5. `other_non_uploads` — bare filename or opaque token-like value

Classification is structural, not a preview: a row identifies the column and
the kind of defect without exporting the value. Retrieving any specific value
must be a separate, explicitly approved, minimally-scoped read.

### Cost and safety

- Two `SELECT`s over `works` and `comic_pages`/`comic_episodes`/`works`. No
  index is added (index DDL is out of scope; `scripts/staging-d1-indexes.sql`
  is staging-only and must not be applied to Production).
- Expected row reads are proportional to the number of media references, not
  to user or comment rows.
- Query 1 returns only canonical object keys that passed validation, plus row
  ids, reference counts, and status strings. An invalid value never reaches its
  output, directly or merged into another key.
- Query 2 returns media type, row ids, status, and a fixed label — never a
  stored value and never a fragment of one.
- Because invalid references are excluded from Query 1 rather than masked, a
  key referenced only by invalid rows does not appear in Query 1 at all.
  Query 2 is the complete list of those rows. If Query 2 returns no rows, every
  media-column value matches its producer's canonical grammar.

## 4. Reference types this inventory cannot cover

| Gap | Why SQL cannot cover it | Consequence for purge scope |
|---|---|---|
| R2 objects with no D1 reference | Only D1 rows are queried | Orphans (failed saves, deleted works, the unreleased draft-delete video change) are invisible here; they need an R2 object listing, which is a separate read |
| Keys embedded in user-authored text (`chapters.content`, `comments.body`, `works.description`, `users.bio`) | Enumerating them means reading user content, which is explicitly out of scope | Any media URL pasted into prose is not in this list |
| `users.avatar` | Free-text external URL, not an R2 producer; deliberately excluded | A pasted `/media/<key>` value there would be the only reference to a key; Query 2 only classifies the three media columns, so it cannot see avatars. Listing avatar values would return user data and is not proposed |
| Legacy Flask-era object schemes | The current schema has three key columns, and Query 1 only accepts the current grammar | A legacy value is excluded from Query 1 and reported by Query 2 (`invalid_uploads_key` or `unexpected_path`), so it cannot silently enter the purge scope |
| URL aliases that resolve to the same object | SQL matches stored strings; the deployed build forwards `%`-encoded and duplicate-slash forms to the origin | Canonical URL is listed; odd aliases are not |
| Incomplete multipart uploads / abandoned parts | Not represented as completed objects in D1 | Separate R2 multipart housekeeping concern |
| Externally hotlinked or mirrored copies | No D1 involvement | Unreachable by any purge |

## 5. Cache-invalidation plan

### 5.1 Why entries exist at all

The deployed build returns the Flask media origin's
`Cache-Control: public, max-age=31536000` for **every** object it can resolve,
and its direct-R2 fallback sets the same header
(`f62b0ab:server/routes/media/[...key].get.ts:149`). So the one-year policy is
applied per response, independently of Workers Cache.

### 5.2 The three layers, and what each one can and cannot do

| Layer | Holds | Invalidated by | Applies to the key list? |
|---|---|---|---|
| Browser / client and any downstream proxy | A copy for up to one year from the last public response | Nothing server-side; only cache expiry or client action | Yes, but **unreachable**: `private, no-store` affects future responses only |
| Zone CDN cache | Responses for hostnames inside a customer zone | Zone cache purge API / cache rules | Not currently applicable: the only observed hostname is `lantern.midnightcaravans.workers.dev`, which is not part of a customer zone. Owner observation 2026-12-12 recorded no custom domains and no routes. Re-verify before relying on this |
| Workers Cache | Per-Worker, per-entrypoint entries; can serve **before** the handler runs | Only from inside the owning Worker/entrypoint (`ctx.cache.purge({ pathPrefixes })`); zone purges do not touch it | Yes, if enabled. Live state is `UNVERIFIED`: 2026-12-12 metadata returned null `cache_options` for both Workers. The deployed templates had no `cache` block |

Two Workers sit in the path, and each can have its own cache: the public
`lantern` Worker and the `lantern-media` origin Worker it calls through
`LANTERN_MEDIA_ORIGIN`. The worktree's `fetch(..., { cache: 'no-store' })`
(`server/routes/media/[...key].get.ts:109`) bypasses the media Worker's cache
for **future** calls; it does not remove existing entries.

### 5.3 Affected URL set

For every key returned by Query 1:

```
https://lantern.midnightcaravans.workers.dev/media/<media_key>
```

Keys are URL-safe by construction (`cover.<ext>`, `video-<24 hex>.<ext>`,
`page-<n>-<16 hex>.<ext>`, numeric work/episode ids), so no percent-encoding is
required. If approved live metadata later shows an active custom domain or
route, add `<that host>/media/<media_key>` for each. If an R2 public domain
exists, it is a **separate origin** at `<r2-domain>/<media_key>` and needs its
own control; owner observation says none is configured, but the API returned
403/10000, so that remains dashboard-evidenced only.

Prioritize the subset that needs revocation:

1. `serving_state = 'private_only'` — draft/unpublished objects that should
   never have been public.
2. Keys that were public when published and are private now (published→draft
   transitions, including unpublished episodes).
3. Stable cover keys, which are reused on replacement, so an old body may be
   cached under the current key.
4. `reference_count > 1`, `work_count > 1`, or `media_type = 'mixed'` rows —
   resolve the data anomaly before deciding.

### 5.4 Sequence

1. **Approve and run the inventory** (§6).
2. **Establish the live Workers Cache state.** Either an owner-observed
   dashboard setting or a documented boolean. Do not proceed on the assumption
   that templates mean "disabled".
3. **Decide the purge mechanism.** Workers Cache can only be purged from
   inside the Worker. The current source exposes no purge endpoint, so this
   needs a separately reviewed, narrowly-scoped mechanism (or documented
   evidence that no entries exist). Do not improvise one during a release.
4. **Deploy the gate together with `cache.enabled: false`.** Disabling cache
   stops new entries; it does not delete existing ones, so any pre-existing
   entry still needs step 3.
5. **Purge per layer, in dependency order:** Workers Cache entrypoint(s) →
   zone CDN (only if a zone-proxied hostname exists) → any separate R2 public
   domain. A zone purge must never be recorded as covering Workers Cache.
6. **Verify** (read-only, approved; criteria updated by the 2026-12-19
   amendment): anonymous and non-owner `GET`/`HEAD`/range requests for a
   private key return `404`; the owner session returns `200` with
   `private, no-store`; a published key returns `200` with `no-store`. A stale
   `200` for a private key after purge points to an untouched layer or a
   client copy, not to success.
7. **Record residual risk:** browser copies already downloaded under the
   one-year header cannot be recalled. This must be accepted explicitly for
   every previously exposed draft key.

### 5.5 Explicit non-assumptions

- `cache.enabled: false` in a template is not evidence about the live Worker.
- Disabling Workers Cache does not clear entries already stored.
- A zone purge does not clear Workers Cache.
- Deploying the gate does not retroactively un-publish anything a cache or
  browser already holds.
- A 404 from the gate is not observed if an entry is served in front of the
  handler.

## 6. Smallest next approval required

**Approve one read-only Production D1 execution of
`scripts/production-media-key-inventory.sql`** against `lantern_db`
(`bf50e1be-81d7-4cd1-b082-8aa03a784860`), with the result written only to a
local sanitized artifact under `.cache/` and reviewed before any purge design.

Why this is the smallest sufficient approval:

- It is the single prerequisite every later step depends on; the purge scope,
  the URL list, and the affected-key prioritization cannot be produced without
  it.
- It reads three key/status columns plus row ids. Query 2 emits a fixed
  classifier label instead of the stored value, so no URL, host, path, query
  string, fragment, or token is returned. It returns no chapter text, episode
  content, titles, usernames, emails, password hashes, session data, or comment
  bodies.
- It is `SELECT`-only: no schema change, no index, no write, no migration, no
  Cloudflare API call, no deploy, no purge.

Everything after it — Workers Cache evidence, purge mechanism, deployment —
needs its own separate approval and is not covered by this one.
