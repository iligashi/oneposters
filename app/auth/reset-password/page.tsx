'use client'

import { FormEvent, useState } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { authCallbackUrl } from '@/lib/auth-rules'
import styles from '../auth.module.css'

export default function ResetPasswordPage() {
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState(false)
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    // The same answer whether or not an account exists, so this page cannot be used to find accounts.
    await createClient().auth.resetPasswordForEmail(email.trim(), { redirectTo: authCallbackUrl('/auth/update-password') })
    setSent(true)
    setBusy(false)
  }

  return <main className={styles.page}><div className={styles.card}>
    <Link href="/" className={`${styles.logo} store-logo`}><span>one</span><small>posters</small></Link>
    <p className="kicker">Forgot your password?</p><h1>Reset it.</h1>
    {sent
      ? <p role="status" className={styles.message}>If an account exists for that email, we have sent a link to set a new password. It expires in one hour.</p>
      : <form onSubmit={submit}>
        <label>Email<input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" /></label>
        <button className={`blue-button ${styles.button}`} type="submit" disabled={busy}>{busy ? 'Sending…' : 'Send reset link'}</button>
      </form>}
    <p className={styles.switch}>Remembered it? <Link href="/auth/login">Sign in</Link></p>
  </div></main>
}
