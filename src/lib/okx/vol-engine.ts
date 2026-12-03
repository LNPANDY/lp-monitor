import { RWA_YAHOO_TICKERS } from "./xlayer-catalog";

/** 30-day Yahoo Finance realized volatility & price span snapshot */
export interface HistVol30dEntry {
  ticker: string;
  daysCount: number;
  /** 5-day average intraday amplitude (H - L) / L * 100 */
  adr5dPct: number | null;
  /** 5-day max intraday amplitude (H - L) / L * 100 */
  maxAmp5dPct: number | null;
  /** 30-day average intraday amplitude (H - L) / L * 100 */
  adr30dPct: number | null;
  /** 30-day annualized close-to-close volatility: stdev(dailyRet) * sqrt(252) * 100 */
  annVol30dPct: number | null;
  /** Max |daily close-to-close return| in last 30d (%) */
  maxDayRet30dPct: number | null;
  /** (maxHigh30d - minLow30d) / minLow30d * 100 */
  span30dPct: number | null;
  /** 5-trading-day directional close return (%) */
  ret5dPct: number | null;
  /** 30-day directional close return (%) */
  ret30dPct: number | null;
  /** Closing prices keyed by YYYY-MM-DD */
  closesByDate: Record<string, number>;
}

export interface PairRatioVol30d {
  ratioAdr5dPct: number | null;
  ratioMax5dPct: number | null;
  ratioAnnVol30dPct: number | null;
  ratioSpan30dPct: number | null;
  ratioMaxDayRet30dPct: number | null;
  ratioRet5dPct: number | null;
  ratioRet30dPct: number | null;
}

export type SteadinessTier =
  | "STABLE"
  | "ROCK_SOLID"
  | "STEADY"
  | "PSEUDO_STEADY"
  | "HIGH_VOL";

export interface SteadinessFlag {
  level: "ok" | "warn" | "danger";
  text: string;
}

export interface SteadinessAssessment {
  tier: SteadinessTier;
  label: string;
  reason: string;
  scoreDelta: number;
  flags: SteadinessFlag[];
}

export type CapacityStatus = "COMFORTABLE" | "TIGHT" | "OVERSIZED";

export interface DynamicCapitalApr {
  capitalUsd: number;
  share: number;
  /** User's share of pool active depth: capitalUsd / (refDepthUsd + capitalUsd) * 100 */
  dilutionPct: number;
  lpFeeAprPct: number;
  /** Uncapped OKX bonus APR (live payouts empirically exceeded 100%) */
  okxBonusAprPct: number;
  grossAprPct: number;
  estIlDragAprPct: number;
  netAprPct: number;
  dailyTotalUsd: number;
  capacityStatus: CapacityStatus;
  dilutionWarning: string | null;
}

const VOL30D_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const YAHOO_HOSTS = [
  "https://query1.finance.yahoo.com",
  "https://query2.finance.yahoo.com",
] as const;
const MACRO_EXTRA_TICKERS = ["GC=F", "SI=F", "ES=F", "NQ=F", "^HSI"] as const;
const FETCH_CONCURRENCY = 5;
const RETRY_BACKOFF_MS = 400;
const REQUEST_TIMEOUT_MS = 8500;

interface Vol30dCacheState {
  map: Record<string, HistVol30dEntry>;
  fetchedAt: number;
  inFlight: Promise<Record<string, HistVol30dEntry>> | null;
}

const GLOBAL_CACHE_KEY = "__lpMonitorYahooVol30dCache__";

function getGlobalCache(): Vol30dCacheState {
  const g = globalThis as unknown as Record<string, Vol30dCacheState | undefined>;
  if (!g[GLOBAL_CACHE_KEY]) {
    g[GLOBAL_CACHE_KEY] = {
      map: {},
      fetchedAt: 0,
      inFlight: null,
    };
  }
  return g[GLOBAL_CACHE_KEY]!;
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Sample standard deviation (ddof=1); returns null if fewer than 2 samples. */
function sampleStdev(values: number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  let sumSq = 0;
  for (const v of values) {
    const diff = v - mean;
    sumSq += diff * diff;
  }
  return Math.sqrt(sumSq / (values.length - 1));
}

async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => runWorker()
  );
  await Promise.all(workers);
  return results;
}

