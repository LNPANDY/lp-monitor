"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import useSWR from "swr";
import { encodeFunctionData, parseAbi, type Address } from "viem";
import { fetcher, authHeaders, short } from "@/components/util";
import { toast } from "@/components/toast";
import { useWallet, waitForTxReceipt } from "@/lib/wallet/use-wallet";
import type {
  OkxLedgerEntryType,
  OkxLivePoolMetrics,
  OkxPoolsSnapshotResponse,
  OkxXLayerPortfolioPnl,
  XLayerLivePosition,
} from "@/lib/okx/xlayer-service";
import {
  OKX_BONUS_APY_CAP_PCT,
  XLAYER_CHAIN_ID,
  XLAYER_EXPLORER_BASE,
  XLAYER_V3_NPM,
  type StrategyGroup,
} from "@/lib/okx/xlayer-catalog";

const MAX_UINT128 = (1n << 128n) - 1n;
const CONC_8PCT = 1 / (1 - Math.pow(1.08, -0.25)); // 52.471x

const NPM_REMOVE_ABI = parseAbi([
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline)) payable returns (uint256 amount0, uint256 amount1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) payable returns (uint256 amount0, uint256 amount1)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);

type GroupFilter =
  | "live_top"
  | "rock_solid"
  | "recommended"
  | "bias95"
  | "crypto247"
  | "corr_rwa"
  | "all";
type PresetMode = "bias95" | "bias88" | "sym50" | "custom";

type ClientMacroEventCategory = "FOMC" | "CPI" | "NFP" | "TECH" | "CRYPTO" | "OTHER";
type ClientMacroEventSeverity = "high" | "medium";

interface ClientMacroEventItem {
  id: string;
  title: string;
  dateIso: string;
  category: ClientMacroEventCategory;
  severity: ClientMacroEventSeverity;
  note?: string;
}

interface ClientUpcomingMacroEvent extends ClientMacroEventItem {
  hoursUntil: number;
}

const MACRO_EVENT_CATEGORIES: readonly ClientMacroEventCategory[] = [
  "FOMC",
  "CPI",
  "NFP",
  "TECH",
  "CRYPTO",
  "OTHER",
];

const STEADINESS_TIER_ORDER: Record<string, number> = {
  ROCK_SOLID: 0,
  STEADY: 1,
  STABLE: 2,
  PSEUDO_STEADY: 3,
  HIGH_VOL: 4,
};

const STEADINESS_BADGE: Record<string, { label: string; cls: string }> = {
  ROCK_SOLID: {
    label: "真稳健",
    cls: "border-emerald-400/50 bg-emerald-500/15 text-emerald-200",
  },
  STEADY: {
    label: "稳健",
    cls: "border-teal-400/40 bg-teal-500/15 text-teal-200",
  },
  STABLE: {
    label: "稳定币",
    cls: "border-cyan-400/40 bg-cyan-500/15 text-cyan-200",
  },
  PSEUDO_STEADY: {
    label: "伪稳健",
    cls: "border-amber-400/50 bg-amber-500/15 text-amber-200",
  },
  HIGH_VOL: {
    label: "高波动",
    cls: "border-rose-400/50 bg-rose-500/15 text-rose-200",
  },
};

function formatMacroCountdownPill(ev: ClientUpcomingMacroEvent): string {
  const shortName =
    ev.category === "NFP"
      ? "非农"
      : ev.category === "FOMC"
        ? "FOMC"
        : ev.category === "CPI"
          ? "CPI"
          : ev.title.length > 8
            ? `${ev.title.slice(0, 8)}…`
            : ev.title;
  if (ev.hoursUntil <= 0) return `📅 ${shortName} 已公布`;
  if (ev.hoursUntil < 18) return `📅 ${shortName} ${Math.max(1, Math.round(ev.hoursUntil))}h`;
  return `📅 ${shortName} D-${Math.max(1, Math.round(ev.hoursUntil / 24))}`;
}

