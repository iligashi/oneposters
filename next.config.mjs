/** @type {import('next').NextConfig} */

import { buildCsp, STRICT_PATHS } from './lib/csp.mjs'

const isDev = process.env.NODE_ENV !== 'production'
// Static policy for cached pages; middleware.ts sets a per-request nonce policy on STRICT_PATHS.
const contentSecurityPolicy = buildCsp({ isDev, supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL })
const strictPrefixes = STRICT_PATHS.map((p) => p.slice(1)).join('|')

const nextConfig = {
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
        { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
      ],
    }, {
      // Every path except the strict ones (their nonce policy comes from middleware)
      source: `/((?!(?:${strictPrefixes})(?:/|$)).*)`,
      headers: [{ key: 'Content-Security-Policy', value: contentSecurityPolicy }],
    }, {
      source: '/(admin|account|api)/:path*',
      headers: [{ key: 'Cache-Control', value: 'no-store' }],
    }]
  },
  images: {
    unoptimized: true,
  },
}

export default nextConfig
