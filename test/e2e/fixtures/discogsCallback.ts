import { url } from '@nuxt/test-utils/e2e'
import { LIBRARY_TABLES } from './authenticatedWorkbench'
import { E2E_NUXT_CONFIG } from './e2eNuxtConfig'
import { createErrorAwarePage } from './errorAwarePage'

const user = { id: 'e2e-user', email: 'e2e@example.com' }
const origin = E2E_NUXT_CONFIG.supabase.url

// Keep Supabase's real session storage and restore flow across a full reload.
// The browser client decodes the claims and verifies them via the stubbed user endpoint.
function mockSession() {
	const exp = Math.floor(Date.now() / 1000) + 3600
	const encode = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString('base64url')
	return {
		access_token: [
			encode({ alg: 'HS256', typ: 'JWT' }),
			encode({ sub: user.id, email: user.email, exp }),
			encode('synthetic')
		].join('.'),
		refresh_token: 'e2e-refresh',
		expires_in: 3600,
		expires_at: exp,
		token_type: 'bearer',
		user
	}
}

export async function createDiscogsCallbackPage(path: string) {
	const exchanges: unknown[] = []
	const page = await createErrorAwarePage(path, {
		allowedRequestOrigins: [new URL(url('/')).origin, origin],
		beforeNavigate: (page) =>
			page.route(`${origin}/**`, async (route) => {
				const request = route.request()
				const { pathname } = new URL(request.url())
				if (LIBRARY_TABLES.some((table) => pathname === `/rest/v1/${table}`))
					return route.fulfill({ json: [] })

				switch (pathname) {
					case '/auth/v1/token':
						return route.fulfill({ json: mockSession() })
					case '/auth/v1/user':
						return route.fulfill({ json: user })
					case '/rest/v1/profiles':
						return route.fulfill({
							json: {
								id: user.id,
								key_format: 'key',
								ui_theme: 'auto',
								discogs_username: exchanges.length ? 'collector' : null
							}
						})
					case '/functions/v1/cleanup-record-covers':
						return route.fulfill({
							json: { processed: 0, removed: 0, deferred: 0 }
						})
					case '/functions/v1/get-discogs-access-token':
						exchanges.push(request.postDataJSON())
						return route.fulfill({ json: {} })
					case '/functions/v1/authenticated-discogs-request':
						if (request.postDataJSON().endpoint === 'folders')
							return route.fulfill({
								json: {
									folders: [
										{
											id: 1,
											name: 'Test collection',
											count: 3,
											resource_url: `${origin}/folders/1`
										}
									]
								}
							})
				}
				return route.abort('blockedbyclient')
			})
	})
	return { page, exchanges }
}
