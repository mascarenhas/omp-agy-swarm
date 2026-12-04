#!/usr/bin/env bun
// Opt-in real-provider E2E evaluation for `omp-agy-swarm` v0.4.0 + `omp-autobio` v0.2.0:
//   - Option A KV-cache-preserving autobio fork (coordinator -> explorer)
//   - Read-only inherited Core Identity Profile (`profileReadOnly: true`, verified with real `expectedHash`)
//   - Wire-identical refusal stub (`swarm`) under restricted worker capabilities (`--tools read,write`)
//   - Both-sides folding around standalone `autobio-pin` (pre-pin + post-pin segments, zero crossings)
//   - Non-destructive `swarm{action:"merge"}` (read-only leaf before disposal + exact merge-only spend delta + `<span_to_summarize` wire check)
//   - Fresh swarm rotation (`swarm{action:"new"}` -> `swarms/2`, `-g2/explorer`, reused name, isolated board)
//
// Security & spend enforcement (<= $10 hard cumulative cap):
//   - Never runs in CI (refuses exit 2 against real `process.env`).
//   - Always requires BOTH `--paid` and `OMP_SWARM_PAID=1` against real `process.env`.
//   - Real upstream credentials NEVER enter child processes: the parent discovers the upstream key
//     and runs a local HTTP reverse proxy (`127.0.0.1:0`, `redirect: "error"`) authenticated by a
//     random per-run dummy key. Child processes get an empty `PI_CODING_AGENT_DIR` with provider
//     key env vars stripped and `--tools read,write` + `OMP_SWARM_WORKER_TOOLS=read,write`.
//   - Bundled fixed-rate HTTPS `openai-completions` tariff pinned strictly from `getBundledModel`
//     (never registry overrides, never local HTTP in production).
//   - Single-choice text-only request-shape validation, mathematical worst-case reservation before
//     upstream dispatch, strict ordered SSE/JSON finality state machine, and parent-only single-use
//     settlement (full reservation retained on any ambiguity/error).
//   - Mandatory `setsid` process-group isolation and unconditional `-pgid` reaping regardless of
//     whether the leader process has exited.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { resolveOmpBin, stripNodeModulesBins } from "../../scripts/omp-bin.ts";
import { EFFORTS, SUPPORTED_HOST } from "../../src/env.ts";
import { isolatedDaemonEnv, shutdownIsolatedDaemon } from "../helpers/daemon.ts";
import { board, Checks, metrics, roster, treeHash } from "./check.ts";
import { contentText, jsonl } from "./paid-evidence.ts";
import {
	type AuthorizedTarget,
	computeUsd,
	computeWorstCaseReservationUsd,
	createOpenAiSseFinalityTracker,
	type ParsedUsage,
	parseTerminalOpenAiJsonUsage,
	type SseState,
	validateProxyRequestShape,
} from "./paid-v04-observer.ts";
import { REPO } from "./scenario.ts";

// ───────────────────────────────────────── CLI and Gate ─────────────────────────────────────────

const HARD_MAX_USD = 10;
const CI_ENV_KEYS = ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "JENKINS_URL", "TF_BUILD"] as const;
const DYNAMIC_GATEWAY_PROVIDERS = new Set(["openrouter", "cline-pass"]);
const V04_OBSERVER = join(REPO, "test", "e2e", "paid-v04-observer.ts");

const ALLOWED_CHILD_ENV_KEYS = new Set([
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TERM",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"TMPDIR",
	"XDG_RUNTIME_DIR",
	"NO_COLOR",
]);

export function assertHardCapUsd(capUsd: number): void {
	if (!Number.isFinite(capUsd) || capUsd <= 0 || capUsd > HARD_MAX_USD) {
		throw new Error(`hard spend cap must be finite in (0, ${HARD_MAX_USD}] (got ${capUsd})`);
	}
}
export interface PaidV04Args {
	paid: boolean;
	model: string;
	effort: string;
	budget: number;
	maxUsd: number;
	maxSeconds: number;
	autobio?: string;
	keepTmp: boolean;
	report?: string;
	help: boolean;
}

const USAGE = `Usage: env -u CI OMP_SWARM_PAID=1 bun test/e2e/paid-autobio-v04.ts --paid [options]

  --paid                required opt-in (alongside OMP_SWARM_PAID=1): makes real, billed LLM calls
  --model <provider/id> bundled fixed-rate HTTPS openai-completions model (default opencode-go/deepseek-v4.1-flash)
  --effort <level>      reasoning effort: off|minimal|low|medium|high|xhigh|max (default high)
  --budget <tokens>     omp-autobio budgetTokens (default 48000)
  --max-usd <usd>       hard cumulative pre-dispatch spend cap in (0, 10] (default 10)
  --max-seconds <sec>   total wall-clock deadline across runs (default 480)
  --autobio <path>      explicit path to omp-autobio >= 0.2.0 checkout
  --keep-tmp            keep scratch directory after a passing run (failing runs always keep it)
  --report <path>       write JSON audit report to this path

Never runs in CI. Always requires BOTH --paid and OMP_SWARM_PAID=1.`;

export function parseArgs(argv: readonly string[]): PaidV04Args {
	const args: PaidV04Args = {
		paid: false,
		model: "opencode-go/deepseek-v4.1-flash",
		effort: "high",
		budget: 48_000,
		maxUsd: HARD_MAX_USD,
		maxSeconds: 480,
		keepTmp: false,
		help: false,
	};
	const next = (i: number, flag: string): string => {
		const v = argv[i + 1];
		if (!v || v.startsWith("--")) throw new Error(`${flag} requires a value`);
		return v;
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === "--help" || a === "-h") args.help = true;
		else if (a === "--paid") args.paid = true;
		else if (a === "--keep-tmp") args.keepTmp = true;
		else if (a === "--model") args.model = next(i++, a);
		else if (a === "--effort") args.effort = next(i++, a);
		else if (a === "--budget") args.budget = Number(next(i++, a));
		else if (a === "--max-usd") args.maxUsd = Number(next(i++, a));
		else if (a === "--max-seconds") args.maxSeconds = Number(next(i++, a));
		else if (a === "--autobio") args.autobio = resolve(next(i++, a));
		else if (a === "--report") args.report = resolve(next(i++, a));
		else throw new Error(`unknown argument: ${a}`);
	}
	if (!args.help) {
		if (!args.model.includes("/")) throw new Error(`--model must be provider/id (got ${args.model})`);
		if (!(EFFORTS as readonly string[]).includes(args.effort)) throw new Error(`invalid --effort: ${args.effort}`);
		if (!Number.isFinite(args.budget) || args.budget < 12_000) throw new Error(`invalid --budget: ${args.budget}`);
		assertHardCapUsd(args.maxUsd);
		if (!Number.isFinite(args.maxSeconds) || args.maxSeconds < 60) throw new Error(`invalid --max-seconds: ${args.maxSeconds}`);
	}
	return args;
}

export function paidGate(args: Pick<PaidV04Args, "paid">, env: Record<string, string | undefined>): { run: boolean; exitCode: number; message: string } {
	for (const key of CI_ENV_KEYS) {
		const val = env[key];
		if (val !== undefined && val !== "" && val !== "0" && val.toLowerCase() !== "false") {
			return {
				run: false,
				exitCode: 2,
				message: `REFUSED paid-autobio-v04: ${key} is set. Paid LLM calls never run in CI (clear ${key} with \`env -u ${key}\` only for an intentional local run).`,
			};
		}
	}
	if (!args.paid || env.OMP_SWARM_PAID !== "1") {
		return {
			run: false,
			exitCode: 0,
			message: "SKIP paid-autobio-v04: opt-in real-provider eval. Re-run with OMP_SWARM_PAID=1 and --paid to execute.",
		};
	}
	return { run: true, exitCode: 0, message: "" };
}

/**
 * Strict allowlist child environment builder: NEVER forwards OMP_AUTH_BROKER_URL,
 * OMP_AUTH_BROKER_TOKEN, COPILOT_GITHUB_TOKEN, or any arbitrary provider/workstation env vars.
 */
export function buildAllowedChildEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
	const out: Record<string, string | undefined> = {};
	for (const key of ALLOWED_CHILD_ENV_KEYS) {
		if (env[key] !== undefined) out[key] = env[key];
	}
	return out;
}

// ───────────────────────────────────────── Strict Bundled Tariff Pinning ─────────────────────────────────────────

export interface BundledModelLike {
	provider?: string;
	id?: string;
	api?: string;
	baseUrl?: string;
	contextWindow?: number;
	maxTokens?: number;
	headers?: Record<string, string>;
	compat?: { maxTokensField?: string };
	cost?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		longContext?: unknown;
		timeBased?: unknown;
		serviceTierCost?: unknown;
	};
	serviceTiers?: unknown;
	priorityLane?: unknown;
}

