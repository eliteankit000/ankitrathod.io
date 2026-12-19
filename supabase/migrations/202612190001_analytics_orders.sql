-- ============================================================================
-- Migration 0004: Additive nullable analytics & attribution columns on orders
-- Supports server-side GA4 Measurement Protocol deduplication and Instagram
-- UTM attribution without altering public catalog or Razorpay RLS boundaries.
-- ============================================================================

alter table public.orders
  add column if not exists ga_client_id text check (
    ga_client_id is null or ga_client_id ~ '^[0-9A-Za-z._-]{3,128}$'
  ),
  add column if not exists ga_session_id text check (
    ga_session_id is null or ga_session_id ~ '^[0-9]{1,32}$'
  ),
  add column if not exists ga_consent_granted boolean not null default false,
  add column if not exists utm_source text check (
    utm_source is null or char_length(utm_source) <= 64
  ),
  add column if not exists utm_medium text check (
    utm_medium is null or char_length(utm_medium) <= 64
  ),
  add column if not exists utm_campaign text check (
    utm_campaign is null or char_length(utm_campaign) <= 100
  ),
  add column if not exists utm_content text check (
    utm_content is null or char_length(utm_content) <= 100
  ),
  add column if not exists utm_term text check (
    utm_term is null or char_length(utm_term) <= 100
  ),
  add column if not exists ga_purchase_sent_at timestamptz,
  add column if not exists ga_refund_sent_at timestamptz;
