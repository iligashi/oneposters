import type Stripe from 'stripe'

/**
 * What a Stripe event means for one order. Refunds carry the payment intent, and
 * the order id when the charge has it, because a refund can arrive before the
 * payment event that would have linked the payment intent to the order.
 */
export type PaymentOutcome =
  | { kind: 'paid' | 'failed'; orderId: string; sessionId: string; paymentIntentId: string | null; amountCents: number | null; currency: string | null }
  | { kind: 'refunded'; paymentIntentId: string; orderId: string | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const idOf = (value: string | { id: string } | null | undefined) => (typeof value === 'string' ? value : value?.id ?? null)

/** Maps the Stripe events this shop acts on to a payment outcome; null for everything else. */
export function toPaymentOutcome(event: Stripe.Event): PaymentOutcome | null {
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object
      // Delayed methods complete first with payment_status 'unpaid'; wait for async_payment_succeeded.
      if (session.payment_status !== 'paid') return null
      return fromSession(session, 'paid')
    }
    case 'checkout.session.async_payment_failed':
    case 'checkout.session.expired':
      return fromSession(event.data.object, 'failed')
    case 'charge.refunded': {
      const charge = event.data.object
      // Only full refunds change the order; partial refunds are handled by staff.
      const paymentIntentId = idOf(charge.payment_intent)
      if (!charge.refunded || !paymentIntentId) return null
      return { kind: 'refunded', paymentIntentId, orderId: orderIdOf(charge.metadata?.order_id) }
    }
    default:
      return null
  }
}

function fromSession(session: Stripe.Checkout.Session, kind: 'paid' | 'failed'): PaymentOutcome | null {
  const orderId = orderIdOf(session.metadata?.order_id ?? session.client_reference_id)
  if (!orderId) return null
  return { kind, orderId, sessionId: session.id, paymentIntentId: idOf(session.payment_intent), amountCents: session.amount_total, currency: session.currency }
}

export function orderIdOf(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value : null
}
