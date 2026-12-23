import { randomUUID } from 'node:crypto'

const EXPECTED_ORIGIN = 'https://lantern-nuxt-rehearsal.midnightcaravans.workers.dev'
const base = new URL(process.argv[2] ?? `${EXPECTED_ORIGIN}/`)
if (
  base.origin !== EXPECTED_ORIGIN ||
  base.pathname !== '/' ||
  base.search ||
  base.hash ||
  base.username ||
  base.password
) {
  console.error(`Refusing non-rehearsal media target. Expected ${EXPECTED_ORIGIN}/`)
  process.exit(64)
}

let failures = 0
let checks = 0
let skipped = 0

function record(name, ok, actual, expected) {
  checks += 1
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${actual} (expected ${expected})`)
}

function skip(name, reason) {
  skipped += 1
  console.log(`SKIP  ${name}: ${reason}`)
}

function mediaPath(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const url = new URL(value, base)
    if (url.origin !== base.origin || !url.pathname.startsWith('/media/')) return null
    return url.pathname
  } catch {
    return null
  }
}

async function getJson(path, name) {
  const response = await fetch(new URL(path, base), { redirect: 'manual' })
  if (!response.ok) {
    throw new Error(`${name} returned HTTP ${response.status}`)
  }
  const value = await response.json()
  return { response, value }
}

function hasNoStore(response) {
  return /(?:^|,)\s*no-store\b/i.test(response.headers.get('cache-control') ?? '')
}

function expectedImageType(path) {
  const extension = path.split('.').pop()?.toLowerCase() ?? ''
  return ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' })[extension] ?? null
}

const imageCandidates = []
const videoCandidates = []

console.log(`Lantern read-only staging media verification: ${base.origin}\n`)

try {
  const { value: catalog } = await getJson('/api/public/works?source=staging', 'staging public works API')
  const catalogOk = catalog?.source === 'staging' && Array.isArray(catalog.works)
  record(
    'Public catalog is explicitly staging-sourced',
    catalogOk,
    `source=${String(catalog?.source)} works=${Array.isArray(catalog?.works) ? catalog.works.length : 'invalid'}`,
    'source=staging and works array',
  )
  if (!catalogOk) throw new Error('Public works response is not a staging catalog; refusing to probe media.')

  for (const work of catalog.works) {
    const cover = mediaPath(work.coverUrl)
    const video = mediaPath(work.videoUrl)
    if (cover) imageCandidates.push({ path: cover, label: `published cover for work ${work.id}` })
    if (video) videoCandidates.push({ path: video, label: `published video for work ${work.id}` })
  }

  // Discover public comic-page URLs through the public work/episode APIs. Those
  // APIs only return published works and published episodes/pages.
  const comicWorks = catalog.works.filter((work) => String(work.type ?? '').toLowerCase() === 'comic')
  for (const work of comicWorks.slice(0, 10)) {
    try {
      const { value: details } = await getJson(`/api/public/works/${encodeURIComponent(work.id)}?source=staging`, `comic work ${work.id}`)
      if (details?.source !== 'staging' || !Array.isArray(details.episodes)) continue
      for (const episode of details.episodes) {
        const { value: episodeDetails } = await getJson(`/api/public/comic-episodes/${encodeURIComponent(episode.id)}?source=staging`, `published episode ${episode.id}`)
        if (episodeDetails?.source !== 'staging' || !Array.isArray(episodeDetails.pages)) continue
        for (const page of episodeDetails.pages) {
          const path = mediaPath(page.imageUrl)
          if (path) imageCandidates.push({ path, label: `published comic page ${page.id}` })
        }
        if (imageCandidates.length >= 5) break
      }
      if (imageCandidates.length >= 5) break
    } catch (error) {
      console.log(`INFO  Comic media discovery for work ${work.id}: ${error?.message ?? error}`)
    }
  }

  const uniqueImages = [...new Map(imageCandidates.map((item) => [item.path, item])).values()]
  if (uniqueImages.length === 0) {
    record('At least one published staging image is discoverable', false, 'no published cover or comic-page URL found', 'one or more published /media/ URLs from staging D1')
  } else {
    // Exercise up to three distinct published references without bulk-reading media.
    for (const candidate of uniqueImages.slice(0, 3)) {
      const response = await fetch(new URL(candidate.path, base), { redirect: 'manual' })
      const body = new Uint8Array(await response.arrayBuffer())
      const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      const expectedType = expectedImageType(candidate.path)
      const ok = response.status === 200
        && body.byteLength > 0
        && (!expectedType || contentType === expectedType)
        && hasNoStore(response)
      record(
        `GET ${candidate.label}`,
        ok,
        `status=${response.status} bytes=${body.byteLength} content-type=${contentType || 'missing'} cache-control=${response.headers.get('cache-control') ?? 'missing'}`,
        `HTTP 200, non-empty body, ${expectedType ?? 'valid media type'}, Cache-Control no-store`,
      )

      const head = await fetch(new URL(candidate.path, base), { method: 'HEAD', redirect: 'manual' })
      const headBytes = new Uint8Array(await head.arrayBuffer())
      const headType = (head.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      record(
        `HEAD ${candidate.label}`,
        head.status === 200 && headBytes.byteLength === 0 && (!expectedType || headType === expectedType) && hasNoStore(head),
        `status=${head.status} body-bytes=${headBytes.byteLength} content-type=${headType || 'missing'} cache-control=${head.headers.get('cache-control') ?? 'missing'}`,
        `HTTP 200, empty body, ${expectedType ?? 'valid media type'}, Cache-Control no-store`,
      )
    }
  }

  if (videoCandidates.length > 0) {
    const video = videoCandidates[0]
    const response = await fetch(new URL(video.path, base), {
      headers: { Range: 'bytes=0-3' },
      redirect: 'manual',
    })
    const body = new Uint8Array(await response.arrayBuffer())
    const contentRange = response.headers.get('content-range') ?? ''
    const match = /^bytes 0-(\d+)\/(\d+)$/.exec(contentRange)
    const expectedLength = match ? Number(match[1]) + 1 : -1
    const totalSize = match ? Number(match[2]) : 0
    const ok = response.status === 206
      && !!match
      && expectedLength >= 1
      && expectedLength <= 4
      && body.byteLength === expectedLength
      && totalSize >= expectedLength
      && hasNoStore(response)
    record(
      `Video Range ${video.label}`,
      ok,
      `status=${response.status} body-bytes=${body.byteLength} content-range=${contentRange || 'missing'}`,
      'HTTP 206, correct Content-Range/body length, Cache-Control no-store',
    )
  } else {
    skip('Published video Range', 'staging public catalog contains no published video URL; no video object was guessed or uploaded')
  }

  const missingPath = `/media/__lantern-g0-unreferenced-probe-${randomUUID()}.bin`
  const missing = await fetch(new URL(missingPath, base), { redirect: 'manual' })
  let missingJson = null
  try { missingJson = await missing.json() } catch {}
  const missingOk = missing.status === 404
    && missingJson?.statusCode === 404
    && missingJson?.message === 'Media not found.'
    && hasNoStore(missing)
  record(
    'Unknown/unreferenced media is denied',
    missingOk,
    `status=${missing.status} message=${missingJson?.message ?? 'non-JSON or missing'}`,
    'HTTP 404 JSON, message "Media not found.", Cache-Control no-store',
  )
} catch (error) {
  record('Staging media verification completed', false, error?.message ?? String(error), 'all applicable read-only checks completed')
}

console.log(`\n${failures ? `${failures} failed check(s).` : `${checks} checks passed.`} ${skipped} optional check(s) skipped.`)
if (failures) process.exit(1)
if (skipped) {
  console.log('Review skipped checks before treating G0 as complete; this script does not itself approve release gates.')
  process.exit(2)
}
