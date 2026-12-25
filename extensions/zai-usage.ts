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
 *   - TOKENS_LIMIT unit=3: 5-hour rolling token window (badge `5h …`)
 *   - TOKENS_LIMIT unit=6: weekly quota (badge `wk …`; some plans / international site only; details in /usage)
 *   - TIME_LIMIT   unit=5: tools/search, monthly (badge `web …`; details in /usage)
 * The badge shows every quota the API reports — `5h 28% · wk 4% · web 0%`: one colored segment
 * each, joined by a dim ` · `; segments the plan doesn't report are omitted.
 * No local-session fallback: a per-machine token count would not match the server-side window
 * (other devices, cache tokens, provider matching), so while the API is unreachable the badge is
 * simply omitted.
 *
 * Rendering: leaves pi's native footer alone and publishes the badge with
 * ctx.ui.setStatus("zai-usage", …), so it joins the footer's extension status line (shared
 * with other extensions' statuses, e.g. pi-token-speed's `⚡ TPS`):
 *   `~/proj (main) • session`
 *   `↑1k ↓227 R50k CH92.3% $0.123 70.5%/200K (auto)        glm-5.1`
 *   `⚡ TPS: 25.0 tok/s 5h 28% · wk 4% · web 0%`
 * The status text is only re-published after each quota refresh (message_end, 60 s poll, at most
 * one request per 30 s) — nothing touches the session on every frame.
 *
 * Lifecycle: everything shown is session-scoped. In headless runs (print mode — which is what
 * subagents are) nothing is fetched or drawn at all, and a request that is still in flight when
 * the session shuts down never touches pi's ctx afterwards — pi invalidates it right after
 * session_shutdown and any access throws.
 *
 * Environment variables:
 *   PI_USAGE_BASE      quota endpoint host (default auto per provider: zai-coding-cn→bigmodel.cn, else z.ai)
 *
 * Command:
 *   /usage   toggle the quota detail popup (plan tier / 5h tokens / tool quotas / reset times)
 *
 * Tests: `npm test` (tests/zai-usage.test.ts; node --test, no build step).
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const WIDGET_KEY = "zai-usage-detail";
const STATUS_KEY = "zai-usage";
/** At most one quota request per this window, however many message_end events fire. */
const MIN_FETCH_INTERVAL_MS = 30_000;
/** Poll while a session is open: the 5h window slides even without new messages. */
const POLL_INTERVAL_MS = 60_000;
const FETCH_TIMEOUT_MS = 15_000;

// ── Types ───────────────────────────────────────────────────────────
export interface LimitTier {
	percentage: number;
	resetMs: number | null;
}
export interface Quota {
	level: string | null; // plan tier: lite / pro / ...
	tokens: LimitTier | null; // TOKENS_LIMIT, unit=3 (5h token window) — main badge
	weekly: LimitTier | null; // TOKENS_LIMIT, unit=6 (weekly quota; some plans / intl site only)
	time: LimitTier | null; // TIME_LIMIT, unit=5 (tools/search, monthly)
	timeDetails?: { model: string; usage: number }[];
	queriedAt: number;
}

/** The slice of pi's theme this extension draws with. */
export interface Theme {
	fg(color: string, text: string): string;
}

/**
 * The slice of pi's ExtensionContext this extension touches — nothing more (pi's ctx has much
 * more; naming only what is used keeps the dependency visible).
 *
 * Contract: pi invalidates the ctx right after `session_shutdown`; any property access throws
 * from then on. So never touch a ctx after an await that may span a shutdown.
 */
export interface Ctx {
	readonly mode: string;
	readonly model?: { provider?: string };
	readonly sessionManager: { getSessionDir(): string };
	readonly modelRegistry?: { getApiKeyForProvider?(provider: string | undefined): Promise<string | undefined> };
	readonly ui: {
		setStatus(key: string, value: string | undefined): void;
		setWidget(key: string, lines: string[] | undefined): void;
		notify(message: string, level?: string): void;
		theme: Theme;
	};
}

