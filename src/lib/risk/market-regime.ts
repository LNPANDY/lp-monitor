/**
 * 宏观事件日历、美股除息/财报日历、跨资产市场状态检测器（Market Regime Detector）
 * 与破位仓位分诊引擎（Broken-Position Triage Engine）。
 */
import { getSetting, setSetting } from "../db/settings";

// ============================================================================
// 1. Macro Event Calendar（宏观风险事件日历）
// ============================================================================

export type MacroEventCategory = "FOMC" | "CPI" | "NFP" | "TECH" | "CRYPTO" | "OTHER";
export type MacroEventSeverity = "high" | "medium";

export interface MacroEventItem {
  id: string;
  title: string;
  dateIso: string;
  category: MacroEventCategory;
  severity: MacroEventSeverity;
  note?: string;
}

export type UpcomingMacroEvent = MacroEventItem & { hoursUntil: number };

export const MACRO_EVENTS_SETTING_KEY = "macro_risk_events_json";

export const VALID_MACRO_CATEGORIES: readonly MacroEventCategory[] = [
  "FOMC",
  "CPI",
  "NFP",
  "TECH",
  "CRYPTO",
  "OTHER",
] as const;

export const VALID_MACRO_SEVERITIES: readonly MacroEventSeverity[] = ["high", "medium"] as const;

export const DEFAULT_MACRO_EVENTS: MacroEventItem[] = [
  {
    id: "fomc-2026-12-09",
    title: "美联储 FOMC 利率决议 (Kevin Warsh)",
    dateIso: "2026-12-09T19:00:00Z",
    category: "FOMC",
    severity: "high",
    note: "市场定价 95% 加息 25bp，决议前 72h 慎开高波动加密/科技 LP",
  },
  {
    id: "nfp-2026-12-04",
    title: "美国 11 月非农就业报告 (NFP)",
    dateIso: "2026-12-04T13:30:00Z",
    category: "NFP",
    severity: "high",
    note: "直接影响 12 月 FOMC 加息幅度预期",
  },
  {
    id: "cpi-2026-12-10",
    title: "美国 11 月 CPI 通胀数据",
    dateIso: "2026-12-10T13:30:00Z",
    category: "CPI",
    severity: "high",
    note: "高美债利率环境下的核心通胀催化",
  },
];

function normalizeMacroEvent(raw: unknown): MacroEventItem | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  const dateIsoRaw = typeof obj.dateIso === "string" ? obj.dateIso.trim() : "";
  const ts = Date.parse(dateIsoRaw);
  if (!id || !title || !Number.isFinite(ts)) return null;

  const category: MacroEventCategory = VALID_MACRO_CATEGORIES.includes(
    obj.category as MacroEventCategory
  )
    ? (obj.category as MacroEventCategory)
    : "OTHER";

  const severity: MacroEventSeverity = VALID_MACRO_SEVERITIES.includes(
    obj.severity as MacroEventSeverity
  )
    ? (obj.severity as MacroEventSeverity)
    : "medium";

  const note =
    typeof obj.note === "string" && obj.note.trim().length > 0 ? obj.note.trim() : undefined;

  return {
    id,
    title,
    dateIso: new Date(ts).toISOString().replace(".000Z", "Z"),
    category,
    severity,
    ...(note !== undefined ? { note } : {}),
  };
}

function sortEventsAsc(events: MacroEventItem[]): MacroEventItem[] {
  return [...events].sort((a, b) => Date.parse(a.dateIso) - Date.parse(b.dateIso));
}

/** 读取全部宏观风险事件（若 SQLite 中未配置/为空则回退 DEFAULT_MACRO_EVENTS）。 */
export function loadMacroEvents(): MacroEventItem[] {
  const raw = getSetting(MACRO_EVENTS_SETTING_KEY, "");
  if (!raw || !raw.trim()) {
    return sortEventsAsc(DEFAULT_MACRO_EVENTS.map((e) => ({ ...e })));
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return sortEventsAsc(DEFAULT_MACRO_EVENTS.map((e) => ({ ...e })));
    }
    const list: MacroEventItem[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      const norm = normalizeMacroEvent(item);
      if (norm && !seen.has(norm.id)) {
        seen.add(norm.id);
        list.push(norm);
      }
    }
    return sortEventsAsc(list);
  } catch {
    return sortEventsAsc(DEFAULT_MACRO_EVENTS.map((e) => ({ ...e })));
  }
}

/** 持久化全部宏观风险事件到 SQLite app_settings。 */
export function saveMacroEvents(events: MacroEventItem[]): void {
  const deduped: MacroEventItem[] = [];
  const seen = new Set<string>();
  for (const item of events) {
    const norm = normalizeMacroEvent(item);
    if (norm && !seen.has(norm.id)) {
      seen.add(norm.id);
      deduped.push(norm);
    }
  }
  const sorted = sortEventsAsc(deduped);
  setSetting(MACRO_EVENTS_SETTING_KEY, JSON.stringify(sorted));
}

/** 新增或按 id 覆盖一条宏观风险事件，并返回更新后的排序列表。 */
export function upsertMacroEvent(ev: MacroEventItem): MacroEventItem[] {
  const current = loadMacroEvents();
  const id =
    ev.id && ev.id.trim()
      ? ev.id.trim()
      : `${ev.category.toLowerCase()}-${Date.now().toString(36)}`;
  const norm = normalizeMacroEvent({ ...ev, id });
  if (!norm) {
    throw new Error("无效的宏观事件参数（title / dateIso 缺失或格式非法）");
  }
  const next = current.filter((e) => e.id !== norm.id);
  next.push(norm);
  saveMacroEvents(next);
  return sortEventsAsc(next);
}

