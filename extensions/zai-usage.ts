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
 *   - TOKENS_LIMIT unit=3: 5-hour rolling token window (badge `zai 5h …`)
 *   - TOKENS_LIMIT unit=6: weekly quota (badge `wk …`; some plans / international site only; details in /usage)
 *   - TIME_LIMIT   unit=5: tools/search, monthly (badge `web …`; details in /usage)
 * The badge shows every quota the API reports — `zai 5h 28% · wk 4% · web 0%`: one colored segment
 * each, joined by a dim ` · `; segments the plan doesn't report are omitted.
 * No local-session fallback: a per-machine token count would not match the server-side window
 * (other devices, cache tokens, provider matching), so while the API is unreachable the badge
 * is simply omitted.
 *
 * Rendering: leaves pi's native footer alone and publishes the badge with
 * ctx.ui.setStatus("zai-usage", …), so it joins the footer's extension status line (shared
 * with other extensions' statuses, e.g. pi-token-speed's `⚡ TPS`):
 *   `~/proj (main) • session`
 *   `↑1k ↓227 R50k CH92.3% $0.123 70.5%/200K (auto)        glm-5.1`
 *   `⚡ TPS: 25.0 tok/s zai 5h 28% · wk 4% · web 0%`
 * The status text is only re-published after each quota refresh (message_end, 60 s poll, at most
 * one request per 30 s) — nothing touches the session on every frame.
 *
 * Environment variables:
 *   PI_USAGE_BASE      quota endpoint host (default auto per provider: zai-coding-cn→bigmodel.cn, else z.ai)
 *
 * Command:
 *   /usage   toggle the quota detail popup (plan tier / 5h tokens / tool quotas / reset times)
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const WIDGET_KEY = "zai-usage-detail";
const STATUS_KEY = "zai-usage";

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

/** Badge/widget color for a usage percentage: green <70%, yellow 70–89%, red ≥90% */
function tierColor(pct: number): string {
	return pct >= 90 ? "error" : pct >= 70 ? "warning" : "success";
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

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | undefined;
	let widgetOpen = false;

	let quota: Quota | null = null;
	let lastFetch = 0;
	let fetching = false;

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
		// min 30s between fetches so message_end doesn't hammer the API — also while the API keeps
		// failing (quota still null): a bad key then costs one request per 30s, not one per message
		if (Date.now() - lastFetch < 30_000) return;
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
		} catch {
			/* ignore */
		} finally {
			fetching = false;
			publishBadge(ctx); // quota may have changed → refresh the status line
			if (widgetOpen) renderWidget(ctx);
		}
	}

	/** Badge (colored) for the extension status line; undefined = nothing to show yet */
	function zaiBadge(_ctx: any, theme: any): string | undefined {
		if (!quota) return undefined; // loading / API unreachable: omit the badge
		// one colored segment per quota the API reports; missing ones are omitted (no `--` placeholders)
		const seg = (label: string, tier: LimitTier) =>
			theme.fg(tierColor(tier.percentage), `${label} ${Math.round(tier.percentage)}%`);
		const parts = [
			quota.tokens ? seg("zai 5h", quota.tokens) : null,
			quota.weekly ? seg("wk", quota.weekly) : null,
			quota.time ? seg("web", quota.time) : null,
		].filter((p): p is string => p !== null);
		return parts.length ? parts.join(theme.fg("dim", " · ")) : undefined;
	}

	/** Publish the badge to the extension status line (third line of pi's native footer) */
	function publishBadge(ctx: any): void {
		if (ctx?.mode !== "tui") return;
		// undefined = clear the entry (still loading / API failed)
		ctx.ui.setStatus(STATUS_KEY, zaiBadge(ctx, ctx.ui.theme));
	}

	function renderWidget(ctx: any): void {
		const th = ctx.ui.theme;
		const lines: string[] = [];
		lines.push(th.fg("accent", `zai · Zhipu GLM Coding Plan quota (${quotaBase(ctx)})`));
		if (!quota) {
			// still loading, no API key for this provider, or the API rejected / didn't answer
			lines.push(th.fg("warning", "Quota unavailable: no response from the Zhipu / Z.ai quota API"));
			lines.push(th.fg("dim", "Still loading, or the current provider's API key / network is not working — try /usage again"));
			lines.push(th.fg("muted", "Source: Zhipu /api/monitor/usage/quota/limit · /usage to close"));
			ctx.ui.setWidget(WIDGET_KEY, lines);
			return;
		}
		if (quota?.level) lines.push(th.fg("dim", `Plan: ${quota.level}`));
		if (quota?.tokens) {
			lines.push(th.fg(tierColor(quota.tokens.percentage), `5h token window: ${Math.round(quota.tokens.percentage)}% used`));
			if (quota.tokens.resetMs) {
				const mins = Math.max(0, Math.round((quota.tokens.resetMs - Date.now()) / 60000));
				lines.push(th.fg("dim", `  resets: ${new Date(quota.tokens.resetMs).toLocaleString()} (~${mins} min left)`));
			}
		} else {
			lines.push(th.fg("warning", "5h token window: not reported by the API for this plan"));
		}
		if (quota?.weekly) {
			lines.push(th.fg(tierColor(quota.weekly.percentage), `Weekly quota (wk): ${Math.round(quota.weekly.percentage)}% used`));
			if (quota.weekly.resetMs) {
				const days = Math.max(0, Math.round((quota.weekly.resetMs - Date.now()) / 86400000));
				lines.push(th.fg("dim", `  resets: ${new Date(quota.weekly.resetMs).toLocaleString()} (~${days}d left)`));
			}
		}
		if (quota?.time) {
			lines.push(th.fg(tierColor(quota.time.percentage), `Tools/search (web): ${Math.round(quota.time.percentage)}% used`));
			if (quota.timeDetails?.length) {
				lines.push(th.fg("dim", "  " + quota.timeDetails.map((d) => `${d.model} ${d.usage}`).join(" · ")));
			}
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
