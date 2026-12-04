// Use next build + next start for this test so the static crop-structure route matches production.
// Start Next locally with NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:3185 and a synthetic anon key.
// The browser routes only loopback traffic. Auth/REST are fixtures; draft RPCs execute the real SQL in PostgreSQL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { a, b, agronomist, other, admin, field, season, wheat, grass, asUser, fixture, year } from "./qa-season-preparation.mjs";

const { chromium } = await import(process.env.AGRONOM_PLAYWRIGHT_MODULE || "playwright");
const app = "http://127.0.0.1:3184";
const rest = "http://127.0.0.1:3185";
const db = await fixture();
await db.query("update fields set area=321 where id=$1", [field]);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });
const accounts = new Map([
  ["agronomist@example.test", { id: agronomist, company_id: a, role: "agronomist" }],
  ["admin@example.test", { id: admin, company_id: a, role: "company_admin" }],
  ["other@example.test", { id: other, company_id: b, role: "agronomist" }],
]);
const sessions = new Map();
async function login(email, prepare = true) {
  const context = await browser.newContext({
    serviceWorkers: "block",
    viewport: email.startsWith("agronomist@") ? {width: 390, height: 844} : {width: 1280, height: 860},
  });
  const page = await context.newPage();
  page.setDefaultTimeout(45000);
  page.on("pageerror", error => console.error("Browser:", error.message));
  await context.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    const respond = (value, status = 200) => route.fulfill({ status, json: value, headers: {
      "access-control-allow-origin": app,
      "access-control-allow-headers": "*", "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
    } });
    if (url.origin === app && !url.pathname.startsWith("/api/")) return route.continue();
    if (url.origin !== app && url.origin !== rest) return route.abort();
    if (req.method() === "OPTIONS") return respond({});
    const session = sessions.get((req.headers().authorization || "").replace(/^Bearer /, ""));
    if (url.origin === app) {
      if (url.pathname === "/api/auth/actor" && session) return respond({ actor: {
        id: session.profile.id, role: session.profile.role, companyId: session.profile.company_id,
      } });
      if (url.pathname === "/api/crop-structure/bootstrap" && session) {
        const farm = session.profile.company_id;
        if (url.searchParams.get("companyId") !== farm) return respond({error:"Denied"},403);
        const select = async sql => (await db.query(sql,[farm])).rows;
        const seasons = await select("select * from seasons where company_id=$1 and not archived order by year desc");
        return respond({
          companyId: farm, seasons, activeSeasonId: seasons[0]?.id,
          fields: await select("select id, name, area::float8 as area, notes from fields where company_id=$1 and not archived"),
          crops: await select("select * from crops where company_id=$1 or company_id is null"),
          cropStructure: await select("select cs.*, cs.area::float8 as area from crop_structure cs join seasons s on s.id=cs.season_id where cs.company_id=$1 and not s.archived"),
        });
      }
      return respond({error:"Unavailable in isolated agriculture fixture"},503);
    }
    if (url.pathname === "/auth/v1/token") {
      const body = req.postDataJSON(), profile = accounts.get(body.email);
      if (!profile || body.password !== "local-fixture") return respond({ message: "Denied" },403);
      const user = { id: profile.id, email: body.email, aud: "authenticated", role: "authenticated",
        app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() };
      const expiry = Math.floor(Date.now()/1000)+3600;
      const token = [ {alg:"HS256"}, {sub:user.id,exp:expiry}, randomUUID() ]
        .map(payload => Buffer.from(JSON.stringify(payload)).toString("base64url")).join(".");
      sessions.set(token, {profile,user});
      return respond({access_token:token, token_type:"bearer", expires_in:3600, expires_at:expiry, refresh_token:randomUUID(), user});
    }
    if (url.pathname === "/auth/v1/user" && session) return respond(session.user);
    if (url.pathname === "/rest/v1/profiles" && session) {
      const item = {...session.profile, status:"active", email:session.user.email, full_name:"QA"};
      return respond(req.headers().accept?.includes("vnd.pgrst.object") ? item : [item]);
    }
    if (session && url.pathname === "/rest/v1/seasons") {
      const query = await db.query("select * from seasons where company_id=$1 and not archived order by year desc", [session.profile.company_id]);
      return respond(query.rows);
    }
    if (session && url.pathname === "/rest/v1/crop_structure") {
      const selected = url.searchParams.get("season_id")?.replace(/^eq\./,"");
      if (!selected) return respond([]);
      const query = await db.query(`select cs.*, to_jsonb(c) as crops from crop_structure cs
        left join crops c on c.id=cs.crop_id where cs.company_id=$1 and cs.season_id=$2 and not cs.archived`,
        [session.profile.company_id,selected]);
      return respond(query.rows);
    }
    if (session && url.pathname === "/rest/v1/operations") {
      const query = await db.query(`select id,operation_type,date::text,field_id,crop_structure_id
        from operations where company_id=$1 and not archived order by date desc`, [session.profile.company_id]);
      return respond(query.rows);
    }
    if (url.pathname.endsWith("/rpc/open_season_preparation") || url.pathname.endsWith("/rpc/save_season_preparation_field")) {
      if (!session) return respond({message:"Sign in required"},401);
      const p = req.postDataJSON();
      const open = url.pathname.endsWith("/rpc/open_season_preparation");
      try {
        const rows = await asUser(db,session.profile.id,open ? "select open_season_preparation($1,$2) as value"
          : "select save_season_preparation_field($1,$2,$3,$4,$5,$6) as value",
          open ? [p.p_year,p.p_company_id] : [p.p_year,p.p_company_id,p.p_field_id,p.p_revision,p.p_available_area,JSON.stringify(p.p_rows)]);
        return respond(rows[0].value);
      } catch(err) { console.error("Fixture RPC:", err.message); return respond({message:err.message,code:err.code},400); }
    }
    return respond([]);
  });
  await page.goto(app + "/auth/login");
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill("local-fixture");
  await page.getByRole("button",{name:"Войти",exact:true}).click();
  await page.waitForURL(app+"/dashboard");
  if (!prepare) return {context,page};
  await page.getByRole("link",{name:"Подготовить сезон "+year}).click();
  await page.waitForURL(app+"/crop-structure?prepare="+year);
  await expectDraft(page);
  return {context,page};
}

