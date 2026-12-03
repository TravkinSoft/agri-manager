import { NextRequest, NextResponse } from "next/server";
import { mtmError, mtmSession } from "../_helpers";
import { parseMtmPage } from "@/lib/mtm/validation";

export async function GET(request: NextRequest) {
  try {
    const { companyId, supabase, canEdit } = await mtmSession(request, request.nextUrl.searchParams.get("companyId"));
    const page = parseMtmPage(request.nextUrl.searchParams);
    const { data, error } = await supabase.rpc("mtm_catalog_list_v1", {
      p_company_id: companyId, p_offset: page.offset, p_limit: page.limit, p_search: page.search, p_barcode: page.barcode,
    });
    if (error) return mtmError(error);
    return NextResponse.json({ ...data, can_edit: canEdit && data?.pilot_company === true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return mtmError(error); }
}
