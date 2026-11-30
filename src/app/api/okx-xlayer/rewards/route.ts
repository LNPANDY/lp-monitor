import { ok, fail, getBody } from "@/lib/api";
import {
  fetchOkxAccountRewards,
  setOkxBoostAccountId,
} from "@/lib/okx/xliquidity-rewards";
import { invalidatePositionFeesCache } from "@/lib/monitor/position-fees";

export const dynamic = "force-dynamic";

/** 获取当前已绑定的 OKX Boost X-Liquidity 账户实时奖励（累计总奖励、可领取奖励、当前活跃期数）。 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const force = url.searchParams.get("force") === "1";
  try {
    const data = await fetchOkxAccountRewards({ force });
    return ok(data);
  } catch (e: any) {
    return fail(e?.message ?? "拉取 OKX 奖励数据失败", 500);
  }
}

/** 保存或清空 OKX Boost Account ID（UUID），并立即测试拉取实时奖励快照。 */
export async function POST(req: Request) {
  const b = await getBody<{ accountId?: string }>(req).catch(() => ({} as any));
  const raw = String(b.accountId ?? "").trim();
  if (raw && !/^[0-9a-fA-F-]{16,64}$/.test(raw)) {
    return fail("OKX Account ID 格式无效（应为 UUID，例如 6BDF7C9C-69CF-...）", 400);
  }
  try {
    setOkxBoostAccountId(raw);
    invalidatePositionFeesCache();
    const data = await fetchOkxAccountRewards({ force: true });
    return ok(data);
  } catch (e: any) {
    return fail(e?.message ?? "保存 OKX Account ID 失败", 500);
  }
}
