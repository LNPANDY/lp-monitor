"use client";

import { useEffect, useId, useRef, useState } from "react";
import useSWR from "swr";
import { fetcher } from "@/components/util";
import type { OkxPoolRewardHistoryResponse } from "@/lib/okx/xliquidity-rewards";

export interface OkxRewardHistoryTarget {
  walletAddress: string;
  investmentId: number;
  poolName?: string;
}

interface HistoryApiData extends OkxPoolRewardHistoryResponse {
  probeError?: string | null;
}

function fmtUsd(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return "$0.00";
  return `$${v.toFixed(digits)}`;
}

function fmtRelTime(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return "尚未探测";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}秒前`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}小时前`;
  return `${Math.floor(hr / 24)}天前`;
}

function fmtUtc8Full(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return "—";
  const d = new Date(ms + 8 * 3600_000);
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  const hr = String(d.getUTCHours()).padStart(2, "0");
  const mn = String(d.getUTCMinutes()).padStart(2, "0");
  return `${mo}-${da} ${hr}:${mn}`;
}

export function OkxRewardHistoryModal({
  target,
  onClose,
  onProbed,
}: {
  target: OkxRewardHistoryTarget | null;
  onClose: () => void;
  onProbed?: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const [tab, setTab] = useState<"hourly" | "daily">("hourly");
  const [probing, setProbing] = useState(false);
  const [hoverHourIdx, setHoverHourIdx] = useState<number | null>(null);

  const key = target
    ? `/api/okx-xlayer/rewards/history?wallet=${encodeURIComponent(target.walletAddress)}&investmentId=${target.investmentId}`
    : null;

  const { data, isLoading, mutate } = useSWR<HistoryApiData>(key, fetcher, {
    revalidateOnFocus: false,
  });

  // 使用原生 <dialog> showModal() 打开顶层模态框，并在不支持 closedby="any" 的 Safari 上做外点关闭兜底
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (target) {
      if (!dialog.open) {
        try {
          dialog.showModal();
        } catch {}
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [target]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = "";
      onClose();
    };
    dialog.addEventListener("close", handleClose);

    // Safari 兜底：无原生 closedby 支持时，仅当 pointerdown 与 pointerup 均落在 dialog 边界外才关闭（防止拖选文本误关）
    const needsFallback =
      typeof HTMLDialogElement !== "undefined" && !("closedBy" in HTMLDialogElement.prototype);
    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) dialog.close();
      pressedOutside = false;
    };

    if (needsFallback) {
      dialog.addEventListener("pointerdown", onPointerDown);
      dialog.addEventListener("pointerup", onPointerUp);
    }

    return () => {
      dialog.removeEventListener("close", handleClose);
      if (needsFallback) {
        dialog.removeEventListener("pointerdown", onPointerDown);
        dialog.removeEventListener("pointerup", onPointerUp);
      }
    };
  }, [onClose]);

  async function handleProbeNow() {
    if (!target) return;
    setProbing(true);
    try {
      const fresh = await fetcher(
        `/api/okx-xlayer/rewards/history?wallet=${encodeURIComponent(target.walletAddress)}&investmentId=${target.investmentId}&probe=1`
      );
      await mutate(fresh, false);
      onProbed?.();
    } finally {
      setProbing(false);
    }
  }

  const hourly = data?.hourly24h ?? [];
  const daily = data?.dailyHistory ?? [];
  const events = data?.recentEvents ?? [];
  const maxHourVal = Math.max(0.01, ...hourly.map((h) => h.earnedUsd));
  const maxDayVal = Math.max(0.01, ...daily.map((d) => d.earnedUsd));
  const activeHoverHour = hoverHourIdx !== null ? hourly[hoverHourIdx] : null;
  const displayName = data?.poolName || target?.poolName || `Pool #${target?.investmentId ?? ""}`;

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: "any" } as any)}
      aria-labelledby={titleId}
      className="m-auto w-[min(94vw,760px)] max-h-[88vh] rounded-2xl border border-amber-400/25 bg-[#0b1220] p-0 text-ink shadow-2xl open:flex open:flex-col"
    >
      {target && (
        <>
          {/* 顶部标题栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] px-4 py-3">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 id={titleId} className="text-sm font-bold text-white">
                  🎁 OKX 活动奖励统计 · {displayName}
                </h2>
                <span className="rounded border border-amber-400/35 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-200">
                  id:{target.investmentId}
                </span>
                <span className="rounded border border-cyan-400/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] text-cyan-200">
                  每 {data?.probeIntervalMin ?? 10} 分钟后台自动探测
                </span>
              </div>
              <p className="font-mono text-[10.5px] text-ink-muted">
                钱包 {target.walletAddress.slice(0, 8)}…{target.walletAddress.slice(-6)} · 起始基线{" "}
                {fmtUsd(data?.baselineTotalUsd ?? 0)}
                {data?.firstSampledAtMs ? `（${fmtUtc8Full(data.firstSampledAtMs)} 开始记录）` : ""}
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleProbeNow}
                disabled={probing}
                className="rounded-lg border border-amber-400/35 bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
              >
                {probing ? "探测中…" : "↻ 立即探测"}
              </button>
              <button
                type="button"
                aria-label="关闭"
                onClick={() => dialogRef.current?.close()}
                className="rounded-lg border border-white/10 bg-white/[0.05] px-2.5 py-1 text-xs text-ink-soft hover:bg-white/[0.12] hover:text-white"
              >
                ✕
              </button>
            </div>
          </div>

          {/* 主内容滚动区 */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3.5">
            {data?.probeError && (
              <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                ⚠️ 最近一次探测报错：{data.probeError}
              </div>
            )}

            {/* 顶部 4 格汇总 KPI */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div className="rounded-xl border border-amber-400/25 bg-amber-500/[0.07] p-2.5">
                <div className="text-[10.5px] text-amber-200/80">当前单池总奖励</div>
                <div className="mt-1 font-mono text-lg font-bold text-amber-300">
                  {fmtUsd(data?.currentTotalUsd ?? 0)}
                </div>
                <div className="text-[10px] font-mono text-ink-muted">
                  待领 {fmtUsd(data?.currentUnclaimedUsd ?? 0)} · 已领 {fmtUsd(data?.currentClaimedUsd ?? 0)}
                </div>
              </div>

              <div className="rounded-xl border border-emerald-400/25 bg-emerald-500/[0.07] p-2.5">
                <div className="text-[10.5px] text-emerald-200/80">近 24 小时新增</div>
                <div className="mt-1 font-mono text-lg font-bold text-emerald-300">
                  +{fmtUsd(data?.last24hEarnedUsd ?? 0)}
                </div>
                <div className="text-[10px] font-mono text-ink-muted">
                  时均 {fmtUsd(data?.avgPerHour24hUsd ?? 0)} · 折 {fmtUsd(data?.projectedDailyUsd ?? 0)}/天
                </div>
              </div>

              <div className="rounded-xl border border-cyan-400/25 bg-cyan-500/[0.07] p-2.5">
                <div className="text-[10.5px] text-cyan-200/80">自统计以来新增</div>
                <div className="mt-1 font-mono text-lg font-bold text-cyan-200">
                  +{fmtUsd(data?.trackedEarnedTotalUsd ?? 0)}
                </div>
                <div className="text-[10px] font-mono text-ink-muted">
                  共 {daily.length} 天 · {data?.totalSnapshots ?? 0} 条快照
                </div>
              </div>

              <div className="rounded-xl border border-white/10 bg-white/[0.03] p-2.5">
                <div className="text-[10.5px] text-ink-soft">最近探测</div>
                <div className="mt-1 font-mono text-sm font-bold text-white">
                  {fmtRelTime(data?.lastSampledAtMs || data?.lastAutoProbeAtMs)}
                </div>
                <div className="text-[10px] font-mono text-ink-muted">
                  {data?.lastSampledAtMs ? fmtUtc8Full(data.lastSampledAtMs) : "等待首条快照"}
                </div>
              </div>
            </div>

            {/* 新启记录说明条（尚无增量时清晰告知用户机制） */}
            {!isLoading && data && data.trackedEarnedTotalUsd === 0 && (
              <div className="rounded-lg border border-cyan-500/25 bg-cyan-500/[0.07] px-3 py-2 text-[11px] text-cyan-200/90">
                ℹ️ 已落初始基线 <strong className="font-mono">{fmtUsd(data.baselineTotalUsd)}</strong>
                （避免把此前已领/已累计奖励误算到本小时）。后台每 10 分钟自动探测一次 OKX API，待下个整点结算新奖励后会自动记录每小时与每日增量。
              </div>
            )}

            {/* Tab 切换：近24小时逐小时 / 每日统计 */}
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex rounded-xl border border-white/10 bg-black/30 p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setTab("hourly")}
                  className={`rounded-lg px-3 py-1 font-medium transition ${
                    tab === "hourly"
                      ? "bg-amber-500/25 text-amber-200 border border-amber-400/40"
                      : "text-ink-soft hover:text-white border border-transparent"
                  }`}
                >
                  ⏱️ 近 24 小时（逐小时）
                </button>
                <button
                  type="button"
                  onClick={() => setTab("daily")}
                  className={`rounded-lg px-3 py-1 font-medium transition ${
                    tab === "daily"
                      ? "bg-emerald-500/25 text-emerald-200 border border-emerald-400/40"
                      : "text-ink-soft hover:text-white border border-transparent"
                  }`}
                >
                  📅 每日统计（自记录以来 · {daily.length}天）
                </button>
              </div>
              <span className="text-[10.5px] text-ink-muted">时区：北京时间 (UTC+8)</span>
            </div>

            {isLoading ? (
              <div className="py-10 text-center text-xs text-ink-muted">正在加载 OKX 奖励统计数据…</div>
            ) : tab === "hourly" ? (
              <div className="space-y-3">
                {/* 24 小时柱状图 */}
                <div className="rounded-xl border border-white/[0.08] bg-black/25 p-3 space-y-2">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-ink-soft">每小时新增奖励柱状分布（悬停查看精确值）</span>
                    <span className="font-mono text-amber-300">
                      {activeHoverHour
                        ? `${activeHoverHour.hourLabel}：${
                            activeHoverHour.hasData
                              ? `+${fmtUsd(activeHoverHour.earnedUsd, 3)}`
                              : "未开始统计"
                          }`
                        : `峰值 +${fmtUsd(Math.max(0, ...hourly.map((h) => h.earnedUsd)), 3)}/h`}
                    </span>
                  </div>
                  <div className="flex items-end gap-1 h-24 pt-2">
                    {hourly.map((h, idx) => {
                      const pct = h.earnedUsd > 0 ? Math.max(8, Math.round((h.earnedUsd / maxHourVal) * 100)) : 4;
                      return (
                        <button
                          key={h.hourStartMs}
                          type="button"
                          onMouseEnter={() => setHoverHourIdx(idx)}
                          onMouseLeave={() => setHoverHourIdx(null)}
                          onFocus={() => setHoverHourIdx(idx)}
                          className="group relative flex-1 h-full flex flex-col justify-end items-center focus:outline-none"
                          title={`${h.hourLabel} (UTC+8): ${h.hasData ? `+${fmtUsd(h.earnedUsd, 4)}` : "未开始统计"}`}
                        >
                          <div
                            style={{ height: `${pct}%` }}
                            className={`w-full rounded-t transition-all ${
                              !h.hasData
                                ? "bg-white/[0.05]"
                                : h.earnedUsd > 0
                                  ? h.isCurrentHour
                                    ? "bg-amber-400 group-hover:bg-amber-300"
                                    : "bg-emerald-400/80 group-hover:bg-emerald-300"
                                  : "bg-white/[0.14] group-hover:bg-white/[0.25]"
                            }`}
                          />
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex justify-between font-mono text-[9.5px] text-ink-muted">
                    <span>{hourly[0]?.hourLabel || ""}</span>
                    <span>{hourly[11]?.shortHour || ""}</span>
                    <span>{hourly[23]?.shortHour || ""} (当前小时)</span>
                  </div>
                </div>

                {/* 逐小时明细表（最新小时在上） */}
                <div className="rounded-xl border border-white/[0.08] bg-black/20 overflow-hidden">
                  <div className="max-h-60 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 bg-[#0d1627] border-b border-white/[0.08] text-[10.5px] text-ink-soft">
                        <tr>
                          <th className="px-3 py-2">时间段 (UTC+8)</th>
                          <th className="px-2 py-2 text-right">本小时新增</th>
                          <th className="px-2 py-2 text-right">小时末累计</th>
                          <th className="px-3 py-2 text-right">状态</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/[0.04] font-mono">
                        {[...hourly].reverse().map((h) => (
                          <tr
                            key={h.hourStartMs}
                            className={h.isCurrentHour ? "bg-amber-500/[0.06]" : "hover:bg-white/[0.02]"}
                          >
                            <td className="px-3 py-1.5 text-ink">
                              {h.hourLabel}
                              {h.isCurrentHour && (
                                <span className="ml-1.5 rounded bg-amber-500/20 px-1 py-0 text-[9px] font-sans text-amber-200">
                                  当前
                                </span>
                              )}
                            </td>
                            <td
                              className={`px-2 py-1.5 text-right font-semibold ${
                                !h.hasData
                                  ? "text-ink-muted"
                                  : h.earnedUsd > 0
                                    ? "text-emerald-300"
                                    : "text-ink-soft"
                              }`}
                            >
                              {!h.hasData ? "—" : h.earnedUsd > 0 ? `+${fmtUsd(h.earnedUsd, 3)}` : "$0.00"}
                            </td>
                            <td className="px-2 py-1.5 text-right text-ink-soft">
                              {h.endTotalUsd !== null ? fmtUsd(h.endTotalUsd, 2) : "—"}
                            </td>
                            <td className="px-3 py-1.5 text-right font-sans text-[10.5px]">
                              {!h.hasData ? (
                                <span className="text-ink-muted">未开始统计</span>
                              ) : h.settlements > 0 ? (
                                h.delayedFromLabel ? (
                                  <span
                                    className="text-amber-200"
                                    title={`OKX 延迟至 ${h.delayedFromLabel} 才发奖，系统已自动归位至本小时`}
                                  >
                                    已结算 ({h.delayedFromLabel} 延迟归位)
                                  </span>
                                ) : (
                                  <span className="text-emerald-300">已结算 ({h.settlements}次)</span>
                                )
                              ) : h.isCurrentHour ? (
                                <span className="text-amber-200/80">待本小时结算</span>
                              ) : (
                                <span className="text-ink-muted">已探测 · 暂无新增</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* 最近精确结算流水（精确到分钟） */}
                {events.length > 0 && (
                  <div className="rounded-xl border border-white/[0.08] bg-black/20 p-2.5 space-y-1.5">
                    <div className="text-[11px] font-semibold text-ink-soft">
                      ⚡ 最近探测到的实际结算时刻（已自动处理 OKX 跨整点延迟归位）
                    </div>
                    <div className="flex flex-wrap gap-1.5 font-mono text-[10.5px]">
                      {events.slice(0, 10).map((ev) => (
                        <span
                          key={ev.sampledAtMs}
                          className={`rounded-md border px-2 py-0.5 ${
                            ev.delayed
                              ? "border-amber-400/35 bg-amber-500/10 text-amber-200"
                              : "border-emerald-500/25 bg-emerald-500/10 text-emerald-200"
                          }`}
                          title={
                            ev.delayed && ev.attributedHourLabel
                              ? `实际探测 ${ev.timeLabel}，因 OKX 延迟发放自动归属至 ${ev.attributedHourLabel}`
                              : `实际探测 ${ev.timeLabel}`
                          }
                        >
                          {ev.timeLabel} +{fmtUsd(ev.deltaUsd, 3)}
                          {ev.delayed && ev.attributedHourLabel && (
                            <span className="ml-1 font-sans text-[9.5px] text-amber-300/90">
                              →归{ev.attributedHourLabel.slice(-5)}
                            </span>
                          )}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              /* 每日统计视图 */
              <div className="rounded-xl border border-white/[0.08] bg-black/20 overflow-hidden">
                {daily.length === 0 ? (
                  <div className="py-10 text-center text-xs text-ink-muted">暂无每日统计数据</div>
                ) : (
                  <div className="max-h-80 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 bg-[#0d1627] border-b border-white/[0.08] text-[10.5px] text-ink-soft">
                        <tr>
                          <th className="px-3 py-2">日期 (UTC+8)</th>
                          <th className="px-2 py-2">当日新增奖励</th>
                          <th className="px-2 py-2 text-right">结算小时 / 时均</th>
                          <th className="px-3 py-2 text-right">当日末累计总额</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/[0.05] font-mono">
                        {daily.map((d) => {
                          const barPct = d.earnedUsd > 0 ? Math.max(6, Math.round((d.earnedUsd / maxDayVal) * 100)) : 0;
                          return (
                            <tr key={d.date} className={d.isToday ? "bg-emerald-500/[0.05]" : "hover:bg-white/[0.02]"}>
                              <td className="px-3 py-2 text-ink whitespace-nowrap">
                                <span>{d.date}</span>
                                {d.isToday && (
                                  <span className="ml-1.5 rounded bg-emerald-500/20 px-1 py-0 font-sans text-[9.5px] text-emerald-200">
                                    今日
                                  </span>
                                )}
                                {d.isFirstDay && (
                                  <span
                                    className="ml-1 rounded bg-white/10 px-1 py-0 font-sans text-[9.5px] text-ink-soft"
                                    title={`统计起始日基线 ${fmtUsd(data?.baselineTotalUsd ?? 0)}`}
                                  >
                                    首日
                                  </span>
                                )}
                              </td>
                              <td className="px-2 py-2">
                                <div className="flex items-center gap-2">
                                  <span
                                    className={`font-semibold w-20 ${
                                      d.earnedUsd > 0 ? "text-amber-300" : "text-ink-muted"
                                    }`}
                                  >
                                    +{fmtUsd(d.earnedUsd, 2)}
                                  </span>
                                  <div className="hidden sm:block flex-1 h-2 rounded-full bg-white/[0.06] overflow-hidden max-w-[140px]">
                                    <div
                                      style={{ width: `${barPct}%` }}
                                      className="h-full rounded-full bg-gradient-to-r from-amber-400 to-emerald-400"
                                    />
                                  </div>
                                </div>
                              </td>
                              <td className="px-2 py-2 text-right text-ink-soft">
                                {d.settledHours}h · {fmtUsd(d.avgPerSettledHourUsd, 2)}/h
                              </td>
                              <td className="px-3 py-2 text-right font-semibold text-white">
                                {fmtUsd(d.endTotalUsd, 2)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </dialog>
  );
}
