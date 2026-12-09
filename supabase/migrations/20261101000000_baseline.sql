-- oneposters baseline schema
--
-- The schema as it existed in production before the first tracked migration
-- (20261109120000_security_hardening). It was created by hand in the Supabase
-- dashboard and is reconstructed here from the production catalog (Postgres 17),
-- so that baseline + every later migration rebuilds the database from nothing.
-- CI applies them all to a fresh database on every push (tests/db/).
--
-- Production already has these objects. Do NOT run this file there. If you use the
-- Supabase CLI against production, mark it as applied once:
--   supabase migration repair --status applied 20261101000000
--
-- Row-level security policies on the shop tables are not here: the security
-- hardening migration drops and recreates all of them. The three policies below are
-- on tables that migration does not manage.

begin;

-- Types ---------------------------------------------------------------------------
create type public.design_status as enum ('received', 'approved', 'printing', 'shipped', 'delivered');
create type public.discount_type as enum ('percent', 'fixed', 'free_shipping');
create type public.order_status as enum ('pending', 'paid', 'printing', 'shipped', 'delivered', 'cancelled', 'refunded');
create type public.payment_status as enum ('unpaid', 'paid', 'refunded', 'partially_refunded', 'failed', 'pending');
create type public.post_status as enum ('draft', 'scheduled', 'posted', 'published');
create type public.product_status as enum ('draft', 'published', 'scheduled', 'archived');
create type public.user_role as enum ('owner', 'manager', 'support', 'customer');

