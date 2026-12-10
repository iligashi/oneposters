import Stripe from 'stripe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), update: vi.fn(), orderLookup: vi.fn(), recordEvent: vi.fn(), createCheckoutSession: vi.fn() }))

vi.mock('next/server', async (importOriginal) => ({ ...(await importOriginal<object>()), after: () => {} }))
vi.mock('@/lib/ops', () => ({ recordEvent: mocks.recordEvent }))
vi.mock('@/lib/security', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  rateLimit: async () => ({ ok: true, remaining: 1, retryAfterSeconds: 0 }),
  verifyTurnstile: async () => true,
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: mocks.rpc,
    from: (table: string) => {
      if (table === 'products') {
        const product = { id: '10000000-0000-4000-8000-000000000001', title: 'Harbour', product_sizes: [{ label: 'A4', price_cents: 3200 }] }
        const chain = { eq: () => chain, maybeSingle: async () => ({ data: product, error: null }) }
        return { select: () => chain }
      }
      // orders: link the session (update) or find an order by payment intent (select)
      return {
        update: (values: unknown) => ({ eq: async (_c: string, id: string) => mocks.update(values, id) }),
        select: () => ({ eq: () => ({ maybeSingle: mocks.orderLookup }) }),
      }
    },
  }),
}))
vi.mock('@/lib/stripe', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCheckoutSession: mocks.createCheckoutSession,
}))

import { POST as webhook } from '@/app/api/stripe/webhook/route'
import { POST as placeOrder } from '@/app/api/orders/route'
import { checkoutSessionParams, stripeConfig } from '@/lib/stripe'

const SECRET = 'whsec_test_secret'
const ORDER_ID = '20000000-0000-4000-8000-000000000001'
const signer = new Stripe('sk_test_unused')

function stripeEvent(type: string, object: Record<string, unknown>) {
  return { id: 'evt_1', object: 'event', type, data: { object }, api_version: Stripe.API_VERSION, created: 0, livemode: false, pending_webhooks: 0, request: null }
}

function signed(event: object, secret = SECRET) {
  const payload = JSON.stringify(event)
  const signature = signer.webhooks.generateTestHeaderString({ payload, secret })
  return new Request('http://localhost/api/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': signature }, body: payload })
}

