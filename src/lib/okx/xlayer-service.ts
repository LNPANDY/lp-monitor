/**
 * OKX Boost X-Liquidity（X Layer · Chain ID 196）实时池子雷达 + 多仓真实总收益统计引擎
 *
 * 核心能力：
 *  1. 实时读取 X Layer 全部 51 个活动 V3 池的 slot0 / liquidity / 池内余额 + OKX 最新 TVL/APY；
 *  2. 精准核算每个池子的有效集中倍数（EffConc）、8% 等价活跃流动性总量（Depth_8%）、
 *     真实净 LP 手续费（已扣 25% 协议费）、单池 OKX 固定日补、推荐资金区间；
 *  3. 实时枚举钱包在 X Layer 上的全部 Uniswap V3 NFT 仓位（持仓 + 精确待领手续费 + Bonus 宽度校验）
 *     与钱包滞留的主流币 / RWA 残币余额，结合 SQLite 资金与补贴台账，汇总最终真实总净赚：
 *       最终真实总收益 = 无常损失及买RWA损益 + 累计真实LP手续费 + 累计OKX补贴
 */
import { createPublicClient, fallback, formatUnits, http, parseAbi, type Address } from "viem";
import { getDb } from "@/lib/db";
import { getAmountsForLiquidity, tickToSqrtPriceX96 } from "@/lib/v3/math";
import {
  OKX_PHASE6_END_MS,
  OKX_PRODUCT_URL_BASE,
  OKX_XLAYER_POOLS,
  RWA_YAHOO_TICKERS,
  XLAYER_CHAIN_ID,
  XLAYER_MAJOR_TOKENS,
  XLAYER_RPCS,
  XLAYER_V3_FACTORY,
  XLAYER_V3_NPM,
  XLAYER_V4_STATE_VIEW,
  type OkxXLayerPoolMeta,
  type StrategyGroup,
} from "./xlayer-catalog";
import {
  assessPoolSteadiness,
  computeDynamicCapitalApr,
  computePairRatioVol30d,
  fetchYahooVol30dMap,
  type DynamicCapitalApr,
  type SteadinessAssessment,
} from "./vol-engine";
import {
  fetchV4StablePoolAudit,
  type V4StablePoolAudit,
} from "./stable-v4-audit";
import {
  evaluateMarketRegime,
  fetchStockCalendarMap,
  getUpcomingMacroEvents,
  type MarketRegimeSummary,
  type StockCalendarInfo,
  type UpcomingMacroEvent,
} from "@/lib/risk/market-regime";

const Q96 = 1n << 96n;
const Q128 = 1n << 128n;
const MASK256 = (1n << 256n) - 1n;
const CONC_8PCT = 1 / (1 - Math.pow(1.08, -0.25)); // 52.471x (for total width 8%)

function subMod256(a: bigint, b: bigint): bigint {
  return (a - b) & MASK256;
}

const V3_POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function feeGrowthGlobal0X128() view returns (uint256)",
  "function feeGrowthGlobal1X128() view returns (uint256)",
  "function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)",
]);

const V4_STATE_VIEW_ABI = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)",
]);

const V3_FACTORY_ABI = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)",
]);

const V3_NPM_ABI = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
]);

const ERC20_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);

const ERC4626_ABI = parseAbi([
  "function convertToAssets(uint256 shares) view returns (uint256)",
]);

const MULTICALL3_ADDR = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;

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

export type MarketSessionState =
  | "TRADING"
  | "PRE_OPEN_RISK"
  | "POST_MARKET"
  | "CLOSED_SAFE"
  | "24_7";

export interface MarketSessionInfo {
  market: "US" | "HK" | "EU" | "CRYPTO";
  state: MarketSessionState;
  label: string;
}

export interface MacroAssetPulse {
  symbol: string;
  label: string;
  category: "CRYPTO" | "FUTURES" | "INDEX";
  price: number;
  chgPct: number | null;
  amp24hPct: number | null;
  sinceLastNightChgPct: number | null;
  sinceLastNightAmpPct: number | null;
  adrPct: number | null;
  extTime: string | null;
}

export interface PoolRiskFlag {
  level: "ok" | "warn" | "danger";
  text: string;
}

export type PoolVerdict = "强烈推荐" | "适合参与" | "观望择机" | "建议避开";

export interface OkxLivePoolMetrics extends OkxXLayerPoolMeta {
  okxUrl: string;
  currentTick: number;
  sqrtPriceX96: string;
  /** 1 token0 = price0In1 token1（已按 decimals 换算） */
  price0In1: number;
  /** token0 / token1 实时 USD 单价 */
  price0Usd: number;
  price1Usd: number;
  /** 展示方向：1 RWA(或主币) = displayPrice 主流币(或计价币) */
  displayInverted: boolean;
  /** 底层包装代币池价（1 wXXXx = ? 主流币） */
  displayPrice: number;
  /** ERC-4626 股息包装乘数比（baseMult / quoteMult），用于换算为 OKX 页面展示的原股价格 */
  wrapMultiplier: number;
  /** 扣除股息乘数后的链上原股价格（与 OKX 原股申购页价格、真实美股价格 1:1 对应） */
  unwrappedDexPrice: number;
  displayBaseSymbol: string;
  displayQuoteSymbol: string;
  /** 真实股票/ETF 行情比对（Yahoo Finance 官方盘前/盘中/盘后 + Hyperliquid/OKX 24/7 永续夜盘无缝接管） */
  realStockTicker: string | null;
  realMarket: "US" | "HK" | "EU" | "ETF" | "CRYPTO" | null;
  realRegularPrice: number | null;
  realExtPrice: number | null;
  realExtSession: "PRE" | "POST" | "REGULAR" | "OVERNIGHT" | "CLOSED" | "24/7" | null;
  realQuoteSource?: "yahoo" | "hyperliquid" | "okx_perp" | "crypto" | null;
  realQuoteStale?: boolean;
  realExtTime: string | null;
  /** 链上原股 DEX 价 vs 真实常规盘/盘前盘后的精准折溢价 (%)：正=链上溢价(易砸)，负=链上折价(易拉) */
  spreadVsRegularPct: number | null;
  spreadVsExtPct: number | null;
  /** 协议抽成比例（0.25 = 25%），LP 净到手 = 1 - protocolFeeShare */
  protocolFeeShare: number;
  /** 池内实时链上余额与 TVL */
  bal0: number;
  bal1: number;
  onchainTvlUsd: number;
  okxTvlUsd: number;
  /** 标称 7d LP Base APY 与 OKX Bonus APY (%) */
  okxBaseApyPct: number;
  okxBonusApyPct: number;
  okxTotalApyPct: number;
  /** 当前活跃流动性 L 与有效集中倍数 */
  activeLiquidity: string;
  effConc: number;
  /** 8% 总宽度（~800 ticks）等价活跃流动性总量（USD） */
  depth8pctUsd: number;
  /** 按 OKX 7d 标称 Base APY 推算的全池日净 LP 手续费（USD） */
  poolDailyLpFeeUsd: number;
  /** GeckoTerminal 实时链上 24h / 6h 成交量与价格变化 */
  vol24hUsd: number | null;
  vol6hUsd: number | null;
  poolChg24hPct: number | null;
  poolChg6hPct: number | null;
  /** 按近 24h 真实链上成交量 × 费率 × (1-协议抽成) 计算的全池实收净 LP 日费（USD） */
  realDailyLpFeeUsd: number | null;
  /** 7d 标称手续费远高于近 24h 真实成交量（如历史事件残留 / 已缩量） */
  isVolumeInflated7d: boolean;
  /** 底层资产近期走势与波动率（含配对级比价 ADR，如 AMZN/QQQ、PAXG/SLV） */
  underlyingChgPct: number | null;
  pair24hAmpPct: number | null;
  pairAdrPct: number | null;
  underlyingMaxAmp5dPct: number | null;
  /** 30 日真实波动率指标（来自 vol-engine，修复 5 日短窗与限流缺数问题） */
  annVol30dPct: number | null;
  adr30dPct: number | null;
  span30dPct: number | null;
  maxDayRet30dPct: number | null;
  ret5dPct: number | null;
  ret30dPct: number | null;
  /** 真稳健 / 伪稳健 / 高波动 分类诊断 */
  steadiness: SteadinessAssessment;
  /** 个股财报日 & 除息日安全窗 */
  calendar: StockCalendarInfo | null;
  /** 按当前用户输入本金计算的动态稀释无封顶实算 APR */
  dynamicCapitalApr: DynamicCapitalApr;
  /** Uniswap V4 稳定币池专项审计（三角脱锚归因 + 逐 Tick 深度墙 + 1/5/10-Tick APR） */
  stableV4Audit: V4StablePoolAudit | null;
  /** 8.33% 最小宽度能容纳多少个日均振幅（越大越稳） */
  rangeSafetyRatio: number | null;
  /** 基于 Parkinson 波动率与 Milionis LVR 模型测算的 8.33% 对称区间年化 IL 磨损基准 (%) */
  estLvrDragAprPct: number | null;
  /** 当前所属市场交易时段状态 */
  marketSessionState: MarketSessionState;
  marketSessionLabel: string;
  /** 动态风控与机会标签 */
  riskFlags: PoolRiskFlag[];
  /** 综合实战推荐评分（0~100，联动 30d 真稳健 + 财报/除息 + 跨资产护栏 + 投入本金动态稀释） */
  liveScore: number;
  liveVerdict: PoolVerdict;
  /** 推荐起手 & 舒适资金上限（USD，按 20% 自我稀释上限测算） */
  recMinUsd: number;
  recMaxUsd: number;
  updatedAt: string;
}

export interface OkxPoolsSnapshotResponse {
  updatedAt: string;
  phase6EndMs: number;
  totalPools: number;
  capitalUsd: number;
  okxSynced: boolean;
  geckoSynced: boolean;
  realQuotesCount: number;
  majorPricesUsd: Record<string, number>;
  tokenPricesUsd: Record<string, number>;
  macroPulse: MacroAssetPulse[];
  marketSessions: Record<"US" | "HK" | "EU" | "CRYPTO", MarketSessionInfo>;
  marketRegime: MarketRegimeSummary;
  upcomingMacroEvents: UpcomingMacroEvent[];
  pools: OkxLivePoolMetrics[];
}

interface CryptoPulseData {
  price: number;
  chg24hPct: number | null;
  amp24hPct: number | null;
  sinceLastNightChgPct: number | null;
  sinceLastNightAmpPct: number | null;
}

interface GeckoPoolStat {
  vol24hUsd: number;
  vol6hUsd: number;
  chg24hPct: number | null;
  chg6hPct: number | null;
}

export type StockQuoteSession = "PRE" | "POST" | "REGULAR" | "OVERNIGHT" | "CLOSED";
export type StockQuoteSource = "yahoo" | "hyperliquid" | "okx_perp";

interface RealStockQuoteUsd {
  ticker: string;
  market: "US" | "HK" | "EU" | "ETF";
  regUsd: number;
  extUsd: number;
  prevCloseUsd: number;
  session: StockQuoteSession;
  quoteSource: StockQuoteSource;
  isStale: boolean;
  extTs: number;
  extTime: string | null;
  chgPct: number | null;
}

interface PerpStockQuote {
  priceUsd: number;
  prevPriceUsd: number;
  source: "hyperliquid" | "okx_perp";
  vol24hUsd: number;
  tsSec: number;
}

interface HistVolEntry {
  adr5dPct: number | null;
  maxAmp5dPct: number | null;
  closesByDate: Record<string, number>;
}

interface OkxRemoteTokenLogo {
  address: string;
  symbol: string;
}

interface OkxRemotePoolInfo {
  investmentId: number;
  investmentName: string;
  detailPath: string;
  protocolName: string;
  feeRate: string;
  tagName: "RWA" | "币种";
  tvl: number;
  baseApyPct: number;
  bonusApyPct: number;
  totalApyPct: number;
  tokens: OkxRemoteTokenLogo[];
}

interface CacheBox {
  snapshot: OkxPoolsSnapshotResponse | null;
  fetchedAt: number;
  inflight: Promise<OkxPoolsSnapshotResponse> | null;
  multMap: Record<string, number>;
  multFetchedAt: number;
  multInflight: Promise<Record<string, number>> | null;
  geckoMap: Record<string, GeckoPoolStat>;
  geckoFetchedAt: number;
  crypto1hMap: Record<string, CryptoPulseData>;
  crypto1hFetchedAt: number;
  cryptoAdrMap: Record<string, number>;
  cryptoAdrFetchedAt: number;
  okxEvent: { ok: boolean; byName: Record<string, OkxRemotePoolInfo>; investments: OkxRemotePoolInfo[] };
  okxEventFetchedAt: number;
  discoveredPools: Record<string, OkxXLayerPoolMeta>;
  yfLive: {
    quotes: Record<string, RealStockQuoteUsd>;
    macroFutures: MacroAssetPulse[];
  };
  yfLiveFetchedAt: number;
  yfLiveInflight: Promise<{
    quotes: Record<string, RealStockQuoteUsd>;
    macroFutures: MacroAssetPulse[];
  }> | null;
  perpStock: Record<string, PerpStockQuote>;
  perpStockFetchedAt: number;
  perpStockInflight: Promise<Record<string, PerpStockQuote>> | null;
  yfHistMap: Record<string, HistVolEntry>;
  yfHistFetchedAt: number;
}

const GLOBAL_KEY = "__lpMonitorOkxXLayerCacheV2__";
const CACHE_TTL_MS = 60_000;
const GT_TTL_MS = 90_000;
const CRYPTO_1H_TTL_MS = 90_000;
const OKX_EVENT_TTL_MS = 3 * 60_000;
const YF_LIVE_TTL_MS = 2 * 60_000;
const PERP_STOCK_TTL_MS = 20_000;
const HIST_VOL_TTL_MS = 30 * 60_000;
const MULT_TTL_MS = 30 * 60_000;

function getCache(): CacheBox {
  const g = globalThis as any;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      snapshot: null,
      fetchedAt: 0,
      inflight: null,
      multMap: {},
      multFetchedAt: 0,
      multInflight: null,
      geckoMap: {},
      geckoFetchedAt: 0,
      crypto1hMap: {},
      crypto1hFetchedAt: 0,
      cryptoAdrMap: {},
      cryptoAdrFetchedAt: 0,
      okxEvent: { ok: false, byName: {}, investments: [] },
      okxEventFetchedAt: 0,
      discoveredPools: {},
      yfLive: { quotes: {}, macroFutures: [] },
      yfLiveFetchedAt: 0,
      yfLiveInflight: null,
      perpStock: {},
      perpStockFetchedAt: 0,
      perpStockInflight: null,
      yfHistMap: {},
      yfHistFetchedAt: 0,
    } as CacheBox;
  }
  if (!g[GLOBAL_KEY].discoveredPools) {
    g[GLOBAL_KEY].discoveredPools = {};
  }
  if (!g[GLOBAL_KEY].okxEvent.investments) {
    g[GLOBAL_KEY].okxEvent.investments = [];
  }
  if (!g[GLOBAL_KEY].perpStock) {
    g[GLOBAL_KEY].perpStock = {};
    g[GLOBAL_KEY].perpStockFetchedAt = 0;
    g[GLOBAL_KEY].perpStockInflight = null;
  }
  return g[GLOBAL_KEY] as CacheBox;
}

async function mapConcurrent<T, R>(items: T[], conc: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  for (let i = 0; i < items.length; i += conc) {
    const slice = items.slice(i, i + conc);
    const out = await Promise.all(slice.map(fn));
    for (let j = 0; j < out.length; j++) results[i + j] = out[j];
  }
  return results;
}

function getTzParts(nowMs: number, timeZone: string): { weekday: number; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(nowMs));
  const wdStr = parts.find((p) => p.type === "weekday")?.value || "Mon";
  const hr = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
  const mn = Number(parts.find((p) => p.type === "minute")?.value || 0);
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { weekday: wdMap[wdStr] ?? 1, minutes: hr * 60 + mn };
}

