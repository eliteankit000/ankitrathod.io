-- ============================================================================
-- Migration 0008: Product Custom Thumbnail Upload (1:1 Storefront Covers)
-- Non-destructive & idempotent:
--   1. Adds nullable thumbnail_path to public.products with strict UUID image regex
--   2. Configures public-read, admin-write 'product-covers' storage bucket (5 MB)
--   3. Secures storage.objects write access behind private.is_admin_aal2()
-- ============================================================================

alter table public.products
  add column if not exists thumbnail_path text;

alter table public.products
  drop constraint if exists products_thumbnail_path_check;

alter table public.products
  add constraint products_thumbnail_path_check
  check (
    thumbnail_path is null
    or thumbnail_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$'
  );

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'product-covers',
  'product-covers',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
set public = true,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists product_covers_storage_select_aal2 on storage.objects;
create policy product_covers_storage_select_aal2
  on storage.objects for select
  to authenticated
  using (bucket_id = 'product-covers' and (select private.is_admin_aal2()));

drop policy if exists product_covers_storage_insert_aal2 on storage.objects;
create policy product_covers_storage_insert_aal2
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'product-covers' and (select private.is_admin_aal2()));

drop policy if exists product_covers_storage_update_aal2 on storage.objects;
create policy product_covers_storage_update_aal2
  on storage.objects for update
  to authenticated
  using (bucket_id = 'product-covers' and (select private.is_admin_aal2()))
  with check (bucket_id = 'product-covers' and (select private.is_admin_aal2()));

drop policy if exists product_covers_storage_delete_aal2 on storage.objects;
create policy product_covers_storage_delete_aal2
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'product-covers' and (select private.is_admin_aal2()));
