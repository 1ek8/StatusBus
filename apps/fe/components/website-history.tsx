"use client";
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { useRouter } from "next/navigation";
import {
    Bar,
    BarChart,
    Cell,
    Line,
    LineChart,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from "recharts";
import { BACKEND_URL } from "../lib/utils";
import { getToken, clearToken } from "../lib/auth";

type WindowKey = "24h" | "7d" | "30d" | "90d" | "180d";
type RegionKey = "all" | "1" | "2";

interface RegionStats {
    up: number;
    down: number;
    unknown: number;
    checks: number;
    avgRtMs: number | null;
}

interface RawBucket {
    t: string;
    up: number;
    down: number;
    unknown: number;
    avgRtMs: number | null;
    checks?: number;
    regions?: Record<string, RegionStats>;
}

interface Bucket extends RawBucket {
    barH: number;
    shortLabel: string;
    rangeLabel: string;
    indiaAvgRtMs: number | null;
    usAvgRtMs: number | null;
}

interface RegionSummary {
    id: string;
    name: string;
    uptimePct: number | null;
    totals: { up: number; down: number; unknown: number; checks: number };
}

interface HistoryResponse {
    window: WindowKey;
    bucketSec: number;
    uptimePct: number | null;
    totals: { up: number; down: number; unknown: number; checks: number };
    regions?: RegionSummary[];
    buckets: RawBucket[];
}

const WINDOWS: { key: WindowKey; label: string }[] = [
    { key: "24h", label: "24h" },
    { key: "7d", label: "7d" },
    { key: "30d", label: "30d" },
    { key: "90d", label: "90d" },
    { key: "180d", label: "6mo" },
];

const REGIONS: { key: RegionKey; label: string }[] = [
    { key: "all", label: "All" },
    { key: "1", label: "India" },
    { key: "2", label: "US" },
];

const REGION_META: Record<"1" | "2", { label: string; color: string }> = {
    "1": { label: "India", color: "#3b82f6" },
    "2": { label: "US", color: "#10b981" },
};

const regionMeta = (id: string) =>
    REGION_META[id as "1" | "2"] ?? { label: `Region ${id}`, color: "#94a3b8" };

const COLORS = {
    up: "#22c55e",
    partial: "#eab308",
    down: "#ef4444",
    empty: "#334155",
};

// Shared between the bar strip and the latency chart so their plot areas line
// up exactly: same left margin + same Y-axis gutter on both charts.
const CHART_MARGIN = { top: 4, right: 20, left: 46 } as const;
const Y_AXIS_WIDTH = 46;

const ZERO_STATS: RegionStats = { up: 0, down: 0, unknown: 0, checks: 0, avgRtMs: null };

function statsForBucket(b: RawBucket, regionKey: RegionKey): RegionStats {
    if (regionKey === "all") {
        return {
            up: b.up,
            down: b.down,
            unknown: b.unknown,
            checks: b.up + b.down + b.unknown,
            avgRtMs: b.avgRtMs,
        };
    }
    return b.regions?.[regionKey] ?? ZERO_STATS;
}

function colorForStats(s: RegionStats): string {
    if (s.checks === 0) return COLORS.empty;
    if (s.up === s.checks) return COLORS.up;
    if (s.up === 0) return COLORS.down;
    return COLORS.partial;
}

function uptimeForStats(s: RegionStats): number | null {
    if (s.checks === 0) return null;
    return Math.round((s.up / s.checks) * 10000) / 100;
}

const uptimeColor = (pct: number | null | undefined): string => {
    if (pct === null || pct === undefined) return "#94a3b8";
    if (pct >= 99.9) return COLORS.up;
    if (pct >= 95) return COLORS.partial;
    return COLORS.down;
};

const fmtRt = (v: number | null | undefined): string => {
    if (v === null || v === undefined) return "no data";
    if (v >= 1000) return `${(v / 1000).toFixed(1)}s`;
    return `${v}ms`;
};

const fmtRange = (startIso: string, bucketSec: number): string => {
    const start = new Date(startIso);
    const end = new Date(start.getTime() + bucketSec * 1000);

    if (bucketSec >= 86400) {
        const dateOpts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
        return `${start.toLocaleDateString(undefined, dateOpts)} – ${end.toLocaleDateString(undefined, dateOpts)}`;
    }

    const startOpts: Intl.DateTimeFormatOptions = {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
    };
    const startStr = start.toLocaleString(undefined, startOpts);
    const endStr =
        start.toDateString() === end.toDateString()
            ? end.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
            : end.toLocaleString(undefined, startOpts);
    return `${startStr} – ${endStr}`;
};

const fmtShort = (startIso: string, window: WindowKey): string => {
    const d = new Date(startIso);
    if (window === "30d" || window === "90d" || window === "180d") {
        return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    }
    if (window === "7d") {
        return d.toLocaleDateString(undefined, { weekday: "short", hour: "2-digit" });
    }
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
};

interface TooltipProps {
    active?: boolean;
    payload?: Array<{ payload: Bucket }>;
    bucketSec?: number;
    regionKey?: RegionKey;
}

const UptimeTooltip = ({ active, payload, bucketSec, regionKey = "all" }: TooltipProps) => {
    if (!active || !payload?.length) return null;
    const b = payload[0].payload;
    const stats = statsForBucket(b, regionKey);
    const uptime = uptimeForStats(stats);
    return (
        <div className="rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-xs shadow-xl">
            <p className="mb-1 font-medium text-slate-300">{fmtRange(b.t, bucketSec ?? 0)}</p>
            {regionKey === "all" ? (
                <>
                    <p className="text-sm font-semibold" style={{ color: colorForStats(stats) }}>
                        {uptime === null ? "No data" : `${uptime}% overall`}
                    </p>
                    <div className="mt-1 space-y-0.5">
                        {(["1", "2"] as const).map((id) => {
                            const s = b.regions?.[id] ?? ZERO_STATS;
                            return (
                                <p key={id} style={{ color: REGION_META[id].color }}>
                                    {REGION_META[id].label}:{" "}
                                    {s.checks === 0
                                        ? "no data"
                                        : `${uptimeForStats(s)}% · ${s.up} up${s.down ? ` · ${s.down} down` : ""} · ${fmtRt(s.avgRtMs)}`}
                                </p>
                            );
                        })}
                    </div>
                </>
            ) : (
                <>
                    <p className="text-sm font-semibold" style={{ color: colorForStats(stats) }}>
                        {uptime === null ? "No data" : `${uptime}% uptime`}
                    </p>
                    {stats.checks > 0 && (
                        <p className="mt-1 text-slate-400">
                            {stats.up} up · {stats.down} down
                            {stats.unknown > 0 ? ` · ${stats.unknown} unknown` : ""}
                        </p>
                    )}
                    <p className="text-slate-400">avg response {fmtRt(stats.avgRtMs)}</p>
                </>
            )}
        </div>
    );
};

const LatencyTooltip = ({ active, payload, bucketSec, regionKey = "all" }: TooltipProps) => {
    if (!active || !payload?.length) return null;
    const b = payload[0].payload;
    const ids: Array<"1" | "2"> = regionKey === "all" ? ["1", "2"] : [regionKey];
    return (
        <div className="rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-xs shadow-xl">
            <p className="mb-1 font-medium text-slate-300">{fmtRange(b.t, bucketSec ?? 0)}</p>
            {ids.map((id) => {
                const s = b.regions?.[id] ?? ZERO_STATS;
                return (
                    <p key={id} className="text-sm font-semibold" style={{ color: REGION_META[id].color }}>
                        {REGION_META[id].label}: {s.checks === 0 ? "no data" : fmtRt(s.avgRtMs)}
                    </p>
                );
            })}
        </div>
    );
};

interface WebsiteHistoryProps {
    websiteId: string;
}

const WebsiteHistory: React.FC<WebsiteHistoryProps> = ({ websiteId }) => {
    const router = useRouter();
    const [windowKey, setWindowKey] = useState<WindowKey>("24h");
    const [regionKey, setRegionKey] = useState<RegionKey>("all");
    const [history, setHistory] = useState<HistoryResponse | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const fetchHistory = useCallback(
        async (w: WindowKey) => {
            setLoading(true);
            setError(null);
            try {
                const res = await axios.get<HistoryResponse>(
                    `${BACKEND_URL}/website/${websiteId}/history?window=${w}`,
                    { headers: { Authorization: `Bearer ${getToken()}` } }
                );
                setHistory(res.data);
            } catch (err) {
                if (axios.isAxiosError(err) && err.response?.status === 401) {
                    clearToken();
                    router.push("/signin");
                    return;
                }
                setError("Could not load uptime history. Please try again.");
            } finally {
                setLoading(false);
            }
        },
        [websiteId, router]
    );

    useEffect(() => {
        fetchHistory(windowKey);
    }, [fetchHistory, windowKey]);

    const buckets: Bucket[] = (history?.buckets ?? []).map((b) => ({
        ...b,
        barH: 1,
        shortLabel: fmtShort(b.t, windowKey),
        rangeLabel: fmtRange(b.t, history?.bucketSec ?? 0),
        indiaAvgRtMs: b.regions?.["1"]?.avgRtMs ?? null,
        usAvgRtMs: b.regions?.["2"]?.avgRtMs ?? null,
    }));

    const regionSummaries = history?.regions ?? [];
    const selectedSummary = regionKey === "all" ? null : regionSummaries.find((r) => r.id === regionKey);
    const displayUptime = regionKey === "all" ? history?.uptimePct ?? null : selectedSummary?.uptimePct ?? null;
    const selectedChecks = regionKey === "all" ? history?.totals.checks ?? 0 : selectedSummary?.totals.checks ?? 0;
    const selectedDown = regionKey === "all" ? history?.totals.down ?? 0 : selectedSummary?.totals.down ?? 0;
    const isAll = regionKey === "all";
    const selectedLabel = isAll ? "All regions" : regionMeta(regionKey).label;
    const windowLabel = WINDOWS.find((w) => w.key === windowKey)?.label ?? windowKey;

    return (
        <div className="bg-slate-800 rounded-xl border border-slate-700">
            <div className="px-6 py-4 border-b border-slate-700 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-baseline gap-4">
                    <h2 className="text-lg font-semibold text-white">Uptime history</h2>
                    <span className="text-2xl font-bold" style={{ color: uptimeColor(displayUptime) }}>
                        {displayUptime === null ? "—" : `${displayUptime}%`}
                    </span>
                    <span className="text-sm text-slate-400">
                        {isAll ? "overall" : selectedLabel} · last {windowLabel}
                    </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <div className="flex rounded-lg border border-slate-600 overflow-hidden text-sm">
                        {REGIONS.map((r) => (
                            <button
                                key={r.key}
                                onClick={() => setRegionKey(r.key)}
                                className={`px-4 py-1.5 transition-colors ${
                                    regionKey === r.key
                                        ? r.key === "1"
                                            ? "bg-blue-600 text-white"
                                            : r.key === "2"
                                              ? "bg-emerald-600 text-white"
                                              : "bg-slate-600 text-white"
                                        : "bg-slate-700 text-slate-300 hover:bg-slate-600"
                                }`}
                            >
                                {r.label}
                            </button>
                        ))}
                    </div>
                    <div className="flex rounded-lg border border-slate-600 overflow-hidden text-sm">
                        {WINDOWS.map((w) => (
                            <button
                                key={w.key}
                                onClick={() => setWindowKey(w.key)}
                                className={`px-4 py-1.5 transition-colors ${
                                    windowKey === w.key
                                        ? "bg-blue-600 text-white"
                                        : "bg-slate-700 text-slate-300 hover:bg-slate-600"
                                }`}
                            >
                                {w.label}
                            </button>
                        ))}
                    </div>
                </div>
            </div>

            {isAll && regionSummaries.length > 0 && (
                <div className="px-6 pt-3 flex flex-wrap items-center gap-4 text-xs">
                    {regionSummaries.map((r) => (
                        <span key={r.id} className="flex items-center gap-1.5" style={{ color: regionMeta(r.id).color }}>
                            <span className="w-2 h-2 rounded-full" style={{ background: regionMeta(r.id).color }} />
                            {r.name}: {r.uptimePct === null ? "no data" : `${r.uptimePct}%`}
                        </span>
                    ))}
                </div>
            )}

            <div className="px-4 pt-4">
                {error && (
                    <div className="mb-3 flex items-center justify-between bg-red-500/10 border border-red-500/40 rounded-lg px-4 py-2">
                        <p className="text-sm text-red-300">{error}</p>
                        <button
                            onClick={() => fetchHistory(windowKey)}
                            className="text-sm text-red-300 hover:text-white underline"
                        >
                            Retry
                        </button>
                    </div>
                )}

                {loading && !history && (
                    <div className="h-[260px] flex items-center justify-center text-sm text-slate-400">
                        Loading history…
                    </div>
                )}

                {history && selectedChecks === 0 && (
                    <div className="h-[260px] flex items-center justify-center text-sm text-slate-400">
                        {isAll
                            ? "No checks recorded in this window yet."
                            : `No ${selectedLabel} checks recorded in this window.`}
                    </div>
                )}

                {history && selectedChecks > 0 && (
                    <div className={loading ? "opacity-60 transition-opacity" : "transition-opacity"}>
                        {/* Uptime bar strip */}
                        <div className="px-2">
                            <ResponsiveContainer width="100%" height={72}>
                                <BarChart data={buckets} margin={{ ...CHART_MARGIN, bottom: 0 }} barCategoryGap={2}>
                                    <XAxis dataKey="shortLabel" hide />
                                    {/* Invisible, not hidden: a hidden YAxis stops reserving
                                        its gutter, which shifted the bars left of the line chart. */}
                                    <YAxis
                                        width={Y_AXIS_WIDTH}
                                        domain={[0, 1]}
                                        tick={false}
                                        axisLine={false}
                                        tickLine={false}
                                    />
                                    <Tooltip
                                        cursor={{ fill: "rgba(148,163,184,0.08)" }}
                                        content={<UptimeTooltip bucketSec={history.bucketSec} regionKey={regionKey} />}
                                    />
                                    <Bar dataKey="barH" isAnimationActive={false} radius={[3, 3, 3, 3]}>
                                        {buckets.map((b) => (
                                            <Cell key={b.t} fill={colorForStats(statsForBucket(b, regionKey))} />
                                        ))}
                                    </Bar>
                                </BarChart>
                            </ResponsiveContainer>
                        </div>

                        {/* Latency lines */}
                        <div className="px-2">
                            <ResponsiveContainer width="100%" height={190}>
                                <LineChart data={buckets} margin={{ ...CHART_MARGIN, bottom: 4 }}>
                                    <XAxis
                                        dataKey="shortLabel"
                                        stroke="#64748b"
                                        fontSize={11}
                                        tickLine={false}
                                        axisLine={{ stroke: "#334155" }}
                                        minTickGap={28}
                                        interval="preserveStartEnd"
                                    />
                                    <YAxis
                                        stroke="#64748b"
                                        fontSize={11}
                                        tickLine={false}
                                        axisLine={false}
                                        width={Y_AXIS_WIDTH}
                                        tickFormatter={(v: number) => fmtRt(v)}
                                        domain={["auto", "auto"]}
                                    />
                                    <Tooltip
                                        cursor={{ stroke: "#475569" }}
                                        content={<LatencyTooltip bucketSec={history.bucketSec} regionKey={regionKey} />}
                                    />
                                    {(isAll || regionKey === "1") && (
                                        <Line
                                            type="monotone"
                                            dataKey="indiaAvgRtMs"
                                            stroke={REGION_META["1"].color}
                                            strokeWidth={2}
                                            dot={false}
                                            connectNulls={false}
                                            isAnimationActive={false}
                                            name="India"
                                        />
                                    )}
                                    {(isAll || regionKey === "2") && (
                                        <Line
                                            type="monotone"
                                            dataKey="usAvgRtMs"
                                            stroke={REGION_META["2"].color}
                                            strokeWidth={2}
                                            dot={false}
                                            connectNulls={false}
                                            isAnimationActive={false}
                                            name="US"
                                        />
                                    )}
                                </LineChart>
                            </ResponsiveContainer>
                        </div>

                        {/* Legend */}
                        <div className="flex flex-wrap items-center gap-4 px-6 py-3 border-t border-slate-700 text-xs text-slate-400">
                            <span className="flex items-center gap-1.5">
                                <span className="w-3 h-3 rounded-sm" style={{ background: COLORS.up }} /> 100% up
                            </span>
                            <span className="flex items-center gap-1.5">
                                <span className="w-3 h-3 rounded-sm" style={{ background: COLORS.partial }} /> partial outages
                            </span>
                            <span className="flex items-center gap-1.5">
                                <span className="w-3 h-3 rounded-sm" style={{ background: COLORS.down }} /> fully down
                            </span>
                            <span className="flex items-center gap-1.5">
                                <span className="w-3 h-3 rounded-sm" style={{ background: COLORS.empty }} /> no data
                            </span>
                            <span className="w-px h-4 bg-slate-700" />
                            {isAll ? (
                                <>
                                    <span className="flex items-center gap-1.5">
                                        <span className="w-3 h-0.5" style={{ background: REGION_META["1"].color }} /> India latency
                                    </span>
                                    <span className="flex items-center gap-1.5">
                                        <span className="w-3 h-0.5" style={{ background: REGION_META["2"].color }} /> US latency
                                    </span>
                                </>
                            ) : (
                                <span className="flex items-center gap-1.5">
                                    <span className="w-3 h-0.5" style={{ background: regionMeta(regionKey).color }} />{" "}
                                    {selectedLabel} latency
                                </span>
                            )}
                            <span className="ml-auto">
                                {selectedChecks.toLocaleString()} checks · {selectedDown} down
                            </span>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};

export default WebsiteHistory;
