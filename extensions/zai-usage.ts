/**
 * zai-usage.ts — show your **real server-side quota** for Zhipu GLM / Z.ai Coding Plan
 * on pi's footer status line.
 *
 * Zhipu/Z.ai actually exposes a quota endpoint (per cc-switch's coding_plan implementation):
 *   GET {base}/api/monitor/usage/quota/limit
 *   Authorization: Bearer <api_key>   ← tested: both the CN site (bare key / Bearer) and the
 *                                       international site accept Bearer; always use Bearer.
 *   Content-Type: application/json
 *   Accept-Language: en-US,en
 * Response data.limits[] (unit semantics from the z.ai frontend source):
 *   - TOKENS_LIMIT unit=3: 5-hour rolling token window (main badge)
 *   - TOKENS_LIMIT unit=6: weekly quota (some plans / international site only; shown in /usage)
 *   - TIME_LIMIT   unit=5: tools/search (monthly)
 * This extension uses TOKENS_LIMIT(unit=3) as the main badge — accurate across devices,
 * with reset countdown.
 * When the API is unreachable, falls back to scanning local session JSONLs for a local
 * approximation (distinguished by a ~ prefix).
 *
 * Rendering: leaves pi's native footer alone and publishes the badge with
 * ctx.ui.setStatus("zai-usage", …), so it joins the footer's extension status line (shared
 * with other extensions' statuses, e.g. pi-token-speed's `⚡ TPS`):
 *   `~/proj (main) • session`
 *   `↑1k ↓227 R50k CH92.3% $0.123 70.5%/200K (auto)        glm-5.1`
 *   `⚡ TPS: 25.0 tok/s zai 5h 28%`
 * The status text is only re-published when the quota / local estimate changes (message_end,
 * 60 s poll) — nothing scans the session on every frame.
 *
 * Environment variables:
 *   PI_USAGE_BASE      quota endpoint host (default auto per provider: zai-coding-cn→bigmodel.cn, else z.ai)
 *   PI_USAGE_WINDOW_H  rolling window hours for the local fallback (default 5)
 *   PI_USAGE_PROVIDER  provider substring match for the local fallback
 *
 * Command:
 *   /usage   toggle the quota detail popup (plan tier / 5h tokens / tool quotas / reset times)
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const WIDGET_KEY = "zai-usage-detail";
const STATUS_KEY = "zai-usage";

// ── Compact number formatting ────────────────────────────────────────────
function fmt(n: number): string {
	if (n < 1000) return `${Math.round(n)}`;
	if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
	return `${(n / 1_000_000).toFixed(2)}M`;
}
// ── Server-side quota ──────────────────────────────────────────────
interface LimitTier {
	percentage: number;
	resetMs: number | null;
}
interface Quota {
	level: string | null; // plan tier: lite / pro / ...
	tokens: LimitTier | null; // TOKENS_LIMIT, unit=3 (5h token window) — main badge
	weekly: LimitTier | null; // TOKENS_LIMIT, unit=6 (weekly quota; some plans / intl site only)
	time: LimitTier | null; // TIME_LIMIT, unit=5 (tools/search, monthly)
	timeDetails?: { model: string; usage: number }[];
	queriedAt: number;
}

/** Fetch the quota endpoint; parse TOKENS_LIMIT(unit=3) and TIME_LIMIT. Uses Bearer auth. */
async function fetchQuota(base: string, apiKey: string): Promise<Quota | null> {
	let resp: Response;
	try {
		resp = await fetch(`${base}/api/monitor/usage/quota/limit`, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"Content-Type": "application/json",
				"Accept-Language": "en-US,en",
			},
			signal: AbortSignal.timeout(15000),
		});
	} catch {
		return null;
	}
	if (resp.status === 401 || resp.status === 403) return null;
	if (!resp.ok) return null;
	let body: any;
	try {
		body = await resp.json();
	} catch {
		return null;
	}
	if (body?.success === false) return null;
	const data = body?.data;
	if (!data) return null;

	let tokens: LimitTier | null = null;
	let weekly: LimitTier | null = null;
	let time: LimitTier | null = null;
	let timeDetails: { model: string; usage: number }[] | undefined;
	for (const lim of data.limits ?? []) {
		if (lim.type === "TOKENS_LIMIT" && lim.unit === 3 && !tokens) {
			tokens = { percentage: Number(lim.percentage) || 0, resetMs: lim.nextResetTime ?? null };
		} else if (lim.type === "TOKENS_LIMIT" && lim.unit === 6 && !weekly) {
			weekly = { percentage: Number(lim.percentage) || 0, resetMs: lim.nextResetTime ?? null };
		} else if (lim.type === "TIME_LIMIT" && !time) {
			time = { percentage: Number(lim.percentage) || 0, resetMs: lim.nextResetTime ?? null };
			timeDetails = (lim.usageDetails ?? []).map((d: any) => ({
				model: String(d.modelCode ?? "?"),
				usage: Number(d.usage) || 0,
			}));
		}
	}
	return {
		level: data.level ? String(data.level) : null,
		tokens,
		weekly,
		time,
		timeDetails,
		queriedAt: Date.now(),
	};
}

