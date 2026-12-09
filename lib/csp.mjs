// Content-Security-Policy for the site, shared by next.config.mjs and middleware.ts.
//
// Two policies:
//   - STRICT_PATHS (admin, account, sign-in, checkout, studio): a fresh nonce per
//     request plus 'strict-dynamic'. Only scripts Next.js renders with that nonce,
//     and scripts they load, may run; injected inline scripts are blocked. These
//     pages render per request anyway (sessions, personal data, staff powers).
//   - Every other page: cached static catalog pages, which cannot carry a per-request
//     nonce, keep 'unsafe-inline' for Next.js's inline bootstrap scripts. They have
//     no session-bound actions or personal data to steal.

/** Path prefixes that get the nonce policy. */
export const STRICT_PATHS = ['/admin', '/account', '/auth', '/checkout', '/studio']

export function isStrictPath(pathname) {
  return STRICT_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))
}

const SCRIPT_HOSTS = 'https://challenges.cloudflare.com https://va.vercel-scripts.com https://vercel.live'

/**
 * @param {{ nonce?: string, isDev?: boolean, supabaseUrl?: string }} options
 * @returns {string}
 */
export function buildCsp({ nonce, isDev = false, supabaseUrl = '' } = {}) {
  let supabaseOrigin = 'https://*.supabase.co'
  try { supabaseOrigin = new URL(supabaseUrl).origin } catch { /* keep the default */ }
  const eval_ = isDev ? " 'unsafe-eval'" : ''
  const scriptSrc = nonce
    // Hosts and 'self' are ignored by browsers that support 'strict-dynamic'; they
    // remain for older browsers, which also ignore 'strict-dynamic'.
    ? `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${eval_} ${SCRIPT_HOSTS}`
    : `script-src 'self' 'unsafe-inline'${eval_} ${SCRIPT_HOSTS}`
  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com https://vercel.live",
    "img-src 'self' data: blob: https:",
    `connect-src 'self' ${supabaseOrigin} ${supabaseOrigin.replace('https://', 'wss://')} https://vitals.vercel-insights.com https://vercel.live wss://ws-us3.pusher.com${isDev ? ' ws: http://localhost:*' : ''}`,
    'frame-src https://challenges.cloudflare.com https://vercel.live',
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    // Not when Supabase itself is plain http (the local end-to-end test backend)
    ...(isDev || supabaseOrigin.startsWith('http:') ? [] : ['upgrade-insecure-requests']),
  ].join('; ')
}
