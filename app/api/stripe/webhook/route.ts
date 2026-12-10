import { NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { recordEvent } from '@/lib/ops'
import { getStripe, stripeConfig } from '@/lib/stripe'
import { orderIdOf, toPaymentOutcome } from '@/lib/stripe-events'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * Stripe webhook: the only way an order becomes paid, failed or refunded.
 *
 * The signature is verified against the raw body with STRIPE_WEBHOOK_SECRET before
 * anything is read. Outcomes are written by record_payment(), which checks the
 * session id, amount and currency against the order and ignores duplicates, so
 * Stripe's retries are harmless. Anything not understood is acknowledged with 200
 * so Stripe does not retry it forever.
 */
export async function POST(request: Request) {
  const config = stripeConfig()
  // 503 makes Stripe retry, so events sent while the config is being fixed are not lost.
  if (config.mode !== 'on') return NextResponse.json({ error: 'Webhooks are not configured' }, { status: 503 })

  const signature = request.headers.get('stripe-signature')
  if (!signature) return NextResponse.json({ error: 'Missing signature' }, { status: 400 })
  const body = await request.text()
  if (body.length > 512 * 1024) return NextResponse.json({ error: 'Payload too large' }, { status: 413 })

  let event: Stripe.Event
  try {
    event = getStripe().webhooks.constructEvent(body, signature, config.webhookSecret)
  } catch {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  const outcome = toPaymentOutcome(event)
  if (!outcome) return NextResponse.json({ received: true })

  const supabase = createAdminClient()
  let args
  if (outcome.kind === 'refunded') {
    // Refunds name a payment intent. It is on the order once the payment was recorded;
    // a refund that overtakes the payment event is matched by the order id instead.
    let order: RefundedOrder | null
    try {
      order = await findRefundedOrder(supabase, outcome.paymentIntentId, outcome.orderId)
    } catch (error) {
      console.error('[oneposters] Could not match a refund to an order:', error instanceof Error ? error.message : error)
      return NextResponse.json({ error: 'Could not record payment' }, { status: 500 })
    }
    if (!order) return NextResponse.json({ received: true }) // not a shop order
    args = { p_order_id: order.id, p_session_id: order.stripe_checkout_session_id, p_outcome: 'refunded', p_payment_intent_id: outcome.paymentIntentId, p_amount_cents: null, p_currency: null }
  } else {
    args = { p_order_id: outcome.orderId, p_session_id: outcome.sessionId, p_outcome: outcome.kind, p_payment_intent_id: outcome.paymentIntentId, p_amount_cents: outcome.amountCents, p_currency: outcome.currency }
  }

  const { data, error } = await supabase.rpc('record_payment', args)
  if (error) {
    // 500 makes Stripe retry later; the write is idempotent.
    console.error('[oneposters] record_payment failed:', error.message)
    return NextResponse.json({ error: 'Could not record payment' }, { status: 500 })
  }

  const result = String(data)
  const props = { order_id: String(args.p_order_id), result, stripe_event: event.type }
  if (result === 'paid') await recordEvent({ name: 'payment.succeeded', path: '/api/stripe/webhook', props })
  else if (result === 'failed') await recordEvent({ name: 'payment.failed', level: 'warn', path: '/api/stripe/webhook', props })
  else if (result === 'refunded') await recordEvent({ name: 'payment.refunded', path: '/api/stripe/webhook', props })
  else if (result !== 'duplicate' && result !== 'already_paid' && result !== 'already_refunded')
    // Session or amount mismatch, unknown order: needs a human.
    await recordEvent({ name: 'payment.rejected', level: 'error', path: '/api/stripe/webhook', props })

  return NextResponse.json({ received: true })
}

type AdminClient = ReturnType<typeof createAdminClient>
type RefundedOrder = { id: string; stripe_checkout_session_id: string | null }

async function findRefundedOrder(supabase: AdminClient, paymentIntentId: string, chargeOrderId: string | null): Promise<RefundedOrder | null> {
  const byIntent = await supabase.from('orders').select('id, stripe_checkout_session_id').eq('stripe_payment_intent_id', paymentIntentId).maybeSingle()
  if (byIntent.error) throw byIntent.error
  if (byIntent.data) return byIntent.data

  // Checkout copies the order id onto the payment intent (payment_intent_data.metadata).
  const orderId = chargeOrderId ?? orderIdOf((await getStripe().paymentIntents.retrieve(paymentIntentId)).metadata?.order_id)
  if (!orderId) return null
  const byId = await supabase.from('orders').select('id, stripe_checkout_session_id').eq('id', orderId).maybeSingle()
  if (byId.error) throw byId.error
  return byId.data
}
