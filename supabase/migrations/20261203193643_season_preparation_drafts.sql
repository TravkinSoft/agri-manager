-- Drafts have their own season key. No inserts, updates, foreign keys or triggers
-- from this module point into operational work, stock, or crop-structure facts.
create schema season_preparation;
revoke all on schema season_preparation from public;
grant usage on schema season_preparation to authenticated;

create table season_preparation.drafts (
  company_id uuid not null references public.companies(id),
  harvest_year integer not null check (harvest_year between 2000 and 2100),
  primary key (company_id, harvest_year)
);

create table season_preparation.field_plans (
  company_id uuid not null,
  harvest_year integer not null,
  field_id uuid not null references public.fields(id),
  reference_area numeric not null check (reference_area >= 0),
  available_area numeric not null check (available_area between 0 and reference_area),
  allocations jsonb not null default '[]' check (jsonb_typeof(allocations) = 'array'),
  revision integer not null default 0,
  primary key (company_id, harvest_year, field_id),
  foreign key (company_id, harvest_year) references season_preparation.drafts
);

create function season_preparation.editor_company() returns uuid
language sql stable security invoker set search_path = '' as $$
  select company_id from public.profiles
  where id = (select auth.uid()) and status = 'active'
    and role in ('agronomist', 'company_admin')
$$;
revoke all on function season_preparation.editor_company() from public;
grant execute on function season_preparation.editor_company() to authenticated;

alter table season_preparation.drafts enable row level security;
alter table season_preparation.field_plans enable row level security;
create policy draft_company on season_preparation.drafts to authenticated
  using (company_id = (select season_preparation.editor_company()))
  with check (company_id = (select season_preparation.editor_company()));
create policy field_plan_company on season_preparation.field_plans to authenticated
  using (company_id = (select season_preparation.editor_company()))
  with check (company_id = (select season_preparation.editor_company())
    and exists (select from public.fields f where f.id = field_plans.field_id
      and f.company_id = field_plans.company_id and not f.archived));
grant select, insert on season_preparation.drafts, season_preparation.field_plans to authenticated;
grant update (available_area, allocations, revision) on season_preparation.field_plans to authenticated;

create function season_preparation.perennial_areas(farm uuid, harvest_year integer, target_field uuid)
returns table(crop_id uuid, area numeric)
language sql stable security invoker set search_path = '' as $$
  select cs.crop_id, sum(cs.area)
  from public.crop_structure cs
  join public.seasons s on s.id = cs.season_id and s.company_id = farm and s.year = harvest_year - 1
  join public.crops c on c.id = cs.crop_id and (c.company_id is null or c.company_id = farm)
  left join public.crop_categories cat on cat.id = c.category_id
  where farm = (select season_preparation.editor_company())
    and cs.company_id = farm and cs.field_id = target_field and not cs.archived
    and cs.status in ('planted','growing','harvested')
    and (c.subcategory = 'perennial' or cat.slug = 'perennial_grass')
  group by cs.crop_id
$$;
revoke all on function season_preparation.perennial_areas(uuid,integer,uuid) from public;
grant execute on function season_preparation.perennial_areas(uuid,integer,uuid) to authenticated;

create function public.open_season_preparation(p_year integer, p_company_id uuid) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  farm uuid := season_preparation.editor_company();
  this_year integer := extract(year from current_date);
  is_existing boolean;
  result jsonb;
begin
  if farm is null or farm is distinct from p_company_id then
    raise exception 'Нет доступа к плану хозяйства' using errcode = '42501';
  end if;
  select exists(select from season_preparation.drafts where company_id = farm and harvest_year = p_year)
    into is_existing;
  if (not is_existing and (p_year is distinct from this_year + 1 or not exists (
    select from public.seasons where company_id = farm and year = p_year - 1 and not archived
  ))) or p_year < this_year or exists (
    select from public.seasons where company_id = farm and year = p_year and archived
  ) then
    raise exception 'Для подготовки нужен открытый исходный сезон и доступный год урожая';
  end if;

  insert into season_preparation.drafts values (farm, p_year) on conflict do nothing;
  insert into season_preparation.field_plans(company_id, harvest_year, field_id, reference_area, available_area)
    select farm, p_year, id, area, area from public.fields
    where company_id = farm and not archived and area >= 0
    order by id
    on conflict do nothing;

  with history as (
    select cs.field_id, s.year, cs.area, cs.crop_id,
      case cs.land_use_type when 'fallow' then 'Пар' when 'crop_mix' then 'Зерносмесь'
        else coalesce(c.name_ru, c.name, 'Культура не указана') end as label,
      dense_rank() over (partition by cs.field_id order by s.year desc) as recent
    from public.crop_structure cs
    join public.seasons s on s.id = cs.season_id and s.company_id = cs.company_id
    left join public.crops c on c.id = cs.crop_id and (c.company_id is null or c.company_id = farm)
    where cs.company_id = farm and not cs.archived and s.year < p_year
      and (cs.status in ('planted','growing','harvested') or cs.land_use_type = 'fallow')
  ), previous as (
    select field_id, jsonb_agg(jsonb_build_object('year',year,'label',label,'cropId',crop_id,'area',area)
      order by label, area, crop_id) as entries
    from history where recent = 1 group by field_id
  )
  select jsonb_build_object('year', p_year, 'fields', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', f.id, 'name', f.name, 'notes', f.notes, 'referenceArea', d.reference_area,
      'availableArea', d.available_area, 'rows', d.allocations, 'revision', d.revision,
      'history', coalesce(h.entries,'[]'), 'perennials', coalesce((select jsonb_agg(p.crop_id)
        from season_preparation.perennial_areas(farm, p_year, f.id) p), '[]')
    ) order by f.name, f.id)
    from season_preparation.field_plans d
    join public.fields f on f.id = d.field_id and f.company_id = d.company_id and not f.archived
    left join previous h on h.field_id = f.id
    where d.company_id = farm and d.harvest_year = p_year
  ), '[]'), 'crops', coalesce((
    select jsonb_agg(jsonb_build_object('id', id, 'name', coalesce(name_ru, name)) order by coalesce(name_ru,name), id)
    from public.crops where (company_id is null or company_id = farm) and not coalesce(archived,false)
      and coalesce(is_active,true)
  ), '[]')) into result;
  return result;