function computeMarketSessions(nowMs: number): Record<"US" | "HK" | "EU" | "CRYPTO", MarketSessionInfo> {
  const hk = getTzParts(nowMs, "Asia/Hong_Kong");
  let hkInfo: MarketSessionInfo;
  if (hk.weekday === 0 || hk.weekday === 6) {
    hkInfo = { market: "HK", state: "CLOSED_SAFE", label: "港股周末休市" };
  } else if (hk.minutes >= 9 * 60 + 30 && hk.minutes < 16 * 60) {
    hkInfo = { market: "HK", state: "TRADING", label: "港股盘中交易" };
  } else if (hk.minutes >= 9 * 60 && hk.minutes < 9 * 60 + 30) {
    hkInfo = { market: "HK", state: "PRE_OPEN_RISK", label: "港股即将开盘" };
  } else {
    hkInfo = { market: "HK", state: "CLOSED_SAFE", label: "港股休市安全窗" };
  }

  const us = getTzParts(nowMs, "America/New_York");
  let usInfo: MarketSessionInfo;
  if (us.weekday === 0 || us.weekday === 6) {
    usInfo = { market: "US", state: "CLOSED_SAFE", label: "美股周末休市" };
  } else if (us.minutes >= 9 * 60 + 30 && us.minutes < 16 * 60) {
    usInfo = { market: "US", state: "TRADING", label: "美股常规盘中" };
  } else if (us.minutes >= 3 * 60 && us.minutes < 9 * 60 + 30) {
    usInfo = { market: "US", state: "PRE_OPEN_RISK", label: "美股盘前高危窗" };
  } else if (us.minutes >= 16 * 60 && us.minutes < 20 * 60) {
    usInfo = { market: "US", state: "POST_MARKET", label: "美股盘后交易" };
  } else {
    usInfo = { market: "US", state: "CLOSED_SAFE", label: "美股夜盘休市" };
  }

  const eu = getTzParts(nowMs, "Europe/Paris");
  let euInfo: MarketSessionInfo;
  if (eu.weekday === 0 || eu.weekday === 6) {
    euInfo = { market: "EU", state: "CLOSED_SAFE", label: "欧股周末休市" };
  } else if (eu.minutes >= 9 * 60 && eu.minutes < 17 * 60 + 30) {
    euInfo = { market: "EU", state: "TRADING", label: "欧股盘中交易" };
  } else if (eu.minutes >= 8 * 60 + 30 && eu.minutes < 9 * 60) {
    euInfo = { market: "EU", state: "PRE_OPEN_RISK", label: "欧股即将开盘" };
  } else {
    euInfo = { market: "EU", state: "CLOSED_SAFE", label: "欧股休市安全窗" };
  }

  return {
    US: usInfo,
    HK: hkInfo,
    EU: euInfo,
    CRYPTO: { market: "CRYPTO", state: "24_7", label: "7×24 全天" },
  };
}

/** 计算「昨晚 20:00 (UTC+8)」时间戳，用于对比昨晚至今涨跌幅与振幅。 */
function getLastNight20Utc8Ms(nowMs: number): number {
  const utc8 = new Date(nowMs + 8 * 3600_000);
  const y = utc8.getUTCFullYear();
  const m = utc8.getUTCMonth();
  const d = utc8.getUTCDate();
  const hr = utc8.getUTCHours();
  // 若当前 UTC+8 还没到今晚 20:00，则“昨晚 20:00”为昨天 20:00 UTC+8 (= 昨天 12:00 UTC)；否则为今晚 20:00 前 24h
  const targetDayUtc = Date.UTC(y, m, hr >= 20 ? d : d - 1, 12, 0, 0);
  // 若距离上次 20:00 不足 4 小时，回退一天保证窗口有效
  return nowMs - targetDayUtc < 4 * 3600_000 ? targetDayUtc - 86_400_000 : targetDayUtc;
}

/** 从 Binance + OKX 拉取 BTC/ETH/SOL/PAXG/OKB 近 24h 与昨晚至今 1h K 线（90s 缓存）。 */
async function fetchCrypto1hPulses(force = false): Promise<Record<string, CryptoPulseData>> {
  const cache = getCache();
  const now = Date.now();
  if (!force && Object.keys(cache.crypto1hMap).length > 0 && now - cache.crypto1hFetchedAt < CRYPTO_1H_TTL_MS) {
    return cache.crypto1hMap;
  }

  const out: Record<string, CryptoPulseData> = {
    ...cache.crypto1hMap,
  };
  const lastNightMs = getLastNight20Utc8Ms(now);

  const binancePairs = [
    ["BTC", "BTCUSDT"],
    ["ETH", "ETHUSDT"],
    ["SOL", "SOLUSDT"],
    ["PAXG", "PAXGUSDT"],
  ] as const;

  await Promise.all([
    ...binancePairs.map(async ([key, sym]) => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 7000);
      try {
        const res = await fetch(
          `https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=1h&limit=36`,
          { signal: ctrl.signal, cache: "no-store" }
        );
        if (!res.ok) return;
        const arr: any[] = await res.json();
        if (!Array.isArray(arr) || arr.length === 0) return;
        const k24 = arr.slice(-24);
        const kNight = arr.filter((k) => Number(k[0]) >= lastNightMs);
        const calc = (ks: any[]) => {
          if (!ks.length) return { chg: null, amp: null, close: 0 };
          const open = Number(ks[0][1]);
          const close = Number(ks[ks.length - 1][4]);
          const high = Math.max(...ks.map((k) => Number(k[2])));
          const low = Math.min(...ks.map((k) => Number(k[3])));
          return {
            close,
            chg: open > 0 ? ((close - open) / open) * 100 : null,
            amp: low > 0 ? ((high - low) / low) * 100 : null,
          };
        };
        const s24 = calc(k24);
        const sNight = calc(kNight.length ? kNight : k24.slice(-16));
        if (s24.close > 0) {
          out[key] = {
            price: s24.close,
            chg24hPct: s24.chg !== null ? Number(s24.chg.toFixed(2)) : null,
            amp24hPct: s24.amp !== null ? Number(s24.amp.toFixed(2)) : null,
            sinceLastNightChgPct: sNight.chg !== null ? Number(sNight.chg.toFixed(2)) : null,
            sinceLastNightAmpPct: sNight.amp !== null ? Number(sNight.amp.toFixed(2)) : null,
          };
        }
      } catch {
      } finally {
        clearTimeout(t);
      }
    }),
    // OKB 公开 K 线（无需 API Key）
    (async () => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 7000);
      try {
        const res = await fetch(
          "https://www.okx.com/api/v5/market/candles?instId=OKB-USDT&bar=1H&limit=36",
          { signal: ctrl.signal, cache: "no-store" }
        );
        if (!res.ok) return;
        const j = await res.json();
        const arr: any[] = Array.isArray(j?.data) ? [...j.data].reverse() : [];
        if (!arr.length) return;
        const k24 = arr.slice(-24);
        const kNight = arr.filter((k) => Number(k[0]) >= lastNightMs);
        const calc = (ks: any[]) => {
          if (!ks.length) return { chg: null, amp: null, close: 0 };
          const open = Number(ks[0][1]);
          const close = Number(ks[ks.length - 1][4]);
          const high = Math.max(...ks.map((k) => Number(k[2])));
          const low = Math.min(...ks.map((k) => Number(k[3])));
          return {
            close,
            chg: open > 0 ? ((close - open) / open) * 100 : null,
            amp: low > 0 ? ((high - low) / low) * 100 : null,
          };
        };
        const s24 = calc(k24);
        const sNight = calc(kNight.length ? kNight : k24.slice(-16));
        if (s24.close > 0) {
          out["OKB"] = {
            price: s24.close,
            chg24hPct: s24.chg !== null ? Number(s24.chg.toFixed(2)) : null,
            amp24hPct: s24.amp !== null ? Number(s24.amp.toFixed(2)) : null,
            sinceLastNightChgPct: sNight.chg !== null ? Number(sNight.chg.toFixed(2)) : null,
            sinceLastNightAmpPct: sNight.amp !== null ? Number(sNight.amp.toFixed(2)) : null,
          };
        }
      } catch {
      } finally {
        clearTimeout(t);
      }
    })(),
  ]);

  cache.crypto1hMap = out;
  cache.crypto1hFetchedAt = now;
  return out;
}

/** 拉取 BTC/ETH/SOL/PAXG/OKB 近 7 日平均日振幅 ADR（30 分钟缓存）。 */
async function fetchCrypto7dAdr(): Promise<Record<string, number>> {
  const cache = getCache();
  const now = Date.now();
  if (Object.keys(cache.cryptoAdrMap).length > 0 && now - cache.cryptoAdrFetchedAt < HIST_VOL_TTL_MS) {
    return cache.cryptoAdrMap;
  }
  const out: Record<string, number> = { ...cache.cryptoAdrMap };
  const binancePairs = [
    ["BTC", "BTCUSDT"],
    ["ETH", "ETHUSDT"],
    ["SOL", "SOLUSDT"],
    ["PAXG", "PAXGUSDT"],
  ] as const;

  await Promise.all([
    ...binancePairs.map(async ([key, sym]) => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 7000);
      try {
        const res = await fetch(
          `https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=1d&limit=8`,
          { signal: ctrl.signal, cache: "no-store" }
        );
        if (!res.ok) return;
        const arr: any[] = await res.json();
        const completed = arr.slice(0, -1);
        const amps = completed
          .map((k) => {
            const hi = Number(k[2]);
            const lo = Number(k[3]);
            return lo > 0 ? ((hi - lo) / lo) * 100 : 0;
          })
          .filter((x) => x > 0);
        if (amps.length) {
          out[key] = Number((amps.reduce((a, b) => a + b, 0) / amps.length).toFixed(2));
        }
      } catch {
      } finally {
        clearTimeout(t);
      }
    }),
    (async () => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 7000);
      try {
        const res = await fetch(
          "https://www.okx.com/api/v5/market/candles?instId=OKB-USDT&bar=1D&limit=8",
          { signal: ctrl.signal, cache: "no-store" }
        );
        if (!res.ok) return;
        const j = await res.json();
        const arr: any[] = Array.isArray(j?.data) ? j.data.slice(1) : [];
        const amps = arr
          .map((k) => {
            const hi = Number(k[2]);
            const lo = Number(k[3]);
            return lo > 0 ? ((hi - lo) / lo) * 100 : 0;
          })
          .filter((x) => x > 0);
        if (amps.length) {
          out["OKB"] = Number((amps.reduce((a, b) => a + b, 0) / amps.length).toFixed(2));
        }
      } catch {
      } finally {
        clearTimeout(t);
      }
    })(),
  ]);

  cache.cryptoAdrMap = out;
  cache.cryptoAdrFetchedAt = now;
  return out;
}

/** 批量拉取 GeckoTerminal X Layer 全部活动池的真实 24h/6h 成交量与价格变化（仅 2 次 HTTP 请求，90s 缓存）。 */
async function fetchGeckoTerminalXLayerPools(
  force = false,
  extraAddrs: string[] = []
): Promise<Record<string, GeckoPoolStat>> {
  const cache = getCache();
  const now = Date.now();
  const allMissing = extraAddrs.some((a) => !cache.geckoMap[a.toLowerCase()]);
  if (!force && !allMissing && Object.keys(cache.geckoMap).length > 0 && now - cache.geckoFetchedAt < GT_TTL_MS) {
    return cache.geckoMap;
  }

  const out: Record<string, GeckoPoolStat> = {};
  const addrs = Array.from(
    new Set([
      ...OKX_XLAYER_POOLS.map((p) => p.poolAddress.toLowerCase()),
      ...extraAddrs.map((a) => a.toLowerCase()),
    ])
  );
  const batches: string[][] = [];
  for (let i = 0; i < addrs.length; i += 30) {
    batches.push(addrs.slice(i, i + 30));
  }

  await Promise.all(
    batches.map(async (batch) => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 9000);
      try {
        const res = await fetch(
          `https://api.geckoterminal.com/api/v2/networks/x-layer/pools/multi/${batch.join(",")}`,
          {
            headers: { Accept: "application/json", "User-Agent": "lp-monitor/1.0" },
            signal: ctrl.signal,
            cache: "no-store",
          }
        );
        if (!res.ok) return;
        const j = await res.json();
        for (const item of j?.data || []) {
          const attr = item?.attributes;
          const addr = String(attr?.address || "").toLowerCase();
          if (!addr) continue;
          const v24 = Number(attr?.volume_usd?.h24);
          const v6 = Number(attr?.volume_usd?.h6);
          const c24 = Number(attr?.price_change_percentage?.h24);
          const c6 = Number(attr?.price_change_percentage?.h6);
          out[addr] = {
            vol24hUsd: Number.isFinite(v24) ? v24 : 0,
            vol6hUsd: Number.isFinite(v6) ? v6 : 0,
            chg24hPct: Number.isFinite(c24) ? Number(c24.toFixed(2)) : null,
            chg6hPct: Number.isFinite(c6) ? Number(c6.toFixed(2)) : null,
          };
        }
      } catch {
      } finally {
        clearTimeout(t);
      }
    })
  );

  if (Object.keys(out).length > 0) {
    cache.geckoMap = out;
    cache.geckoFetchedAt = now;
  }
  return cache.geckoMap;
}

/** 一次 Multicall3 读取所有 wXXXx (ERC-4626) 股息包装乘数 convertToAssets(1e18)（30 分钟缓存，singleflight 去重）。 */
async function fetchWrappedRwaMultipliers(
  pools: OkxXLayerPoolMeta[] = OKX_XLAYER_POOLS
): Promise<Record<string, number>> {
  const cache = getCache();
  const now = Date.now();
  if (Object.keys(cache.multMap).length > 0 && now - cache.multFetchedAt < MULT_TTL_MS) {
    return cache.multMap;
  }
  if (cache.multInflight) return cache.multInflight;

  const task = (async () => {
    const wrappedAddrs = new Set<string>();
    for (const p of pools) {
      if (p.token0Symbol.startsWith("w")) wrappedAddrs.add(p.token0);
      if (p.token1Symbol.startsWith("w")) wrappedAddrs.add(p.token1);
    }
    const list = Array.from(wrappedAddrs);
    const oneE18 = 10n ** 18n;
    const out: Record<string, number> = {};

    try {
      const res = await xlayerClient.multicall({
        contracts: list.map((addr) => ({
          address: addr as Address,
          abi: ERC4626_ABI,
          functionName: "convertToAssets" as const,
          args: [oneE18] as const,
        })),
        allowFailure: true,
      });
      res.forEach((r, idx) => {
        const addr = list[idx];
        if (r.status === "success") {
          const m = Number(formatUnits(r.result as bigint, 18));
          out[addr] = Number.isFinite(m) && m > 0.5 && m < 5 ? m : 1;
        } else {
          out[addr] = 1;
        }
      });
    } catch {
      for (const addr of list) out[addr] = cache.multMap[addr] ?? 1;
    }

    cache.multMap = out;
    cache.multFetchedAt = Date.now();
    return out;
  })();

  cache.multInflight = task;
  try {
    return await task;
  } finally {
    if (cache.multInflight === task) cache.multInflight = null;
  }
}

const MACRO_YF_SPECS: Array<{ ticker: string; symbol: string; label: string; category: "FUTURES" | "INDEX" }> = [
  { ticker: "ES=F", symbol: "ES=F", label: "标普期货", category: "FUTURES" },
  { ticker: "NQ=F", symbol: "NQ=F", label: "纳指期货", category: "FUTURES" },
  { ticker: "GC=F", symbol: "GC=F", label: "COMEX黄金", category: "FUTURES" },
  { ticker: "SI=F", symbol: "SI=F", label: "COMEX白银", category: "FUTURES" },
  { ticker: "^HSI", symbol: "^HSI", label: "恒生指数", category: "INDEX" },
];

const YAHOO_STALE_SEC = 20 * 60;

function formatUtc8MmDdHhMm(tsSec: number): string {
  return new Date(tsSec * 1000 + 8 * 3600_000).toISOString().replace("T", " ").slice(5, 16);
}

/**
 * 并行拉取 24/7 股票永续实时报价（20 秒缓存，singleflight 去重）：
 *  1. 首选 Hyperliquid HIP-3 `xyz` DEX（USDC 本位、深度千万~数亿美元、与美股盘前偏差仅数美分，覆盖核心美股 + SPCX/ANT）
 *  2. 次选 OKX CEX `*-USDT-SWAP`（用 OKX `USDC-USDT` 实时汇率折算回真实 USD，补齐 QQQ/SPY/KO/MCD/JNJ/GS/V/PDD/JD）
 */
