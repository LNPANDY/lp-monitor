import { ok, fail } from "@/lib/api";
import { getDb } from "@/lib/db";
import {
  fetchOkxV6XLayerPoolRewards,
  getOkxPoolRewardHistory,
  getOkxWeb3Credentials,
} from "@/lib/okx/xliquidity-rewards";
import { invalidatePositionFeesCache } from "@/lib/monitor/position-fees";

export const dynamic = "force-dynamic";

/**
 * 返回指定钱包 + OKX investmentId 的单池奖励历史统计：
 *  - 最近 24 小时逐小时奖励增量（UTC+8）
 *  - 自开始统计以来每日奖励汇总（UTC+8）
 *  - 最近 15 条实际结算事件
 *
 * 支持 ?probe=1 立即触发一次 OKX v6 探测并刷新快照。
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  let wallet = (url.searchParams.get("wallet") || "").trim().toLowerCase();
  const investmentId = Number(url.searchParams.get("investmentId") || 0);
  const positionId = Number(url.searchParams.get("positionId") || 0);
  const probe = url.searchParams.get("probe") === "1";

  try {
    if (!wallet && Number.isFinite(positionId) && positionId > 0) {
      const db = getDb();
      const row = db
        .prepare(
          `SELECT LOWER(w.address) AS address
           FROM positions p
           JOIN wallets w ON w.id = p.wallet_id
           WHERE p.id = ?`
        )
        .get(positionId) as { address: string } | undefined;
      if (row?.address) wallet = row.address;
    }

    if (!/^0x[0-9a-f]{40}$/.test(wallet) || !Number.isFinite(investmentId) || investmentId <= 0) {
      return fail("缺少有效的钱包地址或 investmentId", 400);
    }

    let probeError: string | null = null;
    if (probe && getOkxWeb3Credentials().configured) {
      const res = await fetchOkxV6XLayerPoolRewards(wallet, { force: true });
      if (res.error) probeError = res.error;
      invalidatePositionFeesCache();
    }

    const history = getOkxPoolRewardHistory(wallet, investmentId);
    // 若库里还没有任何快照且已配置 OKX API，自动补探一次立即落初始基线
    if (history.totalSnapshots === 0 && !probe && getOkxWeb3Credentials().configured) {
      const res = await fetchOkxV6XLayerPoolRewards(wallet, { force: true });
      if (res.error) probeError = res.error;
      const refreshed = getOkxPoolRewardHistory(wallet, investmentId);
      return ok({ ...refreshed, probeError });
    }

    return ok({ ...history, probeError });
  } catch (e: any) {
    return fail(e?.message ?? "读取 OKX 奖励统计失败", 500);
  }
}
