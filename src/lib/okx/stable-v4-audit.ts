/**
 * Uniswap V4 Stablecoin Peg Attribution & Tick-Depth Liquidity Auditor (X Layer · Chain ID 196)
 *
 * 功能：
 *  1. 稳定币锚定归因引擎（OKX CEX + Kraken 实时行情对比链上 V4 价格，定位 USDT 折价 vs USDG 溢价/折价）
 *  2. V4 StateView 链上 Tick 深度墙扫描（curTick - 12 .. curTick + 12 单次 Multicall）
 *  3. 24h 归档状态回溯（86,400 blocks 前），测算拥挤度变化、真实 24h 手续费与成交量估算
 *  4. 含本金稀释效应的 1 / 5 / 10 Tick 三档真实 APR 测算（含恢复常态拥挤后的保守补贴 APR）
 *  5. 战术建议、风险标签与去泡沫化的真实评分（0–100）
 */

import { createPublicClient, fallback, http, parseAbi } from "viem";
import { XLAYER_CHAIN_ID, XLAYER_RPCS, XLAYER_V4_STATE_VIEW } from "./xlayer-catalog";

const MULTICALL3_ADDR = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const Q96_NUM = 2 ** 96;
const Q128 = 1n << 128n;
const MASK256 = (1n << 256n) - 1n;
const SQRT_1BP_DIFF = Math.sqrt(1.0001) - 1; // ≈ 0.00004999875006249609
const BLOCKS_PER_24H = 86_400n; // X Layer ~1.000s / block
const TICK_SCAN_RADIUS = 12; // curTick - 12 .. curTick + 12 (25 ticks)
const CACHE_TTL_MS = 45_000;
const CEX_FETCH_TIMEOUT_MS = 5_000;

const V4_STATE_VIEW_ABI = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)",
  "function getFeeGrowthGlobals(bytes32 poolId) view returns (uint256 feeGrowthGlobal0, uint256 feeGrowthGlobal1)",
  "function getTickLiquidity(bytes32 poolId, int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet)",
]);

const xlayerClient = createPublicClient({
  chain: {
    id: XLAYER_CHAIN_ID,
    name: "X Layer",
    nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
    rpcUrls: { default: { http: [...XLAYER_RPCS] } },
    contracts: {
      multicall3: { address: MULTICALL3_ADDR },
    },
  },
  transport: fallback(
    XLAYER_RPCS.map((u) => http(u, { timeout: 10_000, retryCount: 1 })),
    { rank: false }
  ),
});

function subMod256(a: bigint, b: bigint): bigint {
  return (a - b) & MASK256;
}

function roundTo(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function sqrtPriceX96ToPrice0In1(sqrtPriceX96: bigint): number {
  const ratio = Number(sqrtPriceX96) / Q96_NUM;
  return ratio * ratio;
}

function liqToDepth1bpUsd(liq: bigint): number {
  if (liq <= 0n) return 0;
  return (Number(liq) * SQRT_1BP_DIFF) / 1e6;
}

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type StablePegCause =
  | "USDT_DISCOUNT"
  | "USDG_PREMIUM"
  | "USDG_DISCOUNT"
  | "BOTH"
  | "BALANCED";

export interface StablePegAttribution {
  okxUsdcUsdt: number | null;
  okxUsdgUsdt: number | null;
  okxUsdtUsd: number | null;
  krakenUsdtUsd: number | null;
  krakenUsdgUsd: number | null;
  impliedUsdgPerUsdc: number | null;
  usdtDiscountVsUsdcPct: number | null;
  usdgPremiumVsUsdcPct: number | null;
  dexPrice0In1: number;
  dexVsCexSpreadBps: number | null;
  cause: StablePegCause;
  headline: string;
  updatedAt: string;
}

export interface V4TickDepthBin {
  tick: number;
  price: number;
  liquidity: string;
  liquidityGross: string;
  liquidityNet: string;
  depth1bpUsd: number;
  isCurrent: boolean;
  isAnchor24h: boolean;
}

export interface V4WidthAprRow {
  widthTicks: number;
  userLiquidity: string;
  sharePct: number;
  bonusAprPct: number;
  feeAprPct: number;
  totalApr: number;
  normalCrowdedBonusAprPct: number;
  note?: string;
}

export interface V4StableRiskFlag {
  level: "ok" | "warn" | "danger";
  text: string;
}

export interface V4StablePoolAudit {
  poolId: `0x${string}`;
  token0Symbol: string;
  token1Symbol: string;
  okxDailyUsd: number;
  capitalUsd: number;
  latestBlock: number;
  currentTick: number;
  currentPrice0In1: number;
  lpFeeBps: number;
  protocolFee: number;
  currentLiquidity: string;
  depth1bpUsd: number;
  oneTickWallSharePct: number;
  peakWallTick: number;
  peakWallDepth1bpUsd: number;
  tickBins: V4TickDepthBin[];
  tick24hAgo: number | null;
  price24hAgo: number | null;
  tickDelta24h: number | null;
  depth1bp24hAgoUsd: number | null;
  crowdingRatioPct: number | null;
  real24hFeeUsd: number | null;
  real24hVolEstUsd: number | null;
  aprByWidth: {
    w1: V4WidthAprRow;
    w5: V4WidthAprRow;
    w10: V4WidthAprRow;
  };
  normalCrowdedBonusAprPct: number;
  peg: StablePegAttribution;
  reversionDragBps: number;
  breakevenDays10Tick: number | null;
  tacticalAdvice: string[];
  riskFlags: V4StableRiskFlag[];
  realisticScore: number;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Internal Raw Snapshot Cache (45s TTL in globalThis)
// ---------------------------------------------------------------------------

interface RawCexQuotes {
  okxUsdcUsdt: number | null;
  okxUsdgUsdt: number | null;
  okxUsdtUsd: number | null;
  krakenUsdtUsd: number | null;
  krakenUsdgUsd: number | null;
  fetchedAtIso: string;
}

interface RawTickBin {
  tick: number;
  liquidity: bigint;
  liquidityGross: bigint;
  liquidityNet: bigint;
  depth1bpUsd: number;
}

interface RawV4StableSnapshot {
  poolId: `0x${string}`;
  latestBlock: bigint;
  currentTick: number;
  currentPrice0In1: number;
  lpFee: number;
  protocolFee: number;
  curLiq: bigint;
  depth1bpUsd: number;
  oneTickWallSharePct: number;
  tickBins: RawTickBin[];
  tick24hAgo: number | null;
  price24hAgo: number | null;
  liq24hAgo: bigint | null;
  depth1bp24hAgoUsd: number | null;
  dFgSum: bigint | null;
  real24hFeeUsd: number | null;
  real24hVolEstUsd: number | null;
  cex: RawCexQuotes;
  updatedAt: string;
}

interface CacheEntry {
  fetchedAt: number;
  raw: RawV4StableSnapshot;
}

const GLOBAL_CACHE_KEY = "__lpMonitorV4StableAuditCache";
const GLOBAL_INFLIGHT_KEY = "__lpMonitorV4StableAuditInflight";

function getCacheMap(): Map<string, CacheEntry> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[GLOBAL_CACHE_KEY] instanceof Map)) {
    g[GLOBAL_CACHE_KEY] = new Map<string, CacheEntry>();
  }
  return g[GLOBAL_CACHE_KEY] as Map<string, CacheEntry>;
}