end $$;

create function public.save_season_preparation_field(
  p_year integer, p_company_id uuid, p_field_id uuid, p_revision integer,
  p_available_area numeric, p_rows jsonb
) returns integer language plpgsql security invoker set search_path = '' as $$
declare
  farm uuid := season_preparation.editor_company();
  plan season_preparation.field_plans;
  item jsonb;
  total numeric := 0;
  area numeric;
begin
  if farm is null or farm is distinct from p_company_id then
    raise exception 'Нет доступа к плану хозяйства' using errcode = '42501';
  end if;
  select d.* into strict plan from season_preparation.field_plans d
    join public.fields f on f.id = d.field_id and f.company_id = farm and not f.archived
    where d.company_id = farm and d.harvest_year = p_year and d.field_id = p_field_id
    for update of d;
  if p_year < extract(year from current_date) or exists (
    select from public.seasons where company_id = farm and year = p_year and archived
  ) then raise exception 'Закрытый сезон доступен только для чтения'; end if;
  if p_available_area is null or p_available_area not between 0 and plan.reference_area
    or jsonb_typeof(p_rows) is distinct from 'array' then raise exception 'Проверьте доступную площадь и участки'; end if;
  for item in select value from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(item) is distinct from 'object'
      or not (item ?& array['kind','cropId','area']) or item - array['kind','cropId','area'] <> '{}'
      or coalesce(item->>'kind','') not in ('crop','fallow','perennial')
      or jsonb_typeof(item->'area') <> 'number' then raise exception 'Некорректная строка плана'; end if;
    area := (item->>'area')::numeric;
    if area <= 0 then raise exception 'Площадь участка должна быть больше нуля'; end if;
    if item->>'kind' = 'fallow' then
      if item->>'cropId' is not null then raise exception 'У пара не указывается культура'; end if;
    elsif not exists (
      select from public.crops c where c.id = (item->>'cropId')::uuid
      and (c.company_id is null or c.company_id = farm) and not coalesce(c.archived,false) and coalesce(c.is_active,true)
    ) then raise exception 'Культура недоступна'; end if;
    total := total + area;
  end loop;
  if exists (
    select from (
      select (r->>'cropId')::uuid as crop_id, sum((r->>'area')::numeric) as area
      from jsonb_array_elements(p_rows) r where r->>'kind' = 'perennial' group by 1
    ) proposed
    left join season_preparation.perennial_areas(farm,p_year,p_field_id) prior using (crop_id)
    where proposed.area > coalesce(prior.area,0)
  ) then raise exception 'Продолжение травостоя превышает его площадь в предыдущем сезоне'; end if;
  if total > p_available_area then raise exception 'Сумма участков превышает доступную площадь'; end if;
  if plan.allocations = p_rows and plan.available_area = p_available_area then return plan.revision; end if;
  if p_revision is distinct from plan.revision then
    raise exception 'План изменён другим пользователем. Обновите страницу и сверьте изменения.' using errcode = '40001';
  end if;
  update season_preparation.field_plans set available_area = p_available_area, allocations = p_rows,
    revision = revision + 1 where company_id = farm and harvest_year = p_year and field_id = p_field_id;
  return plan.revision + 1;
end $$;

revoke all on function public.open_season_preparation(integer,uuid),
  public.save_season_preparation_field(integer,uuid,uuid,integer,numeric,jsonb) from public, anon;
grant execute on function public.open_season_preparation(integer,uuid),
  public.save_season_preparation_field(integer,uuid,uuid,integer,numeric,jsonb) to authenticated;


-- A whole-field operation carries its harvest season in operation_config.
-- A structure-linked operation must agree with any explicit season markers.
create function public.season_operation_summary(p_season_id uuid, p_company_id uuid)
returns table(operation_type text, total_records bigint, last_date date)
language sql stable security invoker set search_path = '' as $$
  select coalesce(o.operation_type, 'Без типа'), count(*), max(o.date)::date
  from public.seasons s
  join public.operations o on o.company_id = s.company_id and not o.archived
  left join public.crop_structure cs on cs.id = o.crop_structure_id and cs.company_id = s.company_id
  cross join lateral (select nullif(o.operation_config->>'season_id','') as configured,
    nullif(o.operation_config#>>'{operation_params,season_id}','') as scoped) markers
  where s.id = p_season_id and s.company_id = p_company_id
    and p_company_id = (select public.get_user_company_id())
    and (o.crop_structure_id is null or cs.season_id = s.id)
    and (markers.configured is null or markers.configured = s.id::text)
    and (markers.scoped is null or markers.scoped = s.id::text)
    and (cs.season_id = s.id or markers.configured = s.id::text or markers.scoped = s.id::text)
  group by coalesce(o.operation_type, 'Без типа')
  order by count(*) desc, coalesce(o.operation_type, 'Без типа');
$$;
revoke all on function public.season_operation_summary(uuid,uuid) from public, anon;
grant execute on function public.season_operation_summary(uuid,uuid) to authenticated;
