-- ============================================================================
-- Migration 0001: Initial schema, strict RLS, Storage bucket, atomic RPC
-- Project: Ankit Rathod Digital Storefront
-- Security model: Deny by default; zero anon access; admin requires
--   membership in public.admins AND MFA assurance level 'aal2' in JWT.
-- ============================================================================

-- 1. Private helper schema (not exposed via PostgREST Data API)
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to authenticated;

-- 2. Admin allowlist (managed exclusively by DB owner / SQL Editor / service_role)
create table if not exists public.admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- 3. Helper to enforce both allowlist membership and MFA aal2 in RLS policies
create or replace function private.is_admin_aal2()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.admins a
    where a.user_id = (select auth.uid())
  )
  and coalesce((select auth.jwt() ->> 'aal'), '') = 'aal2';
$$;

revoke all on function private.is_admin_aal2() from public, anon;
grant execute on function private.is_admin_aal2() to authenticated;

-- 4. Shared updated_at trigger function
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.touch_updated_at() from public, anon, authenticated;

-- 5. Products catalog
create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' and char_length(slug) <= 120),
  name text not null check (char_length(trim(name)) between 1 and 140),
  category text not null check (char_length(trim(category)) between 1 and 80),
  description text not null check (char_length(trim(description)) between 1 and 1000),
  label_text text not null default 'Business pack' check (char_length(trim(label_text)) between 1 and 40),
  price_paise integer not null check (price_paise >= 0 and price_paise <= 100000000),
  currency text not null default 'INR' check (currency = 'INR'),
  color text not null check (color ~ '^#[0-9A-Fa-f]{6}$'),
  text_color text not null check (text_color ~ '^#[0-9A-Fa-f]{6}$'),
  status text not null default 'draft' check (status in ('draft', 'published')),
  is_free boolean generated always as (price_paise = 0) stored,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists products_published_sort_idx
  on public.products (sort_order asc, created_at asc)
  where status = 'published';

drop trigger if exists products_touch_updated_at on public.products;
create trigger products_touch_updated_at
  before update on public.products
  for each row execute function public.touch_updated_at();

-- 6. Product files (private storage metadata, never exposed to public API)
create table if not exists public.product_files (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null unique references public.products(id) on delete cascade,
  storage_path text not null unique check (
    storage_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|zip)$'
  ),
  original_name text not null check (char_length(trim(original_name)) between 1 and 255),
  mime_type text not null check (mime_type in ('application/pdf', 'application/zip', 'application/x-zip-compressed')),
  size_bytes bigint not null check (size_bytes > 0 and size_bytes <= 1073741824),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists product_files_touch_updated_at on public.product_files;
create trigger product_files_touch_updated_at
  before update on public.product_files
  for each row execute function public.touch_updated_at();

-- 7. Orders (server-managed; no client mutations)
create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id) on delete restrict,
  email text not null check (email = lower(trim(email)) and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  razorpay_order_id text not null unique,
  razorpay_payment_id text unique,
  amount_paise integer not null check (amount_paise >= 0),
  currency text not null default 'INR' check (currency = 'INR'),
  status text not null default 'created' check (status in ('created', 'paid', 'failed', 'refunded')),
  created_at timestamptz not null default now(),
  paid_at timestamptz
);

create index if not exists orders_product_id_idx on public.orders (product_id);
create index if not exists orders_email_idx on public.orders (email);
create index if not exists orders_created_at_idx on public.orders (created_at desc);