function getInflightMap(): Map<string, Promise<RawV4StableSnapshot | null>> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[GLOBAL_INFLIGHT_KEY] instanceof Map)) {
    g[GLOBAL_INFLIGHT_KEY] = new Map<string, Promise<RawV4StableSnapshot | null>>();
  }
  return g[GLOBAL_INFLIGHT_KEY] as Map<string, Promise<RawV4StableSnapshot | null>>;
}

// ---------------------------------------------------------------------------
// 1. CEX Ticker Fetchers & Peg Attribution Engine
// ---------------------------------------------------------------------------

async function fetchJsonWithTimeout(url: string, timeoutMs = CEX_FETCH_TIMEOUT_MS): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOkxTicker(instId: string): Promise<number | null> {
  const json = await fetchJsonWithTimeout(
    `https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(instId)}`
  );
  const lastStr = json?.data?.[0]?.last;
  const val = typeof lastStr === "string" || typeof lastStr === "number" ? Number(lastStr) : NaN;
  return Number.isFinite(val) && val > 0 ? val : null;
}

async function fetchKrakenPair(pair: string): Promise<number | null> {
  const json = await fetchJsonWithTimeout(
    `https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent(pair)}`
  );
  if (!json || (Array.isArray(json.error) && json.error.length > 0) || !json.result) {
    return null;
  }
  const keys = Object.keys(json.result);
  if (!keys.length) return null;
  const entry = json.result[keys[0]];
  const lastStr = entry?.c?.[0];
  const val = typeof lastStr === "string" || typeof lastStr === "number" ? Number(lastStr) : NaN;
  return Number.isFinite(val) && val > 0 ? val : null;
}

async function fetchRawCexQuotes(): Promise<RawCexQuotes> {
  // Fetch Kraken pairs individually so an unsupported pair never breaks the other
  const [okxUsdcUsdt, okxUsdgUsdt, okxUsdtUsd, krakenUsdtUsd, krakenUsdgUsd] = await Promise.all([
    fetchOkxTicker("USDC-USDT"),
    fetchOkxTicker("USDG-USDT"),
    fetchOkxTicker("USDT-USD"),
    fetchKrakenPair("USDTUSD"),
    fetchKrakenPair("USDGUSD"),
  ]);

  return {
    okxUsdcUsdt,
    okxUsdgUsdt,
    okxUsdtUsd,
    krakenUsdtUsd,
    krakenUsdgUsd,
    fetchedAtIso: new Date().toISOString(),
  };
}

