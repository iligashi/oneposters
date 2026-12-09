'use client'

import { FormEvent, useEffect, useState } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { MIN_PASSWORD } from '@/lib/auth-rules'
import styles from '../auth.module.css'

/** Reached from the reset email via /auth/callback, which has already signed the person in. */
export default function UpdatePasswordPage() {
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [signedIn, setSignedIn] = useState<boolean | null>(null)

  useEffect(() => {
    let active = true
    void (async () => {
      const { data } = await createClient().auth.getUser()
      if (active) setSignedIn(Boolean(data.user))
    })()
    return () => { active = false }
  }, [])

  async function submit(event: FormEvent) {
    event.preventDefault()
    setMessage('')
    if (password.length < MIN_PASSWORD) { setMessage(`Use at least ${MIN_PASSWORD} characters.`); return }
    if (password !== confirm) { setMessage('The two passwords do not match.'); return }
    setBusy(true)
    const { error } = await createClient().auth.updateUser({ password })
    setBusy(false)
    if (error) { setMessage(error.message.toLowerCase().includes('password') ? 'Choose a stronger password.' : 'We could not update your password. Request a new link and try again.'); return }
    // Full navigation so server components see the session.
    window.location.href = '/account'
  }

  return <main className={styles.page}><div className={styles.card}>
    <Link href="/" className={`${styles.logo} store-logo`}><span>one</span><small>posters</small></Link>
    <p className="kicker">Almost there</p><h1>New password.</h1>
    {signedIn === false
      ? <p role="alert" className={styles.message}>This reset link has expired or was already used. <Link href="/auth/reset-password">Request a new one</Link>.</p>
      : <form onSubmit={submit}>
        <label>New password<input type="password" required minLength={MIN_PASSWORD} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" /></label>
        <label>Repeat it<input type="password" required minLength={MIN_PASSWORD} value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" /></label>
        {message && <p role="alert" className={styles.message}>{message}</p>}
        <button className={`blue-button ${styles.button}`} type="submit" disabled={busy || signedIn === null}>{busy ? 'Saving…' : 'Save password'}</button>
      </form>}
  </div></main>
}