-- Tables --------------------------------------------------------------------------
create table public.profiles (
  id uuid not null,
  email text,
  full_name text,
  role public.user_role default 'customer'::public.user_role not null,
  created_at timestamp with time zone default now() not null,
  constraint profiles_pkey PRIMARY KEY (id)
);
create table public.categories (
  id uuid default gen_random_uuid() not null,
  name text not null,
  slug text not null,
  sort_order integer default 0 not null,
  constraint categories_slug_key UNIQUE (slug),
  constraint categories_pkey PRIMARY KEY (id)
);
create table public.products (
  id uuid default gen_random_uuid() not null,
  title text not null,
  slug text not null,
  description text,
  category_id uuid,
  tags text[] default '{}'::text[] not null,
  status public.product_status default 'draft'::public.product_status not null,
  publish_at timestamp with time zone,
  seo_title text,
  seo_description text,
  og_image_url text,
  created_by uuid,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null,
  constraint products_slug_key UNIQUE (slug),
  constraint products_pkey PRIMARY KEY (id)
);
create table public.product_images (
  id uuid default gen_random_uuid() not null,
  product_id uuid not null,
  url text not null,
  alt text,
  sort_order integer default 0 not null,
  constraint product_images_pkey PRIMARY KEY (id)
);
create table public.product_sizes (
  id uuid default gen_random_uuid() not null,
  product_id uuid not null,
  label text not null,
  width_cm numeric not null,
  height_cm numeric not null,
  price_cents integer not null,
  constraint product_sizes_pkey PRIMARY KEY (id)
);
create table public.frame_options (
  id uuid default gen_random_uuid() not null,
  name text not null,
  color text,
  price_cents integer default 0 not null,
  active boolean default true not null,
  constraint frame_options_pkey PRIMARY KEY (id)
);
create table public.paper_options (
  id uuid default gen_random_uuid() not null,
  name text not null,
  price_cents integer default 0 not null,
  active boolean default true not null,
  constraint paper_options_pkey PRIMARY KEY (id)
);
create table public.customers (
  id uuid default gen_random_uuid() not null,
  profile_id uuid,
  email text not null,
  name text,
  phone text,
  notes text,
  tags text[] default '{}'::text[] not null,
  constraint customers_pkey PRIMARY KEY (id)
);
create table public.addresses (
  id uuid default gen_random_uuid() not null,
  customer_id uuid not null,
  line1 text not null,
  line2 text,
  city text not null,
  postal_code text not null,
  country text not null,
  is_default boolean default false not null,
  constraint addresses_pkey PRIMARY KEY (id)
);
create table public.orders (
  id uuid default gen_random_uuid() not null,
  order_number text default ('OP-'::text || upper(substr((gen_random_uuid())::text, 1, 8))) not null,
  customer_id uuid,
  status public.order_status default 'pending'::public.order_status not null,
  payment_status public.payment_status default 'unpaid'::public.payment_status not null,
  subtotal_cents integer default 0 not null,
  shipping_cents integer default 0 not null,
  discount_cents integer default 0 not null,
  tax_cents integer default 0 not null,
  total_cents integer default 0 not null,
  currency text default 'EUR'::text not null,
  shipping_address jsonb,
  tracking_number text,
  stripe_payment_intent_id text,
  stripe_checkout_session_id text,
  notes text,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null,
  discount_code text,
  constraint orders_order_number_key UNIQUE (order_number),
  constraint orders_pkey PRIMARY KEY (id)
);
create table public.studio_designs (
  id uuid default gen_random_uuid() not null,
  customer_id uuid,
  original_image_url text not null,
  settings jsonb default '{}'::jsonb not null,
  size_label text not null,
  frame text,
  paper text,
  mockup_url text,
  low_res_warning boolean default false not null,
  status public.design_status default 'received'::public.design_status not null,
  print_file_url text,
  created_at timestamp with time zone default now() not null,
  order_id uuid,
  constraint studio_designs_pkey PRIMARY KEY (id)
);
create table public.order_items (
  id uuid default gen_random_uuid() not null,
  order_id uuid not null,
  product_id uuid,
  studio_design_id uuid,
  title_snapshot text not null,
  size_label text,
  frame_name text,
  paper_name text,
  unit_price_cents integer not null,
  quantity integer not null,
  constraint order_items_pkey PRIMARY KEY (id),
  constraint order_items_quantity_check CHECK ((quantity > 0))
);
create table public.discounts (
  id uuid default gen_random_uuid() not null,
  code text not null,
  type public.discount_type not null,
  value numeric not null,
  min_order_cents integer default 0 not null,
  usage_limit integer,
  used_count integer default 0 not null,
  starts_at timestamp with time zone,
  ends_at timestamp with time zone,
  active boolean default true not null,
  constraint discounts_code_key UNIQUE (code),
  constraint discounts_pkey PRIMARY KEY (id)
);
create table public.wishlist_items (
  user_id uuid not null,
  product_id uuid not null,
  constraint wishlist_items_pkey PRIMARY KEY (user_id, product_id)
);
create table public.site_content (
  key text not null,
  value jsonb default '{}'::jsonb not null,
  updated_at timestamp with time zone default now() not null,
  constraint site_content_pkey PRIMARY KEY (key)
);
create table public.posts (
  id uuid default gen_random_uuid() not null,
  title text not null,
  slug text not null,
  body text default ''::text not null,
  cover_url text,
  status public.product_status default 'draft'::public.product_status not null,
  publish_at timestamp with time zone,
  author_id uuid,
  created_at timestamp with time zone default now() not null,
  constraint posts_slug_key UNIQUE (slug),
  constraint posts_pkey PRIMARY KEY (id)
);
create table public.social_posts (
  id uuid default gen_random_uuid() not null,
  caption text,
  image_url text,
  scheduled_at timestamp with time zone,
  status public.post_status default 'draft'::public.post_status not null,
  product_id uuid,
  constraint social_posts_pkey PRIMARY KEY (id)
);
create table public.audit_log (
  id uuid default gen_random_uuid() not null,
  actor_id uuid,
  action text not null,
  entity_type text not null,
  entity_id uuid,
  before jsonb,
  after jsonb,
  created_at timestamp with time zone default now() not null,
  constraint audit_log_pkey PRIMARY KEY (id)
);
create table public.payments (
  id uuid default gen_random_uuid() not null,
  order_id uuid not null,
  amount_cents integer not null,
  currency text default 'EUR'::text not null,
  status text not null,
  provider text default 'stripe'::text not null,
  provider_reference text,
  created_at timestamp with time zone default now() not null,
  constraint payments_pkey PRIMARY KEY (id)
);

