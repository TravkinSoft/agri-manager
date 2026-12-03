-- Until an operator selects one existing demo warehouse, all MTM writes are closed.
set local lock_timeout = '5s';
set local statement_timeout = '30s';
create table mtm_private.pilot_warehouse (
  singleton boolean primary key default true check (singleton),
  company_id uuid not null,
  warehouse_id uuid not null
);
revoke all on table mtm_private.pilot_warehouse from public,anon,authenticated,service_role;

-- Runtime users cannot change this setting. Validate the operator's selection in the DB.
create function mtm_private.validate_pilot_warehouse_v1()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  perform 1 from public.warehouses w where w.id=new.warehouse_id and w.company_id=new.company_id
    and w.warehouse_type='universal' and coalesce(to_jsonb(w)->>'place_type','WAREHOUSE')='WAREHOUSE'
    and not coalesce(w.archived,false) and not coalesce(w.is_archived,false) for share;
  if not found then raise exception 'MTM_WAREHOUSE_UNAVAILABLE' using errcode='23514'; end if;
  return new;
end $$;
revoke all on function mtm_private.validate_pilot_warehouse_v1() from public,anon,authenticated,service_role;
create trigger mtm_validate_pilot_warehouse before insert or update on mtm_private.pilot_warehouse
  for each row execute function mtm_private.validate_pilot_warehouse_v1();

-- The catalogue is company scoped. Lock its selection through the write transaction.
create function mtm_private.enforce_pilot_catalog_v1()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  perform 1 from mtm_private.pilot_warehouse where company_id=new.company_id for share;
  if not found then raise exception 'MTM_FORBIDDEN' using errcode='42501'; end if;
  return new;
end $$;
revoke all on function mtm_private.enforce_pilot_catalog_v1() from public,anon,authenticated,service_role;
create trigger mtm_pilot_scope before insert or update on public.mtm_catalog
  for each row execute function mtm_private.enforce_pilot_catalog_v1();

-- Both document posting and setting a minimum use this owner-only check before stock writes.
alter function mtm_private.mtm_stock_identity_v1(uuid,uuid,uuid,boolean) rename to unscoped_stock_identity_v1;
create function mtm_private.mtm_stock_identity_v1(p_company_id uuid,p_warehouse_id uuid,p_product_id uuid,p_allow_archived_product boolean default false)
returns public.products language plpgsql security definer set search_path='' as $$
begin
  perform 1 from mtm_private.pilot_warehouse s
    where s.company_id=p_company_id and s.warehouse_id=p_warehouse_id for share;
  if not found then raise exception 'MTM_FORBIDDEN' using errcode='42501'; end if;
  return mtm_private.unscoped_stock_identity_v1(p_company_id,p_warehouse_id,p_product_id,p_allow_archived_product);
end $$;
revoke all on function mtm_private.mtm_stock_identity_v1(uuid,uuid,uuid,boolean),
  mtm_private.unscoped_stock_identity_v1(uuid,uuid,uuid,boolean) from public,anon,authenticated,service_role;

