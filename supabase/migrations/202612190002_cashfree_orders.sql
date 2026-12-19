-- ============================================================================
-- Migration 0005: Rename payment-provider order/payment columns to Cashfree
-- Idempotent and non-destructive: preserves all existing rows, indexes, and
-- foreign-key/unique constraints on public.orders.
-- ============================================================================

do $$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'orders'
      and column_name = 'razorpay_order_id'
  ) and not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'orders'
      and column_name = 'cashfree_order_id'
  ) then
    alter table public.orders
      rename column razorpay_order_id to cashfree_order_id;
  end if;

  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'orders'
      and column_name = 'razorpay_payment_id'
  ) and not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'orders'
      and column_name = 'cashfree_payment_id'
  ) then
    alter table public.orders
      rename column razorpay_payment_id to cashfree_payment_id;
  end if;

  if exists (
    select 1
    from pg_constraint
    where conname = 'orders_razorpay_order_id_key'
      and conrelid = 'public.orders'::regclass
  ) then
    alter table public.orders
      rename constraint orders_razorpay_order_id_key to orders_cashfree_order_id_key;
  end if;

  if exists (
    select 1
    from pg_constraint
    where conname = 'orders_razorpay_payment_id_key'
      and conrelid = 'public.orders'::regclass
  ) then
    alter table public.orders
      rename constraint orders_razorpay_payment_id_key to orders_cashfree_payment_id_key;
  end if;
end $$;
