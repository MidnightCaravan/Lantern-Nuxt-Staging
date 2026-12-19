import { createError, getRouterParam, readBody } from 'h3'
import { assertSameOriginAndCsrf } from '../../../../utils/lantern-auth'
import { assertStudioWritable, ownedStudioWork, requireStudioIdentity, studioMutationBucket } from '../../../../utils/lantern-studio'

const COMIC_PAGE_KEY_PATTERN = /^[1-9][0-9]*\/page-[1-9][0-9]*-[0-9a-f]{16}\.(?:png|jpg|jpeg|webp|gif)$/

function ownedPageKey(value: unknown, prefix: string): string | null {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return null
  return COMIC_PAGE_KEY_PATTERN.test(value.slice(prefix.length)) ? value : null
}

function ownedMediaKey(value: unknown, prefix: string, filenamePattern: RegExp): string | null {
  if (typeof value !== 'string') return null

  const candidate = value.startsWith('/media/')
    ? value.slice('/media/'.length)
    : value

  if (!candidate.startsWith(prefix)) return null

  const filename = candidate.slice(prefix.length)
  if (
    !filename ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename === '.' ||
    filename === '..' ||
    !filenamePattern.test(filename)
  ) {
    return null
  }

  return candidate
}

export default defineEventHandler(async (event) => {
  const identity = await requireStudioIdentity(event)
  const workId = Number(getRouterParam(event, 'workId'))
  if (!Number.isSafeInteger(workId) || workId <= 0) throw createError({ statusCode: 400, statusMessage: 'Invalid work.' })
  const body = await readBody<{ csrfToken?: unknown }>(event)
  assertSameOriginAndCsrf(event, body?.csrfToken)
  assertStudioWritable(event, identity)
  const { db, work } = await ownedStudioWork(event, identity, workId)
  if (work.status !== 'draft') throw createError({ statusCode: 409, statusMessage: 'Only draft works can be deleted from the dashboard.' })
  const pages = await db.prepare(`SELECT comic_pages.image_path FROM comic_pages JOIN comic_episodes ON comic_episodes.id = comic_pages.episode_id WHERE comic_episodes.work_id = ?`).bind(workId).all<any>()
  const keys = (pages.results ?? [])
    .map((row: any) => ownedPageKey(row.image_path, `uploads/comics/${workId}/`))
    .filter((key: string | null): key is string => key !== null)
  const coverKey = ownedMediaKey(work.cover, `uploads/covers/${workId}/`, /^cover\.(png|jpg|jpeg|webp|gif)$/)
  const videoKey = ownedMediaKey(work.video_path, `uploads/videos/${workId}/`, /^video-[0-9a-f]{24}\.(mp4|webm|mov)$/)
  const cleanup = [...new Set([...keys, ...(coverKey ? [coverKey] : []), ...(videoKey ? [videoKey] : [])])]
  if (cleanup.length) {
    const bucket = studioMutationBucket(event, identity)
    for (const key of cleanup) {
      try { await bucket.delete(key) } catch { throw createError({ statusCode: 503, statusMessage: 'Could not remove one or more stored images. Please retry.' }) }
    }
  }
  // Flask removes dependent rows before the work itself
  // (lantern_works.py:513-558). Mirror the dashboard endpoint's ordered cleanup
  // so this API cannot orphan pages, episodes, or chapters.
  await db.batch([
    db.prepare(`
      DELETE FROM comic_pages
      WHERE episode_id IN (SELECT id FROM comic_episodes WHERE work_id = ?)
    `).bind(workId),
    db.prepare('DELETE FROM comic_episodes WHERE work_id = ?').bind(workId),
    db.prepare('DELETE FROM chapters WHERE work_id = ?').bind(workId),
    db.prepare('DELETE FROM works WHERE id = ? AND creator_id = ? AND status = \'draft\'').bind(workId, identity.userId),
  ])
  return { ok: true, message: `"${String(work.title)}" was deleted.` }
})
