import type Stripe from 'stripe'

/** What a Stripe event means for one order. Refunds carry the payment intent and are resolved to the order by it. */
export type PaymentOutcome =
  | { kind: 'paid' | 'failed'; orderId: string; sessionId: string; paymentIntentId: string | null; amountCents: number | null; currency: string | null }
  | { kind: 'refunded'; paymentIntentId: string }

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
      return charge.refunded && paymentIntentId ? { kind: 'refunded', paymentIntentId } : null
    }
    default:
      return null
  }
}

function fromSession(session: Stripe.Checkout.Session, kind: 'paid' | 'failed'): PaymentOutcome | null {
  const orderId = session.metadata?.order_id ?? session.client_reference_id
  if (!orderId || !UUID.test(orderId)) return null
  return { kind, orderId, sessionId: session.id, paymentIntentId: idOf(session.payment_intent), amountCents: session.amount_total, currency: session.currency }
}