async function expectDraft(page) {
  await page.getByRole("heading",{name:"Черновик сезона "+year,exact:true}).waitFor();
  await page.getByLabel("Поле",{exact:true}).waitFor();
  assert.equal(await page.getByRole("link",{name:"Подготовить сезон "+year}).count(),0);
  assert.equal(await page.getByTestId("crop-field-workspace").count(),0);
}

async function verifyNavigation() {
  const {page, context} = await login("agronomist@example.test",false);
  await page.setViewportSize({width:1440, height:900});
  const link = page.getByRole("link",{name:"Подготовить сезон "+year});
  const draftUrl = app+"/crop-structure?prepare="+year;
  const sourceArea = page.getByTestId("crop-field-workspace").getByText("321 га · сезон "+(year-1),{exact:true});
  await link.click();
  await expectDraft(page);
  await page.goBack();
  await page.waitForURL(app+"/dashboard");
  await link.waitFor();
  await page.goto(app+"/crop-structure");
  await sourceArea.waitFor();
  await link.click();
  await page.waitForURL(draftUrl);
  await expectDraft(page);
  await page.goBack();
  await sourceArea.waitFor();
  await page.goForward();
  await expectDraft(page);
  await page.reload();
  await expectDraft(page);
  await page.goto(draftUrl);
  await expectDraft(page);
  await page.getByText("Запланировано 0 из 321 га",{exact:true}).waitFor();
  assert.equal(await page.getByRole("group",{name:/^Участок \d+$/}).count(),0);
  await page.getByText(/Люцерна · 20 га/).waitFor();
  await page.getByText(/Пшеница · 60 га/).waitFor();

  const openRpc = "**/rest/v1/rpc/open_season_preparation";
  await page.route(openRpc, route => route.request().method() === "POST"
    ? route.fulfill({status:503,json:{message:"План временно недоступен"},headers:{"access-control-allow-origin":app}})
    : route.fallback());
  await page.reload();
  await page.getByRole("alert").filter({hasText:"Не удалось открыть черновик сезона "+year}).waitFor();
  assert.equal(await link.count(),0);
  assert.equal(await page.getByTestId("crop-field-workspace").count(),0);
  await page.unroute(openRpc);
  await page.getByRole("button",{name:"Повторить"}).click();
  await expectDraft(page);
  await context.close();
}

async function sourceReport(page, wheatHectares = 60) {
  await page.goto(app+"/analytics");
  await page.getByRole("cell",{name:"Люцерна",exact:true}).waitFor();
  await page.getByRole("cell",{name:"Подготовка",exact:true}).waitFor();
  const tables = await page.locator("main table").allTextContents();
  assert.ok(tables.some(text => text.includes("Пшеница") && text.includes(String(wheatHectares))));
  assert.ok(tables.some(text => text.includes("Без сезона")));
  return tables;
}