interface DailyBar {
  date: string;
  high: number | null;
  low: number | null;
  close: number | null;
}

function parseYahooChartToEntry(ticker: string, json: unknown): HistVol30dEntry | null {
  const root = json as {
    chart?: {
      result?: Array<{
        timestamp?: number[];
        indicators?: {
          quote?: Array<{
            high?: Array<number | null>;
            low?: Array<number | null>;
            close?: Array<number | null>;
          }>;
        };
      }>;
    };
  };

  const result = root?.chart?.result?.[0];
  if (!result) return null;

  const ts = result.timestamp ?? [];
  const quote = result.indicators?.quote?.[0] ?? {};
  const highs = quote.high ?? [];
  const lows = quote.low ?? [];
  const closes = quote.close ?? [];

  // Deduplicate by YYYY-MM-DD (Yahoo occasionally emits an extra intraday bar on the same date)
  const barsByDate = new Map<string, DailyBar>();
  for (let i = 0; i < ts.length; i++) {
    const epochSec = ts[i];
    if (!Number.isFinite(epochSec)) continue;
    const date = new Date(epochSec * 1000).toISOString().slice(0, 10);
    const hRaw = highs[i];
    const lRaw = lows[i];
    const cRaw = closes[i];
    const high = hRaw != null && Number.isFinite(Number(hRaw)) && Number(hRaw) > 0 ? Number(hRaw) : null;
    const low = lRaw != null && Number.isFinite(Number(lRaw)) && Number(lRaw) > 0 ? Number(lRaw) : null;
    const close = cRaw != null && Number.isFinite(Number(cRaw)) && Number(cRaw) > 0 ? Number(cRaw) : null;

    if (high === null && low === null && close === null) continue;

    const existing = barsByDate.get(date);
    if (!existing) {
      barsByDate.set(date, { date, high, low, close });
    } else {
      barsByDate.set(date, {
        date,
        high:
          high !== null && existing.high !== null
            ? Math.max(high, existing.high)
            : high ?? existing.high,
        low:
          low !== null && existing.low !== null
            ? Math.min(low, existing.low)
            : low ?? existing.low,
        close: close ?? existing.close,
      });
    }
  }

  const orderedDates = Array.from(barsByDate.keys()).sort();
  if (orderedDates.length === 0) return null;

  const closesByDate: Record<string, number> = {};
  const validCloses: number[] = [];
  const validAmps: number[] = [];
  let maxHigh30d = -Infinity;
  let minLow30d = Infinity;

  for (const date of orderedDates) {
    const bar = barsByDate.get(date)!;
    if (bar.close !== null) {
      closesByDate[date] = bar.close;
      validCloses.push(bar.close);
    }
    if (bar.high !== null && bar.low !== null && bar.low > 0) {
      const hi = Math.max(bar.high, bar.low);
      const lo = Math.min(bar.high, bar.low);
      validAmps.push(((hi - lo) / lo) * 100);
      if (hi > maxHigh30d) maxHigh30d = hi;
      if (lo < minLow30d) minLow30d = lo;
    } else if (bar.close !== null) {
      if (bar.close > maxHigh30d) maxHigh30d = bar.close;
      if (bar.close < minLow30d) minLow30d = bar.close;
    }
  }

  const last5Amps = validAmps.slice(-5);
  const adr5dPct =
    last5Amps.length > 0
      ? round2(last5Amps.reduce((s, v) => s + v, 0) / last5Amps.length)
      : null;
  const maxAmp5dPct =
    last5Amps.length > 0 ? round2(Math.max(...last5Amps)) : null;
  const adr30dPct =
    validAmps.length > 0
      ? round2(validAmps.reduce((s, v) => s + v, 0) / validAmps.length)
      : null;

  const dailyRets: number[] = [];
  for (let i = 1; i < validCloses.length; i++) {
    const prev = validCloses[i - 1];
    if (prev > 0) {
      dailyRets.push((validCloses[i] - prev) / prev);
    }
  }

  const stdev = sampleStdev(dailyRets);
  const annVol30dPct =
    stdev !== null ? round2(stdev * Math.sqrt(252) * 100) : null;
  const maxDayRet30dPct =
    dailyRets.length > 0
      ? round2(Math.max(...dailyRets.map((r) => Math.abs(r) * 100)))
      : null;

  const span30dPct =
    Number.isFinite(maxHigh30d) &&
    Number.isFinite(minLow30d) &&
    minLow30d > 0 &&
    maxHigh30d >= minLow30d
      ? round2(((maxHigh30d - minLow30d) / minLow30d) * 100)
      : null;

  const n = validCloses.length;
  const ret5dPct =
    n >= 2
      ? round2(
          ((validCloses[n - 1] - validCloses[Math.max(0, n - 6)]) /
            validCloses[Math.max(0, n - 6)]) *
            100
        )
      : null;
  const ret30dPct =
    n >= 2
      ? round2(((validCloses[n - 1] - validCloses[0]) / validCloses[0]) * 100)
      : null;

  return {
    ticker,
    daysCount: validCloses.length,
    adr5dPct,
    maxAmp5dPct,
    adr30dPct,
    annVol30dPct,
    maxDayRet30dPct,
    span30dPct,
    ret5dPct,
    ret30dPct,
    closesByDate,
  };
}

