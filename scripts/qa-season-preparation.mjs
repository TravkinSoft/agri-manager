// Run with node scripts/qa-season-preparation.mjs. Always creates a disposable in-memory database.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const uuid = n => `73000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const [a, b, agronomist, admin, other, director, field, otherField, wheat, grass, season, earlier] =
  Array.from({ length: 12 }, (_, i) => uuid(i + 1));
export const year = new Date().getFullYear() + 1;
export const planned = [
  { kind: "crop", cropId: wheat, area: 50 }, { kind: "fallow", cropId: null, area: 20 },
  { kind: "perennial", cropId: grass, area: 20 },
];

export async function fixture() {
  const db = new PGlite();
  await db.exec(`
    create role authenticated; create role anon; create role service_role; create schema auth;
    create function auth.uid() returns uuid language sql stable as
      $$select nullif(current_setting('fixture.actor',true),'')::uuid$$;
    grant usage on schema auth to authenticated;
    create table companies(id uuid primary key);
    create table profiles(id uuid primary key, role text, status text, company_id uuid);
    create function get_user_company_id() returns uuid language sql stable as
      $$select company_id from public.profiles where id=auth.uid() and status='active'$$;
    create table fields(id uuid primary key, company_id uuid, name text, notes text, area numeric, archived boolean);
    create table seasons(id uuid primary key, company_id uuid, year int, archived boolean);
    create table crop_categories(id uuid primary key, slug text);
    create table crops(id uuid primary key, company_id uuid, name text, name_ru text, category_id uuid,
      subcategory text, archived boolean default false, is_active boolean default true);
    create table crop_structure(id uuid primary key, company_id uuid, field_id uuid, season_id uuid, area numeric,
      crop_id uuid, land_use_type text, status text, archived boolean default false);
    create table operations(id int primary key, company_id uuid, field_id uuid, crop_structure_id uuid,
      operation_type text, date date, operation_config jsonb, archived boolean default false);
    create table field_boundaries(field_id uuid, geometry jsonb);
    create table field_material_consumptions(operation_id int, quantity numeric, unit text);
    create table tickets(operation_id int, net_weight numeric);
    create table operation_costs(operation_id int, amount numeric);
    grant select on all tables in schema public to authenticated;
    insert into companies values ('${a}'), ('${b}');
    insert into profiles values ('${agronomist}','agronomist','active','${a}'), ('${admin}','company_admin','active','${a}'),
      ('${other}','agronomist','active','${b}'), ('${director}','director','active','${a}');
    insert into seasons values ('${season}','${a}',${year-1},false), ('${earlier}','${a}',${year-2},true),
      ('${uuid(15)}','${b}',${year-1},false);
    insert into fields values ('${field}','${a}','Северное',null,100,false),
      ('${otherField}','${b}','Южное',null,24,false), ('${uuid(20)}','${a}','Архив',null,6,true);
    insert into crops(id,name,name_ru,subcategory) values ('${wheat}','Пшеница','Пшеница',null),
      ('${grass}','Люцерна','Люцерна','perennial');
    insert into crop_structure values
      ('${uuid(41)}','${a}','${field}','${season}',60,'${wheat}','crop','harvested',false),
      ('${uuid(42)}','${a}','${field}','${season}',20,null,'fallow','planned',false),
      ('${uuid(43)}','${a}','${field}','${season}',20,'${grass}','crop','growing',false),
      ('${uuid(44)}','${a}','${field}','${earlier}',100,'${wheat}','crop','harvested',false);
    insert into operations values
      (1,'${a}','${field}','${uuid(41)}','Уборка','${year-1}-09-01','{}',false),
      (2,'${a}','${field}','${uuid(44)}','Уборка','${year-2}-09-01','{}',false),
      (3,'${a}','${field}',null,'Подготовка','${year-2}-10-01','{"operation_params":{"season_id":"${season}"}}',false),
      (4,'${a}','${field}',null,'Без сезона','${year-1}-10-01','{}',false),
      (5,'${a}','${field}','${uuid(44)}','Спорная','${year-1}-11-01','{"season_id":"${season}"}',false);
    insert into field_material_consumptions values (1,15,'кг');
    insert into tickets values(1,1000);
    insert into operation_costs values(1,25000);
    insert into field_boundaries values('${field}','{"type":"Polygon","coordinates":[[[0,0],[0,1],[1,1],[0,0]]]}');
  `);
  await db.exec(`
    alter table crop_structure add column variety_id uuid, add column reproduction_id uuid, add column user_id uuid,
      add column notes text, add column irrigation_type text, add column row_spacing_m numeric,
      add column seed_spacing_cm numeric, add column updated_at timestamptz;
    create table varieties(id uuid primary key, crop_id uuid, company_id uuid, archived boolean, is_active boolean);
    create table crop_structure_mix_components(crop_structure_id uuid, company_id uuid, crop_id uuid,
      variety_id uuid, reproduction_id uuid, sort_order int, seed_rate_kg_ha numeric);
    alter table field_material_consumptions add column crop_structure_row_id uuid;
  `);
  // Install the actual current-season writer and its actor check from the repository.
  for (const [file, name] of [
    ["20260802020130_father_pilot_schema_v1.sql", "assert_operation_mutation_actor_v1"],
    ["20260817215725_crop_structure_optional_seed_identity.sql", "save_crop_structure_field_v5"],
    ["20260915104822_p0_crop_structure_history_safe_save.sql", "save_crop_structure_field_v6"],
  ]) {
    const source = await readFile(new URL("../supabase/migrations/" + file, import.meta.url), "utf8");
    const start = source.indexOf("create or replace function public." + name + "(");
    const end = source.indexOf("\n$$;", start);
    assert.ok(start >= 0 && end > start, name);
    await db.exec(source.slice(start, end + 4));
  }
  const migration = new URL("../supabase/migrations/20261203223230_season_preparation_drafts.sql", import.meta.url);
  await db.exec(await readFile(migration, "utf8"));
  return db;
}

