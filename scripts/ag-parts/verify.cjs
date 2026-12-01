// Run against an isolated in-memory PostgreSQL engine and a prepared workbook.
const { PGlite } = require('@electric-sql/pglite');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function verify() {
 const payload = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
 const db = new PGlite();
 const check = async (sql, params=[]) => (await db.query(sql, params)).rows;
 const run = async () => (await check('select private.glbd_ag_import($1::jsonb) result', [JSON.stringify(payload)]))[0].result;
 const undo = async id => (await check('select private.glbd_ag_undo($1::uuid) result', [id]))[0].result;
 await db.exec("create role anon; create role authenticated; create role service_role; create schema private; create function private.is_active_global_admin() returns boolean language sql as $$select current_setting('fixture.active_admin',true)='yes'$$;");
 await db.exec(fs.readFileSync(path.resolve(__dirname,'../../supabase/migrations/20261201090100_glbd_ag_parts.sql'),'utf8'));
 const sample=payload.rows.find(r=>r.a && !r.flag);
 const seed=(await check("insert into public.glbd_ag_parts(name,article,source_key,brand,compatibility,description) values ('QA prior name',$1,$2,'QA brand','QA fit','QA note') returning id",[sample.a,sample.k]))[0].id;
 const outside=(await check("insert into public.glbd_ag_parts(name) values('QA outside workbook') returning id"))[0].id;
 const first=await run();
 assert.equal(first.lines,6880);assert.equal(first.updated,1);assert.equal(first.repeat,1);
 assert.equal(first.created+first.updated+first.unchanged+first.repeat+first.review,6880);
 assert.ok(first.review>=501);
 const card=(await check('select * from public.glbd_ag_parts where id=$1',[seed]))[0];
 assert.equal(card.name,sample.t);assert.equal(card.brand,'QA brand');assert.equal(card.description,'QA note');assert.equal(card.compatibility,'QA fit');
 const replay=await run();assert.equal(replay.replayed,true);assert.equal(replay.batch,first.batch);
 assert.equal((await check('select revision from public.glbd_ag_parts where id=$1',[seed]))[0].revision,card.revision);
 const examples=await check('select line,outcome,part_id,first_line from public.glbd_ag_import_rows where batch_id=$1 and line in (31,32,5278,5279) order by line',[first.batch]);
 assert.notEqual(examples[0].part_id,examples[1].part_id);assert.equal(examples[3].part_id,examples[2].part_id);assert.equal(examples[3].first_line,5278);
 assert.ok((await check('select * from public.glbd_ag_browse($1,-1,0)',[sample.a])).some(r=>r.id===seed));
 // A concurrent edit must abort the entire rollback (including new rows).
 await db.exec('begin');
 await check("update public.glbd_ag_parts set description='changed' where id=$1",[seed]);
 await assert.rejects(undo(first.batch),/Rollback conflict/);
 await db.exec('rollback');
 assert.equal((await check('select count(*)::int n from public.glbd_ag_parts'))[0].n, first.created+2);
 await db.exec("grant usage on schema private to authenticated; set role authenticated; set fixture.active_admin='no';");
 assert.equal((await check('select count(*)::int n from public.glbd_ag_parts'))[0].n,0);
 assert.equal((await check("update public.glbd_ag_parts set name='unrelated' where id=$1 returning id",[seed])).length,0);
 await db.exec("set fixture.active_admin='yes';");
 assert.equal((await check('select id from public.glbd_ag_parts where id=$1',[seed])).length,1);
 await db.exec('reset role');
 const undone=await undo(first.batch);
 assert.deepEqual(undone,{removed:first.created,restored:1});
 assert.equal((await check('select name from public.glbd_ag_parts where id=$1',[seed]))[0].name,'QA prior name');
 assert.equal((await check('select name from public.glbd_ag_parts where id=$1',[outside]))[0].name,'QA outside workbook');
 assert.equal((await undo(first.batch)).already_rolled_back,true);
 assert.equal((await check('select count(*)::int n from public.glbd_ag_parts'))[0].n,2);
 console.log(JSON.stringify({engine:'isolated PGlite',first,repeat:replay.replayed,rollback:undone,conflictProtected:true,accessChecked:true}));
 await db.close();
}
verify().catch(e=>{console.error(e.message);process.exitCode=1;});
