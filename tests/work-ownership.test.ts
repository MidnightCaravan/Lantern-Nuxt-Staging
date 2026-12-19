import { describe, expect, it } from 'vitest'
import getWorkHandler from '../server/api/studio/works/[workId].get'
import putWorkHandler from '../server/api/studio/works/[workId].put'
import deleteWorkHandler from '../server/api/studio/works/[workId]/delete.post'
import dashboardDeleteWorkHandler from '../server/api/dashboard/works/[id]/delete.post'
import { createLanternSession } from '../server/utils/lantern-auth'
import { callHandler, cookieValue } from './helpers/handler'
import { createFakeD1, type FakeWork } from './helpers/fake-d1'
import { createFakeR2 } from './helpers/fake-r2'

const SECRET = 'lantern-test-session-secret-at-least-32-chars'
const CSRF = 'lantern-test-csrf-token-at-least-32-chars'
const WORK_ID = '10'
const VIDEO_KEY = `uploads/videos/10/video-${'a'.repeat(24)}.mp4`
const NESTED_PAGE_KEY = 'uploads/comics/10/20/page-1-d9fd49b3ebd79bea.png'

const draftWork = (overrides: Partial<FakeWork> = {}): FakeWork => ({
  id: Number(WORK_ID),
  creator_id: 7,
  title: 'Original title',
  description: 'Original description',
  type: 'Novel',
  status: 'draft',
  cover: null,
  video_path: null,
  ...overrides,
})

async function sessionCookie(userId: number, database: 'production' | 'staging', env: Record<string, any>) {
  const response = await callHandler(
    (event: any) => createLanternSession(event, userId, database),
    { env },
  )
  return cookieValue(response.headers.get('set-cookie'), 'lantern_nuxt_session')!
}

function envFor(production: any, staging: any, mediaBucket?: any) {
  return {
    LANTERN_NUXT_SESSION_SECRET: SECRET,
    lantern_db: production,
    lantern_staging_db: staging,
    lantern_staging_media: mediaBucket,
  }
}

function requestOptions(session: string, extra: Record<string, unknown> = {}) {
  return {
    method: 'POST',
    headers: { cookie: `lantern_nuxt_session=${session}; lantern_nuxt_csrf=${CSRF}` },
    params: { workId: WORK_ID },
    body: { csrfToken: CSRF },
    ...extra,
  }
}

