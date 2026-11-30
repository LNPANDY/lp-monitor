import { ok, fail, getBody } from "@/lib/api";
import { getDb } from "@/lib/db";
import {
  fetchOkxV6XLayerPoolRewards,
  getOkxWeb3Credentials,
  maskSecret,
  saveOkxWeb3Credentials,
  setManualPoolClaimedOkxBonus,
  type OkxWalletPoolsRewardsResult,
} from "@/lib/okx/xliquidity-rewards";
import { invalidatePositionFeesCache } from "@/lib/monitor/position-fees";

export const dynamic = "force-dynamic";

function loadEnabledXLayerWallets(): string[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT DISTINCT LOWER(w.address) AS address
       FROM wallets w
       JOIN chains c ON c.id = w.chain_id_ref
       WHERE c.chain_id = 196 AND w.enabled = 1`
    )
    .all() as { address: string }[];
  return rows.map((r) => r.address).filter((a) => /^0x[0-9a-f]{40}$/.test(a));
}

/** 返回 OKX Web3 Open API v6 配置状态（脱敏，不返回明文 Secret/Passphrase）及可选的单池奖励快照。 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const withPools = url.searchParams.get("pools") === "1";
  const force = url.searchParams.get("force") === "1";
  const walletParam = (url.searchParams.get("wallet") || "").trim().toLowerCase();

  try {
    const creds = getOkxWeb3Credentials();
    let walletsResults: OkxWalletPoolsRewardsResult[] = [];
    if (withPools && creds.configured) {
      const wallets = /^0x[0-9a-f]{40}$/.test(walletParam)
        ? [walletParam]
        : loadEnabledXLayerWallets();
      walletsResults = await Promise.all(
        wallets.map((w) => fetchOkxV6XLayerPoolRewards(w, { force }))
      );
    }

    return ok({
      configured: creds.configured,
      apiKeyMasked: maskSecret(creds.apiKey),
      hasSecretKey: Boolean(creds.secretKey),
      hasPassphrase: Boolean(creds.passphrase),
      xlayerWallets: loadEnabledXLayerWallets(),
      walletsResults,
    });
  } catch (e: any) {
    return fail(e?.message ?? "读取 OKX Web3 API 状态失败", 500);
  }
}

/** 保存/清空 OKX Web3 API 凭证、测试拉取 X Layer 单池奖励，或校准某池已领 OKX 奖励。 */
export async function POST(req: Request) {
  const b = await getBody<{
    action?: string;
    apiKey?: string;
    secretKey?: string;
    passphrase?: string;
    walletAddress?: string;
    investmentId?: number;
    claimedUsd?: number;
  }>(req).catch(() => ({} as any));

  const action = b.action || "save_keys";

  try {
    if (action === "clear_keys") {
      saveOkxWeb3Credentials({ clear: true });
      invalidatePositionFeesCache();
      return ok({ configured: false, apiKeyMasked: "", hasSecretKey: false, hasPassphrase: false });
    }

    if (action === "set_pool_claimed") {
      const w = String(b.walletAddress || "").trim().toLowerCase();
      const invId = Number(b.investmentId);
      if (!/^0x[0-9a-f]{40}$/.test(w) || !Number.isFinite(invId) || invId <= 0) {
        return fail("缺少有效的钱包地址或 investmentId", 400);
      }
      setManualPoolClaimedOkxBonus(w, invId, Number(b.claimedUsd) || 0);
      invalidatePositionFeesCache();
      const res = await fetchOkxV6XLayerPoolRewards(w, { force: true });
      return ok(res);
    }

    if (action === "save_keys") {
      saveOkxWeb3Credentials({
        apiKey: b.apiKey,
        secretKey: b.secretKey,
        passphrase: b.passphrase,
      });
      invalidatePositionFeesCache();
    }

    const creds = getOkxWeb3Credentials();
    if (!creds.configured) {
      return fail("请完整填写 OKX API Key、Secret Key 和 Passphrase", 400);
    }

    const customWallet = String(b.walletAddress || "").trim().toLowerCase();
    const wallets = /^0x[0-9a-f]{40}$/.test(customWallet)
      ? [customWallet]
      : loadEnabledXLayerWallets();

    const walletsResults = await Promise.all(
      wallets.map((w) => fetchOkxV6XLayerPoolRewards(w, { force: true }))
    );

    const firstErr = walletsResults.find((r) => r.error)?.error;
    return ok({
      configured: creds.configured,
      apiKeyMasked: maskSecret(creds.apiKey),
      hasSecretKey: Boolean(creds.secretKey),
      hasPassphrase: Boolean(creds.passphrase),
      xlayerWallets: loadEnabledXLayerWallets(),
      walletsResults,
      testError: firstErr || null,
    });
  } catch (e: any) {
    return fail(e?.message ?? "OKX API 操作失败", 500);
  }
}