function buildPegAttribution(cex: RawCexQuotes, dexPrice0In1: number): StablePegAttribution {
  const { okxUsdcUsdt, okxUsdgUsdt, okxUsdtUsd, krakenUsdtUsd, krakenUsdgUsd, fetchedAtIso } = cex;

  const impliedUsdgPerUsdc =
    okxUsdgUsdt !== null && okxUsdcUsdt !== null && okxUsdcUsdt > 0
      ? roundTo(okxUsdgUsdt / okxUsdcUsdt, 6)
      : null;

  const usdtDiscountVsUsdcPct =
    okxUsdcUsdt !== null && okxUsdcUsdt > 0
      ? roundTo((1 / okxUsdcUsdt - 1) * 100, 4)
      : null;

  const usdgPremiumVsUsdcPct =
    impliedUsdgPerUsdc !== null ? roundTo((impliedUsdgPerUsdc - 1) * 100, 4) : null;

  const dexVsCexSpreadBps =
    okxUsdgUsdt !== null && okxUsdgUsdt > 0
      ? roundTo(((dexPrice0In1 - okxUsdgUsdt) / okxUsdgUsdt) * 10_000, 2)
      : null;

  const usdtDevAbs = Math.abs(usdtDiscountVsUsdcPct ?? 0);
  const usdgDevAbs = Math.abs(usdgPremiumVsUsdcPct ?? 0);

  let cause: StablePegCause = "BALANCED";
  if (usdtDiscountVsUsdcPct !== null && usdtDiscountVsUsdcPct <= -0.05 && usdgDevAbs < 0.05) {
    cause = "USDT_DISCOUNT";
  } else if ((usdgPremiumVsUsdcPct ?? 0) >= 0.05 && usdtDevAbs < 0.05) {
    cause = "USDG_PREMIUM";
  } else if ((usdgPremiumVsUsdcPct ?? 0) <= -0.05 && usdtDevAbs < 0.05) {
    cause = "USDG_DISCOUNT";
  } else if (usdtDevAbs >= 0.05 && usdgDevAbs >= 0.05) {
    cause = "BOTH";
  }

  const fmtPct = (v: number | null) =>
    v === null ? "N/A" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
  const usdgImpliedStr = impliedUsdgPerUsdc !== null ? impliedUsdgPerUsdc.toFixed(4) : "N/A";

  let headline: string;
  if (okxUsdcUsdt === null && okxUsdgUsdt === null) {
    headline = `CEX 行情暂不可用（链上价 ${dexPrice0In1.toFixed(5)}）`;
  } else if (cause === "USDT_DISCOUNT") {
    headline = `USDT 相对 USDC 折价 ${fmtPct(usdtDiscountVsUsdcPct)}（USDG 锚定正常 ${usdgImpliedStr}）`;
  } else if (cause === "USDG_PREMIUM") {
    headline = `USDG 相对 USDC 溢价 ${fmtPct(usdgPremiumVsUsdcPct)}（USDT 锚定正常 ${fmtPct(usdtDiscountVsUsdcPct)}）`;
  } else if (cause === "USDG_DISCOUNT") {
    headline = `USDG 相对 USDC 折价 ${fmtPct(usdgPremiumVsUsdcPct)}（USDT 锚定正常 ${fmtPct(usdtDiscountVsUsdcPct)}）`;
  } else if (cause === "BOTH") {
    headline = `双向偏锚：USDT 相对 USDC ${fmtPct(usdtDiscountVsUsdcPct)}，USDG 相对 USDC ${fmtPct(usdgPremiumVsUsdcPct)}`;
  } else if (usdtDiscountVsUsdcPct !== null && usdtDiscountVsUsdcPct >= 0.05) {
    headline = `USDT 相对 USDC 溢价 ${fmtPct(usdtDiscountVsUsdcPct)}（USDG 锚定正常 ${usdgImpliedStr}）`;
  } else {
    headline = `双稳定币锚定均衡（USDT ${fmtPct(usdtDiscountVsUsdcPct)}，USDG ${usdgImpliedStr}）`;
  }

  return {
    okxUsdcUsdt,
    okxUsdgUsdt,
    okxUsdtUsd,
    krakenUsdtUsd,
    krakenUsdgUsd,
    impliedUsdgPerUsdc,
    usdtDiscountVsUsdcPct,
    usdgPremiumVsUsdcPct,
    dexPrice0In1: roundTo(dexPrice0In1, 6),
    dexVsCexSpreadBps,
    cause,
    headline,
    updatedAt: fetchedAtIso,
  };
}

export async function fetchStablePegAttribution(dexPrice0In1: number): Promise<StablePegAttribution> {
  const cex = await fetchRawCexQuotes();
  return buildPegAttribution(cex, dexPrice0In1);
}

// ---------------------------------------------------------------------------
// 2. On-Chain V4 Snapshot Reader (Current + Tick Wall + 24h Archive + CEX)
// ---------------------------------------------------------------------------

