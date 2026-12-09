'use client'

import type { ClientEventName, OpsProps } from './ops'

/**
 * Anonymous storefront funnel tracking. Events are batched and sent to
 * /api/events with a random per-tab session id; no cookies, no personal data.
 * Respects the browser's Do Not Track setting.
 */
type Queued = { name: ClientEventName; sessionId: string; path: string; props: OpsProps }

let queue: Queued[] = []
let timer: ReturnType<typeof setTimeout> | undefined

function sessionId() {
  try {
    let id = sessionStorage.getItem('op_sid')
    if (!id) { id = crypto.randomUUID().replaceAll('-', ''); sessionStorage.setItem('op_sid', id) }
    return id
  } catch {
    return 'nostorage0'
  }
}

function flush() {
  timer = undefined
  if (!queue.length) return
  const events = queue.splice(0, 10)
  fetch('/api/events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events }), keepalive: true }).catch(() => {})
  if (queue.length) timer = setTimeout(flush, 0)
}

export function track(name: ClientEventName, props: OpsProps = {}) {
  if (typeof window === 'undefined' || navigator.doNotTrack === '1') return
  queue.push({ name, sessionId: sessionId(), path: location.pathname, props })
  // Send right away when the order is placed or the page may unload; otherwise batch briefly
  if (name === 'order.placed' || name === 'checkout.error') { flush(); return }
  if (!timer) timer = setTimeout(flush, 1500)
}

if (typeof window !== 'undefined') {
  addEventListener('pagehide', flush)
}