/** 按 id 删除一条宏观风险事件，并返回更新后的排序列表。 */
export function deleteMacroEvent(id: string): MacroEventItem[] {
  const targetId = id.trim();
  const current = loadMacroEvents();
  const next = current.filter((e) => e.id !== targetId);
  saveMacroEvents(next);
  return sortEventsAsc(next);
}

/**
 * 获取窗口内的即将到来（及刚发生 12h 内）的宏观事件，按时间升序排列。
 * 过滤掉已过去超过 12 小时或距离超过 windowHours 的事件。
 */
export function getUpcomingMacroEvents(
  windowHours = 96,
  nowMs = Date.now()
): UpcomingMacroEvent[] {
  const events = loadMacroEvents();
  const upcoming: UpcomingMacroEvent[] = [];
  for (const ev of events) {
    const ts = Date.parse(ev.dateIso);
    if (!Number.isFinite(ts)) continue;
    const diffHours = (ts - nowMs) / 3_600_000;
    if (diffHours < -12 || diffHours > windowHours) continue;
    upcoming.push({
      ...ev,
      hoursUntil: Math.round(diffHours * 10) / 10,
    });
  }
  return upcoming.sort((a, b) => Date.parse(a.dateIso) - Date.parse(b.dateIso));
}

// ============================================================================
// 2. Stock Ex-Dividend & Earnings Calendar（股票除息 & 财报日历）
// ============================================================================

export interface StockCalendarInfo {
  ticker: string;
  lastExDivDate: string | null;
  daysSinceLastExDiv: number | null;
  nextExDivDate: string | null;
  daysToNextExDiv: number | null;
  nextEarningsDate: string | null;
  daysToNextEarnings: number | null;
  level: "ok" | "warn" | "danger";
  badge: string | null;
}

const DAY_MS = 86_400_000;
const STOCK_CALENDAR_TTL_MS = 6 * 3600 * 1000; // 6 小时缓存
const FETCH_CONCURRENCY = 4;
const HTTP_TIMEOUT_MS = 8_000;

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const KNOWN_ETF_TICKERS = new Set([
  "SPY",
  "QQQ",
  "SLV",
  "GLD",
  "IWM",
  "DIA",
  "TLT",
  "VOO",
  "VTI",
  "ARKK",
  "XLF",
  "XLK",
  "XLE",
  "XLV",
]);

interface StockCalendarGlobalCache {
  byTicker: Map<string, { data: StockCalendarInfo; fetchedAt: number }>;
  inflightByTicker: Map<string, Promise<StockCalendarInfo>>;
  nasdaqCal7d: { map: Map<string, string>; fetchedAt: number } | null;
  nasdaqCal7dInflight: Promise<Map<string, string>> | null;
}

function getStockCalendarCache(): StockCalendarGlobalCache {
  const g = globalThis as unknown as {
    __lpMonitorStockCalendarCache?: StockCalendarGlobalCache;
  };
  if (!g.__lpMonitorStockCalendarCache) {
    g.__lpMonitorStockCalendarCache = {
      byTicker: new Map(),
      inflightByTicker: new Map(),
      nasdaqCal7d: null,
      nasdaqCal7dInflight: null,
    };
  }
  return g.__lpMonitorStockCalendarCache;
}

