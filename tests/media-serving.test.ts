import { describe, expect, it } from 'vitest'
import mediaHandler from '../server/routes/media/[...key].get'
import headHandler from '../server/routes/media/[...key].head'
import stagingMediaHandler from '../server/api/staging-media.get'
import comicPageMediaHandler from '../server/api/comic/pages/[pageId]/media.get'
import { callHandler } from './helpers/handler'
import { createFakeD1 } from './helpers/fake-d1'
import { createFakeR2 } from './helpers/fake-r2'
import { makeSession, testEnv } from './helpers/session'
import { createFlaskMediaOrigin } from './helpers/flask-media-origin'

const COVER = 'uploads/covers/10/cover.png'
const VIDEO = 'uploads/videos/11/video.mp4'
const PAGE = 'uploads/comics/20/30/page-1.png'
const otherCover = 'uploads/covers/12/cover.png'
const unpublishedEpisodePage = 'uploads/comics/21/31/page-1.png'
const unpublishedWorkPage = 'uploads/comics/22/32/page-1.png'
const mediaWork = (overrides: Record<string, unknown> = {}) => ({
  id: 10, creator_id: 7, title: 'Work', description: '', type: 'Novel', status: 'published',
  cover: `/media/${COVER}`, video_path: null, updated_at: '2026-01-01T00:00:00.000Z', ...overrides,
})

function fixture() {
  const productionDb = createFakeD1({
    works: [
      mediaWork(),
      mediaWork({ id: 11, creator_id: 7, type: 'Video', cover: null, video_path: `/media/${VIDEO}` }),
      mediaWork({ id: 12, creator_id: 7, status: 'draft', cover: `/media/${otherCover}` }),
      mediaWork({ id: 20, creator_id: 7, type: 'Comic', cover: null }),
      mediaWork({ id: 21, creator_id: 7, type: 'Comic', cover: null }),
      mediaWork({ id: 22, creator_id: 7, type: 'Comic', status: 'draft', cover: null }),
    ],
    comicEpisodes: [
      { id: 30, work_id: 20, status: 'published' },
      { id: 31, work_id: 21, status: 'draft' },
      { id: 32, work_id: 22, status: 'published' },
    ],
    comicPages: [
      { id: 40, episode_id: 30, image_path: PAGE },
      { id: 41, episode_id: 31, image_path: unpublishedEpisodePage },
      { id: 42, episode_id: 32, image_path: unpublishedWorkPage },
    ],
  })
  const stagingDb = createFakeD1()
  const production = createFakeR2()
  const staging = createFakeR2()
  return { productionDb, stagingDb, production, staging, env: testEnv(productionDb, stagingDb, staging, production) }
}

function options(key: string, headers: Record<string, string> = {}, method = 'GET') {
  return { params: { key }, headers, method }
}

