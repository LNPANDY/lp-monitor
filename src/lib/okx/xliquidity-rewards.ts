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
  savePoolClaimState(w, investmentId, {
    lastUnclaimedUsd: prev.lastUnclaimedUsd,
    claimedUsd: Math.max(0, Number(claimedUsd) || 0),
    updatedAt: new Date().toISOString(),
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

          pools.push({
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
          });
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