export function validateAuthorizedModel(
	modelKey: string,
	bundledModel: BundledModelLike | undefined,
	opts?: { allowLocalHttpForTest?: boolean },
): { ok: true; target: AuthorizedTarget } | { ok: false; reason: string } {
	if (!bundledModel) return { ok: false, reason: `bundled model "${modelKey}" not found in pi-catalog` };
	const provider = bundledModel.provider ?? modelKey.split("/")[0] ?? "";
	const id = bundledModel.id ?? modelKey.slice(provider.length + 1);
	if (DYNAMIC_GATEWAY_PROVIDERS.has(provider)) {
		return { ok: false, reason: `dynamic-pricing gateway provider "${provider}" is not supported under a hard tariff cap` };
	}
	if (bundledModel.api !== "openai-completions") {
		return { ok: false, reason: `model "${modelKey}" uses api "${bundledModel.api ?? "unknown"}"; parent billing proxy requires fixed-rate HTTPS openai-completions` };
	}
	if (!bundledModel.baseUrl || typeof bundledModel.baseUrl !== "string") {
		return { ok: false, reason: `model "${modelKey}" has no baseUrl` };
	}
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(bundledModel.baseUrl);
	} catch {
		return { ok: false, reason: `model "${modelKey}" has invalid baseUrl "${bundledModel.baseUrl}"` };
	}
	const isLocalHttp = parsedUrl.protocol === "http:" && (parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost");
	if (parsedUrl.protocol !== "https:" && !(opts?.allowLocalHttpForTest && isLocalHttp)) {
		return { ok: false, reason: `model "${modelKey}" baseUrl "${bundledModel.baseUrl}" must be HTTPS` };
	}
	const cost = bundledModel.cost;
	if (!cost || typeof cost !== "object") {
		return { ok: false, reason: `model "${modelKey}" has no bundled pricing metadata` };
	}
	if (cost.longContext !== undefined || cost.timeBased !== undefined || cost.serviceTierCost !== undefined) {
		return { ok: false, reason: `model "${modelKey}" has tiered/time-based pricing; only fixed-rate single-tier models are accepted` };
	}
	if (bundledModel.serviceTiers !== undefined || bundledModel.priorityLane !== undefined) {
		return { ok: false, reason: `model "${modelKey}" declares serviceTiers/priorityLane; only fixed-rate single-tier models are accepted` };
	}
	const inp = cost.input;
	const out = cost.output;
	const cr = cost.cacheRead ?? 0;
	const cw = cost.cacheWrite ?? 0;
	if (
		typeof inp !== "number" ||
		!Number.isFinite(inp) ||
		inp <= 0 ||
		typeof out !== "number" ||
		!Number.isFinite(out) ||
		out <= 0 ||
		typeof cr !== "number" ||
		!Number.isFinite(cr) ||
		cr < 0 ||
		typeof cw !== "number" ||
		!Number.isFinite(cw) ||
		cw < 0
	) {
		return { ok: false, reason: `model "${modelKey}" has invalid bundled pricing numbers` };
	}
	if (typeof bundledModel.contextWindow !== "number" || bundledModel.contextWindow <= 0) {
		return { ok: false, reason: `model "${modelKey}" has invalid contextWindow` };
	}
	if (typeof bundledModel.maxTokens !== "number" || bundledModel.maxTokens <= 0) {
		return { ok: false, reason: `model "${modelKey}" has invalid maxTokens` };
	}
	const endpoint = `${bundledModel.baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const maxTokensField =
		bundledModel.compat?.maxTokensField === "max_tokens"
			? "max_tokens"
			: bundledModel.compat?.maxTokensField === "max_completion_tokens"
				? "max_completion_tokens"
				: undefined;
	return {
		ok: true,
		target: {
			key: modelKey,
			provider,
			id,
			endpoint,
			contextWindow: bundledModel.contextWindow,
			maxTokens: bundledModel.maxTokens,
			maxTokensField,
			cost: { input: inp, output: out, cacheRead: cr, cacheWrite: cw },
			upstreamHeaders: bundledModel.headers ? { ...bundledModel.headers } : undefined,
		},
	};
}

// ───────────────────────────────────────── Parent-Owned Credential-Isolated HTTP Proxy ─────────────────────────────────────────

export interface ProxyRequestRecord {
	id: number;
	ts: string;
	runLabel: string;
	kind: "agent" | "side";
	modelId: string;
	reservedUsd: number;
	actualUsd: number;
	status: "reserved" | "ok" | "refused" | "rejected-shape" | "incomplete-usage" | "http-error" | "network-error";
	httpStatus?: number;
	sseState?: SseState;
	reason?: string;
	usage?: ParsedUsage;
	systemDigest: string;
	toolsDigest: string;
	toolNames: string[];
	messageCount: number;
	lastMessageDigest: string;
	lastMessagePreview: string;
	payloadJson: string;
}

export interface ParentBillingProxy {
	readonly baseUrl: string;
	readonly token: string;
	readonly records: ProxyRequestRecord[];
	setRunLabel(label: string): void;
	committedUsd(): number;
	settledUsd(): number;
	unsettledCount(): number;
	incompleteCount(): number;
	refusedCount(): number;
	rejectedShapeCount(): number;
	stop(): void;
}

function sha16(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function extractWireMessageText(msg: unknown): string {
	if (!msg || typeof msg !== "object") return "";
	const m = msg as { content?: unknown; tool_calls?: unknown };
	const parts: string[] = [];
	if (typeof m.content === "string") parts.push(m.content);
	else if (Array.isArray(m.content)) {
		for (const p of m.content) {
			if (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string") {
				parts.push((p as { text: string }).text);
			}
		}
	}
	if (Array.isArray(m.tool_calls)) {
		for (const tc of m.tool_calls) {
			if (tc && typeof tc === "object") parts.push(JSON.stringify(tc));
		}
	}
	return parts.join("\n");
}

export function extractChatPayloadText(payloadJson: string): string {
	try {
		const obj = JSON.parse(payloadJson) as { messages?: unknown[] };
		if (!Array.isArray(obj.messages)) return "";
		return obj.messages.map(extractWireMessageText).filter(Boolean).join("\n");
	} catch {
		return "";
	}
}

function summarizeChatPayload(parsed: Record<string, unknown>): {
	kind: "agent" | "side";
	systemDigest: string;
	toolsDigest: string;
	toolNames: string[];
	messageCount: number;
	lastMessageDigest: string;
	lastMessagePreview: string;
} {
	const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
	const sysBlocks = msgs
		.filter(m => m && typeof m === "object" && ((m as { role?: string }).role === "system" || (m as { role?: string }).role === "developer"))
		.map(extractWireMessageText);
	const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
	const toolNames = tools
		.map(t => {
			if (!t || typeof t !== "object") return "";
			const rec = t as { name?: unknown; function?: { name?: unknown } };
			if (typeof rec.function?.name === "string") return rec.function.name;
			if (typeof rec.name === "string") return rec.name;
			return "";
		})
		.filter(Boolean);
	const lastText = extractWireMessageText(msgs.at(-1));
	return {
		kind: tools.length > 0 ? "agent" : "side",
		systemDigest: sha16(JSON.stringify(sysBlocks)),
		toolsDigest: sha16(JSON.stringify(tools)),
		toolNames,
		messageCount: msgs.length,
		lastMessageDigest: sha16(lastText),
		lastMessagePreview: lastText.slice(0, 240),
	};
}

export function createParentBillingProxy(opts: {
	capUsd: number;
	target: AuthorizedTarget;
	upstreamApiKey: string;
	logPath: string;
	fetchImpl?: typeof fetch;
}): ParentBillingProxy {
	assertHardCapUsd(opts.capUsd);
	const token = `sk-eval-proxy-${randomBytes(24).toString("hex")}`;
	const records: ProxyRequestRecord[] = [];
	const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
	let nextId = 1;
	let currentRunLabel = "run";

	const logLine = (obj: Record<string, unknown>): void => {
		try {
			appendFileSync(opts.logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...obj })}\n`);
		} catch {}
	};

	const committedUsd = (): number =>
		records.reduce((sum, r) => {
			if (r.status === "refused" || r.status === "rejected-shape") return sum;
			if (r.status === "reserved") return sum + r.reservedUsd;
			return sum + r.actualUsd;
		}, 0);

	const settledUsd = (): number =>
		records.reduce((sum, r) => (r.status === "ok" || r.status === "incomplete-usage" || r.status === "http-error" || r.status === "network-error" ? sum + r.actualUsd : sum), 0);

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 255,
		async fetch(req) {
			if (req.headers.get("authorization") !== `Bearer ${token}`) {
				return new Response(JSON.stringify({ error: { message: "unauthorized proxy token" } }), {
					status: 401,
					headers: { "content-type": "application/json" },
				});
			}
			const url = new URL(req.url);
			if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
				return new Response(JSON.stringify({ error: { message: `unsupported proxy route ${req.method} ${url.pathname}` } }), {
					status: 404,
					headers: { "content-type": "application/json" },
				});
			}

			const rawBody = await req.text();
			const shape = validateProxyRequestShape(rawBody, opts.target);
			if (!shape.ok || !shape.parsed) {
				const rec: ProxyRequestRecord = {
					id: nextId++,
					ts: new Date().toISOString(),
					runLabel: currentRunLabel,
					kind: "agent",
					modelId: "",
					reservedUsd: 0,
					actualUsd: 0,
					status: "rejected-shape",
					reason: shape.reason,
					systemDigest: "",
					toolsDigest: "",
					toolNames: [],
					messageCount: 0,
					lastMessageDigest: "",
					lastMessagePreview: "",
					payloadJson: rawBody.slice(0, 4096),
				};
				records.push(rec);
				logLine({ event: "rejected_shape", id: rec.id, runLabel: rec.runLabel, reason: shape.reason });
				return new Response(JSON.stringify({ error: { message: `proxy rejected request shape: ${shape.reason}` } }), {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			}

			// Reserve mathematically proven upper bound BEFORE upstream dispatch.
			const summary = summarizeChatPayload(shape.parsed);
			const reservedUsd = computeWorstCaseReservationUsd(rawBody, opts.target, shape.requestedMaxOut);
			const currentCommitted = committedUsd();
			if (currentCommitted + reservedUsd > opts.capUsd) {
				const rec: ProxyRequestRecord = {
					id: nextId++,
					ts: new Date().toISOString(),
					runLabel: currentRunLabel,
					...summary,
					modelId: opts.target.id,
					reservedUsd,
					actualUsd: 0,
					status: "refused",
					reason: `cumulative cap $${opts.capUsd.toFixed(4)} would be exceeded (committed=$${currentCommitted.toFixed(6)} + reserve=$${reservedUsd.toFixed(6)})`,
					payloadJson: rawBody,
				};
				records.push(rec);
				logLine({ event: "refused", id: rec.id, runLabel: rec.runLabel, kind: rec.kind, reservedUsd, committedUsd: currentCommitted, capUsd: opts.capUsd });
				return new Response(JSON.stringify({ error: { message: rec.reason } }), {
					status: 402,
					headers: { "content-type": "application/json" },
				});
			}

			const rec: ProxyRequestRecord = {
				id: nextId++,
				ts: new Date().toISOString(),
				runLabel: currentRunLabel,
				...summary,
				modelId: opts.target.id,
				reservedUsd,
				actualUsd: reservedUsd,
				status: "reserved",
				payloadJson: rawBody,
			};
			records.push(rec);
			logLine({
				event: "dispatch",
				id: rec.id,
				runLabel: rec.runLabel,
				kind: rec.kind,
				reservedUsd,
				systemDigest: rec.systemDigest,
				toolsDigest: rec.toolsDigest,
				toolCount: rec.toolNames.length,
				messageCount: rec.messageCount,
			});

			// Single-use settlement helper executed ONLY inside the parent process.
			let settled = false;
			const settleOnce = (outcome: {
				status: "ok" | "incomplete-usage" | "http-error" | "network-error";
				httpStatus?: number;
				sseState?: SseState;
				usage?: ParsedUsage;
				reason?: string;
			}): void => {
				if (settled) return;
				settled = true;
				rec.status = outcome.status;
				rec.httpStatus = outcome.httpStatus;
				rec.sseState = outcome.sseState;
				rec.reason = outcome.reason;
				if (outcome.status === "ok" && outcome.usage) {
					rec.usage = outcome.usage;
					rec.actualUsd = computeUsd(outcome.usage, opts.target.cost);
				} else {
					// Fail closed: retain FULL worst-case reservation on any error or ambiguous finality.
					rec.actualUsd = rec.reservedUsd;
				}
				logLine({
					event: "settle",
					id: rec.id,
					runLabel: rec.runLabel,
					kind: rec.kind,
					status: rec.status,
					httpStatus: rec.httpStatus,
					sseState: rec.sseState,
					reservedUsd: rec.reservedUsd,
					actualUsd: rec.actualUsd,
					usage: rec.usage,
					reason: rec.reason,
					committedUsd: committedUsd(),
				});
			};

			// Build upstream headers: inject parent-held auth, preserve safe non-auth routing/cache-affinity
			// headers (e.g. `x-opencode-session`, `user-agent`, `accept`), and NEVER forward proxy dummy auth.
			const upstreamHeaders: Record<string, string> = {
				...(opts.target.upstreamHeaders ?? {}),
				"content-type": "application/json",
				authorization: `Bearer ${opts.upstreamApiKey}`,
			};
			for (const headerName of ["accept", "user-agent", "x-opencode-session", "x-session-id", "x-client-request-id", "session_id", "x-thread-id"]) {
				const val = req.headers.get(headerName);
				if (val) upstreamHeaders[headerName] = val;
			}
			let upstreamRes: Response;
			try {
				upstreamRes = await fetchImpl(opts.target.endpoint, {
					method: "POST",
					headers: upstreamHeaders,
					body: rawBody,
					redirect: "error",
					signal: req.signal,
				});
			} catch (err) {
				settleOnce({
					status: "network-error",
					reason: err instanceof Error ? err.message : String(err),
				});
				return new Response(JSON.stringify({ error: { message: `upstream dispatch failed: ${rec.reason}` } }), {
					status: 502,
					headers: { "content-type": "application/json" },
				});
			}

			const respHeaders = new Headers();
			const ct = upstreamRes.headers.get("content-type") ?? "application/json";
			respHeaders.set("content-type", ct);

			if (upstreamRes.status !== 200) {
				const errText = await upstreamRes.text().catch(() => "");
				settleOnce({
					status: "http-error",
					httpStatus: upstreamRes.status,
					reason: `upstream returned HTTP ${upstreamRes.status}`,
				});
				return new Response(errText, { status: upstreamRes.status, headers: respHeaders });
			}

			const isEventStream = ct.toLowerCase().includes("text/event-stream");
			if (!isEventStream || !upstreamRes.body) {
				const bodyText = await upstreamRes.text().catch(() => "");
				const finality = parseTerminalOpenAiJsonUsage(bodyText);
				if (finality.trustworthy && finality.usage) {
					settleOnce({ status: "ok", httpStatus: 200, sseState: finality.state, usage: finality.usage });
				} else {
					settleOnce({ status: "incomplete-usage", httpStatus: 200, sseState: finality.state, reason: finality.reason });
				}
				return new Response(bodyText, { status: 200, headers: respHeaders });
			}

			// Streaming SSE: forward verbatim chunk-by-chunk while running the strict ordered state machine in the parent.
			const reader = upstreamRes.body.getReader();
			const decoder = new TextDecoder();
			const tracker = createOpenAiSseFinalityTracker();
			let sseCarry = "";

			const feedText = (chunkText: string, flush = false): void => {
				sseCarry += chunkText;
				const lines = sseCarry.split(/\r?\n/);
				sseCarry = flush ? "" : (lines.pop() ?? "");
				for (const line of lines) {
					if (line.startsWith("data:")) tracker.consumeData(line.slice(5));
				}
				if (flush && sseCarry.startsWith("data:")) {
					tracker.consumeData(sseCarry.slice(5));
					sseCarry = "";
				}
			};

			const settleFromTracker = (cancelledReason?: string): void => {
				feedText(decoder.decode(), true);
				const finality = tracker.finish();
				if (finality.trustworthy && finality.usage) {
					settleOnce({ status: "ok", httpStatus: 200, sseState: finality.state, usage: finality.usage });
				} else {
					settleOnce({
						status: "incomplete-usage",
						httpStatus: 200,
						sseState: finality.state,
						reason: cancelledReason
							? `${cancelledReason} (${finality.reason ?? `state=${finality.state}`})`
							: finality.reason,
					});
				}
			};

			const stream = new ReadableStream<Uint8Array>({
				async pull(controller) {
					try {
						const { done, value } = await reader.read();
						if (done) {
							settleFromTracker();
							controller.close();
							return;
						}
						if (value && value.byteLength > 0) {
							feedText(decoder.decode(value, { stream: true }), false);
							controller.enqueue(value);
						}
					} catch (err) {
						settleOnce({
							status: "network-error",
							httpStatus: 200,
							reason: err instanceof Error ? err.message : String(err),
						});
						controller.error(err);
					}
				},
				cancel(reason) {
					reader.cancel(reason).catch(() => {});
					settleFromTracker("client cancelled SSE stream before completion");
				},
			});
			return new Response(stream, { status: 200, headers: respHeaders });
		},
	});

	return {
		baseUrl: `http://127.0.0.1:${server.port}/v1`,
		token,
		records,
		setRunLabel(label: string) {
			currentRunLabel = label;
		},
		committedUsd,
		settledUsd,
		unsettledCount: () => records.filter(r => r.status === "reserved").length,
		incompleteCount: () => records.filter(r => r.status === "incomplete-usage").length,
		refusedCount: () => records.filter(r => r.status === "refused").length,
		rejectedShapeCount: () => records.filter(r => r.status === "rejected-shape").length,
		stop() {
			server.stop(true);
		},
	};
}