-- Foreign keys --------------------------------------------------------------------
alter table public.profiles add constraint profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;
alter table public.products add constraint products_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id);
alter table public.products add constraint products_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.profiles(id);
alter table public.product_images add constraint product_images_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE CASCADE;
alter table public.product_sizes add constraint product_sizes_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE CASCADE;
alter table public.customers add constraint customers_profile_id_fkey FOREIGN KEY (profile_id) REFERENCES public.profiles(id) ON DELETE SET NULL;
alter table public.addresses add constraint addresses_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;
alter table public.orders add constraint orders_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;
alter table public.studio_designs add constraint studio_designs_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;
alter table public.studio_designs add constraint studio_designs_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE SET NULL;
alter table public.order_items add constraint order_items_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;
alter table public.order_items add constraint order_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE SET NULL;
alter table public.order_items add constraint order_items_studio_design_id_fkey FOREIGN KEY (studio_design_id) REFERENCES public.studio_designs(id) ON DELETE SET NULL;
alter table public.wishlist_items add constraint wishlist_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE CASCADE;
alter table public.wishlist_items add constraint wishlist_items_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
alter table public.posts add constraint posts_author_id_fkey FOREIGN KEY (author_id) REFERENCES public.profiles(id);
alter table public.social_posts add constraint social_posts_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE SET NULL;
alter table public.audit_log add constraint audit_log_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES public.profiles(id);
alter table public.payments add constraint payments_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;

-- Indexes -------------------------------------------------------------------------
create index audit_entity_idx ON public.audit_log (entity_type, entity_id, created_at DESC);
create index designs_customer_idx ON public.studio_designs (customer_id, created_at DESC);
create index orders_customer_idx ON public.orders (customer_id, created_at DESC);
create index product_images_product_idx ON public.product_images (product_id, sort_order);
create index product_sizes_product_idx ON public.product_sizes (product_id);
create index products_category_idx ON public.products (category_id);
create index products_status_idx ON public.products (status);

-- Functions ---------------------------------------------------------------------------
-- Bodies are kept exactly as in production so scripts/schema-snapshot.mjs --check
-- reports no drift.


-- Creates a profile for every new auth user.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$ begin insert into public.profiles (id,email,full_name) values (new.id,new.email,coalesce(new.raw_user_meta_data ->> 'full_name','')) on conflict (id) do update set email=excluded.email; return new; end; $$;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$ begin new.updated_at = now(); return new; end $$;

-- Legacy role helpers. They do not check two-factor; 20261210120000 fixes that.
create or replace function public.is_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and role in ('owner', 'manager', 'support')
  )
$$;

create or replace function public.has_role(required_role public.user_role)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and role = required_role
  )
$$;

-- Triggers -----------------------------------------------------------------------------
create trigger orders_updated_at before update on public.orders
  for each row execute function public.set_updated_at();
create trigger products_updated_at before update on public.products
  for each row execute function public.set_updated_at();
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Row-level security -------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.categories enable row level security;
alter table public.products enable row level security;
alter table public.product_images enable row level security;
alter table public.product_sizes enable row level security;
alter table public.frame_options enable row level security;
alter table public.paper_options enable row level security;
alter table public.customers enable row level security;
alter table public.addresses enable row level security;
alter table public.orders enable row level security;
alter table public.studio_designs enable row level security;
alter table public.order_items enable row level security;
alter table public.discounts enable row level security;
alter table public.wishlist_items enable row level security;
alter table public.site_content enable row level security;
alter table public.posts enable row level security;
alter table public.social_posts enable row level security;
alter table public.audit_log enable row level security;
alter table public.payments enable row level security;

create policy addresses_self on public.addresses for all
  using (
    exists (select 1 from public.customers c where c.id = addresses.customer_id and c.profile_id = auth.uid())
    or public.is_staff()
  )
  with check (
    exists (select 1 from public.customers c where c.id = addresses.customer_id and c.profile_id = auth.uid())
    or public.is_staff()
  );

create policy wishlist_self on public.wishlist_items for all
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create policy staff_payments on public.payments for all
  using (public.has_role('owner'))
  with check (public.has_role('owner'));

commit;
