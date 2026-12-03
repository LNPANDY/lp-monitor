import { ok, fail } from "@/lib/api";
import { getDb } from "@/lib/db";
import { cleanRwaBaseKey, fetchOkxXLayerPoolsSnapshot } from "@/lib/okx/xlayer-service";
import { RWA_YAHOO_TICKERS } from "@/lib/okx/xlayer-catalog";
import {
  buildPositionTriageAdvice,
  evaluateMarketRegime,
  getUpcomingMacroEvents,
  type PositionTriageAdvice,
} from "@/lib/risk/market-regime";
import { getOutOfRangeDisplayDirection } from "@/lib/v3/display-orientation";

export const dynamic = "force-dynamic";

const STABLE_SYMS = new Set(["USDG", "USDC", "USDT", "USDT0", "DAI", "USDE", "FDUSD"]);

function isStableSymbol(sym: string | null | undefined): boolean {
  return STABLE_SYMS.has(String(sym || "").trim().toUpperCase());
}

function isRwaSymbol(sym: string | null | undefined): boolean {
  if (!sym) return false;
  const cleaned = cleanRwaBaseKey(sym);
  return cleaned === "PAXG" || Boolean(RWA_YAHOO_TICKERS[cleaned]);
}

/**
 * 返回全局跨资产市场状态（加密独立危机 / 宏观高压 / 正常）、即将到来的宏观事件日历，
 * 以及当前所有越界活跃仓位的结构化破位处置建议（triageByPositionId）。
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const force = url.searchParams.get("force") === "1";
  try {
    const snap = await fetchOkxXLayerPoolsSnapshot({ force }).catch(() => null);
    const upcomingMacroEvents = snap?.upcomingMacroEvents ?? getUpcomingMacroEvents(168);
    const marketRegime =
      snap?.marketRegime ?? evaluateMarketRegime([], upcomingMacroEvents);

    const poolBonusByAddr = new Map<string, number>();
    for (const p of snap?.pools || []) {
      poolBonusByAddr.set(p.poolAddress.toLowerCase(), p.dynamicCapitalApr?.okxBonusAprPct ?? p.okxBonusApyPct);
    }

    const db = getDb();
    const outRows = db
      .prepare(
        `SELECT id, pool, token0_symbol, token1_symbol, tick_lower, tick_upper, last_current_tick,
                last_in_range, pair_flip
         FROM positions
         WHERE notify_state != 'closed' AND last_in_range = 0`
      )
      .all() as Array<{
      id: number;
      pool: string;
      token0_symbol: string | null;
      token1_symbol: string | null;
      tick_lower: number;
      tick_upper: number;
      last_current_tick: number | null;
      last_in_range: number;
      pair_flip: number | null;
    }>;

    const triageByPositionId: Record<number, PositionTriageAdvice> = {};
    for (const row of outRows) {
      const sym0 = row.token0_symbol || "Token0";
      const sym1 = row.token1_symbol || "Token1";
      const flip = row.pair_flip === 1;
      const curTick = row.last_current_tick ?? row.tick_lower;
      const outDir = getOutOfRangeDisplayDirection(curTick, row.tick_lower, row.tick_upper, flip);
      const direction: "below" | "above" = outDir.isAboveUpper ? "above" : "below";

      // 计算越界偏离幅度 (%)
      const boundTick = curTick < row.tick_lower ? row.tick_lower : row.tick_upper;
      const tickDiff = Math.abs(curTick - boundTick);
      const deviationPct = Number(((Math.pow(1.0001, tickDiff) - 1) * 100).toFixed(2));

      const isStable = isStableSymbol(sym0) && isStableSymbol(sym1);
      const isRwa = !isStable && (isRwaSymbol(sym0) || isRwaSymbol(sym1));
      const pairLabel = flip ? `${sym1}/${sym0}` : `${sym0}/${sym1}`;
      const poolBonusAprPct = row.pool ? poolBonusByAddr.get(row.pool.toLowerCase()) ?? null : null;

      const advice = buildPositionTriageAdvice({
        status: "out-of-range",
        direction,
        deviationPct,
        pairLabel,
        isRwa,
        isStable,
        regime: marketRegime,
        poolBonusAprPct,
      });
      if (advice) {
        triageByPositionId[row.id] = advice;
      }
    }

    return ok({
      updatedAt: snap?.updatedAt ?? new Date().toISOString(),
      marketRegime,
      upcomingMacroEvents,
      macroPulse: snap?.macroPulse ?? [],
      triageByPositionId,
    });
  } catch (e: any) {
    return fail(e?.message ?? "拉取全局风控与破位处置建议失败", 500);
  }
}
