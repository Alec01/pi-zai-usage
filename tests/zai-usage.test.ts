/**
 * Behaviour tests for extensions/zai-usage.ts — run with `npm test` (node --test; Node >= 22.18
 * strips TypeScript natively, so no runner or build step is needed).
 *
 * The extension is exercised the way pi drives it: the factory receives a fake `pi` that records
 * event handlers, and handlers are fired with a fake ctx that mirrors pi's contract — a ctx
 * captured before `session_shutdown` throws on *any* access afterwards (that contract is what
 * crashed worker processes before the fix).
 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ext, { parseQuota, formatBadge, tierColor, widgetLines, quotaBase } from "../extensions/zai-usage.ts";

// ── fakes ────────────────────────────────────────────────────────────────────

type Ctx = any; // the extension is duck-typed against pi's ExtensionContext; see fakeCtx

/**
 * A pi ctx that obeys the real staleness contract: once invalidate() is called (what pi does
 * right after session_shutdown) every property access throws, as ExtensionRunner.assertActive does.
 */
function fakeCtx(opts: { mode?: string; provider?: string; apiKey?: string | null; sessionDir?: string } = {}) {
	const mode = opts.mode ?? "tui";
	let stale = false;
	const assertAlive = () => {
		if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
	};
	const calls = {
		status: [] as Array<[string, string | undefined]>,
		widget: [] as Array<[string: string[] | undefined]>,
		notified: [] as string[],
	};
	const ui = {
		setStatus(key: string, value: string | undefined) {
			assertAlive();
			calls.status.push([key, value]);
		},
		setWidget(key: string, lines: string[] | undefined) {
			assertAlive();
			calls.widget.push([key, lines]);
		},
		notify(msg: string) {
			assertAlive();
			calls.notified.push(msg);
		},
		theme: { fg: (color: string, text: string) => `{${color}}${text}` },
	};
	const ctx = {
		get mode() {
			assertAlive();
			return mode;
		},
		get model() {
			assertAlive();
			return { provider: opts.provider ?? "zai-coding-cn" };
		},
		get sessionManager() {
			assertAlive();
			return { getSessionDir: () => opts.sessionDir ?? "/fake/agent/sessions" }; // a directory, as in pi
		},
		get modelRegistry() {
			assertAlive();
			return { getApiKeyForProvider: async () => (opts.apiKey === null ? undefined : (opts.apiKey ?? "registry-key")) };
		},
		get ui() {
			assertAlive();
			return ui;
		},
	};
	return { ctx, calls, ui, invalidate: () => {
		stale = true;
	} };
}

/** Records pi.on handlers and pi.registerCommand commands; emit() fires handlers without awaiting. */
function fakePi() {
	const handlers = new Map<string, Array<(event: unknown, ctx: Ctx) => unknown>>();
	const commands = new Map<string, { description: string; handler: (args: string, ctx: Ctx) => Promise<void> }>();
	const pi = {
		on(event: string, handler: (event: unknown, ctx: Ctx) => unknown) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerCommand(name: string, def: { description: string; handler: (args: string, ctx: Ctx) => Promise<void> }) {
			commands.set(name, def);
		},
	};
	const emit = (event: string, ctx: Ctx) => {
		for (const h of handlers.get(event) ?? []) h({}, ctx);
	};
	const command = (name: string) => {
		const def = commands.get(name);
		assert.ok(def, `/${name} is registered`);
		return def;
	};
	return { pi, emit, command };
}

interface PendingRequest {
	url: string;
	authorization: string | undefined;
	resolve: (resp: Response) => void;
	reject: (err: unknown) => void;
}

/** Replaces global fetch with requests the test completes by hand. */
function stubFetch(t: TestContext) {
	const pending: PendingRequest[] = [];
	const issued: Array<{ url: string; authorization: string | undefined }> = [];
	const original = globalThis.fetch;
	globalThis.fetch = ((input: string | URL, init?: RequestInit) =>
		new Promise<Response>((resolve, reject) => {
			const request = {
				url: String(input),
				authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
			};
			issued.push(request);
			pending.push({ ...request, resolve, reject });
		})) as typeof fetch;
	t.after(() => {
		globalThis.fetch = original;
	});
	const respond = (body: unknown, status = 200) => {
		for (const p of pending.splice(0)) {
			p.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
		}
	};
	return {
		requests: () => issued.slice(), // every request ever issued, answered or not
		respondAllWith: (body: unknown) => respond(body),
		respondAllWithStatus: (status: number) => respond({}, status),
		rejectAllWith: (err: Error) => {
			for (const p of pending.splice(0)) p.reject(err);
		},
	};
}

