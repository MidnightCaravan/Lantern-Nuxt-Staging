import { createError, getHeader, getMethod, getRequestHeaders, getRequestURL, getResponseHeader, getRouterParam, setResponseHeader, setResponseStatus } from 'h3'

// Flask passes the raw request.headers object as R2's `range` for non-video
// objects (worker.py:1154-1157). R2 reads that object's `length` property —
// the number of request headers — and serves that many leading bytes as a
// plain 200 response (no Content-Range). Verified live against the genuine
// staging objects through the Flask media-origin Service Binding.
function requestHeaderCount(event: any): number {
  const headers: any = getRequestHeaders(event)
  if (typeof headers?.size === 'number') return headers.size
  if (typeof headers?.keys === 'function') return [...headers.keys()].length
  return Object.keys(headers ?? {}).length
}
import {
  getConfiguredPublicReadDatabase,
  getLanternDatabaseForSession,
  getLanternPublicDatabase,
} from '../../utils/lantern-public'
import { getLanternSessionIdentity } from '../../utils/lantern-auth'
import { studioEnv } from '../../utils/lantern-studio'

const TYPES: Record<string,string> = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', gif:'image/gif', mp4:'video/mp4', webm:'video/webm', mov:'video/quicktime' }
function parseRange(header: string, size: number): { start:number; end:number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (!match[1] && !match[2]) || size <= 0) return null
  let start = 0, end = size - 1
  if (match[1]) { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1 }
  else { const suffix = Number(match[2]); if (!Number.isSafeInteger(suffix) || suffix < 1) return null; start = Math.max(size - suffix, 0) }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return null
  return { start, end }
}

// Browser credentials are for the Nuxt authorization gate only. They must
// never reach the independent Flask media origin, including for public media.
const MEDIA_ORIGIN_CREDENTIAL_HEADERS = ['cookie', 'authorization', 'proxy-authorization']

function sanitizedMediaOriginHeaders(headers: HeadersInit): Headers {
  const sanitized = new Headers(headers)
  for (const name of MEDIA_ORIGIN_CREDENTIAL_HEADERS) sanitized.delete(name)
  return sanitized
}

// The Nuxt gate owns the response cache policy. Published media stays publicly
// accessible, but clients must not cache it; private media remains private.
// Upstream cache directives are stripped so the Flask origin's historical
// one-year policy cannot survive the gate.
const UPSTREAM_CACHE_HEADERS = [
  'cdn-cache-control',
  'cloudflare-cdn-cache-control',
  'surrogate-control',
  'expires',
]

function mediaCacheControl(isPrivate: boolean): string {
  return isPrivate ? 'private, no-store' : 'no-store'
}

function applyMediaCachePolicy(headers: Headers, isPrivate: boolean): Headers {
  for (const name of UPSTREAM_CACHE_HEADERS) headers.delete(name)
  headers.set('Cache-Control', mediaCacheControl(isPrivate))
  return headers
}

// Build the request forwarded to the independent Flask media origin.
// The incoming Request is never forwarded unchanged: its headers are cloned and
// credential headers are removed. The constructed form covers embedded/Nitro
// test contexts where the route is mounted under a different path and applies
// the same sanitization to the event headers.
function buildMediaOriginRequest(event: any, rawKey: string): Request {
  const incoming = event?.request
  if (incoming instanceof Request) {
    try {
      if (new URL(incoming.url).pathname.startsWith('/media/')) {
        return new Request(incoming, { headers: sanitizedMediaOriginHeaders(incoming.headers) })
      }
    } catch {}
  }
  const requestUrl = getRequestURL(event)
  const url = new URL(`/media/${rawKey}`, requestUrl.origin)
  requestUrl.searchParams.forEach((value, name) => url.searchParams.append(name, value))
  return new Request(url.toString(), {
    method: getMethod(event) || 'GET',
    headers: sanitizedMediaOriginHeaders(getRequestHeaders(event) as HeadersInit),
  })
}