describe('studio work ownership', () => {
  it('reads only the signed-in creator’s work and exposes staging writability', async () => {
    const env = envFor(
      createFakeD1({ works: [draftWork()] }),
      createFakeD1({ works: [draftWork()] }),
    )
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(getWorkHandler, { env, ...requestOptions(session), method: 'GET' })
    expect(result.status).toBe(200)
    expect(result.json).toMatchObject({ work: { id: 10, creator_id: 7 }, writable: true })
  })

  it('returns 404 for another creator’s work instead of exposing it', async () => {
    const env = envFor(
      createFakeD1({ works: [draftWork()] }),
      createFakeD1({ works: [draftWork()] }),
    )
    const session = await sessionCookie(8, 'staging', env)
    const result = await callHandler(getWorkHandler, { env, ...requestOptions(session), method: 'GET' })
    expect(result.status).toBe(404)
  })

  it('rejects anonymous reads with 401', async () => {
    const env = envFor(createFakeD1(), createFakeD1())
    const result = await callHandler(getWorkHandler, { params: { workId: WORK_ID } })
    expect(result.status).toBe(401)
  })

  it('lets an owner edit a draft, matching Flask title/description rules', async () => {
    const production = createFakeD1({ works: [draftWork()] })
    const staging = createFakeD1({ works: [draftWork()] })
    const env = envFor(production, staging)
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(putWorkHandler, {
      env,
      ...requestOptions(session),
      body: { title: '  New title  ', description: '  New description  ', csrfToken: CSRF },
    })
    expect(result.status).toBe(200)
    expect(result.json).toMatchObject({ ok: true })
    expect(staging.state.works[0]).toMatchObject({ title: 'New title', description: 'New description' })
    expect(production.state.works[0]!.title).toBe('Original title')
  })

  it('applies the same validation limits as Flask edit_work', async () => {
    const staging = createFakeD1({ works: [draftWork()] })
    const env = envFor(createFakeD1(), staging)
    const session = await sessionCookie(7, 'staging', env)
    const cases = [
      { title: ' ', description: '', expected: 400 },
      { title: 'x'.repeat(201), description: '', expected: 400 },
      { title: 'Valid', description: 'x'.repeat(2001), expected: 400 },
    ]
    for (const item of cases) {
      const result = await callHandler(putWorkHandler, {
        env,
        ...requestOptions(session),
        body: { title: item.title, description: item.description, csrfToken: CSRF },
      })
      expect(result.status).toBe(item.expected)
    }
    expect(staging.state.works[0]!.title).toBe('Original title')
  })

  it('rejects edits by non-owners and requests without CSRF', async () => {
    const staging = createFakeD1({ works: [draftWork()] })
    const env = envFor(createFakeD1(), staging)
    const nonOwner = await sessionCookie(8, 'staging', env)
    const nonOwnerResult = await callHandler(putWorkHandler, {
      env,
      ...requestOptions(nonOwner),
      body: { title: 'Hijacked', description: '', csrfToken: CSRF },
    })
    expect(nonOwnerResult.status).toBe(404)

    const owner = await sessionCookie(7, 'staging', env)
    const noCsrf = await callHandler(putWorkHandler, {
      env,
      ...requestOptions(owner),
      headers: { cookie: `lantern_nuxt_session=${owner}` },
      body: { title: 'No CSRF', description: '', csrfToken: CSRF },
    })
    expect(noCsrf.status).toBe(403)
    expect(staging.state.works[0]!.title).toBe('Original title')
  })

  it('blocks all production-session mutations with 409', async () => {
    const production = createFakeD1({ works: [draftWork()] })
    const staging = createFakeD1({ works: [draftWork()] })
    const env = envFor(production, staging)
    const session = await sessionCookie(7, 'production', env)
    const edit = await callHandler(putWorkHandler, {
      env,
      ...requestOptions(session),
      body: { title: 'Cannot edit', description: '', csrfToken: CSRF },
    })
    const remove = await callHandler(deleteWorkHandler, { env, ...requestOptions(session) })
    expect(edit.status).toBe(409)
    expect(remove.status).toBe(409)
    expect(production.state.works[0]!.title).toBe('Original title')
    expect(staging.state.works).toHaveLength(1)
  })

  it('deletes only owner-owned drafts and cleans up their stored media', async () => {
    const bucket = createFakeR2()
    await bucket.put(NESTED_PAGE_KEY, 'page')
    await bucket.put('uploads/covers/10/cover.jpg', 'cover')
    await bucket.put(VIDEO_KEY, 'video')
    const staging = createFakeD1({
      works: [draftWork({ cover: 'uploads/covers/10/cover.jpg', video_path: VIDEO_KEY })],
      chapters: [{
        id: 30, work_id: 10, chapter_number: 1, title: 'Chapter 1', content: 'Text',
        status: 'draft', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
      }],
      comicEpisodes: [{ id: 20, work_id: 10 }],
      comicPages: [{ episode_id: 20, image_path: NESTED_PAGE_KEY }],
    })
    const env = envFor(createFakeD1(), staging, bucket)
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(deleteWorkHandler, { env, ...requestOptions(session) })
    expect(result.status).toBe(200)
    expect(result.json).toEqual({ ok: true, message: '"Original title" was deleted.' })
    expect(staging.state.works).toHaveLength(0)
    expect(staging.state.comicPages).toHaveLength(0)
    expect(staging.state.comicEpisodes).toHaveLength(0)
    expect(staging.state.chapters).toHaveLength(0)
    expect([...bucket.deleted].sort()).toEqual([
      NESTED_PAGE_KEY,
      'uploads/covers/10/cover.jpg',
      VIDEO_KEY,
    ])
    expect(bucket.objects.has(VIDEO_KEY)).toBe(false)
  })

  it('does not clean malformed comic page paths outside the canonical nested layout', async () => {
    const malformedPages = [
      'uploads/comics/10/page-1-d9fd49b3ebd79bea.png',
      'uploads/comics/10/20/nested/page-1-d9fd49b3ebd79bea.png',
      'uploads/comics/10/../uploads/comics/11/24/page-1-d9fd49b3ebd79bea.png',
      'uploads/comics/10/20/page-1-d9fd49b3ebd79bea.svg',
    ]
    const bucket = createFakeR2()
    for (const key of malformedPages) await bucket.put(key, 'page')
    const staging = createFakeD1({
      works: [draftWork()],
      comicEpisodes: [{ id: 20, work_id: 10 }],
      comicPages: malformedPages.map((image_path) => ({ episode_id: 20, image_path })),
    })
    const env = envFor(createFakeD1(), staging, bucket)
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(deleteWorkHandler, { env, ...requestOptions(session) })

    expect(result.status).toBe(200)
    expect(bucket.deleted).toEqual([])
    for (const key of malformedPages) expect(bucket.objects.has(key)).toBe(true)
    expect(staging.state.comicPages).toHaveLength(0)
  })

  it('does not clean a nested cover path that Flask would reject', async () => {
    const coverKey = 'uploads/covers/10/nested/cover.jpg'
    const bucket = createFakeR2()
    await bucket.put(coverKey, 'cover')
    const staging = createFakeD1({ works: [draftWork({ cover: coverKey })] })
    const env = envFor(createFakeD1(), staging, bucket)
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(deleteWorkHandler, { env, ...requestOptions(session) })

    expect(result.status).toBe(200)
    expect(bucket.deleted).toEqual([])
    expect(bucket.objects.has(coverKey)).toBe(true)
  })

  it('does not clean malformed or nested video paths', async () => {
    const malformedVideo = 'uploads/videos/10/nested/video-aaaaaaaaaaaaaaaaaaaaaaaa.mp4'
    const bucket = createFakeR2()
    await bucket.put(malformedVideo, 'video')
    const staging = createFakeD1({ works: [draftWork({ video_path: malformedVideo })] })
    const env = envFor(createFakeD1(), staging, bucket)
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(deleteWorkHandler, { env, ...requestOptions(session) })

    expect(result.status).toBe(200)
    expect(bucket.deleted).toEqual([])
    expect(bucket.objects.has(malformedVideo)).toBe(true)
  })

  it('does not report success when stored media cleanup fails', async () => {
    const bucket = createFakeR2()
    await bucket.put('uploads/covers/10/cover.jpg', 'cover')
    bucket.delete.mockImplementationOnce(async () => { throw new Error('R2 unavailable') })
    const staging = createFakeD1({
      works: [draftWork({ cover: 'uploads/covers/10/cover.jpg' })],
      chapters: [{
        id: 30, work_id: 10, chapter_number: 1, title: 'Chapter 1', content: 'Text',
        status: 'draft', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
      }],
      comicEpisodes: [{ id: 20, work_id: 10 }],
      comicPages: [{ episode_id: 20, image_path: NESTED_PAGE_KEY }],
    })
    const env = envFor(createFakeD1(), staging, bucket)
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(deleteWorkHandler, { env, ...requestOptions(session) })

    expect(result.status).toBe(503)
    expect(result.json.statusMessage).toBe('Could not remove one or more stored images. Please retry.')
    expect(result.json.ok).toBeUndefined()
    expect(staging.state.works).toHaveLength(1)
    expect(staging.state.comicPages).toHaveLength(1)
    expect(staging.state.comicEpisodes).toHaveLength(1)
    expect(staging.state.chapters).toHaveLength(1)
  })

  it('refuses to delete a published work', async () => {
    const staging = createFakeD1({ works: [draftWork({ status: 'published' })] })
    const env = envFor(createFakeD1(), staging)
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(deleteWorkHandler, { env, ...requestOptions(session) })
    expect(result.status).toBe(409)
    expect(staging.state.works).toHaveLength(1)
  })
})

