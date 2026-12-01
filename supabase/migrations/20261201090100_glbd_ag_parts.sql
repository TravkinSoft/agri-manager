-- A reference catalogue alongside the existing GLBD catalogues. No stock links.
create table public.glbd_ag_categories (
  id smallint primary key check (id between 1 and 15), name text not null unique
);
insert into public.glbd_ag_categories values
 (1,'Двигатель и его системы'),(2,'Трансмиссия и привод'),(3,'Подшипники и направляющие'),
 (4,'Гидравлика'),(5,'Пневматика и вакуум'),(6,'Электрика и управление'),
 (7,'Ходовая часть, рулевое управление и тормоза'),(8,'Фильтры'),(9,'Уплотнения и защитные элементы'),
 (10,'Крепёж и стандартные детали'),(11,'Рукава, трубы и соединения'),
 (12,'Запчасти агрегатов и рабочие органы'),(13,'Кузов, кабина и элементы конструкции'),
 (14,'Масла, смазки и рабочие жидкости'),(15,'Расходные и ремонтные материалы');

create table public.glbd_ag_parts (
 id uuid primary key default gen_random_uuid(), name text not null check(btrim(name)<>''),
 category_id smallint references public.glbd_ag_categories(id), article text, candidate text,
 brand text, compatibility text, description text, barcode text,
 source_key text unique, revision bigint not null default 1
);
create index glbd_ag_parts_name on public.glbd_ag_parts(lower(btrim(name)));
create index glbd_ag_parts_article on public.glbd_ag_parts(lower(btrim(article))) where article is not null;
create index glbd_ag_parts_category on public.glbd_ag_parts(category_id,name,id);

create function private.glbd_ag_bump_revision() returns trigger language plpgsql set search_path='' as $$
begin new.revision := old.revision + 1; return new; end $$;
create trigger glbd_ag_part_revision before update on public.glbd_ag_parts
 for each row execute function private.glbd_ag_bump_revision();

create table public.glbd_ag_imports (
 id uuid primary key default gen_random_uuid(), digest text not null check(digest ~ '^[a-f0-9]{64}$'),
 imported_at timestamptz not null default now(), rolled_back_at timestamptz, summary jsonb
);
create unique index glbd_ag_active_digest on public.glbd_ag_imports(digest) where rolled_back_at is null;
create table public.glbd_ag_import_rows (
 batch_id uuid not null references public.glbd_ag_imports, line integer not null,
 outcome text not null check(outcome in ('created','updated','unchanged','repeat','review')),
 part_id uuid, original_name text not null, marking text, first_line integer, reason text,
 before_row jsonb, after_row jsonb, primary key(batch_id,line)
);
create index glbd_ag_import_outcome on public.glbd_ag_import_rows(batch_id,outcome,line);

alter table public.glbd_ag_categories enable row level security;
alter table public.glbd_ag_parts enable row level security;
alter table public.glbd_ag_imports enable row level security;
alter table public.glbd_ag_import_rows enable row level security;
revoke all on public.glbd_ag_categories,public.glbd_ag_parts,public.glbd_ag_imports,public.glbd_ag_import_rows from public,anon,authenticated,service_role;
grant select on public.glbd_ag_categories,public.glbd_ag_parts,public.glbd_ag_imports to authenticated;
grant select (batch_id,line,outcome,part_id,original_name,marking,first_line,reason) on public.glbd_ag_import_rows to authenticated;
grant update (name,category_id,article,brand,compatibility,description) on public.glbd_ag_parts to authenticated;
create policy ag_categories_read on public.glbd_ag_categories for select to authenticated using ((select private.is_active_global_admin()));
create policy ag_parts_read on public.glbd_ag_parts for select to authenticated using ((select private.is_active_global_admin()));
create policy ag_parts_edit on public.glbd_ag_parts for update to authenticated using ((select private.is_active_global_admin())) with check ((select private.is_active_global_admin()));
create policy ag_imports_read on public.glbd_ag_imports for select to authenticated using ((select private.is_active_global_admin()));
create policy ag_lines_read on public.glbd_ag_import_rows for select to authenticated using ((select private.is_active_global_admin()));