async function fetchSingleTickerFromHost(
  ticker: string,
  host: string
): Promise<HistVol30dEntry | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const url = `${host}/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=1mo`;
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/json",
      },
      signal: ctrl.signal,
      cache: "no-store",
    });
    if (!res.ok) return null;
    const json = await res.json();
    return parseYahooChartToEntry(ticker, json);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSingleTickerWithRetry(
  ticker: string
): Promise<HistVol30dEntry | null> {
  // Attempt 1: query1.finance.yahoo.com
  const first = await fetchSingleTickerFromHost(ticker, YAHOO_HOSTS[0]);
  if (first && first.daysCount > 0) return first;

  // Automatic retry after 400ms backoff on fallback host query2.finance.yahoo.com
  await sleep(RETRY_BACKOFF_MS);
  return fetchSingleTickerFromHost(ticker, YAHOO_HOSTS[1]);
}

/**
 * Fetch 30-day realized volatility & price span for all RWA_YAHOO_TICKERS + macro futures.
 * Uses polite concurrency (5), 1 automatic retry (400ms backoff) on query2 fallback host,
 * singleflight deduplication, and 30-minute globalThis caching.
 */
export async function fetchYahooVol30dMap(
  forceRefresh = false
): Promise<Record<string, HistVol30dEntry>> {
  const cache = getGlobalCache();
  const now = Date.now();

  if (
    !forceRefresh &&
    Object.keys(cache.map).length > 0 &&
    now - cache.fetchedAt < VOL30D_CACHE_TTL_MS
  ) {
    return cache.map;
  }

  if (cache.inFlight) {
    return cache.inFlight;
  }

  const uniqueTickers = Array.from(
    new Set([
      ...Object.values(RWA_YAHOO_TICKERS).map((x) => x.ticker),
      ...MACRO_EXTRA_TICKERS,
    ])
  );

  const task = (async (): Promise<Record<string, HistVol30dEntry>> => {
    const nextMap: Record<string, HistVol30dEntry> = forceRefresh
      ? {}
      : { ...cache.map };

    const entries = await mapConcurrent(
      uniqueTickers,
      FETCH_CONCURRENCY,
      async (ticker) => fetchSingleTickerWithRetry(ticker)
    );

    let successCount = 0;
    for (const entry of entries) {
      if (entry && entry.daysCount > 0) {
        nextMap[entry.ticker] = entry;
        successCount++;
      }
    }

    if (successCount > 0) {
      cache.map = nextMap;
      cache.fetchedAt = Date.now();
    }
    return cache.map;
  })();

  cache.inFlight = task;
  try {
    return await task;
  } finally {
    cache.inFlight = null;
  }
}

/**
 * Compute 30-day & 5-day volatility/span metrics for a pair ratio (A / B)
 * on overlapping trading days.
 */
