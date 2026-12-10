import Stripe from 'stripe'

/**
 * Card payments through Stripe Checkout (hosted page).
 *
 * Card details never reach this app: the customer pays on checkout.stripe.com and
 * Stripe reports the outcome to /api/stripe/webhook.
 *
 * Configuration is all or nothing. Card payments are on only when the secret key,
 * the webhook secret and the publishable key (which the checkout page reads) are
 * all set and agree on test or live mode. Anything in between is "misconfigured":
 * checkout refuses orders rather than take money it could never mark paid, or
 * show "Pay by card" while quietly recording unpaid requests.
 */
export type StripeConfig =
  | { mode: 'off' }
  | { mode: 'on'; secretKey: string; webhookSecret: string; live: boolean }
  | { mode: 'misconfigured'; problem: string }

type Env = Record<string, string | undefined>

export function stripeConfig(env: Env = process.env): StripeConfig {
  const secretKey = env.STRIPE_SECRET_KEY?.trim() ?? ''
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() ?? ''
  const publishableKey = env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY?.trim() ?? ''
  if (!secretKey && !webhookSecret && !publishableKey) return { mode: 'off' }

  const missing = [
    !secretKey && 'STRIPE_SECRET_KEY',
    !webhookSecret && 'STRIPE_WEBHOOK_SECRET',
    !publishableKey && 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY',
  ].filter(Boolean)
  if (missing.length) return { mode: 'misconfigured', problem: `missing ${missing.join(', ')}` }

  const secret = /^(sk|rk)_(test|live)_/.exec(secretKey)
  const publishable = /^pk_(test|live)_/.exec(publishableKey)
  if (!secret) return { mode: 'misconfigured', problem: 'STRIPE_SECRET_KEY is not a secret or restricted key' }
  if (!publishable) return { mode: 'misconfigured', problem: 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY is not a publishable key' }
  if (!webhookSecret.startsWith('whsec_')) return { mode: 'misconfigured', problem: 'STRIPE_WEBHOOK_SECRET is not a webhook signing secret' }
  if (secret[2] !== publishable[1]) return { mode: 'misconfigured', problem: 'the secret and publishable keys are from different modes (test and live)' }

  const live = secret[2] === 'live'
  // Preview and development deployments must never charge real cards.
  if (live && env.VERCEL_ENV && env.VERCEL_ENV !== 'production') {
    return { mode: 'misconfigured', problem: `live keys on a ${env.VERCEL_ENV} deployment` }
  }
  return { mode: 'on', secretKey, webhookSecret, live }
}

let client: { key: string; stripe: Stripe } | null = null
export function getStripe(): Stripe {
  const config = stripeConfig()
  if (config.mode !== 'on') throw new Error(`Stripe is not available: ${config.mode === 'off' ? 'not configured' : config.problem}`)
  if (client?.key !== config.secretKey) client = { key: config.secretKey, stripe: new Stripe(config.secretKey, { maxNetworkRetries: 2, timeout: 10_000 }) }
  return client.stripe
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
