import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isClientEvent, recordEvent, resetOpsAlerts, sanitizePath, sanitizeProps, sanitizeSessionId } from '@/lib/ops'
import { classifyOrder, classifyUpload } from '@/lib/ops-route'

function deps<T extends object>(overrides: T = {} as T) {
  return {
    insert: vi.fn(async () => ({ error: null })),
    prune: vi.fn(async () => undefined),
    alert: vi.fn(async (_text: string, _event: Record<string, unknown>) => undefined),
    log: vi.fn((_line: string) => {}),
    random: () => 0.5,
    now: () => 1_000_000_000,
    ...overrides,
  }
}

beforeEach(() => resetOpsAlerts())

describe('sanitizing', () => {
  it('keeps short flat values and drops personal or nested fields', () => {
    expect(sanitizeProps({ total_cents: 5890, reason: 'x'.repeat(300), email: 'a@b.c', customer_name: 'Bea', nested: { a: 1 }, ok: true, nan: NaN, 'Bad-Key': 1 }))
      .toEqual({ total_cents: 5890, reason: 'x'.repeat(120), ok: true })
    expect(sanitizeProps('nope')).toEqual({})
    expect(Object.keys(sanitizeProps(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i]))))).toHaveLength(12)
  })

  it('strips query strings from paths and rejects malformed session ids', () => {
    expect(sanitizePath('/checkout?email=a@b.c#x')).toBe('/checkout')
    expect(sanitizePath('https://evil.example/')).toBeNull()
    expect(sanitizeSessionId('abcDEF123_-xyz')).toBe('abcDEF123_-xyz')
    expect(sanitizeSessionId('short')).toBeNull()
    expect(sanitizeSessionId('has spaces in it')).toBeNull()
  })

  it('accepts only known browser events', () => {
    expect(isClientEvent('order.placed')).toBe(true)
    expect(isClientEvent('order.failed')).toBe(false)
    expect(isClientEvent('anything')).toBe(false)
  })
})

describe('recordEvent', () => {
  it('logs a JSON line and stores the sanitized event', async () => {
    const d = deps()
    await recordEvent({ name: 'order.created', sessionId: 'session1234', path: '/api/orders?x=1', props: { total_cents: 100, email: 'a@b.c' } }, d)
    expect(JSON.parse(d.log.mock.calls[0][0])).toMatchObject({ level: 'info', event: 'order.created', path: '/api/orders', total_cents: 100 })
    expect(d.insert).toHaveBeenCalledWith({ name: 'order.created', level: 'info', session_id: 'session1234', path: '/api/orders', props: { total_cents: 100 } })
    expect(d.alert).not.toHaveBeenCalled()
  })

  it('alerts on errors at most once per event name every five minutes', async () => {
    let now = 1_000_000_000
    const d = deps({ now: () => now })
    await recordEvent({ name: 'order.failed', level: 'error', props: { reason: 'db down' } }, d)
    await recordEvent({ name: 'order.failed', level: 'error' }, d)
    await recordEvent({ name: 'upload.failed', level: 'error' }, d)
    expect(d.alert).toHaveBeenCalledTimes(2)
    expect(d.alert.mock.calls[0][0]).toBe('[oneposters] order.failed: db down')
    now += 5 * 60 * 1000
    await recordEvent({ name: 'order.failed', level: 'error' }, d)
    expect(d.alert).toHaveBeenCalledTimes(3)
  })

  it('never throws when storage or alerting fails', async () => {
    const d = deps({ insert: vi.fn(async () => { throw new Error('db down') }), alert: vi.fn(async () => { throw new Error('webhook down') }) })
    await expect(recordEvent({ name: 'order.failed', level: 'error' }, d)).resolves.toBeUndefined()
  })

  it('occasionally prunes events older than 90 days', async () => {
    const d = deps({ random: () => 0.001 })
    await recordEvent({ name: 'cart.added' }, d)
    expect(d.prune).toHaveBeenCalledWith(new Date(1_000_000_000 - 90 * 86_400_000).toISOString())
  })
})

describe('route outcome classification', () => {
  it('classifies order outcomes', () => {
    expect(classifyOrder(201, { totalCents: 5890, discountCents: 0, shippingCents: 490 })).toEqual({ name: 'order.created', props: { total_cents: 5890, discount_cents: 0, shipping_cents: 490 } })
    expect(classifyOrder(400, { error: 'Choose a valid delivery option' })).toMatchObject({ name: 'order.rejected', level: 'warn', props: { reason: 'Choose a valid delivery option' } })
    expect(classifyOrder(429, {})).toMatchObject({ name: 'order.rejected', props: { reason: 'rate_limited' } })
    expect(classifyOrder(500, { error: 'Could not create order request' })).toMatchObject({ name: 'order.failed', level: 'error' })
  })

  it('classifies upload outcomes', () => {
    expect(classifyUpload(200, {})).toEqual({ name: 'upload.succeeded' })
    expect(classifyUpload(401, {})).toMatchObject({ name: 'upload.rejected', props: { reason: 'signed_out' } })
    expect(classifyUpload(400, { error: 'Image must be smaller than 10MB.' })).toMatchObject({ name: 'upload.rejected', level: 'warn' })
    expect(classifyUpload(503, { error: 'Custom uploads are temporarily unavailable.' })).toMatchObject({ name: 'upload.failed', level: 'error' })
  })
})
