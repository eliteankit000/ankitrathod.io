-- ============================================================================
-- Migration 0000: Clean up older 2026-12-12 E2E prototype schema & buckets
-- Idempotent (IF EXISTS); preserves Supabase platform functions & auth.users.
-- ============================================================================

drop policy if exists product_covers_admin_select on storage.objects;
drop policy if exists product_covers_admin_insert on storage.objects;
drop policy if exists product_covers_admin_update on storage.objects;
drop policy if exists product_covers_admin_delete on storage.objects;
drop policy if exists product_pdfs_admin_select on storage.objects;
drop policy if exists product_pdfs_admin_insert on storage.objects;
drop policy if exists product_pdfs_admin_update on storage.objects;
drop policy if exists product_pdfs_admin_delete on storage.objects;

-- Note: Supabase Storage blocks direct DELETE on storage.buckets via SQL;
-- old empty buckets can be removed from Dashboard -> Storage if desired.

drop table if exists public.support_requests cascade;
drop table if exists public.operational_events cascade;
drop table if exists public.rate_limits cascade;
drop table if exists public.purchase_sessions cascade;
drop table if exists public.purchase_lookup_otps cascade;
drop table if exists public.email_deliveries cascade;
drop table if exists public.refunds cascade;
drop table if exists public.admin_audit_logs cascade;
drop table if exists public.webhook_events cascade;
drop table if exists public.download_grants cascade;
drop table if exists public.payments cascade;
drop table if exists public.order_items cascade;
drop table if exists public.orders cascade;
drop table if exists public.customers cascade;
drop table if exists public.admin_users cascade;
drop table if exists public.product_files cascade;
drop table if exists public.products cascade;

drop function if exists public.consume_download_grant(text) cascade;
drop function if exists public.consume_rate_limit(text, integer, integer) cascade;
drop function if exists public.enforce_product_publication_requirements() cascade;
drop function if exists public.inspect_download_grant(text) cascade;
drop function if exists public.record_verified_payment_and_grant(uuid, text, text, integer, text, text, boolean, timestamptz, text, timestamptz, integer, text) cascade;
drop function if exists public.register_product_pdf_version(uuid, text, text, bigint) cascade;
drop function if exists public.set_updated_at() cascade;
drop function if exists public.sync_product_current_pdf_size() cascade;

drop type if exists public.product_status cascade;
drop type if exists public.admin_role cascade;
drop type if exists public.order_status cascade;
drop type if exists public.payment_status cascade;