export function computePairRatioVol30d(
  a?: HistVol30dEntry,
  b?: HistVol30dEntry
): PairRatioVol30d {
  const empty: PairRatioVol30d = {
    ratioAdr5dPct: null,
    ratioMax5dPct: null,
    ratioAnnVol30dPct: null,
    ratioSpan30dPct: null,
    ratioMaxDayRet30dPct: null,
    ratioRet5dPct: null,
    ratioRet30dPct: null,
  };

  if (!a || !b) return empty;

  const dates = Object.keys(a.closesByDate)
    .filter(
      (d) =>
        a.closesByDate[d] > 0 &&
        b.closesByDate[d] !== undefined &&
        b.closesByDate[d] > 0
    )
    .sort();

  if (dates.length < 3) return empty;

  const ratios = dates.map((d) => a.closesByDate[d] / b.closesByDate[d]);
  const dailyRets: number[] = [];
  for (let i = 1; i < ratios.length; i++) {
    if (ratios[i - 1] > 0) {
      dailyRets.push((ratios[i] - ratios[i - 1]) / ratios[i - 1]);
    }
  }

  if (dailyRets.length === 0) return empty;

  const absMovesPct = dailyRets.map((r) => Math.abs(r) * 100);
  const last5 = absMovesPct.slice(-5);

  // Close-to-close moves are ~0.8x intraday H-L amplitude; multiply by 1.25 for equivalent intraday ADR
  const avgCloseMove5d =
    last5.reduce((sum, v) => sum + v, 0) / last5.length;
  const ratioAdr5dPct = round2(avgCloseMove5d * 1.25);
  const ratioMax5dPct = round2(Math.max(...last5) * 1.25);

  const stdev = sampleStdev(dailyRets);
  const ratioAnnVol30dPct =
    stdev !== null ? round2(stdev * Math.sqrt(252) * 100) : null;
  const ratioMaxDayRet30dPct = round2(Math.max(...absMovesPct));

  const maxRatio = Math.max(...ratios);
  const minRatio = Math.min(...ratios);
  const ratioSpan30dPct =
    minRatio > 0 ? round2(((maxRatio - minRatio) / minRatio) * 100) : null;

  const n = ratios.length;
  const base5 = ratios[Math.max(0, n - 6)];
  const ratioRet5dPct =
    base5 > 0 ? round2(((ratios[n - 1] - base5) / base5) * 100) : null;
  const ratioRet30dPct =
    ratios[0] > 0 ? round2(((ratios[n - 1] - ratios[0]) / ratios[0]) * 100) : null;

  return {
    ratioAdr5dPct,
    ratioMax5dPct,
    ratioAnnVol30dPct,
    ratioSpan30dPct,
    ratioMaxDayRet30dPct,
    ratioRet5dPct,
    ratioRet30dPct,
  };
}

/**
 * Classify pool steadiness and catch "pseudo-steady" traps (e.g. HK/EU overnight gaps & spread jitter,
 * or moderate-ADR assets whose 30-day price span still breaks an 8% LP range).
 */
