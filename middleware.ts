import { NextResponse, type NextRequest } from 'next/server'
import { buildCsp, isStrictPath } from '@/lib/csp.mjs'
import { updateSession } from '@/lib/supabase/proxy'

export async function middleware(request: NextRequest) {
  if (!isStrictPath(request.nextUrl.pathname)) return updateSession(request)

  // Per-request nonce. Next.js reads it from the request's CSP header and adds it to
  // the scripts it renders, so these pages need no 'unsafe-inline'.
  const nonce = btoa(crypto.randomUUID())
  const csp = buildCsp({ nonce, isDev: process.env.NODE_ENV !== 'production', supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL })
  const response = await updateSession(request, { 'x-nonce': nonce, 'Content-Security-Policy': csp })
  response.headers.set('Content-Security-Policy', csp)
  return response
}

export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\.(?:svg|png|jpg|jpeg|gif|webp)$).*)'] }