// ── Local fallback: scan session JSONLs ────────────────────────────────
interface LocalTotals {
	total: number;
	input: number;
	output: number;
	cache: number;
}
function computeWindowLocal(globalRoot: string, windowMs: number, providerMatch: string): LocalTotals {
	const cutoff = Date.now() - windowMs;
	let total = 0,
		input = 0,
		output = 0,
		cache = 0;
	let projectDirs: string[] = [];
	try {
		projectDirs = fs
			.readdirSync(globalRoot, { withFileTypes: true })
			.filter((d) => d.isDirectory())
			.map((d) => path.join(globalRoot, d.name));
	} catch {
		return { total, input, output, cache };
	}
	for (const dir of projectDirs) {
		let files: string[] = [];
		try {
			files = fs
				.readdirSync(dir)
				.filter((f) => f.endsWith(".jsonl"))
				.map((f) => path.join(dir, f));
		} catch {
			continue;
		}
		for (const file of files) {
			let stat;
			try {
				stat = fs.statSync(file);
			} catch {
				continue;
			}
			if (stat.mtimeMs < cutoff) continue;
			let content: string;
			try {
				content = fs.readFileSync(file, "utf8");
			} catch {
				continue;
			}
			for (const line of content.split("\n")) {
				const t = line.trim();
				if (!t) continue;
				let e: any;
				try {
					e = JSON.parse(t);
				} catch {
					continue;
				}
				if (e.type !== "message") continue;
				const m = e.message;
				if (!m || m.role !== "assistant") continue;
				if (!(typeof m.provider === "string" && m.provider.includes(providerMatch))) continue;
				const ts =
					typeof e.timestamp === "string"
						? Date.parse(e.timestamp)
						: typeof m.timestamp === "number"
							? m.timestamp
							: 0;
				if (!ts || ts < cutoff) continue;
				const u = m.usage || {};
				input += u.input || 0;
				output += u.output || 0;
				cache += (u.cacheRead || 0) + (u.cacheWrite || 0);
				total += u.totalTokens ?? (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
			}
		}
	}
	return { total, input, output, cache };
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | undefined;
	let widgetOpen = false;

	const windowH = Number(process.env.PI_USAGE_WINDOW_H ?? 5) || 5;
	const windowMs = windowH * 3600 * 1000;

	let quota: Quota | null = null;
	let local: LocalTotals | null = null; // local fallback
	let lastFetch = 0;
	let fetching = false;

	function providerMatch(ctx: any): string {
		return process.env.PI_USAGE_PROVIDER ?? ctx?.model?.provider ?? "zai";
	}
	function globalRoot(ctx: any): string {
		return path.dirname(ctx.sessionManager.getSessionDir());
	}
	function quotaBase(ctx: any): string {
		if (process.env.PI_USAGE_BASE) return process.env.PI_USAGE_BASE;
		const prov = String(ctx?.model?.provider ?? "");
		// zai-coding-cn / contains bigmodel → CN site; otherwise international site
		if (prov.includes("cn") || prov.includes("bigmodel")) return "https://open.bigmodel.cn";
		return "https://api.z.ai";
	}

	async function refreshQuota(ctx: any): Promise<void> {
		if (fetching) return;
		// min 30s between fetches so message_end doesn't hammer the API
		if (Date.now() - lastFetch < 30_000 && quota) return;
		fetching = true;
		lastFetch = Date.now();
		try {
			const provider = ctx?.model?.provider;
			let key: string | undefined;
			try {
				key = await ctx.modelRegistry?.getApiKeyForProvider?.(provider);
			} catch {
				/* ignore */
			}
			if (!key) {
				// fallback: read auth.json directly
				try {
					const auth = JSON.parse(
						fs.readFileSync(path.join(path.dirname(globalRoot(ctx)), "auth.json"), "utf8"),
					);
					key = auth?.[provider]?.key;
				} catch {
					/* ignore */
				}
			}
			if (key) {
				const q = await fetchQuota(quotaBase(ctx), key);
				if (q) quota = q;
			}
			// local fallback is always refreshed (feeds /usage details and the API-failure badge)
			local = computeWindowLocal(globalRoot(ctx), windowMs, providerMatch(ctx));
		} catch {
			/* ignore */
		} finally {
			fetching = false;
			publishBadge(ctx); // quota / local estimate just changed → refresh the status line
			if (widgetOpen) renderWidget(ctx);
		}
	}

	/** Badge (colored) for the extension status line; undefined = nothing to show yet */
	function zaiBadge(ctx: any, theme: any): string | undefined {
		if (quota?.tokens) {
			const pct = quota.tokens.percentage;
			const color = pct >= 90 ? "error" : pct >= 70 ? "warning" : "success";
			return theme.fg(color, `zai ${windowH}h ${Math.round(pct)}%`);
		}
		if (local && local.total > 0) return `zai ${windowH}h ~${fmt(local.total)}`; // ~ marks a local estimate
		return undefined; // loading/failed: omit the badge
	}

	/** Publish the badge to the extension status line (third line of pi's native footer) */
	function publishBadge(ctx: any): void {
		if (ctx?.mode !== "tui") return;
		// undefined = clear the entry (still loading / API failed and no local estimate)
		ctx.ui.setStatus(STATUS_KEY, zaiBadge(ctx, ctx.ui.theme));
	}

	function renderWidget(ctx: any): void {
		if (!quota && !local) return;
		const th = ctx.ui.theme;
		const lines: string[] = [];
		lines.push(th.fg("accent", `zai · Zhipu GLM Coding Plan quota (${quotaBase(ctx)})`));
		if (quota?.level) lines.push(th.fg("dim", `Plan: ${quota.level}`));
		if (quota?.tokens) {
			const color = quota.tokens.percentage >= 90 ? "error" : quota.tokens.percentage >= 70 ? "warning" : "success";
			lines.push(th.fg(color, `5h token window: ${Math.round(quota.tokens.percentage)}% used`));
			if (quota.tokens.resetMs) {
				const mins = Math.max(0, Math.round((quota.tokens.resetMs - Date.now()) / 60000));
				lines.push(th.fg("dim", `  resets: ${new Date(quota.tokens.resetMs).toLocaleString()} (~${mins} min left)`));
			}
		} else {
			lines.push(th.fg("warning", "5h token window: API unavailable (local estimate only)"));
		}
		if (quota?.weekly) {
			const color = quota.weekly.percentage >= 90 ? "error" : quota.weekly.percentage >= 70 ? "warning" : "success";
			lines.push(th.fg(color, `Weekly quota: ${Math.round(quota.weekly.percentage)}% used`));
			if (quota.weekly.resetMs) {
				const days = Math.max(0, Math.round((quota.weekly.resetMs - Date.now()) / 86400000));
				lines.push(th.fg("dim", `  resets: ${new Date(quota.weekly.resetMs).toLocaleString()} (~${days}d left)`));
			}
		}
		if (quota?.time) {
			const color = quota.time.percentage >= 90 ? "error" : quota.time.percentage >= 70 ? "warning" : "success";
			lines.push(th.fg(color, `Tools/search quota: ${Math.round(quota.time.percentage)}% used`));
			if (quota.timeDetails?.length) {
				lines.push(th.fg("dim", "  " + quota.timeDetails.map((d) => `${d.model} ${d.usage}`).join(" · ")));
			}
		}
		if (local && local.total > 0) {
			lines.push(
				th.fg(
					"dim",
					`Local est. (~): ${fmt(local.total)} tok  in ${fmt(local.input)} out ${fmt(local.output)} cache ${fmt(local.cache)}`,
				),
			);
		}
		lines.push(th.fg("muted", "Source: Zhipu /api/monitor/usage/quota/limit · /usage to close"));
		ctx.ui.setWidget(WIDGET_KEY, lines);
	}

	let lastCtx: any;

	pi.on("session_start", (_e, ctx) => {
		lastCtx = ctx;
		if (ctx.mode !== "tui") return;
		publishBadge(ctx);
		refreshQuota(ctx);
		if (!timer) {
			// periodic refresh: rolling window slides / quota changes over time
			timer = setInterval(() => {
				if (lastCtx) refreshQuota(lastCtx);
			}, 60_000);
		}
	});

	pi.on("message_end", (_e, ctx) => {
		lastCtx = ctx;
		refreshQuota(ctx);
	});

	pi.on("session_shutdown", () => {
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
		widgetOpen = false;
	});

	pi.registerCommand("usage", {
		description: "Toggle Zhipu Coding Plan quota details",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("This command is only available in the interactive TUI", "info");
				return;
			}
			widgetOpen = !widgetOpen;
			if (!widgetOpen) {
				ctx.ui.setWidget(WIDGET_KEY, undefined);
				ctx.ui.notify("Quota details closed", "info");
				return;
			}
			await refreshQuota(ctx);
			renderWidget(ctx);
		},
	});
}
