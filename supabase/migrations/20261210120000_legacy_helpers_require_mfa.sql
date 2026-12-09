-- Close the two-factor gap left by the original role helpers, and index the foreign
-- keys that every order and checkout query follows.
--
-- public.is_staff() and public.has_role() predate the security hardening migration
-- and only look at profiles.role. They still guard two policies that migration did
-- not manage:
--   addresses_self  (customer addresses)  -> any staff session, even without 2FA
--   staff_payments  (payment records)     -> an owner session, even without 2FA
-- A staff password alone was therefore enough to read and change those rows through
-- the public API. Both helpers now go through oneposters_staff_role(), which requires
-- an aal2 (password + TOTP) session, and the two policies use has_staff_role() like
-- every other staff policy.
--
-- It also fixes addresses_self for customers: its ownership check read
-- public.customers, which customers cannot see, so they could never see their own
-- addresses. A security-definer helper now answers "is this customer row mine?".
--
-- Safe to run more than once.

begin;

create or replace function public.is_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.oneposters_staff_role() is not null
$$;

-- Staff roles require a two-factor session; 'customer' is a plain profile check.
create or replace function public.has_role(required_role public.user_role)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when required_role::text in ('owner', 'manager', 'support')
      then coalesce(public.oneposters_staff_role() = required_role::text, false)
    else exists (
      select 1 from public.profiles
      where id = (select auth.uid()) and role = required_role
    )
  end
$$;

create or replace function public.is_own_customer(p_customer_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.customers c
    where c.id = p_customer_id and c.profile_id = (select auth.uid())
  )
$$;
-- Policies apply to every role, so anon evaluates it too (always false for them).
grant execute on function public.is_own_customer(uuid) to anon, authenticated, service_role;

drop policy if exists addresses_self on public.addresses;
create policy addresses_self on public.addresses for all
  using (
    public.is_own_customer(customer_id)
    or public.has_staff_role(array['owner', 'manager', 'support'])
  )
  with check (
    public.is_own_customer(customer_id)
    or public.has_staff_role(array['owner', 'manager'])
  );

drop policy if exists staff_payments on public.payments;
create policy staff_payments on public.payments for all
  using (public.has_staff_role(array['owner']))
  with check (public.has_staff_role(array['owner']));

-- Trigger functions are never called directly.
revoke execute on function public.handle_new_user() from public, anon, authenticated;
revoke execute on function public.guard_profile_role() from public, anon, authenticated;
revoke execute on function public.set_updated_at() from public, anon, authenticated;

-- Foreign keys without an index: order detail, checkout customer lookup, cascades.
create index if not exists order_items_order_idx on public.order_items (order_id);
create index if not exists payments_order_idx on public.payments (order_id);
create index if not exists addresses_customer_idx on public.addresses (customer_id);
create index if not exists customers_email_lower_idx on public.customers (lower(email));
create index if not exists customers_profile_idx on public.customers (profile_id);

commit;