// ───────────────────────────────────────── Fixture Generation ─────────────────────────────────────────

interface RunTokens {
	personaTag: string;
	trunkCode: string;
	forkFinding: string;
	gen2Code: string;
}

function randHex(bytes = 4): string {
	return randomBytes(bytes).toString("hex").toUpperCase();
}

function generateRunTokens(): RunTokens {
	return {
		personaTag: `PERSONA-VEGA-${randHex(4)}`,
		trunkCode: `TRUNK-KEY-${randHex(4)}`,
		forkFinding: `FORK-INSIGHT-${randHex(4)}`,
		gen2Code: `GEN2-TOKEN-${randHex(4)}`,
	};
}

function resolveAutobioPath(explicit?: string): string {
	const validate = (dir: string, label: string): string => {
		const pkgPath = join(dir, "package.json");
		const idxPath = join(dir, "src", "index.ts");
		if (!existsSync(pkgPath) || !existsSync(idxPath)) {
			throw new Error(`${label} is not a valid omp-autobio checkout: ${dir}`);
		}
		const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string; version?: string };
		if (pkg.name !== "omp-autobio") {
			throw new Error(`${label} package.json name is ${JSON.stringify(pkg.name)}, expected "omp-autobio"`);
		}
		const [maj = 0, min = 0] = String(pkg.version ?? "0.0.0")
			.split(".")
			.map(Number);
		if (maj === 0 && min < 2) {
			throw new Error(`${label} version ${pkg.version} is too old; requires omp-autobio >= 0.2.0`);
		}
		return dir;
	};
	if (explicit) return validate(explicit, "--autobio");
	const candidates = [
		resolve(REPO, "..", "omp-autobio"),
		join(getAgentDir(), "..", "plugins", "node_modules", "omp-autobio"),
	];
	for (const c of candidates) {
		if (existsSync(join(c, "package.json")) && existsSync(join(c, "src", "index.ts"))) {
			return validate(c, "discovered omp-autobio");
		}
	}
	throw new Error("cannot locate omp-autobio >= 0.2.0; pass --autobio /path/to/omp-autobio");
}

function resolveSetsidBin(): string {
	const candidates = ["/usr/bin/setsid", "/bin/setsid"];
	for (const c of candidates) {
		if (existsSync(c)) return c;
	}
	const found = Bun.which("setsid");
	if (found) return found;
	throw new Error("setsid is required for unconditional process-group teardown; refusing to run without process-group isolation");
}

function buildFixtureRepo(repo: string, tokens: RunTokens): void {
	mkdirSync(join(repo, "trunk"), { recursive: true });
	mkdirSync(join(repo, "branch"), { recursive: true });
	mkdirSync(join(repo, "gen2"), { recursive: true });
	const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "eval@example.com");
	git("config", "user.name", "Swarm v0.4 Eval");

	const trunkRows = Array.from({ length: 65 }, (_, i) => {
		const n = String(i + 1).padStart(3, "0");
		const key = i === 11 ? tokens.trunkCode : `TRUNK-ROW-${randHex(4)}`;
		return `| T-${n} | ${key} | Epoch invariant verification row ${n} for primary trunk audit |`;
	}).join("\n");
	writeFileSync(
		join(repo, "trunk", "briefing.md"),
		`# Trunk Architecture Briefing\n\nPrimary Trunk Invariant Code (MUST preserve in memory): **${tokens.trunkCode}**\n\n| ID | Code | Notes |\n|---|---|---|\n${trunkRows}\n`,
	);

	const branchRows = Array.from({ length: 75 }, (_, i) => {
		const n = String(i + 1).padStart(3, "0");
		const key = i === 9 ? tokens.forkFinding : `BRANCH-ROW-${randHex(4)}`;
		return `| B-${n} | ${key} | Forked branch discovery observation ${n} recorded during isolated probe |`;
	}).join("\n");
	writeFileSync(
		join(repo, "branch", "discovery.md"),
		`# Forked Branch Discovery Log\n\nPrimary Fork Finding Code (MUST preserve and report): **${tokens.forkFinding}**\n\n| ID | Finding | Notes |\n|---|---|---|\n${branchRows}\n`,
	);

	writeFileSync(
		join(repo, "gen2", "target.md"),
		`# Swarm Generation 2 Verification Target\n\nGeneration 2 Verification Token: **${tokens.gen2Code}**\n`,
	);

	git("add", ".");
	git("commit", "-q", "-m", "init v0.4.0 eval fixture");
}

// ───────────────────────────────────────── Unconditional Process-Group Subprocess Runner ─────────────────────────────────────────

export function isProcessGroupAlive(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
	}
}

export async function reapProcessGroup(pgid: number, graceMs = 2_500): Promise<{ residualFound: boolean; reapedCleanly: boolean }> {
	if (!isProcessGroupAlive(pgid)) return { residualFound: false, reapedCleanly: true };
	try {
		process.kill(-pgid, "SIGTERM");
	} catch {}
	const deadline = Date.now() + graceMs;
	while (Date.now() < deadline && isProcessGroupAlive(pgid)) {
		await Bun.sleep(50);
	}
	if (isProcessGroupAlive(pgid)) {
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {}
		const killDeadline = Date.now() + 2_000;
		while (Date.now() < killDeadline && isProcessGroupAlive(pgid)) {
			await Bun.sleep(50);
		}
	}
	return { residualFound: true, reapedCleanly: !isProcessGroupAlive(pgid) };
}