function getTodayUtcDayMs(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function formatUtcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseUtcDayMs(ymd: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return Number.NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJsonWithRetry<T>(
  urls: string[],
  headers: Record<string, string>,
  timeoutMs = HTTP_TIMEOUT_MS
): Promise<T | null> {
  for (let i = 0; i < urls.length; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(urls[i], {
        headers,
        signal: controller.signal,
        cache: "no-store",
      });
      clearTimeout(timer);
      if (res.ok) {
        return (await res.json()) as T;
      }
      if (res.status === 429 || res.status >= 500) {
        if (i + 1 < urls.length) {
          await sleep(450 * (i + 1));
          continue;
        }
      }
      return null;
    } catch {
      clearTimeout(timer);
      if (i + 1 < urls.length) {
        await sleep(450 * (i + 1));
        continue;
      }
      return null;
    }
  }
  return null;
}

interface YahooChartDividendResponse {
  chart?: {
    result?: Array<{
      events?: {
        dividends?: Record<string, { amount?: number; date?: number }>;
      };
    }>;
  };
}

function computeMedian(nums: number[]): number {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function fetchYahooDividendsForTicker(
  ticker: string,
  todayUtcMs: number
): Promise<{
  ok: boolean;
  lastExDivDate: string | null;
  daysSinceLastExDiv: number | null;
  nextExDivDate: string | null;
  daysToNextExDiv: number | null;
}> {
  const enc = encodeURIComponent(ticker);
  const urls = [
    `https://query1.finance.yahoo.com/v8/finance/chart/${enc}?range=1y&interval=1d&events=div`,
    `https://query2.finance.yahoo.com/v8/finance/chart/${enc}?range=1y&interval=1d&events=div`,
  ];
  const json = await fetchJsonWithRetry<YahooChartDividendResponse>(urls, {
    "User-Agent": BROWSER_UA,
    Accept: "application/json",
  });

  if (!json?.chart?.result?.[0]) {
    return {
      ok: false,
      lastExDivDate: null,
      daysSinceLastExDiv: null,
      nextExDivDate: null,
      daysToNextExDiv: null,
    };
  }

  const divObj = json.chart.result[0]?.events?.dividends;
  const rawDates: number[] = [];
  if (divObj && typeof divObj === "object") {
    for (const item of Object.values(divObj)) {
      if (typeof item?.date === "number" && Number.isFinite(item.date)) {
        const ymd = formatUtcDay(item.date * 1000);
        const dayMs = parseUtcDayMs(ymd);
        if (Number.isFinite(dayMs)) rawDates.push(dayMs);
      }
    }
  }

  const uniqueDayMs = Array.from(new Set(rawDates)).sort((a, b) => a - b);
  const pastDayMs = uniqueDayMs.filter((ms) => ms <= todayUtcMs);
  const futureDayMs = uniqueDayMs.filter((ms) => ms > todayUtcMs);

  let lastExDivDate: string | null = null;
  let daysSinceLastExDiv: number | null = null;
  if (pastDayMs.length > 0) {
    const lastMs = pastDayMs[pastDayMs.length - 1];
    lastExDivDate = formatUtcDay(lastMs);
    daysSinceLastExDiv = Math.round((todayUtcMs - lastMs) / DAY_MS);
  }

  let nextExDivDate: string | null = null;
  let daysToNextExDiv: number | null = null;
  if (futureDayMs.length > 0) {
    const nextMs = futureDayMs[0];
    nextExDivDate = formatUtcDay(nextMs);
    daysToNextExDiv = Math.round((nextMs - todayUtcMs) / DAY_MS);
  } else if (pastDayMs.length >= 2) {
    const gaps: number[] = [];
    for (let i = 1; i < pastDayMs.length; i++) {
      const gapDays = Math.round((pastDayMs[i] - pastDayMs[i - 1]) / DAY_MS);
      if (gapDays >= 15) gaps.push(gapDays);
    }
    if (gaps.length > 0) {
      const medianGap = Math.round(computeMedian(gaps));
      // 仅对月度/季度/半年度规律分红（20~200 天周期）做下一次除息日推算
      if (medianGap >= 20 && medianGap <= 200) {
        const lastMs = pastDayMs[pastDayMs.length - 1];
        const estNextMs = lastMs + medianGap * DAY_MS;
        if (estNextMs >= todayUtcMs) {
          nextExDivDate = formatUtcDay(estNextMs);
          daysToNextExDiv = Math.round((estNextMs - todayUtcMs) / DAY_MS);
        }
      }
    }
  }

  return {
    ok: true,
    lastExDivDate,
    daysSinceLastExDiv,
    nextExDivDate,
    daysToNextExDiv,
  };
}

function isUsEquityTickerForNasdaq(ticker: string): boolean {
  const upper = ticker.trim().toUpperCase();
  if (!upper) return false;
  if (upper.includes(".") || upper.includes("=") || upper.startsWith("^")) return false;
  if (KNOWN_ETF_TICKERS.has(upper)) return false;
  return true;
}

function toNasdaqSymbol(ticker: string): string {
  // Yahoo 美股类别股用连字符（如 BRK-B），Nasdaq API 使用点号（BRK.B）
  return ticker.trim().toUpperCase().replace(/-/g, ".");
}

const NASDAQ_HEADERS: Record<string, string> = {
  "User-Agent": BROWSER_UA,
  Accept: "application/json, text/plain, */*",
  Origin: "https://www.nasdaq.com",
  Referer: "https://www.nasdaq.com/",
};

interface NasdaqCalendarDayResponse {
  data?: {
    rows?: Array<{
      symbol?: string;
    }>;
  };
}

/**
 * 拉取未来 7 个自然日内（跳过周末）的 Nasdaq 官方每日财报日历并全局缓存 6 小时。
 * 保证任何 D-0 ~ D-7 临近财报的美股标的 100% 命中，且所有股票共享同一份日历缓存。
 */
async function getNasdaq7DayEarningsMap(todayUtcMs: number): Promise<Map<string, string>> {
  const cache = getStockCalendarCache();
  const now = Date.now();
  if (cache.nasdaqCal7d && now - cache.nasdaqCal7d.fetchedAt < STOCK_CALENDAR_TTL_MS) {
    return cache.nasdaqCal7d.map;
  }
  if (cache.nasdaqCal7dInflight) {
    return cache.nasdaqCal7dInflight;
  }

  const task = (async () => {
    const days: string[] = [];
    for (let offset = 0; offset <= 7; offset++) {
      const ms = todayUtcMs + offset * DAY_MS;
      const dow = new Date(ms).getUTCDay();
      if (dow === 0 || dow === 6) continue;
      days.push(formatUtcDay(ms));
    }

    const resultMap = new Map<string, string>();
    const results = await runWithConcurrency(days, FETCH_CONCURRENCY, async (ymd) => {
      const url = `https://api.nasdaq.com/api/calendar/earnings?date=${ymd}`;
      const json = await fetchJsonWithRetry<NasdaqCalendarDayResponse>([url, url], NASDAQ_HEADERS);
      const rows = json?.data?.rows ?? [];
      return { ymd, symbols: rows.map((r) => (r.symbol ?? "").trim().toUpperCase()).filter(Boolean) };
    });

    // 按日期升序写入，保留最早的财报日
    results.sort((a, b) => a.ymd.localeCompare(b.ymd));
    for (const dayEntry of results) {
      for (const sym of dayEntry.symbols) {
        if (!resultMap.has(sym)) {
          resultMap.set(sym, dayEntry.ymd);
        }
      }
    }

    cache.nasdaqCal7d = { map: resultMap, fetchedAt: Date.now() };
    return resultMap;
  })();

  cache.nasdaqCal7dInflight = task;
  try {
    return await task;
  } finally {
    if (cache.nasdaqCal7dInflight === task) {
      cache.nasdaqCal7dInflight = null;
    }
  }
}

interface NasdaqEarningsDateResponse {
  data?: {
    announcement?: string | null;
    reportText?: string | null;
  };
}

const MONTH_NAME_MAP: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

function parseNasdaqEarningsDateText(
  announcement?: string | null,
  reportText?: string | null
): string | null {
  // 1) 优先匹配 "MM/DD/YYYY"（如 "is expected* to report earnings on  12/09/2026"）
  if (reportText) {
    const mSlash = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(reportText);
    if (mSlash) {
      const mm = Number(mSlash[1]);
      const dd = Number(mSlash[2]);
      const yyyy = Number(mSlash[3]);
      if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31 && yyyy >= 2020 && yyyy <= 2100) {
        return `${yyyy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
      }
    }
  }
  // 2) 匹配 "Jan 27, 2027" 格式
  const combined = `${announcement ?? ""} ${reportText ?? ""}`;
  const mNamed = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(
    combined
  );
  if (mNamed) {
    const mm = MONTH_NAME_MAP[mNamed[1].slice(0, 3).toLowerCase()];
    const dd = Number(mNamed[2]);
    const yyyy = Number(mNamed[3]);
    if (mm && dd >= 1 && dd <= 31 && yyyy >= 2020 && yyyy <= 2100) {
      return `${yyyy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    }
  }
  return null;
}

async function fetchNasdaqNextEarningsForTicker(
  ticker: string,
  todayUtcMs: number,
  cal7d: Map<string, string>
): Promise<{ nextEarningsDate: string | null; daysToNextEarnings: number | null }> {
  if (!isUsEquityTickerForNasdaq(ticker)) {
    return { nextEarningsDate: null, daysToNextEarnings: null };
  }

  const nasdaqSym = toNasdaqSymbol(ticker);
  const fromCal =
    cal7d.get(nasdaqSym) ??
    cal7d.get(ticker.trim().toUpperCase()) ??
    cal7d.get(nasdaqSym.replace(/\./g, "/"));

  if (fromCal) {
    const ms = parseUtcDayMs(fromCal);
    if (Number.isFinite(ms) && ms >= todayUtcMs) {
      return {
        nextEarningsDate: fromCal,
        daysToNextEarnings: Math.round((ms - todayUtcMs) / DAY_MS),
      };
    }
  }

  const url = `https://api.nasdaq.com/api/analyst/${encodeURIComponent(nasdaqSym)}/earnings-date`;
  const json = await fetchJsonWithRetry<NasdaqEarningsDateResponse>([url, url], NASDAQ_HEADERS);
  const parsed = parseNasdaqEarningsDateText(json?.data?.announcement, json?.data?.reportText);
  if (parsed) {
    const ms = parseUtcDayMs(parsed);
    if (Number.isFinite(ms) && ms >= todayUtcMs) {
      return {
        nextEarningsDate: parsed,
        daysToNextEarnings: Math.round((ms - todayUtcMs) / DAY_MS),
      };
    }
  }

  return { nextEarningsDate: null, daysToNextEarnings: null };
}

function classifyStockCalendarBadge(info: {
  daysSinceLastExDiv: number | null;
  daysToNextExDiv: number | null;
  daysToNextEarnings: number | null;
}): { level: "ok" | "warn" | "danger"; badge: string | null } {
  if (
    info.daysToNextEarnings !== null &&
    info.daysToNextEarnings >= 0 &&
    info.daysToNextEarnings <= 5
  ) {
    return { level: "danger", badge: `临近财报(D-${info.daysToNextEarnings})` };
  }
  if (info.daysToNextExDiv !== null && info.daysToNextExDiv >= 0 && info.daysToNextExDiv <= 2) {
    return { level: "warn", badge: `临近除息(D-${info.daysToNextExDiv})` };
  }
  if (
    info.daysSinceLastExDiv !== null &&
    info.daysSinceLastExDiv >= 0 &&
    info.daysSinceLastExDiv <= 14
  ) {
    return { level: "ok", badge: "刚除息安全期" };
  }
  return { level: "ok", badge: null };
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * 批量拉取股票除息日与财报日日历（带 6 小时 globalThis 缓存与 4 路礼貌并发）。
 * 数据源：
 *   - 除息记录：Yahoo Finance v8/finance/chart?range=1y&interval=1d&events=div（免 crumb，支持美/港/欧股与 ETF）
 *   - 财报日期：Nasdaq 官方 7 日每日财报日历 + Nasdaq analyst/earnings-date（美股个股）
 */
export async function fetchStockCalendarMap(
  tickers: string[]
): Promise<Record<string, StockCalendarInfo>> {
  const uniqueTickers = Array.from(
    new Set(tickers.map((t) => t.trim()).filter((t) => t.length > 0))
  );
  if (uniqueTickers.length === 0) return {};

  const cache = getStockCalendarCache();
  const now = Date.now();
  const todayUtcMs = getTodayUtcDayMs(now);
  const out: Record<string, StockCalendarInfo> = {};
  const toFetch: string[] = [];

  for (const ticker of uniqueTickers) {
    const hit = cache.byTicker.get(ticker);
    if (hit && now - hit.fetchedAt < STOCK_CALENDAR_TTL_MS) {
      out[ticker] = hit.data;
    } else {
      toFetch.push(ticker);
    }
  }

  if (toFetch.length === 0) return out;

  const needNasdaqCal = toFetch.some((t) => isUsEquityTickerForNasdaq(t));
  const cal7d = needNasdaqCal ? await getNasdaq7DayEarningsMap(todayUtcMs) : new Map<string, string>();

  const fetched = await runWithConcurrency(toFetch, FETCH_CONCURRENCY, async (ticker) => {
    const existingInflight = cache.inflightByTicker.get(ticker);
    if (existingInflight) return existingInflight;

    const task = (async (): Promise<StockCalendarInfo> => {
      const [divRes, earnRes] = await Promise.all([
        fetchYahooDividendsForTicker(ticker, todayUtcMs),
        fetchNasdaqNextEarningsForTicker(ticker, todayUtcMs, cal7d),
      ]);

      const { level, badge } = classifyStockCalendarBadge({
        daysSinceLastExDiv: divRes.daysSinceLastExDiv,
        daysToNextExDiv: divRes.daysToNextExDiv,
        daysToNextEarnings: earnRes.daysToNextEarnings,
      });

      const info: StockCalendarInfo = {
        ticker,
        lastExDivDate: divRes.lastExDivDate,
        daysSinceLastExDiv: divRes.daysSinceLastExDiv,
        nextExDivDate: divRes.nextExDivDate,
        daysToNextExDiv: divRes.daysToNextExDiv,
        nextEarningsDate: earnRes.nextEarningsDate,
        daysToNextEarnings: earnRes.daysToNextEarnings,
        level,
        badge,
      };

      // 仅在 Yahoo 成功返回时写入 6h 缓存，避免短暂网络异常污染长缓存
      if (divRes.ok) {
        cache.byTicker.set(ticker, { data: info, fetchedAt: Date.now() });
      }
      return info;
    })();

    cache.inflightByTicker.set(ticker, task);
    try {
      return await task;
    } finally {
      if (cache.inflightByTicker.get(ticker) === task) {
        cache.inflightByTicker.delete(ticker);
      }
    }
  });

  for (const item of fetched) {
    out[item.ticker] = item;
  }
  return out;
}

// ============================================================================
// 3. Cross-Asset Market Regime Detector（跨资产市场状态检测器）
// ============================================================================

export type MarketRegimeType =
  | "NORMAL"
  | "CRYPTO_ISOLATED_CRASH"
  | "MACRO_HIGH_RISK"
  | "BROAD_RISK_OFF";

export interface MarketRegimeSummary {
  regime: MarketRegimeType;
  severity: "ok" | "warn" | "danger";
  title: string;
  summary: string;
  cryptoAvgChgPct: number | null;
  equityFuturesAvgChgPct: number | null;
  goldChgPct: number | null;
  blockNewCryptoLp: boolean;
  rwaDecoupledSafe: boolean;
  upcomingHighEvents: UpcomingMacroEvent[];
  guidanceBullets: string[];
}

function avgFinite(values: Array<number | null | undefined>): number | null {
  const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return null;
  const mean = nums.reduce((acc, n) => acc + n, 0) / nums.length;
  return Math.round(mean * 100) / 100;
}

function fmtSignedPct(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "N/A";
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(2)}%`;
}

function fmtHoursUntil(hours: number): string {
  if (hours <= 0) return `已发生 ${Math.abs(hours).toFixed(1)}h`;
  if (hours < 24) return `${hours.toFixed(1)}h 后`;
  const days = Math.floor(hours / 24);
  const remH = Math.round(hours % 24);
  return remH > 0 ? `${days}天${remH}h 后` : `${days}天 后`;
}

/**
 * 综合加密主力（BTC/ETH）、美股指期货（ES=F/NQ=F）、黄金（GC=F）与宏观高危事件，
 * 识别当前跨资产市场状态并输出 LP 开仓/风控指引。
 */
export function evaluateMarketRegime(
  macroPulse: Array<{ symbol: string; category: string; chgPct: number | null }>,
  upcomingMacro?: UpcomingMacroEvent[]
): MarketRegimeSummary {
  const byUpper = new Map<string, number | null>();
  for (const item of macroPulse) {
    if (!item?.symbol) continue;
    byUpper.set(item.symbol.trim().toUpperCase(), item.chgPct);
  }

  const btcChg = byUpper.get("BTC") ?? byUpper.get("XBTC") ?? byUpper.get("BTCUSDT") ?? null;
  const ethChg = byUpper.get("ETH") ?? byUpper.get("XETH") ?? byUpper.get("ETHUSDT") ?? null;
  const cryptoAvgChgPct = avgFinite([btcChg, ethChg]);

  const esChg = byUpper.get("ES=F") ?? null;
  const nqChg = byUpper.get("NQ=F") ?? null;
  const equityFuturesAvgChgPct = avgFinite([esChg, nqChg]);

  const gcRaw = byUpper.get("GC=F") ?? null;
  const goldChgPct =
    typeof gcRaw === "number" && Number.isFinite(gcRaw) ? Math.round(gcRaw * 100) / 100 : null;

  const macroEvents = upcomingMacro ?? getUpcomingMacroEvents(96);
  const upcomingHighEvents = macroEvents
    .filter((ev) => ev.severity === "high" && ev.hoursUntil >= -12 && ev.hoursUntil <= 96)
    .sort((a, b) => Date.parse(a.dateIso) - Date.parse(b.dateIso));

  const activeHighWithin72h = upcomingHighEvents.filter(
    (ev) => ev.hoursUntil >= -2 && ev.hoursUntil <= 72
  );
  const activeHighWithin48h = upcomingHighEvents.filter(
    (ev) => ev.hoursUntil >= -2 && ev.hoursUntil <= 48
  );
  const nearestHigh = activeHighWithin72h[0] ?? upcomingHighEvents[0] ?? null;

  const isCryptoCrash = cryptoAvgChgPct !== null && cryptoAvgChgPct <= -5.5;
  const isEquitySelloff = equityFuturesAvgChgPct !== null && equityFuturesAvgChgPct <= -1.8;

  // 1) CRYPTO_ISOLATED_CRASH：加密独立暴跌，但美股期货/黄金脱钩稳健
  if (isCryptoCrash && !isEquitySelloff) {
    const bullets: string[] = [
      `BTC/ETH 均值 ${fmtSignedPct(cryptoAvgChgPct)}，但美股期货均值 ${fmtSignedPct(equityFuturesAvgChgPct)}、黄金 ${fmtSignedPct(goldChgPct)} 保持韧性，属典型的加密独立流动性/信任冲击。`,
      "严禁向高波动加密双边 LP 追加新 U 抄底，防止单边瀑布反复穿仓放大无常损失。",
      "防御型美股 RWA 池（BRK.Bx / KOx / SPYx）与加密行情脱钩，存量健康仓位可继续保留吃补贴。",
    ];
    if (nearestHigh) {
      bullets.push(
        `叠加宏观催化：${nearestHigh.title}（${fmtHoursUntil(nearestHigh.hoursUntil)}），事件落地前保持低杠杆与高稳币比例。`
      );
    }
    return {
      regime: "CRYPTO_ISOLATED_CRASH",
      severity: "danger",
      title: "加密独立暴跌 · 跨市场脱钩（美股/黄金稳健）",
      summary: `BTC/ETH 24h 均跌 ${fmtSignedPct(cryptoAvgChgPct)}，但美股期货（${fmtSignedPct(equityFuturesAvgChgPct)}）与黄金（${fmtSignedPct(goldChgPct)}）未共振下杀，属于加密圈独立流动性/信任冲击。暂停向加密 LP 投入新增 U，优先保留防御美股 RWA 池（BRK.Bx / KOx / SPYx）。`,
      cryptoAvgChgPct,
      equityFuturesAvgChgPct,
      goldChgPct,
      blockNewCryptoLp: true,
      rwaDecoupledSafe: true,
      upcomingHighEvents,
      guidanceBullets: bullets,
    };
  }

  // 2) BROAD_RISK_OFF：加密与美股期货共振暴跌（系统性避险）
  if (isCryptoCrash && isEquitySelloff) {
    const bullets: string[] = [
      `跨市场共振下跌：BTC/ETH 均值 ${fmtSignedPct(cryptoAvgChgPct)}，美股期货均值 ${fmtSignedPct(equityFuturesAvgChgPct)}，黄金 ${fmtSignedPct(goldChgPct)}。`,
      "立即暂停所有新增加密 LP 与高 Beta 科技美股 RWA LP，避免在系统性流动性收缩期被动接满下跌资产。",
      "保留高比例稳定币（USDG/USDC）观望，待波动率回落及宏观风险出清后再分批重建仓位。",
    ];
    if (nearestHigh) {
      bullets.push(
        `临近核心宏观事件：${nearestHigh.title}（${fmtHoursUntil(nearestHigh.hoursUntil)}），警惕二次插针。`
      );
    }
    return {
      regime: "BROAD_RISK_OFF",
      severity: "danger",
      title: "跨市场系统性避险（Broad Risk-Off）",
      summary: `BTC/ETH（${fmtSignedPct(cryptoAvgChgPct)}）与美股期货（${fmtSignedPct(equityFuturesAvgChgPct)}）同步重挫，处于系统性去风险阶段。全面暂缓新增加密及高 Beta 美股 RWA LP，优先守护稳定币流动性。`,
      cryptoAvgChgPct,
      equityFuturesAvgChgPct,
      goldChgPct,
      blockNewCryptoLp: true,
      rwaDecoupledSafe: false,
      upcomingHighEvents,
      guidanceBullets: bullets,
    };
  }

  // 3) MACRO_HIGH_RISK：72h 内有高危宏观事件 或 加密单日已跌超 3.5%
  const isCryptoWeak = cryptoAvgChgPct !== null && cryptoAvgChgPct <= -3.5;
  if (activeHighWithin72h.length > 0 || isCryptoWeak) {
    const blockNewCryptoLp = activeHighWithin48h.length > 0;
    const rwaDecoupledSafe = !isEquitySelloff;
    const eventDesc = nearestHigh
      ? `${nearestHigh.title}（${fmtHoursUntil(nearestHigh.hoursUntil)}）`
      : "宏观高波动窗口";

    const bullets: string[] = [];
    if (activeHighWithin72h.length > 0) {
      bullets.push(
        `72h 内存在 ${activeHighWithin72h.length} 项高危宏观催化，最近为 ${eventDesc}；数据/决议公布瞬间易出现双向插针。`
      );
    }
    if (isCryptoWeak) {
      bullets.push(
        `加密盘面偏弱（BTC/ETH 均值 ${fmtSignedPct(cryptoAvgChgPct)}），避免在弱势中收窄区间追高 APR。`
      );
    }
    bullets.push(
      blockNewCryptoLp
        ? "48h 内有高危宏观事件落地，建议暂停新开窄区间加密/高 Beta 科技 LP，优先防御蓝筹 RWA（BRK.Bx / KOx / SPYx）或宽区间轻仓。"
        : "保持防御偏置，规避窄区间高波动币池，新开仓适当放宽下沿或倾向低波动防御美股 RWA。"
    );

    return {
      regime: "MACRO_HIGH_RISK",
      severity: "warn",
      title:
        activeHighWithin72h.length > 0
          ? `宏观高危窗口 · ${nearestHigh?.category ?? "MACRO"} 倒计时`
          : "加密弱势警戒 · 保持防御偏置",
      summary:
        activeHighWithin72h.length > 0
          ? `距离 ${eventDesc} 不足 72h（当前 BTC/ETH ${fmtSignedPct(cryptoAvgChgPct)}，美股期货 ${fmtSignedPct(equityFuturesAvgChgPct)}）。建议防御偏置，避免窄区间高 Beta 做市${blockNewCryptoLp ? "，48h 内暂缓新开加密 LP" : ""}。`
          : `BTC/ETH 24h 均跌 ${fmtSignedPct(cryptoAvgChgPct)}，短线动能转弱。建议保持防御偏置，避免窄区间追高波动加密 LP。`,
      cryptoAvgChgPct,
      equityFuturesAvgChgPct,
      goldChgPct,
      blockNewCryptoLp,
      rwaDecoupledSafe,
      upcomingHighEvents,
      guidanceBullets: bullets,
    };
  }

  // 4) NORMAL：跨市场平稳且 72h 内无高危宏观事件
  const bullets: string[] = [
    `跨资产走势平稳：BTC/ETH ${fmtSignedPct(cryptoAvgChgPct)}，美股期货 ${fmtSignedPct(equityFuturesAvgChgPct)}，黄金 ${fmtSignedPct(goldChgPct)}，72h 内无高危宏观冲击。`,
    "可按常规策略执行 95/5 防御 RWA 或加密主流池做市，开仓前仍需核对个股财报与除息日历。",
  ];
  return {
    regime: "NORMAL",
    severity: "ok",
    title: "市场常态运行 · 可按策略正常做市",
    summary: `加密（${fmtSignedPct(cryptoAvgChgPct)}）与美股期货（${fmtSignedPct(equityFuturesAvgChgPct)}）波动温和，未来 72h 无高危宏观事件，可正常按既定区间策略执行做市。`,
    cryptoAvgChgPct,
    equityFuturesAvgChgPct,
    goldChgPct,
    blockNewCryptoLp: false,
    rwaDecoupledSafe: true,
    upcomingHighEvents,
    guidanceBullets: bullets,
  };
}

// ============================================================================
// 4. Broken-Position Triage Engine（破位仓位分诊引擎）
// ============================================================================

export interface PositionTriageOption {
  label: string;
  action: string;
}

export interface PositionTriageAdvice {
  level: "ok" | "warn" | "danger";
  direction: "below" | "above";
  headline: string;
  reason: string;
  options: PositionTriageOption[];
}

export interface PositionTriageInput {
  status: string;
  direction?: "below" | "above" | "in";
  deviationPct?: number | null;
  pairLabel: string;
  isRwa?: boolean;
  isStable?: boolean;
  regime: MarketRegimeSummary;
  poolBonusAprPct?: number | null;
}

/**
 * 针对已越界（out-of-range）V3 仓位生成可执行分诊建议；区间内仓位返回 null。
 */
export function buildPositionTriageAdvice(
  input: PositionTriageInput
): PositionTriageAdvice | null {
  const { status, direction, deviationPct, pairLabel, isRwa, isStable, regime, poolBonusAprPct } =
    input;

  const isOorStatus = status === "out-of-range";
  const isOorDir = direction === "below" || direction === "above";
  if (!isOorStatus && !isOorDir) {
    return null;
  }

  let resolvedDir: "below" | "above";
  if (direction === "below" || direction === "above") {
    resolvedDir = direction;
  } else if (typeof deviationPct === "number" && Number.isFinite(deviationPct) && deviationPct > 0) {
    resolvedDir = "above";
  } else {
    resolvedDir = "below";
  }

  const absDev =
    typeof deviationPct === "number" && Number.isFinite(deviationPct)
      ? Math.abs(deviationPct)
      : null;
  const devText = absDev !== null ? `（偏离边界约 ${absDev.toFixed(2)}%）` : "";

  // Case 1: 突破上限（全仓止盈成计价币/U）
  if (resolvedDir === "above") {
    return {
      level: "ok",
      direction: "above",
      headline: "突破上限 · 已全仓止盈成计价币/U",
      reason: `${pairLabel}${devText} 已突破价格上限，V3 仓位已 100% 转化为计价币/稳定币，当前下行现货敞口为零，无需焦虑追高。`,
      options: [
        {
          label: "安全撤池落袋",
          action: regime.blockNewCryptoLp
            ? "当前处于宏观高危或加密剧烈波动期，建议直接撤出计价币/U 落袋生息，不急于追高重开"
            : "直接撤出仓位锁定本金与手续费/补贴收益，腾出资金按需切换至更优补贴池",
        },
        {
          label: "等待回踩再介入",
          action: "若仍看好该池补贴，等待价格回踩支撑位或波动收敛后再按新锚定区间重新建仓，避免在突破高点站岗",
        },
      ],
    };
  }

  // Case 2: 跌破下限 — 稳定币对
  if (isStable) {
    return {
      level: "warn",
      direction: "below",
      headline: "稳币池越界 · 先核查锚定健康度再操作",
      reason: `${pairLabel}${devText} 跌破下限，当前 100% 持有较弱一侧稳定币。切忌在瞬时流动性失衡时割肉折价换出，应先确认是否发生基本面脱锚。`,
      options: [
        {
          label: "核查锚定后等待回归",
          action: "若仅为短时大额兑换导致的轻微脱锚，原地持有等待套利者拉回 1:1 即可避免锁亏",
        },
        {
          label: "异常脱锚果断止损",
          action: "若确认发行方或底层储备出现信用风险，立即撤池并分批换回高信用稳定币（USDC/USDG）",
        },
      ],
    };
  }

  // Case 3: 跌破下限 — 美股/港股/欧股 RWA 池
  if (isRwa) {
    const severeDev = absDev !== null && absDev > 2;
    const isSystemicRiskOff = !regime.rwaDecoupledSafe;

    if (isSystemicRiskOff) {
      return {
        level: "danger",
        direction: "below",
        headline: "美股 RWA 跌破下限 · 跨市场避险期严禁休市盲目调仓",
        reason: `${pairLabel}${devText} 跌破下限且当前处于系统性避险环境（美股期货均值 ${fmtSignedPct(regime.equityFuturesAvgChgPct)}），美股盘前盘后或港股休市时段链上流动性浅、滑点与价差严重失真，严禁在非正股交易时段盲目割肉重开。`,
        options: [
          {
            label: "等美股正盘再评估降仓",
            action: "先原地持仓避免非交易时段被套利盘收割；待美股/港股正盘开市、链上内外盘价差收敛后，再决定减仓换回稳币",
          },
          {
            label: "防御切换/暂停加仓",
            action: "严禁在系统性下跌中加码抄底，若需保留仓位优先等待波动收敛后再重设更宽区间",
          },
        ],
      };
    }

    return {
      level: "warn",
      direction: "below",
      headline: severeDev
        ? "RWA 池跌破下限 (>2%) · 严禁盘前/休市盲目调仓"
        : "RWA 池轻微跌破下限 · 美股大盘脱钩稳健，耐心等正盘定价",
      reason: severeDev
        ? `${pairLabel}${devText} 已偏离下限超 2%，尽管美股大盘整体仍相对脱钩安全，但需立即排查是否由个股除息或临近财报引发；美股盘前盘后与港股休市时段链上深度薄、价差失真，严禁在非正盘时段急于割半调仓。`
        : `${pairLabel}${devText} 仅小幅跌破下限，当前美股期货与加密风险相对脱钩。美股盘前盘后或港股休市期间极易出现虚跌漂移，切勿在非正盘时段盲目调仓。`,
      options: [
        {
          label: "等正盘回归 / 核查除息财报",
          action: severeDev
            ? "先核查该标的除息日与财报日历，等美股/港股正盘开盘后确认真实跌幅，若非基本面恶化可在现价上方挂单边修复"
            : "原地观望至正盘开市，多数 ≤2% 的休市漂移会在正盘套利下自动回归区间，无需产生无谓滑点",
        },
        {
          label: "正盘时段切换防御 RWA",
          action: "若确认个股破位或临近财报，待正盘流动性充足时撤出，转入低波动防御池（BRK.Bx / KOx / SPYx）",
        },
      ],
    };
  }

  // Case 4: 跌破下限 — 加密池处于高危/暴跌状态
  if (
    regime.regime === "CRYPTO_ISOLATED_CRASH" ||
    regime.regime === "BROAD_RISK_OFF" ||
    regime.regime === "MACRO_HIGH_RISK"
  ) {
    const nearestHigh = regime.upcomingHighEvents[0];
    const macroSuffix = nearestHigh
      ? `叠加 ${nearestHigh.title}（${fmtHoursUntil(nearestHigh.hoursUntil)}）将至，`
      : "";
    return {
      level: "danger",
      direction: "below",
      headline: "跌破下限 · 严禁低位割一半币重开双边",
      reason: `${pairLabel}${devText} 跌破下限后 V3 仓位已等价于 100% 现货（不再产生新的无常损失）。在恐慌低位强行卖出一半币换 U 重开双边，不仅立刻锁定永久亏损，${macroSuffix}高波动期极易遭遇二次双向拉锯穿仓。`,
      options: [
        {
          label: "风控降敞口",
          action:
            "撤出破位 LP，分批减仓至可承受仓位，腾出稳定币转入防御美股 RWA (BRK.Bx/KOx/SPYx) 或稳健生息",
        },
        {
          label: "长线持币观望",
          action:
            "原地持有或撤成现货不割肉，等波动收敛及宏观事件落地后，再考虑在现价上方挂单边慢慢止盈",
        },
      ],
    };
  }

  // Case 5: 跌破下限 — 加密池处于 NORMAL 常态
  const bonusStr =
    typeof poolBonusAprPct === "number" && Number.isFinite(poolBonusAprPct)
      ? `当前池子激励 APR 约 ${poolBonusAprPct.toFixed(1)}%`
      : "当前池子激励收益需结合手续费综合核对";

  return {
    level: "warn",
    direction: "below",
    headline: "跌破下限 · 先测算激励覆盖周期再决定是否调仓",
    reason: `${pairLabel}${devText} 跌破下限后等价于 100% 现货持币（无新增无常损失）。当前跨市场处于常态，${bonusStr}；在决定割一半币重开前，应对比重开滑点/锁亏成本与补贴回本天数。`,
    options: [
      {
        label: "等待回抽 / 上方挂单边",
        action:
          "若偏离不大或看好短线回抽，可原地等待回归区间，或撤成现货后在现价上方挂单边流动性，避免低位被动折价换 U",
      },
      {
        label: "核对补贴后宽区间重开",
        action:
          typeof poolBonusAprPct === "number" &&
          Number.isFinite(poolBonusAprPct) &&
          poolBonusAprPct >= 40
            ? `激励 APR（${poolBonusAprPct.toFixed(1)}%）较厚，若计划持续吃补贴且确认趋势企稳，可小仓位放宽区间重新入场`
            : "若激励 APR 不足以在数日内覆盖重开损耗，不建议频繁调仓，优先等待价格回抽或转投更高性价比池子",
      },
    ],
  };
}
