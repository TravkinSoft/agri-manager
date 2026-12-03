-- Owner-operated after a release. The three tables are written by the MTM RPCs
-- in the same transaction as posting. No business rows or role grants change.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
lock table public.mtm_catalog, public.mtm_stock_operations, public.mtm_stock_minimums
  in share row exclusive mode;

create or replace function mtm_private.block_release_writes_v1()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'MTM_WRITES_PAUSED' using errcode = '55000';
end;
$$;
revoke all on function mtm_private.block_release_writes_v1() from public, anon, authenticated;

create or replace trigger mtm_release_pause_writes
before insert or update or delete on public.mtm_catalog
for each statement execute function mtm_private.block_release_writes_v1();
create or replace trigger mtm_release_pause_writes
before insert or update or delete on public.mtm_stock_operations
for each statement execute function mtm_private.block_release_writes_v1();
create or replace trigger mtm_release_pause_writes
before insert or update or delete on public.mtm_stock_minimums
for each statement execute function mtm_private.block_release_writes_v1();

alter table public.mtm_catalog enable trigger mtm_release_pause_writes;
alter table public.mtm_stock_operations enable trigger mtm_release_pause_writes;
alter table public.mtm_stock_minimums enable trigger mtm_release_pause_writes;
commit;