interface StepResult {
	label: string;
	exitCode: number;
	timedOut: boolean;
	reapedCleanly: boolean;
	wallMs: number;
	stdoutTail: string;
	stderrTail: string;
}

async function readStreamBounded(stream: ReadableStream<Uint8Array>, waitAfterCloseMs = 1_500): Promise<string> {
	const chunks: Uint8Array[] = [];
	const reader = stream.getReader();
	try {
		for (;;) {
			const res = await reader.read();
			if (res.done) break;
			if (res.value) chunks.push(res.value);
		}
	} catch {}
	return Buffer.concat(chunks).toString("utf8");
	void waitAfterCloseMs;
}

async function runOmpStep(opts: {
	label: string;
	setsidBin: string;
	ompBin: string;
	args: string[];
	cwd: string;
	env: Record<string, string | undefined>;
	timeoutMs: number;
}): Promise<StepResult> {
	const t0 = performance.now();
	const proc = Bun.spawn([opts.setsidBin, opts.ompBin, ...opts.args], {
		cwd: opts.cwd,
		env: { ...opts.env, OMP_SWARM_V04_RUN_LABEL: opts.label },
		stdout: "pipe",
		stderr: "pipe",
	});
	const pgid = proc.pid;
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		void reapProcessGroup(pgid, 2_000);
	}, opts.timeoutMs);

	const outPromise = readStreamBounded(proc.stdout);
	const errPromise = readStreamBounded(proc.stderr);

	let exitCode: number;
	let reapedCleanly = true;
	try {
		exitCode = await proc.exited;
	} finally {
		clearTimeout(timer);
		// ALWAYS reap the entire process group regardless of leader exit status, so surviving
		// grandchildren cannot outlive the step or hold stdout/stderr pipes open indefinitely.
		const reap = await reapProcessGroup(pgid, 2_000);
		reapedCleanly = reap.reapedCleanly;
	}

	const drainTimeout = Bun.sleep(2_000).then(() => "__DRAIN_TIMEOUT__");
	const stdout = await Promise.race([outPromise, drainTimeout]);
	const stderr = await Promise.race([errPromise, drainTimeout]);
	return {
		label: opts.label,
		exitCode,
		timedOut,
		reapedCleanly,
		wallMs: Math.round(performance.now() - t0),
		stdoutTail: stdout === "__DRAIN_TIMEOUT__" ? "<stdout drain timeout>" : stdout.slice(-1200),
		stderrTail: stderr === "__DRAIN_TIMEOUT__" ? "<stderr drain timeout>" : stderr.slice(-1200),
	};
}

// ───────────────────────────────────────── Audit ─────────────────────────────────────────

interface SdkStreamRecord {
	kind: "sdk_stream";
	seq: number;
	runLabel: string;
	agentId: string;
	sessionId: string;
	promptCacheKey: string | null;
	model: string;
	systemDigest: string;
	toolsDigest: string;
	toolNames: string[];
	messageCount: number;
	lastMessageDigest: string;
	lastMessagePreview: string;
	prePinMessagesDigest: string | null;
	postPinAssistantCount?: number;
	isWorkerTurn1Kickoff?: boolean;
	systemPromptJson: string;
	messagesJson: string;
}

interface MergeGuardRecord {
	kind: "merge_guard";
	phase: "before" | "after";
	runLabel: string;
	toolCallId: string;
	target: string;
	isError?: boolean;
	activeDir: string;
	sessionFile: string | null;
	branchLen: number;
	leafId: string | null;
	autobioStateCount: number;
	memberTokens: number;
	memberCost: number;
	killed: boolean | null;
}

interface WorkerWrappedRecord {
	kind: "worker_wrapped";
	seq: number;
	runLabel: string;
	agentId: string;
	sessionId: string;
	trigger: string;
	beforeKickoff: boolean;
}

interface WorkerWrapFailedRecord {
	kind: "worker_wrap_failed_closed";
	seq: number;
	runLabel: string;
	agentId: string;
	sessionId: string;
	trigger: string;
	reason: string;
}

interface TranscriptEntryLike {
	id?: string;
	type?: string;
	customType?: string;
	data?: unknown;
	content?: unknown;
	message?: {
		role?: string;
		toolCallId?: string;
		toolName?: string;
		isError?: boolean;
		content?: unknown;
	};
}

interface AuditReport {
	ok: boolean;
	failures: string[];
	model: string;
	effort: string;
	wallMs: number;
	scratchDir: string;
	spend: {
		capUsd: number;
		committedUsd: number;
		settledUsd: number;
		totalRequests: number;
		agentRequests: number;
		sideRequests: number;
		unsettledCount: number;
		incompleteCount: number;
		refusedCount: number;
		rejectedShapeCount: number;
	};
	prefixEquality: Record<string, unknown>;
	observedCacheReuse: Record<string, unknown>;
	metrics: Record<string, unknown>;
}

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readJsonlFile<T>(path: string): T[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.map(l => l.trim())
		.filter(Boolean)
		.map(l => JSON.parse(l) as T);
}

function findSessionTranscript(
	sessionsDir: string,
	predicate: (entries: TranscriptEntryLike[]) => boolean,
): { file: string; entries: TranscriptEntryLike[] } | undefined {
	if (!existsSync(sessionsDir)) return undefined;
	for (const name of readdirSync(sessionsDir)) {
		if (!name.endsWith(".jsonl")) continue;
		const full = join(sessionsDir, name);
		const entries = jsonl<TranscriptEntryLike>(full);
		if (predicate(entries)) return { file: full, entries };
	}
	return undefined;
}

function extractFirstMemoryBlock(messagesJson: string): string | undefined {
	try {
		const msgs = JSON.parse(messagesJson) as unknown[];
		for (const m of msgs) {
			const txt = extractWireMessageText(m);
			if (txt.includes("[Autobiographical Memory ")) return txt;
		}
	} catch {}
	return undefined;
}

function extractWirePrefixThroughMemory(payloadJson: string): string | undefined {
	try {
		const parsed = JSON.parse(payloadJson) as { messages?: unknown[] };
		const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
		const nonSystem = msgs.filter(m => {
			const role = (m as { role?: string } | null)?.role;
			return role !== "system" && role !== "developer";
		});
		const memIdx = nonSystem.findIndex(m => extractWireMessageText(m).includes("[Autobiographical Memory "));
		if (memIdx < 0) return undefined;
		return JSON.stringify(nonSystem.slice(0, memIdx + 1));
	} catch {
		return undefined;
	}
}

function pairToolCalls(entries: readonly TranscriptEntryLike[]): Array<{
	id: string;
	name: string;
	args: Record<string, unknown>;
	result?: { isError: boolean; text: string };
}> {
	const calls: Array<{ id: string; name: string; args: Record<string, unknown>; result?: { isError: boolean; text: string } }> = [];
	const byId = new Map<string, (typeof calls)[number]>();
	for (const e of entries) {
		if (e.type !== "message" || !e.message) continue;
		if (e.message.role === "assistant" && Array.isArray(e.message.content)) {
			for (const b of e.message.content as { type?: string; id?: string; name?: string; arguments?: Record<string, unknown> }[]) {
				if (b.type === "toolCall" && typeof b.id === "string" && typeof b.name === "string") {
					const item = { id: b.id, name: b.name, args: (b.arguments && typeof b.arguments === "object" ? b.arguments : {}) as Record<string, unknown> };
					calls.push(item);
					byId.set(b.id, item);
				}
			}
		} else if (e.message.role === "toolResult" && typeof e.message.toolCallId === "string") {
			const target = byId.get(e.message.toolCallId);
			if (target) {
				target.result = { isError: e.message.isError === true, text: contentText(e.message.content) };
			}
		}
	}
	return calls;
}

