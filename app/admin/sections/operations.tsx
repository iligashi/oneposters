'use client'

import { useEffect, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { api, date } from '../admin-api'
import { Status } from '../ui'
import styles from '../admin.module.css'

type Problem = { created_at: string; name: string; level: string; path: string | null; props: Record<string, unknown> }
type Summary = {
  counts: Record<string, number>
  funnel: { viewed: number; added: number; checkout: number; placed: number }
  daily: { day: string; orders: number; errors: number; rejected: number }[]
  recent_problems: Problem[]
}

const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 1000) / 10}%` : '—')

const FAILURES = [
  ['order.failed', 'Failed orders', 'Server or database errors while saving an order'],
  ['order.rejected', 'Rejected orders', 'Invalid details, unavailable items, rate limits'],
  ['checkout.error', 'Checkout errors shown', 'Errors a shopper saw at checkout'],
  ['upload.failed', 'Upload failures', 'Studio uploads the server could not store'],
  ['server.error', 'Server errors', 'Unhandled errors on any page or API route'],
  ['payment.start_failed', 'Card payment not started', 'Stripe was unreachable; the order fell back to arranged payment'],
  ['payment.rejected', 'Payments needing review', 'Stripe reported a payment that did not match its order'],
] as const

/** Funnel and failure monitoring for the last 7 days (public.ops_summary). */
export function Operations() {
  const [data, setData] = useState<Summary | null>(null)
  const [error, setError] = useState('')
  useEffect(() => { api<{ data: Summary }>('ops?days=7').then(r => setData(r.data)).catch(e => setError(e.message)) }, [])

  const f = data?.funnel
  const steps = f ? ([['Viewed a product', f.viewed], ['Added to bag', f.added], ['Started checkout', f.checkout], ['Placed an order', f.placed]] as const) : []

  return <div className={styles.grid} style={{ marginTop: 12 }}>
    <section className={styles.panel} aria-label="Conversion funnel">
      <div className={styles.panelHead}><div><p className={styles.eyebrow}>Last 7 days · sessions</p><h3>Conversion</h3></div>
        {f && <Status>{pct(f.placed, f.viewed)} overall</Status>}</div>
      {error && <p className={styles.error}>{error}</p>}
      {!data && !error && <p className={styles.helper}>Loading…</p>}
      {steps.map(([label, value], i) => <div className={styles.funnelRow} key={label}>
        <span>{label}</span><b>{value}</b>
        <small>{i === 0 ? '' : `${pct(value, steps[i - 1][1])} of previous`}</small>
        <i style={{ width: f && f.viewed ? `${Math.max(2, (value / f.viewed) * 100)}%` : '2%' }} />
      </div>)}
    </section>
    <section className={styles.panel} aria-label="Failures">
      <div className={styles.panelHead}><div><p className={styles.eyebrow}>Last 7 days</p><h3>Failures</h3></div>
        {data && <Status>{data.counts['order.created'] ?? 0} orders saved</Status>}</div>
      {FAILURES.map(([name, label, hint]) => <div className={styles.listRow} key={name}>
        <span className={styles.designMark}><AlertTriangle /></span>
        <div className={styles.grow}><strong>{label}</strong><small>{hint}</small></div>
        <b>{data ? data.counts[name] ?? 0 : '…'}</b>
      </div>)}
      {data && data.recent_problems.length > 0 && <>
        <p className={styles.eyebrow} style={{ marginTop: 22 }}>Most recent</p>
        {data.recent_problems.slice(0, 8).map((p, i) => <div className={styles.listRow} key={`${p.created_at}-${i}`}>
          <div className={styles.grow}><strong>{p.name}</strong><small>{date(p.created_at)} · {String(p.props?.reason ?? p.path ?? '')}</small></div>
          <Status>{p.level}</Status>
        </div>)}
      </>}
    </section>
  </div>
}