const completed = (overrides: Record<string, unknown> = {}) => stripeEvent('checkout.session.completed', {
  id: 'cs_test_1', object: 'checkout.session', payment_status: 'paid', amount_total: 3690, currency: 'eur',
  payment_intent: 'pi_1', client_reference_id: ORDER_ID, metadata: { order_id: ORDER_ID, order_number: 'OP-ABC123' }, ...overrides,
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_unused')
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', SECRET)
  vi.stubEnv('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'pk_test_unused')
  mocks.rpc.mockResolvedValue({ data: 'paid', error: null })
  mocks.update.mockResolvedValue({ error: null })
})
afterEach(() => vi.unstubAllEnvs())

describe('Stripe webhook', () => {
  it('rejects unsigned and wrongly signed requests before reading them', async () => {
    const unsigned = await webhook(new Request('http://localhost/api/stripe/webhook', { method: 'POST', body: JSON.stringify(completed()) }))
    expect(unsigned.status).toBe(400)
    expect((await webhook(signed(completed(), 'whsec_attacker'))).status).toBe(400)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('is disabled without a webhook secret', async () => {
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', '')
    expect((await webhook(signed(completed()))).status).toBe(503)
  })

  it('records a completed payment with the amount Stripe charged', async () => {
    const res = await webhook(signed(completed()))
    expect(res.status).toBe(200)
    expect(mocks.rpc).toHaveBeenCalledWith('record_payment', {
      p_order_id: ORDER_ID, p_session_id: 'cs_test_1', p_outcome: 'paid', p_payment_intent_id: 'pi_1', p_amount_cents: 3690, p_currency: 'eur',
    })
    expect(mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'payment.succeeded' }))
  })

  it('waits for delayed payment methods to settle', async () => {
    await webhook(signed(completed({ payment_status: 'unpaid' })))
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('marks expired sessions as failed', async () => {
    mocks.rpc.mockResolvedValue({ data: 'failed', error: null })
    await webhook(signed(stripeEvent('checkout.session.expired', { id: 'cs_test_1', object: 'checkout.session', payment_status: 'unpaid', amount_total: 3690, currency: 'eur', payment_intent: null, client_reference_id: ORDER_ID, metadata: { order_id: ORDER_ID } })))
    expect(mocks.rpc).toHaveBeenCalledWith('record_payment', expect.objectContaining({ p_outcome: 'failed' }))
  })

  it('raises an error-level event when the database refuses the payment', async () => {
    mocks.rpc.mockResolvedValue({ data: 'amount_mismatch', error: null })
    expect((await webhook(signed(completed()))).status).toBe(200)
    expect(mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'payment.rejected', level: 'error' }))
  })

  it('asks Stripe to retry when the database is unavailable', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'timeout' } })
    expect((await webhook(signed(completed()))).status).toBe(500)
  })

  it('applies full refunds to the order that holds the payment intent', async () => {
    mocks.orderLookup.mockResolvedValue({ data: { id: ORDER_ID, stripe_checkout_session_id: 'cs_test_1' }, error: null })
    mocks.rpc.mockResolvedValue({ data: 'refunded', error: null })
    await webhook(signed(stripeEvent('charge.refunded', { id: 'ch_1', object: 'charge', refunded: true, payment_intent: 'pi_1', metadata: {} })))
    expect(mocks.rpc).toHaveBeenCalledWith('record_payment', expect.objectContaining({ p_order_id: ORDER_ID, p_session_id: 'cs_test_1', p_outcome: 'refunded' }))
  })

  it('matches a refund that arrives before the payment to its order by the order id', async () => {
    mocks.orderLookup
      .mockResolvedValueOnce({ data: null, error: null }) // payment intent not on any order yet
      .mockResolvedValueOnce({ data: { id: ORDER_ID, stripe_checkout_session_id: 'cs_test_1' }, error: null })
    mocks.rpc.mockResolvedValue({ data: 'refunded', error: null })
    const res = await webhook(signed(stripeEvent('charge.refunded', { id: 'ch_1', object: 'charge', refunded: true, payment_intent: 'pi_1', metadata: { order_id: ORDER_ID } })))
    expect(res.status).toBe(200)
    expect(mocks.rpc).toHaveBeenCalledWith('record_payment', expect.objectContaining({ p_order_id: ORDER_ID, p_session_id: 'cs_test_1', p_outcome: 'refunded', p_payment_intent_id: 'pi_1' }))
    expect(mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'payment.refunded' }))
  })

  it('treats a late payment after a refund as expected, not as an alert', async () => {
    mocks.rpc.mockResolvedValue({ data: 'already_refunded', error: null })
    await webhook(signed(completed()))
    expect(mocks.recordEvent).not.toHaveBeenCalled()
  })

  it('ignores partial refunds and unrelated events', async () => {
    await webhook(signed(stripeEvent('charge.refunded', { id: 'ch_1', object: 'charge', refunded: false, payment_intent: 'pi_1', metadata: {} })))
    await webhook(signed(stripeEvent('customer.created', { id: 'cus_1', object: 'customer' })))
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})

describe('Checkout Session parameters', () => {
  it('charge exactly the order total: items + delivery − discount', () => {
    const params = checkoutSessionParams({
      orderId: ORDER_ID, orderNumber: 'OP-ABC123', email: 'ada@example.com', currency: 'EUR', origin: 'https://shop.test',
      lines: [{ title: 'Harbour · A4', unitPriceCents: 3200, quantity: 2 }], shippingCents: 490, discountCents: 640, discountCode: 'E2E10',
    }, 'coupon_1')
    const lineTotal = params.line_items!.reduce((sum, l) => sum + (l.price_data!.unit_amount as number) * (l.quantity as number), 0)
    expect(lineTotal - 640).toBe(2 * 3200 + 490 - 640)
    expect(params.discounts).toEqual([{ coupon: 'coupon_1' }])
    expect(params.metadata).toEqual({ order_id: ORDER_ID, order_number: 'OP-ABC123' })
    expect(params.success_url).toBe('https://shop.test/order-confirmation?order=OP-ABC123')
  })
})

