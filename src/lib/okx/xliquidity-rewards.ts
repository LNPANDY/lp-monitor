/**
 * OKX OnchainOS Web3 DeFi Open API v6 — X Layer 单池（按 investmentId / 池子地址）精准 OKX 奖励拉取引擎
 *
 * 官方接口文档：
 *   - POST https://web3.okx.com/api/v6/defi/user/asset/platform/list
 *   - POST https://web3.okx.com/api/v6/defi/user/asset/platform/detail
 *
 * 特点：
 *   1. 自动发现钱包在 X Layer (chainIndex=196) 上的 Uniswap V3/V4 等 LP 协议（自动过滤 Aave / Morpho 等非 LP 质押协议，零串账）
 *   2. 自动识别全部活跃池子的 investmentId（如 ETH-USDG -> 42007）、池子合约地址与仓位 tokenId 列表（如 #89973）
 *   3. 精准提取每个池子独立的 rewardDefiTokenInfo（OKX 奖励金），并按 (wallet, investmentId) 自动跟踪 Claim 回落以累加已领奖励
 */
import crypto from "crypto";
import { getDb } from "../db";
import { getSetting, setSetting } from "../db/settings";
import { OKX_XLAYER_POOLS } from "./xlayer-catalog";

const OKX_V6_BASE = "https://web3.okx.com";
const PATH_PLATFORM_LIST = "/api/v6/defi/user/asset/platform/list";
const PATH_PLATFORM_DETAIL = "/api/v6/defi/user/asset/platform/detail";

export const OKX_WEB3_API_KEY_SETTING = "okx_web3_api_key";
export const OKX_WEB3_SECRET_KEY_SETTING = "okx_web3_secret_key";
export const OKX_WEB3_PASSPHRASE_SETTING = "okx_web3_passphrase";

export interface OkxWeb3Credentials {
  apiKey: string;
  secretKey: string;
  passphrase: string;
  configured: boolean;
}

export interface OkxPoolRewardToken {
  symbol: string;
  amount: number;
  usd: number;
  address: string;
}

export interface OkxPoolRewardItem {
  investmentId: number;
  investmentName: string;
  platformName: string;
  analysisPlatformId: string;
  poolAddress: string; // 小写 0x...40hex（若可解析）
  specialPositionAssetKey: string;
  tokenIds: string[];
  /** 当前 OKX 待领取奖励（USD） */
  unclaimedUsd: number;
  /** 自动累计（或手动校准）的该池已领取 OKX 奖励（USD） */
  claimedUsd: number;
  /** 该池累计总 OKX 奖励 = claimedUsd + unclaimedUsd */
  totalUsd: number;
  tokens: OkxPoolRewardToken[];
}

export interface OkxWalletPoolsRewardsResult {
  configured: boolean;
  walletAddress: string;
  platformsDiscovered: { platformName: string; analysisPlatformId: string; isLp: boolean }[];
  pools: OkxPoolRewardItem[];
  updatedAt: string;
  error?: string;
}

interface PoolClaimTrackState {
  lastUnclaimedUsd: number;
  claimedUsd: number;
  updatedAt: string;
}

interface WalletCacheEntry {
  fetchedAt: number;
  result: OkxWalletPoolsRewardsResult;
}

const GLOBAL_V6_CACHE_KEY = "__lpMonitorOkxV6PoolRewards__";
const V6_CACHE_TTL_MS = 45_000;

function getCacheMap(): Record<string, WalletCacheEntry> {
  const g = globalThis as any;
  if (!g[GLOBAL_V6_CACHE_KEY]) g[GLOBAL_V6_CACHE_KEY] = {};
  return g[GLOBAL_V6_CACHE_KEY] as Record<string, WalletCacheEntry>;
}

export function invalidateOkxV6RewardsCache(): void {
  const g = globalThis as any;
  g[GLOBAL_V6_CACHE_KEY] = {};
}

export function getOkxWeb3Credentials(): OkxWeb3Credentials {
  const apiKey = (getSetting(OKX_WEB3_API_KEY_SETTING, "") || process.env.OKX_WEB3_API_KEY || "").trim();
  const secretKey = (getSetting(OKX_WEB3_SECRET_KEY_SETTING, "") || process.env.OKX_WEB3_SECRET_KEY || "").trim();
  const passphrase = (getSetting(OKX_WEB3_PASSPHRASE_SETTING, "") || process.env.OKX_WEB3_PASSPHRASE || "").trim();
  return {
    apiKey,
    secretKey,
    passphrase,
    configured: Boolean(apiKey && secretKey && passphrase),
  };
}

export function maskSecret(val: string): string {
  if (!val) return "";
  if (val.length <= 8) return "****";
  return `${val.slice(0, 4)}****${val.slice(-4)}`;
}

