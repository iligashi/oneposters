import Stripe from 'stripe'

/**
 * Card payments through Stripe Checkout (hosted page). Enabled when
 * STRIPE_SECRET_KEY is set; without it checkout records an order request and
 * payment is arranged by hand, as before.
 *
 * Card details never reach this app: the customer pays on checkout.stripe.com and
 * Stripe reports the outcome to /api/stripe/webhook.
 */
export function stripeEnabled() {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim())
}

let client: Stripe | null = null
export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY?.trim()
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set')
  client ??= new Stripe(key, { maxNetworkRetries: 2, timeout: 10_000 })
  return client
}

export type CheckoutLine = { title: string; unitPriceCents: number; quantity: number }

export type CheckoutInput = {
  orderId: string
  orderNumber: string
  email: string
  currency: string
  lines: CheckoutLine[]
  shippingCents: number
  discountCents: number
  discountCode?: string | null
  origin: string
}

/**
 * Builds the Checkout Session parameters from the prices the server computed.
 * Pure, so the totals can be tested without calling Stripe.
 */
export function checkoutSessionParams(input: CheckoutInput, couponId?: string): Stripe.Checkout.SessionCreateParams {
  const currency = input.currency.toLowerCase()
  const metadata = { order_id: input.orderId, order_number: input.orderNumber }
  return {
    mode: 'payment',
    customer_email: input.email,
    client_reference_id: input.orderId,
    metadata,
    payment_intent_data: { metadata },
    line_items: [
      ...input.lines.map((line) => ({
        quantity: line.quantity,
        price_data: { currency, unit_amount: line.unitPriceCents, product_data: { name: line.title.slice(0, 250) } },
      })),
      // Delivery as its own line, so Stripe's total equals the order's total_cents
      ...(input.shippingCents > 0
        ? [{ quantity: 1, price_data: { currency, unit_amount: input.shippingCents, product_data: { name: 'Delivery' } } }]
        : []),
    ],
    ...(couponId ? { discounts: [{ coupon: couponId }] } : {}),
    success_url: `${input.origin}/order-confirmation?order=${encodeURIComponent(input.orderNumber)}`,
    cancel_url: `${input.origin}/checkout?payment=cancelled`,
    // Unpaid sessions close after an hour; the webhook then marks the order failed.
    expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
  }
}

/** Creates the hosted Checkout Session for an order created by create_order(). */
export async function createCheckoutSession(input: CheckoutInput): Promise<{ id: string; url: string }> {
  const stripe = getStripe()
  // Promo codes are validated and priced by the server; Stripe gets a one-off coupon
  // for exactly that amount so its total matches the order's total_cents.
  const coupon = input.discountCents > 0
    ? await stripe.coupons.create(
      { amount_off: input.discountCents, currency: input.currency.toLowerCase(), duration: 'once', name: input.discountCode ?? 'Discount', max_redemptions: 1 },
      { idempotencyKey: `coupon:${input.orderId}` })
    : null
  const session = await stripe.checkout.sessions.create(
    checkoutSessionParams(input, coupon?.id),
    { idempotencyKey: `checkout:${input.orderId}` },
  )
  if (!session.url) throw new Error('Stripe returned a session without a URL')
  return { id: session.id, url: session.url }
}
