/**
 * OKX Boost X-Liquidity 实时账户奖励只读同步器
 *
 * 通过 OKX Web3 公开只读接口（无需登录 Cookie / 私钥 / 签名，仅需多链 accountId UUID）：
 *   1. GET /priapi/v1/dapp/boost/x-liquidity/activity?navName=event&accountId=<UUID>
 *      -> 返回 totalRewardUsd（累计总奖励，Claim 后不归零，严格单调递增）与 claimableRewardUsd（当前可领取奖励）
 *   2. GET /priapi/v1/dapp/boost/x-liquidity/campaigns?accountId=<UUID>
 *      -> 自动识别当前正在进行的 Liquidity Rewards 期数（如 Phase 6 / Phase 7）与截止时间
 */
import { getSetting, setSetting } from "../db/settings";

export const OKX_BOOST_ACCOUNT_ID_KEY = "okx_boost_account_id";

export interface OkxAccountRewardsSnapshot {
  configured: boolean;
  accountId: string;
  /** 账户累计 OKX X-Liquidity 总奖励（USD，已领 + 待领，Claim 后不会下降） */
  totalRewardUsd: number;
  /** 当前可领取奖励（USD） */
  claimableRewardUsd: number;
  /** 已领取奖励（USD = total - claimable） */
  claimedRewardUsd: number;
  /** 当前活跃 LP 奖励活动期数名（自动识别 Phase 6 / Phase 7 等） */
  activeLpPhaseName: string | null;
  /** 当前活跃 LP 奖励活动结束时间戳（ms） */
  activeLpPhaseEndMs: number | null;
  updatedAt: string;
  error?: string;
}

interface CacheState {
  accountId: string;
  fetchedAt: number;
  snapshot: OkxAccountRewardsSnapshot | null;
  campaignsFetchedAt: number;
  activeLpPhaseName: string | null;
  activeLpPhaseEndMs: number | null;
}

const GLOBAL_CACHE_KEY = "__lpMonitorOkxAccountRewards__";
const REWARDS_CACHE_TTL_MS = 45_000;
const CAMPAIGNS_CACHE_TTL_MS = 5 * 60_000;

function getCache(): CacheState {
  const g = globalThis as any;
  if (!g[GLOBAL_CACHE_KEY]) {
    g[GLOBAL_CACHE_KEY] = {
      accountId: "",
      fetchedAt: 0,
      snapshot: null,
      campaignsFetchedAt: 0,
      activeLpPhaseName: null,
      activeLpPhaseEndMs: null,
    } as CacheState;
  }
  return g[GLOBAL_CACHE_KEY] as CacheState;
}

export function getOkxBoostAccountId(): string {
  return (getSetting(OKX_BOOST_ACCOUNT_ID_KEY, "") || "").trim();
}

export function setOkxBoostAccountId(accountId: string): string {
  const clean = (accountId || "").trim();
  setSetting(OKX_BOOST_ACCOUNT_ID_KEY, clean);
  invalidateOkxAccountRewardsCache();
  return clean;
}

export function invalidateOkxAccountRewardsCache(): void {
  const c = getCache();
  c.fetchedAt = 0;
  c.snapshot = null;
}

async function fetchJson(url: string, timeoutMs = 8_000): Promise<any | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      cache: "no-store",
      headers: {
        "User-Agent": "Mozilla/5.0",
        platform: "web",
      },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchOkxAccountRewards(opts?: {
  force?: boolean;
  accountIdOverride?: string;
}): Promise<OkxAccountRewardsSnapshot> {
  const accountId = (opts?.accountIdOverride ?? getOkxBoostAccountId()).trim();
  const now = Date.now();
  const empty: OkxAccountRewardsSnapshot = {
    configured: false,
    accountId: "",
    totalRewardUsd: 0,
    claimableRewardUsd: 0,
    claimedRewardUsd: 0,
    activeLpPhaseName: null,
    activeLpPhaseEndMs: null,
    updatedAt: new Date(now).toISOString(),
  };
  if (!accountId) return empty;

  const cache = getCache();
  if (
    !opts?.force &&
    cache.snapshot &&
    cache.accountId === accountId &&
    now - cache.fetchedAt < REWARDS_CACHE_TTL_MS
  ) {
    return cache.snapshot;
  }

  const needCampaigns =
    opts?.force ||
    !cache.activeLpPhaseName ||
    now - cache.campaignsFetchedAt > CAMPAIGNS_CACHE_TTL_MS;

  const [actRes, campRes] = await Promise.all([
    fetchJson(
      `https://web3.okx.com/priapi/v1/dapp/boost/x-liquidity/activity?navName=event&accountId=${encodeURIComponent(accountId)}&t=${now}`
    ),
    needCampaigns
      ? fetchJson(
          `https://web3.okx.com/priapi/v1/dapp/boost/x-liquidity/campaigns?accountId=${encodeURIComponent(accountId)}&t=${now}`
        )
      : Promise.resolve(null),
  ]);

  if (campRes?.code === 0 && Array.isArray(campRes?.data?.campaigns)) {
    const camps = campRes.data.campaigns as any[];
    // 优先选正在进行（activityStatus === 3 且未过期）的 Liquidity Rewards 期数，否则选最新一期 Liquidity Rewards
    const lpCamps = camps
      .filter((c) => typeof c?.name === "string" && /liquidity rewards/i.test(c.name) && !/meme/i.test(c.name))
      .sort((a, b) => (Number(b.endTime) || 0) - (Number(a.endTime) || 0));
    const active = lpCamps.find((c) => c.activityStatus === 3 && Number(c.endTime) > now) ?? lpCamps[0];
    if (active) {
      cache.activeLpPhaseName = String(active.name || "");
      cache.activeLpPhaseEndMs = Number(active.endTime) || null;
      cache.campaignsFetchedAt = now;
    }
  }

  if (!actRes || actRes.code !== 0 || !actRes.data) {
    return {
      configured: true,
      accountId,
      totalRewardUsd: cache.snapshot?.totalRewardUsd ?? 0,
      claimableRewardUsd: cache.snapshot?.claimableRewardUsd ?? 0,
      claimedRewardUsd: cache.snapshot?.claimedRewardUsd ?? 0,
      activeLpPhaseName: cache.activeLpPhaseName,
      activeLpPhaseEndMs: cache.activeLpPhaseEndMs,
      updatedAt: new Date(now).toISOString(),
      error: actRes?.msg || "无法连接 OKX Boost X-Liquidity 接口",
    };
  }

  const totalRewardUsd = Number(actRes.data.totalRewardUsd) || 0;
  const claimableRewardUsd = Number(actRes.data.claimableRewardUsd) || 0;
  const claimedRewardUsd = Math.max(0, totalRewardUsd - claimableRewardUsd);

  const snap: OkxAccountRewardsSnapshot = {
    configured: true,
    accountId,
    totalRewardUsd,
    claimableRewardUsd,
    claimedRewardUsd,
    activeLpPhaseName: cache.activeLpPhaseName,
    activeLpPhaseEndMs: cache.activeLpPhaseEndMs,
    updatedAt: new Date(now).toISOString(),
  };

  cache.accountId = accountId;
  cache.fetchedAt = now;
  cache.snapshot = snap;
  return snap;
}
