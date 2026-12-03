/* PostgreSQL release rehearsal on a disposable, socket-only fixture. See the
 * release report for the schema that was reconstructed and its limitations. */
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const { Client } = require("pg");

const [host, database, user, port] = process.argv.slice(2);
if (
  !host?.startsWith("/tmp/") ||
  !/^mtm_rehearsal(?:_[a-z0-9]+)?$/.test(database) ||
  !user ||
  !/^\d+$/.test(port)
) {
  throw Error(
    "Pass the Unix socket directory, disposable mtm_rehearsal database, user and port.",
  );
}
const migration = [
  "20261028041116_mtm_v1_catalog_stock.sql",
  "20261203151529_mtm_glbd_part_binding.sql",
  "20261203152937_mtm_pilot_warehouse_scope.sql",
].map((name) => readFileSync("supabase/migrations/" + name, "utf8")).join("\n");
const pause = readFileSync(
  "docs/project-live/mtm-release/pause-writes.sql",
  "utf8",
);
const resume = readFileSync(
  "docs/project-live/mtm-release/resume-writes.sql",
  "utf8",
);
const config = {
  host,
  database,
  user,
  port: Number(port),
  statement_timeout: 15000,
};
const connections = [];
const ids = Object.fromEntries(
  ["company", "keeper", "admin", "warehouse", "ordinary", "part"].map((key) => [
    key,
    randomUUID(),
  ]),
);

