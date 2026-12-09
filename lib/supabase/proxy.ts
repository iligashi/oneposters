import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

/**
 * Refreshes the Supabase session cookie. extraRequestHeaders are forwarded to the
 * page (used for the CSP nonce).
 */
export async function updateSession(request: NextRequest, extraRequestHeaders: Record<string, string> = {}) {
  const next = () => {
    const headers = new Headers(request.headers)
    for (const [key, value] of Object.entries(extraRequestHeaders)) headers.set(key, value)
    return NextResponse.next({ request: { headers } })
  }
  let response = next()
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { cookies: { getAll: () => request.cookies.getAll(), setAll: (cookiesToSet) => { cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value)); response = next(); cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options)) } } },
  )
  await supabase.auth.getUser()
  return response
}
