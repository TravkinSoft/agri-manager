// Run against the disposable, schema-only Unix-socket fixture described in the release notes.
// Next route handlers, ACL and SQL are real. The login and PostgREST transport are test adapters.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { Client } = require("pg");
const { NextRequest } = require("next/server");
require("tsx/cjs");

assert.ok(process.env.PGHOST?.startsWith("/tmp/"), "A local PostgreSQL socket is required");
assert.ok(/^mtm_[a-z_]+$/.test(process.env.PGDATABASE || ""), "Use a disposable mtm_ fixture database");
const db = new Client({ host: process.env.PGHOST, database: process.env.PGDATABASE,
  port: Number(process.env.PGPORT), user: process.env.PGUSER, ssl: false });
const farm = randomUUID(), otherFarm = randomUUID();
const admin = randomUUID(), keeper = randomUUID(), viewer = randomUUID(), mechanic = randomUUID(), foreignKeeper = randomUUID();
const warehouse = randomUUID(), secondStore = randomUUID(), foreignStore = randomUUID(), machine = randomUUID();
const part = randomUUID(), otherPart = randomUUID(), product = randomUUID(), localProduct = randomUUID(), foreignProduct = randomUUID();
let actor;
async function as(id, role, companyId = farm) {
  actor = { id, role, companyId, isImpersonating: false };
  await db.query("reset role");
  await db.query("select set_config('request.jwt.claim.sub',$1,true)", [id]);
  await db.query("set local role authenticated");
}
const rpcNames = new Set(["mtm_bind_glbd_part_v1","mtm_stock_list_v1","mtm_post_operation_v1","mtm_operations_list_v1"]);
async function read(query, values) {
  // PostgREST gives each request its own transaction error boundary.
  await db.query("savepoint api_request");
  try {
    const result = await db.query(query, values);
    await db.query("release savepoint api_request");
    return { data: result.rows[0]?.value ?? null, error: null };
  } catch (error) {
    await db.query("rollback to savepoint api_request");
    await db.query("release savepoint api_request");
    return { data: null, error: { message: error.message, code: error.code } };
  }
}
const transport = {
  from(table) {
    assert.ok(["profiles","glbd_ag_parts"].includes(table));
    return { select(fields) {
      assert.ok(["id, company_id, role, status","id,name,article,revision"].includes(fields));
      return { eq(key,id) {
        assert.equal(key,"id");
        return { maybeSingle: () => read("select row_to_json(t) value from (select "+fields+" from public."+table+" where id=$1) t", [id]) };
      }};
    }};
  },
  rpc(name, args) {
    assert.ok(rpcNames.has(name));
    const named = Object.keys(args).map((key,i) => {
      assert.match(key,/^p_[a-z_]+$/);
      return key+" => $"+(i+1);
    });
    return read("select public."+name+"("+named.join(",")+") as value", Object.values(args));
  },
};
class SessionAuthError extends Error {
  constructor(message,status) { super(message); this.status = status; }
}
const sessionPath = require.resolve("../lib/auth/server-session.ts");
require.cache[sessionPath] = { id: sessionPath, filename: sessionPath, loaded: true, exports: {
  SessionAuthError, getServerActorFromSession: async () => actor, getUserScopedClientFromRequest: async () => transport,
  resolveCompanyForActor: (current, requested) => requested ?? current.companyId,
}};
const binding = require("../app/api/mtm/glbd-binding/route.ts");
const stock = require("../app/api/mtm/stock/route.ts");
const operations = require("../app/api/mtm/operations/route.ts");
async function request(route, path, method, query, body, key, status = 200) {
  const url = new URL("/api/mtm/"+path, "http://localhost");
  for (const [k,v] of Object.entries(query || {})) url.searchParams.set(k,v);
  const headers = { "content-type": "application/json" };
  if (key) headers["Idempotency-Key"] = key;
  const res = await route[method](new NextRequest(url, { method, headers, body: body ? JSON.stringify(body) : undefined }));
  const data = await res.json();
  assert.equal(res.status, status, method+" "+path+": "+JSON.stringify(data));
  return data;
}
const link = (body,status) => request(binding,"glbd-binding","POST",{},body,null,status);
const balances = (companyId,warehouseId) => request(stock,"stock","GET",{companyId,warehouseId});
const payload = (kind,quantity) => ({
  companyId:farm, kind, quantity, warehouse_id:warehouse, product_id:product, uom:"pcs",
  purpose:"FLOW-MTM-PILOT-SYNTHETIC", asset_kind:null, asset_id:null, recipient_id:null, task_id:null, original_issue_id:null,
});
const post = (body,key,status) => request(operations,"operations","POST",{},body,key,status);
const bind = {companyId:farm, partId:part, productId:product, sourceRevision:1, catalogRevision:0};
async function run() {
  await db.connect();
  assert.equal((await db.query("show listen_addresses")).rows[0].listen_addresses,"");
  await db.query("begin");
  try {
    await db.query("insert into companies(id) values($1),($2)",[farm,otherFarm]);
    for (const [id,role,company] of [[admin,"global_admin",farm],[keeper,"warehouse_operator",farm],[viewer,"company_admin",farm],[mechanic,"mechanic_operator",farm],[foreignKeeper,"warehouse_operator",otherFarm]]) {
      await db.query("insert into profiles(id,company_id,role,status,full_name) values($1,$2,$3,'active','Synthetic role')",[id,company,role]);
    }
    await db.query("grant select(id,company_id,role,status) on profiles to authenticated"); // synthetic self-profile transport
    await db.query("insert into global_admin_company_contexts(user_id,company_id) values($1,$2)",[admin,farm]);
    for (const [id,company] of [[warehouse,farm],[secondStore,farm],[foreignStore,otherFarm]]) {
      await db.query("insert into warehouses(id,company_id,name,warehouse_type,place_type,archived,is_archived) values($1,$2,'Fixture','universal','WAREHOUSE',false,false)",[id,company]);
    }
    await db.query("insert into reference_machines(id,company_id,name,archived,is_active) values($1,$2,'Fixture tractor',false,true)",[machine,farm]);
    for (const [id,company] of [[product,null],[localProduct,farm],[foreignProduct,otherFarm]]) {
      await db.query("insert into products(id,company_id,user_id,name,type,unit,base_uom,archived,is_active) values($1,$2,$3,'Equal synthetic names','material','pcs','pcs',false,true)",[id,company,admin]);
    }
    await db.query("insert into glbd_ag_parts(id,name,article) values($1,'Synthetic part','0001-A'),($2,'Synthetic part','0001-B')",[part,otherPart]);

    await as(admin,"global_admin");
    assert.equal((await balances(farm,warehouse)).can_operate,false);
    await link(bind,403);
    await db.query("reset role");
    assert.equal((await db.query("select count(*)::int n from company_product_links")).rows[0].n,0);
    assert.equal((await read("insert into mtm_private.pilot_warehouse(company_id,warehouse_id) values($1,$2)",[farm,foreignStore])).error.code,"23514");
    await db.query("insert into mtm_private.pilot_warehouse(company_id,warehouse_id) values($1,$2)",[farm,warehouse]);
    assert.equal((await read("insert into mtm_private.pilot_warehouse(company_id,warehouse_id) values($1,$2)",[farm,secondStore])).error.code,"23505");
    await as(admin,"global_admin");
    assert.equal((await read("select * from mtm_private.pilot_warehouse",[])).error.code,"42501");
    const selected = await request(binding,"glbd-binding","GET",{companyId:farm,partId:part});
    assert.equal(selected.id,part);
    await link({...bind,sourceRevision:2},409);
    await link({...bind,productId:foreignProduct},409);
    await link({...bind,companyId:otherFarm},403);
    const first = (await link(bind)).item;
    assert.equal(first.glbd_ag_part_id,part);
    assert.equal(first.product_id,product);
    const replay = (await link(bind)).item;
    assert.equal(replay.revision,first.revision);
    await link({...bind,productId:localProduct},409);
    await link({...bind,partId:otherPart,catalogRevision:first.revision},409);
    assert.equal((await link({...bind,partId:otherPart,productId:localProduct})).item.product_id,localProduct);
    assert.equal((await db.query("select count(*)::int n from company_product_links where company_id=$1",[farm])).rows[0].n,1);
    console.log("PASS GLBD RLS, exact IDs, version conflict, idempotent binding, local and existing global product paths");
    for (const [id,role] of [[viewer,"company_admin"],[mechanic,"mechanic_operator"],[keeper,"warehouse_operator"]]) {
      await as(id,role);
      assert.equal((await db.query("select count(*)::int n from public.glbd_ag_parts where id=$1",[part])).rows[0].n,0);
      await request(binding,"glbd-binding","GET",{companyId:farm,partId:part},null,null,403);
      await link(bind,403);
      const targetStock = await balances(farm,warehouse);
      assert.equal(targetStock.can_operate, id===keeper);
      assert.equal(Number(targetStock.items.find(x=>x.product_id===product).balance),0);
      if(id!==keeper) await post(payload("receipt","10"),randomUUID(),403);
    }
    await as(keeper,"warehouse_operator");
    assert.equal((await balances(farm,secondStore)).can_operate,false);
    await post({...payload("receipt","10"),warehouse_id:secondStore},randomUUID(),403);
    const minimum = await read("select public.mtm_set_minimum_v1($1,$2,$3,'2',0)",[farm,secondStore,product]);
    assert.equal(minimum.error.code,"42501");
    const receiptId = randomUUID(), issueId = randomUUID(), returnId = randomUUID();
    const receipt = payload("receipt","10");
    const issue = {...payload("issue","4"),asset_kind:"machine",asset_id:machine};
    const back = {...payload("return","1"),original_issue_id:issueId};
    for (const [body,id,expected] of [[receipt,receiptId,10],[issue,issueId,6],[back,returnId,7]]) {
      const saved = (await post(body,id)).operation;
      assert.equal(saved.id,id);
      assert.equal((await post(body,id)).operation.id,id);
      const balance = await balances(farm,warehouse);
      assert.equal(Number(balance.items.find(x=>x.product_id===product).balance),expected);
    }
    const history = await request(operations,"operations","GET",{companyId:farm,warehouseId:warehouse,productId:product});
    assert.equal(history.total,3);
    const issued = history.items.find(x=>x.id===issueId), returned = history.items.find(x=>x.id===returnId);
    assert.equal(issued.asset_id,machine);
    assert.equal(returned.asset_id,machine);
    assert.equal(returned.original_issue_id,issueId);
    assert.equal(Number(issued.quantity)-Number(returned.quantity),3);
    assert.ok(history.items.every(x=>x.created_at && x.ledger_entry_id && x.inventory_transaction_id));
    assert.equal(Number((await balances(farm,secondStore)).items.find(x=>x.product_id===product).balance),0);
    await as(foreignKeeper,"warehouse_operator",otherFarm);
    assert.equal((await balances(otherFarm,foreignStore)).items.length,0);
    await request(operations,"operations","GET",{companyId:farm,warehouseId:warehouse,productId:product},null,null,403);
    await post(issue,randomUUID(),403);
    assert.equal((await balances(otherFarm,foreignStore)).can_operate,false);
    await db.query("reset role");
    for(const table of ["mtm_stock_operations","inventory_transactions","stock_ledger_entries","mtm_stock_minimums"]) {
      assert.equal((await db.query("select count(*)::int n from public."+table+" where warehouse_id=$1",[secondStore])).rows[0].n,0);
    }
    console.log("PASS role capability, GLBD → product → one warehouse 0/10/6/7, three documents, machine net 3, replay and company separation");
  } finally {
    await db.query("rollback");
    await db.end();
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
