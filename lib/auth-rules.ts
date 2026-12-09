/** Shared by sign-up and password reset so both ask for the same minimum. */
export const MIN_PASSWORD = 10

/** Where Supabase sends people back to from auth emails (sign-up confirmation, password reset). */
export function authCallbackUrl(next?: string) {
  const base = process.env.NEXT_PUBLIC_DEV_SUPABASE_REDIRECT_URL ?? `${window.location.origin}/auth/callback`
  return next ? `${base}?next=${encodeURIComponent(next)}` : base
}