/** Collects unhandled rejections for the duration of one test (their presence also fails the run). */
function trapUnhandledRejections(t: TestContext) {
	const seen: unknown[] = [];
	const listener = (reason: unknown) => {
		seen.push(reason);
	};
	process.on("unhandledRejection", listener);
	t.after(() => {
		process.off("unhandledRejection", listener);
	});
	return seen;
}

/** One macrotask tick: enough for a handler's awaited key lookup to run and the fetch to be issued. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Lets every pending promise settle, then gives Node a tick to raise unhandled rejections. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

/** The shape of GET /api/monitor/usage/quota/limit for a plan that reports all three quotas. */
const NOW = Date.parse("2026-12-25T10:00:00Z");
const QUOTA_BODY = {
	success: true,
	data: {
		level: "pro",
		limits: [
			{ type: "TOKENS_LIMIT", unit: 3, percentage: 28.4, nextResetTime: NOW + 90 * 60_000 },
			{ type: "TOKENS_LIMIT", unit: 6, percentage: 4, nextResetTime: NOW + 2 * 86_400_000 },
			{ type: "TIME_LIMIT", unit: 5, percentage: 12, nextResetTime: NOW + 10 * 86_400_000, usageDetails: [{ modelCode: "web-search", usage: 3 }] },
		],
	},
};
const FULL_BADGE = "{success}5h 28%{dim} · {success}wk 4%{dim} · {success}web 12%";

// ── lifecycle: the bug ──────────────────────────────────────────────────────

test("message_end in print mode makes no quota request and writes no status", async (t) => {
	const { pi, emit } = fakePi();
	const { ctx, calls } = fakeCtx({ mode: "print" });
	const http = stubFetch(t);
	ext(pi);

	emit("session_start", ctx);
	emit("message_end", ctx);
	await settle();

	assert.deepEqual(http.requests(), []);
	assert.deepEqual(calls.status, []);
});

test("a quota request still in flight at session_shutdown never touches the stale ctx", async (t) => {
	const { pi, emit } = fakePi();
	const { ctx, calls, invalidate } = fakeCtx();
	const http = stubFetch(t);
	const rejections = trapUnhandledRejections(t);
	ext(pi);

	emit("message_end", ctx); // starts the request
	await flush();
	assert.equal(http.requests().length, 1);
	emit("session_shutdown", ctx); // pi invalidates the ctx right after this
	invalidate();

	http.respondAllWith(QUOTA_BODY); // the request completes after the session is gone
	await settle();

	assert.deepEqual(rejections, []);
	assert.deepEqual(calls.status, []);
});

test("a status-line failure during a background refresh never rejects the process", async (t) => {
	const { pi, emit } = fakePi();
	const { ctx, ui } = fakeCtx();
	const http = stubFetch(t);
	const rejections = trapUnhandledRejections(t);
	ext(pi);
	ui.setStatus = () => {
		throw new Error("ui exploded");
	};

	emit("message_end", ctx);
	await flush();
	http.respondAllWith(QUOTA_BODY);
	await settle();

	assert.deepEqual(rejections, []);
});

// ── lifecycle: existing behaviour, pinned ───────────────────────────────────

test("session_start in TUI mode fetches once and publishes the badge", async (t) => {
	const { pi, emit } = fakePi();
	const { ctx, calls } = fakeCtx();
	const http = stubFetch(t);
	ext(pi);

	emit("session_start", ctx); // publishes nothing yet, then fetches
	await flush();
	http.respondAllWith(QUOTA_BODY);
	await settle();

	const [{ url, authorization }] = http.requests();
	assert.equal(url, "https://open.bigmodel.cn/api/monitor/usage/quota/limit");
	assert.equal(authorization, "Bearer registry-key");
	assert.deepEqual(calls.status.at(-1), ["zai-usage", FULL_BADGE]);

	emit("session_shutdown", ctx); // as pi does — also stops the 60 s poll so the process can exit
});