async function fetchPerpStockQuotes247(force = false): Promise<Record<string, PerpStockQuote>> {
  const cache = getCache();
  const now = Date.now();
  const hasCached = Object.keys(cache.perpStock).length > 0;
  // 若有缓存按 20s 刷新；若上次全失败为空，退避 60s 防止被墙/慢节点反复阻塞每次请求
  const ttlMs = hasCached ? PERP_STOCK_TTL_MS : 60_000;
  if (!force && cache.perpStockFetchedAt > 0 && now - cache.perpStockFetchedAt < ttlMs) {
    return cache.perpStock;
  }
  if (!force && cache.perpStockInflight) {
    return cache.perpStockInflight;
  }

  const run = async (): Promise<Record<string, PerpStockQuote>> => {
    const out: Record<string, PerpStockQuote> = {};
    const nowSec = Math.floor(Date.now() / 1000);

    const fetchJson = async (url: string, init?: RequestInit, timeoutMs = 2200): Promise<any> => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(url, { ...init, signal: ctrl.signal, cache: "no-store" });
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      } finally {
        clearTimeout(t);
      }
    };

    const [hlRaw, okxSwaps, okxUsdcUsdt] = await Promise.all([
      fetchJson("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "metaAndAssetCtxs", dex: "xyz" }),
      }),
      fetchJson("https://www.okx.com/api/v5/market/tickers?instType=SWAP"),
      fetchJson("https://www.okx.com/api/v5/market/ticker?instId=USDC-USDT"),
    ]);

    // 1. OKX CEX USDT/USD 锚定校正（1 USDC = usdtPerUsd USDT，消除 USDT 折价偏差）
    const usdtPerUsdRaw = Number(okxUsdcUsdt?.data?.[0]?.last);
    const usdtPerUsd =
      Number.isFinite(usdtPerUsdRaw) && usdtPerUsdRaw >= 0.97 && usdtPerUsdRaw <= 1.03
        ? usdtPerUsdRaw
        : 1;

    // 先写入 OKX 股票永续，随后由更高深度且 USDC 本位的 Hyperliquid xyz 优先覆盖
    const rwaKeys = new Set(Object.keys(RWA_YAHOO_TICKERS));
    for (const d of okxSwaps?.data || []) {
      const m = /^([A-Z0-9]+)-USDT-SWAP$/.exec(String(d?.instId || ""));
      if (!m) continue;
      const sym = m[1];
      if (!rwaKeys.has(sym)) continue;
      const last = Number(d.last);
      if (!Number.isFinite(last) || last <= 0) continue;
      const tsMs = Number(d.ts) || 0;
      if (tsMs > 0 && Date.now() - tsMs > 24 * 3600_000) continue;
      const open24h = Number(d.open24h || d.sodUtc0) || 0;
      out[sym] = {
        priceUsd: last / usdtPerUsd,
        prevPriceUsd: open24h > 0 ? open24h / usdtPerUsd : 0,
        source: "okx_perp",
        vol24hUsd: Number(d.volCcy24h) || 0,
        tsSec: tsMs > 0 ? Math.floor(tsMs / 1000) : nowSec,
      };
    }

    // 2. Hyperliquid HIP-3 xyz 股票永续（仅采纳日成交额 >= $10,000 的活跃合约，过滤死盘如 xyz:TENCENT）
    const universe: any[] = Array.isArray(hlRaw?.[0]?.universe) ? hlRaw[0].universe : [];
    const ctxs: any[] = Array.isArray(hlRaw?.[1]) ? hlRaw[1] : [];
    for (let i = 0; i < universe.length && i < ctxs.length; i++) {
      const sym = String(universe[i]?.name || "").replace(/^xyz:/i, "").toUpperCase();
      if (!rwaKeys.has(sym)) continue;
      const ctx = ctxs[i];
      const volUsd = Number(ctx?.dayNtlVlm) || 0;
      const markPx = Number(ctx?.markPx || ctx?.midPx || ctx?.oraclePx);
      if (!Number.isFinite(markPx) || markPx <= 0 || volUsd < 10_000) continue;
      const prevDayPx = Number(ctx?.prevDayPx) || 0;
      out[sym] = {
        priceUsd: markPx,
        prevPriceUsd: prevDayPx > 0 ? prevDayPx : 0,
        source: "hyperliquid",
        vol24hUsd: volUsd,
        tsSec: nowSec,
      };
    }

    // 无论成功或失败都刷新时间戳（空结果自动退避 60s），绝不让慢节点拖死后续请求
    cache.perpStockFetchedAt = Date.now();
    if (Object.keys(out).length > 0) {
      cache.perpStock = out;
    }
    return Object.keys(out).length > 0 ? out : cache.perpStock;
  };

  const task = run();
  cache.perpStockInflight = task;
  try {
    return await task;
  } finally {
    if (cache.perpStockInflight === task) cache.perpStockInflight = null;
  }
}

/**
 * 将 Yahoo 官方股价与 24/7 永续股票行情按时段无缝拼接：
 *  - 官方盘前 / 盘中 / 盘后（且最新成交距今 ≤ 20 分钟）：保持 Yahoo 官方成交价
 *  - 美股夜盘 / 周末休市 / Yahoo 停更超过 20 分钟 / 未上市独角兽（SPCX、ANT）：自动切换 Hyperliquid xyz / OKX 永续实时价
 *  - 既停盘又无 24/7 永续覆盖（如 SLV/BRK.B/港股欧股休市）：明确标为 `CLOSED` + `isStale: true`，避免误报套利目标
 */
function mergeRwaQuotesWithPerp247(
  yfQuotes: Record<string, RealStockQuoteUsd>,
  perpMap: Record<string, PerpStockQuote>
): Record<string, RealStockQuoteUsd> {
  const nowSec = Math.floor(Date.now() / 1000);
  const merged: Record<string, RealStockQuoteUsd> = {};

  for (const [cleanKey, meta] of Object.entries(RWA_YAHOO_TICKERS)) {
    const yq = yfQuotes[cleanKey];
    const pq = perpMap[cleanKey] || perpMap[meta.ticker];

    const yfFresh =
      !!yq &&
      yq.extUsd > 0 &&
      !yq.isStale &&
      yq.session !== "CLOSED" &&
      yq.extTs > 0 &&
      nowSec - yq.extTs <= YAHOO_STALE_SEC;

    if (yfFresh && yq) {
      merged[cleanKey] = yq;
      continue;
    }

    if (pq && pq.priceUsd > 0) {
      const refPrev = yq?.prevCloseUsd && yq.prevCloseUsd > 0 ? yq.prevCloseUsd : pq.prevPriceUsd;
      const chgPct =
        refPrev > 0 ? Number((((pq.priceUsd - refPrev) / refPrev) * 100).toFixed(2)) : yq?.chgPct ?? null;
      merged[cleanKey] = {
        ticker: meta.ticker,
        market: meta.market,
        regUsd: yq?.regUsd && yq.regUsd > 0 ? yq.regUsd : pq.priceUsd,
        extUsd: pq.priceUsd,
        prevCloseUsd: refPrev,
        session: "OVERNIGHT",
        quoteSource: pq.source,
        isStale: false,
        extTs: pq.tsSec,
        extTime: formatUtc8MmDdHhMm(pq.tsSec),
        chgPct,
      };
      continue;
    }

    if (yq && yq.extUsd > 0) {
      merged[cleanKey] = {
        ...yq,
        session: "CLOSED",
        isStale: true,
      };
    }
  }

  return merged;
}

/** 并行从 Yahoo Finance 拉取全部美股/港股/欧股实时报价（含盘前/盘后）+ 24/7 永续夜盘接管 + 5 大宏观期货风向标。 */
async function fetchRealStockQuotesAndMacro(force = false): Promise<{
  quotes: Record<string, RealStockQuoteUsd>;
  macroFutures: MacroAssetPulse[];
}> {
  const cache = getCache();
  const now = Date.now();
  // 后台刷新永续价，严禁阻塞 Yahoo 热缓存或拖超时 `/api/cex-quote`
  const perpPromise = fetchPerpStockQuotes247(force).catch(() => cache.perpStock);
  const cappedPerp = (ms: number) =>
    Promise.race([
      perpPromise,
      new Promise<Record<string, PerpStockQuote>>((resolve) =>
        setTimeout(() => resolve(cache.perpStock), ms)
      ),
    ]);

  if (
    !force &&
    Object.keys(cache.yfLive.quotes).length > 0 &&
    now - cache.yfLiveFetchedAt < YF_LIVE_TTL_MS
  ) {
    // 命中热缓存时最多等 400ms 拿最新永续价，超时直接用现有 cache.perpStock（后台继续更新，零阻塞）
    const perpMap = await cappedPerp(400);
    return {
      quotes: mergeRwaQuotesWithPerp247(cache.yfLive.quotes, perpMap),
      macroFutures: cache.yfLive.macroFutures,
    };
  }
  if (!force && cache.yfLiveInflight) {
    const [yfRes, perpMap] = await Promise.all([cache.yfLiveInflight, cappedPerp(1200)]);
    return {
      quotes: mergeRwaQuotesWithPerp247(yfRes.quotes, perpMap),
      macroFutures: yfRes.macroFutures,
    };
  }

  const run = async () => {
    const uniqueTickers = Array.from(
      new Set([
        ...Object.values(RWA_YAHOO_TICKERS).map((x) => x.ticker),
        ...MACRO_YF_SPECS.map((x) => x.ticker),
        "HKD=X",
        "EURUSD=X",
        "GBPUSD=X",
      ])
    );

    interface RawYf {
      ticker: string;
      currency: string;
      reg: number;
      ext: number;
      prevClose: number;
      dayHigh: number;
      dayLow: number;
      session: StockQuoteSession;
      isStale: boolean;
      extTs: number;
      extTime: string | null;
    }

    const nowSec = Math.floor(Date.now() / 1000);

    const rawList = await mapConcurrent(uniqueTickers, 16, async (ticker): Promise<RawYf | null> => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 4500);
      try {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
          ticker
        )}?interval=5m&range=1d&includePrePost=true`;
        const res = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
          signal: ctrl.signal,
          cache: "no-store",
        });
        if (!res.ok) return null;
        const j = await res.json();
        const result = j?.chart?.result?.[0];
        const meta = result?.meta;
        const reg = Number(meta?.regularMarketPrice);
        if (!Number.isFinite(reg) || reg <= 0) return null;

        const closes: (number | null)[] = result?.indicators?.quote?.[0]?.close || [];
        const timestamps: number[] = result?.timestamp || [];
        let ext = reg;
        let extTs = Number(meta?.regularMarketTime) || 0;
        for (let i = closes.length - 1; i >= 0; i--) {
          const c = closes[i];
          if (c !== null && c !== undefined && Number.isFinite(c) && c > 0) {
            ext = c;
            extTs = timestamps[i] || extTs;
            break;
          }
        }

        const preStart = Number(meta?.currentTradingPeriod?.pre?.start) || 0;
        const regStart = Number(meta?.currentTradingPeriod?.regular?.start) || 0;
        const regEnd = Number(meta?.currentTradingPeriod?.regular?.end) || 0;
        const postStart = Number(meta?.currentTradingPeriod?.post?.start) || 0;

        // 严格防过期误标：若 extTs 早于今日盘前起点（即昨日盘后旧价），或距今已停更超 20 分钟，判定为已休市
        const isBeforeCurrentDay = preStart > 0 && extTs > 0 && extTs < preStart;
        const isTooOld = extTs > 0 && nowSec - extTs > YAHOO_STALE_SEC;
        const isStale = isBeforeCurrentDay || isTooOld;

        let session: StockQuoteSession = "REGULAR";
        if (isStale) {
          session = "CLOSED";
        } else if (postStart > 0 && extTs >= postStart && (regEnd <= 0 || extTs >= regEnd)) {
          session = "POST";
        } else if (regEnd > 0 && extTs > regEnd) {
          session = "POST";
        } else if (regStart > 0 && extTs < regStart) {
          session = "PRE";
        }

        const extTime = extTs ? formatUtc8MmDdHhMm(extTs) : null;

        return {
          ticker,
          currency: String(meta?.currency || "USD"),
          reg,
          ext,
          prevClose: Number(meta?.chartPreviousClose || meta?.previousClose) || 0,
          dayHigh: Number(meta?.regularMarketDayHigh) || 0,
          dayLow: Number(meta?.regularMarketDayLow) || 0,
          session,
          isStale,
          extTs,
          extTime,
        };
      } catch {
        return null;
      } finally {
        clearTimeout(t);
      }
    });

    const rawByTicker: Record<string, RawYf> = {};
    for (const r of rawList) {
      if (r) rawByTicker[r.ticker] = r;
    }

    const hkdPerUsd = rawByTicker["HKD=X"]?.reg || 7.8;
    const usdPerEur = rawByTicker["EURUSD=X"]?.reg || 1.09;
    const usdPerGbp = rawByTicker["GBPUSD=X"]?.reg || 1.31;

    const toUsd = (val: number, currency: string): number => {
      if (currency === "USD") return val;
      if (currency === "HKD") return val / hkdPerUsd;
      if (currency === "EUR") return val * usdPerEur;
      if (currency === "GBp") return (val / 100) * usdPerGbp;
      if (currency === "GBP") return val * usdPerGbp;
      return val;
    };

    const quotes: Record<string, RealStockQuoteUsd> = {};
    for (const [cleanKey, meta] of Object.entries(RWA_YAHOO_TICKERS)) {
      const q = rawByTicker[meta.ticker];
      if (!q) continue;
      const chgPct = q.prevClose > 0 ? Number((((q.ext - q.prevClose) / q.prevClose) * 100).toFixed(2)) : null;
      quotes[cleanKey] = {
        ticker: meta.ticker,
        market: meta.market,
        regUsd: toUsd(q.reg, q.currency),
        extUsd: toUsd(q.ext, q.currency),
        prevCloseUsd: q.prevClose > 0 ? toUsd(q.prevClose, q.currency) : 0,
        session: q.session,
        quoteSource: "yahoo",
        isStale: q.isStale,
        extTs: q.extTs,
        extTime: q.extTime,
        chgPct,
      };
    }

    const macroFutures: MacroAssetPulse[] = MACRO_YF_SPECS.map((spec) => {
      const q = rawByTicker[spec.ticker];
      if (!q) {
        return {
          symbol: spec.symbol,
          label: spec.label,
          category: spec.category,
          price: 0,
          chgPct: null,
          amp24hPct: null,
          sinceLastNightChgPct: null,
          sinceLastNightAmpPct: null,
          adrPct: null,
          extTime: null,
        };
      }
      const chgPct = q.prevClose > 0 ? Number((((q.ext - q.prevClose) / q.prevClose) * 100).toFixed(2)) : null;
      const ampPct = q.dayHigh > 0 && q.dayLow > 0 ? Number((((q.dayHigh - q.dayLow) / q.dayLow) * 100).toFixed(2)) : null;
      return {
        symbol: spec.symbol,
        label: spec.label,
        category: spec.category,
        price: q.ext,
        chgPct,
        amp24hPct: ampPct,
        sinceLastNightChgPct: chgPct,
        sinceLastNightAmpPct: ampPct,
        adrPct: null,
        extTime: q.extTime,
      };
    }).filter((m) => m.price > 0);

    if (Object.keys(quotes).length > 0) {
      cache.yfLive = { quotes, macroFutures };
      cache.yfLiveFetchedAt = Date.now();
    }
    return cache.yfLive;
  };

  const task = run();
  cache.yfLiveInflight = task;
  try {
    const [yfRes, perpMap] = await Promise.all([task, cappedPerp(1500)]);
    return {
      quotes: mergeRwaQuotesWithPerp247(yfRes.quotes, perpMap),
      macroFutures: yfRes.macroFutures,
    };
  } finally {
    if (cache.yfLiveInflight === task) cache.yfLiveInflight = null;
  }
}

export interface LiveRwaStockQuote {
  symbol: string;            // 现实股市代码（如 "9992.HK" / "NVDA"）
  ticker: string;            // Yahoo Finance 代码
  market: "US" | "HK" | "EU" | "ETF";
  /** 已乘以 ERC-4626 包装乘数的等效美元价（直接对应链上 wXXXx/XXXx 单价） */
  price: number;
  /** 未乘包装乘数的底层现实股价（USD） */
  unwrappedPriceUsd: number;
  /** 常规交易时段收盘/现价（USD，已乘包装乘数） */
  regPriceUsd: number;
  wrapMultiplier: number;
  session: StockQuoteSession;
  quoteSource: StockQuoteSource;
  isStale: boolean;
  extTime: string | null;
  change24hPct: number | null;
}

/**
 * 供首页仓位监控与 `/api/cex-quote` 复用的现实股价实时映射：
 *  - 共享 2 分钟 Yahoo Finance 官方盘前/盘中/盘后实时报价 + 20 秒 Hyperliquid/OKX 24/7 永续夜盘自动接管
 *  - 共享 30 分钟 Multicall3 包装乘数缓存（自动换算 wXXXx 股息复利系数）
 *  - 同时输出 byAddr（精确到 X Layer 币股合约地址）与 byBase（按标准化 ticker 兜底）
 */
export async function getLiveRwaStockQuotes(): Promise<{
  byAddr: Record<string, LiveRwaStockQuote>;
  byBase: Record<string, LiveRwaStockQuote>;
}> {
  const [yfLive, multMap] = await Promise.all([
    fetchRealStockQuotesAndMacro(false),
    fetchWrappedRwaMultipliers(),
  ]);

  const byBase: Record<string, LiveRwaStockQuote> = {};
  for (const [baseKey, q] of Object.entries(yfLive.quotes)) {
    if (!q || !(q.extUsd > 0)) continue;
    byBase[baseKey] = {
      symbol: q.ticker,
      ticker: q.ticker,
      market: q.market,
      price: q.extUsd,
      unwrappedPriceUsd: q.extUsd,
      regPriceUsd: q.regUsd,
      wrapMultiplier: 1,
      session: q.session,
      quoteSource: q.quoteSource,
      isStale: q.isStale,
      extTime: q.extTime,
      change24hPct: q.chgPct,
    };
  }

  const byAddr: Record<string, LiveRwaStockQuote> = {};
  for (const p of OKX_XLAYER_POOLS) {
    const sides: Array<{ addr: string; sym: string }> = [
      { addr: p.token0, sym: p.token0Symbol },
      { addr: p.token1, sym: p.token1Symbol },
    ];
    for (const { addr, sym } of sides) {
      const addrLower = addr.toLowerCase();
      if (byAddr[addrLower]) continue;
      const baseKey = cleanRwaBaseKey(sym);
      const q = yfLive.quotes[baseKey];
      if (!q || !(q.extUsd > 0)) continue;
      const mult = sym.startsWith("w") ? multMap[addr] ?? multMap[addrLower] ?? 1 : 1;
      byAddr[addrLower] = {
        symbol: q.ticker,
        ticker: q.ticker,
        market: q.market,
        price: q.extUsd * mult,
        unwrappedPriceUsd: q.extUsd,
        regPriceUsd: q.regUsd * mult,
        wrapMultiplier: mult,
        session: q.session,
        quoteSource: q.quoteSource,
        isStale: q.isStale,
        extTime: q.extTime,
        change24hPct: q.chgPct,
      };
    }
  }

  return { byAddr, byBase };
}

/** 拉取全部股票与商品期货近 7 个交易日日线（用于计算 5d ADR 及股-指配对比价波动率，30 分钟缓存）。 */
async function fetchYahooHistoricalVol(): Promise<Record<string, HistVolEntry>> {
  const cache = getCache();
  const now = Date.now();
  if (Object.keys(cache.yfHistMap).length > 0 && now - cache.yfHistFetchedAt < HIST_VOL_TTL_MS) {
    return cache.yfHistMap;
  }

  const uniqueTickers = Array.from(
    new Set([
      ...Object.values(RWA_YAHOO_TICKERS).map((x) => x.ticker),
      "GC=F",
      "SI=F",
      "ES=F",
      "NQ=F",
      "^HSI",
    ])
  );

  const out: Record<string, HistVolEntry> = { ...cache.yfHistMap };
  await mapConcurrent(uniqueTickers, 12, async (ticker) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 7000);
    try {
      const res = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=10d`,
        { headers: { "User-Agent": "Mozilla/5.0" }, signal: ctrl.signal, cache: "no-store" }
      );
      if (!res.ok) return;
      const j = await res.json();
      const r = j?.chart?.result?.[0];
      const ts: number[] = r?.timestamp || [];
      const q = r?.indicators?.quote?.[0] || {};
      const highs: (number | null)[] = q.high || [];
      const lows: (number | null)[] = q.low || [];
      const closes: (number | null)[] = q.close || [];
      const amps: number[] = [];
      const closesByDate: Record<string, number> = {};
      for (let i = 0; i < ts.length; i++) {
        const d = new Date(ts[i] * 1000).toISOString().slice(0, 10);
        if (closes[i] && Number(closes[i]) > 0) closesByDate[d] = Number(closes[i]);
        if (highs[i] && lows[i] && Number(lows[i]) > 0) {
          amps.push(((Number(highs[i]) - Number(lows[i])) / Number(lows[i])) * 100);
        }
      }
      const last5 = amps.slice(-5);
      out[ticker] = {
        adr5dPct: last5.length ? Number((last5.reduce((a, b) => a + b, 0) / last5.length).toFixed(2)) : null,
        maxAmp5dPct: last5.length ? Number(Math.max(...last5).toFixed(2)) : null,
        closesByDate,
      };
    } catch {
    } finally {
      clearTimeout(t);
    }
  });

  if (Object.keys(out).length > 0) {
    cache.yfHistMap = out;
    cache.yfHistFetchedAt = now;
  }
  return cache.yfHistMap;
}

