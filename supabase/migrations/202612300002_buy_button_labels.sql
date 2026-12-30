-- ============================================================================
-- Migration 0009: Per-product configurable Buy Button label & custom text
-- Non-destructive & idempotent:
--   1. Adds buy_button_type (default 'coffee') and buy_button_custom_text
--   2. Backfills any unexpected nulls safely before enforcing CHECK constraints
--   3. Existing products preserve all data and display "☕ Buy me a coffee"
-- ============================================================================

alter table public.products
  add column if not exists buy_button_type text not null default 'coffee',
  add column if not exists buy_button_custom_text text;

update public.products
   set buy_button_type = 'coffee',
       buy_button_custom_text = null
 where buy_button_type is null
    or buy_button_type not in ('toffee', 'coffee', 'tea', 'custom')
    or (
      buy_button_type = 'custom'
      and (
        buy_button_custom_text is null
        or char_length(trim(buy_button_custom_text)) < 2
        or char_length(trim(buy_button_custom_text)) > 30
      )
    )
    or (buy_button_type <> 'custom' and buy_button_custom_text is not null);

alter table public.products
  drop constraint if exists products_buy_button_type_check;

alter table public.products
  add constraint products_buy_button_type_check
  check (buy_button_type in ('toffee', 'coffee', 'tea', 'custom'));

alter table public.products
  drop constraint if exists products_buy_button_custom_text_check;

alter table public.products
  add constraint products_buy_button_custom_text_check
  check (
    (
      buy_button_type = 'custom'
      and buy_button_custom_text is not null
      and char_length(trim(buy_button_custom_text)) between 2 and 30
    )
    or
    (
      buy_button_type <> 'custom'
      and buy_button_custom_text is null
    )
  );
