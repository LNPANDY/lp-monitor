import { NextResponse } from "next/server";
import { fail, getBody } from "@/lib/api";
import {
  loadMacroEvents,
  upsertMacroEvent,
  deleteMacroEvent,
  getUpcomingMacroEvents,
  VALID_MACRO_CATEGORIES,
  VALID_MACRO_SEVERITIES,
  type MacroEventCategory,
  type MacroEventSeverity,
} from "@/lib/risk/market-regime";

export const dynamic = "force-dynamic";

/** GET: 返回全部宏观事件及未来 7 天（168h）内的即将到来事件 */
export async function GET() {
  try {
    const events = loadMacroEvents();
    const upcoming = getUpcomingMacroEvents(168);
    return NextResponse.json({ ok: true, events, upcoming });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "读取宏观事件日历失败";
    return fail(msg, 500);
  }
}

/** POST: 新增或更新一条宏观风险事件 */
export async function POST(req: Request) {
  const body = await getBody<{
    id?: string;
    title?: string;
    dateIso?: string;
    category?: string;
    severity?: string;
    note?: string;
  }>(req);

  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title || title.length > 120) {
    return fail("title 必填且长度不能超过 120 字符");
  }

  const dateIsoRaw = typeof body.dateIso === "string" ? body.dateIso.trim() : "";
  const parsedTs = Date.parse(dateIsoRaw);
  if (!dateIsoRaw || !Number.isFinite(parsedTs)) {
    return fail("dateIso 须为合法的 ISO-8601 时间字符串（例如 2026-12-09T19:00:00Z）");
  }

  const category = body.category as MacroEventCategory;
  if (!VALID_MACRO_CATEGORIES.includes(category)) {
    return fail(`category 须为 ${VALID_MACRO_CATEGORIES.join(" / ")} 之一`);
  }

  const severity = body.severity as MacroEventSeverity;
  if (!VALID_MACRO_SEVERITIES.includes(severity)) {
    return fail(`severity 须为 ${VALID_MACRO_SEVERITIES.join(" / ")} 之一`);
  }

  const note = typeof body.note === "string" ? body.note.trim() : undefined;
  if (note && note.length > 500) {
    return fail("note 长度不能超过 500 字符");
  }

  const rawId = typeof body.id === "string" ? body.id.trim() : "";
  const id = rawId || `${category.toLowerCase()}-${new Date(parsedTs).toISOString().slice(0, 10)}-${Date.now().toString(36)}`;

  try {
    const events = upsertMacroEvent({
      id,
      title,
      dateIso: new Date(parsedTs).toISOString().replace(".000Z", "Z"),
      category,
      severity,
      ...(note ? { note } : {}),
    });
    return NextResponse.json({ ok: true, events });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "保存宏观事件失败";
    return fail(msg, 400);
  }
}

/** DELETE: 按 ?id=... 或 JSON body { id } 删除一条宏观事件 */
export async function DELETE(req: Request) {
  const url = new URL(req.url);
  let id = url.searchParams.get("id")?.trim() ?? "";

  if (!id) {
    const body = await getBody<{ id?: string }>(req);
    if (typeof body?.id === "string") {
      id = body.id.trim();
    }
  }

  if (!id) {
    return fail("缺少待删除的事件 id");
  }

  try {
    const events = deleteMacroEvent(id);
    return NextResponse.json({ ok: true, events });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "删除宏观事件失败";
    return fail(msg, 500);
  }
}