export async function asUser(db, id, sql, params = []) {
  return db.transaction(async tx => {
    await tx.exec("set local role authenticated");
    await tx.query("select set_config('fixture.actor',$1,true)", [id]);
    return (await tx.query(sql, params)).rows;
  });
}

async function run() {
  const db = await fixture();
  const open = async (actor = agronomist, farm = a) =>
    (await asUser(db, actor, "select open_season_preparation($1,$2) as draft", [year, farm]))[0].draft;
  const save = async (rows, rev, area = 90, actor = agronomist, farm = a, fieldId = field) =>
    (await asUser(db, actor, "select save_season_preparation_field($1,$2,$3,$4,$5,$6) as rev",
      [year,farm,fieldId,rev,area,JSON.stringify(rows)]))[0].rev;
  // Same membership as the published report: matching structure or matching field.
  const report = id => asUser(db, agronomist, `
    select o.operation_type, count(*)::int as total_records, max(o.date)::text as last_date
    from operations o where o.company_id=$2 and not o.archived and exists (
      select from crop_structure cs where cs.company_id=$2 and cs.season_id=$1 and not cs.archived
        and (cs.id=o.crop_structure_id or cs.field_id=o.field_id))
    group by o.operation_type order by o.operation_type`, [id,a]);
  async function snapshot() {
    const tables = ["fields","seasons","crop_structure","operations","field_material_consumptions","tickets","operation_costs","field_boundaries","crops"];
    const rows = {};
    for (const table of tables) rows[table] = (await db.query(`select * from ${table} order by 1`)).rows;
    return { rows, report: await report(season), earlierReport: await report(earlier) };
  }
  try {
    const before = await snapshot();
    assert.equal(before.report.reduce((sum,row) => sum + row.total_records,0),5);
    assert.deepEqual(before.earlierReport,before.report);
    const first = await open();
    assert.deepEqual(first.fields.map(f => [f.id,f.referenceArea,f.rows]), [[field,100,[]]]);
    assert.deepEqual(first.fields[0].perennials,[grass]);
    assert.equal(first.fields[0].history.reduce((n,r) => n+r.area,0),100);
    assert.deepEqual(first, await open());
    assert.equal(await save(planned,0),1);
    assert.deepEqual(await snapshot(),before);
    assert.equal(await save(planned,0),1);
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual((await open(admin)).fields[0].rows,planned);
    await assert.rejects(save(planned,1,89), /превышает/);
    await assert.rejects(save([{kind:"perennial",cropId:wheat,area:20}],1), /травостоя/);
    await assert.rejects(save([{kind:"perennial",cropId:grass,area:21}],1), /травостоя/);
    await assert.rejects(save([{...planned[0],status:"harvested"}],1),/строка/);
    const changed = planned.map((r,i) => i === 0 ? {...r,area:49} : r);
    assert.equal(await save(changed,1,90,admin),2);
    assert.deepEqual(await snapshot(),before);
    await assert.rejects(save(planned,1),/другим пользователем/);
    assert.equal(await save(changed.slice(0,2),2),3);
    assert.deepEqual(await snapshot(),before);
    assert.equal(await save(planned,3),4);
    assert.deepEqual((await open()).fields[0].rows,planned);
    assert.deepEqual(await snapshot(),before);
    const secondFarm = await open(other,b);
    assert.deepEqual(secondFarm.fields.map(f=>[f.id,f.rows]), [[otherField,[]]]);
    await assert.rejects(open(other,a), /Нет доступа/);
    await assert.rejects(open(director,a), /Нет доступа/);
    await assert.rejects(save([],0,0,other,b,field), /no rows/);
    await assert.rejects(save([],4,0,director), /Нет доступа/);
    assert.equal((await asUser(db,other,"select * from season_preparation.field_plans where company_id=$1",[a])).length,0);
    assert.equal((await db.query("select count(*)::int as n from season_preparation.drafts")).rows[0].n,2);
    // The open source season can still change independently while its draft exists.
    const sourceRows = before.rows.crop_structure.filter(r => r.season_id === season)
      .map(r => ({...r, area: r.id === uuid(42) ? 19 : r.area}));
    await asUser(db,agronomist,"select save_crop_structure_field_v6($1,$2,$2,$3,$4,$5)",
      [a,agronomist,field,season,JSON.stringify(sourceRows)]);
    assert.equal(Number((await db.query("select area from crop_structure where id=$1",[uuid(42)])).rows[0].area),19);
    assert.deepEqual((await open()).fields[0].rows,planned);
    await db.query("insert into seasons values ($1,$2,$3,true)", [uuid(60),a,year]);
    await assert.rejects(save([],4,0), /Закрытый сезон/);
    console.log("PASS • open/reopen, split 50+20+20, edit/delete/retry, stale edits, limits, tenant + role isolation, no changes to source records/geometry/facts/reports, published report preserved, closed year");
  } finally { await db.close(); }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await run();
