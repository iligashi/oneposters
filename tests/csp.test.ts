import { describe, expect, it } from 'vitest'
import { buildCsp, isStrictPath } from '@/lib/csp.mjs'

describe('Content-Security-Policy', () => {
  it.each(['/admin', '/admin/mfa', '/account', '/auth/login', '/checkout', '/studio'])('%s gets the nonce policy', (path) => {
    expect(isStrictPath(path)).toBe(true)
  })

  it.each(['/', '/shop', '/product/harbour', '/administrator', '/studios', '/api/orders'])('%s keeps the static policy', (path) => {
    expect(isStrictPath(path)).toBe(false)
  })

  it('drops unsafe-inline for scripts when a nonce is given', () => {
    const script = buildCsp({ nonce: 'abc', supabaseUrl: 'https://x.supabase.co' }).split('; ').find((d) => d.startsWith('script-src'))
    expect(script).toContain("'nonce-abc' 'strict-dynamic'")
    expect(script).not.toContain('unsafe-inline')
    expect(script).not.toContain('unsafe-eval')
  })

  it('keeps the rest of the policy identical', () => {
    const strict = buildCsp({ nonce: 'abc', supabaseUrl: 'https://x.supabase.co' }).split('; ').filter((d) => !d.startsWith('script-src'))
    const loose = buildCsp({ supabaseUrl: 'https://x.supabase.co' }).split('; ').filter((d) => !d.startsWith('script-src'))
    expect(strict).toEqual(loose)
    expect(loose).toContain("frame-ancestors 'none'")
    expect(loose.find((d) => d.startsWith('connect-src'))).toContain('https://x.supabase.co wss://x.supabase.co')
  })
})