async function verifyFieldSelection(reportPage) {
  const areas = [99,111,116];
  const ids = areas.map(area => "99000000-0000-4000-8000-" + String(area).padStart(12,"0"));
  for (const [i, area] of areas.entries()) {
    await db.query("insert into fields values ($1,$2,$3,$4,$5,false)",
      [ids[i],a,`9-${i+1}`,JSON.stringify({original_field_key:"9"}),area]);
    await db.query("insert into crop_structure (id,company_id,field_id,season_id,area,crop_id,land_use_type,status,archived) values ($1,$2,$3,$4,$5,$6,'crop','harvested',false)",
      [randomUUID(),a,ids[i],season,area,wheat]);
  }
  for (const [i, note] of ["Бригада Восток","Участок Южный"].entries()) {
    await db.query("insert into fields values ($1,$2,$3,$4,35,false)", [randomUUID(),a,`10-${i+1}`,note]);
  }
  async function sourceSnapshot() {
    const rows = {};
    for (const table of ["seasons","fields","field_boundaries","crop_structure","operations","field_material_consumptions","tickets","operation_costs"]) {
      rows[table] = (await db.query(`select * from ${table} order by 1`)).rows;
    }
    return rows;
  }
  const sourceBefore = await sourceSnapshot();
  const wheatHectares = 60 + areas.reduce((sum, area) => sum + area, 0);
  const reportBefore = await sourceReport(reportPage,wheatHectares);
  const {page, context} = await login("agronomist@example.test");
  const picker = page.getByRole("combobox",{name:"Поле",exact:true});
  for (const [i, area] of areas.entries()) {
    assert.equal(await picker.getByRole("option",{name:`9 · ${area} га`,exact:true}).getAttribute("value"),ids[i]);
  }
  for (const detail of ["Бригада Восток","Участок Южный"]) {
    assert.equal(await picker.getByRole("option",{name:`10 · 35 га · ${detail}`,exact:true}).count(),1);
  }
  const draftRows = async () => (await db.query("select * from season_preparation.field_plans order by company_id,harvest_year,field_id")).rows;
  const before = await draftRows();
  const label = "9 · 116 га";
  await picker.selectOption({label});
  await page.getByText("Запланировано 0 из 116 га",{exact:true}).waitFor();
  await page.getByRole("button",{name:"Добавить участок"}).click();
  await page.getByLabel("Культура",{exact:true}).selectOption(wheat);
  await page.getByLabel("Площадь, га",{exact:true}).fill("13");
  await page.getByRole("button",{name:"Сохранить черновик"}).click();
  await page.getByText("Черновик сохранён",{exact:true}).waitFor();
  await page.reload();
  await expectDraft(page);
  await picker.selectOption({label});
  await page.getByText("Запланировано 13 из 116 га",{exact:true}).waitFor();
  const expected = before.map(row => row.field_id === ids[2] && row.company_id === a && row.harvest_year === year
    ? {...row, revision:row.revision+1, allocations:[{kind:"crop",cropId:wheat,area:13}]} : row);
  assert.deepEqual(await draftRows(),expected);
  assert.deepEqual(await sourceSnapshot(),sourceBefore);
  assert.deepEqual(await sourceReport(reportPage,wheatHectares),reportBefore);
  await context.close();
  console.log(`PASS • 9: 99/111/116 ha; 13 ha saved and reopened only on ${ids[2]}; equal-area descriptors distinguished; source records unchanged`);
}

try {
  const observer = await login("admin@example.test",false);
  const before = await sourceReport(observer.page);
  await verifyNavigation();
  const {context,page} = await login("agronomist@example.test");
  assert.equal(await page.getByLabel("Поле",{exact:true}).locator("option").count(),1);
  assert.ok(await page.getByText(/Площадь поля при подготовке: 321 га/).isVisible());
  assert.ok(await page.getByText(/Люцерна · 20 га/).isVisible());
  await page.getByLabel("Доступно в "+year+", га").fill("90");
  for (const [index,kind,crop,area] of [[1,"crop",wheat,50],[2,"fallow",null,20],[3,"perennial",grass,20]]) {
    await page.getByRole("button",{name:"Добавить участок"}).click();
    const section = page.getByRole("group",{name:"Участок "+index,exact:true});
    await section.getByLabel("Использование").selectOption(kind);
    if (crop) await section.getByLabel("Культура",{exact:true}).selectOption(crop);
    await section.getByLabel("Площадь, га",{exact:true}).fill(String(area));
  }
  await page.getByRole("button",{name:"Сохранить черновик"}).click();
  await page.getByText("Черновик сохранён",{exact:true}).waitFor();
  await page.reload();
  await page.getByText("Запланировано 90 из 90 га",{exact:true}).waitFor();
  await context.close();
  const shared = await login("admin@example.test");
  await shared.page.getByText("Запланировано 90 из 90 га",{exact:true}).waitFor();
  const row = shared.page.getByRole("group",{name:"Участок 2",exact:true});
  await row.getByRole("button",{name:"Удалить участок"}).click();
  await shared.page.getByRole("button",{name:"Сохранить черновик"}).click();
  await shared.page.getByText("Черновик сохранён",{exact:true}).waitFor();
  await shared.page.reload();
  await shared.page.getByText("Запланировано 70 из 90 га",{exact:true}).waitFor();
  await shared.context.close();
  const second = await login("other@example.test");
  await second.page.getByText("Запланировано 0 из 24 га",{exact:true}).waitFor();
  assert.equal(await second.page.getByLabel("Поле",{exact:true}).locator("option").allTextContents().then(x=>x.join()),"Южное · 24 га");
  await second.context.close();
  assert.deepEqual(await sourceReport(observer.page),before);
  await verifyFieldSelection(observer.page);
  await observer.context.close();
  console.log("PASS • dashboard and 2026 structure clicks, direct URL, reload, back/forward, open error/retry, empty draft and predecessors, 50+20+20, saved draft across roles, farm isolation, original report identical");
} finally { await browser.close(); await db.close(); }
