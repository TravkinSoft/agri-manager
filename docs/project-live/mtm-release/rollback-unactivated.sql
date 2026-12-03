-- Use only after pause-writes.sql has committed. The previous web release
-- for this deployment is the Agronom SHA 7be26845370c1d1d41fc3319aa772e06f78b0beb.
-- This script preserves rows and migration history. It restores the shared
-- product constraint, disables only the MTM ledger trigger, and keeps the pilot closed.
-- An activated pilot or a product using either new type requires a separate,
-- data-preserving recovery plan. In that case the existing selective pause stays in force.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
lock table public.products in access exclusive mode;
lock table public.stock_ledger_entries in share row exclusive mode;
lock table mtm_private.pilot_warehouse, public.mtm_catalog,
  public.mtm_stock_operations, public.mtm_stock_minimums in share row exclusive mode;

create temporary table mtm_rollback_expected(type text not null) on commit drop;
alter table mtm_rollback_expected add constraint original_types check
  (type in ('produce','seed','fertilizer','pesticide')),
  add constraint pilot_types check (type in ('produce','seed','fertilizer','pesticide','material','fuel'));
do $guard$
declare
  actual text;
  original text;
  expanded text;
begin
  if (select count(*) from pg_trigger
      where tgrelid in ('public.mtm_catalog'::regclass, 'public.mtm_stock_operations'::regclass,
                        'public.mtm_stock_minimums'::regclass)
        and tgname='mtm_release_pause_writes' and tgenabled in ('O','A')
        and tgfoid=to_regprocedure('mtm_private.block_release_writes_v1()')) <> 3 then
    raise exception 'MTM_PAUSE_REQUIRED';
  end if;
  if exists(select 1 from mtm_private.pilot_warehouse)
     or exists(select 1 from public.mtm_catalog)
     or exists(select 1 from public.mtm_stock_operations)
     or exists(select 1 from public.mtm_stock_minimums)
     or exists(select 1 from public.mtm_catalog_history)
     or exists(select 1 from public.mtm_stock_minimum_history)
     or exists(select 1 from public.products where type in ('material','fuel')) then
    raise exception 'MTM_PILOT_OR_PRODUCT_IN_USE';
  end if;
  if not exists(select 1 from pg_trigger where tgrelid='public.stock_ledger_entries'::regclass
    and tgname='zz_mtm_guard_ledger_balance_v1'
    and tgfoid='mtm_private.mtm_guard_ledger_balance_v1()'::regprocedure and not tgisinternal) then
    raise exception 'MTM_LEDGER_TRIGGER_CHANGED';
  end if;
  select pg_get_constraintdef(oid) into actual from pg_constraint
    where conrelid='public.products'::regclass and conname='products_type_check' and contype='c' and convalidated;
  select pg_get_constraintdef(oid) into original from pg_constraint
    where conrelid='pg_temp.mtm_rollback_expected'::regclass and conname='original_types';
  select pg_get_constraintdef(oid) into expanded from pg_constraint
    where conrelid='pg_temp.mtm_rollback_expected'::regclass and conname='pilot_types';
  if actual is null or actual not in (original, expanded) then raise exception 'MTM_PRODUCT_CONSTRAINT_CHANGED'; end if;
  if actual=expanded then
    alter table public.products drop constraint products_type_check,
      add constraint products_type_check check (type in ('produce','seed','fertilizer','pesticide'));
  end if;
end $guard$;

alter table public.stock_ledger_entries disable trigger zz_mtm_guard_ledger_balance_v1;
create or replace trigger mtm_rollback_blocks_activation
  before insert or update on mtm_private.pilot_warehouse
  for each statement execute function mtm_private.block_release_writes_v1();
commit;
-- Keep the pause in place. Reopening after this rollback also requires restoring
-- the reviewed products constraint and ledger guard before permitting pilot activation.
