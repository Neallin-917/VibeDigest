import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

// Mock updateSession before importing proxy
const mockUpdateSession = vi.fn()
vi.mock('@/lib/supabase/proxy', () => ({
    updateSession: (...args: unknown[]) => mockUpdateSession(...args),
}))

// Mock env
vi.mock('@/env', () => ({
    env: {
        NEXT_PUBLIC_SUPABASE_URL: 'https://test.supabase.co',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key',
    },
}))

// Mock @supabase/ssr
vi.mock('@supabase/ssr', () => ({
    createServerClient: vi.fn(() => ({
        auth: {
            getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }),
        },
    })),
}))

// Mock negotiator and intl-localematcher
vi.mock('negotiator', () => ({
    default: class MockNegotiator {
        languages() { return ['en'] }
    },
}))
vi.mock('@formatjs/intl-localematcher', () => ({
    match: vi.fn(() => 'en'),
}))

import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server'
import { config, proxy } from './proxy'

function makeRequest(path: string, options?: { headers?: Record<string, string>, method?: string }): NextRequest {
  const url = new URL(path, 'http://localhost:3000')
  return new NextRequest(url, {
    headers: options?.headers,
    method: options?.method,
  })
}

describe('proxy', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mockUpdateSession.mockResolvedValue({
            response: NextResponse.next(),
            user: null,
            supabase: {}
        })
    })

    describe('public page requests', () => {
        it.each(['/robots.txt', '/sitemap.xml', '/brand/logo.svg', '/icon-192.png'])('excludes %s before invoking proxy', (url) => {
            expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false)
        })

        it.each(['/ja/tasks/id/Dr.-Example', '/en/settings', '/api/chat', '/zh/tasks/id/title'])('keeps routing and session handling for %s', (url) => {
            expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true)
        })

        it.each(['/zh', '/zh/explore', '/zh/topics/ai', '/zh/tasks/id', '/zh/tasks/id/title'])('skips session work and preserves the route locale for %s', async (path) => {
            const response = await proxy(makeRequest(path, {
                headers: { cookie: 'vd_locale=en; analytics=1', 'x-vd-locale': 'en' },
            }))
            expect(mockUpdateSession).not.toHaveBeenCalled()
            expect(response.headers.get('x-middleware-request-x-vd-locale')).toBe('zh')
            expect(response.status).toBe(200)
        })

        it('keeps the saved locale and query for anonymous HEAD redirects', async () => {
            const response = await proxy(makeRequest('/?ref=home', {
                method: 'HEAD', headers: { cookie: 'vd_locale=zh' },
            }))
            expect(mockUpdateSession).not.toHaveBeenCalled()
            expect(response.headers.get('location')).toBe('http://localhost:3000/zh/?ref=home')
        })

        it.each(['sb-test-auth-token', 'sb-test-auth-token.0'])('refreshes %s and forwards renewed cookies', async (name) => {
            const refreshed = NextResponse.next()
            refreshed.cookies.set(name, 'renewed')
            mockUpdateSession.mockResolvedValue({ response: refreshed, user: { id: '123' } })
            const response = await proxy(makeRequest('/en/tasks/id/title', {
                headers: { cookie: name + '=old' },
            }))
            expect(mockUpdateSession).toHaveBeenCalledOnce()
            expect(response.cookies.get(name)?.value).toBe('renewed')
        })

        it.each(['/en/explore', '/en/tasks/id/title'])('keeps session checks for POST %s', async (path) => {
            await proxy(makeRequest(path, { method: 'POST' }))
            expect(mockUpdateSession).toHaveBeenCalledOnce()
        })
    })

    describe('static assets — skip entirely', () => {
        it('should pass through /_next requests without calling updateSession', async () => {
            const response = await proxy(makeRequest('/_next/static/chunk.js'))
            expect(mockUpdateSession).not.toHaveBeenCalled()
            expect(response.status).toBe(200)
        })

        it('should pass through /static requests', async () => {
            const response = await proxy(makeRequest('/static/image.png'))
            expect(mockUpdateSession).not.toHaveBeenCalled()
            expect(response.status).toBe(200)
        })

        it('should pass through favicon.ico', async () => {
            const response = await proxy(makeRequest('/favicon.ico'))
            expect(mockUpdateSession).not.toHaveBeenCalled()
            expect(response.status).toBe(200)
        })

        it('should pass through requests with file extensions', async () => {
            const response = await proxy(makeRequest('/robots.txt'))
            expect(mockUpdateSession).not.toHaveBeenCalled()
            expect(response.status).toBe(200)
        })
    })

    describe('API routes — refresh session via updateSession', () => {
        it('should call updateSession for /api/chat', async () => {
            await proxy(makeRequest('/api/chat'))
            expect(mockUpdateSession).toHaveBeenCalledTimes(1)
            expect(mockUpdateSession).toHaveBeenCalledWith(expect.any(NextRequest))
        })

        it('should call updateSession for /api/threads/123', async () => {
            await proxy(makeRequest('/api/threads/123'))
            expect(mockUpdateSession).toHaveBeenCalledTimes(1)
        })

    it('should return the response from updateSession', async () => {
            const customResponse = new NextResponse('refreshed', { status: 200 })
            mockUpdateSession.mockResolvedValue({
                response: customResponse,
                user: null,
                supabase: {}
            })

            const response = await proxy(makeRequest('/api/chat'))
      expect(response).toBe(customResponse)
    })

    it('should pass through the authenticated chat-history list without a duplicate session refresh', async () => {
        const response = await proxy(makeRequest('/api/threads'))

        expect(response.status).toBe(200)
        expect(mockUpdateSession).not.toHaveBeenCalled()
    })

    it('should pass through an authenticated chat-history message read without a duplicate session refresh', async () => {
        const response = await proxy(makeRequest('/api/chat/threads/thread-123/messages'))

        expect(response.status).toBe(200)
        expect(mockUpdateSession).not.toHaveBeenCalled()
    })

    it('should still refresh a non-read request to the same API namespace', async () => {
        await proxy(makeRequest('/api/threads', { method: 'POST' }))

        expect(mockUpdateSession).toHaveBeenCalledTimes(1)
    })
  })

    describe('public chat — skip server Auth work', () => {
        it('should render a localized chat page without calling updateSession', async () => {
            const response = await proxy(makeRequest('/zh/chat'))

            expect(response.status).toBe(200)
            expect(mockUpdateSession).not.toHaveBeenCalled()
            expect(response.headers.get('x-middleware-request-x-vd-locale')).toBe('zh')
            expect(response.headers.get('x-vd-locale')).toBeNull()
        })

        it('should redirect a non-localized chat page without calling updateSession', async () => {
            const response = await proxy(makeRequest('/chat'))

            expect(response.status).toBe(307)
            expect(response.headers.get('location')).toContain('/en/chat')
            expect(mockUpdateSession).not.toHaveBeenCalled()
        })

        it('should preserve an explicit saved Chinese locale over browser negotiation', async () => {
            const response = await proxy(makeRequest('/chat', {
                headers: {
                    cookie: 'vd_locale=zh',
                    'accept-language': 'en-US,en;q=0.9',
                },
            }))

            expect(response.status).toBe(307)
            expect(response.headers.get('location')).toContain('/zh/chat')
            expect(mockUpdateSession).not.toHaveBeenCalled()
        })
    })

    describe('i18n routing — non-locale paths redirect', () => {
        it.each(['/ja/privacy?ref=legacy', '/ja/tasks/id/Dr.-Example?ref=legacy'])('redirects retired route %s including dotted slugs', async (path) => {
            const response = await proxy(makeRequest(path))

            expect(response.status).toBe(308)
            expect(response.headers.get('location')).toBe('http://localhost:3000' + path.replace('/ja/', '/en/'))
            expect(mockUpdateSession).not.toHaveBeenCalled()
        })

        it('should redirect non-locale paths to detected locale', async () => {
            const response = await proxy(makeRequest('/history'))
            expect(response.status).toBe(307)
            expect(response.headers.get('location')).toContain('/en/history')
            expect(mockUpdateSession).toHaveBeenCalled()
        })

        it('passes the normalized locale internally without exposing it', async () => {
            const response = await proxy(makeRequest('/zh/privacy', {
                headers: { 'x-vd-locale': 'en' },
            }))
            const localeHeaders = mockUpdateSession.mock.calls[0]?.[1] as Headers

            expect(localeHeaders.get('x-vd-locale')).toBe('zh')
            expect(response.headers.get('x-vd-locale')).toBeNull()
        })

        it('uses the default locale internally for an unsupported prefix', async () => {
            await proxy(makeRequest('/fr/privacy'))
            const localeHeaders = mockUpdateSession.mock.calls[0]?.[1] as Headers

            expect(localeHeaders.get('x-vd-locale')).toBe('en')
        })
    })

    describe('protected routes', () => {
        it('should redirect to login if no user and no bypass cookie', async () => {
            mockUpdateSession.mockResolvedValue({
                response: NextResponse.next(),
                user: null,
                supabase: {}
            })
            const response = await proxy(makeRequest('/en/settings/pricing?plan=pro'))
            expect(response.status).toBe(307)
            const login = new URL(response.headers.get('location')!)
            expect(login.pathname).toBe('/en/login')
            expect(login.searchParams.get('next')).toBe('/en/settings/pricing?plan=pro')
        })

        it('should allow access if user is present', async () => {
            mockUpdateSession.mockResolvedValue({
                response: NextResponse.next(),
                user: { id: '123' },
                supabase: {}
            })
            const response = await proxy(makeRequest('/en/history'))
            expect(response.status).toBe(200)
        })

        it('should allow access if bypass cookie is present', async () => {
            mockUpdateSession.mockResolvedValue({
                response: NextResponse.next(),
                user: null,
                supabase: {}
            })
            const request = makeRequest('/en/history', {
                headers: { 'cookie': 'VIBEDIGEST_E2E_AUTH_BYPASS=true' }
            })
            const response = await proxy(request)
            expect(response.status).toBe(200)
        })
    })
})
