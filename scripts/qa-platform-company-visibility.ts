import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { omitHiddenPlatformCompanies } from "../lib/platform/company-picker";

const rows = ["stem", "test1", "zvolski", "test", "play"].map(id => ({ id, name: id }));
assert.deepEqual(omitHiddenPlatformCompanies(rows, " TEST, play,, ").map(row => row.id), ["stem", "test1", "zvolski"]);
assert.deepEqual(omitHiddenPlatformCompanies(rows), rows);
assert.equal(rows.length, 5);
const route = readFileSync("app/api/global-admin/companies/route.ts", "utf8");
const [get, post] = route.split("export async function POST");
assert.match(get, /from\("companies"\)\.select\("id,name"\)\.is\("archived_at", null\)/);
assert.match(get, /process\.env\.PLATFORM_COMPANY_PICKER_HIDDEN_IDS/);
assert.doesNotMatch(post, /archived_at|PLATFORM_COMPANY_PICKER_HIDDEN_IDS|omitHiddenPlatformCompanies/);
console.log("PASS: archives excluded, two configured rows hidden, access and storage unchanged");