describe('dashboard work deletion media cleanup', () => {
  const COVER_KEY = 'uploads/covers/10/cover.jpg'
  const DASHBOARD_VIDEO_KEY = `uploads/videos/10/video-${'b'.repeat(24)}.mp4`
  const PAGE_KEY = NESTED_PAGE_KEY

  function dashboardOptions(session: string) {
    return requestOptions(session, { params: { id: WORK_ID } })
  }

  it('deletes an owned draft and removes its cover and video from the selected bucket', async () => {
    const stagingBucket = createFakeR2()
    const productionBucket = createFakeR2()
    await stagingBucket.put(COVER_KEY, 'cover')
    await stagingBucket.put(DASHBOARD_VIDEO_KEY, 'video')
    await stagingBucket.put(PAGE_KEY, 'page')
    await productionBucket.put(COVER_KEY, 'production-cover')
    await productionBucket.put(DASHBOARD_VIDEO_KEY, 'production-video')

    const staging = createFakeD1({
      works: [draftWork({
        cover: `/media/${COVER_KEY}`,
        video_path: `/media/${DASHBOARD_VIDEO_KEY}`,
      })],
      chapters: [{
        id: 30, work_id: 10, chapter_number: 1, title: 'Chapter 1', content: 'Text',
        status: 'draft', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
      }],
      comicEpisodes: [{ id: 20, work_id: 10 }],
      comicPages: [{ episode_id: 20, image_path: PAGE_KEY }],
    })
    const env = {
      ...envFor(createFakeD1(), staging, stagingBucket),
      lantern_media: productionBucket,
    }
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(dashboardDeleteWorkHandler, {
      env,
      ...dashboardOptions(session),
    })

    expect(result.status).toBe(200)
    expect(result.json).toEqual({ ok: true, message: '"Original title" was deleted.' })
    expect(staging.state.works).toHaveLength(0)
    expect(staging.state.comicPages).toHaveLength(0)
    expect(staging.state.comicEpisodes).toHaveLength(0)
    expect(staging.state.chapters).toHaveLength(0)
    expect([...stagingBucket.deleted].sort()).toEqual([COVER_KEY, DASHBOARD_VIDEO_KEY, PAGE_KEY].sort())
    expect(productionBucket.deleted).toEqual([])
    expect(productionBucket.objects.has(COVER_KEY)).toBe(true)
    expect(productionBucket.objects.has(DASHBOARD_VIDEO_KEY)).toBe(true)
  })

  it('does not delete malformed or nested dashboard cover and video keys', async () => {
    const nestedCover = 'uploads/covers/10/nested/cover.jpg'
    const malformedVideo = 'uploads/videos/10/video-not-hex.mp4'
    const bucket = createFakeR2()
    await bucket.put(nestedCover, 'cover')
    await bucket.put(malformedVideo, 'video')
    const staging = createFakeD1({
      works: [draftWork({ cover: nestedCover, video_path: malformedVideo })],
    })
    const env = envFor(createFakeD1(), staging, bucket)
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(dashboardDeleteWorkHandler, {
      env,
      ...dashboardOptions(session),
    })

    expect(result.status).toBe(200)
    expect(bucket.deleted).toEqual([])
    expect(bucket.objects.has(nestedCover)).toBe(true)
    expect(bucket.objects.has(malformedVideo)).toBe(true)
  })

  it('does not clean malformed comic page paths in dashboard draft deletion', async () => {
    const malformedPages = [
      'uploads/comics/10/page-1-d9fd49b3ebd79bea.png',
      'uploads/comics/10/20/nested/page-1-d9fd49b3ebd79bea.png',
      'uploads/comics/10/20/page-1-d9fd49b3ebd79bea.png%2f..',
      'uploads/comics/10/20/page-1-d9fd49b3ebd79bea.PNG',
    ]
    const bucket = createFakeR2()
    for (const key of malformedPages) await bucket.put(key, 'page')
    const staging = createFakeD1({
      works: [draftWork()],
      comicEpisodes: [{ id: 20, work_id: 10 }],
      comicPages: malformedPages.map((image_path) => ({ episode_id: 20, image_path })),
    })
    const env = envFor(createFakeD1(), staging, bucket)
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(dashboardDeleteWorkHandler, {
      env,
      ...dashboardOptions(session),
    })

    expect(result.status).toBe(200)
    expect(bucket.deleted).toEqual([])
    for (const key of malformedPages) expect(bucket.objects.has(key)).toBe(true)
    expect(staging.state.comicPages).toHaveLength(0)
  })

  it('aborts dashboard deletion when video cleanup fails', async () => {
    const bucket = createFakeR2()
    await bucket.put(DASHBOARD_VIDEO_KEY, 'video')
    bucket.delete.mockRejectedValueOnce(new Error('R2 unavailable'))
    const staging = createFakeD1({
      works: [draftWork({ video_path: `/media/${DASHBOARD_VIDEO_KEY}` })],
    })
    const env = envFor(createFakeD1(), staging, bucket)
    const session = await sessionCookie(7, 'staging', env)
    const result = await callHandler(dashboardDeleteWorkHandler, {
      env,
      ...dashboardOptions(session),
    })

    expect(result.status).toBe(502)
    expect(result.json.statusMessage).toBe('Could not remove one or more stored images. Please retry.')
    expect(result.json.ok).toBeUndefined()
    expect(staging.state.works).toHaveLength(1)
    expect(bucket.objects.has(DASHBOARD_VIDEO_KEY)).toBe(true)
  })
})