// ── Pure: quota endpoint host ───────────────────────────────────────
/** CN site for cn / bigmodel providers, the international site otherwise; PI_USAGE_BASE wins. */
export function quotaBase(provider: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
	if (env.PI_USAGE_BASE) return env.PI_USAGE_BASE;
	const prov = provider ?? "";
	if (prov.includes("cn") || prov.includes("bigmodel")) return "https://open.bigmodel.cn";
	return "https://api.z.ai";
}

// ── Pure: response → Quota ──────────────────────────────────────────
/** Map the quota API's JSON onto Quota; null when it reports a failure or carries no data. */
export function parseQuota(body: any): Quota | null {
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

// ── Pure: Quota → text ──────────────────────────────────────────────
/** Badge/widget color for a usage percentage: green <70%, yellow 70–89%, red ≥90% */
export function tierColor(pct: number): "success" | "warning" | "error" {
	return pct >= 90 ? "error" : pct >= 70 ? "warning" : "success";
}

/** Footer badge: one colored segment per reported quota joined by a dim ` · `; undefined = nothing to show. */
export function formatBadge(quota: Quota | null, theme: Theme): string | undefined {
	if (!quota) return undefined; // loading / API unreachable: omit the badge
	const segment = (label: string, tier: LimitTier) =>
		theme.fg(tierColor(tier.percentage), `${label} ${Math.round(tier.percentage)}%`);
	const parts = [
		quota.tokens ? segment("5h", quota.tokens) : null,
		quota.weekly ? segment("wk", quota.weekly) : null,
		quota.time ? segment("web", quota.time) : null,
	].filter((p): p is string => p !== null);
	return parts.length ? parts.join(theme.fg("dim", " · ")) : undefined;
}

/** Lines of the /usage popup. */
export function widgetLines(quota: Quota | null, base: string, theme: Theme, now = Date.now()): string[] {
	const th = theme;
	const lines: string[] = [];
	lines.push(th.fg("accent", `zai · Zhipu GLM Coding Plan quota (${base})`));
	if (!quota) {
		// still loading, no API key for this provider, or the API rejected / didn't answer
		lines.push(th.fg("warning", "Quota unavailable: no response from the Zhipu / Z.ai quota API"));
		lines.push(th.fg("dim", "Still loading, or the current provider's API key / network is not working — try /usage again"));
		lines.push(th.fg("muted", "Source: Zhipu /api/monitor/usage/quota/limit · /usage to close"));
		return lines;
	}
	if (quota.level) lines.push(th.fg("dim", `Plan: ${quota.level}`));
	if (quota.tokens) {
		lines.push(th.fg(tierColor(quota.tokens.percentage), `5h token window: ${Math.round(quota.tokens.percentage)}% used`));
		if (quota.tokens.resetMs) {
			const mins = Math.max(0, Math.round((quota.tokens.resetMs - now) / 60_000));
			lines.push(th.fg("dim", `  resets: ${new Date(quota.tokens.resetMs).toLocaleString()} (~${mins} min left)`));
		}
	} else {
		lines.push(th.fg("warning", "5h token window: not reported by the API for this plan"));
	}
	if (quota.weekly) {
		lines.push(th.fg(tierColor(quota.weekly.percentage), `Weekly quota (wk): ${Math.round(quota.weekly.percentage)}% used`));
		if (quota.weekly.resetMs) {
			const days = Math.max(0, Math.round((quota.weekly.resetMs - now) / 86_400_000));
			lines.push(th.fg("dim", `  resets: ${new Date(quota.weekly.resetMs).toLocaleString()} (~${days}d left)`));
		}
	}
	if (quota.time) {
		lines.push(th.fg(tierColor(quota.time.percentage), `Tools/search (web): ${Math.round(quota.time.percentage)}% used`));
		if (quota.timeDetails?.length) {
			lines.push(th.fg("dim", "  " + quota.timeDetails.map((d) => `${d.model} ${d.usage}`).join(" · ")));
		}
	}
	lines.push(th.fg("muted", "Source: Zhipu /api/monitor/usage/quota/limit · /usage to close"));
	return lines;
}

// ── Effects: network and credentials ────────────────────────────────
/** Fetch the quota endpoint; parse TOKENS_LIMIT(unit=3) and TIME_LIMIT. Uses Bearer auth.
 * Null when unreachable, unauthorized (401/403) or reporting a failure. */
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
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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
	return parseQuota(body);
}