-- Maintenance functions are private. Import and rollback use one DB transaction.
create function private.glbd_ag_import(payload jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare batch uuid; existing jsonb; totals jsonb;
begin
 if (payload->>'source' = 'astyk-stem-1c' and payload->>'digest' ~ '^[a-f0-9]{64}$'
     and jsonb_typeof(payload->'rows')='array' and jsonb_array_length(payload->'rows')=6880) is not true then
   raise exception 'Invalid workbook manifest';
 end if;
 lock table public.glbd_ag_parts in share row exclusive mode;
 select summary into existing from public.glbd_ag_imports where digest=payload->>'digest' and rolled_back_at is null;
 if found then return existing || '{"replayed":true}'; end if;
 insert into public.glbd_ag_imports(digest) values(payload->>'digest') returning id into batch;
 create temporary table ag_parts_input on commit drop as
 select x.* from jsonb_to_recordset(payload->'rows') x(n int,t text,k text,a text,c text,b text,g smallint,flag text,ref int);
 if exists(select 1 from pg_temp.ag_parts_input where n is null or n not between 1 and 6880 or nullif(btrim(t),'') is null
  or nullif(k,'') is null or g not between 1 and 15 or flag not in ('review','repeat','article_conflict','name_conflict'))
  or (select count(distinct n) from pg_temp.ag_parts_input)<>6880 then raise exception 'Invalid source lines'; end if;
 create unique index on pg_temp.ag_parts_input(n);
 if exists(select 1 from pg_temp.ag_parts_input i where (i.flag in ('repeat','review')) and not exists
   (select 1 from pg_temp.ag_parts_input f where f.n=i.ref and f.n<i.n and f.t=i.t and f.k=i.k and f.a is not distinct from i.a))
 then raise exception 'Invalid repeat reference'; end if;

 create temporary table ag_parts_work on commit drop as
 with matches as (
   select i.*, m.ids, exists(select 1 from public.glbd_ag_parts p where lower(btrim(p.name))=lower(btrim(i.t))) name_hit
   from pg_temp.ag_parts_input i cross join lateral
     (select array_agg(hit.id order by hit.id) ids from (
       select p.id from public.glbd_ag_parts p where p.source_key=i.k
       union select p.id from public.glbd_ag_parts p where i.a is not null and lower(btrim(p.article))=lower(btrim(i.a))
     ) hit) m
 ), resolved as (
  select m.*,p.id target,to_jsonb(p) before_row,case
    when flag='repeat' then 'repeat'
    when flag='review' then 'Повтор строки без подтверждённого идентификатора'
    when flag='article_conflict' then 'Один артикул у разных позиций в книге'
    when flag='name_conflict' then 'Совпадают нормализованные наименования'
    when cardinality(ids)>1 then 'Разные карточки совпадают по ключам'
    when p.source_key is not null and p.source_key<>m.k then 'Противоречит привязке к источнику'
    when p.id is not null and p.source_key is null and lower(btrim(p.name))<>lower(btrim(m.t))
      then 'Совпал только артикул; связь с исходной позицией не подтверждена'
    when p.id is null and name_hit then 'Совпало только наименование существующей карточки'
    end issue
  from matches m left join public.glbd_ag_parts p on p.id=m.ids[1]
 ), decisions as (
  select r.*, count(*) filter(where issue is null) over(partition by k) key_count,
    count(*) filter(where issue is null) over(partition by target) target_count from resolved r
 )
 select d.*, case when issue='repeat' then 'repeat' when issue is not null or key_count>1 or (target is not null and target_count>1) then 'review'
   when target is null then 'created'
   when (before_row->>'name') is distinct from t or before_row->>'source_key' is null
    or (a is not null and (before_row->>'article') is distinct from a)
    or (b is not null and (before_row->>'barcode') is distinct from b)
    or (before_row->>'category_id' is null and g is not null)
    or (before_row->>'candidate' is null and c is not null) then 'updated' else 'unchanged' end outcome,
   coalesce(target,gen_random_uuid()) part from decisions d;

 insert into public.glbd_ag_parts(id,name,category_id,article,candidate,barcode,source_key)
  select part,t,g,a,c,b,k from pg_temp.ag_parts_work where outcome='created';
 update public.glbd_ag_parts p set name=w.t,category_id=coalesce(p.category_id,w.g),article=coalesce(w.a,p.article),
   candidate=coalesce(p.candidate,w.c), barcode=coalesce(w.b,p.barcode),source_key=coalesce(p.source_key,w.k)
   from pg_temp.ag_parts_work w where w.outcome='updated' and p.id=w.part;
 insert into public.glbd_ag_import_rows(batch_id,line,outcome,part_id,original_name,marking,first_line,reason,before_row,after_row)
  select batch,w.n,w.outcome,case when w.outcome in ('created','updated','unchanged') then w.part
    when w.outcome='repeat' and f.outcome in ('created','updated','unchanged') then f.part end,
    w.t,coalesce(w.a,w.c),w.ref,case when w.outcome='review' then coalesce(w.issue,'Несколько исходных строк указывают на одну карточку') end,
    case when w.outcome='updated' then w.before_row end,case when w.outcome in ('created','updated') then to_jsonb(p) end
   from pg_temp.ag_parts_work w left join public.glbd_ag_parts p on p.id=w.part
   left join pg_temp.ag_parts_work f on w.ref=f.n;
 select jsonb_build_object('batch',batch,'lines',count(*),'created',count(*) filter(where outcome='created'),
  'updated',count(*) filter(where outcome='updated'),'unchanged',count(*) filter(where outcome='unchanged'),
  'repeat',count(*) filter(where outcome='repeat'),'review',count(*) filter(where outcome='review')) into totals
  from public.glbd_ag_import_rows where batch_id=batch;
 update public.glbd_ag_imports set summary=totals where id=batch;
 drop table pg_temp.ag_parts_work,pg_temp.ag_parts_input;
 return totals || '{"replayed":false}';
end $$;
revoke all on function private.glbd_ag_import(jsonb) from public,anon,authenticated,service_role;

create function private.glbd_ag_undo(batch uuid) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare previous timestamptz; removed int; restored int;
begin
 lock table public.glbd_ag_parts in share row exclusive mode;
 select rolled_back_at into previous from public.glbd_ag_imports where id=batch for update;
 if not found then raise exception 'Unknown batch'; end if;
 if previous is not null then return jsonb_build_object('already_rolled_back',true); end if;
 if exists(select 1 from public.glbd_ag_import_rows r left join public.glbd_ag_parts p on p.id=r.part_id
   where r.batch_id=batch and r.outcome in ('created','updated') and r.after_row is distinct from to_jsonb(p))
 then raise exception 'Rollback conflict: a catalogue card changed after import'; end if;
 if exists(select 1 from public.glbd_ag_import_rows r join public.glbd_ag_import_rows later on later.part_id=r.part_id and later.batch_id<>batch
   join public.glbd_ag_imports lb on lb.id=later.batch_id join public.glbd_ag_imports owner_batch on owner_batch.id=r.batch_id
   where r.batch_id=batch and r.outcome in ('created','updated') and lb.rolled_back_at is null and lb.imported_at>owner_batch.imported_at)
 then raise exception 'Rollback conflict: another active import references a changed card'; end if;
 delete from public.glbd_ag_parts p using public.glbd_ag_import_rows r where r.batch_id=batch and r.outcome='created' and r.part_id=p.id;
 get diagnostics removed=row_count;
 update public.glbd_ag_parts p set name=r.before_row->>'name',category_id=(r.before_row->>'category_id')::smallint,
   article=r.before_row->>'article',candidate=r.before_row->>'candidate',barcode=r.before_row->>'barcode',source_key=r.before_row->>'source_key'
  from public.glbd_ag_import_rows r where r.batch_id=batch and r.outcome='updated' and r.part_id=p.id;
 get diagnostics restored=row_count;
 update public.glbd_ag_imports set rolled_back_at=clock_timestamp() where id=batch;
 return jsonb_build_object('removed',removed,'restored',restored);
end $$;
revoke all on function private.glbd_ag_undo(uuid) from public,anon,authenticated,service_role;

create function public.glbd_ag_browse(q text default '', category int default -1, page_number int default 0)
returns table (id uuid,name text,category_id smallint,article text,candidate text,brand text,compatibility text,
  description text,barcode text,revision bigint,total bigint)
language sql stable security invoker set search_path='' as $$
 select p.id,p.name,p.category_id,p.article,p.candidate,p.brand,p.compatibility,p.description,p.barcode,p.revision,count(*) over()
 from public.glbd_ag_parts p where (category=-1 or coalesce(p.category_id,0)=category)
 and (btrim(q)='' or strpos(lower(p.name),lower(btrim(q)))>0 or lower(p.article)=lower(btrim(q)))
 order by (lower(p.article)=lower(btrim(q))) desc nulls last,p.name,p.id
 limit 30 offset (greatest(0,least(100000,page_number))*30);
$$;
create function public.glbd_ag_sections()
returns table(id int,name text,total bigint) language sql stable security invoker set search_path='' as $$
 select c.id::int,c.name,count(p.id) from public.glbd_ag_categories c left join public.glbd_ag_parts p on p.category_id=c.id
 group by c.id,c.name
 union all select 0,'Категория на проверку',count(*) from public.glbd_ag_parts where category_id is null
 order by 1;
$$;
revoke all on function public.glbd_ag_browse(text,int,int), public.glbd_ag_sections() from public,anon,service_role;
grant execute on function public.glbd_ag_browse(text,int,int), public.glbd_ag_sections() to authenticated;