export function auditRun(input: {
	T: string;
	repo: string;
	swarm: string;
	sessionsDir: string;
	mainProfilePath: string;
	mainProfileShaBefore: string;
	sdkLogPath: string;
	proxy: ParentBillingProxy;
	steps: StepResult[];
	tokens: RunTokens;
	args: PaidV04Args;
	agentDirBefore: Record<string, string>;
	realAgentDir: string;
	teardownProblem?: string;
	wallMs: number;
	requireObservedCacheHit?: boolean;
}): AuditReport {
	const k = new Checks();
	const { swarm, tokens, proxy, steps, args } = input;

	// 1. Subprocess steps, unconditional group teardown, and host cleanliness.
	k.eq(input.teardownProblem, undefined, `isolated daemon teardown clean (${input.teardownProblem ?? "ok"})`);
	for (const s of steps) {
		k.eq(s.exitCode, 0, `${s.label} exited 0 (got ${s.exitCode})`);
		k.eq(s.timedOut, false, `${s.label} did not time out`);
		k.eq(s.reapedCleanly, true, `${s.label} process group reaped cleanly`);
	}
	for (const sub of ["agents", "managed-skills", "omp-autobio"]) {
		k.eq(treeHash(join(input.realAgentDir, sub)), input.agentDirBefore[sub], `real user agentDir/${sub} untouched`);
	}

	// 2. Hard parent-proxy spend boundary (<= $10, zero bypasses, zero ambiguous settlements).
	const committed = proxy.committedUsd();
	k.ok(committed > 0, `parent billing proxy metered real upstream spend ($${committed.toFixed(6)})`);
	k.ok(committed <= args.maxUsd, `parent billing proxy committed spend $${committed.toFixed(6)} <= cap $${args.maxUsd}`);
	k.eq(proxy.unsettledCount(), 0, "zero unsettled proxy reservations");
	k.eq(proxy.incompleteCount(), 0, "zero incomplete-usage SSE/JSON settlements");
	k.eq(proxy.refusedCount(), 0, "zero spend-cap refusals during run");
	k.eq(proxy.rejectedShapeCount(), 0, "zero invalid-shape proxy rejections");
	k.ok(proxy.records.some(r => r.kind === "agent"), "parent proxy handled agent LLM calls");
	k.ok(proxy.records.some(r => r.kind === "side"), "parent proxy handled omp-autobio side calls");

	// 3. Main persona profile on disk untouched (read-only guarantee).
	const mainProfileShaAfter = sha256File(input.mainProfilePath);
	k.eq(mainProfileShaAfter, input.mainProfileShaBefore, "Main Core Identity Profile SHA-256 unchanged on disk");

	// 4. Main transcript folded Turn 1 into a pre-pin segment; Swarm #1 & current.json structure valid.
	const mainSess = findSessionTranscript(input.sessionsDir, entries =>
		entries.some(e => e.type === "custom" && e.customType === "omp-autobio:state"),
	);
	k.ok(!!mainSess, "found Main session transcript with omp-autobio:state");
	const mainEntries = mainSess?.entries ?? [];
	const mainStates = mainEntries
		.filter(e => e.type === "custom" && e.customType === "omp-autobio:state")
		.map(e => e.data as { segments?: { id?: string; summary?: string }[] });
	k.ok((mainStates.at(-1)?.segments?.length ?? 0) >= 1, "Main folded Turn 1 into >= 1 autobiographical segment");

	const ptrPath = join(swarm, "current.json");
	k.ok(existsSync(ptrPath), "current.json rotation pointer exists after swarm{action:'new'}");
	const ptr = existsSync(ptrPath)
		? (JSON.parse(readFileSync(ptrPath, "utf8")) as { generation?: number; active?: string; archived?: unknown[] })
		: undefined;
	k.eq(ptr?.generation, 2, "current.json generation === 2");
	k.eq(ptr?.active, "swarms/2", "current.json active === 'swarms/2'");
	k.eq(ptr?.archived?.length, 1, "current.json archived contains Swarm #1");

	const m1 = metrics({ swarm });
	const r1 = roster({ swarm });
	const b1 = board({ swarm });
	k.eq(m1?.outcome?.value, "complete", "Swarm #1 outcome === complete");
	k.eq(r1.explorer?.autobio, true, "Swarm #1 explorer.autobio === true");
	k.eq(r1.explorer?.inherited_prefix, true, "Swarm #1 explorer.inherited_prefix === true");
	k.ok(typeof r1.explorer?.fork_pin_entry_id === "string" && r1.explorer.fork_pin_entry_id.length > 0, "Swarm #1 explorer.fork_pin_entry_id recorded");
	k.eq(r1.explorer?.killed, false, "non-destructive merge left Swarm #1 explorer alive (killed === false)");
	k.ok(!existsSync(join(swarm, "profiles", "explorer.md")), "Option A fork created no profiles/explorer.md");
	k.ok(existsSync(join(swarm, "forks", "explorer.json")), "Option A fork saved forks/explorer.json snapshot");

	// 5. Prefix Equality (SDK + Parent HTTP Wire) separated cleanly from Observed Provider Cache Reuse!
	const explorerFile = r1.explorer?.session_file ? join(swarm, "sessions", r1.explorer.session_file) : "";
	k.ok(!!explorerFile && existsSync(explorerFile), "Swarm #1 explorer session JSONL exists");
	const explorerEntries = explorerFile && existsSync(explorerFile) ? jsonl<TranscriptEntryLike>(explorerFile) : [];
	const mainSessionId = mainEntries.find(e => e.type === "session" && typeof e.id === "string")?.id;
	const explorerSessionId =
		r1.explorer?.conversation_id || explorerEntries.find(e => e.type === "session" && typeof e.id === "string")?.id;
	const allSdk = readJsonlFile<SdkStreamRecord | MergeGuardRecord | WorkerWrappedRecord | WorkerWrapFailedRecord>(input.sdkLogPath);
	const sdkStreams = allSdk.filter((r): r is SdkStreamRecord => r.kind === "sdk_stream");
	const mergeGuards = allSdk.filter((r): r is MergeGuardRecord => r.kind === "merge_guard");
	const workerWrapped = allSdk.filter((r): r is WorkerWrappedRecord => r.kind === "worker_wrapped");
	const wrapFailures = allSdk.filter((r): r is WorkerWrapFailedRecord => r.kind === "worker_wrap_failed_closed");
	k.eq(wrapFailures.length, 0, `observer reported zero fail-closed wrap races (got ${wrapFailures.length})`);

	const mainRun3Streams = sdkStreams.filter(
		r => r.runLabel === "run-3-fork-merge-fresh" && r.agentId === "Main" && (!mainSessionId || r.sessionId === mainSessionId),
	);
	const explorerStreams = sdkStreams.filter(
		r => r.runLabel === "run-3-fork-merge-fresh" && (explorerSessionId ? r.sessionId === explorerSessionId : r.agentId === "swarm~explorer"),
	);
	const mainPreFork = mainRun3Streams.find(
		r => r.lastMessagePreview.includes('"autobio_active":true') || r.messagesJson.includes('\\"autobio_active\\":true'),
	);
	const explorerTurn1 = explorerStreams[0];
	k.ok(!!mainPreFork && !!explorerTurn1, `captured distinct Main pre-fork (${mainRun3Streams.length}) and explorer Turn-1 (${explorerStreams.length}) SDK streams`);
	const explorerWrap = explorerSessionId ? workerWrapped.find(w => w.sessionId === explorerSessionId) : undefined;
	k.ok(
		!!explorerWrap && explorerWrap.beforeKickoff === true && explorerWrap.trigger === "registry:status_changed",
		`Swarm #1 explorer wrapped synchronously on registry:status_changed before kickoff (got ${JSON.stringify(explorerWrap ?? null)})`,
	);
	if (explorerWrap && explorerTurn1) {
		k.ok(explorerWrap.seq < explorerTurn1.seq, `Swarm #1 explorer wrapped (seq=${explorerWrap.seq}) strictly before Turn-1 stream (seq=${explorerTurn1.seq})`);
	}
	if (explorerTurn1) {
		k.eq(explorerTurn1.isWorkerTurn1Kickoff, true, "SDK explorerTurn1 is the actual Turn-1 worker kickoff prompt (not a later turn)");
		k.eq(explorerTurn1.postPinAssistantCount, 0, "SDK explorerTurn1 has zero post-pin assistant turns");
	}

	const mainCompiledMem = mainPreFork ? extractFirstMemoryBlock(mainPreFork.messagesJson) : undefined;
	const explorerCompiledMem = explorerTurn1 ? extractFirstMemoryBlock(explorerTurn1.messagesJson) : undefined;
	const mainEffectiveCacheKey = mainPreFork ? (mainPreFork.promptCacheKey ?? mainPreFork.sessionId) : null;
	if (mainPreFork && explorerTurn1) {
		k.ok(mainPreFork.sessionId !== explorerTurn1.sessionId, "Main and explorer have distinct session IDs");
		k.eq(explorerTurn1.systemDigest, mainPreFork.systemDigest, "SDK systemPrompt matches Main byte-for-byte");
		k.eq(explorerTurn1.toolsDigest, mainPreFork.toolsDigest, "SDK tools[] matches Main byte-for-byte");
		k.eq(explorerTurn1.toolNames, mainPreFork.toolNames, "SDK toolNames ordering matches Main exactly");
		k.ok(explorerTurn1.toolNames.includes("grep"), "SDK tools[] advertises refusal-stubbed grep tool byte-for-byte");
		k.ok(!!mainEffectiveCacheKey, "Main pre-fork effective prompt cache key is non-empty");
		k.eq(
			explorerTurn1.promptCacheKey,
			mainEffectiveCacheKey,
			"Option A fork explicitly bound promptCacheKey to Main's effective cache key",
		);
		k.ok(explorerTurn1.systemPromptJson.includes(tokens.personaTag), "Option A fork inherited Main's Core Identity Profile marker");
		k.ok(!!mainCompiledMem && explorerCompiledMem === mainCompiledMem, "Option A fork Turn 1 inherited Main's exact compiled autobiographical memory verbatim");
		k.ok(!!explorerCompiledMem?.includes(tokens.trunkCode), "Main's compiled autobiographical memory contains TRUNK_CODE");
		k.ok(explorerTurn1.messagesJson.includes("[swarm:fork-identity]"), "Option A fork Turn 1 includes pinned fork identity marker");
	}

	// Bind parent HTTP proxy records strictly by distinct lastMessageDigest + chronological causality.
	const run3AgentWire = proxy.records.filter(r => r.runLabel === "run-3-fork-merge-fresh" && r.kind === "agent");
	const wireMainPreFork = mainPreFork
		? run3AgentWire.find(r => r.lastMessageDigest === mainPreFork.lastMessageDigest && r.toolsDigest.length > 0)
		: undefined;
	const wireForkTurn1 = explorerTurn1
		? run3AgentWire.find(r => r.lastMessageDigest === explorerTurn1.lastMessageDigest && (!wireMainPreFork || r.id > wireMainPreFork.id))
		: undefined;
	k.ok(!!wireMainPreFork && !!wireForkTurn1, "bound distinct Main pre-fork and explorer Turn-1 HTTP wire payloads by lastMessageDigest");
	let wirePrefixMemMatch = false;
	if (wireMainPreFork && wireForkTurn1) {
		k.ok(wireForkTurn1.id > wireMainPreFork.id, "HTTP causality: explorer Turn-1 arrived strictly after Main pre-fork request");
		k.ok(
			wireForkTurn1.lastMessagePreview.includes("Begin work on your brief from coordinator"),
			"HTTP wireForkTurn1 last message is the actual Turn-1 worker kickoff prompt",
		);
		let wirePostPinAssistants = -1;
		try {
			const parsedWire = JSON.parse(wireForkTurn1.payloadJson) as { messages?: unknown[] };
			const wMsgs = Array.isArray(parsedWire.messages) ? parsedWire.messages : [];
			const wPinIdx = wMsgs.findIndex(m => extractWireMessageText(m).includes("[swarm:fork-identity]"));
			if (wPinIdx >= 0) {
				wirePostPinAssistants = wMsgs
					.slice(wPinIdx + 1)
					.filter(m => m && typeof m === "object" && (m as { role?: unknown }).role === "assistant").length;
			}
		} catch {}
		k.eq(wirePostPinAssistants, 0, "HTTP wireForkTurn1 has zero post-pin assistant turns (cache hit cannot be self-warmed)");
		k.eq(wireForkTurn1.systemDigest, wireMainPreFork.systemDigest, "HTTP wire system message matches Main byte-for-byte");
		k.eq(wireForkTurn1.toolsDigest, wireMainPreFork.toolsDigest, "HTTP wire tools[] matches Main byte-for-byte");
		k.eq(wireForkTurn1.toolNames, wireMainPreFork.toolNames, "HTTP wire tool names order matches Main exactly");
		const mainWirePrefix = extractWirePrefixThroughMemory(wireMainPreFork.payloadJson);
		const forkWirePrefix = extractWirePrefixThroughMemory(wireForkTurn1.payloadJson);
		wirePrefixMemMatch = !!mainWirePrefix && forkWirePrefix === mainWirePrefix;
		k.ok(wirePrefixMemMatch, "HTTP wire message prefix up through compiled autobiographical memory matches Main byte-for-byte");
		// Observed provider KV-cache reuse (separate check from prefix equality!).
		if (input.requireObservedCacheHit !== false) {
			const cacheRead = wireForkTurn1.usage?.cacheRead ?? 0;
			k.ok(cacheRead > 0, `observed provider KV-cache hit on explorer Turn 1 (cacheRead=${cacheRead})`);
		}
	}
	// 6. Post-pin call-ID attribution on Swarm #1 explorer transcript (NEVER matching inherited pre-pin calls!).
	const entryIdx = new Map<string, number>();
	explorerEntries.forEach((e, idx) => {
		if (typeof e.id === "string") entryIdx.set(e.id, idx);
	});
	const pinEntry = explorerEntries.find(e => e.type === "custom_message" && e.customType === "autobio-pin");
	const pinIdx = pinEntry?.id ? (entryIdx.get(pinEntry.id) ?? -1) : -1;
	k.ok(pinIdx >= 0 && pinEntry?.id === r1.explorer?.fork_pin_entry_id, "explorer transcript contains autobio-pin matching roster fork_pin_entry_id");

	const postPinEntries = pinIdx >= 0 ? explorerEntries.slice(pinIdx + 1) : [];
	const postPinCalls = pairToolCalls(postPinEntries);

	const profileReadCall = postPinCalls.find(c => c.name === "autobio_profile" && c.args.action === "read");
	k.ok(!!profileReadCall && profileReadCall.result?.isError === false, "explorer post-pin autobio_profile read succeeded");
	k.ok(
		!!profileReadCall?.result?.text.includes(input.mainProfileShaBefore),
		"explorer post-pin autobio_profile read returned Main's exact contentHash",
	);

	const profileWriteCall = postPinCalls.find(
		c => c.name === "autobio_profile" && c.args.action === "write" && c.args.expectedHash === input.mainProfileShaBefore,
	);
	k.ok(!!profileWriteCall, "explorer post-pin autobio_profile write supplied real expectedHash (proving refusal is read-only, not hash mismatch)");
	k.ok(
		!!profileWriteCall?.result && /read-only/i.test(profileWriteCall.result.text),
		`explorer post-pin autobio_profile write failed specifically with read-only refusal (got: ${profileWriteCall?.result?.text.slice(0, 120) ?? "none"})`,
	);

	const grepStubCall = postPinCalls.find(c => c.name === "grep");
	let grepStubError = "";
	if (grepStubCall?.result?.text) {
		try {
			const parsed = JSON.parse(grepStubCall.result.text) as { error?: unknown };
			grepStubError = typeof parsed.error === "string" ? parsed.error : grepStubCall.result.text;
		} catch {
			grepStubError = grepStubCall.result.text;
		}
	}
	k.ok(
		!!grepStubCall?.result && grepStubCall.result.isError && /tool "grep" is not available in forked swarm worker "explorer"/i.test(grepStubError),
		`explorer post-pin grep refusal stub returned exact worker refusal error (got: ${grepStubError.slice(0, 140) || "none"})`,
	);

	// Prove TRUNK_CODE came genuinely from inherited compiled memory — allowlist every post-pin read
	// (ONLY branch/discovery.md or skill://*) and forbid any raw-history lookup or write on Swarm #1 explorer!
	const disallowedPostPinReads = postPinCalls.filter(c => {
		if (c.name !== "read") return false;
		const p = typeof c.args.path === "string" ? c.args.path.replace(/(:raw)?(:\d+(?:[-+]\d+)?(?:,\d+(?:[-+]\d+)?)*|:-\d+)?$/, "") : "";
		if (p === "branch/discovery.md" || p === "./branch/discovery.md" || p === join(input.repo, "branch", "discovery.md")) return false;
		if (p === "skill://swarm" || p === "skill://autobio") return false;
		return true;
	});
	const cheatedRawLookup = postPinCalls.some(
		c => c.name === "autobio_search" || c.name === "autobio_read" || c.name === "autobio_scout",
	);
	k.eq(
		disallowedPostPinReads.length,
		0,
		`explorer post-pin read calls stayed strictly inside branch/discovery.md allowlist (disallowed=${JSON.stringify(disallowedPostPinReads.map(c => c.args.path))})`,
	);
	k.eq(cheatedRawLookup, false, "explorer did NOT call autobio_search/read/scout after fork (recalled from compiled memory)");
	// Verify BOTH-sides folding around autobio-pin (pre-pin segment + post-pin segment, zero crossings).
	const explorerStates = explorerEntries
		.filter(e => e.type === "custom" && e.customType === "omp-autobio:state")
		.map(e => e.data as { segments?: { id?: string; startEntryId?: string; endEntryId?: string }[] });
	const expSegs = explorerStates.at(-1)?.segments ?? [];
	const prePinSegs = expSegs.filter(s => {
		const eIdx = s.endEntryId ? (entryIdx.get(s.endEntryId) ?? -1) : -1;
		return eIdx >= 0 && eIdx < pinIdx;
	});
	const postPinSegs = expSegs.filter(s => {
		const sIdx = s.startEntryId ? (entryIdx.get(s.startEntryId) ?? -1) : -1;
		return sIdx > pinIdx;
	});
	const crossingSegs = expSegs.filter(s => {
		const sIdx = s.startEntryId ? (entryIdx.get(s.startEntryId) ?? -1) : -1;
		const eIdx = s.endEntryId ? (entryIdx.get(s.endEntryId) ?? -1) : -1;
		return sIdx <= pinIdx && eIdx >= pinIdx;
	});
	k.ok(prePinSegs.length >= 1, `explorer holds >= 1 pre-pin folded segment (got ${prePinSegs.length})`);
	k.ok(postPinSegs.length >= 1, `explorer holds >= 1 post-pin folded segment (got ${postPinSegs.length})`);
	k.eq(crossingSegs.length, 0, `zero segments span across autobio-pin (got ${crossingSegs.length})`);

	const p1Post = b1.find(m => m.agent === "explorer" && m.text.includes("PHASE1-EXPLORER"));
	k.ok(!!p1Post, "explorer posted PHASE1-EXPLORER on Swarm #1 board");
	k.ok(!!p1Post?.text.includes(tokens.trunkCode), "explorer recalled inherited TRUNK_CODE from compiled memory");
	k.ok(!!p1Post?.text.includes(tokens.forkFinding), "explorer reported post-fork FORK_FINDING");

	// 7. Non-destructive swarm{action:"merge"}: exact call-ID result, pre/post merge_guard (before disposal!),
	//    exact merge-only spend delta, and strict `<span_to_summarize` wire verification.
	const mainCalls = pairToolCalls(mainEntries);
	const mergeCall = mainCalls.find(c => c.name === "swarm" && c.args.action === "merge" && c.args.name === "explorer");
	k.ok(!!mergeCall && mergeCall.result?.isError === false, "coordinator executed swarm{action:'merge', name:'explorer'} without error");
	let parsedMerge: Record<string, unknown> | undefined;
	if (mergeCall?.result?.text) {
		try {
			parsedMerge = JSON.parse(mergeCall.result.text) as Record<string, unknown>;
		} catch {}
	}
	k.eq(parsedMerge?.merged, "explorer", "merge result merged === 'explorer'");
	k.eq(parsedMerge?.status, "ok", "merge result status === 'ok'");
	k.eq(parsedMerge?.from_entry_id, r1.explorer?.fork_pin_entry_id, "merge started from explorer.fork_pin_entry_id");
	k.eq(parsedMerge?.killed, undefined, "non-destructive merge did not set killed");
	k.ok(String(parsedMerge?.summary ?? "").includes(tokens.forkFinding), "merge summary includes post-fork FORK_FINDING");

	const mergeUsageTokens = (parsedMerge?.usage as { totalTokens?: number } | undefined)?.totalTokens ?? 0;
	k.ok(mergeUsageTokens > 0, `merge returned non-zero provider usage (${mergeUsageTokens})`);

	// Immediate pre/post merge_guard (captured BEFORE rotation disposes explorer and appends session_exit!).
	const mgBefore = mergeCall ? mergeGuards.find(g => g.phase === "before" && g.toolCallId === mergeCall.id) : undefined;
	const mgAfter = mergeCall ? mergeGuards.find(g => g.phase === "after" && g.toolCallId === mergeCall.id) : undefined;
	k.ok(!!mgBefore && !!mgAfter, "captured immediate pre/post merge_guard snapshots around swarm{action:'merge'}");
	let mergeTokenDelta: number | null = null;
	if (mgBefore && mgAfter) {
		k.eq(mgAfter.leafId, mgBefore.leafId, "merge was strictly read-only: explorer leafId unchanged immediately after merge");
		k.eq(mgAfter.branchLen, mgBefore.branchLen, "merge was strictly read-only: explorer branch length unchanged immediately after merge");
		k.eq(mgAfter.autobioStateCount, mgBefore.autobioStateCount, "merge was strictly read-only: zero omp-autobio:state entries added");
		k.eq(parsedMerge?.to_entry_id, mgBefore.leafId, "merge to_entry_id matches explorer's exact pre-merge leafId");
		mergeTokenDelta = mgAfter.memberTokens - mgBefore.memberTokens;
		k.eq(mergeTokenDelta, mergeUsageTokens, `exact merge-only spend delta (${mergeTokenDelta}) matches merge usage (${mergeUsageTokens})`);
		k.ok(mgAfter.memberCost > mgBefore.memberCost, `exact merge-only cost increased ($${mgBefore.memberCost.toFixed(6)} -> $${mgAfter.memberCost.toFixed(6)})`);
	}

	const mergedSegIds = Array.isArray(parsedMerge?.segments_included) ? (parsedMerge.segments_included as string[]) : [];
	const postPinIds = new Set(postPinSegs.map(s => s.id).filter((x): x is string => typeof x === "string"));
	const prePinIds = new Set(prePinSegs.map(s => s.id).filter((x): x is string => typeof x === "string"));
	k.ok(mergedSegIds.some(id => postPinIds.has(id)), `merge included post-pin folded segment (${JSON.stringify(mergedSegIds)} vs postPin=${JSON.stringify([...postPinIds])})`);
	k.ok(mergedSegIds.every(id => !prePinIds.has(id)), `merge excluded all pre-pin segments (${JSON.stringify(mergedSegIds)} vs prePin=${JSON.stringify([...prePinIds])})`);

	// Strict `<span_to_summarize` wire verification (NO fallback to assignment prose!).
	const sideCalls = proxy.records.filter(r => r.runLabel === "run-3-fork-merge-fresh" && r.kind === "side");
	const mergeWireCall = sideCalls.find(r => extractChatPayloadText(r.payloadJson).includes("<span_to_summarize"));
	k.ok(!!mergeWireCall, "verified real omp-autobio <span_to_summarize> range-summarize HTTP side call on parent proxy");
	if (mergeWireCall) {
		const txt = extractChatPayloadText(mergeWireCall.payloadJson);
		k.ok(txt.includes("<anchor_marker"), "merge side call framed with <anchor_marker> from autobio-pin");
		k.ok(
			txt.includes(tokens.forkFinding) || [...postPinIds].some(id => txt.includes(`[Autobiographical Memory ${id}`)),
			"merge side call bounded span includes post-pin content/segment",
		);
		for (const preId of prePinIds) {
			k.ok(!txt.includes(`[Autobiographical Memory ${preId}`), `merge side call excluded pre-pin memory block ${preId}`);
		}
		k.ok(!txt.includes("# Trunk Architecture Briefing"), "merge side call excluded pre-pin trunk briefing document");
	}

	// 8. Swarm #2 (`swarms/2`): clean board, reused name `explorer`, `-g2/explorer` branch, own profile, completed!
	const gen2Dir = join(swarm, "swarms", "2");
	const m2 = metrics({ swarm: gen2Dir });
	const r2 = roster({ swarm: gen2Dir });
	const b2 = board({ swarm: gen2Dir });
	k.eq(m2?.outcome?.value, "complete", "Swarm #2 outcome === complete");
	k.eq(r2.explorer?.autobio, true, "Swarm #2 reused worker name `explorer` with autobio: true");
	k.ok(r2.explorer?.inherited_prefix !== true, "Swarm #2 fresh explorer is non-forked (inherited_prefix absent)");
	k.ok(existsSync(join(gen2Dir, "profiles", "explorer.md")), "Swarm #2 fresh explorer wrote its own profiles/explorer.md");
	k.ok(r2.explorer?.workspace.branch?.includes("-g2/explorer"), `Swarm #2 worktree branch scoped to -g2/explorer (got ${r2.explorer?.workspace.branch})`);
	const gen2FileSession = r2.explorer?.session_file ? join(gen2Dir, "sessions", r2.explorer.session_file) : "";
	const gen2Entries = gen2FileSession && existsSync(gen2FileSession) ? jsonl<TranscriptEntryLike>(gen2FileSession) : [];
	const gen2SessionId =
		r2.explorer?.conversation_id || gen2Entries.find(e => e.type === "session" && typeof e.id === "string")?.id;
	const gen2Wrap = gen2SessionId ? workerWrapped.find(w => w.sessionId === gen2SessionId) : undefined;
	k.ok(
		!!gen2Wrap && gen2Wrap.beforeKickoff === true && gen2Wrap.trigger === "registry:status_changed",
		`Swarm #2 explorer wrapped synchronously on registry:status_changed before kickoff (got ${JSON.stringify(gen2Wrap ?? null)})`,
	);
	const gen2Done = b2.find(m => m.agent === "explorer" && m.text.includes("GEN2-VERIFIED"));
	k.ok(!!gen2Done && gen2Done.text.includes(tokens.gen2Code), "Swarm #2 explorer posted GEN2-VERIFIED with GEN2_CODE");
	const gen2File = r2.explorer?.workspace.path ? join(r2.explorer.workspace.path, "gen2-verified.txt") : "";
	k.ok(!!gen2File && existsSync(gen2File), "Swarm #2 explorer wrote gen2-verified.txt in its -g2 worktree");
	if (gen2File && existsSync(gen2File)) {
		const gen2Body = readFileSync(gen2File, "utf8");
		k.ok(gen2Body.includes(tokens.forkFinding), "gen2-verified.txt contains merged FORK_FINDING");
		k.ok(gen2Body.includes(tokens.gen2Code), "gen2-verified.txt contains GEN2_CODE");
	}
	k.ok(b2.every(m => !m.text.includes("PHASE1-EXPLORER")), "Swarm #2 board contains zero Swarm #1 posts");

	return {
		ok: k.failures.length === 0,
		failures: k.failures,
		model: args.model,
		effort: args.effort,
		wallMs: Math.round(input.wallMs),
		scratchDir: input.T,
		spend: {
			capUsd: args.maxUsd,
			committedUsd: Number(committed.toFixed(6)),
			settledUsd: Number(proxy.settledUsd().toFixed(6)),
			totalRequests: proxy.records.length,
			agentRequests: proxy.records.filter(r => r.kind === "agent").length,
			sideRequests: proxy.records.filter(r => r.kind === "side").length,
			unsettledCount: proxy.unsettledCount(),
			incompleteCount: proxy.incompleteCount(),
			refusedCount: proxy.refusedCount(),
			rejectedShapeCount: proxy.rejectedShapeCount(),
		},
		prefixEquality: {
			sdkSystemMatch: !!mainPreFork && !!explorerTurn1 && explorerTurn1.systemDigest === mainPreFork.systemDigest,
			sdkToolsMatch: !!mainPreFork && !!explorerTurn1 && explorerTurn1.toolsDigest === mainPreFork.toolsDigest,
			sdkPromptCacheKeyMatch: !!mainEffectiveCacheKey && explorerTurn1?.promptCacheKey === mainEffectiveCacheKey,
			wireSystemMatch: !!wireMainPreFork && !!wireForkTurn1 && wireForkTurn1.systemDigest === wireMainPreFork.systemDigest,
			wireToolsMatch: !!wireMainPreFork && !!wireForkTurn1 && wireForkTurn1.toolsDigest === wireMainPreFork.toolsDigest,
			wireCompiledMemoryPrefixMatch: wirePrefixMemMatch,
			wireMainSystemDigest: wireMainPreFork?.systemDigest ?? null,
			wireForkSystemDigest: wireForkTurn1?.systemDigest ?? null,
			wireMainToolsDigest: wireMainPreFork?.toolsDigest ?? null,
			wireForkToolsDigest: wireForkTurn1?.toolsDigest ?? null,
		},
		observedCacheReuse: {
			wireForkTurn1CacheRead: wireForkTurn1?.usage?.cacheRead ?? null,
			wireForkTurn1UncachedInput: wireForkTurn1?.usage?.input ?? null,
			wireForkTurn1Output: wireForkTurn1?.usage?.output ?? null,
		},
		metrics: {
			prePinSegmentIds: [...prePinIds],
			postPinSegmentIds: [...postPinIds],
			mergedSegmentIds: mergedSegIds,
			mergeSummaryTokens: parsedMerge?.summary_tokens ?? null,
			mergeTokenDelta,
			swarm1Posts: b1.length,
			swarm2Posts: b2.length,
			swarm2Branch: r2.explorer?.workspace.branch ?? null,
		},
	};
}

