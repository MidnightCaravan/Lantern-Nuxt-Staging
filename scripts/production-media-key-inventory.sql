-- Lantern production media-key inventory
-- ---------------------------------------------------------------------------
-- READ-ONLY. SELECT statements only. No PRAGMA, no DDL, no DML.
--
-- Purpose: produce the exact list of media object keys referenced by
-- application rows, with media type, publication state, and reference counts,
-- so that a cache-invalidation scope can be built before the media privacy
-- gate is released.
--
-- DO NOT EXECUTE against Production D1 without explicit owner approval.
-- DO NOT add this file to migrations/ — it is an operational read-only
-- inventory, not a Flask-to-Nuxt schema migration.
--
-- Privacy: Query 1 projects a raw key only after that key passes strict
-- canonical-form validation for its media type; invalid references are
-- excluded entirely (never masked into a shared placeholder, which would merge
-- unrelated references). Query 2 reports one row per invalid reference and
-- returns a fixed classification label instead of the stored value. Neither
-- query returns a URL host, path, query string, fragment, filename, or
-- token-like value from an invalid row. Neither query selects chapter content,
-- episode title/content, work title/description, usernames, email addresses,
-- password hashes, session data, comment bodies, or any other user-authored
-- or personal field.
--
-- Canonical key grammar (verified against the current worktree producers).
-- Producers and their exact formats:
--   covers        server/api/dashboard/works/[id]/thumbnail.put.ts
--                 server/api/dashboard/works/[id]/thumbnail.post.ts
--                 server/api/studio/works/[workId]/thumbnail-direct.put.ts
--   videos        server/api/studio/works/[workId]/video-direct.put.ts
--                 server/api/studio/works/[workId]/video-multipart/start.post.ts
--   comic pages   server/api/comic/episodes/[episodeId]/pages.put.ts
--
--   cover        uploads/covers/<workId>/cover.<ext>
--                <ext> in png, jpg, jpeg, webp, gif
--   video        uploads/videos/<workId>/video-<24 lowercase hex>.<ext>
--                <ext> in mp4, webm, mov
--   comic page   uploads/comics/<workId>/<episodeId>/page-<n>-<16 lowercase hex>.<ext>
--                <ext> in png, jpg, jpeg, webp, gif
--
--   <workId>, <episodeId>, <n> are decimal digits only (no sign, no leading
--   separator, no whitespace); <24 lowercase hex> and <16 lowercase hex> are
--   [0-9a-f] at a fixed length. Extensions are lowercase and from the exact
--   producer allow-lists.
--
-- Stored forms: covers and videos are written as "/media/<key>"; comic pages
-- are written as the bare "<key>". Both forms are accepted for every type
-- because the media gate itself compares requests against both, but nothing
-- else is: any other prefix, leading slash, whitespace, trailing slash,
-- query string, fragment, extra path segment, uppercase character, or unknown
-- extension makes the reference invalid.
--
-- The "/media/uploads/" prefix is tested with an exact, case-sensitive
-- substr(raw_value, 1, 15) = '/media/uploads/' comparison, not LIKE. SQLite's
-- LIKE is ASCII case-insensitive by default, so LIKE would have accepted
-- "/MEDIA/uploads/...", "/Media/uploads/...", and "/media/Uploads/..."; those
-- forms are invalid here.
--
-- Query 1 emits the normalized bare key (no "/media/" prefix), which is the
-- exact purge path suffix.
--
-- Publication rule mirrors the Nuxt media gate
-- (server/routes/media/[...key].get.ts:76-99):
--   cover/video      public  <=> works.status = 'published'
--   comic page       public  <=> works.status = 'published'
--                                AND comic_episodes.status = 'published'
-- A key is treated as publicly served when ANY valid reference is public.
-- Page rows are LEFT JOINed so an orphan page row is still inventoried
-- (conservatively as private_only) instead of disappearing.
-- ---------------------------------------------------------------------------