// Nitro's production error serializer can overwrite Cache-Control on 404.
// Return controlled JSON responses directly to preserve the media no-store
// policy and prevent internal error details from reaching clients.
function mediaErrorResponse(event: any, error: unknown): Response {
  const candidate = (
    typeof error === 'object' && error !== null ? error : {}
  ) as { statusCode?: unknown }

  const rawStatusCode = candidate.statusCode
  const statusCode =
    rawStatusCode === 404 || rawStatusCode === 416 || rawStatusCode === 503
      ? rawStatusCode
      : 500

  const publicErrors: Record<number, {
    statusMessage: string
    message: string
  }> = {
    404: {
      statusMessage: 'Media not found.',
      message: 'Media not found.',
    },
    416: {
      statusMessage: 'Range not satisfiable.',
      message: 'Range not satisfiable.',
    },
    503: {
      statusMessage: 'Media storage is not available.',
      message: 'Media storage is not available.',
    },
  }

  const publicError = publicErrors[statusCode] ?? {
    statusMessage: 'Server Error',
    message: 'Server Error',
  }

  const body = {
    error: true,
    url: getRequestURL(event).href,
    statusCode,
    statusMessage: publicError.statusMessage,
    message: publicError.message,
  }

  const headers = new Headers({
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "script-src 'none'; frame-ancestors 'none';",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  })

  const contentRange = getResponseHeader(event, 'content-range')
  if (typeof contentRange === 'string' && contentRange) {
    headers.set('Content-Range', contentRange)
  }

  return new Response(JSON.stringify(body, null, 2), {
    status: statusCode,
    statusText: publicError.statusMessage,
    headers,
  })
}

export default defineEventHandler(async (event) => {
  try {
    return await serveMedia(event)
  } catch (error) {
    return mediaErrorResponse(event, error)
  }
})