test("message_end is throttled to one quota request per 30 s", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: NOW });
	const { pi, emit } = fakePi();
	const { ctx } = fakeCtx();
	const http = stubFetch(t);
	ext(pi);

	emit("message_end", ctx); // 1st: fetches
	emit("message_end", ctx); // 2nd while the 1st is in flight: ignored
	await flush();
	http.respondAllWith(QUOTA_BODY);
	await settle();
	emit("message_end", ctx); // 3rd right after: inside the 30 s window
	await flush();
	assert.equal(http.requests().length, 1);

	t.mock.timers.tick(30_001);
	emit("message_end", ctx); // 4th after the window: fetches again
	await flush();
	http.respondAllWith(QUOTA_BODY);
	await settle();

	assert.equal(http.requests().length, 2);
});

test("session_start in TUI mode polls every 60 s and session_shutdown stops the poll", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
	const { pi, emit } = fakePi();
	const { ctx } = fakeCtx();
	const http = stubFetch(t);
	ext(pi);

	emit("session_start", ctx); // publishes (nothing yet) + first fetch
	await flush();
	http.respondAllWith(QUOTA_BODY);
	await settle();
	t.mock.timers.tick(60_000); // the poll fetches again
	await flush();
	http.respondAllWith(QUOTA_BODY);
	await settle();

	emit("session_shutdown", ctx);
	t.mock.timers.tick(3 * 60_000); // no session, no polling
	http.respondAllWith(QUOTA_BODY);
	await settle();

	assert.equal(http.requests().length, 2);
});

test("when the quota API is unreachable the badge is cleared and nothing is thrown", async (t) => {
	const { pi, emit } = fakePi();
	const { ctx, calls } = fakeCtx();
	const http = stubFetch(t);
	const rejections = trapUnhandledRejections(t);
	ext(pi);

	emit("session_start", ctx);
	await flush();
	assert.equal(http.requests().length, 1);
	http.rejectAllWith(new Error("ECONNREFUSED"));
	await settle();

	assert.deepEqual(rejections, []);
	assert.deepEqual(calls.status.at(-1), ["zai-usage", undefined]);

	emit("session_shutdown", ctx);
});

test("the quota request falls back to auth.json in the agent dir (the parent of the sessions dir) when the registry has no key", async (t) => {
	// pi's layout: <agent dir>/auth.json next to <agent dir>/sessions/, and getSessionDir()
	// returns the latter. (Before this was pinned, the extension looked one level too high.)
	const agentDir = mkdtempSync(join(tmpdir(), "zai-usage-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	mkdirSync(join(agentDir, "sessions"));
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "zai-coding-cn": { key: "file-key" } }));
	const { pi, emit } = fakePi();
	const { ctx } = fakeCtx({ apiKey: null, sessionDir: join(agentDir, "sessions") });
	const http = stubFetch(t);
	ext(pi);

	emit("message_end", ctx);
	await flush();
	http.respondAllWith(QUOTA_BODY);
	await settle();

	assert.equal(http.requests()[0].authorization, "Bearer file-key");
});

test("/usage toggles the detail widget; in print mode it only notifies", async (t) => {
	const { pi, command } = fakePi();
	const http = stubFetch(t);
	ext(pi);
	const usage = command("usage");

	const print = fakeCtx({ mode: "print" });
	await usage.handler("", print.ctx);
	assert.deepEqual(print.calls.notified, ["This command is only available in the interactive TUI"]);

	const tui = fakeCtx();
	const opening = usage.handler("", tui.ctx);
	await flush();
	http.respondAllWith(QUOTA_BODY);
	await opening;
	const [, lines] = tui.calls.widget.at(-1)!;
	assert.ok(lines!.some((l) => l.includes("Plan: pro")));
	assert.ok(lines!.some((l) => l.includes("5h token window: 28% used")));

	await usage.handler("", tui.ctx);
	assert.deepEqual(tui.calls.widget.at(-1), ["zai-usage-detail", undefined]);
	assert.equal(tui.calls.notified.at(-1), "Quota details closed");
});

// ── pure functions ──────────────────────────────────────────────────────────

const theme = { fg: (color: string, text: string) => `{${color}}${text}` };

