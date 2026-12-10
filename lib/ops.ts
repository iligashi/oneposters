/**
 * Operational events: what failed, what was rejected and how far shoppers get.
 *
 * Every event is written as one JSON line to the runtime logs (searchable in
 * Vercel) and stored in public.ops_events for the admin overview. Error-level
 * events are also posted to ERROR_WEBHOOK_URL, at most once per event name
 * every five minutes per server instance. Recording never throws: monitoring
 * must not break a checkout.
 *
 * Events carry no personal data: no names, emails, addresses or IPs.
 */

export const CLIENT_EVENTS = ['product.viewed', 'cart.added', 'checkout.started', 'checkout.step', 'checkout.error', 'order.placed'] as const
export const SERVER_EVENTS = ['order.created', 'order.rejected', 'order.failed', 'upload.succeeded', 'upload.rejected', 'upload.failed', 'server.error',
  'payment.start_failed', 'payment.misconfigured', 'payment.succeeded', 'payment.failed', 'payment.refunded', 'payment.rejected'] as const

export type ClientEventName = (typeof CLIENT_EVENTS)[number]
export type OpsEventName = ClientEventName | (typeof SERVER_EVENTS)[number]
export type OpsLevel = 'info' | 'warn' | 'error'
export type OpsProps = Record<string, string | number | boolean | null>
export type OpsEvent = { name: OpsEventName; level?: OpsLevel; sessionId?: string | null; path?: string | null; props?: OpsProps }

const MAX_PROPS = 12
const MAX_STRING = 120
const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/
const PROP_KEY = /^[a-z][a-z0-9_]{0,39}$/
const PERSONAL_KEY = /email|name|address|phone|zip|city|ip|token|password/i

export function isClientEvent(name: unknown): name is ClientEventName {
  return typeof name === 'string' && (CLIENT_EVENTS as readonly string[]).includes(name)
}

/** Keeps short, flat, non-personal values only. */
export function sanitizeProps(input: unknown): OpsProps {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out: OpsProps = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_PROPS) break
    if (!PROP_KEY.test(key) || PERSONAL_KEY.test(key)) continue
    if (typeof value === 'string') out[key] = value.slice(0, MAX_STRING)
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
    else if (typeof value === 'boolean' || value === null) out[key] = value
  }
  return out
}

export function sanitizeSessionId(value: unknown) {
  return typeof value === 'string' && SESSION_ID.test(value) ? value : null
}

/** Path without query string or fragment, which can hold personal data. */
export function sanitizePath(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('/')) return null
  return value.split(/[?#]/)[0].slice(0, 200)
}

type Deps = {
  insert: (row: Record<string, unknown>) => Promise<{ error: { message: string } | null }>
  prune: (before: string) => Promise<unknown>
  alert: (text: string, event: Record<string, unknown>) => Promise<unknown>
  log: (line: string) => void
  random: () => number
  now: () => number
}

const lastAlert = new Map<string, number>()
const ALERT_INTERVAL_MS = 5 * 60 * 1000
const RETENTION_DAYS = 90

async function defaultDeps(): Promise<Deps> {
  const { createAdminClient } = await import('./supabase/admin')
  const client = () => createAdminClient()
  return {
    insert: async (row) => client().from('ops_events').insert(row),
    prune: async (before) => client().from('ops_events').delete().lt('created_at', before),
    alert: async (text, event) => {
      const webhook = process.env.ERROR_WEBHOOK_URL
      if (!webhook) return
      await fetch(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, ...event }), signal: AbortSignal.timeout(3000) })
    },
    log: (line) => console.log(line),
    random: Math.random,
    now: Date.now,
  }
}

export async function recordEvent(event: OpsEvent, deps?: Deps) {
  const level = event.level ?? 'info'
  const props = sanitizeProps(event.props)
  const path = sanitizePath(event.path)
  const line = { level, service: 'oneposters', event: event.name, path, ...props, environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV, time: new Date().toISOString() }
  try {
    const d = deps ?? (await defaultDeps())
    d.log(JSON.stringify(line))
    const { error } = await d.insert({ name: event.name, level, session_id: sanitizeSessionId(event.sessionId), path, props })
    if (error) d.log(JSON.stringify({ level: 'warn', service: 'oneposters', event: 'ops.write_failed', message: error.message }))

    if (level === 'error') {
      const last = lastAlert.get(event.name) ?? 0
      if (d.now() - last >= ALERT_INTERVAL_MS) {
        lastAlert.set(event.name, d.now())
        await d.alert(`[oneposters] ${event.name}${props.reason ? `: ${props.reason}` : ''}`, line)
      }
    }
    if (d.random() < 0.01) await d.prune(new Date(d.now() - RETENTION_DAYS * 86_400_000).toISOString())
  } catch (error) {
    console.error('[oneposters] Recording an ops event failed:', error instanceof Error ? error.message : error)
  }
}

/** For tests: forget alert throttling state. */
export function resetOpsAlerts() {
  lastAlert.clear()
}
