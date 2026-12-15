"use client";
import React, { useEffect, useState } from "react";
import axios from "axios";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Monitor, LogOut, AlertTriangle } from "lucide-react";
import { BACKEND_URL } from "../../lib/utils";
import { getToken, clearToken } from "../../lib/auth";

interface Me {
    id: string;
    username: string;
    name: string | null;
    email: string | null;
    createdAt: string;
}

const apiError = (err: unknown, fallback: string): string => {
    if (axios.isAxiosError(err)) {
        const data = err.response?.data as { error?: string } | undefined;
        if (data?.error) return data.error;
        if (!err.response) return "Could not reach the server. Check your connection and try again.";
    }
    return fallback;
};

const inputClass =
    "w-full px-3 py-2.5 bg-slate-700 border border-slate-600 rounded-lg text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500";

export default function ProfilePage() {
    const router = useRouter();
    const [user, setUser] = useState<Me | null>(null);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState("");

    const [name, setName] = useState("");
    const [username, setUsername] = useState("");
    const [email, setEmail] = useState("");
    const [profileSaving, setProfileSaving] = useState(false);
    const [profileError, setProfileError] = useState("");
    const [profileSuccess, setProfileSuccess] = useState("");

    const [currentPassword, setCurrentPassword] = useState("");
    const [newPassword, setNewPassword] = useState("");
    const [confirmPassword, setConfirmPassword] = useState("");
    const [pwSaving, setPwSaving] = useState(false);
    const [pwError, setPwError] = useState("");
    const [pwSuccess, setPwSuccess] = useState("");

    const [deletePassword, setDeletePassword] = useState("");
    const [deleteSaving, setDeleteSaving] = useState(false);
    const [deleteError, setDeleteError] = useState("");

    useEffect(() => {
        const load = async () => {
            try {
                const res = await axios.get<Me>(`${BACKEND_URL}/user/me`, {
                    headers: { Authorization: `Bearer ${getToken()}` },
                });
                setUser(res.data);
                setName(res.data.name ?? "");
                setUsername(res.data.username);
                setEmail(res.data.email ?? "");
            } catch (err) {
                if (axios.isAxiosError(err) && err.response?.status === 401) {
                    clearToken();
                    router.push("/signin");
                    return;
                }
                setLoadError("Could not load your profile. Please try again.");
            } finally {
                setLoading(false);
            }
        };
        load();
    }, [router]);

    const handleSessionExpired = () => {
        clearToken();
        router.push("/signin");
    };

    const logout = () => {
        clearToken();
        router.push("/");
    };

    const saveProfile = async (e: React.FormEvent) => {
        e.preventDefault();
        setProfileError("");
        setProfileSuccess("");
        if (!username.trim()) {
            setProfileError("Username cannot be empty.");
            return;
        }
        setProfileSaving(true);
        try {
            const res = await axios.patch<Me>(
                `${BACKEND_URL}/user/me`,
                {
                    name: name.trim() || null,
                    username: username.trim(),
                    email: email.trim() || null,
                },
                { headers: { Authorization: `Bearer ${getToken()}` } }
            );
            setUser(res.data);
            setName(res.data.name ?? "");
            setUsername(res.data.username);
            setEmail(res.data.email ?? "");
            setProfileSuccess("Profile updated.");
        } catch (err) {
            if (axios.isAxiosError(err) && err.response?.status === 401) {
                handleSessionExpired();
                return;
            }
            setProfileError(apiError(err, "Could not update profile."));
        } finally {
            setProfileSaving(false);
        }
    };

    const changePassword = async (e: React.FormEvent) => {
        e.preventDefault();
        setPwError("");
        setPwSuccess("");
        if (!currentPassword) {
            setPwError("Enter your current password.");
            return;
        }
        if (newPassword.length < 8) {
            setPwError("New password must be at least 8 characters.");
            return;
        }
        if (newPassword !== confirmPassword) {
            setPwError("New passwords do not match.");
            return;
        }
        setPwSaving(true);
        try {
            await axios.post(
                `${BACKEND_URL}/user/change-password`,
                { currentPassword, newPassword },
                { headers: { Authorization: `Bearer ${getToken()}` } }
            );
            setCurrentPassword("");
            setNewPassword("");
            setConfirmPassword("");
            setPwSuccess("Password changed.");
        } catch (err) {
            if (axios.isAxiosError(err) && err.response?.status === 401) {
                handleSessionExpired();
                return;
            }
            setPwError(apiError(err, "Could not change password."));
        } finally {
            setPwSaving(false);
        }
    };

    const deleteAccount = async (e: React.FormEvent) => {
        e.preventDefault();
        setDeleteError("");
        if (!deletePassword) {
            setDeleteError("Enter your password to confirm.");
            return;
        }
        if (!window.confirm("Delete your account and all monitored websites? This cannot be undone.")) {
            return;
        }
        setDeleteSaving(true);
        try {
            await axios.delete(`${BACKEND_URL}/user/me`, {
                headers: { Authorization: `Bearer ${getToken()}` },
                data: { password: deletePassword },
            });
            clearToken();
            router.push("/");
        } catch (err) {
            if (axios.isAxiosError(err) && err.response?.status === 401) {
                handleSessionExpired();
                return;
            }
            setDeleteError(apiError(err, "Could not delete account."));
        } finally {
            setDeleteSaving(false);
        }
    };

    const displayName = user?.name?.trim() || user?.username || "";
    const initials =
        displayName
            .split(/\s+/)
            .filter(Boolean)
            .slice(0, 2)
            .map((part) => part[0]?.toUpperCase() ?? "")
            .join("") || "?";
    const memberSince = user
        ? new Date(user.createdAt).toLocaleDateString(undefined, {
              year: "numeric",
              month: "short",
              day: "numeric",
          })
        : "";

    return (
        <div className="min-h-screen bg-slate-900">
            <header className="bg-slate-800 border-b border-slate-700">
                <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8">
                    <div className="flex justify-between items-center h-16">
                        <div className="flex items-center space-x-4">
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
                        <button
                            onClick={logout}
                            className="flex items-center space-x-2 text-slate-400 hover:text-white transition-colors px-3 py-2 rounded-lg hover:bg-slate-700"
                        >
                            <LogOut className="h-5 w-5" />
                            <span className="hidden sm:inline">Logout</span>
                        </button>
                    </div>
                </div>
            </header>

            <main className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
                {loading && <p className="text-sm text-slate-400">Loading profile…</p>}

                {loadError && (
                    <div className="bg-slate-800 border border-slate-700 rounded-xl p-6 flex items-start gap-3">
                        <AlertTriangle className="h-5 w-5 text-red-400 shrink-0" />
                        <div>
                            <p className="text-sm text-red-300">{loadError}</p>
                            <Link href="/dashboard" className="text-sm text-blue-400 hover:text-blue-300 underline">
                                Back to dashboard
                            </Link>
                        </div>
                    </div>
                )}

                {user && (
                    <>
                        <div className="flex items-center gap-4">
                            <div className="w-14 h-14 rounded-full bg-blue-600 text-white flex items-center justify-center text-lg font-semibold">
                                {initials}
                            </div>
                            <div>
                                <h1 className="text-2xl font-bold text-white">{displayName}</h1>
                                <p className="text-sm text-slate-400">
                                    @{user.username} · Member since {memberSince}
                                </p>
                            </div>
                        </div>

                        <section className="bg-slate-800 rounded-xl border border-slate-700 p-6">
                            <h2 className="text-lg font-semibold text-white">Profile</h2>
                            <p className="mt-1 text-sm text-slate-400">
                                Your name appears in the dashboard. Username is used to sign in.
                            </p>
                            <form onSubmit={saveProfile} className="mt-4 space-y-4">
                                <div>
                                    <label htmlFor="name" className="block text-sm font-medium text-slate-300 mb-2">
                                        Full name
                                    </label>
                                    <input
                                        id="name"
                                        type="text"
                                        value={name}
                                        onChange={(e) => setName(e.target.value)}
                                        className={inputClass}
                                        placeholder="Your full name"
                                        autoComplete="name"
                                    />
                                </div>
                                <div>
                                    <label htmlFor="username" className="block text-sm font-medium text-slate-300 mb-2">
                                        Username
                                    </label>
                                    <input
                                        id="username"
                                        type="text"
                                        value={username}
                                        onChange={(e) => setUsername(e.target.value)}
                                        className={inputClass}
                                        placeholder="Username"
                                        required
                                    />
                                </div>
                                <div>
                                    <label htmlFor="email" className="block text-sm font-medium text-slate-300 mb-2">
                                        Email <span className="text-slate-500">(optional)</span>
                                    </label>
                                    <input
                                        id="email"
                                        type="email"
                                        value={email}
                                        onChange={(e) => setEmail(e.target.value)}
                                        className={inputClass}
                                        placeholder="you@example.com"
                                        autoComplete="email"
                                    />
                                </div>
                                {profileError && (
                                    <p className="text-sm text-red-400" role="alert">
                                        {profileError}
                                    </p>
                                )}
                                {profileSuccess && (
                                    <p className="text-sm text-green-400" role="status">
                                        {profileSuccess}
                                    </p>
                                )}
                                <button
                                    type="submit"
                                    disabled={profileSaving}
                                    className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
                                >
                                    {profileSaving ? "Saving…" : "Save profile"}
                                </button>
                            </form>
                        </section>

                        <section className="bg-slate-800 rounded-xl border border-slate-700 p-6">
                            <h2 className="text-lg font-semibold text-white">Change password</h2>
                            <p className="mt-1 text-sm text-slate-400">
                                Use at least 8 characters for your new password.
                            </p>
                            <form onSubmit={changePassword} className="mt-4 space-y-4">
                                <div>
                                    <label htmlFor="currentPassword" className="block text-sm font-medium text-slate-300 mb-2">
                                        Current password
                                    </label>
                                    <input
                                        id="currentPassword"
                                        type="password"
                                        value={currentPassword}
                                        onChange={(e) => setCurrentPassword(e.target.value)}
                                        className={inputClass}
                                        autoComplete="current-password"
                                        required
                                    />
                                </div>
                                <div>
                                    <label htmlFor="newPassword" className="block text-sm font-medium text-slate-300 mb-2">
                                        New password
                                    </label>
                                    <input
                                        id="newPassword"
                                        type="password"
                                        value={newPassword}
                                        onChange={(e) => setNewPassword(e.target.value)}
                                        className={inputClass}
                                        autoComplete="new-password"
                                        minLength={8}
                                        required
                                    />
                                </div>
                                <div>
                                    <label htmlFor="confirmPassword" className="block text-sm font-medium text-slate-300 mb-2">
                                        Confirm new password
                                    </label>
                                    <input
                                        id="confirmPassword"
                                        type="password"
                                        value={confirmPassword}
                                        onChange={(e) => setConfirmPassword(e.target.value)}
                                        className={inputClass}
                                        autoComplete="new-password"
                                        minLength={8}
                                        required
                                    />
                                </div>
                                {pwError && (
                                    <p className="text-sm text-red-400" role="alert">
                                        {pwError}
                                    </p>
                                )}
                                {pwSuccess && (
                                    <p className="text-sm text-green-400" role="status">
                                        {pwSuccess}
                                    </p>
                                )}
                                <button
                                    type="submit"
                                    disabled={pwSaving}
                                    className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
                                >
                                    {pwSaving ? "Changing…" : "Change password"}
                                </button>
                            </form>
                        </section>

                        <section className="bg-slate-800 rounded-xl border border-red-500/40 p-6">
                            <h2 className="text-lg font-semibold text-red-300">Danger zone</h2>
                            <p className="mt-1 text-sm text-slate-400">
                                Deleting your account permanently removes your profile, monitored websites and
                                their tick history. This cannot be undone.
                            </p>
                            <form onSubmit={deleteAccount} className="mt-4 space-y-3">
                                <label htmlFor="deletePassword" className="block text-sm font-medium text-slate-300">
                                    Confirm with your password
                                </label>
                                <input
                                    id="deletePassword"
                                    type="password"
                                    value={deletePassword}
                                    onChange={(e) => setDeletePassword(e.target.value)}
                                    className={inputClass}
                                    autoComplete="current-password"
                                    placeholder="Current password"
                                />
                                {deleteError && (
                                    <p className="text-sm text-red-400" role="alert">
                                        {deleteError}
                                    </p>
                                )}
                                <button
                                    type="submit"
                                    disabled={deleteSaving}
                                    className="px-4 py-2.5 bg-red-600 hover:bg-red-700 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
                                >
                                    {deleteSaving ? "Deleting…" : "Delete account"}
                                </button>
                            </form>
                        </section>
                    </>
                )}
            </main>
        </div>
    );
}
