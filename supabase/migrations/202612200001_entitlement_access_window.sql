-- ============================================================================
-- Migration 0007: 7-Day Entitlement Access Window & Authorized Download Claim
-- Non-destructive & idempotent:
--   1. Adds paid_at, payment_reference, and entitlement_status to public.entitlements
--   2. Backfills existing records from public.orders without touching history
--   3. Adds indexes for entitlement status & expiry lookups
--   4. Hardens claim_download_token and adds claim_download_entitlement (service_role only)
-- ============================================================================

alter table public.entitlements
  add column if not exists paid_at timestamptz,
  add column if not exists payment_reference text,
  add column if not exists entitlement_status text not null default 'active';

alter table public.entitlements
  drop constraint if exists entitlements_entitlement_status_check;

alter table public.entitlements
  add constraint entitlements_entitlement_status_check
  check (entitlement_status in ('active', 'expired', 'revoked'));

-- Backfill existing entitlements from their linked orders without losing any records
update public.entitlements as e
   set paid_at = coalesce(e.paid_at, o.paid_at, e.created_at),
       payment_reference = coalesce(e.payment_reference, o.cashfree_payment_id, o.cashfree_order_id),
       entitlement_status = case
         when e.revoked = true then 'revoked'
         when e.expires_at <= now() then 'expired'
         else 'active'
       end
  from public.orders as o
 where o.id = e.order_id;

create index if not exists entitlements_status_expires_idx
  on public.entitlements (entitlement_status, expires_at);

create index if not exists entitlements_product_status_idx
  on public.entitlements (product_id, entitlement_status);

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
     and p.status in ('published', 'archived')
     and pf.product_id = p.id
     and e.revoked = false
     and e.entitlement_status = 'active'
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

create or replace function public.claim_download_entitlement(
  p_entitlement_id uuid,
  p_product_id uuid,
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
   where e.id = p_entitlement_id
     and e.product_id = p_product_id
     and o.id = e.order_id
     and o.status = 'paid'
     and p.id = e.product_id
     and p.status in ('published', 'archived')
     and pf.product_id = p.id
     and e.revoked = false
     and e.entitlement_status = 'active'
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

revoke all on function public.claim_download_entitlement(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.claim_download_entitlement(uuid, uuid, text, text) to service_role;