async function client() {
  const c = new Client(config);
  await c.connect();
  connections.push(c);
  return c;
}
async function scalar(c, sql, args = []) {
  const { rows } = await c.query(sql, args);
  assert.equal(rows.length, 1);
  return Object.values(rows[0])[0];
}
async function tx(c, work) {
  await c.query("begin");
  try {
    const result = await work();
    await c.query("commit");
    return result;
  } catch (e) {
    await c.query("rollback");
    throw e;
  }
}
async function actor(c, id) {
  await c.query("select set_config('request.jwt.claim.sub',$1,false)", [id]);
  await c.query("set role authenticated");
}
async function untilBlocked(observer, waiter, blocker) {
  for (let i = 0; i < 700; i++) {
    if (
      await scalar(observer, "select $2::int = any(pg_blocking_pids($1))", [
        waiter.processID,
        blocker.processID,
      ])
    )
      return;
    await delay(10);
  }
  throw Error("Did not observe expected independent sessions blocking");
}
async function genericDocument(c, product, quantity, direction, warehouse = ids.warehouse) {
  const id = randomUUID();
  const uom = product === ids.ordinary ? "kg" : "pcs";
  const input = direction === "in";
  await c.query(
    `insert into public.inventory_transactions(id,company_id,warehouse_id,product_id,quantity,transaction_type,date,notes,user_id,
    movement_type,status,source_warehouse_id,destination_warehouse_id,operation_datetime,responsible_user_id,confirmed_at,
    quantity_input,input_uom,base_quantity_kg,base_quantity,base_uom,mass_kg,batch_class,unit_source,unit_contract_version)
    values($1,$2,$3,$4,$5::numeric,$6,current_date,'synthetic control',$7,$8,'confirmed',$9,$10,now(),$7,now(),
    $5,$11,$12,$5,$11,$12,'material','synthetic input',2)`,
    [
      id,
      ids.company,
      warehouse,
      product,
      quantity,
      direction,
      ids.keeper,
      input ? "receipt" : "issue",
      input ? null : warehouse,
      input ? warehouse : null,
      uom,
      uom === "kg" ? quantity : null,
    ],
  );
  return id;
}
async function postGeneric(c, id) {
  return scalar(c, "select public.post_inventory_transaction_to_ledger($1)", [
    id,
  ]);
}
async function postMtm(c, kind, quantity) {
  const request = {
    kind,
    warehouse_id: ids.warehouse,
    product_id: ids.part,
    quantity: String(quantity),
    uom: "pcs",
    purpose: "Synthetic controlled rehearsal",
    recipient_id: null,
    asset_kind: null,
    asset_id: null,
    task_id: null,
    original_issue_id: null,
  };
  return scalar(c, "select public.mtm_post_operation_v1($1,$2,$3::jsonb)", [
    ids.company,
    randomUUID(),
    JSON.stringify(request),
  ]);
}
async function rows(c, table, id) {
  return scalar(
    c,
    `select md5(coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text,'[]')) from public.${table} t where company_id=$1${id ? " and product_id=$2" : ""}`,
    id ? [ids.company, id] : [ids.company],
  );
}
async function main() {
  const db = await client(),
    a = await client(),
    b = await client();
  assert.equal(
    await scalar(db, "select current_setting('listen_addresses')"),
    "",
  );
  assert.equal(await scalar(db, "select current_database()"), database);
  assert.equal(
    await scalar(db, "select count(*)::int from public.companies"),
    0,
  );
  assert.equal(
    await scalar(db, "select to_regclass('public.mtm_catalog')::text"),
    null,
  );
  await db.query("insert into public.companies(id) values($1)", [ids.company]);
  await db.query(
    "insert into public.profiles(id,company_id,role,status,full_name) values($1,$3,'warehouse_operator','active','Test warehouse'),($2,$3,'company_admin','active','Test admin')",
    [ids.keeper, ids.admin, ids.company],
  );
  await db.query(
    "insert into public.warehouses(id,company_id,name,warehouse_type,place_type,archived,is_archived) values($1,$2,'Test warehouse','universal','WAREHOUSE',false,false)",
    [ids.warehouse, ids.company],
  );
  await db.query(
    "insert into public.products(id,user_id,company_id,name,type,base_uom,unit,is_active,archived) values($1,$2,$3,'Synthetic control fertilizer','fertilizer','kg','kg',true,false)",
    [ids.ordinary, ids.keeper, ids.company],
  );
  await actor(b, ids.keeper);
  const first = await genericDocument(db, ids.ordinary, 5, "in");
  assert.equal(await postGeneric(b, first), 1);
  const selectedPart = randomUUID();
  await db.query(
    "insert into public.glbd_ag_parts(id,name,article) values($1,'Synthetic global part','TEST-ONLY')",
    [selectedPart],
  );
  async function protectedSourceRows() {
    return {
      products: await scalar(
        db,
        "select md5(to_jsonb(p)::text) from public.products p where id=$1",
        [ids.ordinary],
      ),
      globalPart: await scalar(
        db,
        "select md5(to_jsonb(p)::text) from public.glbd_ag_parts p where id=$1",
        [selectedPart],
      ),
    };
  }
  const unchangedSource = await protectedSourceRows();
  const original = await rows(db, "stock_ledger_entries", ids.ordinary);
  const originalDoc = await rows(db, "inventory_transactions", ids.ordinary);
  const beforeConstraint = await scalar(
    db,
    "select pg_get_constraintdef(oid) from pg_constraint where conrelid='public.products'::regclass and conname='products_type_check'",
  );

  await a.query("begin");
  await a.query("select id from public.products where id=$1 for share", [
    ids.ordinary,
  ]);
  const blockedMigration = assert.rejects(
    tx(db, () => db.query(migration)),
    { code: "55P03" },
  );
  await untilBlocked(b, db, a);
  await blockedMigration;
  await a.query("rollback");
  assert.equal(
    await scalar(db, "select to_regclass('public.mtm_catalog')::text"),
    null,
  );
  assert.equal(
    beforeConstraint,
    await scalar(
      db,
      "select pg_get_constraintdef(oid) from pg_constraint where conrelid='public.products'::regclass and conname='products_type_check'",
    ),
  );
  console.log(
    "PASS: conflicting products lock causes bounded migration failure and leaves previous DDL intact",
  );
  await db.query("begin");
  await db.query(migration);
  const held = (
    await a.query(
      `select c.relname as name,l.mode from pg_locks l
    join pg_class c on c.oid=l.relation join pg_namespace n on n.oid=c.relnamespace
    where l.pid=$1 and l.granted and n.nspname='public' and c.relkind='r'
    and c.relname not like 'mtm_%' and l.mode in
    ('AccessExclusiveLock','ShareRowExclusiveLock','ExclusiveLock','ShareLock')
    order by c.relname,l.mode`,
      [db.processID],
    )
  ).rows;
  assert.ok(
    held.some(
      (row) => row.name === "products" && row.mode === "AccessExclusiveLock",
    ),
  );
  assert.ok(
    held.some(
      (row) =>
        row.name === "stock_ledger_entries" &&
        row.mode === "ShareRowExclusiveLock",
    ),
  );
  console.log(
    "Held on shared fixture tables until commit:",
    held.map((row) => row.name + "=" + row.mode).join(", "),
  );
  await db.query("rollback");
  assert.equal(
    await scalar(db, "select to_regnamespace('mtm_private')::text"),
    null,
  );
  assert.equal(
    beforeConstraint,
    await scalar(
      db,
      "select pg_get_constraintdef(oid) from pg_constraint where conrelid='public.products'::regclass and conname='products_type_check'",
    ),
  );
  assert.equal(original, await rows(db, "stock_ledger_entries", ids.ordinary));
  await tx(db, () => db.query(migration));
  for (const table of [
    "mtm_catalog",
    "mtm_catalog_history",
    "mtm_stock_operations",
    "mtm_stock_minimums",
    "mtm_stock_minimum_history",
  ])
    assert.equal(
      await scalar(db, `select count(*)::int from public.${table}`),
      0,
    );
  assert.equal(original, await rows(db, "stock_ledger_entries", ids.ordinary));
  assert.equal(
    originalDoc,
    await rows(db, "inventory_transactions", ids.ordinary),
  );
  assert.deepEqual(await protectedSourceRows(), unchangedSource);
  console.log(
    "PASS: full DDL rollback and subsequent install preserve existing control rows; all five MTM tables start empty",
  );

  await db.query(
    "insert into public.products(id,user_id,company_id,name,type,base_uom,unit,is_active,archived) values($1,$2,$3,'Synthetic part','material','pcs','pcs',true,false)",
    [ids.part, ids.keeper, ids.company],
  );
  assert.equal(await scalar(db, "select count(*)::int from mtm_private.pilot_warehouse"), 0);
  await db.query("insert into mtm_private.pilot_warehouse(company_id,warehouse_id) values($1,$2)", [ids.company, ids.warehouse]);
  const metadata = {
    category: "part",
    part_number: null,
    barcode: null,
    internal_code: null,
    specifications: "Synthetic part",
    accounting_unit_note: "Pieces",
    applicability: [],
  };
  await actor(a, ids.admin);
  await a.query("select public.mtm_catalog_save_v1($1,$2,0,$3::jsonb)", [
    ids.company,
    ids.part,
    JSON.stringify(metadata),
  ]);
  await actor(a, ids.keeper);
  await postMtm(a, "receipt", 10);
  const otherWarehouse = randomUUID();
  await db.query("insert into public.warehouses(id,company_id,name,warehouse_type,place_type,archived,is_archived) values($1,$2,'Second synthetic store','universal','WAREHOUSE',false,false)",[otherWarehouse, ids.company]);
  const outside = await genericDocument(db, ids.part, 2, "in", otherWarehouse);
  await b.query("begin isolation level repeatable read");
  assert.equal(await postGeneric(b, outside), 1);
  await b.query("commit");
  console.log("PASS: existing receipt of the same registered part at a different warehouse bypasses MTM isolation and balance rules");
  const pending = await genericDocument(db, ids.part, 6, "out");
  await a.query("begin");
  await postMtm(a, "issue", 6);
  const ordinary = await genericDocument(db, ids.ordinary, 1, "out");
  assert.equal(await postGeneric(b, ordinary), 1);
  const rejection = assert.rejects(postGeneric(b, pending), {
    code: "23514",
    message: "MTM_INSUFFICIENT_STOCK",
  });
  await untilBlocked(db, b, a);
  await a.query("commit");
  await rejection;
  assert.equal(
    await scalar(
      db,
      "select count(*)::int from public.stock_ledger_entries where reason_ref_id=$1",
      [pending],
    ),
    0,
  );
  assert.equal(
    await scalar(
      db,
      "select sum(delta_qty_signed)::int from public.stock_ledger_entries where product_id=$1 and warehouse_id=$2",
      [ids.part, ids.warehouse],
    ),
    4,
  );
  console.log(
    "PASS: ordinary product posts while MTM transaction is open; second writer on same registered part waits and refuses overspend after commit",
  );

  await postMtm(a, "receipt", 6);
  const second = await genericDocument(db, ids.part, 6, "out");
  await b.query("begin");
  assert.equal(await postGeneric(b, second), 1);
  const reversed = assert.rejects(postMtm(a, "issue", 6), {
    code: "23514",
    message: "MTM_INSUFFICIENT_STOCK",
  });
  await untilBlocked(db, a, b);
  await b.query("commit");
  await reversed;
  assert.equal(
    await scalar(
      db,
      "select sum(delta_qty_signed)::int from public.stock_ledger_entries where product_id=$1 and warehouse_id=$2",
      [ids.part, ids.warehouse],
    ),
    4,
  );
  console.log(
    "PASS: reversed arrival order also preserves positive stock and rolls back the losing warehouse operation",
  );

  await a.query("begin");
  await postMtm(a, "receipt", 1);
  const pauseDone = db.query(pause);
  await untilBlocked(b, db, a);
  await a.query("commit");
  await pauseDone;
  async function capability() {
    return (await scalar(b, "select public.mtm_stock_list_v1($1,$2,'',false,0,25)", [ids.company, ids.warehouse])).can_write;
  }
  assert.equal(await capability(), false);
  const protectedTables = [
    "mtm_catalog",
    "mtm_catalog_history",
    "mtm_stock_operations",
    "inventory_transactions",
    "stock_ledger_entries",
  ];
  const before = await Promise.all(
    protectedTables.map((t) => rows(db, t, ids.part)),
  );
  await assert.rejects(postMtm(a, "receipt", 2), {
    code: "55000",
    message: "MTM_WRITES_PAUSED",
  });
  await assert.rejects(
    a.query("select public.mtm_set_minimum_v1($1,$2,$3,'1',0)", [
      ids.company,
      ids.warehouse,
      ids.part,
    ]),
    { code: "55000", message: "MTM_WRITES_PAUSED" },
  );
  await actor(a, ids.admin);
  await assert.rejects(
    a.query("select public.mtm_catalog_save_v1($1,$2,1,$3::jsonb)", [
      ids.company,
      ids.part,
      JSON.stringify(metadata),
    ]),
    { code: "55000", message: "MTM_WRITES_PAUSED" },
  );
  assert.deepEqual(
    await Promise.all(protectedTables.map((t) => rows(db, t, ids.part))),
    before,
  );
  assert.equal(
    await scalar(db, "select count(*)::int from public.mtm_stock_minimums"),
    0,
  );
  const view = await scalar(
    b,
    "select public.mtm_operations_list_v1($1,$2,$3,0,25)",
    [ids.company, ids.warehouse, ids.part],
  );
  assert.ok(view.total > 0);
  const ordinaryDuringPause = await genericDocument(db, ids.ordinary, 1, "in");
  assert.equal(await postGeneric(b, ordinaryDuringPause), 1);
  await db.query(pause);
  await db.query(resume);
  await db.query(resume);
  assert.equal(await capability(), true);
  await actor(a, ids.keeper);
  await postMtm(a, "receipt", 1);
  assert.equal(
    await scalar(
      db,
      "select sum(delta_qty_signed)::int from public.stock_ledger_entries where product_id=$1 and warehouse_id=$2",
      [ids.part, ids.warehouse],
    ),
    6,
  );
  console.log(
    "PASS: in-flight MTM writer drains, selective pause aborts all three MTM writers atomically, ordinary posting and history remain available; resume succeeds",
  );
}
main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.allSettled(connections.map((c) => c.end()));
  });