/** 计算两个历史收盘序列的日均比价波动率 (%)（用于 AMZN/QQQ、JNJ/SPY、PAXG/SLV 等配对池）。 */
function computePairRatioAdr(
  a?: HistVolEntry,
  b?: HistVolEntry
): { ratioAdrPct: number | null; ratioMax5dPct: number | null } {
  if (!a || !b) return { ratioAdrPct: null, ratioMax5dPct: null };
  const dates = Object.keys(a.closesByDate)
    .filter((d) => b.closesByDate[d] && b.closesByDate[d] > 0)
    .sort();
  if (dates.length < 3) return { ratioAdrPct: null, ratioMax5dPct: null };
  const ratios = dates.map((d) => a.closesByDate[d] / b.closesByDate[d]);
  const moves: number[] = [];
  for (let i = 1; i < ratios.length; i++) {
    if (ratios[i - 1] > 0) {
      moves.push(Math.abs((ratios[i] - ratios[i - 1]) / ratios[i - 1]) * 100);
    }
  }
  const last5 = moves.slice(-5);
  if (!last5.length) return { ratioAdrPct: null, ratioMax5dPct: null };
  // 收盘对收盘波动约为日内高低振幅的 ~0.8 倍，乘 1.25 折算为等效日内振幅
  const avgCloseMove = last5.reduce((x, y) => x + y, 0) / last5.length;
  return {
    ratioAdrPct: Number((avgCloseMove * 1.25).toFixed(2)),
    ratioMax5dPct: Number((Math.max(...last5) * 1.25).toFixed(2)),
  };
}

export function cleanRwaBaseKey(sym: string): string {
  return sym.trim().replace(/^w(?=[A-Z])/, "").replace(/(?:on|[xy])$/, "");
}

/** 拉取 OKX X-Liquidity 活动页实时 TVL 与 APY（3 分钟缓存，优雅降级）。 */
async function fetchOkxEventMetrics(force = false): Promise<{
  ok: boolean;
  byName: Record<string, OkxRemotePoolInfo>;
  investments: OkxRemotePoolInfo[];
}> {
  const cache = getCache();
  const now = Date.now();
  if (!force && cache.okxEvent.ok && now - cache.okxEventFetchedAt < OKX_EVENT_TTL_MS) {
    return cache.okxEvent;
  }

  const byName: Record<string, OkxRemotePoolInfo> = {};
  const investments: OkxRemotePoolInfo[] = [];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const res = await fetch("https://web3.okx.com/zh-hans/boost/x-liquidity/event", {
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      },
      signal: ctrl.signal,
      cache: "no-store",
    });
    if (!res.ok) return cache.okxEvent;
    const html = await res.text();
    const marker = "window.__INIT_STATE__.appContext = parseData(";
    const startIdx = html.indexOf(marker);
    if (startIdx === -1) return cache.okxEvent;
    const quoteStart = html.indexOf('"', startIdx + marker.length);
    if (quoteStart === -1) return cache.okxEvent;
    let i = quoteStart + 1;
    let escaped = false;
    while (i < html.length) {
      const ch = html[i];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        break;
      }
      i++;
    }
    if (i >= html.length) return cache.okxEvent;
    const literal = html.slice(quoteStart, i + 1);
    const jsonText = JSON.parse(literal) as string;
    const parsed = JSON.parse(jsonText);
    const displayList =
      parsed?.appContext?.initialProps?.XLiquidity?.activityData?.displayList ||
      parsed?.initialProps?.XLiquidity?.activityData?.displayList ||
      [];
    for (const cat of displayList) {
      if (cat?.category !== "LIQUIDITY_POOL") continue;
      for (const tag of cat.tagList || []) {
        const tagName: "RWA" | "币种" = tag?.tagName === "RWA" ? "RWA" : "币种";
        for (const inv of tag.investments || []) {
          const name = String(inv?.investmentName || "");
          if (!name) continue;
          const investmentId = Number(inv?.investmentId || 0);
          const detailPath = String(inv?.detailPath || "");
          const protocolName = String(inv?.protocolName || "Uniswap V3");
          const feeRate = String(inv?.feeRate ?? "");
          const tvl = Number(inv?.tvl || 0);
          const totalApy = Number(inv?.apy || 0) * 100;
          let baseApy = 0;
          let bonusApy = 0;
          for (const r of inv?.rateDetail || []) {
            if (r?.type === 4 || r?.type === 1) baseApy += Number(r.rate || 0) * 100;
            if (r?.type === 6) bonusApy += Number(r.rate || 0) * 100;
          }
          const tokens: OkxRemoteTokenLogo[] = [];
          for (const logoItem of inv?.middleLogoList || []) {
            const logoUrl = String(logoItem?.tokenLogo || "");
            const m = logoUrl.match(/196-(0x[0-9a-fA-F]{40})/i);
            if (m) {
              tokens.push({
                address: m[1].toLowerCase(),
                symbol: String(logoItem?.tokenName || "").trim(),
              });
            }
          }
          const info: OkxRemotePoolInfo = {
            investmentId,
            investmentName: name,
            detailPath,
            protocolName,
            feeRate,
            tagName,
            tvl,
            baseApyPct: baseApy,
            bonusApyPct: bonusApy,
            totalApyPct: totalApy,
            tokens,
          };
          byName[name] = info;
          investments.push(info);
        }
      }
    }
    const ok = investments.length > 5;
    if (ok) {
      cache.okxEvent = { ok: true, byName, investments };
      cache.okxEventFetchedAt = now;
    }
    return cache.okxEvent;
  } catch {
    return cache.okxEvent;
  } finally {
    clearTimeout(timer);
  }
}

const STABLE_SYMBOLS = new Set([
  "USDG",
  "USDT",
  "USDT0",
  "USDC",
  "USDE",
  "DAI",
  "FDUSD",
  "PYUSD",
  "USDS",
]);

function isStableToken(addr: string, symbol: string): boolean {
  const lower = addr.toLowerCase();
  if (XLAYER_MAJOR_TOKENS[lower]?.isStable) return true;
  return STABLE_SYMBOLS.has(symbol.toUpperCase());
}

function isMajorToken(addr: string, symbol: string): boolean {
  const lower = addr.toLowerCase();
  return Boolean(XLAYER_MAJOR_TOKENS[lower]) || isStableToken(lower, symbol);
}

