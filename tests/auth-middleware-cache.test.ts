import { describe, expect, it, vi } from 'vitest'

type Ref<T> = { value: T }

type AuthHarness = {
  auth: {
    user: Ref<any>
    loaded: Ref<any>
    refresh: (force?: boolean) => Promise<any>
    logout: () => Promise<any>
  }
  runMiddleware: () => Promise<unknown>
  navigateTo: ReturnType<typeof vi.fn>
  meFetch: ReturnType<typeof vi.fn>
  flashSet: ReturnType<typeof vi.fn>
  setMeUser: (user: any) => void
}

async function createAuthHarness(): Promise<AuthHarness> {
  const state = new Map<string, Ref<any>>()
  const flashSet = vi.fn()
  const navigateTo = vi.fn((to: any) => to)
  let currentUser: any = null

  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/auth/me') return { user: currentUser }
    if (url === '/api/auth/csrf') return { csrfToken: 'test-csrf-token' }
    if (url === '/api/auth/logout') {
      currentUser = null
      return { ok: true, message: 'You have been logged out.' }
    }
    throw new Error(`Unexpected $fetch: ${url}`)
  })

  vi.resetModules()
  ;(globalThis as any).useState = (key: string, init: () => any) => {
    if (!state.has(key)) state.set(key, { value: init() })
    return state.get(key)!
  }
  ;(globalThis as any).useLanternFlash = () => ({ set: flashSet })
  ;(globalThis as any).useRequestEvent = () => ({})
  ;(globalThis as any).defineNuxtRouteMiddleware = (handler: any) => handler
  ;(globalThis as any).navigateTo = navigateTo
  ;(globalThis as any).$fetch = fetchMock

  const { useLanternAuth } = await import('../app/composables/useLanternAuth')
  const auth = useLanternAuth()
  ;(globalThis as any).useLanternAuth = () => auth

  const middleware = await import('../app/middleware/auth')
  const runMiddleware = middleware.default as () => Promise<unknown>

  return { auth, runMiddleware, navigateTo, meFetch: fetchMock, flashSet, setMeUser: (user) => { currentUser = user } }
}

const signedInUser = {
  id: 7,
  username: 'reader',
  displayName: 'Reader',
  avatar: null,
}

const loginRedirect = {
  path: '/login',
  query: { reason: 'login-required' },
}

describe('cached anonymous auth guard', () => {
  it('redirects an anonymous protected-page visit and a full refresh', async () => {
    const first = await createAuthHarness()
    await first.runMiddleware()

    expect(first.navigateTo).toHaveBeenCalledWith(loginRedirect)
    expect(first.auth.loaded.value).toBe(true)
    expect(first.auth.user.value).toBeNull()

    // A full page load starts with fresh useState values.
    const refreshed = await createAuthHarness()
    await refreshed.runMiddleware()

    expect(refreshed.navigateTo).toHaveBeenCalledWith(loginRedirect)
    expect(refreshed.auth.loaded.value).toBe(true)
    expect(refreshed.auth.user.value).toBeNull()
  })

  it('allows protected navigation after login without another identity fetch', async () => {
    const harness = await createAuthHarness()
    harness.setMeUser(signedInUser)

    const signedIn = await harness.auth.refresh(true)
    expect(signedIn).toEqual(signedInUser)
    expect(harness.auth.loaded.value).toBe(true)

    harness.navigateTo.mockClear()
    harness.meFetch.mockClear()

    await harness.runMiddleware()

    expect(harness.navigateTo).not.toHaveBeenCalled()
    expect(harness.meFetch).not.toHaveBeenCalled()
  })

  it('redirects after logout when client navigation reaches another protected page', async () => {
    const harness = await createAuthHarness()
    harness.setMeUser(signedInUser)
    await harness.auth.refresh(true)

    harness.navigateTo.mockClear()
    harness.meFetch.mockClear()

    await harness.auth.logout()

    expect(harness.auth.user.value).toBeNull()
    expect(harness.auth.loaded.value).toBe(true)
    expect(harness.flashSet).toHaveBeenCalledWith('You have been logged out.', 'success')

    // The layout sends the visitor to the public homepage; no middleware runs
    // there. The stale cache must still be rejected on the next protected page.
    harness.navigateTo.mockClear()
    harness.meFetch.mockClear()

    await harness.runMiddleware()

    expect(harness.meFetch).toHaveBeenCalledWith('/api/auth/me')
    expect(harness.navigateTo).toHaveBeenCalledWith(loginRedirect)
    expect(harness.auth.user.value).toBeNull()
  })
})