test("parseQuota maps the API's limits onto tokens / weekly / time and keeps the plan level", () => {
	const quota = parseQuota(QUOTA_BODY)!;

	assert.equal(quota.level, "pro");
	assert.deepEqual(quota.tokens, { percentage: 28.4, resetMs: NOW + 90 * 60_000 });
	assert.deepEqual(quota.weekly, { percentage: 4, resetMs: NOW + 2 * 86_400_000 });
	assert.deepEqual(quota.time, { percentage: 12, resetMs: NOW + 10 * 86_400_000 });
	assert.deepEqual(quota.timeDetails, [{ model: "web-search", usage: 3 }]);
});

test("parseQuota returns null when the API reports a failure or no data", () => {
	assert.equal(parseQuota({ success: false, data: { limits: [] } }), null);
	assert.equal(parseQuota({}), null);
});

test("parseQuota omits quotas the plan doesn't report and keeps the first of a kind", () => {
	const quota = parseQuota({
		data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, percentage: 50 }, { type: "TOKENS_LIMIT", unit: 3, percentage: 99 }] },
	})!;

	assert.deepEqual(quota.tokens, { percentage: 50, resetMs: null });
	assert.equal(quota.weekly, null);
	assert.equal(quota.time, null);
	assert.equal(quota.level, null);
});

test("tierColor is green below 70%, yellow from 70%, red from 90%", () => {
	assert.equal(tierColor(69.9), "success");
	assert.equal(tierColor(70), "warning");
	assert.equal(tierColor(89.9), "warning");
	assert.equal(tierColor(90), "error");
});

test("formatBadge shows one colored segment per reported quota, joined by a dim separator", () => {
	assert.equal(formatBadge(parseQuota(QUOTA_BODY), theme), FULL_BADGE);
});

test("formatBadge omits segments the plan doesn't report and yields nothing when there are none", () => {
	const tokensOnly = parseQuota({ data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, percentage: 95 }] } });

	assert.equal(formatBadge(tokensOnly, theme), "{error}5h 95%");
	assert.equal(formatBadge(parseQuota({ data: { level: "lite", limits: [] } }), theme), undefined);
	assert.equal(formatBadge(null, theme), undefined);
});

test("widgetLines explains that the quota is unavailable when the API didn't answer", () => {
	const lines = widgetLines(null, "https://open.bigmodel.cn", theme);

	assert.equal(lines.length, 4);
	assert.ok(lines[0].includes("quota (https://open.bigmodel.cn)"));
	assert.ok(lines[1].includes("Quota unavailable"));
	assert.ok(lines.at(-1)!.includes("/usage to close"));
});

test("widgetLines lists the plan, each quota with its reset countdown, and the source", () => {
	const lines = widgetLines(parseQuota(QUOTA_BODY), "https://open.bigmodel.cn", theme, NOW);

	assert.deepEqual(lines.slice(0, 3), [
		"{accent}zai · Zhipu GLM Coding Plan quota (https://open.bigmodel.cn)",
		"{dim}Plan: pro",
		"{success}5h token window: 28% used",
	]);
	assert.ok(lines[3].endsWith("(~90 min left)"), lines[3]);
	assert.deepEqual(lines.slice(4, 7), [
		"{success}Weekly quota (wk): 4% used",
		lines[5],
		"{success}Tools/search (web): 12% used",
	]);
	assert.ok(lines[5].endsWith("(~2d left)"), lines[5]);
	assert.equal(lines[7], "{dim}  web-search 3");
	assert.equal(lines.at(-1), "{muted}Source: Zhipu /api/monitor/usage/quota/limit · /usage to close");
});

test("widgetLines says so when the 5h window is not reported for the plan", () => {
	const quota = parseQuota({ data: { limits: [{ type: "TIME_LIMIT", percentage: 3 }] } });

	const lines = widgetLines(quota, "https://api.z.ai", theme, NOW);

	assert.ok(lines.includes("{warning}5h token window: not reported by the API for this plan"));
	assert.ok(lines.includes("{success}Tools/search (web): 3% used"));
});

test("quotaBase picks the CN site for cn / bigmodel providers, the international one otherwise, env wins", () => {
	assert.equal(quotaBase("zai-coding-cn", {}), "https://open.bigmodel.cn");
	assert.equal(quotaBase("bigmodel-pro", {}), "https://open.bigmodel.cn");
	assert.equal(quotaBase("zai-coding", {}), "https://api.z.ai");
	assert.equal(quotaBase(undefined, {}), "https://api.z.ai");
	assert.equal(quotaBase("zai-coding", { PI_USAGE_BASE: "https://proxy.example" }), "https://proxy.example");
});