export function assessPoolSteadiness(input: {
  isStablePair?: boolean;
  market: "US" | "HK" | "EU" | "CRYPTO";
  annVol30dPct: number | null;
  adr30dPct: number | null;
  span30dPct: number | null;
  maxDayRet30dPct: number | null;
  ret5dPct: number | null;
  spreadPct: number | null;
  depth8pctUsd: number;
}): SteadinessAssessment {
  const {
    isStablePair,
    market,
    annVol30dPct,
    adr30dPct,
    span30dPct,
    maxDayRet30dPct,
    ret5dPct,
    spreadPct,
    depth8pctUsd,
  } = input;

  const flags: SteadinessFlag[] = [];
  const absSpread = Math.abs(spreadPct ?? 0);

  if (isStablePair) {
    return {
      tier: "STABLE",
      label: "稳定币池",
      reason: `稳定币锚定池（由 V4 稳币审计接管，8%等效深度 $${Math.round(depth8pctUsd).toLocaleString("en-US")}）`,
      scoreDelta: 0,
      flags: [{ level: "ok", text: "稳定币池 · 锚定审计" }],
    };
  }

  const fmtPct = (v: number | null, digits = 1): string =>
    v !== null ? `${v.toFixed(digits)}%` : "N/A";
  const fmtSigned = (v: number | null): string =>
    v !== null ? `${v >= 0 ? "+" : ""}${v.toFixed(1)}%` : "N/A";

  const appendTrendFlagIfNeeded = (): void => {
    if (ret5dPct !== null && Math.abs(ret5dPct) >= 5.5) {
      flags.push({
        level: "warn",
        text: `近5日单边 ${fmtSigned(ret5dPct)}`,
      });
    }
  };

  // 1) ROCK_SOLID: non-crypto, tight 30d vol & span & ADR & spread, no single-day shock
  if (
    market !== "CRYPTO" &&
    annVol30dPct !== null &&
    annVol30dPct <= 24 &&
    span30dPct !== null &&
    span30dPct <= 9.5 &&
    (adr30dPct ?? 99) <= 2.2 &&
    absSpread < 0.8 &&
    (maxDayRet30dPct ?? 0) < 7.5
  ) {
    flags.push({
      level: "ok",
      text: `真稳健 · 30日振幅 ${span30dPct.toFixed(1)}%`,
    });
    appendTrendFlagIfNeeded();
    return {
      tier: "ROCK_SOLID",
      label: "真稳健",
      reason: `30日年化 ${fmtPct(annVol30dPct)}、30日总振幅 ${fmtPct(span30dPct)}（≤9.5% 贴合8%区间）、日均振幅 ${fmtPct(adr30dPct)}、折溢价 ${fmtSigned(spreadPct)}`,
      scoreDelta: 12,
      flags,
    };
  }

  // 2) PSEUDO_STEADY Case A: HK/EU market gap + spread jitter with deceptively moderate vol
  if (
    (market === "HK" || market === "EU") &&
    (absSpread >= 0.9 || (span30dPct ?? 0) >= 11.5) &&
    (annVol30dPct ?? 0) < 42 &&
    (span30dPct ?? 0) < 24 &&
    (maxDayRet30dPct ?? 0) < 7.5
  ) {
    flags.push({
      level: "warn",
      text: "伪稳健 · 休市跳空+折溢价抖动",
    });
    appendTrendFlagIfNeeded();
    return {
      tier: "PSEUDO_STEADY",
      label: "伪稳健(跳空/折价)",
      reason: `${market} 市场存在跨日跳空与折溢价抖动（折溢价 ${fmtSigned(spreadPct)}，30日振幅 ${fmtPct(span30dPct)}，年化 ${fmtPct(annVol30dPct)}）`,
      scoreDelta: -10,
      flags,
    };
  }

  // 3) PSEUDO_STEADY Case B: Wide 30d swing despite low/moderate realized vol (e.g. Gold PAXGy / MSFT)
  if (
    (span30dPct ?? 0) >= 16 &&
    (span30dPct ?? 0) < 24 &&
    (annVol30dPct ?? 0) <= 45 &&
    (maxDayRet30dPct ?? 0) < 7.5
  ) {
    const spanText = (span30dPct ?? 0).toFixed(1);
    flags.push({
      level: "warn",
      text: `伪稳健 · 30日振幅 ${spanText}%易破8%`,
    });
    appendTrendFlagIfNeeded();
    return {
      tier: "PSEUDO_STEADY",
      label: "伪稳健(月振幅超界)",
      reason: `虽30日年化仅 ${fmtPct(annVol30dPct)}、日均振幅 ${fmtPct(adr30dPct)}，但30日累计振幅达 ${spanText}%（≥16%），8%区间易被单边磨穿`,
      scoreDelta: -10,
      flags,
    };
  }

  // 4) HIGH_VOL: crypto or elevated realized vol / 30d span / single-day shock
  if (
    market === "CRYPTO" ||
    (annVol30dPct ?? 0) > 45 ||
    (span30dPct ?? 0) >= 24 ||
    (maxDayRet30dPct ?? 0) >= 7.5
  ) {
    const annLabel =
      annVol30dPct !== null ? `${annVol30dPct.toFixed(0)}%` : "偏高";
    flags.push({
      level: "danger",
      text: `高波 · 30日年化 ${annLabel}`,
    });
    appendTrendFlagIfNeeded();

    const triggers: string[] = [];
    if (market === "CRYPTO") triggers.push("24/7加密资产");
    if ((annVol30dPct ?? 0) > 45) triggers.push(`30日年化 ${fmtPct(annVol30dPct)}`);
    if ((span30dPct ?? 0) >= 24) triggers.push(`30日振幅 ${fmtPct(span30dPct)}`);
    if ((maxDayRet30dPct ?? 0) >= 7.5) triggers.push(`单日最大波动 ${fmtPct(maxDayRet30dPct)}`);

    return {
      tier: "HIGH_VOL",
      label: "高波动",
      reason: `高波动风险（${triggers.join("，")}，近5日 ${fmtSigned(ret5dPct)}）`,
      scoreDelta: -14,
      flags,
    };
  }

  // 5) STEADY: moderate volatility non-crypto assets (e.g. SPY, AAPL, MCD)
  appendTrendFlagIfNeeded();
  return {
    tier: "STEADY",
    label: "中等稳健",
    reason: `30日年化 ${fmtPct(annVol30dPct)}、30日振幅 ${fmtPct(span30dPct)}、日均振幅 ${fmtPct(adr30dPct)}、最大单日 ${fmtPct(maxDayRet30dPct)}`,
    scoreDelta: 4,
    flags,
  };
}

