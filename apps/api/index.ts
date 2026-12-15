import express from "express";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { prisma }  from "store/client";
import { AuthInput, SignupInput, ProfileUpdateInput, ChangePasswordInput, DeleteAccountInput, MonitoringTickInput, WebsiteInput } from "./types";
import { authMiddleWare, internalAuth } from "./middleware";
import { assertPublicUrl } from "./lib/validateUrl";
import cors from "cors";

const MAX_WEBSITES_PER_USER = 25;

const websiteRateLimit = (() => {
    const limit = 20;
    const windowMs = 60 * 60 * 1000;
    const hits = new Map<string, number[]>();
    return (userId: string, res: Response): boolean => {
        const now = Date.now();
        const recent = (hits.get(userId) ?? []).filter((t) => now - t < windowMs);
        if (recent.length >= limit) {
            hits.set(userId, recent);
            res.status(429).json({ error: "Too many websites added recently, slow down" });
            return false;
        }
        recent.push(now);
        hits.set(userId, recent);
        return true;
    };
})();

const app = express();
app.use(express.json());
app.use(cors({
  origin: [
    "https://statusbus.byaniket.site",
    "http://localhost:3000" // local development
  ],
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}))

app.post("/user/signup", async (req, res) => {
    const user_data = SignupInput.safeParse(req.body);
    if (!user_data.success){
        res.status(403).json({ error: "Invalid signup data" });
        return;
    }
    const { username, name, email } = user_data.data;
    const normalizedEmail = email ? email.toLowerCase() : null;
    try {
        const hashedPassword = await bcrypt.hash(user_data.data.password, 10);
        let user = await prisma.user.create({
            data: {
                username,
                password: hashedPassword,
                name: name ? name : null,
                email: normalizedEmail,
            }
        })
        res.json({
            id: user.id
        })
    } catch (error: any) {
        if (error?.code === "P2002") {
            if (normalizedEmail) {
                const existingEmail = await prisma.user.findUnique({ where: { email: normalizedEmail } });
                if (existingEmail) {
                    return res.status(409).json({ error: "Email is already in use" });
                }
            }
            const existingUsername = await prisma.user.findUnique({ where: { username } });
            if (existingUsername) {
                return res.status(409).json({ error: "Username is already taken" });
            }
            return res.status(409).json({ error: "Username or email is already in use" });
        }
        console.error("Signup failed:", error);
        return res.status(503).json({ error: "Service temporarily unavailable" });
    }
})

app.post("/user/signin", async (req, res) => {
    const user_data = AuthInput.safeParse(req.body);
    if (!user_data.success){
        res.status(403).send("");
        return;
    }
    try {
        let user = await prisma.user.findUnique({
            where: {
                username: user_data.data.username
            }
        })
        if (!user) {
            res.status(401).json({ error: "Invalid username or password" });
            return;
        }
        const passwordMatches = await bcrypt.compare(user_data.data.password, user.password);
        if (!passwordMatches) {
            if (user.password === user_data.data.password) {
                const hashedPassword = await bcrypt.hash(user.password, 10);
                await prisma.user.update({
                    where: { id: user.id },
                    data: { password: hashedPassword }
                });
            } else {
                res.status(401).json({ error: "Invalid username or password" });
                return;
            }
        }
        let token = jwt.sign({
            sub: user.id
        }, process.env.JWT_SECRET!, {
            expiresIn: "7d"
        });
        res.json({
            jwt: token
        })
    } catch (error) {
        console.error("Signin failed:", error);
        res.status(503).json({ error: "Service temporarily unavailable" });
        return;
    }
})

app.get("/user/me", authMiddleWare, async (req, res) => {
    try {
        const user = await prisma.user.findUnique({
            where: { id: req.user_id },
            select: { id: true, username: true, name: true, email: true, createdAt: true },
        });
        if (!user) {
            return res.status(404).json({ error: "User not found" });
        }
        return res.json(user);
    } catch (error) {
        console.error("Profile fetch failed:", error);
        return res.status(503).json({ error: "Service temporarily unavailable" });
    }
});

