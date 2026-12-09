import { NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { recordEvent } from '@/lib/ops'
import { getStripe } from '@/lib/stripe'
import { toPaymentOutcome } from '@/lib/stripe-events'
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
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim()
  if (!secret) return NextResponse.json({ error: 'Webhooks are not configured' }, { status: 503 })

  const signature = request.headers.get('stripe-signature')
  if (!signature) return NextResponse.json({ error: 'Missing signature' }, { status: 400 })
  const body = await request.text()
  if (body.length > 512 * 1024) return NextResponse.json({ error: 'Payload too large' }, { status: 413 })

  let event: Stripe.Event
  try {
    event = getStripe().webhooks.constructEvent(body, signature, secret)
  } catch {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  const outcome = toPaymentOutcome(event)
  if (!outcome) return NextResponse.json({ received: true })

  const supabase = createAdminClient()
  let args
  if (outcome.kind === 'refunded') {
    const { data: order, error: lookupError } = await supabase.from('orders')
      .select('id, stripe_checkout_session_id').eq('stripe_payment_intent_id', outcome.paymentIntentId).maybeSingle()
    if (lookupError) return NextResponse.json({ error: 'Could not record payment' }, { status: 500 })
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
  else if (result !== 'duplicate' && result !== 'already_paid')
    // Session or amount mismatch, unknown order: needs a human.
    await recordEvent({ name: 'payment.rejected', level: 'error', path: '/api/stripe/webhook', props })

  return NextResponse.json({ received: true })
}