describe('media privacy authorization', () => {
  it('allows anonymous published cover, video, and comic-page access with no-store caching', async () => {
    const { env, production } = fixture()
    await production.put(COVER, 'cover')
    await production.put(VIDEO, 'abcdefghij')
    await production.put(PAGE, 'published page')
    for (const key of [COVER, VIDEO, PAGE]) {
      const result = await callHandler(mediaHandler, { env, ...options(key) })
      expect(result.status).toBe(200)
      expect(result.headers.get('cache-control')).toBe('no-store')
    }
  })

  it('serves published HEAD and ranged requests with no-store caching', async () => {
    const { env, production } = fixture()
    await production.put(COVER, 'cover')
    await production.put(VIDEO, 'abcdefghij')
    const head = await callHandler(headHandler, { env, ...options(COVER, {}, 'HEAD') })
    expect(head.status).toBe(200)
    expect(head.headers.get('cache-control')).toBe('no-store')
    const imageRange = await callHandler(mediaHandler, { env, ...options(COVER, { range: 'bytes=0-2' }) })
    expect(imageRange.status).toBe(200)
    expect(imageRange.headers.get('cache-control')).toBe('no-store')
    const videoRange = await callHandler(mediaHandler, { env, ...options(VIDEO, { range: 'bytes=0-2' }) })
    expect(videoRange.status).toBe(206)
    expect(videoRange.headers.get('content-range')).toBe('bytes 0-2/10')
    expect(videoRange.headers.get('cache-control')).toBe('no-store')

    const invalidVideoRange = await callHandler(mediaHandler, {
      env, ...options(VIDEO, { range: 'bytes=10-11' }),
    })
    expect(invalidVideoRange.status).toBe(416)
    expect(invalidVideoRange.headers.get('content-range')).toBe('bytes */10')
    expect(invalidVideoRange.headers.get('cache-control')).toBe('no-store')
  })

  it('marks denied, missing, and invalid-request error responses no-store', async () => {
    const { env, productionDb } = fixture()
    productionDb.state.works.find((work: any) => work.id === 10)!.status = 'draft'
    const denied = await callHandler(mediaHandler, { env, ...options(COVER) })
    expect(denied.status).toBe(404)
    expect(denied.headers.get('cache-control')).toBe('no-store')
    expect(denied.json).toMatchObject({
      error: true,
      statusCode: 404,
      statusMessage: 'Media not found.',
      message: 'Media not found.',
    })
    const unknown = await callHandler(mediaHandler, { env, ...options('uploads/covers/999/unknown.png') })
    expect(unknown.status).toBe(404)
    expect(unknown.headers.get('cache-control')).toBe('no-store')
    const invalid = await callHandler(mediaHandler, { env, ...options('uploads/../secret.png') })
    expect(invalid.status).toBe(404)
    expect(invalid.headers.get('cache-control')).toBe('no-store')
  })

  it('allows anonymous comic-page access only when work and episode are published', async () => {
    const { env, production } = fixture()
    await production.put(PAGE, 'published page')
    await production.put(unpublishedEpisodePage, 'episode draft')
    await production.put(unpublishedWorkPage, 'work draft')
    expect((await callHandler(mediaHandler, { env, ...options(PAGE) })).status).toBe(200)
    expect((await callHandler(mediaHandler, { env, ...options(unpublishedEpisodePage) })).status).toBe(404)
    expect((await callHandler(mediaHandler, { env, ...options(unpublishedWorkPage) })).status).toBe(404)
  })

  it('allows the owner draft cover and video, with private no-store caching', async () => {
    const { env, production, productionDb } = fixture()
    productionDb.state.works.find((work: any) => work.id === 10)!.status = 'draft'
    productionDb.state.works.find((work: any) => work.id === 11)!.status = 'draft'
    await production.put(COVER, 'draft cover')
    await production.put(VIDEO, 'draft video')
    const owner = await makeSession(7, 'production', env)
    for (const key of [COVER, VIDEO]) {
      const result = await callHandler(mediaHandler, { env, ...options(key, { cookie: `lantern_nuxt_session=${owner}` }) })
      expect(result.status).toBe(200)
      expect(result.headers.get('cache-control')).toBe('private, no-store')
    }
  })

  it('allows owner comic-page preview only when the page references a draft owned work', async () => {
    const { env, productionDb, production } = fixture()
    productionDb.state.works.find((work: any) => work.id === 20)!.status = 'draft'
    await production.put(PAGE, 'draft page')
    const owner = await makeSession(7, 'production', env)
    const result = await callHandler(mediaHandler, { env, ...options(PAGE, { cookie: `lantern_nuxt_session=${owner}` }) })
    expect(result.status).toBe(200)
    expect(result.headers.get('cache-control')).toBe('private, no-store')
  })

  it('rejects anonymous draft media and non-owner access with 404', async () => {
    const { env, productionDb, production } = fixture()
    productionDb.state.works.find((work: any) => work.id === 10)!.status = 'draft'
    await production.put(COVER, 'draft cover')
    const owner = await makeSession(7, 'production', env)
    const outsider = await makeSession(8, 'production', env)
    expect((await callHandler(mediaHandler, { env, ...options(COVER) })).status).toBe(404)
    expect((await callHandler(mediaHandler, { env, ...options(COVER, { cookie: `lantern_nuxt_session=${outsider}` }) })).status).toBe(404)
    expect((await callHandler(mediaHandler, { env, ...options(COVER, { cookie: `lantern_nuxt_session=${owner}` }) })).status).toBe(200)
  })

  it('rejects anonymous access to unpublished episode or work pages while allowing the owner preview', async () => {
    const { env, production } = fixture()
    await production.put(unpublishedEpisodePage, 'episode draft')
    await production.put(unpublishedWorkPage, 'work draft')
    const owner = await makeSession(7, 'production', env)
    for (const key of [unpublishedEpisodePage, unpublishedWorkPage]) {
      expect((await callHandler(mediaHandler, { env, ...options(key) })).status).toBe(404)
      const preview = await callHandler(mediaHandler, { env, ...options(key, { cookie: `lantern_nuxt_session=${owner}` }) })
      expect(preview.status).toBe(200)
      expect(preview.headers.get('cache-control')).toBe('private, no-store')
    }
  })

  it('rejects unreferenced and unknown object keys even if R2 contains them', async () => {
    const { env, production } = fixture()
    const key = 'uploads/covers/10/orphan.png'
    await production.put(key, 'orphan')
    expect((await callHandler(mediaHandler, { env, ...options(key) })).status).toBe(404)
    expect((await callHandler(mediaHandler, { env, ...options('uploads/covers/999/unknown.png') })).status).toBe(404)
    expect(production.get).not.toHaveBeenCalled()
  })

  it('isolates session database claims from each other', async () => {
    const { env, productionDb, stagingDb, production, staging } = fixture()
    productionDb.state.works.find((work: any) => work.id === 10)!.status = 'draft'
    stagingDb.state.works.push(mediaWork({ id: 10, creator_id: 9, status: 'draft' }))
    await production.put(COVER, 'production')
    await staging.put(COVER, 'staging')
    const productionSession = await makeSession(7, 'production', env)
    const stagingSession = await makeSession(7, 'staging', env)
    expect((await callHandler(mediaHandler, { env, ...options(COVER, { cookie: `lantern_nuxt_session=${stagingSession}` }) })).status).toBe(404)
    expect((await callHandler(mediaHandler, { env, ...options(COVER, { cookie: `lantern_nuxt_session=${productionSession}` }) })).json).toBe('production')
  })

  it('applies identical authorization to HEAD and ranged requests', async () => {
    const { env, productionDb, production } = fixture()
    productionDb.state.works.find((work: any) => work.id === 10)!.status = 'draft'
    productionDb.state.works.find((work: any) => work.id === 11)!.status = 'draft'
    await production.put(COVER, 'secret')
    await production.put(VIDEO, 'abcdefghij')
    const owner = await makeSession(7, 'production', env)
    const anonymousHead = await callHandler(headHandler, { env, ...options(COVER, {}, 'HEAD') })
    const anonymousRange = await callHandler(mediaHandler, { env, ...options(COVER, { range: 'bytes=0-2' }) })
    const anonymousVideoRange = await callHandler(mediaHandler, { env, ...options(VIDEO, { range: 'bytes=0-2' }) })
    expect(anonymousHead.status).toBe(404)
    expect(anonymousRange.status).toBe(404)
    expect(anonymousVideoRange.status).toBe(404)
    const ownerHead = await callHandler(headHandler, { env, ...options(COVER, { cookie: `lantern_nuxt_session=${owner}` }, 'HEAD') })
    const ownerRange = await callHandler(mediaHandler, { env, ...options(COVER, { cookie: `lantern_nuxt_session=${owner}`, range: 'bytes=0-2' }) })
    const ownerVideoRange = await callHandler(mediaHandler, { env, ...options(VIDEO, { cookie: `lantern_nuxt_session=${owner}`, range: 'bytes=0-2' }) })
    expect(ownerHead.status).toBe(200)
    expect(ownerHead.headers.get('cache-control')).toBe('private, no-store')
    expect(ownerRange.status).toBe(200)
    expect(ownerRange.headers.get('cache-control')).toBe('private, no-store')
    expect(ownerVideoRange.status).toBe(206)
    expect(ownerVideoRange.headers.get('content-range')).toBe('bytes 0-2/10')
    expect(ownerVideoRange.headers.get('cache-control')).toBe('private, no-store')
  })

  it('authorizes before Service Binding forwarding and overrides origin public cache on drafts', async () => {
    const { env, productionDb } = fixture()
    productionDb.state.works.find((work: any) => work.id === 10)!.status = 'draft'
    const originBucket = createFakeR2()
    const origin = createFlaskMediaOrigin(originBucket)
    await originBucket.put(COVER, 'private draft')
    env.LANTERN_MEDIA_ORIGIN = origin
    const denied = await callHandler(mediaHandler, { env, ...options(COVER) })
    expect(denied.status).toBe(404)
    expect(origin.calls).toHaveLength(0)
    const owner = await makeSession(7, 'production', env)
    const allowed = await callHandler(mediaHandler, { env, ...options(COVER, { cookie: `lantern_nuxt_session=${owner}` }) })
    expect(allowed.status).toBe(200)
    expect(allowed.headers.get('cache-control')).toBe('private, no-store')
  })

  it('passes cache: no-store to the Service Binding fetch', async () => {
    const { env } = fixture()
    let receivedInit: RequestInit | undefined
    env.LANTERN_MEDIA_ORIGIN = {
      fetch: async (_request: Request, init?: RequestInit) => {
        receivedInit = init
        return new Response('published')
      },
    }
    const result = await callHandler(mediaHandler, { env, ...options(COVER) })
    expect(result.status).toBe(200)
    expect(receivedInit).toEqual({ cache: 'no-store' })
  })

  it('rechecks GET and HEAD authorization after a previously public key is unpublished', async () => {
    const { env, productionDb, production } = fixture()
    await production.put(COVER, 'was public')
    const firstResponse = await callHandler(mediaHandler, { env, ...options(COVER) })
    expect(firstResponse.status).toBe(200)
    expect(firstResponse.headers.get('cache-control')).toBe('no-store')

    productionDb.state.works.find((work: any) => work.id === 10)!.status = 'draft'
    production.get.mockClear()
    const getAfterUnpublish = await callHandler(mediaHandler, { env, ...options(COVER) })
    const headAfterUnpublish = await callHandler(headHandler, { env, ...options(COVER, {}, 'HEAD') })
    expect(getAfterUnpublish.status).toBe(404)
    expect(headAfterUnpublish.status).toBe(404)
    expect(production.get).not.toHaveBeenCalled()
  })

  it('fails closed on D1 query errors and missing database bindings before storage access', async () => {
    const failed = fixture()
    const failingDb = failed.env.lantern_db
    const internalError = Object.assign(new Error('Private database diagnostic'), {
      statusCode: 500,
      unhandled: false,
      fatal: false,
      data: { secret: 'internal-value' },
    })
    failingDb.prepare = () => ({ bind: () => ({ all: async () => { throw internalError } }) })
    let bindingCalls = 0
    failed.env.LANTERN_MEDIA_ORIGIN = { fetch: async () => { bindingCalls++; return new Response('must not run') } }
    const d1Failure = await callHandler(mediaHandler, { env: failed.env, ...options(COVER) })
    expect(d1Failure.status).toBe(500)
    expect(d1Failure.headers.get('cache-control')).toBe('no-store')
    expect(d1Failure.json).toMatchObject({
      error: true,
      statusCode: 500,
      statusMessage: 'Server Error',
      message: 'Server Error',
    })
    const serializedFailure = JSON.stringify(d1Failure.json)
    expect(serializedFailure).not.toContain('Private database diagnostic')
    expect(serializedFailure).not.toContain('internal-value')
    expect(failed.production.get).not.toHaveBeenCalled()
    expect(bindingCalls).toBe(0)

    const missing = fixture()
    missing.env.lantern_db = undefined
    missing.env.LANTERN_MEDIA_ORIGIN = { fetch: async () => { bindingCalls++; return new Response('must not run') } }
    const missingBinding = await callHandler(mediaHandler, { env: missing.env, ...options(COVER) })
    expect(missingBinding.status).toBe(503)
    expect(missingBinding.headers.get('cache-control')).toBe('no-store')
    expect(missing.production.get).not.toHaveBeenCalled()
    expect(bindingCalls).toBe(0)
  })

  it('rejects private keys with references to multiple owners without fetching storage', async () => {
    const { env, productionDb, production } = fixture()
    productionDb.state.works.find((work: any) => work.id === 10)!.status = 'draft'
    productionDb.state.works.push(mediaWork({ id: 51, creator_id: 8, status: 'draft', cover: `/media/${COVER}` }))
    const owner = await makeSession(7, 'production', env)
    const result = await callHandler(mediaHandler, { env, ...options(COVER, { cookie: `lantern_nuxt_session=${owner}` }) })
    expect(result.status).toBe(404)
    expect(production.get).not.toHaveBeenCalled()
  })

  it('rejects malformed encoded keys and normalized leading-slash aliases before lookup', async () => {
    const { env, production } = fixture()
    await production.put(COVER, 'cover')
    for (const key of [
      'uploads/covers/%2e%2e/secret.png',
      'uploads/covers/%ZZ/cover.png',
      `/ ${COVER}`.trim(),
      `//${COVER}`,
    ]) {
      expect((await callHandler(mediaHandler, { env, ...options(key) })).status).toBe(404)
    }
    expect(production.get).not.toHaveBeenCalled()
  })

  it('keeps unknown publication statuses private and no-store for the owner', async () => {
    const { env, productionDb, production } = fixture()
    productionDb.state.works.find((work: any) => work.id === 10)!.status = 'scheduled'
    await production.put(COVER, 'not published')
    expect((await callHandler(mediaHandler, { env, ...options(COVER) })).status).toBe(404)
    expect(production.get).not.toHaveBeenCalled()
    const owner = await makeSession(7, 'production', env)
    const preview = await callHandler(mediaHandler, { env, ...options(COVER, { cookie: `lantern_nuxt_session=${owner}` }) })
    expect(preview.status).toBe(200)
    expect(preview.headers.get('cache-control')).toBe('private, no-store')
  })

  it('restricts the staging cover preview route to the referenced work owner', async () => {
    const { env, stagingDb, staging } = fixture()
    stagingDb.state.works.push(mediaWork({ id: 50, creator_id: 7, status: 'draft', cover: `/media/${otherCover}` }))
    await staging.put(otherCover, 'staging draft cover')
    const owner = await makeSession(7, 'staging', env)
    const outsider = await makeSession(8, 'staging', env)
    const path = `/api/test?key=${encodeURIComponent(otherCover)}`
    const ownerResult = await callHandler(stagingMediaHandler, { env, path, headers: { cookie: `lantern_nuxt_session=${owner}` } })
    const outsiderResult = await callHandler(stagingMediaHandler, { env, path, headers: { cookie: `lantern_nuxt_session=${outsider}` } })
    expect(ownerResult.status).toBe(200)
    expect(ownerResult.headers.get('cache-control')).toBe('private, no-store')
    expect(outsiderResult.status).toBe(404)
  })

  it('fails closed on D1 errors in both staging preview routes before R2 access', async () => {
    const { env, stagingDb, staging } = fixture()
    const owner = await makeSession(7, 'staging', env)
    stagingDb.prepare = () => ({ bind: () => ({ first: async () => { throw new Error('D1 unavailable') } }) })
    const cookie = { cookie: `lantern_nuxt_session=${owner}` }
    const cover = await callHandler(stagingMediaHandler, {
      env, path: `/api/test?key=${encodeURIComponent(otherCover)}`, headers: cookie,
    })
    const comicPage = await callHandler(comicPageMediaHandler, {
      env, path: '/api/test?pageId=40', params: { pageId: '40' }, headers: cookie,
    })
    expect(cover.status).toBe(500)
    expect(comicPage.status).toBe(500)
    expect(staging.get).not.toHaveBeenCalled()

    env.lantern_staging_db = undefined
    const missingCover = await callHandler(stagingMediaHandler, {
      env, path: `/api/test?key=${encodeURIComponent(otherCover)}`, headers: cookie,
    })
    const missingComicPage = await callHandler(comicPageMediaHandler, {
      env, path: '/api/test?pageId=40', params: { pageId: '40' }, headers: cookie,
    })
    expect(missingCover.status).toBe(503)
    expect(missingComicPage.status).toBe(503)
    expect(staging.get).not.toHaveBeenCalled()
  })
})
