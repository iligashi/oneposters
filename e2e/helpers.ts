import { expect, test as base, type BrowserContext, type APIRequestContext, type Page } from '@playwright/test'
import { SESSIONS, IDS } from './fixtures.mjs'

export { IDS, expect }

let clientCounter = 0
/**
 * Each test gets its own client IP, so the per-IP rate limits on checkout and
 * promo codes (which are real and kept in the app's memory) don't carry over
 * between tests.
 */
export const test = base.extend({
  extraHTTPHeaders: async ({}, use) => {
    clientCounter += 1
    await use({ 'X-Forwarded-For': `198.51.100.${clientCounter % 250}` })
  },
})
export const SUPABASE = 'http://127.0.0.1:54399'
type Role = keyof typeof SESSIONS

/** Resets the fake database to its seed so every test starts from the same state. */
export async function resetDb(request: APIRequestContext) {
  expect((await request.post(`${SUPABASE}/__reset`)).ok()).toBe(true)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function readDb(request: APIRequestContext): Promise<Record<string, any[]>> {
  return (await request.get(`${SUPABASE}/__db`)).json()
}

/** Makes the next call to an RPC fail with a server error. */
export async function failNextRpc(request: APIRequestContext, rpc: string) {
  await request.post(`${SUPABASE}/__fail`, { data: { rpc } })
}

/**
 * Signs in the way @supabase/ssr stores a session: a base64 JSON cookie named
 * after the project ref (the first host label, "127" for 127.0.0.1).
 */
export async function signInAs(context: BrowserContext, role: Role) {
  const value = 'base64-' + Buffer.from(JSON.stringify(SESSIONS[role])).toString('base64url')
  await context.addCookies([{ name: 'sb-127-auth-token', value, domain: 'localhost', path: '/', httpOnly: false, sameSite: 'Lax' }])
}

/** Adds a product to the bag from its product page, choosing a size when given. */
export async function addToBag(page: Page, slug: string, size?: string) {
  await page.goto(`/product/${slug}`)
  // Size buttons are named "<label> <dimensions> <price>", e.g. "50×70 50 × 70 cm €54.00"
  if (size) await page.getByRole('button', { name: new RegExp(`^${size.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `) }).first().click()
  await page.getByRole('button', { name: /^Add to bag/ }).first().click()
}