async function fetchRawV4Snapshot(poolId: `0x${string}`): Promise<RawV4StableSnapshot | null> {
  const cexPromise = fetchRawCexQuotes();

  // Step A: Current state + latest block
  const [latestBlock, curMc] = await Promise.all([
    xlayerClient.getBlockNumber(),
    xlayerClient.multicall({
      allowFailure: true,
      contracts: [
        {
          address: XLAYER_V4_STATE_VIEW,
          abi: V4_STATE_VIEW_ABI,
          functionName: "getSlot0",
          args: [poolId],
        },
        {
          address: XLAYER_V4_STATE_VIEW,
          abi: V4_STATE_VIEW_ABI,
          functionName: "getLiquidity",
          args: [poolId],
        },
        {
          address: XLAYER_V4_STATE_VIEW,
          abi: V4_STATE_VIEW_ABI,
          functionName: "getFeeGrowthGlobals",
          args: [poolId],
        },
      ],
    }),
  ]);

  const rSlot0 = curMc[0];
  const rLiq = curMc[1];
  const rFg = curMc[2];

  if (rSlot0?.status !== "success" || rLiq?.status !== "success") {
    return null;
  }

  const [sqrtPriceX96, currentTickRaw, protocolFeeRaw, lpFeeRaw] = rSlot0.result as readonly [
    bigint,
    number,
    number,
    number,
  ];
  const currentTick = Number(currentTickRaw);
  const protocolFee = Number(protocolFeeRaw);
  const lpFee = Number(lpFeeRaw);
  const curLiq = rLiq.result as bigint;
  const curFg =
    rFg?.status === "success" ? (rFg.result as readonly [bigint, bigint]) : null;

  if (sqrtPriceX96 === 0n) {
    return null;
  }

  const currentPrice0In1 = sqrtPriceX96ToPrice0In1(sqrtPriceX96);
  const depth1bpUsd = liqToDepth1bpUsd(curLiq);

  // Step B (tick wall scan: 25 ticks in ONE multicall) & Step C (24h archive) in parallel
  const minTick = currentTick - TICK_SCAN_RADIUS;
  const maxTick = currentTick + TICK_SCAN_RADIUS;
  const scanTicks: number[] = [];
  for (let t = minTick; t <= maxTick; t++) {
    scanTicks.push(t);
  }

  const tickWallPromise = xlayerClient.multicall({
    allowFailure: true,
    contracts: scanTicks.map((t) => ({
      address: XLAYER_V4_STATE_VIEW,
      abi: V4_STATE_VIEW_ABI,
      functionName: "getTickLiquidity",
      args: [poolId, t],
    })),
  });

  const block24hAgo = latestBlock > BLOCKS_PER_24H ? latestBlock - BLOCKS_PER_24H : 1n;
  const archive24hPromise = xlayerClient
    .multicall({
      blockNumber: block24hAgo,
      allowFailure: true,
      contracts: [
        {
          address: XLAYER_V4_STATE_VIEW,
          abi: V4_STATE_VIEW_ABI,
          functionName: "getSlot0",
          args: [poolId],
        },
        {
          address: XLAYER_V4_STATE_VIEW,
          abi: V4_STATE_VIEW_ABI,
          functionName: "getLiquidity",
          args: [poolId],
        },
        {
          address: XLAYER_V4_STATE_VIEW,
          abi: V4_STATE_VIEW_ABI,
          functionName: "getFeeGrowthGlobals",
          args: [poolId],
        },
      ],
    })
    .catch(() => null);

  const [tickWallRes, archiveRes, cex] = await Promise.all([
    tickWallPromise,
    archive24hPromise,
    cexPromise,
  ]);

  // Reconstruct exact active L(t) across [curTick - 12 .. curTick + 12]
  const grossByTick = new Map<number, bigint>();
  const netByTick = new Map<number, bigint>();
  for (let i = 0; i < scanTicks.length; i++) {
    const t = scanTicks[i];
    const item = tickWallRes[i];
    if (item?.status === "success") {
      const [g, n] = item.result as readonly [bigint, bigint];
      grossByTick.set(t, g);
      netByTick.set(t, n);
    } else {
      grossByTick.set(t, 0n);
      netByTick.set(t, 0n);
    }
  }

  const activeLByTick = new Map<number, bigint>();
  activeLByTick.set(currentTick, curLiq);

  // Moving UP: crossing tick t enters [t, t+1), so L(t) = L(t-1) + liquidityNet(t)
  for (let t = currentTick + 1; t <= maxTick; t++) {
    const prevL = activeLByTick.get(t - 1) ?? 0n;
    const net = netByTick.get(t) ?? 0n;
    const nextL = prevL + net;
    activeLByTick.set(t, nextL > 0n ? nextL : 0n);
  }

  // Moving DOWN: crossing tick t+1 leftward leaves [t+1, t+2), so L(t) = L(t+1) - liquidityNet(t+1)
  for (let t = currentTick - 1; t >= minTick; t--) {
    const upperL = activeLByTick.get(t + 1) ?? 0n;
    const netAtUpper = netByTick.get(t + 1) ?? 0n;
    const nextL = upperL - netAtUpper;
    activeLByTick.set(t, nextL > 0n ? nextL : 0n);
  }

  const tickBins: RawTickBin[] = scanTicks.map((t) => {
    const l = activeLByTick.get(t) ?? 0n;
    return {
      tick: t,
      liquidity: l,
      liquidityGross: grossByTick.get(t) ?? 0n,
      liquidityNet: netByTick.get(t) ?? 0n,
      depth1bpUsd: liqToDepth1bpUsd(l),
    };
  });

  // Compute oneTickWallSharePct:
  // At any tick k: gross = E_in + E_out, net = E_in - E_out
  // => E_in(curTick) = (gross(curTick) + net(curTick)) / 2
  // => E_out(curTick + 1) = (gross(curTick + 1) - net(curTick + 1)) / 2
  // Ultra-narrow [curTick, curTick + 1] 1-tick liquidity is bounded by min(E_in(curTick), E_out(curTick + 1))
  // (capped at curLiq). Also check net drop-off at curTick+1 if gross is unavailable.
  let oneTickWallSharePct = 0;
  if (curLiq > 0n) {
    const grossCur = grossByTick.get(currentTick) ?? 0n;
    const netCur = netByTick.get(currentTick) ?? 0n;
    const grossNext = grossByTick.get(currentTick + 1) ?? 0n;
    const netNext = netByTick.get(currentTick + 1) ?? 0n;

    const entryAtCur = (grossCur + netCur) / 2n;
    const exitAtNext = (grossNext - netNext) / 2n;
    const wallLiq = entryAtCur < exitAtNext ? entryAtCur : exitAtNext;
    const clampedWall = wallLiq > 0n ? (wallLiq > curLiq ? curLiq : wallLiq) : 0n;
    oneTickWallSharePct = Math.min(
      100,
      Math.max(0, Math.round((Number(clampedWall) / Number(curLiq)) * 100))
    );
  }

  // Parse 24h archive state
  let tick24hAgo: number | null = null;
  let price24hAgo: number | null = null;
  let liq24hAgo: bigint | null = null;
  let depth1bp24hAgoUsd: number | null = null;
  let dFgSum: bigint | null = null;
  let real24hFeeUsd: number | null = null;
  let real24hVolEstUsd: number | null = null;

  if (archiveRes) {
    const aSlot0 = archiveRes[0];
    const aLiq = archiveRes[1];
    const aFg = archiveRes[2];

    if (aSlot0?.status === "success") {
      const [sqrt24, tick24] = aSlot0.result as readonly [bigint, number, number, number];
      if (sqrt24 > 0n) {
        tick24hAgo = Number(tick24);
        price24hAgo = sqrtPriceX96ToPrice0In1(sqrt24);
      }
    }

    if (aLiq?.status === "success") {
      liq24hAgo = aLiq.result as bigint;
      depth1bp24hAgoUsd = liqToDepth1bpUsd(liq24hAgo);
    }

    if (curFg && aFg?.status === "success") {
      const [fg0Now, fg1Now] = curFg;
      const [fg0Prev, fg1Prev] = aFg.result as readonly [bigint, bigint];
      const dFg0 = subMod256(fg0Now, fg0Prev);
      const dFg1 = subMod256(fg1Now, fg1Prev);
      dFgSum = dFg0 + dFg1;

      const avgL = liq24hAgo !== null ? (curLiq + liq24hAgo) / 2n : curLiq;
      if (avgL > 0n) {
        // BigInt scaled by 1000 before /Q128 -> divide by 1e9 for micro-USD precision without float overflow
        const feeNanoUsd = (avgL * dFgSum * 1_000n) / Q128;
        real24hFeeUsd = Number(feeNanoUsd) / 1e9;
        const feeRate = lpFee > 0 ? lpFee / 1_000_000 : 0.0001;
        real24hVolEstUsd = real24hFeeUsd / feeRate;
      }
    }
  }

  return {
    poolId,
    latestBlock,
    currentTick,
    currentPrice0In1,
    lpFee,
    protocolFee,
    curLiq,
    depth1bpUsd,
    oneTickWallSharePct,
    tickBins,
    tick24hAgo,
    price24hAgo,
    liq24hAgo,
    depth1bp24hAgoUsd,
    dFgSum,
    real24hFeeUsd,
    real24hVolEstUsd,
    cex,
    updatedAt: new Date().toISOString(),
  };
}