export function saveOkxWeb3Credentials(input: {
  apiKey?: string;
  secretKey?: string;
  passphrase?: string;
  clear?: boolean;
}): OkxWeb3Credentials {
  if (input.clear) {
    setSetting(OKX_WEB3_API_KEY_SETTING, "");
    setSetting(OKX_WEB3_SECRET_KEY_SETTING, "");
    setSetting(OKX_WEB3_PASSPHRASE_SETTING, "");
    invalidateOkxV6RewardsCache();
    return getOkxWeb3Credentials();
  }
  if (input.apiKey !== undefined && input.apiKey.trim() !== "") {
    setSetting(OKX_WEB3_API_KEY_SETTING, input.apiKey.trim());
  }
  if (input.secretKey !== undefined && input.secretKey.trim() !== "") {
    setSetting(OKX_WEB3_SECRET_KEY_SETTING, input.secretKey.trim());
  }
  if (input.passphrase !== undefined && input.passphrase.trim() !== "") {
    setSetting(OKX_WEB3_PASSPHRASE_SETTING, input.passphrase.trim());
  }
  invalidateOkxV6RewardsCache();
  return getOkxWeb3Credentials();
}

function poolClaimKey(walletLower: string, investmentId: number): string {
  return `okx_pool_claimed_${walletLower}_${investmentId}`;
}

export function loadPoolClaimState(walletLower: string, investmentId: number): PoolClaimTrackState {
  const raw = getSetting(poolClaimKey(walletLower, investmentId), "");
  if (raw) {
    try {
      const p = JSON.parse(raw);
      if (p && typeof p.claimedUsd === "number") {
        return {
          lastUnclaimedUsd: Number(p.lastUnclaimedUsd) || 0,
          claimedUsd: Math.max(0, Number(p.claimedUsd) || 0),
          updatedAt: String(p.updatedAt || ""),
        };
      }
    } catch {}
  }
  return { lastUnclaimedUsd: 0, claimedUsd: 0, updatedAt: "" };
}

export function savePoolClaimState(
  walletLower: string,
  investmentId: number,
  state: PoolClaimTrackState
): void {
  setSetting(poolClaimKey(walletLower, investmentId), JSON.stringify(state));
}

export function setManualPoolClaimedOkxBonus(
  walletAddress: string,
  investmentId: number,
  claimedUsd: number
): void {
  const w = walletAddress.trim().toLowerCase();
  const prev = loadPoolClaimState(w, investmentId);
  const nextClaimed = Math.max(0, Number(claimedUsd) || 0);
  savePoolClaimState(w, investmentId, {
    lastUnclaimedUsd: prev.lastUnclaimedUsd,
    claimedUsd: nextClaimed,
    updatedAt: new Date().toISOString(),
  });
  // 记录一条 delta=0 的基线校准快照，防止手动补录历史已领金额被误算作当前小时新增奖励
  recordOkxPoolRewardSnapshot({
    wallet: w,
    investmentId,
    poolName: "",
    poolAddress: "",
    unclaimedUsd: prev.lastUnclaimedUsd,
    claimedUsd: nextClaimed,
    totalUsd: prev.lastUnclaimedUsd + nextClaimed,
    tokens: [],
    isManualAdjust: true,
  });
  invalidateOkxV6RewardsCache();
}

