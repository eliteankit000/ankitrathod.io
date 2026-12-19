-- ============================================================================
-- Migration 0006: Safe Product Archival + Preserve Paid Entitlement Downloads
-- Non-destructive & idempotent:
--   1. Adds nullable archived_at column and permits status = 'archived'
--   2. Keeps archived products excluded from products_published_sort_idx and storefront
--   3. Allows existing paid entitlements to keep downloading archived products
-- ============================================================================

alter table public.products
  add column if not exists archived_at timestamptz;

alter table public.products
  drop constraint if exists products_status_check;

alter table public.products
  add constraint products_status_check
  check (status in ('draft', 'published', 'archived'));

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
