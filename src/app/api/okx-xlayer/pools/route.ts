import { ok, fail } from "@/lib/api";
import { fetchOkxXLayerPoolsSnapshot } from "@/lib/okx/xlayer-service";

export const dynamic = "force-dynamic";

/** 返回全部 OKX X-Liquidity V3/V4 池的实时链上状态、30日真稳健评估、V4稳定币审计、跨资产护栏与动态本金评分。 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const force = url.searchParams.get("force") === "1";
  const capitalParam = Number(url.searchParams.get("capital"));
  const capitalUsd = Number.isFinite(capitalParam) && capitalParam >= 100 ? capitalParam : 2000;
  try {
    const data = await fetchOkxXLayerPoolsSnapshot({ force, capitalUsd });
    return ok(data);
  } catch (e: any) {
    return fail(e?.message ?? "拉取 X Layer OKX 池子数据失败", 500);
  }
}