/** 构造 OKX OnchainOS v6 标准 HMAC-SHA256 鉴权请求头并发起 POST 请求 */
async function postOkxV6(
  creds: OkxWeb3Credentials,
  requestPath: string,
  bodyObj: Record<string, unknown>,
  timeoutMs = 10_000
): Promise<{ ok: boolean; status: number; data?: any; error?: string }> {
  const timestamp = new Date().toISOString();
  const bodyStr = JSON.stringify(bodyObj);
  const preHash = `${timestamp}POST${requestPath}${bodyStr}`;
  const sign = crypto
    .createHmac("sha256", creds.secretKey)
    .update(preHash)
    .digest("base64");

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${OKX_V6_BASE}${requestPath}`, {
      method: "POST",
      signal: ctrl.signal,
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "OK-ACCESS-KEY": creds.apiKey,
        "OK-ACCESS-SIGN": sign,
        "OK-ACCESS-TIMESTAMP": timestamp,
        "OK-ACCESS-PASSPHRASE": creds.passphrase,
        "User-Agent": "lp-monitor/1.0",
      },
      body: bodyStr,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, status: res.status, error: `OKX 返回非 JSON (HTTP ${res.status}): ${text.slice(0, 120)}` };
    }
    const code = json?.code;
    if (res.ok && (code === 0 || code === "0")) {
      return { ok: true, status: res.status, data: json.data };
    }
    return {
      ok: false,
      status: res.status,
      error: `OKX API 错误 (code=${code ?? res.status}): ${json?.msg || json?.error_message || text.slice(0, 160)}`,
    };
  } catch (e: any) {
    return { ok: false, status: 0, error: e?.name === "AbortError" ? "请求 OKX API 超时" : (e?.message || String(e)) };
  } finally {
    clearTimeout(timer);
  }
}

/** 判断某 DeFi 协议是否属于流动性池（LP）协议，自动排除借贷/纯质押协议（如 Aave、Morpho） */
function isLpProtocolName(name: string): boolean {
  const n = (name || "").toLowerCase();
  if (/aave|morpho|compound|lido|pendle|ether\.?fi|spark|venus|kamino/i.test(n)) {
    return false;
  }
  return /uniswap|v3|v4|swap|dex|liquidity|pancake|sushi|velodrome|aerodrome|quickswap|curve/i.test(n);
}

/** 从 OKX specialPositionAssetKey（如 "196-0x315e...38ae-0x6e18...6d52"）提取池子合约地址 */
function extractPoolAddress(specialKey: string, investmentId: number): string {
  const parts = String(specialKey || "").split("-");
  const last = parts[parts.length - 1] || "";
  const m = last.match(/0x[0-9a-fA-F]{40}/);
  if (m) return m[0].toLowerCase();
  const cat = OKX_XLAYER_POOLS.find((p) => p.investmentId === investmentId);
  return cat ? cat.poolAddress.toLowerCase() : "";
}

/** 从 OKX investTokenBalanceVo 项中提取所有 OKX 活动奖励（仅取 rewardDefiTokenInfo，绝不混入 unclaimFeesDefiTokenInfo） */
function parseRewardDefiTokenInfos(item: any): { unclaimedUsd: number; tokens: OkxPoolRewardToken[] } {
  const rewardGroups: any[] = [];
  if (Array.isArray(item?.rewardDefiTokenInfo)) {
    rewardGroups.push(...item.rewardDefiTokenInfo);
  }
  // 某些协议也可能把 rewardDefiTokenInfo 挂在 positionList 元素上
  if (Array.isArray(item?.positionList)) {
    for (const pos of item.positionList) {
      if (Array.isArray(pos?.rewardDefiTokenInfo) && pos.rewardDefiTokenInfo.length > 0) {
        rewardGroups.push(...pos.rewardDefiTokenInfo);
      }
    }
  }

  const tokenMap = new Map<string, OkxPoolRewardToken>();
  let totalUsd = 0;

  for (const grp of rewardGroups) {
    // 跳过 UNLOCKED_PRINCIPAL / V3_FEE / LP_FEE 等非奖励项
    const rt = String(grp?.rewardType ?? "").toUpperCase();
    if (rt === "UNLOCKED_PRINCIPAL" || rt === "LP_FEE" || rt === "V3_FEE") continue;

    const baseList: any[] = Array.isArray(grp?.baseDefiTokenInfos) ? grp.baseDefiTokenInfos : [];
    if (baseList.length > 0) {
      for (const tk of baseList) {
        const sym = String(tk?.tokenSymbol || "USDG");
        const addr = String(tk?.tokenAddress || "").toLowerCase();
        const amt = Number(tk?.coinAmount) || 0;
        const usd = Number(tk?.currencyAmount) || 0;
        if (usd <= 0 && amt <= 0) continue;
        totalUsd += usd;
        const key = `${addr || sym}`;
        const prev = tokenMap.get(key);
        if (prev) {
          prev.amount += amt;
          prev.usd += usd;
        } else {
          tokenMap.set(key, { symbol: sym, amount: amt, usd, address: addr });
        }
      }
    } else if (Number(grp?.currencyAmount) > 0) {
      totalUsd += Number(grp.currencyAmount);
    }
  }

  return { unclaimedUsd: totalUsd, tokens: [...tokenMap.values()] };
}

/**
 * 通过 OKX OnchainOS DeFi API v6 自动拉取指定钱包在 X Layer 上所有 LP 池子的单池专属 OKX 奖励。
 */
export async function fetchOkxV6XLayerPoolRewards(
  walletAddress: string,
  opts?: { force?: boolean }
): Promise<OkxWalletPoolsRewardsResult> {
  const walletLower = (walletAddress || "").trim().toLowerCase();
  const now = Date.now();
  const creds = getOkxWeb3Credentials();

  if (!creds.configured || !/^0x[0-9a-f]{40}$/.test(walletLower)) {
    return {
      configured: creds.configured,
      walletAddress: walletLower,
      platformsDiscovered: [],
      pools: [],
      updatedAt: new Date(now).toISOString(),
    };
  }

  const cacheMap = getCacheMap();
  const hit = cacheMap[walletLower];
  if (!opts?.force && hit && now - hit.fetchedAt < V6_CACHE_TTL_MS) {
    return hit.result;
  }

  // Step 1: 发现该钱包在 X Layer (chainIndex="196") 上的所有 DeFi 协议
  const listRes = await postOkxV6(creds, PATH_PLATFORM_LIST, {
    walletAddressList: [{ chainIndex: "196", walletAddress: walletLower }],
  });
  if (!listRes.ok) {
    return {
      configured: true,
      walletAddress: walletLower,
      platformsDiscovered: [],
      pools: hit?.result.pools ?? [],
      updatedAt: new Date(now).toISOString(),
      error: listRes.error,
    };
  }

  const listData = listRes.data;
  const walletList: any[] = Array.isArray(listData)
    ? listData.flatMap((d) => d?.walletIdPlatformList ?? [])
    : Array.isArray(listData?.walletIdPlatformList)
      ? listData.walletIdPlatformList
      : [];

  const platformsDiscovered: { platformName: string; analysisPlatformId: string; isLp: boolean }[] = [];
  const seenPlat = new Set<string>();
  for (const w of walletList) {
    const plist: any[] = Array.isArray(w?.platformList) ? w.platformList : [];
    for (const p of plist) {
      const pid = String(p?.analysisPlatformId || "");
      const pname = String(p?.platformName || "");
      if (!pid || seenPlat.has(pid)) continue;
      seenPlat.add(pid);
      platformsDiscovered.push({
        platformName: pname,
        analysisPlatformId: pid,
        isLp: isLpProtocolName(pname),
      });
    }
  }

  const lpPlatforms = platformsDiscovered.filter((p) => p.isLp);
  if (lpPlatforms.length === 0) {
    const emptyRes: OkxWalletPoolsRewardsResult = {
      configured: true,
      walletAddress: walletLower,
      platformsDiscovered,
      pools: [],
      updatedAt: new Date(now).toISOString(),
    };
    cacheMap[walletLower] = { fetchedAt: now, result: emptyRes };
    return emptyRes;
  }

  // Step 2: 拉取所有 LP 协议的持仓与单池专属 OKX 奖励明细
  const detailRes = await postOkxV6(creds, PATH_PLATFORM_DETAIL, {
    walletAddressList: [{ chainIndex: "196", walletAddress: walletLower }],
    platformList: lpPlatforms.map((p) => ({
      chainIndex: "196",
      analysisPlatformId: p.analysisPlatformId,
    })),
  });
  if (!detailRes.ok) {
    return {
      configured: true,
      walletAddress: walletLower,
      platformsDiscovered,
      pools: hit?.result.pools ?? [],
      updatedAt: new Date(now).toISOString(),
      error: detailRes.error,
    };
  }

  const detailData = detailRes.data;
  const detailWrappers: any[] = Array.isArray(detailData) ? detailData : detailData ? [detailData] : [];
  const pools: OkxPoolRewardItem[] = [];
  const seenInv = new Set<string>();

  for (const wrap of detailWrappers) {
    const wDetails: any[] = Array.isArray(wrap?.walletIdPlatformDetailList)
      ? wrap.walletIdPlatformDetailList
      : wrap?.networkHoldVoList
        ? [wrap]
        : [];

    for (const wd of wDetails) {
      const netList: any[] = Array.isArray(wd?.networkHoldVoList) ? wd.networkHoldVoList : [];
      for (const net of netList) {
        if (net?.chainIndex && String(net.chainIndex) !== "196") continue;
        const invList: any[] = Array.isArray(net?.investTokenBalanceVoList)
          ? net.investTokenBalanceVoList
          : [];
        for (const item of invList) {
          // 仅保留流动性池类投资品（investType=2 或带 positionList）
          const hasPositions = Array.isArray(item?.positionList) && item.positionList.length > 0;
          const isLpType =
            Number(item?.investType) === 2 ||
            String(item?.investName || "").includes("流动") ||
            /liquidity/i.test(String(item?.investName || "")) ||
            hasPositions;
          if (!isLpType) continue;

          const investmentId = Number(item?.investmentId) || 0;
          const specialKey = String(item?.specialPositionAssetKey || "");
          const dedupKey = `${investmentId}:${specialKey}`;
          if (seenInv.has(dedupKey)) continue;
          seenInv.add(dedupKey);

          const poolAddress = extractPoolAddress(specialKey, investmentId);
          const tokenIds: string[] = Array.isArray(item?.positionList)
            ? item.positionList
                .map((pos: any) => String(pos?.tokenId ?? "").trim())
                .filter(Boolean)
            : [];
          const { unclaimedUsd, tokens } = parseRewardDefiTokenInfos(item);

          // 按 (wallet, investmentId) 自动跟踪 Claim 回落以累加已领取 OKX 奖励
          let claimedUsd = 0;
          if (investmentId > 0) {
            const st = loadPoolClaimState(walletLower, investmentId);
            claimedUsd = st.claimedUsd;
            if (st.lastUnclaimedUsd > 0.05 && unclaimedUsd < st.lastUnclaimedUsd * 0.5) {
              claimedUsd += Math.max(0, st.lastUnclaimedUsd - unclaimedUsd);
            }
            if (
              Math.abs(st.lastUnclaimedUsd - unclaimedUsd) > 1e-6 ||
              Math.abs(st.claimedUsd - claimedUsd) > 1e-6
            ) {
              savePoolClaimState(walletLower, investmentId, {
                lastUnclaimedUsd: unclaimedUsd,
                claimedUsd,
                updatedAt: new Date(now).toISOString(),
              });
            }
          }

          const platName =
            String(item?.investLogo?.bottomRightLogoList?.[0]?.tokenName || "") ||
            lpPlatforms[0]?.platformName ||
            "Uniswap V3";

          const poolItem: OkxPoolRewardItem = {
            investmentId,
            investmentName: String(item?.investmentName || ""),
            platformName: platName,
            analysisPlatformId: lpPlatforms[0]?.analysisPlatformId || "",
            poolAddress,
            specialPositionAssetKey: specialKey,
            tokenIds,
            unclaimedUsd,
            claimedUsd,
            totalUsd: claimedUsd + unclaimedUsd,
            tokens,
          };
          pools.push(poolItem);

          if (investmentId > 0) {
            recordOkxPoolRewardSnapshot({
              wallet: walletLower,
              investmentId,
              poolName: poolItem.investmentName,
              poolAddress,
              unclaimedUsd,
              claimedUsd,
              totalUsd: poolItem.totalUsd,
              tokens,
              sampledAtMs: now,
            });
          }
        }
      }
    }
  }

  const result: OkxWalletPoolsRewardsResult = {
    configured: true,
    walletAddress: walletLower,
    platformsDiscovered,
    pools,
    updatedAt: new Date(now).toISOString(),
  };

  cacheMap[walletLower] = { fetchedAt: now, result };
  return result;
}

// ==================== 单池奖励定时探测与 24h 逐小时 / 每日统计引擎 ====================

export const OKX_REWARD_PROBE_INTERVAL_MS = 10 * 60_000; // 后台每 10 分钟探测一次
const OKX_HEARTBEAT_INTERVAL_MS = 60 * 60_000; // 无增量时每小时写 1 条心跳快照，控制表体积
const GLOBAL_PROBE_TS_KEY = "__lpMonitorOkxLastAutoProbeMs__";

export function getLastOkxAutoProbeMs(): number {
  const g = globalThis as any;
  return Number(g[GLOBAL_PROBE_TS_KEY]) || 0;
}

function setLastOkxAutoProbeMs(ms: number): void {
  const g = globalThis as any;
  g[GLOBAL_PROBE_TS_KEY] = ms;
}

interface SnapshotRow {
  id: number;
  wallet: string;
  investment_id: number;
  pool_name: string;
  pool_address: string;
  unclaimed_usd: number;
  claimed_usd: number;
  total_usd: number;
  delta_usd: number;
  tokens_json: string;
  sampled_at: number;
}

/**
 * 写入单池 OKX 奖励快照（智能去噪）：
 *  - 首次探测：落初始基线（delta_usd = 0），历史已累积奖励不计入本小时增量；
 *  - 检测到新结算（totalUsd 增量 >= $0.0005）：立即落一条增量记录；
 *  - 手动补录已领（isManualAdjust=true）：落 delta_usd = 0 校准基线，防止虚增；
 *  - 数值未变化时：每小时最多写 1 条心跳记录，区分「已监测但本小时 $0」与「尚未开始监测」。
 */
export function recordOkxPoolRewardSnapshot(input: {
  wallet: string;
  investmentId: number;
  poolName: string;
  poolAddress: string;
  unclaimedUsd: number;
  claimedUsd: number;
  totalUsd: number;
  tokens: OkxPoolRewardToken[];
  sampledAtMs?: number;
  isManualAdjust?: boolean;
}): { inserted: boolean; deltaUsd: number } {
  const walletLower = (input.wallet || "").trim().toLowerCase();
  const invId = Number(input.investmentId) || 0;
  if (!/^0x[0-9a-f]{40}$/.test(walletLower) || invId <= 0) {
    return { inserted: false, deltaUsd: 0 };
  }

  const now = input.sampledAtMs ?? Date.now();
  const unclaimed = Math.max(0, Number(input.unclaimedUsd) || 0);
  const claimed = Math.max(0, Number(input.claimedUsd) || 0);
  const total = Math.max(0, Number(input.totalUsd) || unclaimed + claimed);

  try {
    const db = getDb();
    const prev = db
      .prepare(
        `SELECT id, pool_name, pool_address, unclaimed_usd, claimed_usd, total_usd, delta_usd, sampled_at
         FROM okx_reward_snapshots
         WHERE wallet = ? AND investment_id = ?
         ORDER BY sampled_at DESC, id DESC
         LIMIT 1`
      )
      .get(walletLower, invId) as SnapshotRow | undefined;

    const poolName = input.poolName || prev?.pool_name || "";
    const poolAddr = input.poolAddress || prev?.pool_address || "";
    const tokensJson = JSON.stringify(input.tokens || []);

    const insertStmt = db.prepare(
      `INSERT INTO okx_reward_snapshots
        (wallet, investment_id, pool_name, pool_address, unclaimed_usd, claimed_usd, total_usd, delta_usd, tokens_json, sampled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    if (!prev || input.isManualAdjust) {
      insertStmt.run(walletLower, invId, poolName, poolAddr, unclaimed, claimed, total, 0, tokensJson, now);
      return { inserted: true, deltaUsd: 0 };
    }

    const rawDelta = total - prev.total_usd;
    if (rawDelta >= 0.0005) {
      const deltaUsd = Number(rawDelta.toFixed(6));
      insertStmt.run(walletLower, invId, poolName, poolAddr, unclaimed, claimed, total, deltaUsd, tokensJson, now);
      return { inserted: true, deltaUsd };
    }

    // 数值未增加（或 Claim 后总量保持不变）：若发生 Claim 变化或距上次快照满 1 小时则写心跳
    const unclaimedChanged = Math.abs(unclaimed - prev.unclaimed_usd) >= 0.01;
    const heartbeatDue = now - prev.sampled_at >= OKX_HEARTBEAT_INTERVAL_MS;
    if (unclaimedChanged || heartbeatDue) {
      insertStmt.run(walletLower, invId, poolName, poolAddr, unclaimed, claimed, Math.max(total, prev.total_usd), 0, tokensJson, now);
      return { inserted: true, deltaUsd: 0 };
    }

    return { inserted: false, deltaUsd: 0 };
  } catch (e) {
    console.error("[okx-rewards] record snapshot failed:", e);
    return { inserted: false, deltaUsd: 0 };
  }
}