/**
 * Dynamic User-Capital Uncapped Dilution Calculator.
 * Computes exact marginal share, dilution %, uncapped OKX bonus APR, LP fee APR,
 * IL drag, net APR, and pool capacity status at the user's actual capitalUsd.
 */
export function computeDynamicCapitalApr(input: {
  capitalUsd: number;
  refDepthUsd: number;
  dailyLpFeeUsd: number;
  dailyOkxUsd: number;
  estLvrDragAprPct: number;
  biasIlFactor: number;
  isStablePair?: boolean;
}): DynamicCapitalApr {
  const capitalUsd = Math.max(0, Number.isFinite(input.capitalUsd) ? input.capitalUsd : 0);
  const refDepthUsd = Math.max(0, Number.isFinite(input.refDepthUsd) ? input.refDepthUsd : 0);
  const dailyLpFeeUsd = Math.max(0, Number.isFinite(input.dailyLpFeeUsd) ? input.dailyLpFeeUsd : 0);
  const dailyOkxUsd = Math.max(0, Number.isFinite(input.dailyOkxUsd) ? input.dailyOkxUsd : 0);
  const estLvrDragAprPct = Math.max(
    0,
    Number.isFinite(input.estLvrDragAprPct) ? input.estLvrDragAprPct : 0
  );
  const biasIlFactor = Math.max(0, Number.isFinite(input.biasIlFactor) ? input.biasIlFactor : 1);

  const totalDepthAfterUsd = refDepthUsd + capitalUsd;
  const share = capitalUsd > 0 && totalDepthAfterUsd > 0 ? capitalUsd / totalDepthAfterUsd : 0;
  const dilutionPct = round2(share * 100);

  const lpFeeAprPct =
    capitalUsd > 0 ? round2(((dailyLpFeeUsd * share * 365) / capitalUsd) * 100) : 0;
  // Uncapped OKX bonus APR (no 100% cap)
  const okxBonusAprPct =
    capitalUsd > 0 ? round2(((dailyOkxUsd * share * 365) / capitalUsd) * 100) : 0;
  const grossAprPct = round2(lpFeeAprPct + okxBonusAprPct);
  const estIlDragAprPct = input.isStablePair
    ? 0
    : round2(estLvrDragAprPct * biasIlFactor);
  const netAprPct = round2(grossAprPct - estIlDragAprPct);
  const dailyTotalUsd = round2((dailyLpFeeUsd + dailyOkxUsd) * share);

  const capacityStatus: CapacityStatus =
    dilutionPct <= 12
      ? "COMFORTABLE"
      : dilutionPct <= 25
        ? "TIGHT"
        : "OVERSIZED";

  const dilutionWarning =
    dilutionPct > 20
      ? `你的资金占比达 ${dilutionPct.toFixed(1)}%，存在明显自我稀释风险`
      : null;

  return {
    capitalUsd,
    share: Number(share.toFixed(6)),
    dilutionPct,
    lpFeeAprPct,
    okxBonusAprPct,
    grossAprPct,
    estIlDragAprPct,
    netAprPct,
    dailyTotalUsd,
    capacityStatus,
    dilutionWarning,
  };
}
