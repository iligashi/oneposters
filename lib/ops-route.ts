import { after } from 'next/server'
import { recordEvent, type OpsEvent } from './ops'

type Body = Record<string, unknown>
type Outcome = Omit<OpsEvent, 'path'> | null
export type Classifier = (status: number, body: Body) => Outcome

const reason = (body: Body) => (typeof body.error === 'string' ? body.error : null)

/** Outcome of POST /api/orders as an ops event. */
export function classifyOrder(status: number, body: Body): Outcome {
  if (status === 201) {
    return { name: 'order.created', props: { total_cents: Number(body.totalCents) || 0, discount_cents: Number(body.discountCents) || 0, shipping_cents: Number(body.shippingCents) || 0 } }
  }
  if (status === 429) return { name: 'order.rejected', level: 'warn', props: { status, reason: 'rate_limited' } }
  if (status >= 500) return { name: 'order.failed', level: 'error', props: { status, reason: reason(body) } }
  return { name: 'order.rejected', level: 'warn', props: { status, reason: reason(body) } }
}

/** Outcome of POST /api/studio/upload as an ops event. */
export function classifyUpload(status: number, body: Body): Outcome {
  if (status === 200) return { name: 'upload.succeeded' }
  if (status === 401) return { name: 'upload.rejected', props: { status, reason: 'signed_out' } }
  if (status >= 500) return { name: 'upload.failed', level: 'error', props: { status, reason: reason(body) } }
  return { name: 'upload.rejected', level: 'warn', props: { status, reason: status === 429 ? 'rate_limited' : reason(body) } }
}

/**
 * Wraps a route handler so its outcome is recorded after the response is sent
 * (next/server `after`), keeping monitoring off the request's critical path.
 */
export function withOutcomeEvent(handler: (request: Request) => Promise<Response>, classify: Classifier) {
  return async (request: Request) => {
    const response = await handler(request)
    const copy = response.clone()
    after(async () => {
      const body = (await copy.json().catch(() => ({}))) as Body
      const event = classify(response.status, body && typeof body === 'object' ? body : {})
      if (event) await recordEvent({ ...event, path: new URL(request.url).pathname })
    })
    return response
  }
}
