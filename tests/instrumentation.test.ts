import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const recordEvent = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ops', () => ({ recordEvent }))

import { onRequestError, redactMessage } from '@/instrumentation'

const request = { path: '/api/orders?email=a@b.c', method: 'POST', headers: {} }
const context = { routerKind: 'App Router', routePath: '/api/orders', routeType: 'route', renderSource: undefined, revalidateReason: undefined, renderType: undefined } as never

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.unstubAllEnvs())

describe('onRequestError', () => {
  it('records unhandled errors as server.error events that outlive the log window', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    await onRequestError(Object.assign(new Error('db timeout'), { digest: 'abc123' }), request, context)
    expect(recordEvent).toHaveBeenCalledWith({
      name: 'server.error',
      level: 'error',
      path: '/api/orders?email=a@b.c', // recordEvent strips the query string before storing
      props: { message: 'db timeout', digest: 'abc123', method: 'POST', route: '/api/orders', route_type: 'route' },
    })
    expect(JSON.stringify(recordEvent.mock.calls)).not.toContain('at ') // stack stays in the logs
  })

  it('only logs on the edge runtime', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'edge')
    await onRequestError(new Error('boom'), request, context)
    expect(recordEvent).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"event":"server.error"'))
  })

  it('redacts emails and phone-like numbers from stored messages', () => {
    expect(redactMessage('Key (email)=(ada@example.com) already exists; call +383 44 123 456'))
      .toBe('Key (email)=([email]) already exists; call [number]')
  })
})
