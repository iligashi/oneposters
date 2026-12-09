-- Card payments through Stripe Checkout.
--
-- /api/orders creates the order with create_order() as before, then a Stripe
-- Checkout Session, and stores the session id on the order. Stripe reports the
-- outcome to /api/stripe/webhook, which calls record_payment() below.
--
-- record_payment() is the only writer of payment outcomes. It runs as one
-- transaction with the order row locked, so retried or out-of-order webhooks
-- cannot double-count, and it refuses to mark an order paid unless the session id,
-- amount and currency all match what the order was created with.
--
-- Safe to run more than once.

begin;

-- One payment row per provider reference (Stripe payment intent), so a retried
-- webhook cannot insert a second payment.
create unique index if not exists payments_provider_reference_key
  on public.payments (provider, provider_reference)
  where provider_reference is not null;

-- Webhooks look orders up by their Checkout Session.
create index if not exists orders_stripe_checkout_session_idx
  on public.orders (stripe_checkout_session_id)
  where stripe_checkout_session_id is not null;

create or replace function public.record_payment(
  p_order_id uuid,
  p_session_id text,
  p_outcome text,               -- 'paid' | 'failed' | 'refunded'
  p_payment_intent_id text default null,
  p_amount_cents integer default null,
  p_currency text default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
begin
  if p_outcome not in ('paid', 'failed', 'refunded') then
    raise exception 'invalid payment outcome %', p_outcome;
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    return 'unknown_order';
  end if;
  if v_order.stripe_checkout_session_id is distinct from p_session_id then
    return 'session_mismatch';
  end if;

  if p_outcome = 'paid' then
    if v_order.payment_status = 'paid' then
      return 'duplicate';
    end if;
    if p_amount_cents is distinct from v_order.total_cents
       or upper(coalesce(p_currency, '')) <> upper(v_order.currency) then
      return 'amount_mismatch';
    end if;
    update public.orders
    set payment_status = 'paid',
        status = case when status = 'pending' then 'paid'::public.order_status else status end,
        stripe_payment_intent_id = p_payment_intent_id
    where id = p_order_id;
    insert into public.payments (order_id, amount_cents, currency, status, provider, provider_reference)
    values (p_order_id, p_amount_cents, upper(p_currency), 'succeeded', 'stripe', p_payment_intent_id)
    on conflict (provider, provider_reference) where provider_reference is not null do nothing;
    return 'paid';
  end if;

  if p_outcome = 'failed' then
    -- A session that expired or failed never undoes a payment that went through.
    if v_order.payment_status = 'paid' then
      return 'already_paid';
    end if;
    update public.orders set payment_status = 'failed' where id = p_order_id;
    return 'failed';
  end if;

  -- refunded
  if v_order.payment_status <> 'paid' then
    return 'not_paid';
  end if;
  update public.orders
  set payment_status = 'refunded', status = 'refunded'
  where id = p_order_id;
  update public.payments set status = 'refunded'
  where order_id = p_order_id and provider = 'stripe';
  return 'refunded';
end
$$;

revoke all on function public.record_payment(uuid, text, text, text, integer, text) from public, anon, authenticated;
grant execute on function public.record_payment(uuid, text, text, text, integer, text) to service_role;

commit;