async function fetchV4PoolIdFromProductPage(detailPath: string): Promise<string | null> {
  if (!detailPath) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const res = await fetch(`${OKX_PRODUCT_URL_BASE}/${detailPath}`, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      },
      signal: ctrl.signal,
      cache: "no-store",
    });
    if (!res.ok) return null;
    const html = await res.text();
    const keyMatch = html.match(/investmentKey["\\']?\s*:\s*["\\']196-0x[0-9a-fA-F]{40}-(0x[0-9a-fA-F]{64})/i);
    if (keyMatch) return keyMatch[1].toLowerCase();
    const anyMatch = html.match(/0x[0-9a-fA-F]{64}/);
    return anyMatch ? anyMatch[0].toLowerCase() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 动态解析 OKX 活动页中未收录于静态目录的新增池（支持 Uniswap V3 与 Uniswap V4），并持久化缓存在内存中。 */
async function resolveDiscoveredPools(investments: OkxRemotePoolInfo[]): Promise<OkxXLayerPoolMeta[]> {
  if (!investments.length) return [];
  const cache = getCache();
  const knownIds = new Set(OKX_XLAYER_POOLS.map((p) => p.investmentId));
  const knownNames = new Set(OKX_XLAYER_POOLS.map((p) => p.name));

  const resolved: OkxXLayerPoolMeta[] = [];
  const toResolve: OkxRemotePoolInfo[] = [];

  for (const inv of investments) {
    if (knownIds.has(inv.investmentId) || knownNames.has(inv.investmentName)) continue;
    const cacheKey = String(inv.investmentId || inv.detailPath || inv.investmentName);
    const cached = cache.discoveredPools[cacheKey];
    if (cached) {
      resolved.push({
        ...cached,
        okxDailyUsd:
          inv.tvl > 0 ? Number(((inv.tvl * (inv.bonusApyPct / 100)) / 365).toFixed(2)) : cached.okxDailyUsd,
      });
    } else {
      toResolve.push(inv);
    }
  }

  if (!toResolve.length) return resolved;

  const newlyResolved = await mapConcurrent(toResolve, 4, async (inv): Promise<OkxXLayerPoolMeta | null> => {
    if (inv.tokens.length < 2) return null;
    const sortedTokens = [...inv.tokens.slice(0, 2)].sort((a, b) =>
      a.address.localeCompare(b.address)
    );
    const t0 = sortedTokens[0];
    const t1 = sortedTokens[1];
    const isV4 = inv.protocolName === "Uniswap V4" || inv.detailPath.startsWith("uniswap-v4-");

    const parsedFeeRate = Number(inv.feeRate);
    let fee = Number.isFinite(parsedFeeRate) && parsedFeeRate > 0 ? Math.round(parsedFeeRate * 1_000_000) : 0;

    let poolAddress: string | null = null;
    if (isV4) {
      poolAddress = await fetchV4PoolIdFromProductPage(inv.detailPath);
      if (!poolAddress) return null;
    } else {
      if (fee <= 0) fee = 500;
    }

    // 读取 token0/token1 decimals()（如果是 V3 同时调用 Factory.getPool）
    let dec0 = XLAYER_MAJOR_TOKENS[t0.address]?.decimals ?? 18;
    let dec1 = XLAYER_MAJOR_TOKENS[t1.address]?.decimals ?? 18;
    try {
      const contracts: any[] = [
        { address: t0.address as Address, abi: ERC20_ABI, functionName: "decimals" },
        { address: t1.address as Address, abi: ERC20_ABI, functionName: "decimals" },
      ];
      if (!isV4) {
        contracts.push({
          address: XLAYER_V3_FACTORY,
          abi: V3_FACTORY_ABI,
          functionName: "getPool",
          args: [t0.address as Address, t1.address as Address, fee],
        });
      }
      const mc = await xlayerClient.multicall({ contracts, allowFailure: true });
      if (mc[0]?.status === "success") dec0 = Number(mc[0].result);
      if (mc[1]?.status === "success") dec1 = Number(mc[1].result);
      if (!isV4 && mc[2]?.status === "success") {
        const addr = String(mc[2].result).toLowerCase();
        if (addr !== "0x0000000000000000000000000000000000000000") {
          poolAddress = addr;
        }
      }
    } catch {}

    if (!poolAddress) return null;

    const sym0 = XLAYER_MAJOR_TOKENS[t0.address]?.symbol || t0.symbol || "T0";
    const sym1 = XLAYER_MAJOR_TOKENS[t1.address]?.symbol || t1.symbol || "T1";
    const stable0 = isStableToken(t0.address, sym0);
    const stable1 = isStableToken(t1.address, sym1);
    const isStablePair = stable0 && stable1;

    const major0 = isMajorToken(t0.address, sym0);
    const major1 = isMajorToken(t1.address, sym1);

    if (fee <= 0) fee = isStablePair ? 100 : 500;

    let tickWidthRule = 750;
    let tickSpacing = fee === 100 ? 1 : fee === 500 ? 10 : fee === 3000 ? 60 : fee === 10000 ? 200 : 10;
    let majorSide: "token0" | "token1" | "none" = "none";
    let strategyGroup: StrategyGroup = "other";
    let recommendedBiasPct = 50;
    let auditNote = `自动发现 ${inv.protocolName} 池`;

    if (isStablePair) {
      tickWidthRule = 1;
      tickSpacing = 1;
      majorSide = "token0";
      strategyGroup = "crypto247";
      recommendedBiasPct = 50;
      auditNote = `自动发现 ${inv.protocolName} 稳定币池：建议 1~10 ticks 极窄区间赚取手续费与补贴，无明显 IL 磨损`;
    } else if (major0 !== major1) {
      majorSide = major0 ? "token0" : "token1";
      strategyGroup = inv.tagName === "RWA" ? "bias95" : "crypto247";
      recommendedBiasPct = inv.tagName === "RWA" ? 95 : 50;
      auditNote =
        inv.tagName === "RWA"
          ? `自动发现 ${inv.protocolName} RWA-主流币池，支持 95/5 偏置挂单`
          : `自动发现 ${inv.protocolName} 币圈-主流币池，7×24 全天交易`;
    } else if (inv.tagName === "RWA") {
      majorSide = "none";
      strategyGroup = "corr_rwa";
      recommendedBiasPct = 50;
      auditNote = `自动发现 ${inv.protocolName} RWA 配对池`;
    } else {
      majorSide = major0 ? "token0" : major1 ? "token1" : "none";
      strategyGroup = "crypto247";
      recommendedBiasPct = 50;
      auditNote = `自动发现 ${inv.protocolName} 币种池`;
    }

    const okxDailyUsd =
      inv.tvl > 0 ? Number(((inv.tvl * (inv.bonusApyPct / 100)) / 365).toFixed(2)) : 0;

    const meta: OkxXLayerPoolMeta = {
      investmentId: inv.investmentId,
      name: inv.investmentName,
      tag: inv.tagName,
      poolAddress,
      detailPath: inv.detailPath,
      token0: t0.address,
      token1: t1.address,
      token0Symbol: sym0,
      token1Symbol: sym1,
      dec0,
      dec1,
      fee,
      tickSpacing,
      okxDailyUsd,
      tickWidthRule,
      majorSide,
      strategyGroup,
      recommendedBiasPct,
      weekendActivePct: isStablePair ? 100 : null,
      auditNote,
      protocolName: inv.protocolName,
      isStablePair,
    };

    const cacheKey = String(inv.investmentId || inv.detailPath || inv.investmentName);
    cache.discoveredPools[cacheKey] = meta;
    return meta;
  });

  for (const m of newlyResolved) {
    if (m) resolved.push(m);
  }
  return resolved;
}

function decodeProtocolFeeShare(feeProtocol: number): number {
  const f0 = feeProtocol & 0x0f;
  const f1 = (feeProtocol >> 4) & 0x0f;
  const p0 = f0 > 0 ? 1 / f0 : 0;
  const p1 = f1 > 0 ? 1 / f1 : 0;
  return (p0 + p1) / 2;
}

function decodeV4ProtocolFeeShare(protocolFee: number): number {
  if (!protocolFee) return 0;
  const f0 = protocolFee & 0xfff;
  const f1 = (protocolFee >> 12) & 0xfff;
  return (f0 + f1) / 2 / 1_000_000;
}

interface RawPoolRead {
  meta: OkxXLayerPoolMeta;
  isV4: boolean;
  ok: boolean;
  sqrtPriceX96: bigint;
  currentTick: number;
  feeProtocol: number;
  v4LpFee: number;
  liq: bigint;
  price0In1: number;
  bal0: number;
  bal1: number;
  effConc: number;
}

/** 批量 Multicall3 读取全部 V3 与 V4 池的 slot0 / liquidity / 双币余额。 */
async function readAllPoolsViaMulticall(poolsMeta: OkxXLayerPoolMeta[]): Promise<RawPoolRead[]> {
  const v3Pools = poolsMeta.filter((m) => m.protocolName !== "Uniswap V4");
  const v4Pools = poolsMeta.filter((m) => m.protocolName === "Uniswap V4");

  const CHUNK_POOLS = 17; // 17 * 4 = 68 sub-calls per Multicall3
  const v3Chunks: OkxXLayerPoolMeta[][] = [];
  for (let i = 0; i < v3Pools.length; i += CHUNK_POOLS) {
    v3Chunks.push(v3Pools.slice(i, i + CHUNK_POOLS));
  }

  const v3Promise = Promise.all(
    v3Chunks.map(async (chunk): Promise<RawPoolRead[]> => {
      const contracts: any[] = [];
      for (const meta of chunk) {
        const pool = meta.poolAddress as Address;
        const t0 = meta.token0 as Address;
        const t1 = meta.token1 as Address;
        contracts.push(
          { address: pool, abi: V3_POOL_ABI, functionName: "slot0" },
          { address: pool, abi: V3_POOL_ABI, functionName: "liquidity" },
          { address: t0, abi: ERC20_ABI, functionName: "balanceOf", args: [pool] },
          { address: t1, abi: ERC20_ABI, functionName: "balanceOf", args: [pool] }
        );
      }

      try {
        const mcRes = await xlayerClient.multicall({ contracts, allowFailure: true });
        return chunk.map((meta, idx) => {
          const rSlot0 = mcRes[idx * 4];
          const rLiq = mcRes[idx * 4 + 1];
          const rB0 = mcRes[idx * 4 + 2];
          const rB1 = mcRes[idx * 4 + 3];
          if (
            rSlot0?.status !== "success" ||
            rLiq?.status !== "success" ||
            rB0?.status !== "success" ||
            rB1?.status !== "success"
          ) {
            return {
              meta,
              isV4: false,
              ok: false,
              sqrtPriceX96: 0n,
              currentTick: 0,
              feeProtocol: 68,
              v4LpFee: 0,
              liq: 0n,
              price0In1: 0,
              bal0: 0,
              bal1: 0,
              effConc: 0,
            };
          }
          const slot0 = rSlot0.result as readonly [bigint, number, number, number, number, number, boolean];
          const liq = rLiq.result as bigint;
          const b0 = rB0.result as bigint;
          const b1 = rB1.result as bigint;
          const sqrtPriceX96 = slot0[0];
          const currentTick = Number(slot0[1]);
          const feeProtocol = Number(slot0[5]);
          const S = Number(sqrtPriceX96) / Number(Q96);
          const price0In1 = S * S * Math.pow(10, meta.dec0 - meta.dec1);
          const bal0 = Number(formatUnits(b0, meta.dec0));
          const bal1 = Number(formatUnits(b1, meta.dec1));
          const virtualFullRaw1 = 2 * Number(liq) * S;
          const actualPoolRaw1 = Number(b0) * S * S + Number(b1);
          const effConc = actualPoolRaw1 > 0 ? virtualFullRaw1 / actualPoolRaw1 : 0;
          return {
            meta,
            isV4: false,
            ok: true,
            sqrtPriceX96,
            currentTick,
            feeProtocol,
            v4LpFee: 0,
            liq,
            price0In1,
            bal0,
            bal1,
            effConc,
          };
        });
      } catch {
        return chunk.map((meta) => ({
          meta,
          isV4: false,
          ok: false,
          sqrtPriceX96: 0n,
          currentTick: 0,
          feeProtocol: 68,
          v4LpFee: 0,
          liq: 0n,
          price0In1: 0,
          bal0: 0,
          bal1: 0,
          effConc: 0,
        }));
      }
    })
  );

  const v4Promise: Promise<RawPoolRead[]> = v4Pools.length
    ? (async () => {
        const contracts: any[] = [];
        for (const meta of v4Pools) {
          const poolId = meta.poolAddress as `0x${string}`;
          contracts.push(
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
            }
          );
        }
        try {
          const mcRes = await xlayerClient.multicall({ contracts, allowFailure: true });
          return v4Pools.map((meta, idx) => {
            const rSlot0 = mcRes[idx * 2];
            const rLiq = mcRes[idx * 2 + 1];
            if (rSlot0?.status !== "success" || rLiq?.status !== "success") {
              return {
                meta,
                isV4: true,
                ok: false,
                sqrtPriceX96: 0n,
                currentTick: 0,
                feeProtocol: 0,
                v4LpFee: 0,
                liq: 0n,
                price0In1: 0,
                bal0: 0,
                bal1: 0,
                effConc: 0,
              };
            }
            const slot0 = rSlot0.result as readonly [bigint, number, number, number];
            const liq = rLiq.result as bigint;
            const sqrtPriceX96 = slot0[0];
            const currentTick = Number(slot0[1]);
            const feeProtocol = Number(slot0[2]);
            const v4LpFee = Number(slot0[3]);
            const S = Number(sqrtPriceX96) / Number(Q96);
            const price0In1 = S * S * Math.pow(10, meta.dec0 - meta.dec1);
            return {
              meta,
              isV4: true,
              ok: true,
              sqrtPriceX96,
              currentTick,
              feeProtocol,
              v4LpFee,
              liq,
              price0In1,
              bal0: 0,
              bal1: 0,
              effConc: 0, // computed in snapshot assembly using remote TVL
            };
          });
        } catch {
          return v4Pools.map((meta) => ({
            meta,
            isV4: true,
            ok: false,
            sqrtPriceX96: 0n,
            currentTick: 0,
            feeProtocol: 0,
            v4LpFee: 0,
            liq: 0n,
            price0In1: 0,
            bal0: 0,
            bal1: 0,
            effConc: 0,
          }));
        }
      })()
    : Promise.resolve([]);

  const [v3Results, v4Results] = await Promise.all([v3Promise, v4Promise]);
  const out: RawPoolRead[] = [];
  for (const list of v3Results) out.push(...list);
  out.push(...v4Results);
  return out;
}

/** 实时拉取全部 OKX X-Liquidity V3/V4 池的链上数据、30日真实波动率、财报/除息日历、稳定币V4审计、跨资产护栏与动态本金推荐评分。 */
export async function fetchOkxXLayerPoolsSnapshot(opts?: {
  force?: boolean;
  forceRefresh?: boolean;
  capitalUsd?: number;
}): Promise<OkxPoolsSnapshotResponse> {
  const cache = getCache();
  const now = Date.now();
  const force = Boolean(opts?.force || opts?.forceRefresh);
  const capitalUsd = Math.max(100, Math.round(Number(opts?.capitalUsd) || 2000));

  if (!force && cache.snapshot && now - cache.fetchedAt < CACHE_TTL_MS) {
    if (cache.snapshot.capitalUsd === capitalUsd) {
      return cache.snapshot;
    }
    // 缓存有效但用户本金不同：0ms 重算动态稀释与 V4 稳定币 1/5/10-Tick APR，不重打链上 RPC
    return repriceSnapshotForCapital(cache.snapshot, capitalUsd);
  }
  // Singleflight：并发请求复用同一个进行中的 Promise，避免对 VPS 与外部 API 造成重复突刺
  if (!force && cache.inflight) {
    const baseSnap = await cache.inflight;
    return baseSnap.capitalUsd === capitalUsd
      ? baseSnap
      : repriceSnapshotForCapital(baseSnap, capitalUsd);
  }

  const run = (async (): Promise<OkxPoolsSnapshotResponse> => {
    const uniqueStockTickers = Array.from(
      new Set(Object.values(RWA_YAHOO_TICKERS).map((x) => x.ticker))
    );
    const [
      crypto1h,
      cryptoAdr,
      okxRemote,
      yfLive,
      yfVol30d,
      stockCalMap,
    ] = await Promise.all([
      fetchCrypto1hPulses(force),
      fetchCrypto7dAdr(),
      fetchOkxEventMetrics(force),
      fetchRealStockQuotesAndMacro(force),
      fetchYahooVol30dMap(force),
      fetchStockCalendarMap(uniqueStockTickers).catch(() => ({} as Record<string, StockCalendarInfo>)),
    ]);

    const discoveredPools = await resolveDiscoveredPools(okxRemote.investments);
    const allPoolsMeta: OkxXLayerPoolMeta[] = [
      ...OKX_XLAYER_POOLS.map((m) => ({
        ...m,
        protocolName: okxRemote.byName[m.name]?.protocolName || m.protocolName || "Uniswap V3",
        isStablePair: m.isStablePair ?? false,
      })),
      ...discoveredPools,
    ];

    const v4StableMetas = allPoolsMeta.filter(
      (m) => m.protocolName === "Uniswap V4" && m.isStablePair && m.poolAddress.length === 66
    );

    const [multMap, geckoMap, rawReads, v4AuditEntries] = await Promise.all([
      fetchWrappedRwaMultipliers(allPoolsMeta),
      fetchGeckoTerminalXLayerPools(
        force,
        discoveredPools.map((p) => p.poolAddress)
      ),
      readAllPoolsViaMulticall(allPoolsMeta),
      Promise.all(
        v4StableMetas.map(async (m) => {
          const remote = okxRemote.byName[m.name];
          const liveDaily =
            remote && remote.tvl > 0
              ? Number(((remote.tvl * (remote.bonusApyPct / 100)) / 365).toFixed(2))
              : m.okxDailyUsd;
          const audit = await fetchV4StablePoolAudit({
            poolId: m.poolAddress as `0x${string}`,
            okxDailyUsd: liveDaily,
            capitalUsd,
            token0Symbol: m.token0Symbol,
            token1Symbol: m.token1Symbol,
          }).catch(() => null);
          return [m.poolAddress.toLowerCase(), audit] as const;
        })
      ),
    ]);
    const stableAuditMap: Record<string, V4StablePoolAudit | null> = Object.fromEntries(v4AuditEntries);

    const majorSpot: Record<string, number> = {
      USDG: 1,
      USDC: 1,
      USDT0: 1,
      BTC: crypto1h.BTC?.price || 60000,
      ETH: crypto1h.ETH?.price || 1650,
      SOL: crypto1h.SOL?.price || 120,
      OKB: crypto1h.OKB?.price || 80,
      PAXG: crypto1h.PAXG?.price || 3650,
    };

    const tokenPricesUsd: Record<string, number> = {
      "0x4ae46a509f6b1d9056937ba4500cb143933d2dc8": 1, // USDG
      "0xb6ceceab302e2e4948951ee7843fc24e92933061": 1, // USDC
      "0x779ded0c9e1022225f8e0630b35a9b54be713736": 1, // USDT0
      "0xb7c00000bcdeef966b20b3d884b98e64d2b06b4f": majorSpot.BTC, // xBTC
      "0xe7b000003a45145decf8a28fc755ad5ec5ea025a": majorSpot.ETH, // xETH
      "0x505000008de8748dbd4422ff4687a4fc9beba15b": majorSpot.SOL, // xSOL
    };

    for (let pass = 0; pass < 3; pass++) {
      for (const r of rawReads) {
        if (!r.ok || r.price0In1 <= 0) continue;
        const a0 = r.meta.token0;
        const a1 = r.meta.token1;
        if (tokenPricesUsd[a0] && !tokenPricesUsd[a1]) {
          tokenPricesUsd[a1] = tokenPricesUsd[a0] / r.price0In1;
        } else if (tokenPricesUsd[a1] && !tokenPricesUsd[a0]) {
          tokenPricesUsd[a0] = tokenPricesUsd[a1] * r.price0In1;
        }
      }
    }
    const wokbAddr = "0xe538905cf8410324e03a5a23c1c177a474d59b2b";
    if (!crypto1h.OKB?.price && tokenPricesUsd[wokbAddr]) {
      majorSpot.OKB = tokenPricesUsd[wokbAddr];
    }

    const marketSessions = computeMarketSessions(now);

    // 组装跨市场宏观脉搏（Crypto + Futures + HSI）
    const cryptoPulseList: MacroAssetPulse[] = [
      { key: "BTC", label: "BTC" },
      { key: "ETH", label: "ETH" },
      { key: "SOL", label: "SOL" },
      { key: "OKB", label: "OKB" },
      { key: "PAXG", label: "PAXG黄金" },
    ]
      .filter((x) => crypto1h[x.key]?.price)
      .map((x) => ({
        symbol: x.key,
        label: x.label,
        category: "CRYPTO" as const,
        price: crypto1h[x.key].price,
        chgPct: crypto1h[x.key].chg24hPct,
        amp24hPct: crypto1h[x.key].amp24hPct,
        sinceLastNightChgPct: crypto1h[x.key].sinceLastNightChgPct,
        sinceLastNightAmpPct: crypto1h[x.key].sinceLastNightAmpPct,
        adrPct: cryptoAdr[x.key] ?? null,
        extTime: null,
      }));

    const macroFuturesWithAdr: MacroAssetPulse[] = yfLive.macroFutures.map((mf) => ({
      ...mf,
      adrPct: yfVol30d[mf.symbol]?.adr5dPct ?? mf.adrPct,
    }));
    const macroPulse: MacroAssetPulse[] = [...cryptoPulseList, ...macroFuturesWithAdr];
    const upcomingMacroEvents = getUpcomingMacroEvents(168);
    const marketRegime = evaluateMarketRegime(macroPulse, upcomingMacroEvents);

    const futBySym: Record<string, MacroAssetPulse> = {};
    for (const m of macroFuturesWithAdr) futBySym[m.symbol] = m;
    const nqChg = futBySym["NQ=F"]?.chgPct ?? 0;
    const gcChg = futBySym["GC=F"]?.chgPct ?? 0;
    const siChg = futBySym["SI=F"]?.chgPct ?? 0;

    const realStockQuotes = yfLive.quotes;

    const resolveExternalQuote = (
      sym: string
    ): {
      regUsd: number;
      extUsd: number;
      ticker: string | null;
      yfTicker: string | null;
      cryptoKey: string | null;
      market: "US" | "HK" | "EU" | "ETF" | "CRYPTO" | null;
      session: StockQuoteSession | "24/7";
      quoteSource: StockQuoteSource | "crypto";
      isStale: boolean;
      extTime: string | null;
      chgPct: number | null;
    } | null => {
      if (sym === "USDG" || sym === "USDC" || sym === "USDT0") {
        return {
          regUsd: 1,
          extUsd: 1,
          ticker: null,
          yfTicker: null,
          cryptoKey: null,
          market: null,
          session: "24/7",
          quoteSource: "crypto",
          isStale: false,
          extTime: null,
          chgPct: 0,
        };
      }
      if (sym === "xBTC") {
        return {
          regUsd: majorSpot.BTC,
          extUsd: majorSpot.BTC,
          ticker: "BTCUSDT",
          yfTicker: null,
          cryptoKey: "BTC",
          market: "CRYPTO",
          session: "24/7",
          quoteSource: "crypto",
          isStale: false,
          extTime: null,
          chgPct: crypto1h.BTC?.chg24hPct ?? null,
        };
      }
      if (sym === "xETH") {
        return {
          regUsd: majorSpot.ETH,
          extUsd: majorSpot.ETH,
          ticker: "ETHUSDT",
          yfTicker: null,
          cryptoKey: "ETH",
          market: "CRYPTO",
          session: "24/7",
          quoteSource: "crypto",
          isStale: false,
          extTime: null,
          chgPct: crypto1h.ETH?.chg24hPct ?? null,
        };
      }
      if (sym === "xSOL") {
        return {
          regUsd: majorSpot.SOL,
          extUsd: majorSpot.SOL,
          ticker: "SOLUSDT",
          yfTicker: null,
          cryptoKey: "SOL",
          market: "CRYPTO",
          session: "24/7",
          quoteSource: "crypto",
          isStale: false,
          extTime: null,
          chgPct: crypto1h.SOL?.chg24hPct ?? null,
        };
      }
      if (sym === "WOKB" || sym === "OKB") {
        return {
          regUsd: majorSpot.OKB,
          extUsd: majorSpot.OKB,
          ticker: "OKBUSDT",
          yfTicker: null,
          cryptoKey: "OKB",
          market: "CRYPTO",
          session: "24/7",
          quoteSource: "crypto",
          isStale: false,
          extTime: null,
          chgPct: crypto1h.OKB?.chg24hPct ?? null,
        };
      }
      const baseKey = cleanRwaBaseKey(sym);
      if (baseKey === "PAXG") {
        return {
          regUsd: majorSpot.PAXG,
          extUsd: majorSpot.PAXG,
          ticker: "PAXGUSDT",
          yfTicker: "GC=F",
          cryptoKey: "PAXG",
          market: "CRYPTO",
          session: "24/7",
          quoteSource: "crypto",
          isStale: false,
          extTime: null,
          chgPct: crypto1h.PAXG?.chg24hPct ?? null,
        };
      }
      const q = realStockQuotes[baseKey];
      if (!q) return null;
      return {
        regUsd: q.regUsd,
        extUsd: q.extUsd,
        ticker: q.ticker,
        yfTicker: q.ticker,
        cryptoKey: null,
        market: q.market,
        session: q.session,
        quoteSource: q.quoteSource,
        isStale: q.isStale,
        extTime: q.extTime,
        chgPct: q.chgPct,
      };
    };

    const updatedAt = new Date(now).toISOString();
    let realQuotesCount = 0;

    const pools: OkxLivePoolMetrics[] = rawReads.map((r) => {
      const m = r.meta;
      const p0 = tokenPricesUsd[m.token0] || 0;
      const p1 = tokenPricesUsd[m.token1] || 0;
      const onchainTvlUsd = r.bal0 * p0 + r.bal1 * p1;
      const remote = okxRemote.byName[m.name];
      const tvl = remote?.tvl && remote.tvl > 0 ? remote.tvl : onchainTvlUsd;
      const baseApyPct = remote?.baseApyPct ?? 0;
      const bonusApyPct =
        remote?.bonusApyPct ?? (tvl > 0 ? Math.min(100, ((m.okxDailyUsd * 365) / tvl) * 100) : 0);
      const totalApyPct = remote?.totalApyPct ?? baseApyPct + bonusApyPct;
      // 动态反推当前周期 OKX 单池真实日补贴预算（tvl * bonusApy / 365），换期/调预算时 3 分钟自动同步
      const liveOkxDailyUsd =
        remote && remote.tvl > 0
          ? Number(((remote.tvl * (remote.bonusApyPct / 100)) / 365).toFixed(2))
          : m.okxDailyUsd;

      let effConc = r.effConc;
      if (r.isV4 && r.ok && tvl > 0 && r.liq > 0n) {
        const S = Number(r.sqrtPriceX96) / Number(Q96);
        const virtualFullUsd = ((2 * Number(r.liq) * S) / Math.pow(10, m.dec1)) * (p1 || 1);
        effConc = virtualFullUsd / tvl;
      }

      const depth8pctUsd = tvl > 0 && effConc > 0 ? tvl * (effConc / CONC_8PCT) : 0;
      const poolDailyLpFeeUsd = ((baseApyPct / 100) * tvl) / 365;
      const protocolFeeShare = r.isV4
        ? decodeV4ProtocolFeeShare(r.feeProtocol)
        : decodeProtocolFeeShare(r.feeProtocol);

      // GeckoTerminal 真实 24h/6h 成交量与净费
      const gt = geckoMap[m.poolAddress.toLowerCase()];
      const vol24hUsd = gt ? gt.vol24hUsd : null;
      const vol6hUsd = gt ? gt.vol6hUsd : null;
      const poolChg24hPct = gt ? gt.chg24hPct : null;
      const poolChg6hPct = gt ? gt.chg6hPct : null;
      const effectiveFeePips = r.isV4 && r.v4LpFee > 0 ? r.v4LpFee : m.fee || 500;
      const feeRate = effectiveFeePips / 1_000_000;
      const realDailyLpFeeUsd =
        vol24hUsd !== null ? Number((vol24hUsd * feeRate * (1 - protocolFeeShare)).toFixed(2)) : null;
      // 仅当 24h 真实全池日费 < $10 且 7d 标称 > max(4x, $25) 时才判定为「7d虚高/已缩量」，避免周日美股休市误伤 NVDA 等高活跃大池
      const isVolumeInflated7d =
        realDailyLpFeeUsd !== null &&
        realDailyLpFeeUsd < 10 &&
        poolDailyLpFeeUsd > Math.max(realDailyLpFeeUsd * 4, 25);

      const displayInverted = m.majorSide === "token0";
      const displayPrice =
        r.price0In1 > 0 ? (displayInverted ? 1 / r.price0In1 : r.price0In1) : 0;
      const displayBaseAddr = displayInverted ? m.token1 : m.token0;
      const displayQuoteAddr = displayInverted ? m.token0 : m.token1;
      const displayBaseSymbol = displayInverted ? m.token1Symbol : m.token0Symbol;
      const displayQuoteSymbol = displayInverted ? m.token0Symbol : m.token1Symbol;

      const baseMult = multMap[displayBaseAddr] ?? 1;
      const quoteMult = multMap[displayQuoteAddr] ?? 1;
      const wrapMultiplier = quoteMult > 0 ? baseMult / quoteMult : 1;
      const unwrappedDexPrice = wrapMultiplier > 0 ? displayPrice / wrapMultiplier : displayPrice;

      let realStockTicker: string | null = null;
      let realMarket: "US" | "HK" | "EU" | "ETF" | "CRYPTO" | null = null;
      let realRegularPrice: number | null = null;
      let realExtPrice: number | null = null;
      let realExtSession: StockQuoteSession | "24/7" | null = null;
      let realQuoteSource: StockQuoteSource | "crypto" | null = null;
      let realQuoteStale = false;
      let realExtTime: string | null = null;
      let spreadVsRegularPct: number | null = null;
      let spreadVsExtPct: number | null = null;

      const bq = resolveExternalQuote(displayBaseSymbol);
      const qq = resolveExternalQuote(displayQuoteSymbol);

      if (unwrappedDexPrice > 0 && bq && qq && qq.regUsd > 0 && qq.extUsd > 0 && bq.ticker) {
        realStockTicker = qq.ticker ? `${bq.ticker}/${qq.ticker}` : bq.ticker;
        realMarket = bq.market;
        realRegularPrice = bq.regUsd / qq.regUsd;
        realExtPrice = bq.extUsd / qq.extUsd;
        realExtSession = bq.session !== "24/7" ? bq.session : qq.session;
        realQuoteSource = bq.quoteSource !== "crypto" ? bq.quoteSource : qq.quoteSource;
        realQuoteStale = !!(bq.isStale || qq.isStale);
        realExtTime = bq.extTime || qq.extTime;
        spreadVsRegularPct = Number(
          (((unwrappedDexPrice - realRegularPrice) / realRegularPrice) * 100).toFixed(2)
        );
        spreadVsExtPct = Number(
          (((unwrappedDexPrice - realExtPrice) / realExtPrice) * 100).toFixed(2)
        );
        realQuotesCount++;
      }

      // 计算底层涨跌幅 & 30 日真实波动率（含配对级比价、黄金 GC=F 30 日序列、纯币 24h+7d 振幅）
      let underlyingChgPct: number | null = bq?.chgPct ?? null;
      let pair24hAmpPct: number | null = null;
      let pairAdrPct: number | null = m.isStablePair ? 0.03 : null;
      let underlyingMaxAmp5dPct: number | null = null;
      let annVol30dPct: number | null = m.isStablePair ? 0.3 : null;
      let adr30dPct: number | null = m.isStablePair ? 0.03 : null;
      let span30dPct: number | null = m.isStablePair ? 0.25 : null;
      let maxDayRet30dPct: number | null = m.isStablePair ? 0.1 : null;
      let ret5dPct: number | null = m.isStablePair ? 0 : null;
      let ret30dPct: number | null = m.isStablePair ? 0 : null;

      const isQuoteStable = qq && !qq.ticker;
      if (!m.isStablePair) {
        if (bq && isQuoteStable) {
          if (bq.yfTicker && yfVol30d[bq.yfTicker]) {
            const v30 = yfVol30d[bq.yfTicker];
            pairAdrPct = v30.adr5dPct ?? v30.adr30dPct;
            underlyingMaxAmp5dPct = v30.maxAmp5dPct;
            annVol30dPct = v30.annVol30dPct;
            adr30dPct = v30.adr30dPct;
            span30dPct = v30.span30dPct;
            maxDayRet30dPct = v30.maxDayRet30dPct;
            ret5dPct = v30.ret5dPct;
            ret30dPct = v30.ret30dPct;
            if (bq.cryptoKey) {
              pair24hAmpPct = crypto1h[bq.cryptoKey]?.amp24hPct ?? null;
            }
          } else if (bq.cryptoKey) {
            pair24hAmpPct = crypto1h[bq.cryptoKey]?.amp24hPct ?? null;
            const adr7 = cryptoAdr[bq.cryptoKey] ?? null;
            if (pair24hAmpPct !== null && adr7 !== null) {
              pairAdrPct = Number((0.45 * pair24hAmpPct + 0.55 * adr7).toFixed(2));
            } else {
              pairAdrPct = adr7 ?? pair24hAmpPct;
            }
            adr30dPct = pairAdrPct;
            if (pairAdrPct !== null) {
              // 7×24 加密按 Parkinson 估算年化波动
              annVol30dPct = Number(((pairAdrPct / 1.665) * Math.sqrt(365)).toFixed(1));
            }
          }
        } else if (bq && qq) {
          const aHist = bq.yfTicker ? yfVol30d[bq.yfTicker] : undefined;
          const bHist = qq.yfTicker ? yfVol30d[qq.yfTicker] : undefined;
          if (aHist && bHist) {
            const ratioStats = computePairRatioVol30d(aHist, bHist);
            pairAdrPct = ratioStats.ratioAdr5dPct;
            underlyingMaxAmp5dPct = ratioStats.ratioMax5dPct;
            annVol30dPct = ratioStats.ratioAnnVol30dPct;
            adr30dPct = ratioStats.ratioAdr5dPct;
            span30dPct = ratioStats.ratioSpan30dPct;
            maxDayRet30dPct = ratioStats.ratioMaxDayRet30dPct;
            ret5dPct = ratioStats.ratioRet5dPct;
            ret30dPct = ratioStats.ratioRet30dPct;
          } else {
            const adrA =
              (bq.yfTicker ? yfVol30d[bq.yfTicker]?.adr5dPct : null) ??
              (bq.cryptoKey ? cryptoAdr[bq.cryptoKey] : null) ??
              0;
            const adrB =
              (qq.yfTicker ? yfVol30d[qq.yfTicker]?.adr5dPct : null) ??
              (qq.cryptoKey ? cryptoAdr[qq.cryptoKey] : null) ??
              0;
            if (adrA > 0 && adrB > 0) {
              pairAdrPct = Number(
                Math.sqrt(Math.max(1, adrA * adrA + adrB * adrB - 0.9 * adrA * adrB)).toFixed(2)
              );
              adr30dPct = pairAdrPct;
              underlyingMaxAmp5dPct = bq.yfTicker ? yfVol30d[bq.yfTicker]?.maxAmp5dPct ?? null : null;
              annVol30dPct = bq.yfTicker ? yfVol30d[bq.yfTicker]?.annVol30dPct ?? null : null;
              span30dPct = bq.yfTicker ? yfVol30d[bq.yfTicker]?.span30dPct ?? null : null;
            }
          }
          if (bq.chgPct !== null && qq.chgPct !== null) {
            underlyingChgPct = Number((bq.chgPct - qq.chgPct).toFixed(2));
          }
        }
      }

      // 确定池子对应的主交易时段（两腿只要有一腿是美/港/欧股，就取对应股票时段）
      const marketKey: "US" | "HK" | "EU" | "CRYPTO" =
        realMarket === "HK"
          ? "HK"
          : realMarket === "EU"
            ? "EU"
            : realMarket === "US" || realMarket === "ETF"
              ? "US"
              : "CRYPTO";
      const sessionInfo = marketSessions[marketKey];

      // 8.33% 区间安全倍数 & 年化 Milionis LVR IL 磨损估算（股市按 252 交易日、币圈按 365 天，含震荡回归系数 0.65）
      const rangeSafetyRatio =
        !m.isStablePair && pairAdrPct && pairAdrPct > 0
          ? Number((8.33 / pairAdrPct).toFixed(2))
          : null;
      const tradingDaysPerYear = marketKey === "CRYPTO" ? 365 : 252;
      const estLvrDragAprPct = m.isStablePair
        ? 0
        : pairAdrPct && pairAdrPct > 0
          ? Number(
              Math.min(
                350,
                (Math.pow(pairAdrPct / 166.5, 2) / 8) *
                  CONC_8PCT *
                  tradingDaysPerYear *
                  0.65 *
                  100
              ).toFixed(1)
            )
          : null;

      // 1) 真稳健 / 伪稳健 / 高波动 30 日诊断（PAXGy 归入非加密商品口径以准确识别“伪稳健”）
      const steadinessMarket: "US" | "HK" | "EU" | "CRYPTO" =
        bq?.yfTicker === "GC=F" ? "US" : marketKey;
      const steadiness = assessPoolSteadiness({
        isStablePair: m.isStablePair,
        market: steadinessMarket,
        annVol30dPct,
        adr30dPct,
        span30dPct,
        maxDayRet30dPct,
        ret5dPct,
        spreadPct: spreadVsExtPct ?? spreadVsRegularPct,
        depth8pctUsd,
      });

      // 2) 个股财报日 & 除息日日历
      const calendar: StockCalendarInfo | null =
        bq?.yfTicker && stockCalMap[bq.yfTicker] ? stockCalMap[bq.yfTicker] : null;

      // 3) V4 稳定币专项审计（如有）
      const stableV4Audit = stableAuditMap[m.poolAddress.toLowerCase()] ?? null;

      // 构建动态风控与机会标签
      const riskFlags: PoolRiskFlag[] = [];
      let futuresGapDanger = false;

      if (m.name === "PAXGy-SLVx" && Math.abs(siChg - gcChg) >= 0.7) {
        futuresGapDanger = true;
        riskFlags.push({
          level: "danger",
          text: `白银/黄金期货背离 ${siChg >= 0 ? "+" : ""}${siChg.toFixed(1)}% vs ${gcChg >= 0 ? "+" : ""}${gcChg.toFixed(1)}%`,
        });
      }
      if (isVolumeInflated7d) {
        riskFlags.push({ level: "danger", text: "7d虚高/24h已缩量" });
      } else if (vol24hUsd !== null && vol24hUsd < 500 && m.tag === "RWA") {
        riskFlags.push({ level: "warn", text: "24h极低成交" });
      }
      if (spreadVsExtPct !== null) {
        if (spreadVsExtPct >= 1.5) {
          riskFlags.push({ level: "danger", text: `链上溢价 +${spreadVsExtPct.toFixed(1)}%` });
        } else if (spreadVsExtPct <= -1.5) {
          riskFlags.push({ level: "warn", text: `链上折价 ${spreadVsExtPct.toFixed(1)}%` });
        }
      }

      // 30 日稳健度标签 + 财报/除息标签
      for (const sf of steadiness.flags) {
        riskFlags.push({ level: sf.level, text: sf.text });
      }
      if (calendar?.badge) {
        riskFlags.push({ level: calendar.level, text: calendar.badge });
      }

      // 跨资产宏观护栏标签
      const isVolatileCryptoPool =
        !m.isStablePair && (marketKey === "CRYPTO" && bq?.yfTicker !== "GC=F");
      if (marketRegime.blockNewCryptoLp && isVolatileCryptoPool) {
        riskFlags.push({
          level: "danger",
          text:
            marketRegime.regime === "CRYPTO_ISOLATED_CRASH"
              ? "加密危机·暂缓开仓"
              : "宏观高压·慎开币池",
        });
      } else if (
        marketRegime.regime === "CRYPTO_ISOLATED_CRASH" &&
        marketRegime.rwaDecoupledSafe &&
        steadiness.tier === "ROCK_SOLID"
      ) {
        riskFlags.push({ level: "ok", text: "与加密解耦·避险首选" });
      }

      if (sessionInfo.state === "CLOSED_SAFE" && marketKey !== "CRYPTO") {
        if (spreadVsExtPct === null || Math.abs(spreadVsExtPct) < 0.8) {
          riskFlags.push({ level: "ok", text: sessionInfo.label });
        }
      } else if (sessionInfo.state === "PRE_OPEN_RISK") {
        if (marketKey === "US" && Math.abs(nqChg) >= 0.8) {
          riskFlags.push({
            level: "warn",
            text: `盘前+纳指期货${nqChg >= 0 ? "+" : ""}${nqChg.toFixed(1)}%`,
          });
        } else {
          riskFlags.push({ level: "warn", text: sessionInfo.label });
        }
      }

      if (m.isStablePair) {
        if (stableV4Audit && stableV4Audit.riskFlags.length > 0) {
          for (const rf of stableV4Audit.riskFlags) {
            riskFlags.push({ level: rf.level, text: rf.text });
          }
        } else {
          riskFlags.push({ level: "ok", text: "稳定币窄区间" });
        }
      } else if (pairAdrPct !== null && pairAdrPct >= 6.5 && steadiness.tier !== "HIGH_VOL") {
        riskFlags.push({ level: "warn", text: `高波动 ADR ${pairAdrPct.toFixed(1)}%` });
      }
      if (!m.isStablePair && depth8pctUsd < 5000) {
        riskFlags.push({ level: "warn", text: "超浅池(仅小仓)" });
      }
      if (!m.isStablePair && effConc > 100) {
        riskFlags.push({ level: "danger", text: `极度内卷 ${Math.round(effConc)}x` });
      }

      // 推荐资金：按 20%~25% 自我稀释上限测算
      const refDepthUsd = m.isStablePair
        ? stableV4Audit
          ? stableV4Audit.depth1bpUsd * 10
          : depth8pctUsd * (CONC_8PCT / 40002.5)
        : depth8pctUsd;
      const recMaxUsd =
        refDepthUsd > 0
          ? Math.max(500, Math.min(15000, Math.round((refDepthUsd * 0.25) / 100) * 100))
          : 1000;
      const recMinUsd = Math.min(recMaxUsd, refDepthUsd < 10000 ? 500 : 1000);

      // 按当前用户输入本金计算动态稀释（OKX 补贴实测不封顶）
      const effDailyLp = realDailyLpFeeUsd !== null ? realDailyLpFeeUsd : poolDailyLpFeeUsd;
      const biasIlFactor = m.majorSide !== "none" && m.recommendedBiasPct >= 88 ? 0.5 : 1.0;
      const dynamicCapitalApr = computeDynamicCapitalApr({
        capitalUsd,
        refDepthUsd,
        dailyLpFeeUsd: effDailyLp,
        dailyOkxUsd: liveOkxDailyUsd,
        estLvrDragAprPct: estLvrDragAprPct ?? 50,
        biasIlFactor,
        isStablePair: m.isStablePair,
      });

      if (!m.isStablePair && dynamicCapitalApr.capacityStatus === "OVERSIZED") {
        riskFlags.push({
          level: "warn",
          text: `本金稀释过重 (${dynamicCapitalApr.dilutionPct.toFixed(0)}%)`,
        });
      }

      // 综合实战评分 (0~100)：联动动态本金净收益(不封顶) + 30日真稳健 + 财报/除息 + 跨资产护栏 + V4稳定币真实审计
      let liveScore: number;
      if (m.isStablePair && stableV4Audit) {
        liveScore = stableV4Audit.realisticScore;
      } else {
        let score = 0;
        // 1) 动态本金真实净 APR 分 (0~40)
        score += Math.max(0, Math.min(40, (dynamicCapitalApr.netAprPct + 25) * 0.26));
        // 2) 波动安全 + 30 日真/伪稳健修正 (0~22 + steadiness.scoreDelta)
        if (m.isStablePair) {
          score += 22;
        } else if (rangeSafetyRatio !== null) {
          score += Math.max(0, Math.min(22, (rangeSafetyRatio - 0.8) * 8.5));
        } else {
          score += 10;
        }
        score += steadiness.scoreDelta;
        // 3) 折溢价贴合 + 交易时段分 (0~15)
        const absSpread = spreadVsExtPct !== null ? Math.abs(spreadVsExtPct) : 0.3;
        score += Math.max(0, 10 - absSpread * 5);
        if (sessionInfo.state === "CLOSED_SAFE" && marketKey !== "CRYPTO" && absSpread < 0.8) {
          score += 5;
        } else if (marketKey === "CRYPTO") {
          score += 2;
        }
        // 4) OKX 激励厚度 & 可容纳深度分 (0~18)
        score += Math.min(10, (dynamicCapitalApr.okxBonusAprPct / 120) * 10);
        score += Math.max(0, Math.min(8, (Math.log10(Math.max(1000, refDepthUsd)) - 3.3) * 4));

        // 5) 个股财报 / 除息事件调节
        if (calendar?.level === "danger") score -= 18;
        else if (calendar?.level === "warn") score -= 8;
        else if (calendar?.badge === "刚除息安全期") score += 3;

        // 6) 跨资产宏观护栏调节
        if (marketRegime.blockNewCryptoLp && isVolatileCryptoPool) {
          score -= 24;
        } else if (
          marketRegime.regime === "CRYPTO_ISOLATED_CRASH" &&
          marketRegime.rwaDecoupledSafe &&
          steadiness.tier === "ROCK_SOLID"
        ) {
          score += 5;
        } else if (marketRegime.regime === "MACRO_HIGH_RISK" && steadiness.tier === "HIGH_VOL") {
          score -= 8;
        }

        // 7) 本金自我稀释惩罚 & 硬扣分项
        if (dynamicCapitalApr.capacityStatus === "OVERSIZED") score -= 14;
        else if (dynamicCapitalApr.capacityStatus === "TIGHT") score -= 5;
        if (refDepthUsd < 2000) score -= 22;
        else if (refDepthUsd < 6000) score -= 10;
        if (isVolumeInflated7d) score -= 22;
        if (vol24hUsd !== null && vol24hUsd === 0) score -= 22;
        if (absSpread >= 2.0) score -= 18;
        if (futuresGapDanger) score -= 20;
        if (!m.isStablePair && effConc > 100) score -= 35;

        liveScore = Math.max(0, Math.min(100, Math.round(score)));
      }

      const liveVerdict: PoolVerdict =
        liveScore >= 72
          ? "强烈推荐"
          : liveScore >= 56
            ? "适合参与"
            : liveScore >= 40
              ? "观望择机"
              : "建议避开";

      return {
        ...m,
        okxDailyUsd: liveOkxDailyUsd,
        okxUrl: `${OKX_PRODUCT_URL_BASE}/${m.detailPath}`,
        currentTick: r.currentTick,
        sqrtPriceX96: r.sqrtPriceX96.toString(),
        price0In1: r.price0In1,
        price0Usd: p0,
        price1Usd: p1,
        displayInverted,
        displayPrice,
        wrapMultiplier: Number(wrapMultiplier.toFixed(6)),
        unwrappedDexPrice,
        displayBaseSymbol,
        displayQuoteSymbol,
        realStockTicker,
        realMarket,
        realRegularPrice,
        realExtPrice,
        realExtSession,
        realQuoteSource,
        realQuoteStale,
        realExtTime,
        spreadVsRegularPct,
        spreadVsExtPct,
        protocolFeeShare,
        bal0: r.bal0,
        bal1: r.bal1,
        onchainTvlUsd: Math.round(onchainTvlUsd),
        okxTvlUsd: Math.round(tvl),
        okxBaseApyPct: Number(baseApyPct.toFixed(2)),
        okxBonusApyPct: Number(bonusApyPct.toFixed(2)),
        okxTotalApyPct: Number(totalApyPct.toFixed(2)),
        activeLiquidity: r.liq.toString(),
        effConc: Number(effConc.toFixed(2)),
        depth8pctUsd: Math.round(depth8pctUsd),
        poolDailyLpFeeUsd: Number(poolDailyLpFeeUsd.toFixed(2)),
        vol24hUsd: vol24hUsd !== null ? Math.round(vol24hUsd) : null,
        vol6hUsd: vol6hUsd !== null ? Math.round(vol6hUsd) : null,
        poolChg24hPct,
        poolChg6hPct,
        realDailyLpFeeUsd,
        isVolumeInflated7d,
        underlyingChgPct,
        pair24hAmpPct,
        pairAdrPct,
        underlyingMaxAmp5dPct,
        annVol30dPct,
        adr30dPct,
        span30dPct,
        maxDayRet30dPct,
        ret5dPct,
        ret30dPct,
        steadiness,
        calendar,
        dynamicCapitalApr,
        stableV4Audit,
        rangeSafetyRatio,
        estLvrDragAprPct,
        marketSessionState: sessionInfo.state,
        marketSessionLabel: sessionInfo.label,
        riskFlags,
        liveScore,
        liveVerdict,
        recMinUsd,
        recMaxUsd,
        updatedAt,
      };
    });

    const snapshot: OkxPoolsSnapshotResponse = {
      updatedAt,
      phase6EndMs: OKX_PHASE6_END_MS,
      totalPools: pools.length,
      capitalUsd,
      okxSynced: okxRemote.ok,
      geckoSynced: Object.keys(geckoMap).length > 0,
      realQuotesCount,
      majorPricesUsd: majorSpot,
      tokenPricesUsd,
      macroPulse,
      marketSessions,
      marketRegime,
      upcomingMacroEvents,
      pools,
    };
    cache.snapshot = snapshot;
    cache.fetchedAt = Date.now();
    return snapshot;
  })();

  cache.inflight = run;
  try {
    return await run;
  } finally {
    if (cache.inflight === run) cache.inflight = null;
  }
}

/** 缓存命中但用户修改了投入本金时，毫秒级重算每个池子的动态稀释 APR 与 V4 稳定币 1/5/10-Tick 收益。 */
async function repriceSnapshotForCapital(
  base: OkxPoolsSnapshotResponse,
  capitalUsd: number
): Promise<OkxPoolsSnapshotResponse> {
  const pools = await Promise.all(
    base.pools.map(async (p) => {
      let stableV4Audit = p.stableV4Audit;
      if (p.protocolName === "Uniswap V4" && p.isStablePair && p.poolAddress.length === 66) {
        stableV4Audit = await fetchV4StablePoolAudit({
          poolId: p.poolAddress as `0x${string}`,
          okxDailyUsd: p.okxDailyUsd,
          capitalUsd,
          token0Symbol: p.token0Symbol,
          token1Symbol: p.token1Symbol,
        }).catch(() => p.stableV4Audit);
      }
      const refDepthUsd = p.isStablePair
        ? stableV4Audit
          ? stableV4Audit.depth1bpUsd * 10
          : p.depth8pctUsd * (CONC_8PCT / 40002.5)
        : p.depth8pctUsd;
      const effDailyLp = p.realDailyLpFeeUsd !== null ? p.realDailyLpFeeUsd : p.poolDailyLpFeeUsd;
      const biasIlFactor = p.majorSide !== "none" && p.recommendedBiasPct >= 88 ? 0.5 : 1.0;
      const dynamicCapitalApr = computeDynamicCapitalApr({
        capitalUsd,
        refDepthUsd,
        dailyLpFeeUsd: effDailyLp,
        dailyOkxUsd: p.okxDailyUsd,
        estLvrDragAprPct: p.estLvrDragAprPct ?? 50,
        biasIlFactor,
        isStablePair: p.isStablePair,
      });

      const oldCapPen =
        p.dynamicCapitalApr.capacityStatus === "OVERSIZED"
          ? 14
          : p.dynamicCapitalApr.capacityStatus === "TIGHT"
            ? 5
            : 0;
      const newCapPen =
        dynamicCapitalApr.capacityStatus === "OVERSIZED"
          ? 14
          : dynamicCapitalApr.capacityStatus === "TIGHT"
            ? 5
            : 0;
      const aprDelta =
        Math.max(0, Math.min(40, (dynamicCapitalApr.netAprPct + 25) * 0.26)) -
        Math.max(0, Math.min(40, (p.dynamicCapitalApr.netAprPct + 25) * 0.26));
      const liveScore =
        p.isStablePair && stableV4Audit
          ? stableV4Audit.realisticScore
          : Math.max(0, Math.min(100, Math.round(p.liveScore + aprDelta - (newCapPen - oldCapPen))));
      const liveVerdict: PoolVerdict =
        liveScore >= 72
          ? "强烈推荐"
          : liveScore >= 56
            ? "适合参与"
            : liveScore >= 40
              ? "观望择机"
              : "建议避开";

      const riskFlags = p.riskFlags.filter((f) => !f.text.startsWith("本金稀释过重"));
      if (!p.isStablePair && dynamicCapitalApr.capacityStatus === "OVERSIZED") {
        riskFlags.push({
          level: "warn",
          text: `本金稀释过重 (${dynamicCapitalApr.dilutionPct.toFixed(0)}%)`,
        });
      }

      return {
        ...p,
        dynamicCapitalApr,
        stableV4Audit,
        riskFlags,
        liveScore,
        liveVerdict,
      };
    })
  );

  return {
    ...base,
    capitalUsd,
    pools,
  };
}

// ==================== 多仓真实总收益台账引擎 ====================

export type OkxLedgerEntryType =
  | "deposit"
  | "withdraw"
  | "rwa_buy_cost"
  | "lp_fee_realized"
  | "okx_bonus";

export interface OkxLedgerEntry {
  id: number;
  walletAddress: string;
  entryType: OkxLedgerEntryType;
  amountUsd: number;
  poolName: string;
  tokenId: string;
  note: string;
  occurredAt: string;
  createdAt: string;
}

export function listOkxLedgerEntries(walletAddress: string): OkxLedgerEntry[] {
  const db = getDb();
  const w = walletAddress.trim().toLowerCase();
  const rows = db
    .prepare(
      `SELECT * FROM okx_xlayer_ledger_entries
       WHERE LOWER(wallet_address)=? OR wallet_address=''
       ORDER BY occurred_at DESC, id DESC`
    )
    .all(w) as any[];
  return rows.map((r) => ({
    id: r.id,
    walletAddress: r.wallet_address,
    entryType: r.entry_type as OkxLedgerEntryType,
    amountUsd: Number(r.amount_usd) || 0,
    poolName: r.pool_name || "",
    tokenId: r.token_id || "",
    note: r.note || "",
    occurredAt: r.occurred_at || "",
    createdAt: r.created_at || "",
  }));
}

export function addOkxLedgerEntry(input: {
  walletAddress: string;
  entryType: OkxLedgerEntryType;
  amountUsd: number;
  poolName?: string;
  tokenId?: string;
  note?: string;
  occurredAt?: string;
}): OkxLedgerEntry {
  const db = getDb();
  const w = input.walletAddress.trim().toLowerCase();
  const amt = Math.max(0, Number(input.amountUsd) || 0);
  const occurred = input.occurredAt?.trim() || new Date().toISOString().replace("T", " ").slice(0, 19);
  const res = db
    .prepare(
      `INSERT INTO okx_xlayer_ledger_entries
        (wallet_address, entry_type, amount_usd, pool_name, token_id, note, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      w,
      input.entryType,
      amt,
      (input.poolName || "").trim(),
      (input.tokenId || "").trim(),
      (input.note || "").trim(),
      occurred
    );
  const row = db
    .prepare("SELECT * FROM okx_xlayer_ledger_entries WHERE id=?")
    .get(Number(res.lastInsertRowid)) as any;
  return {
    id: row.id,
    walletAddress: row.wallet_address,
    entryType: row.entry_type,
    amountUsd: Number(row.amount_usd) || 0,
    poolName: row.pool_name || "",
    tokenId: row.token_id || "",
    note: row.note || "",
    occurredAt: row.occurred_at || "",
    createdAt: row.created_at || "",
  };
}

export function deleteOkxLedgerEntry(id: number): boolean {
  const db = getDb();
  const res = db.prepare("DELETE FROM okx_xlayer_ledger_entries WHERE id=?").run(id);
  return res.changes > 0;
}

export interface XLayerLivePosition {
  tokenId: string;
  poolAddress: string;
  poolName: string;
  okxUrl: string;
  token0: string;
  token1: string;
  token0Symbol: string;
  token1Symbol: string;
  fee: number;
  tickLower: number;
  tickUpper: number;
  tickWidth: number;
  bonusEligible: boolean;
  currentTick: number;
  inRange: boolean;
  marginLowerPct: number;
  marginUpperPct: number;
  liquidity: string;
  amount0: number;
  amount1: number;
  valueUsd: number;
  fees0: number;
  fees1: number;
  uncollectedFeesUsd: number;
  activeSharePct: number;
  estDailyLpFeeUsd: number;
  estDailyOkxBonusUsd: number;
}

export interface XLayerWalletAsset {
  address: string;
  symbol: string;
  isMajor: boolean;
  balance: number;
  priceUsd: number;
  valueUsd: number;
}

export interface OkxXLayerPortfolioPnl {
  walletAddress: string;
  updatedAt: string;
  activePositions: XLayerLivePosition[];
  closedTokenIds: { tokenId: string; poolName: string; tickLower: number; tickUpper: number }[];
  walletAssets: XLayerWalletAsset[];
  entries: OkxLedgerEntry[];
  summary: {
    /** 总入金（deposit + rwa_buy_cost） */
    totalDepositedUsd: number;
    /** 其中单列记录的买 RWA 成本 */
    totalRwaBuyCostUsd: number;
    /** 累计提现回笼（withdraw） */
    totalWithdrawnUsd: number;
    /** 净投入本金 = 总入金 - 累计提现回笼 */
    netCapitalInvestedUsd: number;
    /** 链上在池活跃 LP 双币当前价值 */
    activeLpHoldingsUsd: number;
    /** 钱包滞留资产价值（主流币 + 未入池/残余 RWA 币） */
    walletIdleHoldingsUsd: number;
    /** 其中滞留 RWA 币现值 */
    walletIdleRwaUsd: number;
    /** 当前链上总持仓价值（活跃 LP + 钱包滞留资产） */
    currentTotalHoldingsUsd: number;
    /** 无常损失 & 买 RWA 币价损益 = 当前总持仓 - 净投入本金 */
    ilAndRwaPnlUsd: number;
    /** 在池待领取净 LP 手续费 */
    uncollectedLpFeesUsd: number;
    /** 台账已记录的已领/平仓实收 LP 手续费 */
    realizedLpFeesUsd: number;
    /** 累计真实 LP 手续费总计 */
    totalLpFeesUsd: number;
    /** 累计 OKX 奖励金（USDG） */
    totalOkxBonusUsd: number;
    /** 最终真实净收益（U 本位） = 无常损失及买RWA损益 + 累计LP手续费 + 累计OKX补贴 */
    finalNetProfitUsd: number;
    /** 真实总收益率 (%) = 最终真实净收益 / 总入金 */
    finalRoiPct: number | null;
    /** 当前活跃仓位合计预估日产出（LP 费 + OKX 补贴） */
    estActiveDailyTotalUsd: number;
  };
}

/** 获取默认监控钱包地址（若用户未传参则取 wallets 表第一条启用钱包）。 */
export function resolveDefaultWalletAddress(): string {
  const db = getDb();
  const row = db
    .prepare("SELECT address FROM wallets WHERE enabled=1 ORDER BY id ASC LIMIT 1")
    .get() as { address?: string } | undefined;
  return row?.address || "";
}

/** 扫描钱包在 X Layer 上的所有 V3 仓位、滞留 RWA/主流币余额，结合台账汇总真实总收益。 */
export async function fetchOkxXLayerPortfolioPnl(
  rawWalletAddress?: string
): Promise<OkxXLayerPortfolioPnl> {
  const walletAddress = (rawWalletAddress || resolveDefaultWalletAddress()).trim();
  const snapshot = await fetchOkxXLayerPoolsSnapshot();
  const tokenPrices = snapshot.tokenPricesUsd;
  const poolByAddr = new Map(snapshot.pools.map((p) => [p.poolAddress.toLowerCase(), p]));
  const updatedAt = new Date().toISOString();

  if (!walletAddress || !/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    return {
      walletAddress: "",
      updatedAt,
      activePositions: [],
      closedTokenIds: [],
      walletAssets: [],
      entries: [],
      summary: {
        totalDepositedUsd: 0,
        totalRwaBuyCostUsd: 0,
        totalWithdrawnUsd: 0,
        netCapitalInvestedUsd: 0,
        activeLpHoldingsUsd: 0,
        walletIdleHoldingsUsd: 0,
        walletIdleRwaUsd: 0,
        currentTotalHoldingsUsd: 0,
        ilAndRwaPnlUsd: 0,
        uncollectedLpFeesUsd: 0,
        realizedLpFeesUsd: 0,
        totalLpFeesUsd: 0,
        totalOkxBonusUsd: 0,
        finalNetProfitUsd: 0,
        finalRoiPct: null,
        estActiveDailyTotalUsd: 0,
      },
    };
  }

  const wallet = walletAddress as Address;

  // 1. 枚举钱包在 X Layer Uniswap V3 NPM 下的全部 NFT 仓位
  let nftCount = 0;
  try {
    const bal = await xlayerClient.readContract({
      address: XLAYER_V3_NPM,
      abi: V3_NPM_ABI,
      functionName: "balanceOf",
      args: [wallet],
    });
    nftCount = Math.min(Number(bal), 60);
  } catch {}

  const tokenIds = await mapConcurrent(
    Array.from({ length: nftCount }, (_, i) => i),
    8,
    async (idx) => {
      try {
        return await xlayerClient.readContract({
          address: XLAYER_V3_NPM,
          abi: V3_NPM_ABI,
          functionName: "tokenOfOwnerByIndex",
          args: [wallet, BigInt(idx)],
        });
      } catch {
        return null;
      }
    }
  );

  const validIds = tokenIds.filter((x): x is bigint => x !== null);
  const activePositions: XLayerLivePosition[] = [];
  const closedTokenIds: { tokenId: string; poolName: string; tickLower: number; tickUpper: number }[] = [];

  await mapConcurrent(validIds, 6, async (tid) => {
    try {
      const pos = await xlayerClient.readContract({
        address: XLAYER_V3_NPM,
        abi: V3_NPM_ABI,
        functionName: "positions",
        args: [tid],
      });
      const token0 = pos[2].toLowerCase();
      const token1 = pos[3].toLowerCase();
      const fee = Number(pos[4]);
      const tickLower = Number(pos[5]);
      const tickUpper = Number(pos[6]);
      const liquidity = pos[7];
      const fgLast0 = pos[8];
      const fgLast1 = pos[9];
      const owed0 = pos[10];
      const owed1 = pos[11];

      const poolAddr = (
        await xlayerClient.readContract({
          address: XLAYER_V3_FACTORY,
          abi: V3_FACTORY_ABI,
          functionName: "getPool",
          args: [pos[2], pos[3], fee],
        })
      ).toLowerCase();

      const matched = poolByAddr.get(poolAddr);
      const poolName = matched?.name || `${token0.slice(0, 6)}-${token1.slice(0, 6)}`;

      if (liquidity === 0n && owed0 === 0n && owed1 === 0n) {
        closedTokenIds.push({ tokenId: tid.toString(), poolName, tickLower, tickUpper });
        return;
      }

      const [slot0, poolLiq, fg0, fg1, lowerInfo, upperInfo] = await Promise.all([
        xlayerClient.readContract({ address: poolAddr as Address, abi: V3_POOL_ABI, functionName: "slot0" }),
        xlayerClient.readContract({ address: poolAddr as Address, abi: V3_POOL_ABI, functionName: "liquidity" }),
        xlayerClient.readContract({ address: poolAddr as Address, abi: V3_POOL_ABI, functionName: "feeGrowthGlobal0X128" }),
        xlayerClient.readContract({ address: poolAddr as Address, abi: V3_POOL_ABI, functionName: "feeGrowthGlobal1X128" }),
        xlayerClient.readContract({ address: poolAddr as Address, abi: V3_POOL_ABI, functionName: "ticks", args: [tickLower] }),
        xlayerClient.readContract({ address: poolAddr as Address, abi: V3_POOL_ABI, functionName: "ticks", args: [tickUpper] }),
      ]);

      const sqrtPriceX96 = slot0[0];
      const currentTick = Number(slot0[1]);
      const inRange = currentTick >= tickLower && currentTick < tickUpper;
      const dec0 = matched?.dec0 ?? 18;
      const dec1 = matched?.dec1 ?? 18;
      const sym0 = matched?.token0Symbol ?? "T0";
      const sym1 = matched?.token1Symbol ?? "T1";

      const { amount0: amt0Str, amount1: amt1Str } = getAmountsForLiquidity(
        sqrtPriceX96,
        tickToSqrtPriceX96(tickLower),
        tickToSqrtPriceX96(tickUpper),
        liquidity,
        dec0,
        dec1
      );
      const amount0 = Number(amt0Str) || 0;
      const amount1 = Number(amt1Str) || 0;

      const below0 = currentTick >= tickLower ? lowerInfo[2] : subMod256(fg0, lowerInfo[2]);
      const below1 = currentTick >= tickLower ? lowerInfo[3] : subMod256(fg1, lowerInfo[3]);
      const above0 = currentTick < tickUpper ? upperInfo[2] : subMod256(fg0, upperInfo[2]);
      const above1 = currentTick < tickUpper ? upperInfo[3] : subMod256(fg1, upperInfo[3]);
      const inside0 = subMod256(subMod256(fg0, below0), above0);
      const inside1 = subMod256(subMod256(fg1, below1), above1);
      const fees0Raw = owed0 + (subMod256(inside0, fgLast0) * liquidity) / Q128;
      const fees1Raw = owed1 + (subMod256(inside1, fgLast1) * liquidity) / Q128;
      const fees0 = Number(formatUnits(fees0Raw, dec0));
      const fees1 = Number(formatUnits(fees1Raw, dec1));

      const p0 = tokenPrices[token0] || 0;
      const p1 = tokenPrices[token1] || 0;
      const valueUsd = amount0 * p0 + amount1 * p1;
      const uncollectedFeesUsd = fees0 * p0 + fees1 * p1;

      const tickWidth = tickUpper - tickLower;
      const bonusEligible =
        !(tickLower === -887272 && tickUpper === 887272) &&
        tickWidth > (matched?.tickWidthRule ?? 750);
      const activeShare = inRange && poolLiq > 0n ? Number(liquidity) / Number(poolLiq) : 0;

      const marginLowerPct = (1 - Math.pow(1.0001, tickLower - currentTick)) * 100;
      const marginUpperPct = (Math.pow(1.0001, tickUpper - currentTick) - 1) * 100;

      const estDailyLpFeeUsd = matched ? matched.poolDailyLpFeeUsd * activeShare : 0;
      const estDailyOkxUncapped = matched && bonusEligible ? matched.okxDailyUsd * activeShare : 0;
      const estDailyOkxBonusUsd = valueUsd > 0 ? Math.min(estDailyOkxUncapped, (valueUsd * 1.0) / 365) : 0;

      activePositions.push({
        tokenId: tid.toString(),
        poolAddress: poolAddr,
        poolName,
        okxUrl: matched?.okxUrl || "https://web3.okx.com/zh-hans/boost/x-liquidity/event",
        token0,
        token1,
        token0Symbol: sym0,
        token1Symbol: sym1,
        fee,
        tickLower,
        tickUpper,
        tickWidth,
        bonusEligible,
        currentTick,
        inRange,
        marginLowerPct: Number(marginLowerPct.toFixed(2)),
        marginUpperPct: Number(marginUpperPct.toFixed(2)),
        liquidity: liquidity.toString(),
        amount0,
        amount1,
        valueUsd: Number(valueUsd.toFixed(2)),
        fees0,
        fees1,
        uncollectedFeesUsd: Number(uncollectedFeesUsd.toFixed(4)),
        activeSharePct: Number((activeShare * 100).toFixed(3)),
        estDailyLpFeeUsd: Number(estDailyLpFeeUsd.toFixed(2)),
        estDailyOkxBonusUsd: Number(estDailyOkxBonusUsd.toFixed(2)),
      });
    } catch {}
  });

  // 2. 扫描钱包在 X Layer 上持有的全部主流币 + RWA 代币（把买 RWA 残余/回笼币全部纳入总资产）
  const tokenMetaMap = new Map<string, { symbol: string; decimals: number; isMajor: boolean }>();
  for (const [addr, info] of Object.entries(XLAYER_MAJOR_TOKENS)) {
    tokenMetaMap.set(addr.toLowerCase(), { symbol: info.symbol, decimals: info.decimals, isMajor: true });
  }
  for (const p of snapshot.pools) {
    if (!tokenMetaMap.has(p.token0)) {
      tokenMetaMap.set(p.token0, { symbol: p.token0Symbol, decimals: p.dec0, isMajor: false });
    }
    if (!tokenMetaMap.has(p.token1)) {
      tokenMetaMap.set(p.token1, { symbol: p.token1Symbol, decimals: p.dec1, isMajor: false });
    }
  }

  const walletAssets: XLayerWalletAsset[] = [];
  // 原生 OKB
  try {
    const okbBal = await xlayerClient.getBalance({ address: wallet });
    const balNum = Number(formatUnits(okbBal, 18));
    const px = snapshot.majorPricesUsd.OKB || 0;
    if (balNum * px >= 0.5) {
      walletAssets.push({
        address: "0x0000000000000000000000000000000000000000",
        symbol: "OKB (Native)",
        isMajor: true,
        balance: balNum,
        priceUsd: px,
        valueUsd: Number((balNum * px).toFixed(2)),
      });
    }
  } catch {}

  const allTokenEntries = Array.from(tokenMetaMap.entries());
  await mapConcurrent(allTokenEntries, 12, async ([addr, info]) => {
    try {
      const raw = await xlayerClient.readContract({
        address: addr as Address,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [wallet],
      });
      if (raw === 0n) return;
      const bal = Number(formatUnits(raw, info.decimals));
      const px = tokenPrices[addr] || 0;
      const val = bal * px;
      if (val >= 0.5 || bal > 0.0001) {
        walletAssets.push({
          address: addr,
          symbol: info.symbol,
          isMajor: info.isMajor,
          balance: bal,
          priceUsd: px,
          valueUsd: Number(val.toFixed(2)),
        });
      }
    } catch {}
  });
  walletAssets.sort((a, b) => b.valueUsd - a.valueUsd);

  // 3. 结合 SQLite 台账计算最终真实总净赚
  const entries = listOkxLedgerEntries(walletAddress);
  let totalDepositOnly = 0;
  let totalRwaBuyCostUsd = 0;
  let totalWithdrawnUsd = 0;
  let realizedLpFeesUsd = 0;
  let totalOkxBonusUsd = 0;

  for (const e of entries) {
    if (e.entryType === "deposit") totalDepositOnly += e.amountUsd;
    else if (e.entryType === "rwa_buy_cost") totalRwaBuyCostUsd += e.amountUsd;
    else if (e.entryType === "withdraw") totalWithdrawnUsd += e.amountUsd;
    else if (e.entryType === "lp_fee_realized") realizedLpFeesUsd += e.amountUsd;
    else if (e.entryType === "okx_bonus") totalOkxBonusUsd += e.amountUsd;
  }

  const totalDepositedUsd = totalDepositOnly + totalRwaBuyCostUsd;
  const netCapitalInvestedUsd = totalDepositedUsd - totalWithdrawnUsd;
  const activeLpHoldingsUsd = activePositions.reduce((s, p) => s + p.valueUsd, 0);
  const uncollectedLpFeesUsd = activePositions.reduce((s, p) => s + p.uncollectedFeesUsd, 0);
  const walletIdleHoldingsUsd = walletAssets.reduce((s, a) => s + a.valueUsd, 0);
  const walletIdleRwaUsd = walletAssets
    .filter((a) => !a.isMajor)
    .reduce((s, a) => s + a.valueUsd, 0);
  const currentTotalHoldingsUsd = activeLpHoldingsUsd + walletIdleHoldingsUsd;

  // 若尚未填写任何入金台账，不虚构巨额正收益，将 IL 置 0 并提示用户登记转入本金
  const ilAndRwaPnlUsd =
    totalDepositedUsd > 0 ? currentTotalHoldingsUsd - netCapitalInvestedUsd : 0;
  const totalLpFeesUsd = uncollectedLpFeesUsd + realizedLpFeesUsd;
  const finalNetProfitUsd = ilAndRwaPnlUsd + totalLpFeesUsd + totalOkxBonusUsd;
  const finalRoiPct =
    totalDepositedUsd > 0 ? Number(((finalNetProfitUsd / totalDepositedUsd) * 100).toFixed(2)) : null;
  const estActiveDailyTotalUsd = activePositions.reduce(
    (s, p) => s + p.estDailyLpFeeUsd + p.estDailyOkxBonusUsd,
    0
  );

  return {
    walletAddress,
    updatedAt,
    activePositions,
    closedTokenIds,
    walletAssets,
    entries,
    summary: {
      totalDepositedUsd: Number(totalDepositedUsd.toFixed(2)),
      totalRwaBuyCostUsd: Number(totalRwaBuyCostUsd.toFixed(2)),
      totalWithdrawnUsd: Number(totalWithdrawnUsd.toFixed(2)),
      netCapitalInvestedUsd: Number(netCapitalInvestedUsd.toFixed(2)),
      activeLpHoldingsUsd: Number(activeLpHoldingsUsd.toFixed(2)),
      walletIdleHoldingsUsd: Number(walletIdleHoldingsUsd.toFixed(2)),
      walletIdleRwaUsd: Number(walletIdleRwaUsd.toFixed(2)),
      currentTotalHoldingsUsd: Number(currentTotalHoldingsUsd.toFixed(2)),
      ilAndRwaPnlUsd: Number(ilAndRwaPnlUsd.toFixed(2)),
      uncollectedLpFeesUsd: Number(uncollectedLpFeesUsd.toFixed(2)),
      realizedLpFeesUsd: Number(realizedLpFeesUsd.toFixed(2)),
      totalLpFeesUsd: Number(totalLpFeesUsd.toFixed(2)),
      totalOkxBonusUsd: Number(totalOkxBonusUsd.toFixed(2)),
      finalNetProfitUsd: Number(finalNetProfitUsd.toFixed(2)),
      finalRoiPct,
      estActiveDailyTotalUsd: Number(estActiveDailyTotalUsd.toFixed(2)),
    },
  };
}