app.patch("/user/me", authMiddleWare, async (req, res) => {
    const parsed = ProfileUpdateInput.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ error: "Invalid profile data" });
    }
    const data: { name?: string | null; username?: string; email?: string | null } = {};
    if (parsed.data.name !== undefined) {
        data.name = parsed.data.name && parsed.data.name.length > 0 ? parsed.data.name : null;
    }
    if (parsed.data.username !== undefined) {
        data.username = parsed.data.username;
    }
    if (parsed.data.email !== undefined) {
        data.email = parsed.data.email ? parsed.data.email.toLowerCase() : null;
    }
    if (Object.keys(data).length === 0) {
        return res.status(400).json({ error: "Nothing to update" });
    }
    try {
        const user = await prisma.user.update({
            where: { id: req.user_id },
            data,
            select: { id: true, username: true, name: true, email: true, createdAt: true },
        });
        return res.json(user);
    } catch (error: any) {
        if (error?.code === "P2002") {
            if (data.email) {
                const existingEmail = await prisma.user.findUnique({ where: { email: data.email } });
                if (existingEmail && existingEmail.id !== req.user_id) {
                    return res.status(409).json({ error: "Email is already in use" });
                }
            }
            if (data.username) {
                const existingUsername = await prisma.user.findUnique({ where: { username: data.username } });
                if (existingUsername && existingUsername.id !== req.user_id) {
                    return res.status(409).json({ error: "Username is already taken" });
                }
            }
            return res.status(409).json({ error: "Username or email is already in use" });
        }
        if (error?.code === "P2025") {
            return res.status(404).json({ error: "User not found" });
        }
        console.error("Profile update failed:", error);
        return res.status(503).json({ error: "Service temporarily unavailable" });
    }
});

app.post("/user/change-password", authMiddleWare, async (req, res) => {
    const parsed = ChangePasswordInput.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ error: "New password must be between 8 and 72 characters" });
    }
    try {
        const user = await prisma.user.findUnique({ where: { id: req.user_id } });
        if (!user) {
            return res.status(404).json({ error: "User not found" });
        }
        const matches =
            (await bcrypt.compare(parsed.data.currentPassword, user.password)) ||
            user.password === parsed.data.currentPassword;
        if (!matches) {
            return res.status(400).json({ error: "Current password is incorrect" });
        }
        const hashed = await bcrypt.hash(parsed.data.newPassword, 10);
        await prisma.user.update({ where: { id: user.id }, data: { password: hashed } });
        return res.json({ ok: true });
    } catch (error) {
        console.error("Change password failed:", error);
        return res.status(503).json({ error: "Service temporarily unavailable" });
    }
});

app.delete("/user/me", authMiddleWare, async (req, res) => {
    const parsed = DeleteAccountInput.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ error: "Password is required" });
    }
    try {
        const user = await prisma.user.findUnique({ where: { id: req.user_id } });
        if (!user) {
            return res.status(404).json({ error: "User not found" });
        }
        const matches =
            (await bcrypt.compare(parsed.data.password, user.password)) ||
            user.password === parsed.data.password;
        if (!matches) {
            return res.status(400).json({ error: "Password is incorrect" });
        }
        await prisma.$transaction([
            prisma.website.deleteMany({ where: { user_id: user.id } }),
            prisma.user.delete({ where: { id: user.id } }),
        ]);
        return res.json({ ok: true });
    } catch (error) {
        console.error("Delete account failed:", error);
        return res.status(503).json({ error: "Service temporarily unavailable" });
    }
});

app.post("/website", authMiddleWare, async (req, res) => {
    const parsed = WebsiteInput.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ error: "Invalid website URL" });
    }
    const url = parsed.data.url;
    try {
        await assertPublicUrl(url);
    } catch (error) {
        return res.status(422).json({ error: error instanceof Error ? error.message : "Invalid URL" });
    }
    if (!websiteRateLimit(req.user_id, res)) {
        return;
    }
    const count = await prisma.website.count({ where: { user_id: req.user_id } });
    if (count >= MAX_WEBSITES_PER_USER) {
        return res.status(429).json({ error: "Website limit reached" });
    }
    const website = await prisma.website.create({
        data: {
            url,
            user_id: req.user_id,
            createdAt: new Date()
        }
    });

    res.json({ id: website.id });
});

app.get("/status/:websiteId", authMiddleWare, async (req, res) => {
    const website = await prisma.website.findFirst({
        where: {
            user_id: req.user_id,
            id: req.params.websiteId
        },
        include: {
            ticks: {
                orderBy: [{
                    createdAt: 'desc'
                }],
                take: 10
            }
        }
    })
    if(!website){
        res.status(409).json({
            message: "Not Found"
        })
        return;
    }
    res.json({
        url: website.url,
        id: website.id,
        user_id:website.user_id
    })
});

app.get("/websites", authMiddleWare, async (req, res) =>{
    const websites = await prisma.website.findMany({
    where: { user_id: req.user_id },
    include: {
        ticks: {
        orderBy: { createdAt: 'desc' },
        take: 1, // Get the latest tick
        },
    },
    });

    // Format the result objects for the frontend
    const formatted = websites.map(site => {
    const latestTick = site.ticks[0];
    return {
        id: site.id,
        url: site.url,
        status: latestTick?.status ?? "Unknown",
        responseTime: latestTick?.rt_ms ?? 0,
        lastChecked: latestTick?.createdAt ?? "NA",
    };
    });
    res.json({ websites: formatted });
});

