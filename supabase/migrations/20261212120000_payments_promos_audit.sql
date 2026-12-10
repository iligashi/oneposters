-- Payment, promo, audit and customer integrity.
--
--   1. Customers: one record per email, enforced by the database. Emails are
--      stored trimmed and lower-cased (a trigger normalises every write), and a
--      unique constraint replaces the advisory lock as the guarantee.
--   2. Promo codes: an order remembers which discount it reserved. When the
--      order's payment fails or the order is cancelled, the reservation is
--      released (used_count goes back down) exactly once; if a released order
--      is paid after all, the reservation is taken again.
--   3. record_payment(): Stripe does not deliver events in order. A refund can
--      arrive before the payment it refunds; a late "paid" must not undo a
--      refund. Refunds are now recorded whatever the order's state, and a paid
--      event after a refund only records the payment row.
--   4. abandon_order(): cancels an unpaid order whose card payment could not be
--      started, so the checkout fails closed and releases its promo code.
--   5. Audit log: written by triggers in the same transaction as the change, so
--      an admin mutation and its audit entry commit or roll back together, and
--      no API caller can write (or forge) audit entries any more.
--
-- Safe to run more than once.

begin;

-- 1. Customers: unique, normalised email ----------------------------------------

create or replace function public.normalize_customer_email()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.email := lower(btrim(new.email));
  return new;
end
$$;

drop trigger if exists customers_normalize_email on public.customers;
create trigger customers_normalize_email
  before insert or update of email on public.customers
  for each row execute function public.normalize_customer_email();

do $$
declare
  v_duplicates integer;
begin
  select count(*) into v_duplicates from (
    select lower(btrim(email)) from public.customers group by 1 having count(*) > 1
  ) d;
  if v_duplicates > 0 then
    raise exception 'customers has % email(s) used by more than one record; merge them before applying this migration', v_duplicates;
  end if;
end
$$;

update public.customers set email = lower(btrim(email)) where email <> lower(btrim(email));

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'customers_email_key') then
    alter table public.customers add constraint customers_email_key unique (email);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'customers_email_normalized') then
    alter table public.customers add constraint customers_email_normalized check (email = lower(btrim(email)) and email <> '');
  end if;
end
$$;

-- The unique constraint's index serves lookups now.
drop index if exists public.customers_email_lower_idx;

-- 2. Promo reservations ----------------------------------------------------------

alter table public.orders add column if not exists discount_id uuid;
alter table public.orders add column if not exists discount_released_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_discount_id_fkey') then
    alter table public.orders add constraint orders_discount_id_fkey
      foreign key (discount_id) references public.discounts (id) on delete set null;
  end if;
end
$$;

-- Orders placed before this migration only stored the code.
update public.orders o set discount_id = d.id
from public.discounts d
where o.discount_id is null and o.discount_code is not null and d.code = o.discount_code;

create index if not exists orders_discount_idx on public.orders (discount_id) where discount_id is not null;

-- Releases or re-takes the order's promo reservation as its state changes. Runs for
-- every writer (webhook, abandon_order, staff), so no code path can forget it.
create or replace function public.track_discount_reservation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.discount_id is null then
    return new;
  end if;

  if new.discount_released_at is null
     and (new.payment_status = 'failed' or new.status = 'cancelled')
     and new.payment_status not in ('paid', 'refunded', 'partially_refunded') then
    update public.discounts set used_count = greatest(used_count - 1, 0) where id = new.discount_id;
    new.discount_released_at := now();
  elsif new.discount_released_at is not null and new.payment_status = 'paid' then
    -- Paid after all: the customer got the discount, so it counts again. No limit
    -- check, because the money has already been taken.
    update public.discounts set used_count = used_count + 1 where id = new.discount_id;
    new.discount_released_at := null;
  end if;
  return new;
end
$$;

drop trigger if exists orders_discount_reservation on public.orders;
create trigger orders_discount_reservation
  before update of payment_status, status on public.orders
  for each row execute function public.track_discount_reservation();

