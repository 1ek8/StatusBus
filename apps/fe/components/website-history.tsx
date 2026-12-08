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

interface RawBucket {
    t: string;
    up: number;
    down: number;
    unknown: number;
    avgRtMs: number | null;
}

interface Bucket extends RawBucket {
    barH: number;
    shortLabel: string;
    rangeLabel: string;
}

interface HistoryResponse {
    window: WindowKey;
    bucketSec: number;
    uptimePct: number | null;
    totals: { up: number; down: number; unknown: number; checks: number };
    buckets: RawBucket[];
}

const WINDOWS: { key: WindowKey; label: string }[] = [
    { key: "24h", label: "24h" },
    { key: "7d", label: "7d" },
    { key: "30d", label: "30d" },
    { key: "90d", label: "90d" },
    { key: "180d", label: "6mo" },
];

const COLORS = {
    up: "#22c55e",
    partial: "#eab308",
    down: "#ef4444",
    empty: "#334155",
};

function bucketColor(b: RawBucket): string {
    const checks = b.up + b.down + b.unknown;
    if (checks === 0) return COLORS.empty;
    if (b.up === checks) return COLORS.up;
    if (b.up === 0) return COLORS.down;
    return COLORS.partial;
}

function bucketUptime(b: RawBucket): number | null {
    const checks = b.up + b.down + b.unknown;
    if (checks === 0) return null;
    return Math.round((b.up / checks) * 10000) / 100;
}

const fmtRt = (v: number | null | undefined): string => {
    if (v === null || v === undefined) return "no data";
    if (v >= 1000) return `${(v / 1000).toFixed(1)}s`;
    return `${v}ms`;
};

const fmtRange = (startIso: string, bucketSec: number): string => {
    const start = new Date(startIso);
    const end = new Date(start.getTime() + bucketSec * 1000);

    // Daily-or-longer buckets: show a date range rather than two identical
    // times (e.g. "Dec 3, 5:30am – 5:30am" -> "Dec 3 – Dec 4").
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
    window?: WindowKey;
    bucketSec?: number;
}

const UptimeTooltip = ({ active, payload, bucketSec }: TooltipProps) => {
    if (!active || !payload?.length) return null;
    const b = payload[0].payload;
    const uptime = bucketUptime(b);
    const checks = b.up + b.down + b.unknown;
    return (
        <div className="rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-xs shadow-xl">
            <p className="mb-1 font-medium text-slate-300">{fmtRange(b.t, bucketSec ?? 0)}</p>
            <p className="text-sm font-semibold" style={{ color: bucketColor(b) }}>
                {uptime === null ? "No data" : `${uptime}% uptime`}
            </p>
            {checks > 0 && (
                <p className="mt-1 text-slate-400">
                    {b.up} up · {b.down} down
                    {b.unknown > 0 ? ` · ${b.unknown} unknown` : ""}
                </p>
            )}
            <p className="text-slate-400">avg response {fmtRt(b.avgRtMs)}</p>
        </div>
    );
};

const LatencyTooltip = ({ active, payload, bucketSec }: TooltipProps) => {
    if (!active || !payload?.length) return null;
    const b = payload[0].payload;
    return (
        <div className="rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-xs shadow-xl">
            <p className="mb-1 font-medium text-slate-300">{fmtRange(b.t, bucketSec ?? 0)}</p>
            <p className="text-sm font-semibold text-blue-400">{fmtRt(b.avgRtMs)}</p>
        </div>
    );
};

interface WebsiteHistoryProps {
    websiteId: string;
}

const WebsiteHistory: React.FC<WebsiteHistoryProps> = ({ websiteId }) => {
    const router = useRouter();
    const [windowKey, setWindowKey] = useState<WindowKey>("24h");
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
    }));

    return (
        <div className="bg-slate-800 rounded-xl border border-slate-700">
            <div className="px-6 py-4 border-b border-slate-700 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-baseline gap-4">
                    <h2 className="text-lg font-semibold text-white">Uptime history</h2>
                    <span
                        className="text-2xl font-bold"
                        style={{
                            color:
                                history?.uptimePct === null || history?.uptimePct === undefined
                                    ? "#94a3b8"
                                    : history.uptimePct >= 99.9
                                      ? COLORS.up
                                      : history.uptimePct >= 95
                                        ? COLORS.partial
                                        : COLORS.down,
                        }}
                    >
                        {history?.uptimePct === null || history?.uptimePct === undefined
                            ? "—"
                            : `${history.uptimePct}%`}
                    </span>
                    <span className="text-sm text-slate-400">
                        over last {WINDOWS.find((w) => w.key === windowKey)?.label ?? windowKey}
                    </span>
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

                {!loading && !error && history && history.totals.checks === 0 && (
                    <div className="h-[260px] flex items-center justify-center text-sm text-slate-400">
                        No checks recorded in this window yet.
                    </div>
                )}

                {history && history.totals.checks > 0 && (
                    <div className={loading ? "opacity-60 transition-opacity" : "transition-opacity"}>
                        {/* Uptime bar strip */}
                        <div className="px-2">
                            <ResponsiveContainer width="100%" height={72}>
                                <BarChart data={buckets} margin={{ top: 4, right: 20, left: 46, bottom: 0 }} barCategoryGap={2}>
                                    <XAxis dataKey="shortLabel" hide />
                                    <YAxis hide domain={[0, 1]} width={46} />
                                    <Tooltip
                                        cursor={{ fill: "rgba(148,163,184,0.08)" }}
                                        content={<UptimeTooltip bucketSec={history.bucketSec} />}
                                    />
                                    <Bar dataKey="barH" isAnimationActive={false} radius={[3, 3, 3, 3]}>
                                        {buckets.map((b) => (
                                            <Cell key={b.t} fill={bucketColor(b)} />
                                        ))}
                                    </Bar>
                                </BarChart>
                            </ResponsiveContainer>
                        </div>

                        {/* Latency line */}
                        <div className="px-2">
                            <ResponsiveContainer width="100%" height={190}>
                                <LineChart data={buckets} margin={{ top: 4, right: 20, left: 46, bottom: 4 }}>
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
                                        width={46}
                                        tickFormatter={(v: number) => fmtRt(v)}
                                        domain={["auto", "auto"]}
                                    />
                                    <Tooltip
                                        cursor={{ stroke: "#475569" }}
                                        content={<LatencyTooltip bucketSec={history.bucketSec} />}
                                    />
                                    <Line
                                        type="monotone"
                                        dataKey="avgRtMs"
                                        stroke="#3b82f6"
                                        strokeWidth={2}
                                        dot={false}
                                        connectNulls={false}
                                        isAnimationActive={false}
                                        name="avg response"
                                    />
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
                            <span className="ml-auto">
                                {history.totals.checks.toLocaleString()} checks · {history.totals.down} down
                            </span>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};

export default WebsiteHistory;