/** The provider's API key: from pi's model registry, else from auth.json in the agent dir —
 * the parent of the sessions dir getSessionDir() returns, in pi's default layout. */
async function resolveApiKey(ctx: Ctx, provider: string | undefined): Promise<string | undefined> {
	try {
		const key = await ctx.modelRegistry?.getApiKeyForProvider?.(provider);
		if (key) return key;
	} catch {
		/* fall through to auth.json */
	}
	try {
		const auth = JSON.parse(fs.readFileSync(path.join(path.dirname(ctx.sessionManager.getSessionDir()), "auth.json"), "utf8"));
		return auth?.[provider ?? ""]?.key;
	} catch {
		return undefined;
	}
}

// ── The extension ───────────────────────────────────────────────────
export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | undefined;
	let sessionAlive = false;
	let widgetOpen = false;

	let quota: Quota | null = null;
	let lastFetch = 0;
	let fetching = false;

	/** Fetch the quota if the throttle allows, then publish it. */
	async function refreshQuota(ctx: Ctx): Promise<void> {
		// min 30 s between fetches so message_end doesn't hammer the API — also while the API keeps
		// failing (quota still null): a bad key then costs one request per 30 s, not one per message
		if (fetching || Date.now() - lastFetch < MIN_FETCH_INTERVAL_MS) return;
		fetching = true;
		lastFetch = Date.now();
		try {
			const provider = ctx.model?.provider;
			const apiKey = await resolveApiKey(ctx, provider);
			if (apiKey) quota = await fetchQuota(quotaBase(provider), apiKey);
		} catch {
			/* ignore: the badge stays as it was */
		} finally {
			fetching = false;
			publish(ctx);
		}
	}

	/** Fire a refresh without waiting for it; a footer update must never reject the process. */
	function refreshInBackground(ctx: Ctx): void {
		void refreshQuota(ctx).catch(() => {});
	}

	function renderWidget(ctx: Ctx): void {
		ctx.ui.setWidget(WIDGET_KEY, widgetLines(quota, quotaBase(ctx.model?.provider), ctx.ui.theme));
	}

	/** Push the current quota to the status line (and the popup when open). Only while the
	 * session lives: the fetch above may have outlasted it (quit / new / reload), and pi's ctx
	 * throws once stale. */
	function publish(ctx: Ctx): void {
		if (!sessionAlive) return;
		ctx.ui.setStatus(STATUS_KEY, formatBadge(quota, ctx.ui.theme)); // undefined = clear the entry
		if (widgetOpen) renderWidget(ctx);
	}

	pi.on("session_start", (_e, ctx: Ctx) => {
		sessionAlive = true;
		if (ctx.mode !== "tui") return; // headless runs (print mode — subagents): nothing to show or fetch
		publish(ctx);
		refreshInBackground(ctx);
		if (!timer) {
			timer = setInterval(() => refreshInBackground(ctx), POLL_INTERVAL_MS);
		}
	});

	pi.on("message_end", (_e, ctx: Ctx) => {
		if (ctx.mode !== "tui") return;
		refreshInBackground(ctx);
	});

	pi.on("session_shutdown", () => {
		sessionAlive = false;
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
		widgetOpen = false;
	});

	pi.registerCommand("usage", {
		description: "Toggle Zhipu Coding Plan quota details",
		handler: async (_args, ctx: Ctx) => {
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
			await refreshQuota(ctx); // throttled → returns at once, so render explicitly below
			renderWidget(ctx);
		},
	});
}