-- Query 1 — media key inventory (one row per distinct valid object key)
WITH raw_refs AS (
  SELECT
    'cover' AS media_type,
    w.id AS work_id,
    w.status AS work_status,
    NULL AS episode_id,
    NULL AS episode_status,
    w.cover AS raw_value
  FROM works w
  WHERE w.cover IS NOT NULL AND trim(w.cover) <> ''

  UNION ALL

  SELECT
    'video' AS media_type,
    w.id AS work_id,
    w.status AS work_status,
    NULL AS episode_id,
    NULL AS episode_status,
    w.video_path AS raw_value
  FROM works w
  WHERE w.video_path IS NOT NULL AND trim(w.video_path) <> ''

  UNION ALL

  SELECT
    'comic_page' AS media_type,
    w.id AS work_id,
    w.status AS work_status,
    e.id AS episode_id,
    e.status AS episode_status,
    p.image_path AS raw_value
  FROM comic_pages p
  LEFT JOIN comic_episodes e ON e.id = p.episode_id
  LEFT JOIN works w ON w.id = e.work_id
  WHERE p.image_path IS NOT NULL AND trim(p.image_path) <> ''
),
refs AS (
  SELECT
    raw_refs.*,
    CASE
      WHEN substr(raw_value, 1, 15) = '/media/uploads/' THEN substr(raw_value, 8)
      ELSE raw_value
    END AS object_key
  FROM raw_refs
),
segmented AS (
  SELECT
    refs.*,
    substr(object_key, 1, 15) AS prefix,
    substr(object_key, 16) AS rest1
  FROM refs
),
parts AS (
  SELECT
    segmented.*,
    CASE WHEN instr(rest1, '/') > 0 THEN substr(rest1, 1, instr(rest1, '/') - 1) END AS seg1,
    CASE WHEN instr(rest1, '/') > 0 THEN substr(rest1, instr(rest1, '/') + 1) END AS rest2
  FROM segmented
),
parts2 AS (
  SELECT
    parts.*,
    CASE WHEN instr(rest2, '/') > 0 THEN substr(rest2, 1, instr(rest2, '/') - 1) END AS seg2,
    CASE WHEN instr(rest2, '/') > 0 THEN substr(rest2, instr(rest2, '/') + 1) END AS seg3
  FROM parts
),
parts3 AS (
  SELECT
    parts2.*,
    CASE WHEN substr(seg3, 1, 5) = 'page-' THEN substr(seg3, 6) END AS page_rest
  FROM parts2
),
parsed AS (
  SELECT
    parts3.*,
    CASE WHEN instr(page_rest, '-') > 0 THEN substr(page_rest, 1, instr(page_rest, '-') - 1) END AS page_num,
    CASE WHEN instr(page_rest, '-') > 0 THEN substr(page_rest, instr(page_rest, '-') + 1) END AS page_tail
  FROM parts3
),
validated AS (
  SELECT
    parsed.*,
    CASE media_type
      WHEN 'cover' THEN
        CASE
          WHEN prefix <> 'uploads/covers/' THEN 0
          WHEN rest1 IS NULL OR instr(rest1, '/') = 0 THEN 0
          WHEN seg1 NOT GLOB '[0-9]*' OR seg1 GLOB '*[^0-9]*' THEN 0
          WHEN rest2 IN ('cover.png', 'cover.jpg', 'cover.jpeg', 'cover.webp', 'cover.gif') THEN 1
          ELSE 0
        END
      WHEN 'video' THEN
        CASE
          WHEN prefix <> 'uploads/videos/' THEN 0
          WHEN rest1 IS NULL OR instr(rest1, '/') = 0 THEN 0
          WHEN seg1 NOT GLOB '[0-9]*' OR seg1 GLOB '*[^0-9]*' THEN 0
          WHEN length(rest2) >= 34
            AND substr(rest2, 1, 6) = 'video-'
            AND length(substr(rest2, 7, 24)) = 24
            AND substr(rest2, 7, 24) GLOB '[0-9a-f]*'
            AND substr(rest2, 7, 24) NOT GLOB '*[^0-9a-f]*'
            AND substr(rest2, 31) IN ('.mp4', '.webm', '.mov') THEN 1
          ELSE 0
        END
      ELSE
        CASE
          WHEN prefix <> 'uploads/comics/' THEN 0
          WHEN rest1 IS NULL OR instr(rest1, '/') = 0 THEN 0
          WHEN seg1 NOT GLOB '[0-9]*' OR seg1 GLOB '*[^0-9]*' THEN 0
          WHEN rest2 IS NULL OR instr(rest2, '/') = 0 THEN 0
          WHEN seg2 NOT GLOB '[0-9]*' OR seg2 GLOB '*[^0-9]*' THEN 0
          WHEN seg3 IS NULL OR substr(seg3, 1, 5) <> 'page-' THEN 0
          WHEN page_rest IS NULL OR instr(page_rest, '-') = 0 THEN 0
          WHEN page_num IS NULL OR page_num NOT GLOB '[0-9]*' OR page_num GLOB '*[^0-9]*' THEN 0
          WHEN substr(page_tail, 17, 1) = '.'
            AND substr(page_tail, 1, 16) GLOB '[0-9a-f]*'
            AND substr(page_tail, 1, 16) NOT GLOB '*[^0-9a-f]*'
            AND substr(page_tail, 18) IN ('png', 'jpg', 'jpeg', 'webp', 'gif') THEN 1
          ELSE 0
        END
    END AS is_valid
  FROM parsed
),
per_key AS (
  SELECT
    media_key,
    COUNT(*) AS reference_count,
    SUM(CASE WHEN media_type = 'cover'      THEN 1 ELSE 0 END) AS cover_refs,
    SUM(CASE WHEN media_type = 'video'      THEN 1 ELSE 0 END) AS video_refs,
    SUM(CASE WHEN media_type = 'comic_page' THEN 1 ELSE 0 END) AS comic_page_refs,
    COUNT(DISTINCT work_id) AS work_count,
    MIN(work_id) AS work_id,
    GROUP_CONCAT(DISTINCT work_status) AS work_statuses,
    COUNT(DISTINCT episode_id) AS episode_count,
    MIN(episode_id) AS episode_id,
    GROUP_CONCAT(DISTINCT episode_status) AS episode_statuses,
    SUM(is_public) AS public_reference_count
  FROM (
    SELECT
      object_key AS media_key,
      media_type,
      work_id,
      work_status,
      episode_id,
      episode_status,
      CASE
        WHEN media_type = 'comic_page'
          THEN CASE WHEN work_status = 'published' AND episode_status = 'published' THEN 1 ELSE 0 END
        ELSE CASE WHEN work_status = 'published' THEN 1 ELSE 0 END
      END AS is_public
    FROM validated
    WHERE is_valid = 1
  )
  GROUP BY media_key
)
SELECT
  media_key,
  CASE
    WHEN cover_refs > 0 AND cover_refs = reference_count THEN 'cover'
    WHEN video_refs > 0 AND video_refs = reference_count THEN 'video'
    WHEN comic_page_refs > 0 AND comic_page_refs = reference_count THEN 'comic_page'
    ELSE 'mixed'
  END AS media_type,
  reference_count,
  public_reference_count,
  CASE WHEN public_reference_count > 0 THEN 'public' ELSE 'private_only' END AS serving_state,
  work_id,
  work_count,
  work_statuses,
  episode_id,
  episode_count,
  episode_statuses
