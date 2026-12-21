// Nuxt overrides shared by the one E2E build and every file that serves it.
const supabaseOrigin = 'https://e2e.invalid'

export const E2E_NUXT_CONFIG = {
	nitro: { preset: 'node-server' },
	runtimeConfig: { browserSecurity: { supabaseOrigin } },
	supabase: {
		url: supabaseOrigin,
		key: 'e2e-public-key'
	}
} as const