create or replace function public.create_order(
  p_customer jsonb,
  p_order jsonb,
  p_items jsonb,
  p_designs jsonb default '[]'::jsonb,
  p_discount_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(btrim(p_customer ->> 'email'));
  v_name text := nullif(btrim(p_customer ->> 'name'), '');
  v_customer_id public.customers.id%type;
  v_order_id public.orders.id%type;
  v_order_number public.orders.order_number%type;
  v_discount public.discounts%rowtype;
begin
  if v_email is null or v_email = '' then
    raise exception 'customer_email_required';
  end if;
  if jsonb_array_length(coalesce(p_items, '[]'::jsonb)) = 0 then
    raise exception 'order_has_no_items';
  end if;

  if p_discount_id is not null then
    select * into v_discount from public.discounts where id::text = p_discount_id for update;
    if not found or not coalesce(v_discount.active, false) then
      raise exception 'discount_invalid';
    end if;
    if v_discount.usage_limit is not null and v_discount.used_count >= v_discount.usage_limit then
      raise exception 'discount_exhausted';
    end if;
    update public.discounts set used_count = used_count + 1 where id = v_discount.id;
  end if;

  -- One customer per email (customers_email_key). An existing customer's name is
  -- never overwritten by a guest checkout; it is only filled in when it was empty.
  insert into public.customers (email, name)
  values (v_email, v_name)
  on conflict (email) do update
    set name = coalesce(nullif(btrim(public.customers.name), ''), excluded.name)
  returning id into v_customer_id;

  insert into public.orders (
    order_number, customer_id, status, payment_status, subtotal_cents, shipping_cents,
    discount_cents, tax_cents, total_cents, currency, shipping_address, discount_code, discount_id)
  select r.order_number, v_customer_id, r.status, r.payment_status, r.subtotal_cents, r.shipping_cents,
    r.discount_cents, r.tax_cents, r.total_cents, r.currency, r.shipping_address, r.discount_code, v_discount.id
  from jsonb_populate_record(null::public.orders, p_order) r
  returning id, order_number into v_order_id, v_order_number;

  insert into public.order_items (
    order_id, product_id, title_snapshot, size_label, frame_name, paper_name, unit_price_cents, quantity)
  select v_order_id, r.product_id, r.title_snapshot, r.size_label, r.frame_name, r.paper_name,
    r.unit_price_cents, r.quantity
  from jsonb_populate_recordset(null::public.order_items, p_items) r;

  insert into public.studio_designs (
    customer_id, order_id, original_image_url, settings, size_label, frame, paper, status)
  select v_customer_id, v_order_id, r.original_image_url, r.settings, r.size_label, r.frame, r.paper,
    coalesce(r.status, 'received')
  from jsonb_populate_recordset(null::public.studio_designs, coalesce(p_designs, '[]'::jsonb)) r;

  return jsonb_build_object('order_id', v_order_id, 'order_number', v_order_number);
end
$$;

revoke all on function public.create_order(jsonb, jsonb, jsonb, jsonb, text) from public, anon, authenticated;
grant execute on function public.create_order(jsonb, jsonb, jsonb, jsonb, text) to service_role;

-- 3. Out-of-order Stripe events --------------------------------------------------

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
  if p_session_id is null or v_order.stripe_checkout_session_id is distinct from p_session_id then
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
    if v_order.payment_status in ('refunded', 'partially_refunded') then
      -- The refund arrived first. Keep the payment on record, but never mark a
      -- refunded order paid again.
      update public.orders set stripe_payment_intent_id = coalesce(stripe_payment_intent_id, p_payment_intent_id)
      where id = p_order_id;
      insert into public.payments (order_id, amount_cents, currency, status, provider, provider_reference)
      values (p_order_id, p_amount_cents, upper(p_currency), 'refunded', 'stripe', p_payment_intent_id)
      on conflict (provider, provider_reference) where provider_reference is not null do nothing;
      return 'already_refunded';
    end if;
    update public.orders
    set payment_status = 'paid',
        status = case when status in ('pending', 'cancelled') then 'paid'::public.order_status else status end,
        stripe_payment_intent_id = p_payment_intent_id
    where id = p_order_id;
    insert into public.payments (order_id, amount_cents, currency, status, provider, provider_reference)
    values (p_order_id, p_amount_cents, upper(p_currency), 'succeeded', 'stripe', p_payment_intent_id)
    on conflict (provider, provider_reference) where provider_reference is not null do nothing;
    return 'paid';
  end if;

  if p_outcome = 'failed' then
    -- A session that expired or failed never undoes a payment or a refund.
    if v_order.payment_status in ('paid', 'refunded', 'partially_refunded') then
      return 'already_paid';
    end if;
    if v_order.payment_status = 'failed' then
      return 'duplicate';
    end if;
    update public.orders set payment_status = 'failed' where id = p_order_id;
    return 'failed';
  end if;

  -- refunded: recorded whatever arrived before it, so a refund is never lost.
  if v_order.payment_status = 'refunded' then
    return 'duplicate';
  end if;
  update public.orders
  set payment_status = 'refunded',
      status = 'refunded',
      stripe_payment_intent_id = coalesce(stripe_payment_intent_id, p_payment_intent_id)
  where id = p_order_id;
  update public.payments set status = 'refunded'
  where order_id = p_order_id and provider = 'stripe';
  return 'refunded';
end
$$;

revoke all on function public.record_payment(uuid, text, text, text, integer, text) from public, anon, authenticated;
grant execute on function public.record_payment(uuid, text, text, text, integer, text) to service_role;

-- 4. Fail closed when card payment cannot start ----------------------------------

create or replace function public.abandon_order(p_order_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    return 'unknown_order';
  end if;
  if v_order.payment_status not in ('pending', 'unpaid') then
    return 'not_pending';
  end if;
  update public.orders set payment_status = 'failed', status = 'cancelled' where id = p_order_id;
  return 'abandoned';
end
$$;

revoke all on function public.abandon_order(uuid) from public, anon, authenticated;
grant execute on function public.abandon_order(uuid) to service_role;

-- 5. Audit log written by triggers -----------------------------------------------

-- Entity types keep the admin resource names the log already uses.
create or replace function public.audit_row_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row jsonb := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  v_id uuid;
begin
  if (v_row ->> 'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    v_id := (v_row ->> 'id')::uuid;
  end if;
  insert into public.audit_log (actor_id, action, entity_type, entity_id, before, after)
  values (
    auth.uid(),  -- null for the service role: Stripe webhooks, checkout
    lower(tg_op),
    tg_argv[0],
    v_id,
    case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end,
    case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end);
  return null;
end
$$;

revoke all on function public.audit_row_change() from public, anon, authenticated;

do $$
declare
  v_table record;
begin
  for v_table in
    select * from (values
      ('products', 'products'), ('product_sizes', 'product_sizes'), ('product_images', 'product_images'),
      ('frame_options', 'frame_options'), ('paper_options', 'paper_options'), ('categories', 'categories'),
      ('discounts', 'discounts'), ('posts', 'posts'), ('social_posts', 'social_posts'),
      ('site_content', 'site_content')
    ) t (tbl, entity)
  loop
    execute format('drop trigger if exists audit_changes on public.%I', v_table.tbl);
    execute format('create trigger audit_changes after insert or update or delete on public.%I
      for each row execute function public.audit_row_change(%L)', v_table.tbl, v_table.entity);
  end loop;
end
$$;

-- Created by checkout (service role); staff changes are what matter.
drop trigger if exists audit_changes on public.studio_designs;
create trigger audit_changes after update or delete on public.studio_designs
  for each row execute function public.audit_row_change('designs');

-- Checkout touches a returning customer's row on every order; log real changes only.
drop trigger if exists audit_changes on public.customers;
create trigger audit_changes after update on public.customers
  for each row when (old.* is distinct from new.*)
  execute function public.audit_row_change('customers');
drop trigger if exists audit_deletes on public.customers;
create trigger audit_deletes after delete on public.customers
  for each row execute function public.audit_row_change('customers');

-- Fulfilment and payment changes, not bookkeeping such as linking a Stripe session.
drop trigger if exists audit_changes on public.orders;
create trigger audit_changes after update on public.orders
  for each row
  when (old.status is distinct from new.status
     or old.payment_status is distinct from new.payment_status
     or old.tracking_number is distinct from new.tracking_number
     or old.notes is distinct from new.notes)
  execute function public.audit_row_change('orders');

drop trigger if exists audit_role_changes on public.profiles;
create trigger audit_role_changes after update on public.profiles
  for each row when (old.role is distinct from new.role)
  execute function public.audit_row_change('staff');

-- Only the triggers write the log now.
drop policy if exists audit_log_append on public.audit_log;
revoke insert on public.audit_log from anon, authenticated;

commit;