FROM per_key
ORDER BY serving_state ASC, media_type ASC, media_key ASC;


-- Query 2 — invalid references (classifier only)
-- Returns one row per reference that fails the canonical-form validation for
-- its media type, including malformed values that begin with "uploads/" and
-- values with a "/media/" prefix that does not resolve to a canonical key.
-- The raw stored value is read only to derive a label and is never projected.
-- No host, path, query string, fragment, filename, or token leaves the
-- database.
--
-- value_kind rules, evaluated in this order:
--   https_url              trimmed value begins with "https://"
--   http_url               trimmed value begins with "http://"
--   invalid_uploads_key    normalized key begins with "uploads/" but fails
--                          the canonical grammar for its media type
--   unexpected_path        normalized key contains "/" or "\" or begins "."
--   other_non_uploads      bare filename or opaque token-like value
WITH raw_refs AS (
  SELECT
    'cover' AS media_type,
    w.id AS work_id,
    w.status AS work_status,
    NULL AS episode_id,
    NULL AS episode_status,
    w.cover AS raw_value
  FROM works w
  WHERE w.cover IS NOT NULL AND trim(w.cover) <> ''

  UNION ALL

  SELECT
    'video' AS media_type,
    w.id AS work_id,
    w.status AS work_status,
    NULL AS episode_id,
    NULL AS episode_status,
    w.video_path AS raw_value
  FROM works w
  WHERE w.video_path IS NOT NULL AND trim(w.video_path) <> ''

  UNION ALL

  SELECT
    'comic_page' AS media_type,
    w.id AS work_id,
    w.status AS work_status,
    e.id AS episode_id,
    e.status AS episode_status,
    p.image_path AS raw_value
  FROM comic_pages p
  LEFT JOIN comic_episodes e ON e.id = p.episode_id
  LEFT JOIN works w ON w.id = e.work_id
  WHERE p.image_path IS NOT NULL AND trim(p.image_path) <> ''
),
refs AS (
  SELECT
    raw_refs.*,
    CASE
      WHEN substr(raw_value, 1, 15) = '/media/uploads/' THEN substr(raw_value, 8)
      ELSE raw_value
    END AS object_key
  FROM raw_refs
),
segmented AS (
  SELECT
    refs.*,
    substr(object_key, 1, 15) AS prefix,
    substr(object_key, 16) AS rest1
  FROM refs
),
parts AS (
  SELECT
    segmented.*,
    CASE WHEN instr(rest1, '/') > 0 THEN substr(rest1, 1, instr(rest1, '/') - 1) END AS seg1,
    CASE WHEN instr(rest1, '/') > 0 THEN substr(rest1, instr(rest1, '/') + 1) END AS rest2
  FROM segmented
),
parts2 AS (
  SELECT
    parts.*,
    CASE WHEN instr(rest2, '/') > 0 THEN substr(rest2, 1, instr(rest2, '/') - 1) END AS seg2,
    CASE WHEN instr(rest2, '/') > 0 THEN substr(rest2, instr(rest2, '/') + 1) END AS seg3
  FROM parts
),
parts3 AS (
  SELECT
    parts2.*,
    CASE WHEN substr(seg3, 1, 5) = 'page-' THEN substr(seg3, 6) END AS page_rest
  FROM parts2
),
parsed AS (
  SELECT
    parts3.*,
    CASE WHEN instr(page_rest, '-') > 0 THEN substr(page_rest, 1, instr(page_rest, '-') - 1) END AS page_num,
    CASE WHEN instr(page_rest, '-') > 0 THEN substr(page_rest, instr(page_rest, '-') + 1) END AS page_tail
  FROM parts3
),
validated AS (
  SELECT
    parsed.*,
    CASE media_type
      WHEN 'cover' THEN
        CASE
          WHEN prefix <> 'uploads/covers/' THEN 0
          WHEN rest1 IS NULL OR instr(rest1, '/') = 0 THEN 0
          WHEN seg1 NOT GLOB '[0-9]*' OR seg1 GLOB '*[^0-9]*' THEN 0
          WHEN rest2 IN ('cover.png', 'cover.jpg', 'cover.jpeg', 'cover.webp', 'cover.gif') THEN 1
          ELSE 0
        END
      WHEN 'video' THEN
        CASE
          WHEN prefix <> 'uploads/videos/' THEN 0
          WHEN rest1 IS NULL OR instr(rest1, '/') = 0 THEN 0
          WHEN seg1 NOT GLOB '[0-9]*' OR seg1 GLOB '*[^0-9]*' THEN 0
          WHEN length(rest2) >= 34
            AND substr(rest2, 1, 6) = 'video-'
            AND length(substr(rest2, 7, 24)) = 24
            AND substr(rest2, 7, 24) GLOB '[0-9a-f]*'
            AND substr(rest2, 7, 24) NOT GLOB '*[^0-9a-f]*'
            AND substr(rest2, 31) IN ('.mp4', '.webm', '.mov') THEN 1
          ELSE 0
        END
      ELSE
        CASE
          WHEN prefix <> 'uploads/comics/' THEN 0
          WHEN rest1 IS NULL OR instr(rest1, '/') = 0 THEN 0
          WHEN seg1 NOT GLOB '[0-9]*' OR seg1 GLOB '*[^0-9]*' THEN 0
          WHEN rest2 IS NULL OR instr(rest2, '/') = 0 THEN 0
          WHEN seg2 NOT GLOB '[0-9]*' OR seg2 GLOB '*[^0-9]*' THEN 0
          WHEN seg3 IS NULL OR substr(seg3, 1, 5) <> 'page-' THEN 0
          WHEN page_rest IS NULL OR instr(page_rest, '-') = 0 THEN 0
          WHEN page_num IS NULL OR page_num NOT GLOB '[0-9]*' OR page_num GLOB '*[^0-9]*' THEN 0
          WHEN substr(page_tail, 17, 1) = '.'
            AND substr(page_tail, 1, 16) GLOB '[0-9a-f]*'
            AND substr(page_tail, 1, 16) NOT GLOB '*[^0-9a-f]*'
            AND substr(page_tail, 18) IN ('png', 'jpg', 'jpeg', 'webp', 'gif') THEN 1
          ELSE 0
        END
    END AS is_valid
  FROM parsed
),
per_key AS (
  SELECT
    media_key,
    COUNT(*) AS reference_count,
    SUM(CASE WHEN media_type = 'cover'      THEN 1 ELSE 0 END) AS cover_refs,
    SUM(CASE WHEN media_type = 'video'      THEN 1 ELSE 0 END) AS video_refs,
    SUM(CASE WHEN media_type = 'comic_page' THEN 1 ELSE 0 END) AS comic_page_refs,
    COUNT(DISTINCT work_id) AS work_count,
    MIN(work_id) AS work_id,
    GROUP_CONCAT(DISTINCT work_status) AS work_statuses,
    COUNT(DISTINCT episode_id) AS episode_count,
    MIN(episode_id) AS episode_id,
    GROUP_CONCAT(DISTINCT episode_status) AS episode_statuses,
    SUM(is_public) AS public_reference_count
  FROM (
    SELECT
      object_key AS media_key,
      media_type,
      work_id,
      work_status,
      episode_id,
      episode_status,
      CASE
        WHEN media_type = 'comic_page'
          THEN CASE WHEN work_status = 'published' AND episode_status = 'published' THEN 1 ELSE 0 END
        ELSE CASE WHEN work_status = 'published' THEN 1 ELSE 0 END
      END AS is_public
    FROM validated
    WHERE is_valid = 1
  )
  GROUP BY media_key
)
SELECT
  media_type,
  work_id,
  work_status,
  CASE
    WHEN lower(trim(raw_value)) LIKE 'https://%' THEN 'https_url'
    WHEN lower(trim(raw_value)) LIKE 'http://%'  THEN 'http_url'
    WHEN object_key GLOB 'uploads/*' THEN 'invalid_uploads_key'
    WHEN instr(object_key, '/') > 0
      OR instr(object_key, '\') > 0
      OR object_key GLOB '.*' THEN 'unexpected_path'
    ELSE 'other_non_uploads'
  END AS value_kind
FROM validated
WHERE is_valid = 0
ORDER BY media_type ASC, work_id ASC;
