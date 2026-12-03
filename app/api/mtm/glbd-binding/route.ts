import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { SessionAuthError } from "@/lib/auth/server-session";
import { MTM_UUID, mtmError, mtmSession } from "../_helpers";
import { mtmStockBody } from "../_stock-helpers";

const binding = z.object({
  companyId: z.string().uuid(),
  productId: z.string().uuid(),
  partId: z.string().uuid(),
  sourceRevision: z.number().int().positive().safe(),
  catalogRevision: z.number().int().min(0).max(2147483645),
}).strict();

async function bindingSession(request: NextRequest, companyId: string | null) {
  const session = await mtmSession(request, companyId, true);
  if (session.actor.role !== "global_admin") {
    throw new SessionAuthError("Для выбора исходной карточки нужен действующий доступ к ГЛБД.", 403);
  }
  return session;
}

export async function GET(request: NextRequest) {
  try {
    const params = request.nextUrl.searchParams;
    const { supabase } = await bindingSession(request, params.get("companyId"));
    const id = params.get("partId") ?? "";
    if (!MTM_UUID.test(id)) throw new SessionAuthError("Некорректный ID карточки ГЛБД.", 400);
    const { data, error } = await supabase.from("glbd_ag_parts")
      .select("id,name,article,revision").eq("id", id).maybeSingle();
    if (error) return mtmError(error);
    if (!data) throw new SessionAuthError("Карточка ГЛБД недоступна.", 404);
    return NextResponse.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return mtmError(error); }
}

export async function POST(request: NextRequest) {
  try {
    const input = binding.safeParse(await mtmStockBody(request));
    if (!input.success) throw new SessionAuthError("Проверьте выбранную карточку и складской товар.", 400);
    const body = input.data;
    const { companyId, supabase } = await bindingSession(request, body.companyId);
    const { data, error } = await supabase.rpc("mtm_bind_glbd_part_v1", {
      p_company_id: companyId, p_part_id: body.partId, p_product_id: body.productId,
      p_source_revision: body.sourceRevision, p_catalog_revision: body.catalogRevision,
    });
    if (error?.message === "MTM_GLBD_ALREADY_BOUND") throw new SessionAuthError("У детали или товара уже есть другая привязка.", 409);
    if (error?.message === "MTM_REVISION_CONFLICT") throw new SessionAuthError("Карточка изменилась. Обновите страницу и проверьте выбор.", 409);
    if (error?.message === "MTM_BIND_PRODUCT_UNAVAILABLE") throw new SessionAuthError("Выберите действующий складской материал этого хозяйства или его каноническую позицию.", 409);
    if (error?.message === "MTM_GLBD_UNAVAILABLE") throw new SessionAuthError("Карточка ГЛБД недоступна.", 404);
    if (error) return mtmError(error);
    if (data?.company_id !== companyId || data?.product_id !== body.productId || data?.glbd_ag_part_id !== body.partId || !Number.isInteger(data?.revision)) {
      throw new SessionAuthError("Не удалось подтвердить связь. Обновите каталог и проверьте карточку.", 503);
    }
    return NextResponse.json({ item: data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return mtmError(error); }
}