// --- Uptime history: bucketed ticks for the per-website uptime graph ---
// Windows are UTC epoch-aligned so both series and tick buckets share boundaries.
const HISTORY_WINDOWS = {
    "24h": { bucketSec: 900, buckets: 96 }, // 15-min buckets
    "7d": { bucketSec: 3600, buckets: 168 }, // 1-hour buckets
    "30d": { bucketSec: 21600, buckets: 120 }, // 6-hour buckets
    "90d": { bucketSec: 86400, buckets: 90 }, // 1-day buckets
    "180d": { bucketSec: 86400, buckets: 180 }, // 1-day buckets
} as const;

interface HistoryRow {
    t: Date;
    region_id: string;
    up: number;
    down: number;
    unknown: number;
    avg_rt_ms: number | null;
}

interface RegionBucketStats {
    up: number;
    down: number;
    unknown: number;
    checks: number;
    avgRtMs: number | null;
}

const REGION_NAMES: Record<string, string> = { "1": "India", "2": "US" };

app.get("/website/:websiteId/history", authMiddleWare, async (req, res) => {
    const window = String(req.query.window ?? "");
    const cfg = HISTORY_WINDOWS[window as keyof typeof HISTORY_WINDOWS];
    if (!cfg) {
        return res.status(400).json({ error: "window must be one of: 24h, 7d, 30d, 90d, 180d" });
    }
    const website = await prisma.website.findFirst({
        where: { user_id: req.user_id, id: req.params.websiteId },
        select: { id: true },
    });
    if (!website) {
        return res.status(409).json({ message: "Not Found" });
    }
    try {
        // generate_series keeps the x-axis continuous: empty buckets (outages,
        // paused cluster, website not yet added) come back as zeros so the
        // frontend renders an honest gap instead of a shrunk range.
        const rows = await prisma.$queryRaw<HistoryRow[]>`
            WITH series AS (
                SELECT to_timestamp(
                    floor(extract(epoch FROM now()) / ${cfg.bucketSec}::double precision)::bigint * ${cfg.bucketSec}::bigint
                    - (${cfg.buckets}::int - 1 - i) * ${cfg.bucketSec}::bigint
                ) AT TIME ZONE 'UTC' AS t
                FROM generate_series(0, ${cfg.buckets - 1}::int) AS i
            ),
            regions(region_id) AS (
                VALUES ('1'), ('2')
            ),
            tick_buckets AS (
                SELECT
                    floor(extract(epoch FROM tk."createdAt") / ${cfg.bucketSec}::double precision)::bigint
                        * ${cfg.bucketSec}::bigint AS bucket_ts,
                    tk.region_id,
                    COUNT(*) FILTER (WHERE tk.status = 'Up')::int      AS up,
                    COUNT(*) FILTER (WHERE tk.status = 'Down')::int     AS down,
                    COUNT(*) FILTER (WHERE tk.status = 'Unknown')::int  AS unknown,
                    AVG(tk.rt_ms)::double precision                     AS avg_rt_ms
                FROM "WebsiteTick" tk
                WHERE tk.website_id = ${website.id}
                  AND tk."createdAt" >= now()
                        - make_interval(secs => (${cfg.buckets}::int * ${cfg.bucketSec}::int)::double precision)
                GROUP BY 1, 2
            )
            SELECT s.t,
                   r.region_id,
                   COALESCE(k.up, 0)      AS up,
                   COALESCE(k.down, 0)    AS down,
                   COALESCE(k.unknown, 0) AS unknown,
                   k.avg_rt_ms            AS avg_rt_ms
            FROM series s
            CROSS JOIN regions r
            LEFT JOIN tick_buckets k
                ON k.bucket_ts = extract(epoch FROM s.t)::bigint
               AND k.region_id = r.region_id
            ORDER BY s.t, r.region_id
        `;

        const bucketsByTime = new Map<
            string,
            {
                t: Date;
                up: number;
                down: number;
                unknown: number;
                rtWeightedSum: number;
                rtChecks: number;
                regions: Record<string, RegionBucketStats>;
            }
        >();
        const regionTotals: Record<string, { up: number; down: number; unknown: number }> = {
            "1": { up: 0, down: 0, unknown: 0 },
            "2": { up: 0, down: 0, unknown: 0 },
        };

        for (const r of rows) {
            const key = r.t.toISOString();
            let bucket = bucketsByTime.get(key);
            if (!bucket) {
                bucket = { t: r.t, up: 0, down: 0, unknown: 0, rtWeightedSum: 0, rtChecks: 0, regions: {} };
                bucketsByTime.set(key, bucket);
            }
            const checks = r.up + r.down + r.unknown;
            bucket.regions[r.region_id] = {
                up: r.up,
                down: r.down,
                unknown: r.unknown,
                checks,
                avgRtMs: r.avg_rt_ms === null ? null : Math.round(r.avg_rt_ms),
            };
            bucket.up += r.up;
            bucket.down += r.down;
            bucket.unknown += r.unknown;
            if (r.avg_rt_ms !== null && checks > 0) {
                bucket.rtWeightedSum += r.avg_rt_ms * checks;
                bucket.rtChecks += checks;
            }
            const regionTotal = regionTotals[r.region_id];
            if (regionTotal) {
                regionTotal.up += r.up;
                regionTotal.down += r.down;
                regionTotal.unknown += r.unknown;
            }
        }

        const buckets = [...bucketsByTime.values()].map((b) => ({
            t: b.t,
            up: b.up,
            down: b.down,
            unknown: b.unknown,
            checks: b.up + b.down + b.unknown,
            avgRtMs: b.rtChecks === 0 ? null : Math.round(b.rtWeightedSum / b.rtChecks),
            regions: b.regions,
        }));

        let up = 0;
        let down = 0;
        let unknown = 0;
        for (const b of buckets) {
            up += b.up;
            down += b.down;
            unknown += b.unknown;
        }
        const checks = up + down + unknown;

        const regionSummaries = Object.keys(REGION_NAMES).map((id) => {
            const t = regionTotals[id] ?? { up: 0, down: 0, unknown: 0 };
            const c = t.up + t.down + t.unknown;
            return {
                id,
                name: REGION_NAMES[id],
                uptimePct: c === 0 ? null : Math.round((t.up / c) * 100000) / 1000,
                totals: { ...t, checks: c },
            };
        });

        res.json({
            window,
            bucketSec: cfg.bucketSec,
            uptimePct: checks === 0 ? null : Math.round((up / checks) * 100000) / 1000,
            totals: { up, down, unknown, checks },
            regions: regionSummaries,
            buckets,
        });
    } catch (error) {
        console.error("History fetch failed:", error);
        res.status(500).json({ error: "Unable to fetch website history" });
    }
});

