-- Operational events: failed and rejected orders, upload failures, checkout
-- errors and the anonymous storefront funnel (product viewed -> added to bag
-- -> checkout started -> order placed).
--
-- Apply BEFORE deploying the matching application code:
--   supabase db push            (Supabase CLI, linked project)
--   or paste into Supabase Dashboard -> SQL editor and run.
-- The app keeps working without it: event writes fail quietly and are still
-- logged as JSON lines in the Vercel runtime logs.
--
-- Privacy: no names, emails, addresses or IPs are stored. session_id is a
-- random per-tab id generated in the browser. Rows older than 90 days are
-- pruned by the app.

begin;

create table if not exists public.ops_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  name text not null check (name ~ '^[a-z]+(\.[a-z_]+)+$' and length(name) <= 60),
  level text not null default 'info' check (level in ('info', 'warn', 'error')),
  session_id text check (session_id is null or session_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  path text check (path is null or length(path) <= 200),
  props jsonb not null default '{}'::jsonb check (jsonb_typeof(props) = 'object' and pg_column_size(props) <= 2048)
);

create index if not exists ops_events_created_at_idx on public.ops_events (created_at desc);
create index if not exists ops_events_name_created_at_idx on public.ops_events (name, created_at desc);

-- Written only by route handlers with the service role; staff may read
alter table public.ops_events enable row level security;
revoke all on public.ops_events from anon, authenticated;
grant select on public.ops_events to authenticated;

drop policy if exists ops_events_read on public.ops_events;
create policy ops_events_read on public.ops_events for select to authenticated
  using (public.has_staff_role(array['owner', 'manager', 'support']));

-- Dashboard summary for the last p_days days (1-90), computed in the database
-- so the admin never downloads raw events. Staff with 2FA only.
create or replace function public.ops_summary(p_days integer default 7)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_since timestamptz;
  v_result jsonb;
begin
  if not public.has_staff_role(array['owner', 'manager', 'support']) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  v_since := now() - make_interval(days => least(greatest(coalesce(p_days, 7), 1), 90));

  select jsonb_build_object(
    'since', v_since,
    'counts', coalesce((
      select jsonb_object_agg(name, n) from (
        select name, count(*) as n from public.ops_events where created_at >= v_since group by name
      ) c), '{}'::jsonb),
    'funnel', (
      select jsonb_build_object(
        'viewed',   count(distinct session_id) filter (where name = 'product.viewed'),
        'added',    count(distinct session_id) filter (where name = 'cart.added'),
        'checkout', count(distinct session_id) filter (where name = 'checkout.started'),
        'placed',   count(distinct session_id) filter (where name = 'order.placed'))
      from public.ops_events
      where created_at >= v_since and session_id is not null),
    'daily', coalesce((
      select jsonb_agg(d order by d.day) from (
        select date_trunc('day', created_at)::date as day,
               count(*) filter (where name = 'order.created') as orders,
               count(*) filter (where level = 'error') as errors,
               count(*) filter (where name in ('order.rejected', 'upload.rejected', 'checkout.error')) as rejected
        from public.ops_events where created_at >= v_since group by 1
      ) d), '[]'::jsonb),
    'recent_problems', coalesce((
      select jsonb_agg(p) from (
        select created_at, name, level, path, props
        from public.ops_events
        where created_at >= v_since and level in ('warn', 'error')
        order by created_at desc limit 25
      ) p), '[]'::jsonb)
  ) into v_result;
  return v_result;
end;
$$;

revoke all on function public.ops_summary(integer) from public, anon;
grant execute on function public.ops_summary(integer) to authenticated;

commit;
