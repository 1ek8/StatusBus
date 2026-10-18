"use client";
import React, { useEffect, useState } from "react";
import axios from "axios";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ArrowLeft, Monitor } from "lucide-react";
import { BACKEND_URL } from "../../../lib/utils";
import { getToken, clearToken } from "../../../lib/auth";
import WebsiteHistory from "../../../components/website-history";

interface Website {
    id: string;
    url: string;
    status: "Up" | "Down" | "Unknown";
    responseTime: number;
    lastChecked: string;
}

export default function WebsitePage() {
    const params = useParams<{ websiteId: string }>();
    const websiteId = params.websiteId;
    const router = useRouter();
    const [website, setWebsite] = useState<Website | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        const fetchWebsite = async () => {
            try {
                const res = await axios.get(`${BACKEND_URL}/websites`, {
                    headers: { Authorization: `Bearer ${getToken()}` },
                });
                const found = (res.data.websites as Website[]).find((w) => w.id === websiteId);
                if (!found) {
                    setError("Website not found.");
                } else {
                    setWebsite(found);
                }
            } catch (err) {
                if (axios.isAxiosError(err) && err.response?.status === 401) {
                    clearToken();
                    router.push("/signin");
                    return;
                }
                setError("Could not load website. Please try again.");
            } finally {
                setLoading(false);
            }
        };
        fetchWebsite();
    }, [websiteId, router]);

    const statusColor =
        website?.status === "Up"
            ? "text-green-400"
            : website?.status === "Down"
              ? "text-red-400"
              : "text-yellow-400";
    const dotColor =
        website?.status === "Up"
            ? "bg-green-400"
            : website?.status === "Down"
              ? "bg-red-400 animate-pulse"
              : "bg-yellow-400 animate-pulse";

    return (
        <div className="min-h-screen bg-slate-900">
            <header className="bg-slate-800 border-b border-slate-700">
                <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
                    <div className="flex items-center h-16 space-x-4">
                        <Link
                            href="/dashboard"
                            className="flex items-center space-x-2 text-slate-400 hover:text-white transition-colors"
                        >
                            <ArrowLeft className="h-5 w-5" />
                            <span className="text-sm">Dashboard</span>
                        </Link>
                        <div className="flex items-center space-x-2">
                            <Monitor className="h-6 w-6 text-blue-500" />
                            <span className="text-lg font-bold text-white">StatusBus</span>
                        </div>
                    </div>
                </div>
            </header>

            <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
                {loading && (
                    <div className="text-slate-400 text-sm">Loading website…</div>
                )}

                {error && (
                    <div className="bg-slate-800 border border-slate-700 rounded-xl p-10 text-center">
                        <p className="text-red-400 mb-4">{error}</p>
                        <Link
                            href="/dashboard"
                            className="text-blue-400 hover:text-blue-300 text-sm underline"
                        >
                            Back to dashboard
                        </Link>
                    </div>
                )}

                {website && (
                    <div className="space-y-6">
                        {/* Status header */}
                        <div className="bg-slate-800 rounded-xl border border-slate-700 px-6 py-5 flex flex-wrap items-center gap-x-8 gap-y-3">
                            <div className="min-w-0">
                                <h1 className="text-xl font-semibold text-white truncate">{website.url}</h1>
                                <p className="text-sm text-slate-400 mt-1">
                                    Last checked: {website.lastChecked}
                                </p>
                            </div>
                            <div className="flex items-center">
                                <div className={`w-3 h-3 rounded-full mr-2 ${dotColor}`} />
                                <span className={`text-sm font-medium ${statusColor}`}>{website.status}</span>
                            </div>
                            <div className="text-sm text-slate-300">
                                {website.status === "Up" ? `${website.responseTime}ms` : "N/A"}{" "}
                                <span className="text-slate-500">current response</span>
                            </div>
                        </div>

                        <WebsiteHistory websiteId={websiteId} />
                    </div>
                )}
            </main>
        </div>
    );
}