export interface OkxRewardProbeSummary {
  skipped: boolean;
  walletsChecked: number;
  poolsRecorded: number;
  error?: string;
}

/**
 * 后台每 10 分钟探测一次所有启用的 X Layer 钱包的 OKX 单池奖励并自动落盘快照。
 * 由 enhanced-scheduler 定时驱动，即使未打开前端页面也能 7×24 完整记录每小时结算数据。
 */
export async function probeAllXLayerOkxRewards(opts?: {
  force?: boolean;
  minIntervalMs?: number;
}): Promise<OkxRewardProbeSummary> {
  const creds = getOkxWeb3Credentials();
  if (!creds.configured) {
    return { skipped: true, walletsChecked: 0, poolsRecorded: 0 };
  }

  const now = Date.now();
  const minInterval = opts?.minIntervalMs ?? OKX_REWARD_PROBE_INTERVAL_MS;
  const last = getLastOkxAutoProbeMs();
  if (!opts?.force && last > 0 && now - last < minInterval) {
    return { skipped: true, walletsChecked: 0, poolsRecorded: 0 };
  }

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT DISTINCT LOWER(w.address) AS address
       FROM wallets w
       JOIN chains c ON c.id = w.chain_id_ref
       WHERE c.chain_id = 196 AND w.enabled = 1`
    )
    .all() as { address: string }[];
  const wallets = rows.map((r) => r.address).filter((a) => /^0x[0-9a-f]{40}$/.test(a));
  if (wallets.length === 0) {
    return { skipped: true, walletsChecked: 0, poolsRecorded: 0 };
  }

  setLastOkxAutoProbeMs(now);
  try {
    const results = await Promise.all(
      wallets.map((w) => fetchOkxV6XLayerPoolRewards(w, { force: true }))
    );
    const poolsRecorded = results.reduce((s, r) => s + r.pools.length, 0);
    const firstErr = results.find((r) => r.error)?.error;
    return {
      skipped: false,
      walletsChecked: wallets.length,
      poolsRecorded,
      error: firstErr,
    };
  } catch (e: any) {
    return {
      skipped: false,
      walletsChecked: wallets.length,
      poolsRecorded: 0,
      error: e?.message || String(e),
    };
  }
}

export interface OkxHourlyRewardBucket {
  hourStartMs: number;
  hourLabel: string;     // "11-30 18:00" (UTC+8)
  shortHour: string;     // "18:00"
  earnedUsd: number;
  endTotalUsd: number | null;
  settlements: number;
  hasData: boolean;
  isCurrentHour: boolean;
}

export interface OkxDailyRewardBucket {
  date: string;          // "2026-11-30" (UTC+8)
  earnedUsd: number;
  settledHours: number;
  avgPerSettledHourUsd: number;
  endTotalUsd: number;
  isToday: boolean;
  isFirstDay: boolean;
}

export interface OkxRewardSettlementEvent {
  sampledAtMs: number;
  timeLabel: string;     // "11-30 18:06" (UTC+8)
  deltaUsd: number;
  totalUsd: number;
  unclaimedUsd: number;
}

export interface OkxPoolRewardHistoryResponse {
  walletAddress: string;
  investmentId: number;
  poolName: string;
  currentUnclaimedUsd: number;
  currentClaimedUsd: number;
  currentTotalUsd: number;
  baselineTotalUsd: number;
  trackedEarnedTotalUsd: number;
  last24hEarnedUsd: number;
  trackedHours24h: number;
  avgPerHour24hUsd: number;
  projectedDailyUsd: number;
  firstSampledAtMs: number | null;
  lastSampledAtMs: number | null;
  lastAutoProbeAtMs: number;
  probeIntervalMin: number;
  totalSnapshots: number;
  hourly24h: OkxHourlyRewardBucket[];
  dailyHistory: OkxDailyRewardBucket[];
  recentEvents: OkxRewardSettlementEvent[];
}

const UTC8_OFFSET_MS = 8 * 3600_000;

function fmtUtc8(ms: number): { date: string; hm: string; mdhm: string; hourStartMs: number } {
  const d = new Date(ms + UTC8_OFFSET_MS);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  const hr = String(d.getUTCHours()).padStart(2, "0");
  const mn = String(d.getUTCMinutes()).padStart(2, "0");
  const hourStartMs = Date.UTC(y, d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), 0, 0) - UTC8_OFFSET_MS;
  return {
    date: `${y}-${mo}-${da}`,
    hm: `${hr}:${mn}`,
    mdhm: `${mo}-${da} ${hr}:${mn}`,
    hourStartMs,
  };
}

/**
 * 聚合某钱包在指定 OKX 池子（investmentId）的：
 *  1. 最近 24 小时逐小时奖励统计（UTC+8 整点分桶）
 *  2. 自统计以来每天的奖励汇总（UTC+8 自然日分桶）
 *  3. 最近 15 次实际结算明细事件
 */
export function getOkxPoolRewardHistory(
  walletAddress: string,
  investmentId: number
): OkxPoolRewardHistoryResponse {
  const walletLower = (walletAddress || "").trim().toLowerCase();
  const invId = Number(investmentId) || 0;
  const now = Date.now();
  const nowUtc8 = fmtUtc8(now);
  const currentHourStartMs = nowUtc8.hourStartMs;

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, wallet, investment_id, pool_name, pool_address,
              unclaimed_usd, claimed_usd, total_usd, delta_usd, tokens_json, sampled_at
       FROM okx_reward_snapshots
       WHERE wallet = ? AND investment_id = ?
       ORDER BY sampled_at ASC, id ASC`
    )
    .all(walletLower, invId) as SnapshotRow[];

  const first = rows[0] ?? null;
  const last = rows[rows.length - 1] ?? null;
  const firstMs = first ? first.sampled_at : null;
  const lastMs = last ? last.sampled_at : null;

  // 1. 构建近 24 小时逐小时分桶（从 currentHourStartMs - 23h 到 currentHourStartMs）
  const hourly24h: OkxHourlyRewardBucket[] = [];
  for (let i = 23; i >= 0; i--) {
    const hStart = currentHourStartMs - i * 3600_000;
    const hEnd = hStart + 3600_000;
    const f = fmtUtc8(hStart);
    const inBucket = rows.filter((r) => r.sampled_at >= hStart && r.sampled_at < hEnd);
    const earned = inBucket.reduce((s, r) => s + (Number(r.delta_usd) || 0), 0);
    const settlements = inBucket.filter((r) => (Number(r.delta_usd) || 0) >= 0.0005).length;
    // 该小时末（或之前最近一次）的累计总额
    let endTotal: number | null = null;
    for (let k = rows.length - 1; k >= 0; k--) {
      if (rows[k].sampled_at < hEnd) {
        endTotal = rows[k].total_usd;
        break;
      }
    }
    const hasData = firstMs !== null && hEnd > firstMs;
    hourly24h.push({
      hourStartMs: hStart,
      hourLabel: f.mdhm,
      shortHour: f.hm,
      earnedUsd: Number(earned.toFixed(4)),
      endTotalUsd: endTotal !== null ? Number(endTotal.toFixed(4)) : null,
      settlements,
      hasData,
      isCurrentHour: i === 0,
    });
  }

  const last24hEarnedUsd = Number(
    hourly24h.reduce((s, h) => s + h.earnedUsd, 0).toFixed(4)
  );
  // 若刚开始记录（例如跑了 2.8h 但已经吃满 3 个整点结算），分母至少取已结算小时数，避免首日虚高
  const elapsedSinceFirstHours =
    firstMs !== null ? Math.max(0.25, Math.min(24, (now - firstMs) / 3600_000)) : 0;
  const settledHours24h = hourly24h.filter((h) => h.earnedUsd >= 0.0005).length;
  const effectiveHours24h =
    firstMs !== null ? Math.min(24, Math.max(settledHours24h, elapsedSinceFirstHours)) : 0;
  const trackedHours24h = hourly24h.filter((h) => h.hasData).length;
  const avgPerHour24hUsd =
    effectiveHours24h > 0 ? Number((last24hEarnedUsd / effectiveHours24h).toFixed(4)) : 0;
  const projectedDailyUsd = Number((avgPerHour24hUsd * 24).toFixed(2));

  // 2. 按 UTC+8 自然日汇总自统计以来的每日数据
  const dayMap = new Map<
    string,
    { earnedUsd: number; settledHourKeys: Set<number>; endTotalUsd: number }
  >();
  for (const r of rows) {
    const f = fmtUtc8(r.sampled_at);
    let entry = dayMap.get(f.date);
    if (!entry) {
      entry = { earnedUsd: 0, settledHourKeys: new Set<number>(), endTotalUsd: r.total_usd };
      dayMap.set(f.date, entry);
    }
    const d = Number(r.delta_usd) || 0;
    entry.earnedUsd += d;
    if (d >= 0.0005) entry.settledHourKeys.add(f.hourStartMs);
    entry.endTotalUsd = r.total_usd;
  }

  const firstDateStr = firstMs !== null ? fmtUtc8(firstMs).date : "";
  const dailyHistory: OkxDailyRewardBucket[] = Array.from(dayMap.entries())
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([date, info]) => {
      const settledHours = info.settledHourKeys.size;
      const earnedUsd = Number(info.earnedUsd.toFixed(4));
      return {
        date,
        earnedUsd,
        settledHours,
        avgPerSettledHourUsd:
          settledHours > 0 ? Number((earnedUsd / settledHours).toFixed(4)) : 0,
        endTotalUsd: Number(info.endTotalUsd.toFixed(4)),
        isToday: date === nowUtc8.date,
        isFirstDay: date === firstDateStr,
      };
    });

  // 3. 最近 15 条真实结算增量事件（精确到分钟，方便核对 OKX 每小时实际发奖时刻）
  const recentEvents: OkxRewardSettlementEvent[] = rows
    .filter((r) => (Number(r.delta_usd) || 0) >= 0.0005)
    .slice(-15)
    .reverse()
    .map((r) => ({
      sampledAtMs: r.sampled_at,
      timeLabel: fmtUtc8(r.sampled_at).mdhm,
      deltaUsd: Number((Number(r.delta_usd) || 0).toFixed(4)),
      totalUsd: Number((Number(r.total_usd) || 0).toFixed(4)),
      unclaimedUsd: Number((Number(r.unclaimed_usd) || 0).toFixed(4)),
    }));

  const trackedEarnedTotalUsd = Number(
    rows.reduce((s, r) => s + (Number(r.delta_usd) || 0), 0).toFixed(4)
  );
  const currentTotalUsd = last ? Number(last.total_usd.toFixed(4)) : 0;
  const baselineTotalUsd = first
    ? Number(Math.max(0, currentTotalUsd - trackedEarnedTotalUsd).toFixed(4))
    : 0;

  return {
    walletAddress: walletLower,
    investmentId: invId,
    poolName: last?.pool_name || first?.pool_name || "",
    currentUnclaimedUsd: last ? Number(last.unclaimed_usd.toFixed(4)) : 0,
    currentClaimedUsd: last ? Number(last.claimed_usd.toFixed(4)) : 0,
    currentTotalUsd,
    baselineTotalUsd,
    trackedEarnedTotalUsd,
    last24hEarnedUsd,
    trackedHours24h,
    avgPerHour24hUsd,
    projectedDailyUsd,
    firstSampledAtMs: firstMs,
    lastSampledAtMs: lastMs,
    lastAutoProbeAtMs: getLastOkxAutoProbeMs(),
    probeIntervalMin: Math.round(OKX_REWARD_PROBE_INTERVAL_MS / 60_000),
    totalSnapshots: rows.length,
    hourly24h,
    dailyHistory,
    recentEvents,
  };
}