async function serveMedia(event: any) {
  const rawKey = String(getRouterParam(event, 'key') ?? '')
  const key = rawKey
  // Upload producers use URL-safe key characters. Reject encoded or normalized
  // aliases so authorization and the downstream object path remain identical.
  if (!key || key.startsWith('/') || key.includes('%') || key.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) throw createError({ statusCode: 404, statusMessage: 'Media not found.' })
  if (event?.request instanceof Request) {
    try {
      const pathname = new URL(event.request.url).pathname
      if (pathname.startsWith('/media/') && pathname !== `/media/${key}`) throw createError({ statusCode: 404, statusMessage: 'Media not found.' })
    } catch (error) {
      if ((error as any)?.statusCode === 404) throw error
      throw createError({ statusCode: 404, statusMessage: 'Media not found.' })
    }
  }
  const extension = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1).toLowerCase() : ''
  const contentType = TYPES[extension] || 'application/octet-stream'
  const identity = await getLanternSessionIdentity(event)
  const env = studioEnv(event)
  // Bind each request to exactly one content database. A session issued for
  // staging can never authorize a production reference (or vice versa).
  const databaseName = identity?.database ?? getConfiguredPublicReadDatabase(event)
  const db = identity
    ? getLanternDatabaseForSession(event, identity.database)
    : getLanternPublicDatabase(event, databaseName)
  const storedPaths = [`${key}`, `/media/${key}`]
  const works = await db.prepare(`
    SELECT creator_id, status FROM works
    WHERE cover IN (?, ?) OR video_path IN (?, ?)
  `).bind(...storedPaths, ...storedPaths).all<any>()
  const pages = await db.prepare(`
    SELECT w.creator_id, w.status AS work_status, e.status AS episode_status
    FROM comic_pages p
    JOIN comic_episodes e ON e.id = p.episode_id
    JOIN works w ON w.id = e.work_id
    WHERE p.image_path IN (?, ?)
  `).bind(...storedPaths).all<any>()

  const workRefs = works.results ?? []
  const pageRefs = pages.results ?? []
  const isPublic = workRefs.some((ref: any) => ref.status === 'published')
    || pageRefs.some((ref: any) => ref.work_status === 'published' && ref.episode_status === 'published')
  const allRefs = [...workRefs, ...pageRefs]
  const ownerIds = allRefs.map((ref: any) => Number(ref.creator_id))
  const uniqueOwnerIds = new Set(ownerIds)
  const hasInvalidOwner = ownerIds.some((id: number) => !Number.isSafeInteger(id) || id <= 0)
  const isOwner = !!identity && !hasInvalidOwner && uniqueOwnerIds.size === 1 && uniqueOwnerIds.has(identity.userId)
  if (!isPublic && !isOwner) throw createError({ statusCode: 404, statusMessage: 'Media not found.' })
  const isPrivateResponse = !isPublic
  const stagingObject = databaseName === 'staging'
  let bucket: any = stagingObject ? env.lantern_staging_media : env.lantern_media

  // A1 production-style media path. When the Service Binding is present,
  // production media is answered by the Flask media origin; the Nuxt gate
  // preserves its status, body, content headers, range headers, and streaming
  // while enforcing its own cache policy. Staging-preview objects keep their
  // existing local R2 behavior above/below. If no binding is configured, the
  // previous direct-R2 behavior is preserved.
  if (!stagingObject && env.LANTERN_MEDIA_ORIGIN && typeof env.LANTERN_MEDIA_ORIGIN.fetch === 'function') {
    const response = await env.LANTERN_MEDIA_ORIGIN.fetch(buildMediaOriginRequest(event, rawKey), { cache: 'no-store' })
    // The Flask media Worker always emits public caching. Clone its headers so
    // status, content headers, range headers, and streaming are preserved while
    // the Nuxt gate enforces its own cache policy for public and private media.
    const headers = applyMediaCachePolicy(new Headers(response.headers), isPrivateResponse)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }

  if (!bucket) throw createError({ statusCode: 503, statusMessage: 'Media storage is not available.' })
  let object: any
  let totalSize: number | null = null
  const rangeHeader = getHeader(event, 'range')
  if (contentType.startsWith('video/') && rangeHeader) {
    const metadata = await bucket.head(key)
    if (!metadata) throw createError({ statusCode: 404, statusMessage: 'Media not found.' })
    totalSize = Number(metadata.size)
    const range = parseRange(rangeHeader, totalSize)
    if (!range) {
      setResponseHeader(event, 'Content-Range', `bytes */${totalSize}`)
      throw createError({ statusCode: 416, statusMessage: 'Range not satisfiable.' })
    }
    object = await bucket.get(key, { range: { offset: range.start, length: range.end - range.start + 1 } })
    if (!object) throw createError({ statusCode: 404, statusMessage: 'Media not found.' })
    setResponseStatus(event, 206)
    setResponseHeader(event, 'Content-Range', `bytes ${range.start}-${range.end}/${totalSize}`)
    setResponseHeader(event, 'Content-Length', String(range.end - range.start + 1))
  } else {
    const isVideo = contentType.startsWith('video/')
    // Match Flask's verbatim non-video Range branch: the request header count
    // becomes R2's range length, so the first N bytes are served with 200.
    const flaskRangeLength = !isVideo && rangeHeader ? requestHeaderCount(event) : 0
    if (flaskRangeLength > 0) {
      const metadata = await bucket.head(key)
      totalSize = Number(metadata?.size ?? 0)
    }
    const rangeLength = flaskRangeLength > 0 ? Math.min(flaskRangeLength, totalSize ?? 0) : 0
    object = rangeLength > 0
      ? await bucket.get(key, { range: { offset: 0, length: rangeLength } })
      : await bucket.get(key)
    if (!object) throw createError({ statusCode: 404, statusMessage: 'Media not found.' })
    if (isVideo) {
      totalSize = Number(object.size ?? 0)
      setResponseHeader(event, 'Accept-Ranges', 'bytes')
      if (totalSize > 0) setResponseHeader(event, 'Content-Length', String(totalSize))
    } else if (rangeLength > 0) {
      // The runtime derives Flask's Content-Length from the ranged R2 stream.
      setResponseHeader(event, 'Content-Length', String(rangeLength))
    }
  }
  // The Flask Worker always derives the response type from the object key
  // (worker.py:1058-1071), not from R2 metadata.
  setResponseHeader(event, 'Content-Type', contentType)
  setResponseHeader(event, 'Cache-Control', mediaCacheControl(isPrivateResponse))
  if (contentType.startsWith('video/')) setResponseHeader(event, 'Accept-Ranges', 'bytes')
  return object.body
}