app.get("/monitoring/websites", internalAuth, async (req, res) => {
  try {
    const websites = await prisma.website.findMany({
      select: {
        id: true,
        url: true,
        user_id: true,
        ticks: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { status: true, createdAt: true },
        },
      },
    });
    res.json({
      websites: websites.map((w) => ({
        id: w.id,
        url: w.url,
        user_id: w.user_id,
        lastStatus: w.ticks[0]?.status ?? "Unknown",
        lastCheckedAt: w.ticks[0]?.createdAt?.toISOString() ?? null,
      })),
    });
  } catch (error) {
    res.status(500).json({ error: "Unable to fetch websites to monitor" });
  }
});

app.post("/monitoring/tick", internalAuth, async (req, res) => {
  const parsed = MonitoringTickInput.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid tick payload" });
  }
  const { website_id, region_id, rt_ms, status } = parsed.data;
  try {
    const region = await prisma.region.findUnique({ where: { id: region_id } });
    if (!region) {
      return res.status(404).json({ error: "Region does not exist" });
    }
    const tick = await prisma.websiteTick.create({
      data: {
        website_id,
        region_id,
        rt_ms,
        status,
      },
    });
    res.json({ tick });
  } catch (error: any) {
    if (error?.code === "P2003") {
      return res.status(404).json({ error: "Website does not exist" });
    }
    console.error('Tick creation failed:', error);
    res.status(500).json({ error: "Tick creation failed" });
  }
});

app.get("/monitoring/tick-health", internalAuth, async (_req, res) => {
  try {
    const rows = await prisma.$queryRaw<
      { region_id: string; last_tick: Date | string | null; ticks: number }[]
    >`
      SELECT region_id,
             max("createdAt") AS last_tick,
             count(*)::int    AS ticks
      FROM "WebsiteTick"
      GROUP BY region_id
      ORDER BY region_id
    `;
    res.json({
      regions: rows.map((r) => ({
        region_id: r.region_id,
        lastTick: r.last_tick ? new Date(r.last_tick).toISOString() : null,
        ticks: r.ticks,
      })),
    });
  } catch (error) {
    console.error("Tick health failed:", error);
    res.status(500).json({ error: "Unable to read tick health" });
  }
});

app.get("/health", (req, res) => {
    res.status(200).send('ok')
});

const PORT = Number(process.env.PORT);
const HOST = process.env.HOST || '0.0.0.0';

app.get("/", (req, res) => {
    res.status(200).json({ status: "ok" })
});

app.listen(PORT, HOST, () => {
    console.log(`Server listening on http://${HOST}:${PORT}`);
});