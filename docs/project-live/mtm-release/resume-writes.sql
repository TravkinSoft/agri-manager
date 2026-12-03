-- Reverse a previously committed pause. The stock ledger guard stays enabled.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
lock table public.mtm_catalog, public.mtm_stock_operations, public.mtm_stock_minimums
  in share row exclusive mode;
alter table public.mtm_catalog disable trigger mtm_release_pause_writes;
alter table public.mtm_stock_operations disable trigger mtm_release_pause_writes;
alter table public.mtm_stock_minimums disable trigger mtm_release_pause_writes;
commit;
