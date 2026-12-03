"""Emit the stock rehearsal's empty synthetic schema for a fresh PostgreSQL cluster."""
from hashlib import sha1
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "supabase/migrations"
source = (ROOT / "scripts/qa-mtm-stock-sql.ts").read_bytes()
git_blob = sha1(b"blob " + str(len(source)).encode() + b"\0" + source).hexdigest()
if git_blob != "f463f66d8f612d784a20a614ea4f05d7b46f6abd":
    sys.exit("Review the changed fixture initializer before using this schema generator.")

# Reuse the original test's table definitions, without its seeds or test cases.
tables = source.decode().split("async function main(){", 1)[1]
tables = tables.split("await db.exec(`", 1)[1].split("`);", 1)[0]


def migration(prefix):
    (path,) = sorted(MIGRATIONS.glob(f"{prefix}_*.sql"))
    return path.read_text()


def function(sql, name):
    """Use the last definition of this function in the released migration."""
    pattern = re.compile(r"create or replace function " + re.escape(name) + r"\(", re.I)
    hits = list(pattern.finditer(sql))
    if not hits:
        raise ValueError(f"Missing SQL definition: {name}")
    definition = sql[hits[-1].start():]
    opening = re.search(r"\bas\s+(\$(?:\w+)?\$)", definition, re.I)
    delimiter = opening[1] + ";"
    end = definition.index(delimiter, opening.end()) + len(delimiter)
    return definition[:end]


units = migration("20260713183038")
transfers = migration("20260721151313")
pilot = migration("20260802020130")
gate = migration("20260831102443")
posting = migration("20260803125025")
rls = migration("20260716114950")
statements = [tables]
for name in ("canonical_stock_uom", "validate_stock_quantity_contract", "enforce_stock_ledger_contract_v2"):
    statements.append(function(units, "public." + name))
statements.append("""
create trigger trg_enforce_stock_ledger_contract_v2 before insert on public.stock_ledger_entries
for each row execute function public.enforce_stock_ledger_contract_v2();
""")
begin_views = units.index("create or replace view public.v_stock_movements_canonical as")
end_views = units.index("drop view if exists public.v_stock_balance_identity", begin_views)
statements.append(units[begin_views:end_views])
for name in ("warehouse_canonical_product_id_v1", "warehouse_reserved_quantity_v1"):
    statements.append(function(transfers, "public." + name))
statements.append(function(pilot, "public.prevent_warehouse_movement_during_inventory_v1"))
statements.append("""
create trigger trg_prevent_warehouse_movement_during_inventory_v1 before insert on public.stock_ledger_entries
for each row execute function public.prevent_warehouse_movement_during_inventory_v1();
""")
for name in ("tz315_lock_company_season_write_gate_v1", "resolve_processing_gate_session_actor_v1",
             "assert_processing_gate_actor_v1", "acquire_nonprocessing_company_gate_v1"):
    statements.append(function(gate, "private." + name))
statements.append(function(posting, "public.post_inventory_transaction_to_ledger"))
statements.append(function(rls, "private.is_active_global_admin"))
statements.append("""
revoke execute on function private.is_active_global_admin() from public,anon;
grant execute on function private.is_active_global_admin() to authenticated,service_role;
""")
statements.append(migration("20261201090100"))
statements.append("""
alter table public.products
  alter column id set default gen_random_uuid(), add column user_id uuid not null, add column name_ru text,
  alter column base_uom set default 'kg', alter column archived set default false,
  alter column is_active set default true;
""")
# Application route tests also exercise the existing global-product -> company membership path.
links = migration("20260802143944")
start = links.index("create table if not exists public.company_product_links")
end = links.index("create or replace function private.link_operation_material_product_v1")
statements.extend([function(migration("20260912174500"), "public.get_user_company_id"), links[start:end]])
print("\n".join(statements))