-- 8. Entitlements (SHA-256 hash of 32-byte random token; raw token never stored)
create table if not exists public.entitlements (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references public.orders(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete restrict,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  max_downloads integer not null default 5 check (max_downloads >= 1 and max_downloads <= 100),
  download_count integer not null default 0 check (download_count >= 0),
  revoked boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists entitlements_product_id_idx on public.entitlements (product_id);

-- 9. Download logs (IP hashed via HMAC-SHA256 on server)
create table if not exists public.download_logs (
  id bigint generated always as identity primary key,
  entitlement_id uuid not null references public.entitlements(id) on delete cascade,
  ip_hash text not null check (char_length(ip_hash) between 16 and 128),
  user_agent text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists download_logs_entitlement_id_idx on public.download_logs (entitlement_id);
create index if not exists download_logs_created_at_idx on public.download_logs (created_at desc);

-- 10. Webhook idempotency events (server-only via service_role)
create table if not exists public.webhook_events (
  id bigint generated always as identity primary key,
  event_id text not null unique,
  type text not null,
  processed_at timestamptz not null default now()
);

-- 11. Newsletter & opt-in subscribers
create table if not exists public.subscribers (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(trim(email)) and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  consented_at timestamptz not null default now(),
  source text not null default 'newsletter' check (source in ('newsletter', 'free_guide', 'checkout')),
  unsubscribed_at timestamptz
);

create index if not exists subscribers_consented_at_idx on public.subscribers (consented_at desc);

-- 12. Append-only admin audit log
create table if not exists public.audit_log (
  id bigint generated always as identity primary key,
  actor uuid references auth.users(id) on delete set null,
  action text not null check (char_length(trim(action)) between 1 and 80),
  entity text not null check (char_length(trim(entity)) between 1 and 80),
  entity_id text not null check (char_length(trim(entity_id)) between 1 and 140),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists audit_log_actor_idx on public.audit_log (actor);
create index if not exists audit_log_created_at_idx on public.audit_log (created_at desc);

-- ============================================================================
-- Enable Row-Level Security on EVERY table (deny by default)
-- ============================================================================
alter table public.admins enable row level security;
alter table public.products enable row level security;
alter table public.product_files enable row level security;
alter table public.orders enable row level security;
alter table public.entitlements enable row level security;
alter table public.download_logs enable row level security;
alter table public.webhook_events enable row level security;
alter table public.subscribers enable row level security;
alter table public.audit_log enable row level security;

-- Revoke all anonymous and default public privileges across all tables
revoke all on public.admins from public, anon, authenticated;
revoke all on public.products from public, anon, authenticated;
revoke all on public.product_files from public, anon, authenticated;
revoke all on public.orders from public, anon, authenticated;
revoke all on public.entitlements from public, anon, authenticated;
revoke all on public.download_logs from public, anon, authenticated;
revoke all on public.webhook_events from public, anon, authenticated;
revoke all on public.subscribers from public, anon, authenticated;
revoke all on public.audit_log from public, anon, authenticated;

-- Grant minimal table privileges to authenticated (still gated by RLS is_admin_aal2)
grant select on public.admins to authenticated;
grant select, insert, update, delete on public.products to authenticated;
grant select, insert, update, delete on public.product_files to authenticated;
grant select on public.orders to authenticated;
grant select on public.entitlements to authenticated;
grant select on public.download_logs to authenticated;
grant select on public.subscribers to authenticated;
grant select, insert on public.audit_log to authenticated;

-- Note: service_role retains full access on all tables for serverless API routes.
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

-- RLS Policies (admin with MFA aal2 only; zero policies for anon)
create policy admins_select_admin_aal2
  on public.admins for select
  to authenticated
  using ((select private.is_admin_aal2()));

create policy products_select_admin_aal2
  on public.products for select
  to authenticated
  using ((select private.is_admin_aal2()));

create policy products_insert_admin_aal2
  on public.products for insert
  to authenticated
  with check ((select private.is_admin_aal2()));

create policy products_update_admin_aal2
  on public.products for update
  to authenticated
  using ((select private.is_admin_aal2()))
  with check ((select private.is_admin_aal2()));

create policy products_delete_admin_aal2
  on public.products for delete
  to authenticated
  using ((select private.is_admin_aal2()));

create policy product_files_select_admin_aal2
  on public.product_files for select
  to authenticated
  using ((select private.is_admin_aal2()));

create policy product_files_insert_admin_aal2
  on public.product_files for insert
  to authenticated
  with check ((select private.is_admin_aal2()));

create policy product_files_update_admin_aal2
  on public.product_files for update
  to authenticated
  using ((select private.is_admin_aal2()))
  with check ((select private.is_admin_aal2()));

create policy product_files_delete_admin_aal2
  on public.product_files for delete
  to authenticated
  using ((select private.is_admin_aal2()));

create policy orders_select_admin_aal2
  on public.orders for select
  to authenticated
  using ((select private.is_admin_aal2()));

create policy entitlements_select_admin_aal2
  on public.entitlements for select
  to authenticated
  using ((select private.is_admin_aal2()));

create policy download_logs_select_admin_aal2
  on public.download_logs for select
  to authenticated
  using ((select private.is_admin_aal2()));

create policy subscribers_select_admin_aal2
  on public.subscribers for select
  to authenticated
  using ((select private.is_admin_aal2()));

create policy audit_log_select_admin_aal2
  on public.audit_log for select
  to authenticated
  using ((select private.is_admin_aal2()));

create policy audit_log_insert_admin_aal2
  on public.audit_log for insert
  to authenticated
  with check ((select private.is_admin_aal2()) and actor = (select auth.uid()));

-- ============================================================================
-- Private Storage Bucket ("product-files") + Strict MFA Admin Policies
-- ============================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'product-files',
  'product-files',
  false,
  104857600,
  array['application/pdf', 'application/zip', 'application/x-zip-compressed']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists product_files_storage_select_aal2 on storage.objects;
create policy product_files_storage_select_aal2
  on storage.objects for select
  to authenticated
  using (bucket_id = 'product-files' and (select private.is_admin_aal2()));

drop policy if exists product_files_storage_insert_aal2 on storage.objects;
create policy product_files_storage_insert_aal2
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'product-files' and (select private.is_admin_aal2()));

drop policy if exists product_files_storage_update_aal2 on storage.objects;
create policy product_files_storage_update_aal2
  on storage.objects for update
  to authenticated
  using (bucket_id = 'product-files' and (select private.is_admin_aal2()))
  with check (bucket_id = 'product-files' and (select private.is_admin_aal2()));

drop policy if exists product_files_storage_delete_aal2 on storage.objects;
create policy product_files_storage_delete_aal2
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'product-files' and (select private.is_admin_aal2()));

-- ============================================================================
-- Atomic Download Claim Function (callable ONLY by service_role)
-- Prevents TOCTOU races on max_downloads and verifies paid/published/unrevoked.
-- ============================================================================
create or replace function public.claim_download_token(
  p_token_hash text,
  p_ip_hash text,
  p_user_agent text
)
returns table (
  entitlement_id uuid,
  storage_path text,
  mime_type text,
  original_name text,
  product_slug text,
  product_name text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_entitlement_id uuid;
  v_storage_path text;
  v_mime_type text;
  v_original_name text;
  v_product_slug text;
  v_product_name text;
begin
  update public.entitlements as e
     set download_count = e.download_count + 1
    from public.orders as o,
         public.products as p,
         public.product_files as pf
   where e.token_hash = p_token_hash
     and o.id = e.order_id
     and o.status = 'paid'
     and p.id = e.product_id
     and p.status = 'published'
     and pf.product_id = p.id
     and e.revoked = false
     and e.expires_at > now()
     and e.download_count < e.max_downloads
  returning e.id, pf.storage_path, pf.mime_type, pf.original_name, p.slug, p.name
    into v_entitlement_id, v_storage_path, v_mime_type, v_original_name, v_product_slug, v_product_name;

  if v_entitlement_id is null then
    return;
  end if;

  insert into public.download_logs (entitlement_id, ip_hash, user_agent)
  values (v_entitlement_id, p_ip_hash, left(coalesce(p_user_agent, ''), 255));

  entitlement_id := v_entitlement_id;
  storage_path := v_storage_path;
  mime_type := v_mime_type;
  original_name := v_original_name;
  product_slug := v_product_slug;
  product_name := v_product_name;
  return next;
end;
$$;

revoke all on function public.claim_download_token(text, text, text) from public, anon, authenticated;
grant execute on function public.claim_download_token(text, text, text) to service_role;
