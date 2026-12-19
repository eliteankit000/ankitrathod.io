-- ============================================================================
-- Migration 0003: Revoke public/anon/authenticated EXECUTE on event trigger fn
-- Clears Supabase linter 0028 & 0029 security warnings while keeping ensure_rls active.
-- ============================================================================

do $$
begin
  if exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'rls_auto_enable'
  ) then
    revoke all on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end $$;