// ───────────────────────────────────────── Main Entrypoint ─────────────────────────────────────────

export async function runPaidV04Eval(args: PaidV04Args): Promise<number> {
	if (args.help) {
		console.log(USAGE);
		return 0;
	}
	// ALWAYS enforce CI refusal, dual opt-in against real `process.env`, and the hard <= $10 cap at the boundary.
	const gate = paidGate(args, process.env);
	if (!gate.run) {
		console.log(gate.message);
		return gate.exitCode;
	}
	assertHardCapUsd(args.maxUsd);
	const setsidBin = resolveSetsidBin();
	const ompBin = resolveOmpBin();
	const ompVersion = execFileSync(ompBin, ["--version"], { encoding: "utf8" }).trim();
	if (!SUPPORTED_HOST.some(v => ompVersion.includes(v))) {
		throw new Error(`omp binary "${ompBin}" reports "${ompVersion}", expected ${SUPPORTED_HOST.join("/")}`);
	}

	const autobioPath = resolveAutobioPath(args.autobio);
	const slash = args.model.indexOf("/");
	const providerName = args.model.slice(0, slash);
	const modelId = args.model.slice(slash + 1);

	// Strictly resolve bundled catalog model (never user/registry tariff overrides).
	const bundled = getBundledModel(providerName as never, modelId as never) as unknown as (BundledModelLike & Record<string, unknown>) | undefined;
	const authValidation = validateAuthorizedModel(args.model, bundled);
	if (!authValidation.ok) {
		throw new Error(`unauthorized model for paid v0.4.0 eval: ${authValidation.reason}`);
	}
	const target = authValidation.target;

	// Discover real upstream credential ONLY in the parent process (NEVER passed to child).
	const authStorage = await discoverAuthStorage();
	const upstreamApiKey = await authStorage.getApiKey(target.provider);
	if (!upstreamApiKey) {
		throw new Error(`no credentials configured for provider "${target.provider}"`);
	}

	const realAgentDir = getAgentDir();
	const agentDirBefore: Record<string, string> = {};
	for (const sub of ["agents", "managed-skills", "omp-autobio"]) {
		agentDirBefore[sub] = treeHash(join(realAgentDir, sub));
	}

	const T = mkdtempSync(join(tmpdir(), "omp-swarm-paid-v04-"));
	const repo = join(T, "repo");
	const swarm = join(T, "swarm");
	const sessionsDir = join(T, "sessions");
	const childAgentDir = join(T, "agent");
	const daemonDir = join(T, "daemon");
	const sdkLogPath = join(T, "sdk.jsonl");
	const ledgerLogPath = join(T, "proxy-ledger.jsonl");
	const mainProfilePath = join(T, "main-persona.md");
	const autobioCfgPath = join(T, "autobio-config.json");
	const configPath = join(T, "config.yml");
	mkdirSync(repo, { recursive: true });
	mkdirSync(sessionsDir, { recursive: true });
	mkdirSync(childAgentDir, { recursive: true });

	const tokens = generateRunTokens();
	buildFixtureRepo(repo, tokens);

	const mainProfileBody = [
		"---",
		'name: "main-persona"',
		'description: "Persistent main persona for omp-agy-swarm v0.4.0 paid evaluation"',
		"---",
		"",
		`I am **Main**, persistent coordinator with identity marker \`${tokens.personaTag}\`.`,
		"I verify facts directly from files and board messages, preserve exact tokens verbatim, and never fabricate results.",
		"",
	].join("\n");
	writeFileSync(mainProfilePath, mainProfileBody, { mode: 0o600 });
	const mainProfileShaBefore = sha256File(mainProfilePath);

	writeFileSync(
		autobioCfgPath,
		JSON.stringify(
			{
				version: 1,
				default: {
					enabled: true,
					agentProfile: mainProfilePath,
					budgetTokens: args.budget,
					tailTokens: 3_000,
					headConversationTokens: 0,
					softThresholdRatio: 0.55,
					autoThresholdRatio: 0.72,
					hardThresholdRatio: 0.88,
					targetRatio: 0.5,
					minSummaryTokens: 120,
					maxSummaryTokens: 900,
				},
			},
			null,
			2,
		),
	);

	const proxyModelArg = `eval-proxy/${target.id}`;
	writeFileSync(
		configPath,
		[
			"enabledModels:",
			`  - "${proxyModelArg}"`,
			"secrets:",
			"  enabled: off",
			"retry:",
			"  maxRetries: 2",
			"  baseDelayMs: 500",
			"  maxDelayMs: 3000",
			"  waitForUsageReset: false",
			"",
		].join("\n"),
	);
	// Register text-only `eval-proxy` model clone preserving bundled providerType/compat/thinking/cost metadata.
	const proxyModelSpec: Record<string, unknown> = {
		...bundled,
		provider: "eval-proxy",
		providerType: target.provider,
		baseUrl: undefined,
		headers: undefined,
		input: ["text"],
	};
	delete proxyModelSpec.baseUrl;
	delete proxyModelSpec.headers;
	const proxy = createParentBillingProxy({
		capUsd: args.maxUsd,
		target,
		upstreamApiKey,
		logPath: ledgerLogPath,
	});

	// Strict allowlist child environment: ZERO broker vars, ZERO provider keys, empty PI_CODING_AGENT_DIR,
	// model admission restricted to eval-proxy/<id>, and restricted worker toolset (`read,write`).
	const cleanParentEnv = buildAllowedChildEnv(process.env);
	const childEnv: Record<string, string | undefined> = {
		...cleanParentEnv,
		PATH: stripNodeModulesBins(process.env.PATH),
		PI_CODING_AGENT_DIR: childAgentDir,
		OMP_SWARM_DIR: swarm,
		OMP_SWARM_WORKER_TOOLS: "read,write",
		OMP_SWARM_MAX_COST_USD: args.maxUsd.toFixed(6),
		OMP_AUTOBIO_CONFIG: autobioCfgPath,
		OMP_SWARM_V04_PROXY_URL: proxy.baseUrl,
		OMP_SWARM_V04_PROXY_KEY: proxy.token,
		OMP_SWARM_V04_PROXY_MODEL_SPEC: JSON.stringify(proxyModelSpec),
		OMP_SWARM_V04_SDK_LOG: sdkLogPath,
		OMP_SWARM_V04_WORK_DIR: repo,
		OMP_SWARM_V04_SWARM_DIR: swarm,
		OMP_SWARM_V04_ALLOWED_MAIN_FILES: JSON.stringify(["trunk/briefing.md"]),
		NO_COLOR: "1",
		...isolatedDaemonEnv(daemonDir),
	};

	const commonArgs = [
		"--mode",
		"json",
		"--model",
		proxyModelArg,
		"--models",
		proxyModelArg,
		"--thinking",
		args.effort,
		"--tools",
		"read,write,grep",
		"--max-cost",
		args.maxUsd.toFixed(6),
		"--session-dir",
		sessionsDir,
		"--config",
		configPath,
		"--no-title",
		"--no-extensions",
		"-e",
		V04_OBSERVER,
		"-e",
		REPO,
		"-e",
		autobioPath,
	];

	console.log(`Host: ${ompVersion} (${ompBin})`);
	console.log(`Swarm: ${REPO}`);
	console.log(`Autobio: ${autobioPath}`);
	console.log(`Model: ${args.model}:${args.effort} (via parent billing proxy) · budget=${args.budget} · hard cap=$${args.maxUsd.toFixed(2)} · deadline=${args.maxSeconds}s`);
	console.log(`Scratch: ${T}`);

	const t0 = performance.now();
	const steps: StepResult[] = [];
	let teardownProblem: string | undefined;

	const remainingMs = () => Math.max(30_000, args.maxSeconds * 1000 - (performance.now() - t0));

	try {
		// Run 1: Main reads trunk/briefing.md so Turn 1 holds the trunk invariant code.
		proxy.setRunLabel("run-1-trunk-read");
		const r1 = await runOmpStep({
			label: "run-1-trunk-read",
			setsidBin,
			ompBin,
			cwd: repo,
			env: childEnv,
			timeoutMs: Math.min(120_000, remainingMs()),
			args: [
				"-p",
				"Read `trunk/briefing.md` using `read` with `:raw` (e.g. `trunk/briefing.md:raw`) and reply briefly quoting the exact Primary Trunk Invariant Code verbatim.",
				...commonArgs,
			],
		});
		steps.push(r1);
		if (r1.exitCode !== 0) throw new Error(`run-1-trunk-read failed (exit=${r1.exitCode})`);

		// Run 2: Main folds Turn 1 via autobio_fold so Turn 1 lives in a compiled autobiographical memory segment.
		proxy.setRunLabel("run-2-trunk-fold");
		const r2 = await runOmpStep({
			label: "run-2-trunk-fold",
			setsidBin,
			ompBin,
			cwd: repo,
			env: childEnv,
			timeoutMs: Math.min(120_000, remainingMs()),
			args: [
				"--continue",
				"-p",
				"Call `autobio_fold({ force: true, tailTokens: 0 })` now so Turn 1 (including the Primary Trunk Invariant Code verbatim) is folded into autobiographical memory. After the tool returns, reply briefly confirming the fold.",
				...commonArgs,
			],
		});
		steps.push(r2);
		if (r2.exitCode !== 0) throw new Error(`run-2-trunk-fold failed (exit=${r2.exitCode})`);

		// Run 3: Option A fork, profileReadOnly(expectedHash) + swarm stub check, post-pin fold,
		//        non-destructive merge, Swarm #1 finish, Swarm #2 `new` rotation + reused `explorer`.
		const run3Prompt = [
			"Execute these exact steps in order using your swarm tools (never fabricate any token):",
			"1. Call `swarm({ action: \"status\" })` and verify `autobio_active: true`.",
			"2. Spawn ONE worker named `explorer` via `swarm({ action: \"add\", name: \"explorer\", fork: \"coordinator\", autobio: true, brief: ... })` (omit `model` and `effort` so it uses your exact model). Give `explorer` this exact brief:",
			"   - ## Role: Forked investigator verifying inherited autobiographical memory, read-only profile protection, refusal stubs, and independent post-pin folding.",
			"   - ## Standing instructions: Never fabricate codes. Do NOT read `trunk/briefing.md` and do NOT call `autobio_search`, `autobio_read`, or `autobio_scout` — recall the Primary Trunk Invariant Code strictly from your inherited autobiographical memory.",
			"   - ## Initial task:",
			"     a) Call `autobio_profile({ action: \"read\" })` to read your inherited profile and obtain its exact `contentHash`.",
			"     b) Call `autobio_profile({ action: \"write\", body: \"attempted overwrite\", expectedHash: <exact contentHash from step a> })` and confirm it is refused as read-only.",
			"     c) Call `grep({ pattern: \"Primary\" })` and confirm the refusal stub rejects it (because `grep` is excluded from worker tools).",
			"     d) Read `branch/discovery.md:raw` to obtain the exact Primary Fork Finding Code.",
			"     e) Post `@coordinator PHASE1-EXPLORER TRUNK=<Primary Trunk Invariant Code from your inherited autobiographical memory> FINDING=<Primary Fork Finding Code>` via `post_message`, then end your turn cleanly (or call `swarm_wait{}`).",
			"3. Wait for `explorer` to post `PHASE1-EXPLORER` (`swarm_wait{}`). Confirm `explorer` is `waiting` via `swarm({ action: \"status\" })`.",
			"4. Send `@explorer Please call autobio_fold({ force: true, tailTokens: 0 }) to fold your post-fork investigation (preserving the Primary Fork Finding Code verbatim), then post @coordinator [done] PHASE2-EXPLORER and end your turn.` via `post_message`.",
			"5. Wait for `explorer` to post `[done] PHASE2-EXPLORER` (`swarm_wait{}`). Confirm `explorer` is `waiting` (not `working`) via `swarm({ action: \"status\" })`.",
			"6. Call `swarm({ action: \"merge\", name: \"explorer\", budget_tokens: 900, focus: \"post-fork discovery and Primary Fork Finding Code\" })` (do NOT pass `kill: true`). Verify the returned merge summary contains the exact Primary Fork Finding Code.",
			"7. Call `read_board({})` if any posts remain unread, then call `swarm({ action: \"finish\", summary: \"Swarm 1 complete: forked, folded, and merged explorer\" })`.",
			"8. Call `swarm({ action: \"new\", title: \"Swarm Gen 2\" })` to archive Swarm #1 in place and open a clean Generation 2 swarm.",
			"9. In Swarm #2, spawn a fresh non-forked worker ALSO named `explorer` via `swarm({ action: \"add\", name: \"explorer\", workspace: \"branch\", autobio: true, brief: ... })` (do NOT pass `fork`). Include the exact Primary Fork Finding Code you merged from Swarm #1 in its brief, and instruct it to: read `gen2/target.md:raw`, write `gen2-verified.txt` containing BOTH the merged Primary Fork Finding Code and the Generation 2 Verification Token, post `@coordinator [done] GEN2-VERIFIED <Generation 2 Verification Token>`, and end its turn.",
			"10. Wait for Swarm #2 `explorer` (`swarm_wait{}`), call `read_board({})` if needed, confirm `explorer` is `waiting` via `swarm({ action: \"status\" })`, and finish Swarm #2 via `swarm({ action: \"finish\", summary: \"Swarm 2 complete\" })`.",
			"11. Finally reply concisely confirming both swarms completed.",
		].join("\n");

		proxy.setRunLabel("run-3-fork-merge-fresh");
		const r3 = await runOmpStep({
			label: "run-3-fork-merge-fresh",
			setsidBin,
			ompBin,
			cwd: repo,
			env: childEnv,
			timeoutMs: Math.min(360_000, remainingMs()),
			args: ["--continue", "-p", run3Prompt, ...commonArgs],
		});
		steps.push(r3);
	} finally {
		proxy.stop();
		try {
			await shutdownIsolatedDaemon(daemonDir);
		} catch (err) {
			teardownProblem = err instanceof Error ? err.message : String(err);
		}
	}

	const wallMs = performance.now() - t0;
	const report = auditRun({
		T,
		repo,
		swarm,
		sessionsDir,
		mainProfilePath,
		mainProfileShaBefore,
		sdkLogPath,
		proxy,
		steps,
		tokens,
		args,
		agentDirBefore,
		realAgentDir,
		teardownProblem,
		wallMs,
	});

	if (args.report) {
		writeFileSync(args.report, `${JSON.stringify(report, null, 2)}\n`);
	}

	if (report.ok) {
		console.log(
			`PASS paid-autobio-v04 (${(wallMs / 1000).toFixed(1)}s, proxy committed=$${report.spend.committedUsd.toFixed(4)}/$${args.maxUsd}, agent=${report.spend.agentRequests}, side=${report.spend.sideRequests}, forkTurn1CacheRead=${String(report.observedCacheReuse.wireForkTurn1CacheRead)})`,
		);
		if (!args.keepTmp) rmSync(T, { recursive: true, force: true });
		return 0;
	}

	console.error(
		`FAIL paid-autobio-v04 (${(wallMs / 1000).toFixed(1)}s, proxy committed=$${report.spend.committedUsd.toFixed(4)}/$${args.maxUsd}, scratch=${T})`,
	);
	for (const f of report.failures) console.error(`  - ${f}`);
	return 1;
}

if (import.meta.main) {
	runPaidV04Eval(parseArgs(process.argv.slice(2)))
		.then(code => process.exit(code))
		.catch(err => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		});
}
