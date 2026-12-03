-- Bind an already selected catalogue card to an existing stock product. No backfill.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.mtm_catalog
  add column glbd_ag_part_id uuid,
  add column glbd_ag_part_revision bigint,
  add constraint mtm_glbd_part_snapshot_check check (
    (glbd_ag_part_id is null and glbd_ag_part_revision is null) or
    (glbd_ag_part_id is not null and glbd_ag_part_revision is not null and glbd_ag_part_revision > 0)
  );
-- Preserve the original ID and revision even if the Global Catalog operator rolls back an import.
-- Each local catalogue has a single entry per product and a single entry per assigned GLBD card.
create unique index mtm_catalog_company_glbd_part_key
  on public.mtm_catalog(company_id, glbd_ag_part_id) where glbd_ag_part_id is not null;

create function mtm_private.bind_glbd_part_v1(
  p_company_id uuid, p_product_id uuid, p_part_id uuid, p_source_revision bigint, p_catalog_revision integer
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  actor_id uuid;
  source public.glbd_ag_parts%rowtype;
  product public.products%rowtype;
  previous public.mtm_catalog%rowtype;
  saved public.mtm_catalog%rowtype;
begin
  actor_id := mtm_private.mtm_actor_v1(p_company_id,true);
  if private.is_active_global_admin() is not true then
    raise exception 'MTM_FORBIDDEN' using errcode='42501';
  end if;
  if p_part_id is null or p_product_id is null or p_source_revision is null or p_source_revision < 1
     or p_catalog_revision is null or p_catalog_revision not between 0 and 2147483645 then
    raise exception 'MTM_INVALID_BINDING' using errcode='22023';
  end if;
  select * into source from public.glbd_ag_parts where id=p_part_id for share;
  if not found then raise exception 'MTM_GLBD_UNAVAILABLE' using errcode='P0002'; end if;

  -- All requests for a source serialize before the ordinary MTM product lock.
  perform pg_advisory_xact_lock(hashtextextended('mtm-glbd:'||p_company_id::text||':'||p_part_id::text,0));
  perform pg_advisory_xact_lock(hashtextextended('mtm-catalog:'||p_company_id::text||':'||p_product_id::text,0));
  select * into product from public.products where id=p_product_id
    and (company_id=p_company_id or company_id is null) for share;
  if not found or product.type <> 'material' or product.archived is distinct from false
     or product.is_active is distinct from true or product.base_uom not in ('pcs','kg','l')
     or public.warehouse_canonical_product_id_v1(p_company_id,p_product_id) is distinct from p_product_id then
    raise exception 'MTM_BIND_PRODUCT_UNAVAILABLE' using errcode='P0002';
  end if;
  select * into previous from public.mtm_catalog
    where company_id=p_company_id and product_id=p_product_id for update;
  if previous.glbd_ag_part_id=p_part_id then
    return mtm_private.mtm_item_json_v1(previous);
  end if;
  if previous.glbd_ag_part_id is not null or exists(select 1 from public.mtm_catalog
       where company_id=p_company_id and glbd_ag_part_id=p_part_id) then
    raise exception 'MTM_GLBD_ALREADY_BOUND' using errcode='23505';
  end if;
  if source.revision<>p_source_revision or coalesce(previous.revision,0)<>p_catalog_revision then
    raise exception 'MTM_REVISION_CONFLICT' using errcode='40001';
  end if;
  if previous.product_id is not null and previous.category <> 'part' then
    raise exception 'MTM_BIND_PRODUCT_UNAVAILABLE' using errcode='P0002';
  end if;

  -- The shared library uses products.id as the master ID, never glbd_ag_parts.id.
  if (product.company_id is null or product.master_product_id is not null)
     and not exists (select 1 from public.company_product_links
       where company_id=p_company_id and global_product_id=coalesce(product.master_product_id,product.id)) then
    perform public.link_company_global_product_v1(p_company_id,product.id);
  end if;
  if previous.product_id is null then
    perform public.mtm_catalog_save_v1(p_company_id,p_product_id,0,jsonb_build_object(
      'category','part','part_number',source.article,'barcode',source.barcode,'internal_code',null,
      'specifications',left(coalesce(nullif(btrim(source.description),''),source.name),4000),
      'accounting_unit_note',product.base_uom,'applicability','[]'::jsonb));
    select * into strict previous from public.mtm_catalog where company_id=p_company_id and product_id=p_product_id;
  end if;
  update public.mtm_catalog set glbd_ag_part_id=source.id,glbd_ag_part_revision=source.revision,
    revision=previous.revision+1,updated_by=actor_id,updated_at=clock_timestamp()
    where company_id=p_company_id and product_id=p_product_id returning * into strict saved;
  insert into public.mtm_catalog_history(company_id,product_id,revision,actor_id,changed_at,previous_value,new_value)
    values(p_company_id,p_product_id,saved.revision,actor_id,saved.updated_at,to_jsonb(previous),to_jsonb(saved));
  return mtm_private.mtm_item_json_v1(saved);
end $$;

-- The public entry additionally reads the selected card under the caller's actual GLBD RLS.
create function public.mtm_bind_glbd_part_v1(
  p_company_id uuid, p_product_id uuid, p_part_id uuid, p_source_revision bigint, p_catalog_revision integer
) returns jsonb language plpgsql security invoker set search_path='' as $$
begin
  if not exists(select 1 from public.glbd_ag_parts where id=p_part_id) then
    raise exception 'MTM_GLBD_UNAVAILABLE' using errcode='P0002';
  end if;
  return mtm_private.bind_glbd_part_v1(p_company_id,p_product_id,p_part_id,p_source_revision,p_catalog_revision);
end $$;
revoke all on function public.mtm_bind_glbd_part_v1(uuid,uuid,uuid,bigint,integer),
  mtm_private.bind_glbd_part_v1(uuid,uuid,uuid,bigint,integer) from public,anon,authenticated,service_role;
grant execute on function public.mtm_bind_glbd_part_v1(uuid,uuid,uuid,bigint,integer),
  mtm_private.bind_glbd_part_v1(uuid,uuid,uuid,bigint,integer) to authenticated;
