import { afterEach, describe, expect, it, vi } from 'vitest'
import { authApi } from '../src/api/client'

afterEach(() => vi.unstubAllGlobals())

describe('server session API requests', () => {
  it('sends cookies on login, session restoration, and logout requests', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)

    await authApi.login('person@example.kz', 'password')
    await authApi.me()
    await authApi.logout()

    expect(fetchMock).toHaveBeenCalledTimes(3)
    for (const [, init] of fetchMock.mock.calls) expect(init?.credentials).toBe('include')
  })
})