-- The UI combines its existing ACL and the DB capability for this exact selection.
create function mtm_private.pilot_can_write_here_v1(p_company_id uuid,p_warehouse_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select mtm_private.mtm_can_read_v1(p_company_id) and not exists (
    select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.mtm_stock_operations'::regclass
      and t.tgname='mtm_release_pause_writes' and t.tgenabled in ('O','A')
  ) and exists(
    select 1 from mtm_private.pilot_warehouse s where s.company_id=p_company_id
      and (p_warehouse_id is null or s.warehouse_id=p_warehouse_id))
$$;
revoke all on function mtm_private.pilot_can_write_here_v1(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function mtm_private.pilot_can_write_here_v1(uuid,uuid) to authenticated;
create or replace function public.mtm_stock_list_v1(p_company_id uuid,p_warehouse_id uuid,p_search text,p_below_minimum boolean,p_offset integer,p_limit integer)
returns jsonb language sql security invoker set search_path='' as $$
  select r || jsonb_build_object('can_write',
    coalesce((r->>'can_write')::boolean,false) and p_warehouse_id is not null
    and mtm_private.pilot_can_write_here_v1(p_company_id,p_warehouse_id))
  from mtm_private.mtm_stock_list_v1(p_company_id,p_warehouse_id,p_search,p_below_minimum,p_offset,p_limit) r
$$;
create or replace function public.mtm_catalog_list_v1(p_company_id uuid,p_offset integer,p_limit integer,p_search text,p_barcode text)
returns jsonb language sql security invoker set search_path='' as $$
  select mtm_private.mtm_catalog_list_v1(p_company_id,p_offset,p_limit,p_search,p_barcode)
    || jsonb_build_object('pilot_company',mtm_private.pilot_can_write_here_v1(p_company_id,null))
$$;

-- Preserve the QA balance checks and locks verbatim after an early exit for other warehouses.
-- The shared writer executes the test under the existing trigger owner's privileges.
create or replace function mtm_private.mtm_guard_ledger_balance_v1()
returns trigger language plpgsql security definer set search_path='' as $$
declare qty numeric; batch_key text;
begin
  if not exists(select 1 from mtm_private.pilot_warehouse s
                where s.company_id=new.company_id and s.warehouse_id=new.warehouse_id) then
    return new;
  end if;
  if not exists(select 1 from public.mtm_catalog c join public.products p on p.id=c.product_id
    where c.company_id=new.company_id and c.product_id=new.product_id and p.type in ('material','fuel')) then
    return new;
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'MTM_UNSUPPORTED_ISOLATION' using errcode='40001';
  end if;
  if new.uom not in ('kg','l','pcs') or new.batch_class is distinct from 'material'
    or new.unit_contract_version is distinct from 2 then
    raise exception 'MTM_STOCK_IDENTITY_CONFLICT' using errcode='23514';
  end if;
  batch_key:=mtm_private.mtm_ledger_batch_key_v1(new);
  -- One physical-write mutex for every registered MTM ledger writer. Do not
  -- introduce the allocation lock into legacy writer paths; the new RPC takes
  -- that lock separately to coordinate its reservation check with preparation.
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text||':'||new.warehouse_id::text||':inventory',0));
  -- Recheck after the lock: an older trigger's earlier check alone can race an
  -- inventory start. Its own adjustment remains allowed by the existing rule.
  if new.reason_type<>'warehouse_inventory_adjustment' and exists(select 1 from public.warehouse_inventory_documents d where d.company_id=new.company_id and d.warehouse_id=new.warehouse_id and d.status in ('in_progress','awaiting_approval','rejected')) then
    raise exception 'MTM_INVENTORY_BLOCKED' using errcode='55000';
  end if;
  select coalesce(sum(s.delta_qty_signed),0) into qty from public.stock_ledger_entries s
    where s.company_id=new.company_id and s.warehouse_id=new.warehouse_id and s.product_id=new.product_id
      and s.uom=new.uom and s.batch_class='material' and s.unit_contract_version=2
      and mtm_private.mtm_ledger_batch_key_v1(s)=batch_key;
  if new.delta_qty_signed is null or new.quantity::text in ('NaN','Infinity','-Infinity')
    or new.delta_qty_signed::text in ('NaN','Infinity','-Infinity') or qty::text in ('NaN','Infinity','-Infinity')
    or new.delta_qty_signed <> (case when new.direction='in' then new.quantity else -new.quantity end)
    or (new.uom='pcs' and new.quantity<>trunc(new.quantity)) then
    raise exception 'MTM_INVALID_LEDGER_QUANTITY' using errcode='23514';
  end if;
  if qty+new.delta_qty_signed<0 then raise exception 'MTM_INSUFFICIENT_STOCK' using errcode='23514'; end if;
  return new;
end $$;