function defaultMacroDatetimeLocal(): string {
  const d = new Date(Date.now() + 24 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:30`;
}

const GROUP_BADGE: Record<StrategyGroup, { label: string; cls: string }> = {
  bias95: { label: "95/5 躺吃", cls: "border-emerald-500/40 bg-emerald-500/15 text-emerald-300" },
  crypto247: { label: "币圈 7×24", cls: "border-cyan-500/40 bg-cyan-500/15 text-cyan-300" },
  corr_rwa: { label: "股-指蓝海", cls: "border-violet-500/40 bg-violet-500/15 text-violet-300" },
  other: { label: "常规池", cls: "border-slate-600/50 bg-slate-700/30 text-slate-300" },
  avoid: { label: "⚠️ 高卷/陷阱", cls: "border-rose-500/40 bg-rose-500/15 text-rose-300" },
};

const VERDICT_BADGE: Record<string, string> = {
  强烈推荐: "border-emerald-400/50 bg-emerald-500/20 text-emerald-200",
  适合参与: "border-cyan-400/45 bg-cyan-500/15 text-cyan-200",
  观望择机: "border-amber-400/45 bg-amber-500/15 text-amber-200",
  建议避开: "border-rose-400/45 bg-rose-500/15 text-rose-300",
};

const LEDGER_LABELS: Record<OkxLedgerEntryType, { label: string; badge: string; sign: string }> = {
  deposit: { label: "转入本金 (入金)", badge: "bg-sky-500/15 text-sky-300 border-sky-500/30", sign: "+" },
  rwa_buy_cost: { label: "主动买 RWA 成本", badge: "bg-amber-500/15 text-amber-300 border-amber-500/30", sign: "+" },
  withdraw: { label: "提现回笼 (出金)", badge: "bg-slate-500/20 text-slate-300 border-slate-500/30", sign: "-" },
  lp_fee_realized: { label: "已领/平仓 LP 费", badge: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30", sign: "+" },
  okx_bonus: { label: "OKX 补贴 (USDG)", badge: "bg-violet-500/15 text-violet-300 border-violet-500/30", sign: "+" },
};

function fmtUsd(n: number, digits = 2): string {
  if (!Number.isFinite(n)) return "$0.00";
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${sign}$${Math.round(abs).toLocaleString()}`;
  return `${sign}$${abs.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function fmtPrice(p: number): string {
  if (!Number.isFinite(p) || p <= 0) return "0";
  if (p >= 1000) return p.toFixed(2);
  if (p >= 10) return p.toFixed(4);
  if (p >= 0.1) return p.toFixed(5);
  return p.toFixed(7);
}

interface ComputedPlan {
  tickLower: number;
  tickUpper: number;
  widthTicks: number;
  widthPct: number;
  bonusEligible: boolean;
  displayPriceLow: number;
  displayPriceHigh: number;
  marginDownPct: number;
  marginUpPct: number;
  actualMajorPct: number;
  actualOtherPct: number;
  majorUsd: number;
  otherUsd: number;
  majorQty: number;
  otherQty: number;
  majorSymbol: string;
  otherSymbol: string;
  /** 当前所选宽度对应的池子等价活跃流动性总量（USD） */
  depthAtWidthUsd: number;
  /** 投入本金后占活跃流动性比例 (%) */
  mySharePct: number;
  /** 当前测算是否使用了 24h 真实成交量口径 */
  usedReal24hFee: boolean;
  /** 预期纯 LP 净日手续费 & APR (%) */
  estDailyLpUsd: number;
  estLpAprPct: number;
  /** 预期 OKX 补贴（未封顶实测值 / 100% 封顶保守值 / 当前所选口径值） */
  estDailyOkxUncappedUsd: number;
  estDailyOkxCappedUsd: number;
  estDailyOkxActiveUsd: number;
  estOkxAprUncappedPct: number;
  estOkxAprCappedPct: number;
  estOkxAprActivePct: number;
  /** 合计毛日赚 & 毛 APR（按当前所选补贴口径） */
  estDailyTotalCappedUsd: number;
  estDailyTotalUncappedUsd: number;
  estDailyTotalActiveUsd: number;
  estTotalAprCappedPct: number;
  estTotalAprUncappedPct: number;
  estTotalAprActivePct: number;
  /** 按所选宽度与偏置动态调整后的年化 IL/LVR 磨损估算 (%) 及扣除 IL 后的预估净 APR */
  estIlDragAprPct: number | null;
  estNetAprCappedPct: number;
  estDailyNetCappedUsd: number;
  /** 触及上界（变 100% 主流币）和下界（变 100% RWA）时的相对 HODL 单次 IL ($) */
  ilAtUpperUsd: number;
  ilAtLowerUsd: number;
}

/**
 * 精确计算指定本金、总宽度（ticks）和主流币偏置占比（%）下的最优 tickLower / tickUpper、
 * 双币精确投入数量、当前区间等价流动性总量、预期毛/净收益与边界 IL。
 */
function calcPoolPlan(
  pool: OkxLivePoolMetrics,
  capitalUsd: number,
  widthTicksRaw: number,
  targetMajorPctRaw: number,
  useReal24hVol: boolean,
  okxUncappedMode: boolean
): ComputedPlan {
  const ts = pool.tickSpacing || 10;
  const isStable = Boolean(pool.isStablePair || pool.tickWidthRule <= 10);
  const widthTicks = isStable
    ? Math.max(ts, Math.round(widthTicksRaw / ts) * ts)
    : Math.max(ts * 2, Math.round(widthTicksRaw / ts) * ts);
  const targetMajorPct = Math.min(97, Math.max(3, targetMajorPctRaw));

  const curAligned = Math.floor(pool.currentTick / ts) * ts;
  let tickLower: number;
  let tickUpper: number;
  if (widthTicks <= ts) {
    tickLower = curAligned;
    tickUpper = curAligned + ts;
  } else {
    // 在「展示方向：1 非主流(RWA) = P 主流」下求解精确上界倍数 u = sqrt(P_high / P_now)
    const r = Math.pow(1.0001, widthTicks / 2);
    const b = targetMajorPct / 100;
    const a = 1 - b;
    const disc = Math.pow((b - a) * r, 2) + 4 * a * b * r;
    const u = a > 1e-6 ? (-(b - a) * r + Math.sqrt(disc)) / (2 * a) : Math.sqrt(r);
    const upTicksIdeal = Math.log(u * u) / Math.log(1.0001);
    // 至少给上界留 1 个 tickSpacing，确保开仓瞬间在区间内
    const upTicks = Math.min(widthTicks - ts, Math.max(ts, Math.round(upTicksIdeal / ts) * ts));
    const downTicks = Math.max(ts, widthTicks - upTicks);

    // 将展示方向的 upTicks / downTicks 映射回池子原始 token0/token1 的 tickLower / tickUpper
    if (!pool.displayInverted) {
      tickLower = curAligned - downTicks;
      tickUpper = curAligned + upTicks;
      if (tickUpper <= pool.currentTick) tickUpper += ts;
      if (tickLower >= pool.currentTick) tickLower -= ts;
    } else {
      tickLower = curAligned - upTicks;
      tickUpper = curAligned + downTicks;
      if (tickLower >= pool.currentTick) tickLower -= ts;
      if (tickUpper <= pool.currentTick) tickUpper += ts;
    }
  }
  const actualWidthTicks = tickUpper - tickLower;
  const widthPct = (Math.pow(1.0001, actualWidthTicks) - 1) * 100;

  // 直接使用链上实际池子代币价格（与 OKX 申购页 wXXXx 价格 1:1 一致，可直接复制粘贴）
  const rawPriceLow = Math.pow(1.0001, tickLower) * Math.pow(10, pool.dec0 - pool.dec1);
  const rawPriceHigh = Math.pow(1.0001, tickUpper) * Math.pow(10, pool.dec0 - pool.dec1);
  const displayPriceLow = pool.displayInverted ? 1 / rawPriceHigh : rawPriceLow;
  const displayPriceHigh = pool.displayInverted ? 1 / rawPriceLow : rawPriceHigh;

  const pNow = pool.displayPrice > 0 ? pool.displayPrice : (pool.unwrappedDexPrice > 0 ? pool.unwrappedDexPrice : 1);
  const marginDownPct = Math.max(0, (1 - displayPriceLow / pNow) * 100);
  const marginUpPct = Math.max(0, (displayPriceHigh / pNow - 1) * 100);

  // 用 V3 精确公式计算实际双币价值占比（展示方向下：主流币 = quote，RWA = base）
  const sNow = Math.sqrt(pNow);
  const sLow = Math.sqrt(Math.max(1e-18, Math.min(pNow * 0.99999, displayPriceLow)));
  const sHigh = Math.sqrt(Math.max(pNow * 1.00001, displayPriceHigh));
  const quoteTerm = Math.max(0, sNow - sLow);
  const baseTerm = Math.max(0, (1 / sNow - 1 / sHigh) * pNow);
  const totTerm = quoteTerm + baseTerm || 1;
  const actualMajorPct = (quoteTerm / totTerm) * 100;
  const actualOtherPct = 100 - actualMajorPct;

  const majorUsd = (capitalUsd * actualMajorPct) / 100;
  const otherUsd = (capitalUsd * actualOtherPct) / 100;
  const majorPriceUsd = pool.displayInverted ? pool.price0Usd : pool.price1Usd;
  const otherPriceUsd = pool.displayInverted ? pool.price1Usd : pool.price0Usd;
  const majorQty = majorPriceUsd > 0 ? majorUsd / majorPriceUsd : 0;
  const otherQty = otherPriceUsd > 0 ? otherUsd / otherPriceUsd : 0;

  // 当前所选宽度下的集中度倍数（相对全区间）与池子等价活跃流动性总量
  const userConcMult = 2 / Math.max(1e-6, 2 - sLow / sNow - sNow / sHigh);
  const depthAtWidthUsd =
    pool.depth8pctUsd > 0 ? pool.depth8pctUsd * (CONC_8PCT / userConcMult) : 0;

  const myShare = capitalUsd > 0 && depthAtWidthUsd >= 0 ? capitalUsd / (depthAtWidthUsd + capitalUsd) : 0;
  const bonusEligible = isStable
    ? actualWidthTicks >= pool.tickWidthRule
    : actualWidthTicks > pool.tickWidthRule && widthPct >= 7.8;

  const usedReal24hFee = useReal24hVol && pool.realDailyLpFeeUsd !== null;
  const effectivePoolDailyLp = usedReal24hFee ? (pool.realDailyLpFeeUsd as number) : pool.poolDailyLpFeeUsd;
  const estDailyLpUsd = effectivePoolDailyLp * myShare;
  const estLpAprPct = capitalUsd > 0 ? (estDailyLpUsd * 365 / capitalUsd) * 100 : 0;

  const estDailyOkxUncappedUsd = bonusEligible ? pool.okxDailyUsd * myShare : 0;
  const estOkxAprUncappedPct = capitalUsd > 0 ? (estDailyOkxUncappedUsd * 365 / capitalUsd) * 100 : 0;
  const estOkxAprCappedPct = Math.min(OKX_BONUS_APY_CAP_PCT, estOkxAprUncappedPct);
  const estDailyOkxCappedUsd = (capitalUsd * (estOkxAprCappedPct / 100)) / 365;

  const estOkxAprActivePct = okxUncappedMode ? estOkxAprUncappedPct : estOkxAprCappedPct;
  const estDailyOkxActiveUsd = okxUncappedMode ? estDailyOkxUncappedUsd : estDailyOkxCappedUsd;

  const estDailyTotalCappedUsd = estDailyLpUsd + estDailyOkxCappedUsd;
  const estDailyTotalUncappedUsd = estDailyLpUsd + estDailyOkxUncappedUsd;
  const estDailyTotalActiveUsd = estDailyLpUsd + estDailyOkxActiveUsd;
  const estTotalAprCappedPct = estLpAprPct + estOkxAprCappedPct;
  const estTotalAprUncappedPct = estLpAprPct + estOkxAprUncappedPct;
  const estTotalAprActivePct = estLpAprPct + estOkxAprActivePct;

  // 按所选宽度与偏置比例动态调整预估年化 IL 磨损（双侧极端偏置对称折算）
  const extremeSidePct = Math.max(actualMajorPct, actualOtherPct);
  const biasFactor = extremeSidePct >= 88 ? 0.5 : extremeSidePct >= 75 ? 0.72 : 1.0;
  const widthScale = userConcMult / CONC_8PCT;
  const estIlDragAprPct =
    pool.estLvrDragAprPct !== null && pool.estLvrDragAprPct !== undefined
      ? Number((pool.estLvrDragAprPct * widthScale * biasFactor).toFixed(1))
      : null;
  const estNetAprCappedPct = estTotalAprActivePct - (estIlDragAprPct ?? 0);
  const estDailyNetCappedUsd = (capitalUsd * (estNetAprCappedPct / 100)) / 365;

  // 触及上界（全变主流币）与触及下界（全变 RWA）相对开仓 HODL 的精确单次 IL（$）
  const Lq = capitalUsd / Math.max(1e-12, quoteTerm + baseTerm);
  const base0 = Lq * (1 / sNow - 1 / sHigh);
  const quote0 = Lq * (sNow - sLow);
  const lpAtUpper = Lq * (sHigh - sLow);
  const hodlAtUpper = base0 * displayPriceHigh + quote0;
  const ilAtUpperUsd = lpAtUpper - hodlAtUpper;

  const lpAtLower = Lq * (1 / sLow - 1 / sHigh) * displayPriceLow;
  const hodlAtLower = base0 * displayPriceLow + quote0;
  const ilAtLowerUsd = lpAtLower - hodlAtLower;

  return {
    tickLower,
    tickUpper,
    widthTicks: actualWidthTicks,
    widthPct,
    bonusEligible,
    displayPriceLow,
    displayPriceHigh,
    marginDownPct,
    marginUpPct,
    actualMajorPct,
    actualOtherPct,
    majorUsd,
    otherUsd,
    majorQty,
    otherQty,
    majorSymbol: pool.displayQuoteSymbol,
    otherSymbol: pool.displayBaseSymbol,
    depthAtWidthUsd: Math.round(depthAtWidthUsd),
    mySharePct: myShare * 100,
    usedReal24hFee,
    estDailyLpUsd,
    estLpAprPct,
    estDailyOkxUncappedUsd,
    estDailyOkxCappedUsd,
    estDailyOkxActiveUsd,
    estOkxAprUncappedPct,
    estOkxAprCappedPct,
    estOkxAprActivePct,
    estDailyTotalCappedUsd,
    estDailyTotalUncappedUsd,
    estDailyTotalActiveUsd,
    estTotalAprCappedPct,
    estTotalAprUncappedPct,
    estTotalAprActivePct,
    estIlDragAprPct,
    estNetAprCappedPct,
    estDailyNetCappedUsd,
    ilAtUpperUsd,
    ilAtLowerUsd,
  };
}

export default function OkxXLayerPage() {
  const { address: connectedWallet, chainId: walletChainId, switchChain, connect } = useWallet();
  const [activeTab, setActiveTab] = useState<"radar" | "pnl">("radar");
  const [groupFilter, setGroupFilter] = useState<GroupFilter>("live_top");
  const [useReal24hVol, setUseReal24hVol] = useState<boolean>(true);
  const [okxUncappedMode, setOkxUncappedMode] = useState<boolean>(true);
  const [hideAvoid, setHideAvoid] = useState(true);
  const [searchText, setSearchText] = useState("");
  const [selectedPoolAddr, setSelectedPoolAddr] = useState<string>("");

  // 全局模拟参数
  const [capitalUsd, setCapitalUsd] = useState<number>(2000);
  const [debouncedCapitalUsd, setDebouncedCapitalUsd] = useState<number>(2000);
  const [presetMode, setPresetMode] = useState<PresetMode>("bias95");
  const [customWidthTicks, setCustomWidthTicks] = useState<number>(800); // 800 ticks ≈ 8.33% (>750 ticks红线)
  const [customBiasPct, setCustomBiasPct] = useState<number>(95);
  const [refreshingPools, setRefreshingPools] = useState(false);

  // 宏观日历管理抽屉状态
  const [showMacroDrawer, setShowMacroDrawer] = useState(false);
  const [macroEventsList, setMacroEventsList] = useState<ClientMacroEventItem[]>([]);
  const [loadingMacroEvents, setLoadingMacroEvents] = useState(false);
  const [macroTitle, setMacroTitle] = useState("");
  const [macroDateLocal, setMacroDateLocal] = useState(() => defaultMacroDatetimeLocal());
  const [macroCategory, setMacroCategory] = useState<ClientMacroEventCategory>("FOMC");
  const [macroSeverity, setMacroSeverity] = useState<ClientMacroEventSeverity>("high");
  const [macroNote, setMacroNote] = useState("");
  const [savingMacro, setSavingMacro] = useState(false);
  const [deletingMacroId, setDeletingMacroId] = useState<string | null>(null);

  // 台账与平仓状态
  const [walletOverride, setWalletOverride] = useState<string>("");
  const [entryType, setEntryType] = useState<OkxLedgerEntryType>("deposit");
  const [entryAmount, setEntryAmount] = useState<string>("");
  const [entryPoolName, setEntryPoolName] = useState<string>("");
  const [entryNote, setEntryNote] = useState<string>("");
  const [submittingLedger, setSubmittingLedger] = useState(false);
  const [removingTokenId, setRemovingTokenId] = useState<string | null>(null);

  // 本金变更防抖 250ms 同步后端（触发 2ms 重算 liveScore / dynamicCapitalApr / V4 稳定币 APR）
  const normalizedCapitalUsd = Math.max(100, Math.round(capitalUsd || 2000));
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedCapitalUsd(normalizedCapitalUsd);
    }, 250);
    return () => clearTimeout(timer);
  }, [normalizedCapitalUsd]);

  const poolsUrl = `/api/okx-xlayer/pools?capital=${debouncedCapitalUsd}`;
  const {
    data: poolsResp,
    isLoading: poolsLoading,
    mutate: mutatePools,
  } = useSWR<OkxPoolsSnapshotResponse>(poolsUrl, fetcher, {
    refreshInterval: 90_000,
    revalidateOnFocus: false,
    keepPreviousData: true,
  });

  const targetWallet = walletOverride.trim() || connectedWallet || "";
  const pnlKey = targetWallet
    ? `/api/okx-xlayer/pnl?wallet=${encodeURIComponent(targetWallet)}`
    : "/api/okx-xlayer/pnl";

  const {
    data: pnlResp,
    isLoading: pnlLoading,
    mutate: mutatePnl,
  } = useSWR<OkxXLayerPortfolioPnl>(pnlKey, fetcher, {
    refreshInterval: 60_000,
    revalidateOnFocus: false,
  });

  const handleForceRefreshPools = useCallback(async () => {
    setRefreshingPools(true);
    try {
      const fresh = await fetcher(`/api/okx-xlayer/pools?force=1&capital=${debouncedCapitalUsd}`);
      await mutatePools(fresh, false);
      toast.success(`已刷新 X Layer ${fresh?.totalPools ?? 52} 池链上深度、24h 真实成交量与跨市场行情`);
    } catch (e: any) {
      toast.error(e?.message || "刷新失败");
    } finally {
      setRefreshingPools(false);
    }
  }, [debouncedCapitalUsd, mutatePools]);

  const loadMacroEventsList = useCallback(async () => {
    setLoadingMacroEvents(true);
    try {
      const res = await fetch("/api/macro-events", { headers: authHeaders() });
      const j = await res.json();
      if (!res.ok || !j.ok) throw new Error(j.error || "读取宏观日历失败");
      setMacroEventsList(Array.isArray(j.events) ? j.events : []);
    } catch (e: any) {
      toast.error(e?.message || "读取宏观日历失败");
    } finally {
      setLoadingMacroEvents(false);
    }
  }, []);

  useEffect(() => {
    if (showMacroDrawer) {
      void loadMacroEventsList();
    }
  }, [showMacroDrawer, loadMacroEventsList]);

  const handleAddMacroEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = macroTitle.trim();
    if (!title) {
      toast.error("请填写宏观风险事件标题");
      return;
    }
    const ts = Date.parse(macroDateLocal);
    if (!Number.isFinite(ts)) {
      toast.error("请选择合法的事件日期与时间");
      return;
    }
    setSavingMacro(true);
    try {
      const res = await fetch("/api/macro-events", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({
          title,
          dateIso: new Date(ts).toISOString(),
          category: macroCategory,
          severity: macroSeverity,
          note: macroNote.trim() || undefined,
        }),
      });
      const j = await res.json();
      if (!res.ok || !j.ok) throw new Error(j.error || "保存宏观事件失败");
      setMacroEventsList(Array.isArray(j.events) ? j.events : []);
      setMacroTitle("");
      setMacroNote("");
      toast.success("已添加宏观风险日，正在刷新市场状态...");
      const fresh = await fetcher(`/api/okx-xlayer/pools?force=1&capital=${debouncedCapitalUsd}`);
      await mutatePools(fresh, false);
    } catch (err: any) {
      toast.error(err?.message || "保存宏观事件失败");
    } finally {
      setSavingMacro(false);
    }
  };

  const handleDeleteMacroEvent = async (id: string) => {
    setDeletingMacroId(id);
    try {
      const res = await fetch(`/api/macro-events?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      const j = await res.json();
      if (!res.ok || !j.ok) throw new Error(j.error || "删除宏观事件失败");
      setMacroEventsList(Array.isArray(j.events) ? j.events : []);
      toast.success("已删除宏观风险日，正在刷新快照...");
      const fresh = await fetcher(`/api/okx-xlayer/pools?force=1&capital=${debouncedCapitalUsd}`);
      await mutatePools(fresh, false);
    } catch (err: any) {
      toast.error(err?.message || "删除宏观事件失败");
    } finally {
      setDeletingMacroId(null);
    }
  };

  const effectiveWidthTicks = useMemo(() => {
    if (presetMode === "custom") return customWidthTicks;
    if (presetMode === "sym50") return 840; // ~8.76% 对称
    return 800; // ~8.33% 稳过 >750 ticks 与 >=8%
  }, [presetMode, customWidthTicks]);

  // 为所有池计算当前参数下的实时计划
  const computedRows = useMemo(() => {
    const pools = poolsResp?.pools || [];
    return pools.map((pool) => {
      const isStable = Boolean(pool.isStablePair || pool.tickWidthRule <= 10);
      const widthForPool =
        isStable && presetMode !== "custom"
          ? Math.max(pool.tickSpacing || 1, 1)
          : effectiveWidthTicks;
      const bias =
        isStable && presetMode !== "custom"
          ? 50
          : presetMode === "bias95"
            ? pool.majorSide !== "none"
              ? 95
              : 50
            : presetMode === "bias88"
              ? pool.majorSide !== "none"
                ? 88
                : 50
              : presetMode === "sym50"
                ? 50
                : customBiasPct;
      const plan = calcPoolPlan(
        pool,
        Math.max(100, capitalUsd || 0),
        widthForPool,
        bias,
        useReal24hVol,
        okxUncappedMode
      );
      return { pool, plan };
    });
  }, [poolsResp, capitalUsd, presetMode, effectiveWidthTicks, customBiasPct, useReal24hVol, okxUncappedMode]);

  const filteredRows = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    const list = computedRows.filter(({ pool }) => {
      if (hideAvoid && groupFilter !== "all") {
        if (groupFilter === "live_top" && (pool.liveScore ?? 0) < 45) return false;
        if (groupFilter !== "live_top" && pool.strategyGroup === "avoid") return false;
      }
      if (groupFilter === "rock_solid") {
        const tier = pool.steadiness?.tier;
        if (tier !== "ROCK_SOLID" && tier !== "STEADY") return false;
      } else if (groupFilter === "recommended") {
        if (!["bias95", "crypto247", "corr_rwa"].includes(pool.strategyGroup)) return false;
      } else if (groupFilter !== "all" && groupFilter !== "live_top") {
        if (pool.strategyGroup !== groupFilter) return false;
      }
      if (q && !pool.name.toLowerCase().includes(q) && !pool.auditNote.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
    if (groupFilter === "rock_solid") {
      return [...list].sort(
        (a, b) =>
          (STEADINESS_TIER_ORDER[a.pool.steadiness?.tier ?? "HIGH_VOL"] ?? 9) -
            (STEADINESS_TIER_ORDER[b.pool.steadiness?.tier ?? "HIGH_VOL"] ?? 9) ||
          (b.pool.liveScore ?? 0) - (a.pool.liveScore ?? 0) ||
          b.plan.estNetAprCappedPct - a.plan.estNetAprCappedPct
      );
    }
    if (groupFilter === "live_top") {
      return [...list].sort(
        (a, b) =>
          (b.pool.liveScore ?? 0) - (a.pool.liveScore ?? 0) ||
          b.plan.estNetAprCappedPct - a.plan.estNetAprCappedPct
      );
    }
    return list;
  }, [computedRows, groupFilter, hideAvoid, searchText]);

  const activeSelected = useMemo(() => {
    if (!filteredRows.length) return computedRows[0] || null;
    const hit = computedRows.find((r) => r.pool.poolAddress === selectedPoolAddr);
    return hit || filteredRows[0];
  }, [computedRows, filteredRows, selectedPoolAddr]);

  const countdownText = useMemo(() => {
    const endMs = poolsResp?.phase6EndMs || Date.parse("2026-12-01T07:00:00.000Z");
    const diff = endMs - Date.now();
    if (diff <= 0) return "第 6 期已结束（请关注第 7 期公告）";
    const days = Math.floor(diff / 86_400_000);
    const hrs = Math.floor((diff % 86_400_000) / 3_600_000);
    return `第 6 期剩余 ${days} 天 ${hrs} 小时（12/01 15:00 截止）`;
  }, [poolsResp?.phase6EndMs]);

  const copyText = (val: string, label: string) => {
    navigator.clipboard?.writeText(val);
    toast.success(`已复制 ${label}: ${val}`);
  };

  const handleAddLedgerEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    const w = pnlResp?.walletAddress || targetWallet;
    if (!w) {
      toast.error("请先填写或连接钱包地址");
      return;
    }
    const amt = Number(entryAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      toast.error("请输入大于 0 的 USD 金额");
      return;
    }
    setSubmittingLedger(true);
    try {
      const res = await fetch("/api/okx-xlayer/pnl", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({
          walletAddress: w,
          entryType,
          amountUsd: amt,
          poolName: entryPoolName.trim(),
          note: entryNote.trim(),
        }),
      });
      const j = await res.json();
      if (!res.ok || !j.ok) throw new Error(j.error || "保存失败");
      await mutatePnl(j.data, false);
      setEntryAmount("");
      setEntryNote("");
      toast.success("已记入真实收益台账");
    } catch (err: any) {
      toast.error(err?.message || "保存失败");
    } finally {
      setSubmittingLedger(false);
    }
  };

  const handleDeleteEntry = async (id: number) => {
    const w = pnlResp?.walletAddress || targetWallet;
    try {
      const res = await fetch(
        `/api/okx-xlayer/pnl?id=${id}&wallet=${encodeURIComponent(w)}`,
        { method: "DELETE", headers: authHeaders() }
      );
      const j = await res.json();
      if (!res.ok || !j.ok) throw new Error(j.error || "删除失败");
      await mutatePnl(j.data, false);
      toast.success("已删除流水记录");
    } catch (err: any) {
      toast.error(err?.message || "删除失败");
    }
  };

  /** 链上一键平仓撤资（X Layer Uniswap V3 NPM multicall: decreaseLiquidity 100% + collect） */
  const handleOneClickRemove = async (pos: XLayerLivePosition) => {
    try {
      let walletAddr = connectedWallet;
      if (!walletAddr) {
        walletAddr = (await connect()) || null;
      }
      if (!walletAddr) {
        toast.error("请先连接钱包（推荐使用 OKX Wallet 插件）");
        return;
      }
      const okConfirm = window.confirm(
        `确认一键平仓撤出 #${pos.tokenId}（${pos.poolName}，当前估值 ${fmtUsd(pos.valueUsd)} + 待领手续费 ${fmtUsd(pos.uncollectedFeesUsd)}）？\n\n提示：撤池不影响历史已结算小时的 OKX 奖励；若需继续挖矿请先在 OKX 开好新仓再撤旧仓，避免撞上随机快照持仓为 0。`
      );
      if (!okConfirm) return;

      setRemovingTokenId(pos.tokenId);
      if (walletChainId !== XLAYER_CHAIN_ID) {
        await switchChain(XLAYER_CHAIN_ID, {
          chainName: "X Layer Mainnet",
          rpcUrls: ["https://rpc.xlayer.tech", "https://xlayerrpc.okx.com"],
          nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
          blockExplorerUrls: [XLAYER_EXPLORER_BASE],
        });
      }

      const eth = (window as any).ethereum;
      if (!eth) throw new Error("未检测到浏览器钱包插件");

      const calls: `0x${string}`[] = [];
      const liq = BigInt(pos.liquidity || "0");
      if (liq > 0n) {
        calls.push(
          encodeFunctionData({
            abi: NPM_REMOVE_ABI,
            functionName: "decreaseLiquidity",
            args: [
              {
                tokenId: BigInt(pos.tokenId),
                liquidity: liq,
                amount0Min: 0n,
                amount1Min: 0n,
                deadline: BigInt(Math.floor(Date.now() / 1000) + 1200),
              },
            ],
          })
        );
      }
      calls.push(
        encodeFunctionData({
          abi: NPM_REMOVE_ABI,
          functionName: "collect",
          args: [
            {
              tokenId: BigInt(pos.tokenId),
              recipient: walletAddr as Address,
              amount0Max: MAX_UINT128,
              amount1Max: MAX_UINT128,
            },
          ],
        })
      );

      const data = encodeFunctionData({
        abi: NPM_REMOVE_ABI,
        functionName: "multicall",
        args: [calls],
      });

      const txHash: string = await eth.request({
        method: "eth_sendTransaction",
        params: [{ from: walletAddr, to: XLAYER_V3_NPM, data }],
      });
      toast.info(`已发送平仓交易 ${short(txHash)}，等待链上确认...`);
      await waitForTxReceipt(txHash, 60_000);
      toast.success(`#${pos.tokenId} 已成功平仓撤回双币与手续费！`);
      // 若本次有可观待领手续费，自动提示预填到「已领 LP 费」表单方便一键记账
      if (pos.uncollectedFeesUsd >= 0.01) {
        setEntryType("lp_fee_realized");
        setEntryAmount(pos.uncollectedFeesUsd.toFixed(2));
        setEntryPoolName(pos.poolName);
        setEntryNote(`一键平仓 #${pos.tokenId} 实收手续费`);
      }
      await mutatePnl();
    } catch (err: any) {
      toast.error(err?.shortMessage || err?.message || "平仓交易失败");
    } finally {
      setRemovingTokenId(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* 顶部标题与规则警报条 */}
      <section className="rounded-2xl border border-white/10 bg-slate-900/70 p-4 backdrop-blur">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-bold text-white">OKX Boost X-Liquidity 作战台</h1>
              <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
                X Layer · {poolsResp?.totalPools ?? 52} 个 V3/V4 池全配置
              </span>
              <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-300">
                {countdownText}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              内置 95% 主流币 + 5% RWA 极端偏置计算、当前区间活跃流动性总量核算、OKX 官方申购页直达，以及跨多仓真实净收益总账（含买 RWA 成本 / IL / LP 费 / OKX 补贴）。
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setActiveTab("radar")}
              className={`rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
                activeTab === "radar"
                  ? "bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-400/40"
                  : "bg-white/[0.04] text-slate-300 hover:bg-white/[0.08]"
              }`}
            >
              🎯 池子雷达 & 95/5 计算器 ({poolsResp?.totalPools ?? 52})
            </button>
            <button
              onClick={() => setActiveTab("pnl")}
              className={`rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
                activeTab === "pnl"
                  ? "bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-400/40"
                  : "bg-white/[0.04] text-slate-300 hover:bg-white/[0.08]"
              }`}
            >
              📊 真实总收益台账 & 一键平仓 ({pnlResp?.activePositions?.length ?? 0} 活跃仓)
            </button>
            <button
              onClick={handleForceRefreshPools}
              disabled={refreshingPools}
              className="rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-xs text-slate-200 transition hover:bg-white/[0.1] disabled:opacity-50"
            >
              {refreshingPools ? "链上刷新中..." : "↻ 刷新链上"}
            </button>
          </div>
        </div>

        {/* 关键规则底线提示 */}
        <div className="mt-3 grid grid-cols-1 gap-2 text-[11px] sm:grid-cols-4">
          <div className="rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-1.5 text-amber-200/90">
            <span className="font-semibold">宽度红线：</span>51 个 V3 池必须 <span className="font-mono font-bold">&gt;750 ticks (≥8%)</span> 且非全范围才亮 Bonus 灯
          </div>
          <div className="rounded-lg border border-cyan-500/25 bg-cyan-500/[0.06] px-3 py-1.5 text-cyan-200/90">
            <span className="font-semibold">净费口径：</span>X Layer V3 已开 25% 协议费，LP 净到手 <span className="font-mono font-bold">0.0375%</span>（下方已扣净）
          </div>
          <div className="rounded-lg border border-violet-500/25 bg-violet-500/[0.06] px-3 py-1.5 text-violet-200/90">
            <span className="font-semibold">补贴实测：</span>窄区间按活跃占比实发可破 <span className="font-mono font-bold">100% APR</span>（可切换保守封顶），须从 OKX 官方页下单
          </div>
          <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-3 py-1.5 text-emerald-200/90">
            <span className="font-semibold">防快照清零：</span>换仓请先在 OKX 开新仓再点本页一键撤旧，切忌空仓撞快照
          </div>
        </div>

        {/* 跨资产市场状态护栏（Market Regime Banner）+ 宏观事件倒计时 & 管理抽屉 */}
        {poolsResp?.marketRegime && (
          <div
            className={`mt-3 rounded-xl border p-3 space-y-2 ${
              poolsResp.marketRegime.regime === "BROAD_RISK_OFF"
                ? "border-red-500/50 bg-red-500/[0.14]"
                : poolsResp.marketRegime.regime === "CRYPTO_ISOLATED_CRASH"
                  ? "border-rose-500/45 bg-rose-500/[0.11]"
                  : poolsResp.marketRegime.regime === "MACRO_HIGH_RISK"
                    ? "border-amber-500/45 bg-amber-500/[0.10]"
                    : "border-emerald-500/25 bg-emerald-500/[0.06]"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={`text-xs font-bold ${
                    poolsResp.marketRegime.regime === "BROAD_RISK_OFF"
                      ? "text-red-200"
                      : poolsResp.marketRegime.regime === "CRYPTO_ISOLATED_CRASH"
                        ? "text-rose-200"
                        : poolsResp.marketRegime.regime === "MACRO_HIGH_RISK"
                          ? "text-amber-200"
                          : "text-emerald-200"
                  }`}
                >
                  {poolsResp.marketRegime.regime === "BROAD_RISK_OFF"
                    ? "🚨"
                    : poolsResp.marketRegime.regime === "CRYPTO_ISOLATED_CRASH"
                      ? "⚠️"
                      : poolsResp.marketRegime.regime === "MACRO_HIGH_RISK"
                        ? "⏳"
                        : "✅"}{" "}
                  {poolsResp.marketRegime.title}
                </span>
                {poolsResp.marketRegime.blockNewCryptoLp && (
                  <span className="rounded-full border border-rose-400/50 bg-rose-500/20 px-2 py-0.5 text-[10.5px] font-semibold text-rose-100">
                    🚫 暂缓拿U开加密LP
                  </span>
                )}
                {poolsResp.marketRegime.rwaDecoupledSafe && (
                  <span className="rounded-full border border-emerald-400/50 bg-emerald-500/20 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-100">
                    🛡️ 防御美股RWA解耦可用
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {(poolsResp.upcomingMacroEvents || []).slice(0, 4).map((ev) => (
                  <span
                    key={ev.id}
                    title={`${ev.title} (${ev.dateIso.replace("T", " ").slice(0, 16)} UTC)${ev.note ? ` · ${ev.note}` : ""}`}
                    className={`rounded-full border px-2 py-0.5 font-mono text-[10.5px] font-medium ${
                      ev.severity === "high"
                        ? "border-amber-400/45 bg-amber-500/15 text-amber-200"
                        : "border-slate-500/40 bg-slate-800/70 text-slate-300"
                    }`}
                  >
                    {formatMacroCountdownPill(ev)}
                  </span>
                ))}
                <button
                  type="button"
                  aria-expanded={showMacroDrawer}
                  aria-controls="macro-calendar-drawer"
                  onClick={() => setShowMacroDrawer((v) => !v)}
                  className="rounded-lg border border-white/15 bg-slate-950/70 px-2 py-0.5 text-[10.5px] font-medium text-slate-200 transition hover:bg-white/10"
                >
                  ⚙️ 管理宏观日历
                </button>
              </div>
            </div>

            <p className="text-[11.5px] leading-relaxed text-slate-200/95">
              {poolsResp.marketRegime.summary}
            </p>

            {poolsResp.marketRegime.guidanceBullets &&
              poolsResp.marketRegime.guidanceBullets.length > 0 && (
                <ul className="grid grid-cols-1 gap-1 text-[11px] text-slate-300/90 md:grid-cols-2">
                  {poolsResp.marketRegime.guidanceBullets.map((b, i) => (
                    <li key={i} className="flex items-start gap-1.5">
                      <span className="mt-0.5 text-cyan-400">•</span>
                      <span>{b}</span>
                    </li>
                  ))}
                </ul>
              )}

            {/* 内联宏观事件日历管理抽屉 */}
            {showMacroDrawer && (
              <div
                id="macro-calendar-drawer"
                className="mt-2 rounded-xl border border-white/10 bg-slate-950/85 p-3 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span id="macro-drawer-heading" className="text-xs font-semibold text-white">
                    📅 宏观风险事件日历管理（FOMC / CPI / 非农 / 财报 / 自定义）
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowMacroDrawer(false)}
                    className="rounded px-2 py-0.5 text-[11px] text-slate-400 hover:bg-white/10 hover:text-white"
                  >
                    收起 ✕
                  </button>
                </div>

                {/* 已有事件列表 */}
                <div className="max-h-40 space-y-1 overflow-y-auto">
                  {loadingMacroEvents ? (
                    <div className="py-2 text-[11px] text-slate-400">正在加载宏观事件...</div>
                  ) : macroEventsList.length === 0 ? (
                    <div className="py-2 text-[11px] text-slate-500">
                      当前无已保存的宏观事件，可在下方新增。
                    </div>
                  ) : (
                    macroEventsList.map((ev) => (
                      <div
                        key={ev.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.07] bg-slate-900/70 px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`rounded border px-1.5 py-0 font-mono text-[10px] ${
                              ev.severity === "high"
                                ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
                                : "border-amber-500/35 bg-amber-500/10 text-amber-200"
                            }`}
                          >
                            {ev.category} · {ev.severity === "high" ? "高危" : "中危"}
                          </span>
                          <span className="font-semibold text-white">{ev.title}</span>
                          <span className="font-mono text-[10px] text-cyan-300">
                            {ev.dateIso.replace("T", " ").slice(0, 16)} UTC
                          </span>
                          {ev.note && <span className="text-slate-400">— {ev.note}</span>}
                        </div>
                        <button
                          type="button"
                          onClick={() => handleDeleteMacroEvent(ev.id)}
                          disabled={deletingMacroId === ev.id}
                          className="rounded border border-rose-500/35 bg-rose-500/10 px-2 py-0.5 text-[10px] text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                        >
                          {deletingMacroId === ev.id ? "删除中..." : "删除"}
                        </button>
                      </div>
                    ))
                  )}
                </div>

                {/* 新增事件内联表单 */}
                <form
                  onSubmit={handleAddMacroEvent}
                  aria-labelledby="macro-drawer-heading"
                  className="grid grid-cols-1 gap-2 border-t border-white/10 pt-2.5 sm:grid-cols-12"
                >
                  <div className="sm:col-span-3">
                    <label htmlFor="macro-title" className="block text-[10px] text-slate-400">
                      事件标题 *
                    </label>
                    <input
                      id="macro-title"
                      name="title"
                      type="text"
                      required
                      maxLength={120}
                      placeholder="如 美联储 FOMC / NVDA 财报"
                      value={macroTitle}
                      onChange={(e) => setMacroTitle(e.target.value)}
                      className="mt-0.5 w-full rounded-lg border border-white/15 bg-slate-900 px-2 py-1.5 text-xs text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <label htmlFor="macro-date" className="block text-[10px] text-slate-400">
                      时间 (本地自动转 UTC) *
                    </label>
                    <input
                      id="macro-date"
                      name="dateIso"
                      type="datetime-local"
                      required
                      value={macroDateLocal}
                      onChange={(e) => setMacroDateLocal(e.target.value)}
                      className="mt-0.5 w-full rounded-lg border border-white/15 bg-slate-900 px-2 py-1.5 font-mono text-xs text-white focus:border-cyan-400 focus:outline-none"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="macro-category" className="block text-[10px] text-slate-400">
                      分类
                    </label>
                    <select
                      id="macro-category"
                      name="category"
                      value={macroCategory}
                      onChange={(e) => setMacroCategory(e.target.value as ClientMacroEventCategory)}
                      className="mt-0.5 w-full rounded-lg border border-white/15 bg-slate-900 px-2 py-1.5 text-xs text-white focus:border-cyan-400 focus:outline-none"
                    >
                      {MACRO_EVENT_CATEGORIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="sm:col-span-1">
                    <label htmlFor="macro-severity" className="block text-[10px] text-slate-400">
                      级别
                    </label>
                    <select
                      id="macro-severity"
                      name="severity"
                      value={macroSeverity}
                      onChange={(e) => setMacroSeverity(e.target.value as ClientMacroEventSeverity)}
                      className="mt-0.5 w-full rounded-lg border border-white/15 bg-slate-900 px-2 py-1.5 text-xs text-white focus:border-cyan-400 focus:outline-none"
                    >
                      <option value="high">高危</option>
                      <option value="medium">中危</option>
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="macro-note" className="block text-[10px] text-slate-400">
                      备注 (可选)
                    </label>
                    <input
                      id="macro-note"
                      name="note"
                      type="text"
                      maxLength={500}
                      placeholder="策略提示"
                      value={macroNote}
                      onChange={(e) => setMacroNote(e.target.value)}
                      className="mt-0.5 w-full rounded-lg border border-white/15 bg-slate-900 px-2 py-1.5 text-xs text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
                    />
                  </div>
                  <div className="flex items-end sm:col-span-1">
                    <button
                      type="submit"
                      disabled={savingMacro}
                      className="w-full rounded-lg bg-cyan-500/25 px-2 py-1.5 text-xs font-semibold text-cyan-100 ring-1 ring-cyan-400/40 transition hover:bg-cyan-500/35 disabled:opacity-50"
                    >
                      {savingMacro ? "保存..." : "+ 添加"}
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>
        )}

        {/* 跨市场走势脉搏（昨晚至今币圈/期货/恒指）+ 交易时段风向标 */}
        {poolsResp?.macroPulse && poolsResp.macroPulse.length > 0 && (
          <div className="mt-3 rounded-xl border border-white/[0.08] bg-slate-950/60 p-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold text-slate-300">🌐 跨市场实时风向标</span>
                {poolsResp.marketSessions &&
                  (["HK", "US", "EU"] as const).map((mk) => {
                    const s = poolsResp.marketSessions[mk];
                    if (!s) return null;
                    const cls =
                      s.state === "CLOSED_SAFE"
                        ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-200"
                        : s.state === "PRE_OPEN_RISK"
                          ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                          : "border-cyan-500/35 bg-cyan-500/15 text-cyan-200";
                    return (
                      <span key={mk} className={`rounded border px-1.5 py-0.5 text-[10px] ${cls}`}>
                        {s.label}
                      </span>
                    );
                  })}
              </div>
              <span className="text-[10px] text-slate-500">
                {poolsResp.geckoSynced ? "✅ GeckoTerminal 24h实测成交量已同步" : "⚠️ 24h成交量降级为7d均值"}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5 font-mono text-[10.5px]">
              {poolsResp.macroPulse.map((m) => {
                const chg = m.sinceLastNightChgPct ?? m.chgPct;
                const amp = m.sinceLastNightAmpPct ?? m.amp24hPct;
                const pos = (chg ?? 0) >= 0;
                return (
                  <div
                    key={m.symbol}
                    className="flex items-center gap-1.5 rounded-lg border border-white/[0.07] bg-white/[0.03] px-2 py-1"
                    title={`${m.label} (${m.symbol}) · 现价 ${fmtPrice(m.price)}${m.adrPct ? ` · 近期日均振幅 ${m.adrPct.toFixed(2)}%` : ""}${m.extTime ? ` · 更新 ${m.extTime}` : ""}`}
                  >
                    <span className="font-sans text-slate-300">{m.label}</span>
                    <span className="text-white font-semibold">{fmtPrice(m.price)}</span>
                    {chg !== null && (
                      <span className={pos ? "text-emerald-300" : "text-rose-300"}>
                        {pos ? "+" : ""}
                        {chg.toFixed(2)}%
                      </span>
                    )}
                    {amp !== null && amp > 0 && (
                      <span className="text-[9.5px] text-slate-400">幅{amp.toFixed(1)}%</span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {activeTab === "radar" ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          {/* 左侧：全局参数 + 51 池筛选表 */}
          <div className="space-y-3 xl:col-span-8">
            {/* 全局参数控制栏 */}
            <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-3.5">
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <label className="block text-[11px] text-slate-400">计划投入本金 (USD)</label>
                  <div className="mt-1 flex items-center gap-1.5">
                    <input
                      type="number"
                      min={100}
                      step={100}
                      value={capitalUsd}
                      onChange={(e) => setCapitalUsd(Math.max(0, Number(e.target.value) || 0))}
                      className="w-28 rounded-lg border border-white/15 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white focus:border-cyan-400 focus:outline-none"
                    />
                    {[500, 1000, 2000, 5000, 10000].map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setCapitalUsd(v)}
                        className={`rounded-lg px-2 py-1.5 font-mono text-[11px] transition ${
                          capitalUsd === v
                            ? "bg-cyan-500/25 text-cyan-200 ring-1 ring-cyan-400/40"
                            : "bg-white/[0.04] text-slate-400 hover:bg-white/[0.08] hover:text-white"
                        }`}
                      >
                        ${v >= 1000 ? `${v / 1000}k` : v}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] text-slate-400">区间与偏置策略</label>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {(
                      [
                        ["bias95", "95% 主流 + 5% RWA (800t)"],
                        ["bias88", "88% 主流 + 12% RWA (800t)"],
                        ["sym50", "50/50 对称 (840t)"],
                        ["custom", "自定义宽度/比例"],
                      ] as const
                    ).map(([k, label]) => (
                      <button
                        key={k}
                        onClick={() => setPresetMode(k)}
                        className={`rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition ${
                          presetMode === k
                            ? "bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-400/40"
                            : "bg-white/[0.04] text-slate-300 hover:bg-white/[0.08]"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {presetMode === "custom" && (
                  <div className="flex flex-wrap items-end gap-3 border-t border-white/5 pt-2.5 w-full">
                    <div>
                      <label className="block text-[11px] text-slate-400">
                        总宽度 (ticks，RWA 需 &gt;750t / 稳定币支持 1t)
                      </label>
                      <div className="mt-1 flex items-center gap-1.5">
                        <input
                          type="number"
                          min={1}
                          max={4000}
                          step={1}
                          value={customWidthTicks}
                          onChange={(e) => setCustomWidthTicks(Math.max(1, Number(e.target.value) || 1))}
                          className="w-20 rounded-lg border border-white/15 bg-slate-950 px-2 py-1 font-mono text-xs text-white"
                        />
                        {[1, 10, 800].map((wt) => (
                          <button
                            key={wt}
                            type="button"
                            onClick={() => setCustomWidthTicks(wt)}
                            className={`rounded px-1.5 py-0.5 font-mono text-[10px] transition ${
                              customWidthTicks === wt
                                ? "bg-cyan-500/25 text-cyan-200 ring-1 ring-cyan-400/40"
                                : "bg-white/[0.05] text-slate-400 hover:bg-white/[0.1] hover:text-white"
                            }`}
                          >
                            {wt}t
                          </button>
                        ))}
                        <span className="font-mono text-[11px] text-slate-400">
                          ≈ {((Math.pow(1.0001, customWidthTicks) - 1) * 100).toFixed(2)}%
                        </span>
                        {customWidthTicks <= 750 && !activeSelected?.pool.isStablePair && (
                          <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300">
                            ≤750t 无 OKX 补贴
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex-1 min-w-[240px]">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="text-[11px] text-slate-400">
                          配比偏置（{activeSelected?.plan.majorSymbol || "主流币"}{" "}
                          <span className="font-mono font-semibold text-emerald-300">{customBiasPct}%</span> /{" "}
                          {activeSelected?.plan.otherSymbol || "标币"}{" "}
                          <span className="font-mono font-semibold text-amber-300">{100 - customBiasPct}%</span>）
                        </label>
                        <div className="flex items-center gap-1 font-mono text-[10px]">
                          {[5, 20, 50, 80, 95].map((pct) => (
                            <button
                              key={pct}
                              type="button"
                              onClick={() => setCustomBiasPct(pct)}
                              className={`rounded px-1.5 py-0.5 transition ${
                                customBiasPct === pct
                                  ? "bg-emerald-500/25 text-emerald-200 ring-1 ring-emerald-400/40"
                                  : "bg-white/[0.05] text-slate-400 hover:bg-white/[0.1] hover:text-white"
                              }`}
                              title={`${pct}% ${activeSelected?.plan.majorSymbol || "主流币"} + ${100 - pct}% ${activeSelected?.plan.otherSymbol || "标币"}`}
                            >
                              {pct}/{100 - pct}
                            </button>
                          ))}
                        </div>
                      </div>
                      <input
                        type="range"
                        min={3}
                        max={97}
                        value={customBiasPct}
                        onChange={(e) => setCustomBiasPct(Number(e.target.value))}
                        className="mt-2 w-full max-w-xs accent-emerald-400"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* 池子分类筛选条 + 费率口径切换 */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      ["live_top", "🏆 今日综合推荐"],
                      ["rock_solid", "🛡️ 真稳健优先"],
                      ["recommended", "⭐ 静态精选"],
                      ["bias95", "🔥 95/5 躺吃"],
                      ["crypto247", "💎 币圈 7×24"],
                      ["corr_rwa", "📈 股-指蓝海"],
                      ["all", `全量 ${poolsResp?.totalPools ?? 52} 池`],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setGroupFilter(k)}
                      className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                        groupFilter === k
                          ? k === "rock_solid"
                            ? "bg-emerald-500/25 text-emerald-100 ring-1 ring-emerald-400/45"
                            : "bg-white/15 text-white ring-1 ring-white/20"
                          : "bg-white/[0.03] text-slate-400 hover:bg-white/[0.07] hover:text-slate-200"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                  {groupFilter !== "all" && (
                    <label className="ml-1 flex cursor-pointer items-center gap-1 text-[11px] text-slate-400">
                      <input
                        type="checkbox"
                        checked={hideAvoid}
                        onChange={(e) => setHideAvoid(e.target.checked)}
                        className="accent-rose-400"
                      />
                      隐藏低分/陷阱
                    </label>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex rounded-lg border border-white/10 bg-slate-950/70 p-0.5 text-[10.5px]">
                    <button
                      type="button"
                      onClick={() => setUseReal24hVol(true)}
                      className={`rounded px-2 py-0.5 transition ${
                        useReal24hVol
                          ? "bg-emerald-500/25 text-emerald-200 font-semibold"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                      title="按 GeckoTerminal 真实 24h 链上成交量核算纯 LP 费，防止 7d 历史均值虚高误导"
                    >
                      24h实测费
                    </button>
                    <button
                      type="button"
                      onClick={() => setUseReal24hVol(false)}
                      className={`rounded px-2 py-0.5 transition ${
                        !useReal24hVol
                          ? "bg-cyan-500/25 text-cyan-200 font-semibold"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                      title="按 OKX 页面标称 7 日均值 Base APY 核算"
                    >
                      OKX 7d均值
                    </button>
                  </div>
                  <div className="flex rounded-lg border border-white/10 bg-slate-950/70 p-0.5 text-[10.5px]">
                    <button
                      type="button"
                      onClick={() => setOkxUncappedMode(true)}
                      className={`rounded px-2 py-0.5 transition ${
                        okxUncappedMode
                          ? "bg-amber-500/25 text-amber-200 font-semibold"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                      title="实测口径（纯币 ETH-USDG 实测 133% + 币股 POPMTx-USDC 实测 151%）：OKX 后端按合规活跃流动性占比发放、不封顶 100% APR，预算自动同步当前最新一期"
                    >
                      补贴不封顶(实测)
                    </button>
                    <button
                      type="button"
                      onClick={() => setOkxUncappedMode(false)}
                      className={`rounded px-2 py-0.5 transition ${
                        !okxUncappedMode
                          ? "bg-violet-500/25 text-violet-200 font-semibold"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                      title="保守参考：假设单仓 OKX 奖励金最高封顶 100% APR（与 OKX 前端预览上限一致）"
                    >
                      100%封顶参考
                    </button>
                  </div>
                  <input
                    type="text"
                    placeholder="搜索池子如 OKB / POPMT / NVDA..."
                    value={searchText}
                    onChange={(e) => setSearchText(e.target.value)}
                    className="w-44 rounded-lg border border-white/10 bg-slate-950/80 px-2.5 py-1 text-xs text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
                  />
                </div>
              </div>
            </div>

            {/* 池子实时数据表 */}
            <div className="overflow-hidden rounded-2xl border border-white/10 bg-slate-900/60">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-white/10 bg-slate-950/60 text-[11px] text-slate-400">
                    <tr>
                      <th className="px-3 py-2.5">池子 / 实时评分与稳健度</th>
                      <th className="px-2 py-2.5 text-right">折溢价 / ADR · 30日波动</th>
                      <th className="px-2 py-2.5 text-right">集中 / 区间深度</th>
                      <th className="px-2 py-2.5 text-right">24h实测 / 推荐仓</th>
                      <th className="px-2 py-2.5 text-right">毛APR (LP+补)</th>
                      <th className="px-3 py-2.5 text-right">预估净APR (扣IL)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05]">
                    {poolsLoading ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-10 text-center text-slate-400">
                          正在通过 Multicall3 批量读取 X Layer 池深度、GeckoTerminal 24h 成交量与跨市场行情...
                        </td>
                      </tr>
                    ) : filteredRows.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                          没有匹配的池子
                        </td>
                      </tr>
                    ) : (
                      filteredRows.map(({ pool, plan }) => {
                        const selected = activeSelected?.pool.poolAddress === pool.poolAddress;
                        const isOverCap = capitalUsd > pool.recMaxUsd;
                        const sp = pool.spreadVsExtPct;
                        const scoreCls =
                          VERDICT_BADGE[pool.liveVerdict] || VERDICT_BADGE["观望择机"];
                        const steadyMeta = pool.steadiness
                          ? STEADINESS_BADGE[pool.steadiness.tier]
                          : null;
                        const calBadge = pool.calendar?.badge ?? null;
                        const calCls =
                          pool.calendar?.level === "danger"
                            ? "border-rose-500/45 bg-rose-500/15 text-rose-200"
                            : pool.calendar?.level === "warn"
                              ? "border-amber-500/45 bg-amber-500/15 text-amber-200"
                              : "border-emerald-500/40 bg-emerald-500/15 text-emerald-200";
                        const capStatus = pool.dynamicCapitalApr?.capacityStatus;
                        const shareColorCls =
                          capStatus === "OVERSIZED"
                            ? "font-semibold text-rose-300"
                            : capStatus === "TIGHT"
                              ? "font-semibold text-amber-300"
                              : "text-slate-400";
                        return (
                          <tr
                            key={pool.poolAddress}
                            onClick={() => setSelectedPoolAddr(pool.poolAddress)}
                            className={`cursor-pointer transition ${
                              selected
                                ? "bg-cyan-500/[0.12]"
                                : "hover:bg-white/[0.04]"
                            }`}
                          >
                            <td className="px-3 py-2.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-semibold text-white">{pool.name}</span>
                                {pool.protocolName === "Uniswap V4" && (
                                  <span className="rounded border border-fuchsia-500/40 bg-fuchsia-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-fuchsia-300">
                                    V4
                                  </span>
                                )}
                                <span
                                  className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${scoreCls}`}
                                  title={`综合实战评分 ${pool.liveScore}/100 (${pool.liveVerdict})`}
                                >
                                  {pool.liveScore} {pool.liveVerdict}
                                </span>
                                {steadyMeta && pool.steadiness.tier !== "STABLE" && (
                                  <span
                                    className={`rounded border px-1.5 py-0 text-[9.5px] font-medium ${steadyMeta.cls}`}
                                    title={pool.steadiness.reason}
                                  >
                                    {steadyMeta.label}
                                  </span>
                                )}
                                {calBadge && (
                                  <span
                                    className={`rounded border px-1.5 py-0 text-[9.5px] font-medium ${calCls}`}
                                    title={`财报日: ${pool.calendar?.nextEarningsDate ?? "暂无"} · 最近除息: ${pool.calendar?.lastExDivDate ?? "—"} · 下次除息: ${pool.calendar?.nextExDivDate ?? "—"}`}
                                  >
                                    {calBadge}
                                  </span>
                                )}
                                {(pool.riskFlags || []).slice(0, 2).map((rf, idx) => (
                                  <span
                                    key={idx}
                                    className={`rounded border px-1 py-0 text-[9.5px] ${
                                      rf.level === "ok"
                                        ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                                        : rf.level === "danger"
                                          ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
                                          : "border-amber-500/35 bg-amber-500/10 text-amber-200"
                                    }`}
                                  >
                                    {rf.text}
                                  </span>
                                ))}
                              </div>
                              <div className="mt-0.5 text-[10px] text-slate-400">
                                DEX {fmtPrice(pool.displayPrice || pool.unwrappedDexPrice)} {pool.displayQuoteSymbol} · OKX {fmtUsd(pool.okxDailyUsd, 0)}/d ·{" "}
                                <span
                                  className={shareColorCls}
                                  title={pool.dynamicCapitalApr?.dilutionWarning ?? undefined}
                                >
                                  占 {plan.mySharePct.toFixed(1)}%
                                  {capStatus === "OVERSIZED" ? " (超容)" : ""}
                                </span>
                              </div>
                            </td>
                            <td className="px-2 py-2.5 text-right font-mono">
                              {sp !== null ? (
                                <div
                                  className={`font-semibold ${
                                    sp <= -0.5
                                      ? "text-emerald-300"
                                      : sp >= 0.8
                                        ? "text-rose-300"
                                        : "text-slate-200"
                                  }`}
                                >
                                  {sp >= 0 ? "+" : ""}
                                  {sp.toFixed(2)}%
                                </div>
                              ) : (
                                <div className="text-[10px] text-slate-500">—</div>
                              )}
                              <div className="text-[10px] text-slate-400">
                                {pool.pairAdrPct !== null
                                  ? `ADR ${pool.pairAdrPct.toFixed(2)}%${pool.rangeSafetyRatio ? ` (${pool.rangeSafetyRatio.toFixed(1)}x)` : ""}`
                                  : pool.realExtPrice !== null
                                    ? fmtPrice(pool.realExtPrice)
                                    : "—"}
                              </div>
                              {(pool.span30dPct !== null || pool.annVol30dPct !== null) && (
                                <div
                                  className={`text-[9.5px] ${
                                    pool.span30dPct !== null && pool.span30dPct <= 10
                                      ? "text-emerald-300/90"
                                      : pool.span30dPct !== null && pool.span30dPct >= 18
                                        ? "text-amber-300/90"
                                        : "text-slate-400"
                                  }`}
                                  title={`30日总振幅 ${pool.span30dPct ?? "—"}% · 30日年化波动 ${pool.annVol30dPct ?? "—"}% · 最大单日 ${pool.maxDayRet30dPct ?? "—"}%`}
                                >
                                  30日振幅 {pool.span30dPct !== null ? `${pool.span30dPct.toFixed(1)}%` : "—"} · 年化{" "}
                                  {pool.annVol30dPct !== null ? `${pool.annVol30dPct.toFixed(0)}%` : "—"}
                                </div>
                              )}
                            </td>
                            <td className="px-2 py-2.5 text-right font-mono">
                              <div className="text-slate-200">
                                {fmtUsd(plan.depthAtWidthUsd, 0)}
                                {(pool.isStablePair || pool.tickWidthRule <= 10) && (
                                  <span className="ml-1 text-[9.5px] text-cyan-300">
                                    ({plan.widthTicks}t)
                                  </span>
                                )}
                              </div>
                              <div
                                className={`text-[10px] ${
                                  pool.isStablePair
                                    ? "text-cyan-300"
                                    : pool.effConc <= 8
                                      ? "text-emerald-300"
                                      : pool.effConc >= 16
                                        ? "text-rose-300"
                                        : "text-amber-300"
                                }`}
                              >
                                {pool.isStablePair && plan.widthTicks === 1
                                  ? "1-Tick深度"
                                  : `集中 ${pool.effConc >= 100 ? Math.round(pool.effConc) : pool.effConc.toFixed(1)}x`}
                              </div>
                            </td>
                            <td className="px-2 py-2.5 text-right font-mono text-[11px]">
                              <div className={pool.isVolumeInflated7d ? "text-rose-300" : "text-slate-200"}>
                                {pool.vol24hUsd !== null ? `量 ${fmtUsd(pool.vol24hUsd, 0)}` : "7d均值"}
                              </div>
                              <div className={`text-[10px] ${isOverCap ? "text-amber-300" : "text-slate-400"}`}>
                                荐 {fmtUsd(pool.recMinUsd, 0)}~{fmtUsd(pool.recMaxUsd, 0)}
                              </div>
                            </td>
                            <td className="px-2 py-2.5 text-right font-mono">
                              <div className="font-semibold text-emerald-300">
                                {plan.estTotalAprActivePct.toFixed(0)}%
                                <span className="ml-1 text-[10px] font-normal text-slate-400">
                                  ({fmtUsd(plan.estDailyTotalActiveUsd)}/d)
                                </span>
                              </div>
                              <div className="text-[10px] text-slate-400">
                                LP {plan.estLpAprPct.toFixed(0)}% + 补{" "}
                                <span className={okxUncappedMode && plan.estOkxAprUncappedPct > 100 ? "text-amber-300 font-semibold" : ""}>
                                  {plan.estOkxAprActivePct.toFixed(0)}%
                                </span>
                                {!okxUncappedMode && plan.estOkxAprUncappedPct > 110 && (
                                  <span className="text-emerald-400/80">
                                    {" "}
                                    (不封顶{plan.estOkxAprUncappedPct.toFixed(0)}%)
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono">
                              <div
                                className={`font-semibold ${
                                  plan.estNetAprCappedPct >= 60
                                    ? "text-emerald-300"
                                    : plan.estNetAprCappedPct >= 15
                                      ? "text-cyan-200"
                                      : "text-rose-300"
                                }`}
                              >
                                {plan.estNetAprCappedPct >= 0 ? "+" : ""}
                                {plan.estNetAprCappedPct.toFixed(0)}%
                              </div>
                              <div className="text-[10px] text-slate-400">
                                {plan.estIlDragAprPct !== null
                                  ? `IL≈-${plan.estIlDragAprPct.toFixed(0)}% · ${fmtUsd(plan.estDailyNetCappedUsd)}/d`
                                  : `${fmtUsd(plan.estDailyTotalActiveUsd)}/d`}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* 右侧：选中池子的 95/5 偏置精准开仓计算器 & 一键直达 OKX 面板 */}
          <div className="xl:col-span-4">
            {activeSelected ? (
              <div className="sticky top-16 max-h-[calc(100vh-5rem)] overflow-y-auto space-y-2.5 rounded-2xl border border-cyan-500/25 bg-slate-900/80 p-3.5 backdrop-blur">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h2 className="text-base font-bold text-white">{activeSelected.pool.name}</h2>
                      {activeSelected.pool.protocolName === "Uniswap V4" && (
                        <span className="rounded border border-fuchsia-500/40 bg-fuchsia-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-fuchsia-300">
                          V4
                        </span>
                      )}
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                          VERDICT_BADGE[activeSelected.pool.liveVerdict] || VERDICT_BADGE["观望择机"]
                        }`}
                      >
                        {activeSelected.pool.liveScore}分 · {activeSelected.pool.liveVerdict}
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[10px] ${
                          GROUP_BADGE[activeSelected.pool.strategyGroup].cls
                        }`}
                      >
                        {GROUP_BADGE[activeSelected.pool.strategyGroup].label}
                      </span>
                    </div>
                  </div>
                  <a
                    href={activeSelected.pool.okxUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="shrink-0 inline-flex items-center gap-1 rounded-lg bg-gradient-to-r from-cyan-500 to-emerald-500 px-2.5 py-1.5 text-[11px] font-bold text-slate-950 shadow-md shadow-cyan-500/20 transition hover:brightness-110"
                    title="打开 OKX 官方申购页（100% 合规享补贴）"
                  >
                    ↗ OKX 申购
                  </a>
                </div>
                <div className="space-y-1">
                  <div>
                    {activeSelected.pool.riskFlags && activeSelected.pool.riskFlags.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {activeSelected.pool.riskFlags.map((rf, i) => (
                          <span
                            key={i}
                            className={`rounded border px-1.5 py-0.5 text-[10px] ${
                              rf.level === "ok"
                                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                                : rf.level === "danger"
                                  ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
                                  : "border-amber-500/35 bg-amber-500/10 text-amber-200"
                            }`}
                          >
                            {rf.text}
                          </span>
                        ))}
                      </div>
                    )}
                    <p className="text-[11px] leading-relaxed text-slate-300">
                      {activeSelected.pool.auditNote}
                    </p>
                  </div>
                </div>

                {/* Bonus 亮灯状态校验 */}
                <div
                  className={`rounded-xl border px-3 py-2 text-xs ${
                    activeSelected.plan.bonusEligible
                      ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                      : "border-rose-500/40 bg-rose-500/15 text-rose-200"
                  }`}
                >
                  {activeSelected.plan.bonusEligible ? (
                    activeSelected.pool.isStablePair || activeSelected.pool.tickWidthRule <= 10 ? (
                      <>
                        ✅ <strong>满足稳定币窄区间奖励门槛</strong>：当前宽度{" "}
                        <span className="font-mono font-bold">
                          {activeSelected.plan.widthTicks} ticks ({activeSelected.plan.widthPct.toFixed(2)}%)
                        </span>{" "}
                        ，粘贴到 OKX 后请确认页面奖励徽章亮起。
                      </>
                    ) : (
                      <>
                        ✅ <strong>满足 OKX 奖励门槛</strong>：总宽{" "}
                        <span className="font-mono font-bold">
                          {activeSelected.plan.widthTicks} ticks ({activeSelected.plan.widthPct.toFixed(2)}%)
                        </span>{" "}
                        &gt; 750 ticks，粘贴到 OKX 后请确认页面奖励徽章亮起。
                      </>
                    )
                  ) : (
                    <>
                      ⚠️ <strong>未达 OKX 奖励门槛</strong>：当前仅{" "}
                      <span className="font-mono font-bold">
                        {activeSelected.plan.widthTicks} ticks ({activeSelected.plan.widthPct.toFixed(2)}%)
                      </span>
                      ，OKX 补贴将为 0（仅赚纯 LP 费）。请把宽度调回 ≥ 800 ticks。
                    </>
                  )}
                </div>

                {/* V4 稳定币脱锚归因与深度审计卡片（如 USDG-USDT V4） */}
                {activeSelected.pool.stableV4Audit && (() => {
                  const audit = activeSelected.pool.stableV4Audit;
                  const bins = audit.tickBins || [];
                  const maxBinDepth = Math.max(...bins.map((b) => b.depth1bpUsd), 1);
                  const widthRows = [
                    audit.aprByWidth.w1,
                    audit.aprByWidth.w5,
                    audit.aprByWidth.w10,
                  ];
                  return (
                    <div className="rounded-xl border border-fuchsia-500/35 bg-slate-950/85 p-3 space-y-2.5 text-[11px]">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="font-bold text-fuchsia-200">
                          🔬 V4 稳定币脱锚归因与深度审计
                        </span>
                        <div className="flex items-center gap-1.5 font-mono text-[10px]">
                          <span className="rounded border border-fuchsia-400/40 bg-fuchsia-500/15 px-1.5 py-0.5 text-fuchsia-200">
                            去泡沫 {audit.realisticScore}/100
                          </span>
                          <span className="text-slate-400">
                            LP费 {audit.lpFeeBps}bp
                          </span>
                        </div>
                      </div>

                      {/* 1. 三角锚定归因 */}
                      <div
                        className={`rounded-lg border p-2 space-y-1.5 ${
                          audit.peg.cause === "BALANCED"
                            ? "border-emerald-500/30 bg-emerald-500/[0.08]"
                            : "border-amber-500/35 bg-amber-500/[0.09]"
                        }`}
                      >
                        <div className="font-semibold text-white">
                          🧭 三角锚定归因：{audit.peg.headline}
                        </div>
                        <div className="grid grid-cols-2 gap-x-2 gap-y-1 font-mono text-[10px] text-slate-300">
                          <div className="flex justify-between">
                            <span className="text-slate-400">OKX USDC/USDT</span>
                            <span>
                              {audit.peg.okxUsdcUsdt !== null ? audit.peg.okxUsdcUsdt.toFixed(5) : "—"}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">OKX USDT/USD</span>
                            <span>
                              {audit.peg.okxUsdtUsd !== null ? audit.peg.okxUsdtUsd.toFixed(5) : "—"}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">Kraken USDT/USD</span>
                            <span>
                              {audit.peg.krakenUsdtUsd !== null ? audit.peg.krakenUsdtUsd.toFixed(5) : "—"}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">DEX vs CEX</span>
                            <span
                              className={
                                audit.peg.dexVsCexSpreadBps !== null &&
                                Math.abs(audit.peg.dexVsCexSpreadBps) >= 3
                                  ? "font-semibold text-amber-300"
                                  : "text-cyan-200"
                              }
                            >
                              {audit.peg.dexVsCexSpreadBps !== null
                                ? `${audit.peg.dexVsCexSpreadBps >= 0 ? "+" : ""}${audit.peg.dexVsCexSpreadBps.toFixed(1)}bp`
                                : "—"}
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* 2. 24h 拥挤度与深度变化 */}
                      <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-white/10 bg-slate-900/75 p-2 font-mono text-[10px]">
                        <div>
                          <div className="font-sans text-slate-400">当前 Tick vs 24h前</div>
                          <div className="mt-0.5 text-white">
                            {audit.currentTick}{" "}
                            <span className="text-slate-400">
                              vs {audit.tick24hAgo ?? "—"}
                            </span>
                            {audit.tickDelta24h !== null && (
                              <span
                                className={`ml-1 ${
                                  Math.abs(audit.tickDelta24h) >= 3
                                    ? "text-amber-300"
                                    : "text-emerald-300"
                                }`}
                              >
                                ({audit.tickDelta24h >= 0 ? "+" : ""}
                                {audit.tickDelta24h}t)
                              </span>
                            )}
                          </div>
                        </div>
                        <div>
                          <div className="font-sans text-slate-400">1bp 深度 vs 24h前</div>
                          <div className="mt-0.5 text-white">
                            {fmtUsd(audit.depth1bpUsd, 0)}{" "}
                            <span className="text-slate-400">
                              / {audit.depth1bp24hAgoUsd !== null ? fmtUsd(audit.depth1bp24hAgoUsd, 0) : "—"}
                            </span>
                          </div>
                        </div>
                        <div>
                          <div className="font-sans text-slate-400">24h 拥挤度占比</div>
                          <div
                            className={`mt-0.5 font-semibold ${
                              audit.crowdingRatioPct !== null && audit.crowdingRatioPct < 35
                                ? "text-amber-300"
                                : "text-cyan-300"
                            }`}
                          >
                            {audit.crowdingRatioPct !== null
                              ? `${audit.crowdingRatioPct.toFixed(1)}%`
                              : "—"}
                            {audit.real24hFeeUsd !== null && (
                              <span className="ml-1 font-normal text-slate-400">
                                (24h费 {fmtUsd(audit.real24hFeeUsd, 1)})
                              </span>
                            )}
                          </div>
                        </div>
                        <div>
                          <div className="font-sans text-slate-400">1-Tick 墙占比 / 主墙位</div>
                          <div className="mt-0.5 text-emerald-300">
                            {audit.oneTickWallSharePct.toFixed(1)}% · tick {audit.peakWallTick}
                          </div>
                        </div>
                      </div>

                      {/* 3. 迷你逐 Tick 深度柱状图 */}
                      {bins.length > 0 && (
                        <div className="rounded-lg border border-white/10 bg-slate-900/70 p-2 space-y-1.5">
                          <div className="flex items-center justify-between text-[10px]">
                            <span className="text-slate-300 font-medium">
                              逐 Tick 流动性墙分布（1bp 深度）
                            </span>
                            <span className="font-mono text-slate-400">
                              主墙 {fmtUsd(audit.peakWallDepth1bpUsd, 0)} @ t={audit.peakWallTick}
                            </span>
                          </div>
                          <div className="flex h-14 items-end gap-[2px] pt-1">
                            {bins.map((b) => {
                              const pct = Math.max(
                                6,
                                Math.round((b.depth1bpUsd / maxBinDepth) * 100)
                              );
                              const isPeak = b.tick === audit.peakWallTick;
                              const barCls = b.isCurrent
                                ? "bg-gradient-to-t from-fuchsia-500 to-cyan-400 ring-1 ring-cyan-300/80"
                                : b.isAnchor24h
                                  ? "bg-amber-400/80"
                                  : isPeak
                                    ? "bg-emerald-400/75"
                                    : "bg-slate-600/75 hover:bg-slate-400/80";
                              return (
                                <div
                                  key={b.tick}
                                  className="flex h-full flex-1 flex-col justify-end"
                                  title={`tick ${b.tick} · 价 ${b.price.toFixed(5)} · 1bp深度 ${fmtUsd(b.depth1bpUsd, 0)}${b.isCurrent ? " [当前Tick]" : ""}${b.isAnchor24h ? " [24h前]" : ""}${isPeak ? " [主墙]" : ""}`}
                                >
                                  <div
                                    style={{ height: `${pct}%` }}
                                    className={`w-full rounded-t-[2px] transition-all ${barCls}`}
                                  />
                                </div>
                              );
                            })}
                          </div>
                          <div className="flex items-center justify-between font-mono text-[9.5px] text-slate-400">
                            <span>t={bins[0]?.tick}</span>
                            <div className="flex items-center gap-2 font-sans">
                              <span className="inline-flex items-center gap-1 text-cyan-300">
                                <span className="inline-block h-2 w-2 rounded-sm bg-gradient-to-t from-fuchsia-500 to-cyan-400" />
                                当前({audit.currentTick})
                              </span>
                              <span className="inline-flex items-center gap-1 text-amber-300">
                                <span className="inline-block h-2 w-2 rounded-sm bg-amber-400/80" />
                                24h前
                              </span>
                              <span className="inline-flex items-center gap-1 text-emerald-300">
                                <span className="inline-block h-2 w-2 rounded-sm bg-emerald-400/75" />
                                主墙
                              </span>
                            </div>
                            <span>t={bins[bins.length - 1]?.tick}</span>
                          </div>
                        </div>
                      )}

                      {/* 4. 1-Tick / 5-Tick / 10-Tick 三档真实 APR 表 */}
                      <div className="overflow-x-auto rounded-lg border border-white/10 bg-slate-900/70">
                        {audit.okxEligibility?.source === "okx_v6_verified" &&
                          audit.okxEligibility.ineligibleActiveSharePct >= 5 && (
                            <div className="flex flex-wrap items-center justify-between gap-1 border-b border-emerald-500/25 bg-emerald-500/10 px-2 py-1 text-[10px] text-emerald-200">
                              <span className="font-semibold">
                                🎯 已剔除 {audit.okxEligibility.ineligibleActiveSharePct.toFixed(1)}% 无补贴LP（OKX 补贴实际放大{" "}
                                {audit.okxEligibility.bonusBoostMultiplier.toFixed(2)}x）
                              </span>
                              <span className="font-mono text-[9.5px] text-emerald-300/80">
                                核验 Top {audit.okxEligibility.checkedWallets} 鲸（{audit.okxEligibility.ineligibleWallets} 户无补贴 · 覆盖 {audit.okxEligibility.scannedCoveragePct.toFixed(0)}%）
                              </span>
                            </div>
                          )}
                        <div className="flex items-center justify-between border-b border-white/10 px-2 py-1 text-[10px]">
                          <span className="font-semibold text-slate-200">
                            三档宽度实算 APR（按本金 {fmtUsd(audit.capitalUsd, 0)}）
                          </span>
                          <span className="font-mono text-slate-400">
                            回锚磨损 {audit.reversionDragBps.toFixed(1)}bp
                            {audit.breakevenDays10Tick !== null &&
                              ` · 10t回本≈${audit.breakevenDays10Tick.toFixed(1)}天`}
                          </span>
                        </div>
                        <table className="w-full text-right font-mono text-[10px]">
                          <thead className="border-b border-white/[0.07] text-slate-400">
                            <tr>
                              <th className="px-2 py-1 text-left font-sans">宽度</th>
                              <th className="px-1.5 py-1 font-sans">占池</th>
                              <th className="px-1.5 py-1 font-sans">补贴APR</th>
                              <th className="px-1.5 py-1 font-sans">手续费</th>
                              <th className="px-1.5 py-1 font-sans">合计APR</th>
                              <th className="px-2 py-1 font-sans text-amber-300">回流拥挤后补</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-white/[0.05]">
                            {widthRows.map((row) => (
                              <tr key={row.widthTicks} className="hover:bg-white/[0.03]">
                                <td className="px-2 py-1 text-left font-semibold text-white">
                                  {row.widthTicks}-Tick
                                </td>
                                <td className="px-1.5 py-1 text-slate-300">
                                  {row.sharePct.toFixed(2)}%
                                </td>
                                <td className="px-1.5 py-1 text-emerald-300">
                                  {row.bonusAprPct.toFixed(1)}%
                                </td>
                                <td className="px-1.5 py-1 text-cyan-300">
                                  {row.feeAprPct.toFixed(1)}%
                                </td>
                                <td className="px-1.5 py-1 font-bold text-white">
                                  {row.totalApr.toFixed(1)}%
                                </td>
                                <td className="px-2 py-1 font-semibold text-amber-300">
                                  {row.normalCrowdedBonusAprPct.toFixed(1)}%
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      {/* 5. 实战操作建议 */}
                      {audit.tacticalAdvice && audit.tacticalAdvice.length > 0 && (
                        <div className="rounded-lg border border-cyan-500/25 bg-cyan-500/[0.06] p-2 space-y-1">
                          <div className="font-semibold text-cyan-200">💡 实战操作建议</div>
                          <ul className="space-y-0.5 text-[10.5px] leading-relaxed text-slate-200">
                            {audit.tacticalAdvice.map((tip, idx) => (
                              <li key={idx} className="flex items-start gap-1.5">
                                <span className="text-cyan-400">•</span>
                                <span>{tip}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* 非稳定币池：30日稳健度与事件日历诊断卡片 */}
                {!activeSelected.pool.stableV4Audit && !activeSelected.pool.isStablePair && (
                  <div className="rounded-xl border border-white/10 bg-slate-950/75 p-3 space-y-2 text-[11px]">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="font-bold text-slate-200">
                        🛡️ 30日稳健度与事件日历诊断
                      </span>
                      {activeSelected.pool.steadiness && (
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                            STEADINESS_BADGE[activeSelected.pool.steadiness.tier]?.cls ||
                            "border-slate-500/40 bg-slate-700/30 text-slate-200"
                          }`}
                        >
                          {activeSelected.pool.steadiness.label}
                          {activeSelected.pool.steadiness.scoreDelta !== 0
                            ? ` (${activeSelected.pool.steadiness.scoreDelta > 0 ? "+" : ""}${activeSelected.pool.steadiness.scoreDelta}分)`
                            : ""}
                        </span>
                      )}
                    </div>

                    {activeSelected.pool.steadiness?.reason && (
                      <p className="text-[10.5px] leading-relaxed text-slate-300">
                        {activeSelected.pool.steadiness.reason}
                      </p>
                    )}

                    {/* 30日波动核心指标 */}
                    <div className="grid grid-cols-4 gap-1.5 rounded-lg border border-white/[0.07] bg-slate-900/75 p-2 font-mono text-[10px]">
                      <div>
                        <div className="font-sans text-[9.5px] text-slate-400">30日年化波动</div>
                        <div className="mt-0.5 font-semibold text-white">
                          {activeSelected.pool.annVol30dPct !== null
                            ? `${activeSelected.pool.annVol30dPct.toFixed(1)}%`
                            : "—"}
                        </div>
                      </div>
                      <div>
                        <div className="font-sans text-[9.5px] text-slate-400">30日总振幅</div>
                        <div
                          className={`mt-0.5 font-semibold ${
                            activeSelected.pool.span30dPct !== null &&
                            activeSelected.pool.span30dPct <= 10
                              ? "text-emerald-300"
                              : activeSelected.pool.span30dPct !== null &&
                                  activeSelected.pool.span30dPct >= 18
                                ? "text-amber-300"
                                : "text-white"
                          }`}
                        >
                          {activeSelected.pool.span30dPct !== null
                            ? `${activeSelected.pool.span30dPct.toFixed(1)}%`
                            : "—"}
                        </div>
                      </div>
                      <div>
                        <div className="font-sans text-[9.5px] text-slate-400">最大单日</div>
                        <div className="mt-0.5 font-semibold text-slate-200">
                          {activeSelected.pool.maxDayRet30dPct !== null
                            ? `${activeSelected.pool.maxDayRet30dPct.toFixed(2)}%`
                            : "—"}
                        </div>
                      </div>
                      <div>
                        <div className="font-sans text-[9.5px] text-slate-400">近5日涨跌</div>
                        <div
                          className={`mt-0.5 font-semibold ${
                            activeSelected.pool.ret5dPct === null
                              ? "text-slate-400"
                              : activeSelected.pool.ret5dPct >= 0
                                ? "text-emerald-300"
                                : "text-rose-300"
                          }`}
                        >
                          {activeSelected.pool.ret5dPct !== null
                            ? `${activeSelected.pool.ret5dPct >= 0 ? "+" : ""}${activeSelected.pool.ret5dPct.toFixed(2)}%`
                            : "—"}
                        </div>
                      </div>
                    </div>

                    {/* 个股财报日 & 除息日日历 */}
                    {activeSelected.pool.calendar && (
                      <div className="rounded-lg border border-white/[0.07] bg-slate-900/70 p-2 space-y-1 text-[10px]">
                        <div className="flex items-center justify-between">
                          <span className="text-slate-400">
                            📆 财报与除息日历 ({activeSelected.pool.calendar.ticker})
                          </span>
                          {activeSelected.pool.calendar.badge && (
                            <span
                              className={`rounded border px-1.5 py-0 font-medium ${
                                activeSelected.pool.calendar.level === "danger"
                                  ? "border-rose-500/45 bg-rose-500/15 text-rose-200"
                                  : activeSelected.pool.calendar.level === "warn"
                                    ? "border-amber-500/45 bg-amber-500/15 text-amber-200"
                                    : "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                              }`}
                            >
                              {activeSelected.pool.calendar.badge}
                            </span>
                          )}
                        </div>
                        <div className="grid grid-cols-3 gap-1.5 font-mono text-[10px] text-slate-300">
                          <div>
                            <span className="font-sans text-slate-500">财报日：</span>
                            {activeSelected.pool.calendar.nextEarningsDate
                              ? `${activeSelected.pool.calendar.nextEarningsDate}${
                                  activeSelected.pool.calendar.daysToNextEarnings !== null
                                    ? ` (D-${activeSelected.pool.calendar.daysToNextEarnings})`
                                    : ""
                                }`
                              : "暂无"}
                          </div>
                          <div>
                            <span className="font-sans text-slate-500">最近除息：</span>
                            {activeSelected.pool.calendar.lastExDivDate
                              ? `${activeSelected.pool.calendar.lastExDivDate}${
                                  activeSelected.pool.calendar.daysSinceLastExDiv !== null
                                    ? ` (${activeSelected.pool.calendar.daysSinceLastExDiv}天前)`
                                    : ""
                                }`
                              : "—"}
                          </div>
                          <div>
                            <span className="font-sans text-slate-500">下次除息：</span>
                            {activeSelected.pool.calendar.nextExDivDate
                              ? `${activeSelected.pool.calendar.nextExDivDate}${
                                  activeSelected.pool.calendar.daysToNextExDiv !== null
                                    ? ` (D-${activeSelected.pool.calendar.daysToNextExDiv})`
                                    : ""
                                }`
                              : "—"}
                          </div>
                        </div>
                      </div>
                    )}

                    {/* 当前本金稀释度 */}
                    {activeSelected.pool.dynamicCapitalApr && (
                      <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-white/[0.07] bg-slate-900/70 px-2 py-1.5 text-[10.5px]">
                        <span className="text-slate-400">
                          当前本金稀释度 ({fmtUsd(activeSelected.pool.dynamicCapitalApr.capitalUsd, 0)})
                        </span>
                        <div className="flex items-center gap-1.5 font-mono">
                          <span className="text-slate-200">
                            稀释 {activeSelected.pool.dynamicCapitalApr.dilutionPct.toFixed(1)}%
                          </span>
                          <span
                            className={`rounded border px-1.5 py-0 font-sans text-[10px] font-semibold ${
                              activeSelected.pool.dynamicCapitalApr.capacityStatus === "OVERSIZED"
                                ? "border-rose-500/45 bg-rose-500/15 text-rose-200"
                                : activeSelected.pool.dynamicCapitalApr.capacityStatus === "TIGHT"
                                  ? "border-amber-500/45 bg-amber-500/15 text-amber-200"
                                  : "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                            }`}
                          >
                            {activeSelected.pool.dynamicCapitalApr.capacityStatus === "OVERSIZED"
                              ? "超容 (OVERSIZED)"
                              : activeSelected.pool.dynamicCapitalApr.capacityStatus === "TIGHT"
                                ? "略紧 (TIGHT)"
                                : "舒适 (COMFORTABLE)"}
                          </span>
                        </div>
                        {activeSelected.pool.dynamicCapitalApr.dilutionWarning && (
                          <div className="w-full text-[10px] text-amber-200/90">
                            ⚠️ {activeSelected.pool.dynamicCapitalApr.dilutionWarning}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* 精确下界 / 上界价格（带一键复制） */}
                <div className="rounded-xl border border-white/10 bg-slate-950/70 p-3 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-400">
                    <span>
                      链上池价：1 {activeSelected.pool.displayBaseSymbol} ={" "}
                      <strong className="font-mono text-white">
                        {fmtPrice(activeSelected.pool.displayPrice || activeSelected.pool.unwrappedDexPrice)}{" "}
                        {activeSelected.pool.displayQuoteSymbol}
                      </strong>
                    </span>
                    <span className="font-mono text-[10px]">
                      tick {activeSelected.pool.currentTick}
                      {Math.abs((activeSelected.pool.wrapMultiplier || 1) - 1) > 0.0005 &&
                        ` · 原股 ${fmtPrice(activeSelected.pool.unwrappedDexPrice)} (×${activeSelected.pool.wrapMultiplier.toFixed(4)})`}
                    </span>
                  </div>

                  {/* 真实美股/港股/欧股 常规盘 & 盘前盘后价差比对 */}
                  {activeSelected.pool.realExtPrice !== null && activeSelected.pool.spreadVsExtPct !== null && (
                    <div className="rounded-lg border border-white/10 bg-slate-900/90 p-2.5 text-[11px] space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-400">
                          {activeSelected.pool.realMarket === "CRYPTO" ? "现货参考" : "真实股市"} (
                          {activeSelected.pool.realStockTicker})
                        </span>
                        <span
                          className={`font-mono font-bold ${
                            activeSelected.pool.spreadVsExtPct <= -0.5
                              ? "text-emerald-300"
                              : activeSelected.pool.spreadVsExtPct >= 0.5
                                ? "text-rose-300"
                                : "text-slate-200"
                          }`}
                        >
                          链上{activeSelected.pool.spreadVsExtPct >= 0 ? "溢价 +" : "折价 "}
                          {activeSelected.pool.spreadVsExtPct.toFixed(2)}%
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] text-slate-300">
                        <span>
                          常规盘：{fmtPrice(activeSelected.pool.realRegularPrice || 0)}
                          {activeSelected.pool.spreadVsRegularPct !== null &&
                            ` (${activeSelected.pool.spreadVsRegularPct >= 0 ? "+" : ""}${activeSelected.pool.spreadVsRegularPct.toFixed(2)}%)`}
                        </span>
                        <span className={activeSelected.pool.realQuoteStale ? "text-amber-300/80" : "text-cyan-300"}>
                          {activeSelected.pool.realExtSession === "POST"
                            ? "盘后"
                            : activeSelected.pool.realExtSession === "PRE"
                              ? "盘前"
                              : activeSelected.pool.realExtSession === "OVERNIGHT"
                                ? activeSelected.pool.realQuoteSource === "hyperliquid"
                                  ? "夜盘·HL永续"
                                  : "夜盘·OKX永续"
                                : activeSelected.pool.realExtSession === "CLOSED"
                                  ? "已休市旧价"
                                  : activeSelected.pool.realExtSession === "24/7"
                                    ? "现货"
                                    : "最新"}
                          ：{fmtPrice(activeSelected.pool.realExtPrice)}
                          {activeSelected.pool.realExtTime ? ` (${activeSelected.pool.realExtTime})` : ""}
                        </span>
                      </div>
                      {activeSelected.pool.realQuoteStale ? (
                        <div className="rounded bg-slate-800/80 px-2 py-1 text-[10px] text-slate-300">
                          🌙 当前标的休市且无 24/7 永续参考，以上为停盘旧价，暂不作开盘套利判断。
                        </div>
                      ) : (
                        <>
                          {activeSelected.pool.spreadVsExtPct <= -Math.max(0.5, activeSelected.plan.marginUpPct) && (
                            <div className="rounded bg-emerald-500/15 px-2 py-1 text-[10px] text-emerald-200">
                              ⚡ 链上折价 {Math.abs(activeSelected.pool.spreadVsExtPct).toFixed(2)}% &gt; 你的上界余量 +{activeSelected.plan.marginUpPct.toFixed(2)}%：开盘套利极易瞬间拉穿你的上界停工，建议把上界放宽！
                            </div>
                          )}
                          {activeSelected.pool.spreadVsExtPct >= 0.8 && (
                            <div className="rounded bg-rose-500/15 px-2 py-1 text-[10px] text-rose-200">
                              ⚠️ 链上溢价 +{activeSelected.pool.spreadVsExtPct.toFixed(2)}%：开盘套利可能砸盘回归，95/5 会向下多接 RWA，慎选过窄！
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2">
                    <div className="rounded-lg border border-white/10 bg-slate-900 p-2.5">
                      <div className="flex items-center justify-between text-[10px] text-slate-400">
                        <span>最低价 (-{activeSelected.plan.marginDownPct.toFixed(2)}%)</span>
                        <button
                          onClick={() => copyText(fmtPrice(activeSelected.plan.displayPriceLow), "最低价")}
                          className="rounded bg-cyan-500/20 px-1.5 py-0.5 text-[10px] text-cyan-200 hover:bg-cyan-500/30"
                        >
                          📋 复制
                        </button>
                      </div>
                      <div className="mt-1 font-mono text-sm font-bold text-white">
                        {fmtPrice(activeSelected.plan.displayPriceLow)}
                      </div>
                    </div>

                    <div className="rounded-lg border border-amber-500/30 bg-slate-900 p-2.5">
                      <div className="flex items-center justify-between text-[10px] text-amber-300">
                        <span>最高价 (+{activeSelected.plan.marginUpPct.toFixed(2)}%)</span>
                        <button
                          onClick={() => copyText(fmtPrice(activeSelected.plan.displayPriceHigh), "最高价")}
                          className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-200 hover:bg-amber-500/30"
                        >
                          📋 复制
                        </button>
                      </div>
                      <div className="mt-1 font-mono text-sm font-bold text-amber-200">
                        {fmtPrice(activeSelected.plan.displayPriceHigh)}
                      </div>
                    </div>
                  </div>

                  <div className="text-[10px] text-slate-400">
                    链上对齐 Tick：
                    <span className="font-mono text-slate-200">
                      [{activeSelected.plan.tickLower}, {activeSelected.plan.tickUpper}]
                    </span>{" "}
                    · 跨度 {activeSelected.plan.widthTicks} ticks（与 OKX 申购页包装代币价格 1:1 一致，可直接复制）
                  </div>
                </div>

                {/* 精确双币投入配比（买多少 RWA 一目了然） */}
                <div className="rounded-xl border border-white/10 bg-slate-950/70 p-3 space-y-2">
                  <div className="text-[11px] font-semibold text-slate-300">
                    按本金 {fmtUsd(capitalUsd, 0)} 所需双币配比
                  </div>
                  <div className="flex items-center justify-between rounded-lg bg-emerald-500/10 px-2.5 py-2 text-xs">
                    <span className="text-emerald-200">
                      主流币 <strong>{activeSelected.plan.majorSymbol}</strong> ({activeSelected.plan.actualMajorPct.toFixed(1)}%)
                    </span>
                    <span className="font-mono font-bold text-white">
                      {activeSelected.plan.majorQty.toFixed(4)} ({fmtUsd(activeSelected.plan.majorUsd)})
                    </span>
                  </div>
                  <div className="flex items-center justify-between rounded-lg bg-amber-500/10 px-2.5 py-2 text-xs">
                    <span className="text-amber-200">
                      {activeSelected.plan.actualOtherPct <= 20 ? "仅需买" : "需投入"}{" "}
                      <strong>{activeSelected.plan.otherSymbol}</strong> ({activeSelected.plan.actualOtherPct.toFixed(1)}%)
                    </span>
                    <span className="font-mono font-bold text-white">
                      {activeSelected.plan.otherQty.toFixed(4)} ({fmtUsd(activeSelected.plan.otherUsd)})
                    </span>
                  </div>
                </div>

                {/* 流动性总量、真实 24h 成交量、净收益与边界 IL 测算 */}
                <div className="rounded-xl border border-white/10 bg-slate-950/70 p-3 space-y-1.5 text-xs">
                  <div className="flex justify-between">
                    <span className="text-slate-400">
                      {activeSelected.pool.isStablePair && activeSelected.plan.widthTicks === 1
                        ? "1-Tick深度 (0.01%)"
                        : activeSelected.pool.isStablePair
                          ? `${activeSelected.plan.widthTicks}-Tick深度`
                          : "当前区间等价活跃流动性总量"}
                    </span>
                    <span className="font-mono font-semibold text-white">
                      {fmtUsd(activeSelected.plan.depthAtWidthUsd, 0)} (集中 {activeSelected.pool.effConc}x)
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">24h / 6h 实测成交量（全池净费）</span>
                    <span
                      className={`font-mono ${
                        activeSelected.pool.isVolumeInflated7d ? "text-rose-300" : "text-slate-200"
                      }`}
                    >
                      {activeSelected.pool.vol24hUsd !== null
                        ? `${fmtUsd(activeSelected.pool.vol24hUsd, 0)} / ${fmtUsd(activeSelected.pool.vol6hUsd ?? 0, 0)} (${fmtUsd(activeSelected.pool.realDailyLpFeeUsd ?? 0, 1)}/d)`
                        : `7d均值 ${fmtUsd(activeSelected.pool.poolDailyLpFeeUsd, 1)}/d`}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">投入后你的活跃占比 / 推荐资金</span>
                    <span className="font-mono text-cyan-300">
                      {activeSelected.plan.mySharePct.toFixed(2)}% · 荐 {fmtUsd(activeSelected.pool.recMinUsd, 0)}~{fmtUsd(activeSelected.pool.recMaxUsd, 0)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">
                      预期纯 LP 净日费 ({activeSelected.plan.usedReal24hFee ? "24h实测" : "7d均值"})
                    </span>
                    <span className="font-mono text-emerald-300">
                      {fmtUsd(activeSelected.plan.estDailyLpUsd)}/d ({activeSelected.plan.estLpAprPct.toFixed(0)}%)
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">
                      预期 OKX 补贴 ({okxUncappedMode ? "不封顶实测" : "100%封顶保守"})
                    </span>
                    <span className="font-mono text-amber-300">
                      {fmtUsd(activeSelected.plan.estDailyOkxActiveUsd)}/d ({activeSelected.plan.estOkxAprActivePct.toFixed(0)}%)
                      {activeSelected.plan.estOkxAprUncappedPct > 100.5 && (
                        <span className="ml-1 text-[10px] text-slate-400">
                          {okxUncappedMode
                            ? `封顶 ${fmtUsd(activeSelected.plan.estDailyOkxCappedUsd)}/d`
                            : `不封顶 ${fmtUsd(activeSelected.plan.estDailyOkxUncappedUsd)}/d`}
                        </span>
                      )}
                    </span>
                  </div>
                  {activeSelected.pool.pairAdrPct !== null && activeSelected.plan.estIlDragAprPct !== null && (
                    <div className="flex justify-between">
                      <span className="text-slate-400">
                        配对日均振幅 ADR / 预估 IL 磨损
                      </span>
                      <span className="font-mono text-amber-300">
                        {activeSelected.pool.pairAdrPct.toFixed(2)}% · -{activeSelected.plan.estIlDragAprPct.toFixed(0)}% APR
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between border-t border-white/10 pt-1.5">
                    <span className="font-semibold text-slate-200">预估净收益（扣 IL 磨损）</span>
                    <span
                      className={`font-mono font-bold ${
                        activeSelected.plan.estNetAprCappedPct >= 0 ? "text-emerald-300" : "text-rose-300"
                      }`}
                    >
                      {activeSelected.plan.estNetAprCappedPct >= 0 ? "+" : ""}
                      {activeSelected.plan.estNetAprCappedPct.toFixed(0)}% ({fmtUsd(activeSelected.plan.estDailyNetCappedUsd)}/d)
                    </span>
                  </div>
                  <div className="flex justify-between border-t border-white/10 pt-1.5">
                    <span className="text-slate-400">触及上界 IL（全变 100% {activeSelected.plan.majorSymbol}）</span>
                    <span className="font-mono text-emerald-300">
                      {fmtUsd(activeSelected.plan.ilAtUpperUsd)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">触及下界 IL（全变 100% {activeSelected.plan.otherSymbol}）</span>
                    <span className="font-mono text-amber-300">
                      {fmtUsd(activeSelected.plan.ilAtLowerUsd)}
                    </span>
                  </div>
                </div>

                {/* 一键直达 OKX 官方申购页 */}
                <a
                  href={activeSelected.pool.okxUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-500 px-4 py-2.5 text-xs font-bold text-slate-950 shadow-lg shadow-cyan-500/20 transition hover:brightness-110"
                >
                  ↗ 打开 OKX 官方申购页（100% 合规享补贴）
                </a>
                <p className="text-center text-[10px] text-slate-500">
                  在 OKX 页面粘贴上方「最低价 / 最高价」并确认奖励灯亮起即可下单；开完后切到「真实总收益台账」自动接管监控与一键平仓。
                </p>
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        /* ==================== TAB 2: 多仓真实总收益台账 & 一键平仓 ==================== */
        <div className="space-y-4">
          {/* 钱包切换条 */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-slate-900/60 p-3.5">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-slate-400">统计钱包（X Layer）：</span>
              <input
                type="text"
                value={walletOverride}
                onChange={(e) => setWalletOverride(e.target.value)}
                placeholder={pnlResp?.walletAddress || connectedWallet || "留空自动使用默认监控钱包 0x..."}
                className="w-80 rounded-lg border border-white/15 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
              />
              <button
                onClick={() => mutatePnl()}
                className="rounded-lg border border-white/10 bg-white/[0.06] px-3 py-1.5 text-xs text-slate-200 hover:bg-white/[0.12]"
              >
                ↻ 重新扫链
              </button>
            </div>
            <div className="text-[11px] text-slate-400">
              当前统计地址：
              <span className="ml-1 font-mono text-cyan-300">
                {pnlResp?.walletAddress ? short(pnlResp.walletAddress) : "未设置"}
              </span>
            </div>
          </div>

          {/* 核心 4 大真实财务总账卡片 */}
          {pnlResp && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-2xl border border-emerald-500/30 bg-gradient-to-br from-emerald-500/10 to-slate-900/90 p-4">
                <div className="text-xs text-slate-300">✅ 最终真实净赚（U 本位总计）</div>
                <div
                  className={`mt-1.5 font-mono text-2xl font-bold ${
                    pnlResp.summary.finalNetProfitUsd >= 0 ? "text-emerald-300" : "text-rose-400"
                  }`}
                >
                  {pnlResp.summary.finalNetProfitUsd >= 0 ? "+" : ""}
                  {fmtUsd(pnlResp.summary.finalNetProfitUsd)}
                </div>
                <div className="mt-1 text-[11px] text-slate-400">
                  {pnlResp.summary.finalRoiPct !== null
                    ? `总收益率 ${pnlResp.summary.finalRoiPct >= 0 ? "+" : ""}${pnlResp.summary.finalRoiPct}%（总入金 ${fmtUsd(pnlResp.summary.totalDepositedUsd)}）`
                    : "请在下方登记转入 X Layer 的总本金"}
                </div>
              </div>

              <div className="rounded-2xl border border-white/10 bg-slate-900/70 p-4">
                <div className="text-xs text-slate-400">📉 无常损失 & 买 RWA 币价损益</div>
                <div
                  className={`mt-1.5 font-mono text-2xl font-bold ${
                    pnlResp.summary.ilAndRwaPnlUsd >= 0 ? "text-emerald-300" : "text-amber-300"
                  }`}
                >
                  {pnlResp.summary.ilAndRwaPnlUsd >= 0 ? "+" : ""}
                  {fmtUsd(pnlResp.summary.ilAndRwaPnlUsd)}
                </div>
                <div className="mt-1 text-[11px] text-slate-400">
                  现持仓 {fmtUsd(pnlResp.summary.currentTotalHoldingsUsd)} − 净投入 {fmtUsd(pnlResp.summary.netCapitalInvestedUsd)}
                  {pnlResp.summary.walletIdleRwaUsd > 0 && `（含残余 RWA ${fmtUsd(pnlResp.summary.walletIdleRwaUsd)}）`}
                </div>
              </div>

              <div className="rounded-2xl border border-white/10 bg-slate-900/70 p-4">
                <div className="text-xs text-slate-400">🧾 累计真实 LP 手续费</div>
                <div className="mt-1.5 font-mono text-2xl font-bold text-cyan-300">
                  +{fmtUsd(pnlResp.summary.totalLpFeesUsd)}
                </div>
                <div className="mt-1 text-[11px] text-slate-400">
                  在池待领 {fmtUsd(pnlResp.summary.uncollectedLpFeesUsd)} + 已领/平仓 {fmtUsd(pnlResp.summary.realizedLpFeesUsd)}
                </div>
              </div>

              <div className="rounded-2xl border border-violet-500/30 bg-slate-900/70 p-4">
                <div className="text-xs text-slate-400">🎁 累计 OKX 奖励金 (USDG)</div>
                <div className="mt-1.5 font-mono text-2xl font-bold text-violet-300">
                  +{fmtUsd(pnlResp.summary.totalOkxBonusUsd)}
                </div>
                <div className="mt-1 text-[11px] text-slate-400">
                  当前活跃仓预估合计日产 {fmtUsd(pnlResp.summary.estActiveDailyTotalUsd)}/天
                </div>
              </div>
            </div>
          )}

          {/* 活跃 X Layer V3 仓位列表（带一键平仓） */}
          <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-white">
                链上活跃 X Layer Uniswap V3 仓位（自动扫链 · 支持一键平仓）
              </h2>
              <span className="text-[11px] text-slate-400">
                {pnlLoading
                  ? "扫描中..."
                  : `活跃 ${pnlResp?.activePositions.length ?? 0} 个 · 已平仓 ${pnlResp?.closedTokenIds.length ?? 0} 个`}
              </span>
            </div>

            {!pnlResp || pnlResp.activePositions.length === 0 ? (
              <div className="mt-3 rounded-xl border border-dashed border-white/10 py-6 text-center text-xs text-slate-400">
                当前钱包在 X Layer 暂无活跃 Uniswap V3 LP 仓位；在 OKX 申购完成后点击上方「重新扫链」即自动出现。
              </div>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-white/10 text-[11px] text-slate-400">
                    <tr>
                      <th className="py-2 pr-3">仓位 / 状态</th>
                      <th className="px-2 py-2">Bonus 资格</th>
                      <th className="px-2 py-2 text-right">距下界 / 距上界</th>
                      <th className="px-2 py-2 text-right">双币持仓价值</th>
                      <th className="px-2 py-2 text-right">待领净 LP 费</th>
                      <th className="px-2 py-2 text-right">预估日产 (费+补)</th>
                      <th className="py-2 pl-3 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06]">
                    {pnlResp.activePositions.map((pos) => (
                      <tr key={pos.tokenId}>
                        <td className="py-2.5 pr-3">
                          <div className="flex items-center gap-1.5">
                            <span className="font-semibold text-white">{pos.poolName}</span>
                            <span className="font-mono text-[10px] text-slate-400">#{pos.tokenId}</span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                pos.inRange
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-rose-500/20 text-rose-300"
                              }`}
                            >
                              {pos.inRange ? "在区间" : "已越界"}
                            </span>
                          </div>
                          <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                            {pos.amount0.toFixed(4)} {pos.token0Symbol} + {pos.amount1.toFixed(4)} {pos.token1Symbol}
                          </div>
                        </td>
                        <td className="px-2 py-2.5 text-[11px]">
                          {pos.bonusEligible ? (
                            <span className="text-emerald-300">✅ {pos.tickWidth}t 合规</span>
                          ) : (
                            <span className="text-rose-300">❌ {pos.tickWidth}t ≤750</span>
                          )}
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono text-[11px]">
                          <span className="text-slate-300">-{pos.marginLowerPct.toFixed(2)}%</span>
                          <span className="mx-1 text-slate-600">/</span>
                          <span className={pos.marginUpperPct < 0.5 ? "font-bold text-amber-300" : "text-slate-300"}>
                            +{pos.marginUpperPct.toFixed(2)}%
                          </span>
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono font-semibold text-white">
                          {fmtUsd(pos.valueUsd)}
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono text-cyan-300">
                          {fmtUsd(pos.uncollectedFeesUsd)}
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono text-emerald-300">
                          {fmtUsd(pos.estDailyLpFeeUsd + pos.estDailyOkxBonusUsd)}/d
                        </td>
                        <td className="py-2.5 pl-3 text-right">
                          <div className="flex justify-end gap-1.5">
                            <a
                              href={pos.okxUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="rounded-lg border border-white/10 bg-white/[0.05] px-2 py-1 text-[11px] text-slate-200 hover:bg-white/[0.1]"
                            >
                              OKX页
                            </a>
                            <button
                              onClick={() => handleOneClickRemove(pos)}
                              disabled={removingTokenId === pos.tokenId}
                              className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-200 transition hover:bg-rose-500/25 disabled:opacity-50"
                            >
                              {removingTokenId === pos.tokenId ? "撤池中..." : "一键平仓"}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* 下方双栏：左=钱包滞留 RWA/主流币明细；右=资金/买RWA/补贴流水记账 */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {/* 钱包滞留资产 */}
            <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-4 lg:col-span-5">
              <h3 className="text-sm font-bold text-white">
                X Layer 钱包滞留资产（自动计入总持仓：{fmtUsd(pnlResp?.summary.walletIdleHoldingsUsd ?? 0)}）
              </h3>
              <p className="mt-0.5 text-[11px] text-slate-400">
                包含未入池的主流币及买 RWA 剩下的零头/平仓回笼的 RWA 残币，确保无常损失统计一分不漏。
              </p>
              <div className="mt-3 space-y-1.5">
                {!pnlResp || pnlResp.walletAssets.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-500">暂无大于 $0.50 的滞留余额</div>
                ) : (
                  pnlResp.walletAssets.map((a) => (
                    <div
                      key={a.address}
                      className="flex items-center justify-between rounded-lg bg-slate-950/60 px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-white">{a.symbol}</span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] ${
                            a.isMajor
                              ? "bg-sky-500/15 text-sky-300"
                              : "bg-amber-500/15 text-amber-300"
                          }`}
                        >
                          {a.isMajor ? "主流币" : "RWA 残币"}
                        </span>
                      </div>
                      <div className="text-right font-mono">
                        <span className="text-white">{fmtUsd(a.valueUsd)}</span>
                        <span className="ml-2 text-[10px] text-slate-400">({a.balance.toFixed(4)})</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* 资金与 OKX 补贴流水台账 */}
            <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-4 lg:col-span-7">
              <h3 className="text-sm font-bold text-white">活动总账流水（入金 / 买 RWA 成本 / 已领 LP 费 / OKX 补贴）</h3>
              <form onSubmit={handleAddLedgerEntry} className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-12">
                <select
                  value={entryType}
                  onChange={(e) => setEntryType(e.target.value as OkxLedgerEntryType)}
                  className="rounded-lg border border-white/15 bg-slate-950 px-2.5 py-2 text-xs text-white sm:col-span-4"
                >
                  <option value="deposit">转入本金 (入金 USD)</option>
                  <option value="rwa_buy_cost">主动买 RWA 成本 (USD)</option>
                  <option value="okx_bonus">OKX 奖励金 (USDG)</option>
                  <option value="lp_fee_realized">已领/平仓 LP 费 (USD)</option>
                  <option value="withdraw">提现回笼 (出金 USD)</option>
                </select>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="金额 (USD)"
                  value={entryAmount}
                  onChange={(e) => setEntryAmount(e.target.value)}
                  className="rounded-lg border border-white/15 bg-slate-950 px-2.5 py-2 font-mono text-xs text-white sm:col-span-3"
                />
                <input
                  type="text"
                  placeholder="备注（如 GMEx 95/5 / 领第6期）"
                  value={entryNote}
                  onChange={(e) => setEntryNote(e.target.value)}
                  className="rounded-lg border border-white/15 bg-slate-950 px-2.5 py-2 text-xs text-white sm:col-span-3"
                />
                <button
                  type="submit"
                  disabled={submittingLedger}
                  className="rounded-lg bg-emerald-500/20 px-3 py-2 text-xs font-semibold text-emerald-200 ring-1 ring-emerald-400/40 transition hover:bg-emerald-500/30 disabled:opacity-50 sm:col-span-2"
                >
                  {submittingLedger ? "保存中" : "+ 记一笔"}
                </button>
              </form>

              <div className="mt-3 max-h-64 space-y-1.5 overflow-y-auto">
                {!pnlResp || pnlResp.entries.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-500">
                    暂无台账流水。建议在往 X Layer 转入资金时先记一笔「转入本金」，领到 OKX USDG 补贴时记一笔「OKX 奖励金」，系统会自动扣除买 RWA 和无常损失算出最终净赚。
                  </div>
                ) : (
                  pnlResp.entries.map((e) => {
                    const meta = LEDGER_LABELS[e.entryType] || LEDGER_LABELS.deposit;
                    return (
                      <div
                        key={e.id}
                        className="flex items-center justify-between rounded-lg bg-slate-950/60 px-3 py-2 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`rounded border px-1.5 py-0.5 text-[10px] ${meta.badge}`}>
                            {meta.label}
                          </span>
                          {e.poolName && <span className="font-medium text-slate-200">{e.poolName}</span>}
                          {e.note && <span className="text-slate-400">{e.note}</span>}
                          <span className="font-mono text-[10px] text-slate-500">{e.occurredAt.slice(0, 16)}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-semibold text-white">
                            {meta.sign}
                            {fmtUsd(e.amountUsd)}
                          </span>
                          <button
                            onClick={() => handleDeleteEntry(e.id)}
                            className="text-[11px] text-slate-500 hover:text-rose-400"
                            title="删除"
                          >
                            ✕
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