describe('POST /api/orders with Stripe enabled', () => {
  const request = () => new Request('http://localhost:3000/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', Host: 'localhost:3000' },
    body: JSON.stringify({ email: 'ada@example.com', name: 'Ada', address: '1 Quay', city: 'Prishtina', zip: '10000', delivery: 'standard',
      items: [{ productId: '10000000-0000-4000-8000-000000000001', quantity: 1, size: 'A4', price: 0.01 }] }),
  })

  beforeEach(() => {
    mocks.rpc.mockResolvedValue({ data: { order_id: ORDER_ID, order_number: 'OP-ABC123' }, error: null })
    mocks.createCheckoutSession.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' })
  })

  it('returns the Stripe URL and links the session to the order, at server prices', async () => {
    const res = await placeOrder(request())
    expect(res.status).toBe(201)
    expect((await res.json()).checkoutUrl).toBe('https://checkout.stripe.com/c/pay/cs_test_1')
    expect(mocks.createCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
      orderId: ORDER_ID, lines: [{ title: 'Harbour · A4', unitPriceCents: 3200, quantity: 1 }], shippingCents: 490,
    }))
    expect(mocks.update).toHaveBeenCalledWith({ stripe_checkout_session_id: 'cs_test_1' }, ORDER_ID)
  })

  it('fails closed when Stripe cannot start the payment: the order is cancelled, nothing is promised', async () => {
    mocks.createCheckoutSession.mockRejectedValue(new Error('Stripe is down'))
    const res = await placeOrder(request())
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.error).toMatch(/Nothing was charged/)
    expect(body.orderNumber).toBeUndefined()
    expect(mocks.rpc).toHaveBeenCalledWith('abandon_order', { p_order_id: ORDER_ID })
    expect(mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'payment.start_failed', level: 'error' }))
  })

  it('refuses orders when Stripe is only partly configured', async () => {
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', '')
    const res = await placeOrder(request())
    expect(res.status).toBe(503)
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled()
    expect(mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'payment.misconfigured', level: 'error' }))
  })

  it('records an order request without Stripe when it is not configured at all', async () => {
    for (const key of ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY']) vi.stubEnv(key, '')
    const res = await placeOrder(request())
    expect(res.status).toBe(201)
    expect((await res.json()).checkoutUrl).toBeUndefined()
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled()
  })
})

describe('stripeConfig()', () => {
  const full = { STRIPE_SECRET_KEY: 'sk_test_1', STRIPE_WEBHOOK_SECRET: 'whsec_1', NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_test_1' }

  it('is off with no keys and on with all three in the same mode', () => {
    expect(stripeConfig({})).toEqual({ mode: 'off' })
    expect(stripeConfig(full)).toMatchObject({ mode: 'on', live: false })
    expect(stripeConfig({ ...full, STRIPE_SECRET_KEY: 'sk_live_1', NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_live_1', VERCEL_ENV: 'production' })).toMatchObject({ mode: 'on', live: true })
  })

  it.each([
    [{ STRIPE_SECRET_KEY: 'sk_test_1' }, /missing STRIPE_WEBHOOK_SECRET, NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY/],
    [{ ...full, STRIPE_SECRET_KEY: 'pk_test_1' }, /not a secret or restricted key/],
    [{ ...full, STRIPE_WEBHOOK_SECRET: 'sk_test_1' }, /not a webhook signing secret/],
    [{ ...full, NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_live_1' }, /different modes/],
    [{ ...full, STRIPE_SECRET_KEY: 'sk_live_1', NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_live_1', VERCEL_ENV: 'preview' }, /live keys on a preview deployment/],
  ])('is misconfigured, never half on: %o', (env, problem) => {
    const config = stripeConfig(env)
    expect(config.mode).toBe('misconfigured')
    expect(config.mode === 'misconfigured' && config.problem).toMatch(problem)
  })
})