async function getCachedSnapshot(poolId: `0x${string}`): Promise<RawV4StableSnapshot | null> {
  const key = poolId.toLowerCase();
  const cache = getCacheMap();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
    return hit.raw;
  }

  const inflight = getInflightMap();
  const existing = inflight.get(key);
  if (existing) {
    return existing;
  }

  const promise = (async () => {
    try {
      const raw = await fetchRawV4Snapshot(poolId);
      if (raw) {
        cache.set(key, { fetchedAt: Date.now(), raw });
      }
      return raw;
    } catch {
      return hit?.raw ?? null;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, promise);
  return promise;
}

// ---------------------------------------------------------------------------
// 3. APR Modeling, Tactical Advice, Risk Flags & Realistic Score
// ---------------------------------------------------------------------------

function buildWidthAprRow(
  widthTicks: number,
  raw: RawV4StableSnapshot,
  okxDailyUsd: number,
  capitalUsd: number
): V4WidthAprRow {
  const safeCapital = Math.max(1, capitalUsd);
  const userLiqFloat = (safeCapital * 1e6) / (widthTicks * SQRT_1BP_DIFF);
  const curLiqFloat = Number(raw.curLiq);

  // share = L_user / (curLiq + L_user) === capitalUsd / (depth1bpUsd * w + capitalUsd)
  const share =
    curLiqFloat + userLiqFloat > 0 ? userLiqFloat / (curLiqFloat + userLiqFloat) : 0;
  const bonusAprPct = ((share * okxDailyUsd * 365) / safeCapital) * 100;

  // Normal/crowded bonus APR if 1bp depth returns to max(current, 24hAgo)
  const normalDepth1bp = Math.max(raw.depth1bpUsd, raw.depth1bp24hAgoUsd ?? 0);
  const normalShare =
    normalDepth1bp * widthTicks + safeCapital > 0
      ? safeCapital / (normalDepth1bp * widthTicks + safeCapital)
      : 0;
  const normalCrowdedBonusAprPct = ((normalShare * okxDailyUsd * 365) / safeCapital) * 100;

  // Exact fee APR from 24h feeGrowthGlobal delta scaled by dilution curLiq / (curLiq + L_user)
  let feeAprPct = 0;
  if (raw.real24hFeeUsd !== null && raw.dFgSum !== null && curLiqFloat > 0) {
    const feePerUnitL = Number((raw.dFgSum * 1_000_000_000_000n) / Q128) / 1e12;
    const dilution = curLiqFloat / (curLiqFloat + userLiqFloat);
    const user24hFeeUsd = ((userLiqFloat * feePerUnitL) / 1e6) * dilution;
    feeAprPct = ((user24hFeeUsd * 365) / safeCapital) * 100;
  }

  const totalApr = bonusAprPct + feeAprPct;

  let note: string | undefined;
  if (feeAprPct > 100) {
    note =
      widthTicks === 1
        ? `理论满时费率 ${feeAprPct.toFixed(1)}% 含瞬时波动脉冲（1-Tick 极易出界，实盘远低于此）`
        : `24h 手续费年化 ${feeAprPct.toFixed(1)}% 含瞬时脱锚/套利脉冲，不可线性外推`;
  } else if (widthTicks === 1) {
    note = "1-Tick 窄区间：价格波动 1bp 即出界断流";
  }

  return {
    widthTicks,
    userLiquidity: BigInt(Math.round(userLiqFloat)).toString(),
    sharePct: roundTo(share * 100, 3),
    bonusAprPct: roundTo(bonusAprPct, 2),
    feeAprPct: roundTo(feeAprPct, 2),
    totalApr: roundTo(totalApr, 2),
    normalCrowdedBonusAprPct: roundTo(normalCrowdedBonusAprPct, 2),
    ...(note ? { note } : {}),
  };
}

function buildAuditFromSnapshot(
  raw: RawV4StableSnapshot,
  params: {
    okxDailyUsd: number;
    capitalUsd: number;
    token0Symbol: string;
    token1Symbol: string;
  }
): V4StablePoolAudit {
  const { okxDailyUsd, capitalUsd, token0Symbol, token1Symbol } = params;

  const tickDelta24h = raw.tick24hAgo !== null ? raw.currentTick - raw.tick24hAgo : null;
  const crowdingRatioPct =
    raw.depth1bp24hAgoUsd !== null && raw.depth1bp24hAgoUsd > 0
      ? roundTo((raw.depth1bpUsd / raw.depth1bp24hAgoUsd) * 100, 1)
      : null;

  const w1 = buildWidthAprRow(1, raw, okxDailyUsd, capitalUsd);
  const w5 = buildWidthAprRow(5, raw, okxDailyUsd, capitalUsd);
  const w10 = buildWidthAprRow(10, raw, okxDailyUsd, capitalUsd);
  const normalCrowdedBonusAprPct = w10.normalCrowdedBonusAprPct;

  const peg = buildPegAttribution(raw.cex, raw.currentPrice0In1);

  // Peak liquidity wall within the ±12 tick scan window
  let peakWallBin = raw.tickBins[0];
  for (const b of raw.tickBins) {
    if (b.depth1bpUsd > (peakWallBin?.depth1bpUsd ?? -1)) {
      peakWallBin = b;
    }
  }
  const peakWallTick = peakWallBin ? peakWallBin.tick : raw.currentTick;
  const peakWallDepth1bpUsd = peakWallBin ? roundTo(peakWallBin.depth1bpUsd, 2) : roundTo(raw.depth1bpUsd, 2);

  // Approximate 50/50 LP FX drag if price reverts back to 24h anchor (fallback anchor tick 11)
  const anchorTick = raw.tick24hAgo ?? 11;
  const reversionDragBps = roundTo(Math.max(0, Math.abs(raw.currentTick - anchorTick) / 2), 2);
  const breakevenDays10Tick =
    w10.totalApr > 0 ? roundTo(reversionDragBps / 100 / (w10.totalApr / 365), 1) : null;
  const normalBreakevenDays =
    normalCrowdedBonusAprPct > 0
      ? roundTo(reversionDragBps / 100 / (normalCrowdedBonusAprPct / 365), 1)
      : null;

  // Tactical Guidance (2-3 concrete Chinese bullet points)
  const tacticalAdvice: string[] = [];

  const spreadHigh = peg.dexVsCexSpreadBps !== null && peg.dexVsCexSpreadBps >= 1.5;
  const tickJumpedUp = tickDelta24h !== null && tickDelta24h >= 5;
  const tickDroppedDown = tickDelta24h !== null && tickDelta24h <= -5;

  if (spreadHigh || tickJumpedUp) {
    const spreadNote =
      peg.dexVsCexSpreadBps !== null
        ? `链上较 CEX 溢价 +${peg.dexVsCexSpreadBps.toFixed(1)}bp`
        : `24h 上移 +${tickDelta24h}bp`;
    const normalNote =
      crowdingRatioPct !== null && crowdingRatioPct <= 60 && normalBreakevenDays !== null
        ? `，常态拥挤下需约 ${normalBreakevenDays} 天`
        : "";
    tacticalAdvice.push(
      `严禁高位市价买入 ${token0Symbol} 开 50/50 LP（${spreadNote}，若回归 24h 锚点 tick=${anchorTick} 将直接承担约 ${reversionDragBps.toFixed(1)}bp 汇损${breakevenDays10Tick !== null ? `，按当前 10-Tick 需 ${breakevenDays10Tick} 天回本${normalNote}` : ""}）。`
    );
    tacticalAdvice.push(
      `若持有 ${token1Symbol}，可挂单边 ${token1Symbol} 限价区间 [${Math.min(anchorTick, raw.currentTick - 1)}, ${raw.currentTick}] 顺势承接回归；若持有 ${token0Symbol}，优先投向 BRK.Bx/KOx 等防御型 RWA-${token0Symbol} 池吃高补贴。`
    );
  } else if (tickDroppedDown) {
    tacticalAdvice.push(
      `24h 价格下移 ${tickDelta24h}bp（至 tick=${raw.currentTick}），若持有 ${token0Symbol} 可挂单边区间 [${raw.currentTick}, ${anchorTick}] 博弈均值回归，避免低位割肉换 ${token1Symbol}。`
    );
  } else if (peg.cause === "USDT_DISCOUNT") {
    tacticalAdvice.push(
      `当前异动由 USDT 全网折价主导（${peg.usdtDiscountVsUsdcPct?.toFixed(2)}%），${token0Symbol} 锚定正常；建议挂 ≥10 Tick 宽区间防折价反复扩大导致频繁出界。`
    );
  } else if (peg.cause === "USDG_PREMIUM" || peg.cause === "USDG_DISCOUNT") {
    tacticalAdvice.push(
      `当前偏锚源自 ${token0Symbol} 自身供需失衡（相对 USDC ${peg.usdgPremiumVsUsdcPct?.toFixed(2)}%），进场前先核对链上与 OKX 现货价差再决定单边方向。`
    );
  } else {
    tacticalAdvice.push(
      `锚定与链上价差均处均衡区间（tick=${raw.currentTick}），建议以 10-Tick 区间稳健吃息（当前综合年化 ${w10.totalApr.toFixed(1)}%，常态补贴年化 ${normalCrowdedBonusAprPct.toFixed(1)}%）。`
    );
  }

  if (raw.oneTickWallSharePct >= 50) {
    tacticalAdvice.push(
      `当前点位有 ${raw.oneTickWallSharePct}% 流动性挤在 1-Tick 极窄区间，回撤 1bp 即出界；散户切勿盲跟 1-Tick，优先 5~10 Tick 换取持续在区间收益。`
    );
  } else if (crowdingRatioPct !== null && crowdingRatioPct <= 60) {
    tacticalAdvice.push(
      `当前 1bp 深度仅为 24h 前的 ${crowdingRatioPct.toFixed(0)}%（$${Math.round(raw.depth1bpUsd).toLocaleString()} vs $${Math.round(raw.depth1bp24hAgoUsd ?? 0).toLocaleString()}），表观补贴 APR 偏高，一旦做市商回流常态，10-Tick 补贴年化将回落至 ${normalCrowdedBonusAprPct.toFixed(1)}%。`
    );
  } else {
    tacticalAdvice.push(
      `当前 1bp 深度 $${Math.round(raw.depth1bpUsd).toLocaleString()}，按 $${capitalUsd.toLocaleString()} 本金挂 10-Tick 占比 ${w10.sharePct.toFixed(2)}%，综合年化 ${w10.totalApr.toFixed(1)}%（补贴 ${w10.bonusAprPct.toFixed(1)}% + 手续费 ${w10.feeAprPct.toFixed(1)}%）。`
    );
  }

  // Risk Flags
  const riskFlags: V4StableRiskFlag[] = [];
  const wallRatio = raw.depth1bpUsd > 0 ? peakWallDepth1bpUsd / raw.depth1bpUsd : 1;

  if (raw.oneTickWallSharePct >= 50) {
    riskFlags.push({
      level: "danger",
      text: `${raw.oneTickWallSharePct}% 流动性挤在 1-Tick，回撤 1bp 即出界`,
    });
  } else if (raw.oneTickWallSharePct >= 25) {
    riskFlags.push({
      level: "warn",
      text: `${raw.oneTickWallSharePct}% 流动性集中在 1-Tick，窄区间竞争较激烈`,
    });
  } else if (peakWallTick !== raw.currentTick && wallRatio >= 3) {
    riskFlags.push({
      level: "warn",
      text: `现价已冲出主流动性墙（峰值在 tick=${peakWallTick} 约 $${Math.round(peakWallDepth1bpUsd).toLocaleString()}，为当前深度 ${wallRatio.toFixed(1)}×），当前处于浅水真空`,
    });
  } else {
    riskFlags.push({
      level: "ok",
      text: `1-Tick 拥挤度可控（占比 ${raw.oneTickWallSharePct}%），深度分布较均匀`,
    });
  }

  if (peg.cause === "USDT_DISCOUNT" || peg.cause === "BOTH") {
    const disc = Math.abs(peg.usdtDiscountVsUsdcPct ?? 0);
    riskFlags.push({
      level: disc >= 0.15 ? "danger" : "warn",
      text: `USDT 相对 USDC 折价 ${(peg.usdtDiscountVsUsdcPct ?? 0).toFixed(2)}%（${peg.cause === "BOTH" ? "且 USDG 同步偏锚" : "非 USDG 脱锚"}）`,
    });
  } else if (peg.cause === "USDG_PREMIUM" || peg.cause === "USDG_DISCOUNT") {
    riskFlags.push({
      level: Math.abs(peg.usdgPremiumVsUsdcPct ?? 0) >= 0.15 ? "danger" : "warn",
      text: `USDG 相对 USDC 偏锚 ${(peg.usdgPremiumVsUsdcPct ?? 0).toFixed(2)}%`,
    });
  } else {
    riskFlags.push({
      level: "ok",
      text: "CEX 锚定稳定（USDT / USDG 相对 USDC 偏差 < 0.05%）",
    });
  }

  if (peg.dexVsCexSpreadBps !== null) {
    const absSpread = Math.abs(peg.dexVsCexSpreadBps);
    if (absSpread >= 2) {
      riskFlags.push({
        level: "danger",
        text: `链上偏离 OKX 现货 ${peg.dexVsCexSpreadBps >= 0 ? "+" : ""}${peg.dexVsCexSpreadBps.toFixed(1)}bp，存在明显回归汇损风险`,
      });
    } else if (absSpread >= 1) {
      riskFlags.push({
        level: "warn",
        text: `链上偏离 OKX 现货 ${peg.dexVsCexSpreadBps >= 0 ? "+" : ""}${peg.dexVsCexSpreadBps.toFixed(1)}bp，注意滑点与建仓方向`,
      });
    } else {
      riskFlags.push({
        level: "ok",
        text: `链上与 OKX 现货价差极窄（${peg.dexVsCexSpreadBps >= 0 ? "+" : ""}${peg.dexVsCexSpreadBps.toFixed(1)}bp）`,
      });
    }
  }

  if (crowdingRatioPct !== null && crowdingRatioPct <= 60) {
    riskFlags.push({
      level: "warn",
      text: `当前深度仅 24h 前的 ${crowdingRatioPct.toFixed(0)}%，资金回流后 10-Tick 补贴年化将降至 ${normalCrowdedBonusAprPct.toFixed(1)}%`,
    });
  }

  // Realistic Score (0-100):
  // Anchor on normal-crowded 10-tick APR (bonus + capped realistic fee contribution)
  const realisticW10Apr = normalCrowdedBonusAprPct + Math.min(w10.feeAprPct, 15);
  let score: number;
  if (realisticW10Apr >= 20) score = 88;
  else if (realisticW10Apr >= 15) score = 82;
  else if (realisticW10Apr >= 10) score = 76;
  else if (realisticW10Apr >= 6) score = 68;
  else if (realisticW10Apr >= 3) score = 58;
  else score = 48;

  // Peg stability deductions
  const absUsdtDisc = Math.abs(peg.usdtDiscountVsUsdcPct ?? 0);
  const absUsdgPrem = Math.abs(peg.usdgPremiumVsUsdcPct ?? 0);
  if (absUsdtDisc >= 0.15) score -= 12;
  else if (absUsdtDisc >= 0.08) score -= 6;
  if (absUsdgPrem >= 0.15) score -= 14;
  else if (absUsdgPrem >= 0.08) score -= 7;

  // DEX vs CEX spread deduction
  if (peg.dexVsCexSpreadBps !== null) {
    const absSpread = Math.abs(peg.dexVsCexSpreadBps);
    if (absSpread >= 2) score -= 10;
    else if (absSpread >= 1) score -= 4;
  }

  // 1-tick crowding risk deduction
  if (raw.oneTickWallSharePct >= 70) score -= 12;
  else if (raw.oneTickWallSharePct >= 50) score -= 8;
  else if (raw.oneTickWallSharePct >= 30) score -= 4;

  // Transient depth vacuum penalty (avoid inflated illusion)
  if (crowdingRatioPct !== null && crowdingRatioPct <= 40) {
    score -= 6;
  }

  const realisticScore = Math.max(0, Math.min(100, Math.round(score)));

  const tickBins: V4TickDepthBin[] = raw.tickBins.map((b) => ({
    tick: b.tick,
    price: roundTo(Math.pow(1.0001, b.tick), 6),
    liquidity: b.liquidity.toString(),
    liquidityGross: b.liquidityGross.toString(),
    liquidityNet: b.liquidityNet.toString(),
    depth1bpUsd: roundTo(b.depth1bpUsd, 2),
    isCurrent: b.tick === raw.currentTick,
    isAnchor24h: raw.tick24hAgo !== null && b.tick === raw.tick24hAgo,
  }));

  return {
    poolId: raw.poolId,
    token0Symbol,
    token1Symbol,
    okxDailyUsd,
    capitalUsd,
    latestBlock: Number(raw.latestBlock),
    currentTick: raw.currentTick,
    currentPrice0In1: roundTo(raw.currentPrice0In1, 6),
    lpFeeBps: raw.lpFee > 0 ? roundTo(raw.lpFee / 100, 2) : 1,
    protocolFee: raw.protocolFee,
    currentLiquidity: raw.curLiq.toString(),
    depth1bpUsd: roundTo(raw.depth1bpUsd, 2),
    oneTickWallSharePct: raw.oneTickWallSharePct,
    peakWallTick,
    peakWallDepth1bpUsd,
    tickBins,
    tick24hAgo: raw.tick24hAgo,
    price24hAgo: raw.price24hAgo !== null ? roundTo(raw.price24hAgo, 6) : null,
    tickDelta24h,
    depth1bp24hAgoUsd:
      raw.depth1bp24hAgoUsd !== null ? roundTo(raw.depth1bp24hAgoUsd, 2) : null,
    crowdingRatioPct,
    real24hFeeUsd: raw.real24hFeeUsd !== null ? roundTo(raw.real24hFeeUsd, 2) : null,
    real24hVolEstUsd:
      raw.real24hVolEstUsd !== null ? roundTo(raw.real24hVolEstUsd, 2) : null,
    aprByWidth: { w1, w5, w10 },
    normalCrowdedBonusAprPct,
    peg,
    reversionDragBps,
    breakevenDays10Tick,
    tacticalAdvice,
    riskFlags,
    realisticScore,
    updatedAt: raw.updatedAt,
  };
}

export async function fetchV4StablePoolAudit(params: {
  poolId: `0x${string}`;
  okxDailyUsd: number;
  capitalUsd: number;
  token0Symbol?: string;
  token1Symbol?: string;
}): Promise<V4StablePoolAudit | null> {
  const raw = await getCachedSnapshot(params.poolId);
  if (!raw) return null;

  return buildAuditFromSnapshot(raw, {
    okxDailyUsd: params.okxDailyUsd,
    capitalUsd: params.capitalUsd,
    token0Symbol: params.token0Symbol ?? "USDG",
    token1Symbol: params.token1Symbol ?? "USDT0",
  });
}
