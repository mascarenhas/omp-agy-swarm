// Read-only SDK/merge observer + `eval-proxy` provider registration for `test/e2e/paid-autobio-v04.ts`.
//
// Security boundary:
//   - Real upstream credentials NEVER enter the child process (`PI_CODING_AGENT_DIR` is an empty
//     scratch directory and provider API key env vars are stripped).
//   - This extension registers provider `eval-proxy` pointing ONLY at the parent process's local
//     HTTP billing proxy (`OMP_SWARM_V04_PROXY_URL`) using a per-run dummy key (`OMP_SWARM_V04_PROXY_KEY`).
//   - All spend enforcement, request-shape validation, worst-case reservation, upstream HTTPS dispatch
//     (`redirect: "error"`), strict ordered SSE/JSON finality parsing, and single-use settlement
//     execute exclusively inside the parent process.
//   - This extension also records read-only SDK `streamFn` snapshots (Main + `swarm~*` workers),
//     immediate pre/post `swarm{action:"merge"}` transcript & spend snapshots (before rotation
//     disposal appends `session_exit`), and enforces Main's fixture-file sandbox.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { AgentRegistry, AgentSession, type ExtensionAPI, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent";

export interface ModelPricing {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface AuthorizedTarget {
	key: string;
	provider: string;
	id: string;
	endpoint: string;
	contextWindow: number;
	maxTokens: number;
	maxTokensField?: "max_completion_tokens" | "max_tokens";
	cost: ModelPricing;
	upstreamHeaders?: Record<string, string>;
}

export interface ParsedUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface RequestShapeValidation {
	ok: boolean;
	reason?: string;
	parsed?: Record<string, unknown>;
	requestedMaxOut?: number;
}

export type SseState = "streaming" | "saw_finish" | "saw_done" | "invalid";

export interface FinalityResult {
	trustworthy: boolean;
	state: SseState;
	usage?: ParsedUsage;
	reason?: string;
}

const NON_TEXT_CONTENT_TYPES = new Set([
	"image_url",
	"image",
	"input_audio",
	"audio",
	"file",
	"input_file",
	"video",
	"video_url",
]);

function asFiniteNonNeg(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function firstPositiveNumber(values: readonly unknown[]): number {
	for (const v of values) {
		if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
	}
	return 0;
}

/**
 * Strict OpenAI-compatible usage extractor matching `omp 19.4.2` (`pi-ai/src/providers/openai-shared.ts`
 * + `openai-completions.ts`), failing closed (`undefined`) on any malformed or incongruent counters.
 */
export function extractOpenAiUsage(obj: unknown): ParsedUsage | undefined {
	if (!obj || typeof obj !== "object") return undefined;
	const usage = (obj as { usage?: unknown }).usage;
	if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
	const u = usage as Record<string, unknown>;
	const totalIn = asFiniteNonNeg(u.prompt_tokens) ?? asFiniteNonNeg(u.input_tokens);
	const out = asFiniteNonNeg(u.completion_tokens) ?? asFiniteNonNeg(u.output_tokens);
	if (totalIn === undefined || out === undefined) return undefined;
	const details =
		u.prompt_tokens_details && typeof u.prompt_tokens_details === "object" && !Array.isArray(u.prompt_tokens_details)
			? (u.prompt_tokens_details as Record<string, unknown>)
			: undefined;

	const rawCacheFields: readonly unknown[] = [
		u.cached_tokens,
		u.prompt_cache_hit_tokens,
		details?.cached_tokens,
		u.cachedContentTokenCount,
	];
	for (const v of rawCacheFields) {
		if (v !== undefined && v !== null && asFiniteNonNeg(v) === undefined) return undefined;
	}
	const positiveCacheReads = rawCacheFields.filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
	if (positiveCacheReads.length > 1 && new Set(positiveCacheReads).size > 1) return undefined;
	const cacheRead = firstPositiveNumber(rawCacheFields);

	const rawCacheWrite = u.cache_creation_input_tokens ?? details?.cache_write_tokens;
	if (rawCacheWrite !== undefined && rawCacheWrite !== null && asFiniteNonNeg(rawCacheWrite) === undefined) return undefined;
	const cacheWrite = asFiniteNonNeg(rawCacheWrite) ?? 0;

	if (u.prompt_cache_miss_tokens !== undefined && u.prompt_cache_miss_tokens !== null && asFiniteNonNeg(u.prompt_cache_miss_tokens) === undefined) {
		return undefined;
	}
	const dsMiss = asFiniteNonNeg(u.prompt_cache_miss_tokens);
	const dsHit = asFiniteNonNeg(u.prompt_cache_hit_tokens);
	if (dsMiss !== undefined && dsHit !== undefined && dsHit + dsMiss !== totalIn) return undefined;

	const uncachedIn = dsMiss !== undefined ? dsMiss : totalIn - cacheRead - cacheWrite;
	if (!Number.isFinite(uncachedIn) || uncachedIn < 0) return undefined;
	if (uncachedIn + cacheRead + cacheWrite !== totalIn) return undefined;
	return { input: uncachedIn, output: out, cacheRead, cacheWrite };
}

export function computeUsd(usage: ParsedUsage, cost: ModelPricing): number {
	return (
		(usage.input * cost.input +
			usage.output * cost.output +
			usage.cacheRead * cost.cacheRead +
			usage.cacheWrite * cost.cacheWrite) /
		1_000_000
	);
}

/**
 * Validates that an OpenAI chat-completions request body stays strictly inside the proven
 * single-choice, text-only, authorized-model cost bound before upstream dispatch.
 */
export function validateProxyRequestShape(rawBody: string, target: AuthorizedTarget): RequestShapeValidation {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		return { ok: false, reason: "request body is not valid JSON" };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, reason: "request body must be a JSON object" };
	}
	const body = parsed as Record<string, unknown>;
	if (body.model !== target.id) {
		return { ok: false, reason: `unauthorized model "${String(body.model ?? "")}" (expected "${target.id}")` };
	}
	if (body.n !== undefined && body.n !== 1) {
		return { ok: false, reason: `multi-choice completion n=${JSON.stringify(body.n)} is forbidden (single choice only)` };
	}
	if (body.service_tier !== undefined && body.service_tier !== null && body.service_tier !== "default" && body.service_tier !== "auto") {
		return { ok: false, reason: `non-default service_tier=${JSON.stringify(body.service_tier)} is forbidden` };
	}
	if (!Array.isArray(body.messages) || body.messages.length === 0) {
		return { ok: false, reason: "request must include a non-empty messages array" };
	}
	for (const msg of body.messages) {
		if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
			return { ok: false, reason: "each message must be an object" };
		}
		const content = (msg as { content?: unknown }).content;
		if (content === undefined || content === null || typeof content === "string") continue;
		if (!Array.isArray(content)) {
			return { ok: false, reason: "message content must be text string or text-only content part array" };
		}
		for (const part of content) {
			if (!part || typeof part !== "object" || Array.isArray(part)) {
				return { ok: false, reason: "invalid message content part" };
			}
			const p = part as Record<string, unknown>;
			if (p.type !== "text" || typeof p.text !== "string") {
				return { ok: false, reason: `non-text content part "${String(p.type ?? "")}" is forbidden (text-only bound)` };
			}
			for (const k of Object.keys(p)) {
				if (NON_TEXT_CONTENT_TYPES.has(k)) {
					return { ok: false, reason: `non-text media key "${k}" is forbidden` };
				}
			}
		}
	}
	const maxCompletion = body.max_completion_tokens;
	const maxTokens = body.max_tokens;
	const hasMaxCompletion = maxCompletion !== undefined && maxCompletion !== null;
	const hasMaxTokens = maxTokens !== undefined && maxTokens !== null;
	if (hasMaxCompletion && hasMaxTokens) {
		return { ok: false, reason: "ambiguous request specifies both max_completion_tokens and max_tokens" };
	}
	if (hasMaxCompletion && (typeof maxCompletion !== "number" || !Number.isInteger(maxCompletion) || maxCompletion <= 0)) {
		return { ok: false, reason: `invalid max_completion_tokens=${JSON.stringify(maxCompletion)}` };
	}
	if (hasMaxTokens && (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens <= 0)) {
		return { ok: false, reason: `invalid max_tokens=${JSON.stringify(maxTokens)}` };
	}
	let requestedMaxOut: number | undefined;
	if (target.maxTokensField === "max_completion_tokens") {
		if (hasMaxTokens) {
			return { ok: false, reason: `max_tokens is unsupported for target maxTokensField="max_completion_tokens"` };
		}
		if (hasMaxCompletion) requestedMaxOut = maxCompletion as number;
	} else if (target.maxTokensField === "max_tokens") {
		if (hasMaxCompletion) {
			return { ok: false, reason: `max_completion_tokens is unsupported for target maxTokensField="max_tokens"` };
		}
		if (hasMaxTokens) requestedMaxOut = maxTokens as number;
	} else {
		// Without a pinned maxTokensField we cannot prove the provider honors an optional field;
		// validate bounds if present, and reserve full target.maxTokens (requestedMaxOut = undefined).
		const single = hasMaxCompletion ? (maxCompletion as number) : hasMaxTokens ? (maxTokens as number) : undefined;
		if (single !== undefined && single > target.maxTokens) {
			return { ok: false, reason: `requested output limit ${single} exceeds model maxTokens ${target.maxTokens}` };
		}
		return { ok: true, parsed: body, requestedMaxOut: undefined };
	}
	if (requestedMaxOut !== undefined && requestedMaxOut > target.maxTokens) {
		return { ok: false, reason: `requested output limit ${requestedMaxOut} exceeds model maxTokens ${target.maxTokens}` };
	}
	return { ok: true, parsed: body, requestedMaxOut };
}

/**
 * Mathematical worst-case USD reservation for a validated single-choice text-only request:
 * - Every UTF-8 token is >= 1 byte, so `Buffer.byteLength(rawBody, "utf8") + 1024` upper-bounds all
 *   input tokens (messages + system + tools + chat-template framing), priced at the highest input rate.
 * - Output tokens are bounded by the explicitly requested output cap if present (and enforced on the
 *   wire by the same field the upstream honors), otherwise full `target.maxTokens`.
 */
export function computeWorstCaseReservationUsd(rawBody: string, target: AuthorizedTarget, requestedMaxOut?: number): number {
	const rawBytes = Buffer.byteLength(rawBody, "utf8");
	const worstInputTokens = Math.min(target.contextWindow, rawBytes + 1_024);
	const worstOutputTokens =
		requestedMaxOut !== undefined && requestedMaxOut > 0 && requestedMaxOut <= target.maxTokens
			? requestedMaxOut
			: target.maxTokens;
	const worstInputRate = Math.max(target.cost.input, target.cost.cacheWrite, target.cost.cacheRead);
	return (worstInputTokens * worstInputRate + worstOutputTokens * target.cost.output) / 1_000_000;
}

/**
 * Strict ordered SSE state machine for single-choice (`n === 1`) OpenAI chat-completions streams:
 *   streaming -> saw_finish -> saw_done  (or -> invalid on ANY ambiguity/error)
 *
 * Rejects:
 *   - malformed JSON frames or `obj.error` frames;
 *   - choice index !== 0 (multi-choice);
 *   - usage before `finish_reason`, or usage after `[DONE]`;
 *   - `[DONE]` arriving before choice 0 has finished;
 *   - data frames arriving after `[DONE]`;
 *   - malformed/incongruent `obj.usage` on a qualifying finish/trailer frame;
 *   - premature stream EOF before `[DONE]`.
 */
export function createOpenAiSseFinalityTracker(): {
	consumeData(data: string): void;
	finish(): FinalityResult;
} {
	let state: SseState = "streaming";
	let invalidReason: string | undefined;
	let sawChoice0 = false;
	let finishedChoice0 = false;
	let finalUsage: ParsedUsage | undefined;

	const fail = (reason: string): void => {
		state = "invalid";
		if (!invalidReason) invalidReason = reason;
		finalUsage = undefined;
	};

	const consumeData = (data: string): void => {
		const trimmed = data.trim();
		if (!trimmed) return;
		if (state === "invalid") return;
		if (state === "saw_done") {
			fail("unexpected SSE frame after [DONE]");
			return;
		}
		if (trimmed === "[DONE]") {
			if (state !== "saw_finish" || !finishedChoice0) {
				fail("[DONE] arrived before choice 0 finished");
				return;
			}
			state = "saw_done";
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			fail("malformed JSON SSE frame");
			return;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			fail("SSE frame is not a JSON object");
			return;
		}
		const obj = parsed as Record<string, unknown>;
		if (obj.error !== undefined && obj.error !== null) {
			fail("SSE frame reported provider error");
			return;
		}
		if (obj.choices !== undefined && !Array.isArray(obj.choices)) {
			fail("SSE frame has non-array choices");
			return;
		}
		const choices = Array.isArray(obj.choices) ? obj.choices : undefined;
		let frameFinishedNow = false;
		if (choices && choices.length > 0) {
			if (state === "saw_finish" || finishedChoice0) {
				fail("unexpected non-empty choice frame arrived after finish_reason");
				return;
			}
			for (const c of choices) {
				if (!c || typeof c !== "object" || Array.isArray(c)) {
					fail("SSE choice element is not an object");
					return;
				}
				const ch = c as { index?: unknown; finish_reason?: unknown };
				const idx = ch.index === undefined ? 0 : ch.index;
				if (idx !== 0) {
					fail(`unexpected choice index ${JSON.stringify(idx)} (single choice only)`);
					return;
				}
				sawChoice0 = true;
				if (typeof ch.finish_reason === "string" && ch.finish_reason.length > 0) {
					finishedChoice0 = true;
					frameFinishedNow = true;
					state = "saw_finish";
				}
			}
		}

		const hasExplicitUsage = obj.usage !== undefined && obj.usage !== null;
		if (hasExplicitUsage) {
			const isTerminalFinishFrame = frameFinishedNow && finishedChoice0;
			const isPostFinishTrailer = state === "saw_finish" && finishedChoice0 && Array.isArray(obj.choices) && obj.choices.length === 0;
			if (!isTerminalFinishFrame && !isPostFinishTrailer) {
				// Pre-finish interim usage does not settle; ignore only if still streaming, else fail.
				if (state !== "streaming") {
					fail("usage arrived on non-trailer frame after finish");
				}
				return;
			}
			const u = extractOpenAiUsage(obj);
			if (!u) {
				fail("terminal/trailer usage object failed strict counter validation");
				return;
			}
			if (
				finalUsage &&
				(u.input !== finalUsage.input ||
					u.output !== finalUsage.output ||
					u.cacheRead !== finalUsage.cacheRead ||
					u.cacheWrite !== finalUsage.cacheWrite)
			) {
				fail("conflicting usage trailers arrived in SSE stream");
				return;
			}
			finalUsage = u;
		}
	};

	const finish = (): FinalityResult => {
		if (state === "invalid") {
			return { trustworthy: false, state, reason: invalidReason ?? "invalid SSE stream" };
		}
		if (state !== "saw_done" || !sawChoice0 || !finishedChoice0) {
			return { trustworthy: false, state, reason: `incomplete SSE stream (state=${state}, finished=${finishedChoice0})` };
		}
		if (!finalUsage) {
			return { trustworthy: false, state, reason: "completed SSE stream lacked trustworthy final usage" };
		}
		return { trustworthy: true, state, usage: finalUsage };
	};

	return { consumeData, finish };
}

export function parseTerminalOpenAiStreamUsage(sseText: string): FinalityResult {
	const tracker = createOpenAiSseFinalityTracker();
	for (const rawLine of sseText.split(/\r?\n/)) {
		if (!rawLine.startsWith("data:")) continue;
		tracker.consumeData(rawLine.slice(5));
	}
	return tracker.finish();
}

export function parseTerminalOpenAiJsonUsage(jsonText: string): FinalityResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(jsonText);
	} catch {
		return { trustworthy: false, state: "invalid", reason: "malformed JSON response" };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { trustworthy: false, state: "invalid", reason: "response body is not a JSON object" };
	}
	const obj = parsed as Record<string, unknown>;
	if (obj.error !== undefined && obj.error !== null) {
		return { trustworthy: false, state: "invalid", reason: "response reported provider error" };
	}
	const choices = obj.choices;
	if (!Array.isArray(choices) || choices.length !== 1) {
		return { trustworthy: false, state: "invalid", reason: `expected single choice, got ${Array.isArray(choices) ? choices.length : typeof choices}` };
	}
	const c0 = choices[0] as { index?: unknown; finish_reason?: unknown } | undefined;
	const idx0 = c0?.index === undefined ? 0 : c0.index;
	if (idx0 !== 0) {
		return { trustworthy: false, state: "invalid", reason: `unexpected choice index ${JSON.stringify(idx0)} (expected 0)` };
	}
	if (!c0 || typeof c0.finish_reason !== "string" || !c0.finish_reason.length) {
		return { trustworthy: false, state: "invalid", reason: "choice 0 lacked finish_reason" };
	}
	const usage = extractOpenAiUsage(obj);
	if (!usage) {
		return { trustworthy: false, state: "invalid", reason: "usage object failed strict counter validation" };
	}
	return { trustworthy: true, state: "saw_done", usage };
}

// ───────────────────────────────────────── Main-Session Observer & Proxy Provider ─────────────────────────────────────────

function sha16(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function messageTextOf(msg: unknown): string {
	if (!msg || typeof msg !== "object") return "";
	const c = (msg as { content?: unknown }).content;
	if (typeof c === "string") return c;
	if (Array.isArray(c)) {
		return c
			.map(b => {
				if (!b || typeof b !== "object") return "";
				const r = b as { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown };
				if (typeof r.text === "string") return r.text;
				if (r.type === "toolCall") return `[toolCall ${String(r.name ?? "")} ${JSON.stringify(r.arguments ?? {})}]`;
				return "";
			})
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

function snapshotSwarmMember(swarmBaseDir: string, memberName: string): Record<string, unknown> {
	let activeDir = swarmBaseDir;
	const ptrPath = join(swarmBaseDir, "current.json");
	if (existsSync(ptrPath)) {
		try {
			const ptr = JSON.parse(readFileSync(ptrPath, "utf8")) as { active?: string };
			if (typeof ptr.active === "string" && ptr.active) activeDir = join(swarmBaseDir, ptr.active);
		} catch {}
	}
	const membersPath = join(activeDir, "members.json");
	const metricsPath = join(activeDir, "metrics.json");
	let sessionFile: string | undefined;
	let memberTokens: number | undefined;
	let memberCost: number | undefined;
	let killed: boolean | undefined;
	if (existsSync(membersPath)) {
		try {
			const roster = JSON.parse(readFileSync(membersPath, "utf8")) as {
				members?: Record<string, { session_file?: string; killed?: boolean }>;
			};
			const m = roster.members?.[memberName];
			sessionFile = m?.session_file;
			killed = m?.killed;
		} catch {}
	}
	if (existsSync(metricsPath)) {
		try {
			const met = JSON.parse(readFileSync(metricsPath, "utf8")) as {
				members?: Record<string, { tokens?: number; cost?: number }>;
			};
			const m = met.members?.[memberName];
			memberTokens = typeof m?.tokens === "number" ? m.tokens : undefined;
			memberCost = typeof m?.cost === "number" ? m.cost : undefined;
		} catch {}
	}
	let branchLen = 0;
	let leafId: string | null = null;
	let autobioStateCount = 0;
	if (sessionFile) {
		const full = join(activeDir, "sessions", sessionFile);
		if (existsSync(full)) {
			const lines = readFileSync(full, "utf8").split("\n").filter(Boolean);
			branchLen = lines.length;
			for (const l of lines) {
				try {
					const e = JSON.parse(l) as { id?: string; type?: string; customType?: string };
					if (typeof e.id === "string") leafId = e.id;
					if (e.type === "custom" && e.customType === "omp-autobio:state") autobioStateCount++;
				} catch {}
			}
		}
	}
	return { activeDir, sessionFile: sessionFile ?? null, branchLen, leafId, autobioStateCount, memberTokens: memberTokens ?? 0, memberCost: memberCost ?? 0, killed: killed ?? null };
}

function realOrResolved(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

function isAllowedRelativePath(rawPath: string, baseDir: string, allowedRelFiles: readonly string[], allowSkills: boolean): boolean {
	const cleaned = rawPath.replace(/(:raw)?(:\d+(?:[-+]\d+)?(?:,\d+(?:[-+]\d+)?)*|:-\d+)?$/, "");
	if (cleaned.startsWith("skill://")) {
		if (!allowSkills) return false;
		return cleaned === "skill://swarm" || cleaned === "skill://autobio" || cleaned.startsWith("skill://swarm/") || cleaned.startsWith("skill://autobio/");
	}
	if (/^[a-z]+:\/\//i.test(cleaned)) return false;
	const realBase = realOrResolved(baseDir);
	const target = isAbsolute(cleaned) ? realOrResolved(cleaned) : realOrResolved(resolve(realBase, cleaned));
	const rel = relative(realBase, target).replace(/\\/g, "/");
	if (rel.startsWith("..") || isAbsolute(rel)) return false;
	return allowedRelFiles.includes(rel);
}

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
	const realDir = realOrResolved(dirPath);
	const realTarget = realOrResolved(targetPath);
	const rel = relative(realDir, realTarget).replace(/\\/g, "/");
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export const SANDBOXED_TOOL_MARKER = Symbol("paid-v04-sandboxed-tool");

export function hasSandboxedReadWriteTools(tools: readonly { name: string }[]): boolean {
	for (const tool of tools) {
		if (tool.name !== "read" && tool.name !== "write") continue;
		if (!(tool as unknown as Record<symbol, unknown>)[SANDBOXED_TOOL_MARKER]) return false;
	}
	return true;
}

export function assertLiveWorkersSandboxed(
	refs: readonly { id: string; session: unknown }[],
	wrappedSessions: WeakSet<object>,
	isSessionActive: (session: object) => boolean,
	getTools: (session: object) => readonly { name: string }[],
): void {
	for (const ref of refs) {
		if (ref.id === MAIN_AGENT_ID || !ref.session || typeof ref.session !== "object") continue;
		if (!isSessionActive(ref.session)) continue;
		if (!wrappedSessions.has(ref.session)) {
			throw new Error(`paid-v04-observer fail-closed: worker "${ref.id}" started before observer wrapped its session`);
		}
		if (!hasSandboxedReadWriteTools(getTools(ref.session))) {
			throw new Error(`paid-v04-observer fail-closed: worker "${ref.id}" has unsandboxed read/write tools`);
		}
	}
}

export default function paidV04Observer(pi: ExtensionAPI): void {
	const proxyUrl = process.env.OMP_SWARM_V04_PROXY_URL?.trim();
	const proxyKey = process.env.OMP_SWARM_V04_PROXY_KEY?.trim();
	const rawModelSpec = process.env.OMP_SWARM_V04_PROXY_MODEL_SPEC?.trim();
	if (proxyUrl && proxyKey && rawModelSpec) {
		try {
			const modelSpec = JSON.parse(rawModelSpec) as Record<string, unknown>;
			const providerType = typeof modelSpec.providerType === "string" ? modelSpec.providerType : undefined;
			pi.registerProvider("eval-proxy", {
				...(providerType ? { providerType } : {}),
				baseUrl: proxyUrl,
				apiKey: proxyKey,
				api: "openai-completions",
				models: [modelSpec],
			} as unknown as Parameters<ExtensionAPI["registerProvider"]>[1]);
		} catch (err) {
			process.stderr.write(`paid-v04-observer: failed to register eval-proxy provider: ${err instanceof Error ? err.message : String(err)}\n`);
		}
	}

	const sdkLogPath = process.env.OMP_SWARM_V04_SDK_LOG?.trim();
	const runLabel = process.env.OMP_SWARM_V04_RUN_LABEL?.trim() || "run";
	const workDir = process.env.OMP_SWARM_V04_WORK_DIR?.trim();
	const swarmDir = process.env.OMP_SWARM_V04_SWARM_DIR?.trim();
	const allowedMainFiles: string[] = (() => {
		try {
			const parsed = JSON.parse(process.env.OMP_SWARM_V04_ALLOWED_MAIN_FILES ?? "[]");
			return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
		} catch {
			return [];
		}
	})();

	const wrappedSessions = new WeakSet<AgentSession>();
	let sdkSeq = 0;

	const writeSdk = (record: Record<string, unknown>): void => {
		if (!sdkLogPath) return;
		try {
			appendFileSync(sdkLogPath, `${JSON.stringify({ ts: new Date().toISOString(), runLabel, ...record })}\n`);
		} catch {}
	};

	const sandboxWorkerTools = (
		agentId: string,
		session: AgentSession,
		tools: AgentSession["state"]["tools"],
	): AgentSession["state"]["tools"] => {
		if (agentId === MAIN_AGENT_ID || !workDir) return tools;
		const workerCwd = realOrResolved(session.sessionManager.getCwd());
		const isSwarm1 = workerCwd === realOrResolved(workDir);
		const isSwarm2 = !!swarmDir && isPathInsideDir(workerCwd, join(swarmDir, "swarms", "2", "workspaces"));
		const allowedReads = isSwarm1 ? ["branch/discovery.md"] : isSwarm2 ? ["gen2/target.md"] : [];
		const allowedWrites = isSwarm2 ? ["gen2-verified.txt"] : [];
		return tools.map(tool => {
			if (tool.name !== "read" && tool.name !== "write") return tool;
			if ((tool as unknown as Record<symbol, unknown>)[SANDBOXED_TOOL_MARKER]) return tool;
			const origExecute = tool.execute.bind(tool);
			return Object.create(Object.getPrototypeOf(tool) as object | null, {
				...Object.getOwnPropertyDescriptors(tool),
				[SANDBOXED_TOOL_MARKER]: { value: true, enumerable: false },
				execute: {
					enumerable: true,
					configurable: true,
					value: async (toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => {
						const p = params && typeof params === "object" && typeof (params as { path?: unknown }).path === "string"
							? (params as { path: string }).path
							: "";
						if (tool.name === "read" && !isAllowedRelativePath(p, workerCwd, allowedReads, true)) {
							return {
								content: [{ type: "text" as const, text: JSON.stringify({ error: `sandbox blocked worker "${agentId}" read outside allowed fixtures: ${p}` }) }],
								details: { blocked: true },
								isError: true,
							};
						}
						if (tool.name === "write" && !isAllowedRelativePath(p, workerCwd, allowedWrites, false)) {
							return {
								content: [{ type: "text" as const, text: JSON.stringify({ error: `sandbox blocked worker "${agentId}" write outside allowed outputs: ${p}` }) }],
								details: { blocked: true },
								isError: true,
							};
						}
						return origExecute(toolCallId, params as never, signal, onUpdate as never, ctx as never);
					},
				},
			}) as AgentSession["state"]["tools"][number];
		});
	};

	const wrapSession = (agentId: string, session: AgentSession, trigger: string): void => {
		if (wrappedSessions.has(session)) return;
		if (agentId !== MAIN_AGENT_ID && workDir) {
			const alreadyActive = session.isStreaming || session.runStartedAt !== undefined;
			if (alreadyActive) {
				writeSdk({
					kind: "worker_wrap_failed_closed",
					seq: ++sdkSeq,
					agentId,
					sessionId: session.sessionId,
					trigger,
					reason: "worker session was already active before observer wrapped it",
				});
				void session.abort().catch(() => {});
				throw new Error(`paid-v04-observer fail-closed: worker "${agentId}" was already active before wrapping (trigger=${trigger})`);
			}
		}
		wrappedSessions.add(session);
		// Sandbox worker read/write tools synchronously BEFORE kickoff and across any subsequent setTools()
		// (including Option A alignAndVerifyOwnerPrefix!) without altering a single wire schema property.
		if (agentId !== MAIN_AGENT_ID && workDir) {
			const origSetTools = session.agent.setTools.bind(session.agent);
			session.agent.setTools = (nextTools => {
				origSetTools(sandboxWorkerTools(agentId, session, nextTools));
			}) as typeof session.agent.setTools;
			origSetTools(sandboxWorkerTools(agentId, session, session.agent.state.tools));
			const origPrompt = session.prompt.bind(session);
			session.prompt = (async (...args: Parameters<AgentSession["prompt"]>) => {
				if (!wrappedSessions.has(session) || !hasSandboxedReadWriteTools(session.agent.state.tools)) {
					throw new Error(`paid-v04-observer fail-closed: refused kickoff for unsandboxed worker "${agentId}"`);
				}
				return origPrompt(...args);
			}) as AgentSession["prompt"];
			writeSdk({
				kind: "worker_wrapped",
				seq: ++sdkSeq,
				agentId,
				sessionId: session.sessionId,
				trigger,
				beforeKickoff: true,
			});
		}
		const origStreamFn = session.agent.streamFn;
		session.agent.streamFn = (model, context, options) => {
			if (agentId !== MAIN_AGENT_ID && workDir && !hasSandboxedReadWriteTools(session.agent.state.tools)) {
				throw new Error(`paid-v04-observer fail-closed: worker "${agentId}" attempted dispatch without sandboxed read/write tools`);
			}
			if (proxyUrl && model.provider !== "eval-proxy") {
				throw new Error(`paid-v04-observer refused non-proxy model dispatch: ${model.provider}/${model.id}`);
			}
			const sysRaw = context.systemPrompt;
			const sysBlocks = Array.isArray(sysRaw) ? sysRaw.map(String) : sysRaw ? [String(sysRaw)] : [];
			const msgs = Array.isArray(context.messages) ? context.messages : [];
			const tools = Array.isArray(context.tools) ? context.tools : [];
			const systemPromptJson = JSON.stringify(sysBlocks);
			const toolsJson = JSON.stringify(tools);
			const messagesJson = JSON.stringify(msgs);
			const lastMsg = msgs.at(-1);
			const lastMessageText = messageTextOf(lastMsg);
			const pinIdx = msgs.findIndex(m => messageTextOf(m).includes("[swarm:fork-identity]"));
			const prePinMessagesJson = pinIdx >= 0 ? JSON.stringify(msgs.slice(0, pinIdx)) : null;
			const postPinAssistantCount =
				pinIdx >= 0
					? msgs.slice(pinIdx + 1).filter(m => m && typeof m === "object" && (m as { role?: unknown }).role === "assistant").length
					: 0;
			writeSdk({
				kind: "sdk_stream",
				seq: ++sdkSeq,
				agentId,
				sessionId: session.sessionId,
				promptCacheKey: session.agent.promptCacheKey ?? null,
				model: `${model.provider}/${model.id}`,
				systemDigest: sha16(systemPromptJson),
				toolsDigest: sha16(toolsJson),
				toolNames: tools.map(t => t.name),
				messageCount: msgs.length,
				lastMessageDigest: sha16(lastMessageText),
				lastMessagePreview: lastMessageText.slice(0, 240),
				prePinMessagesDigest: prePinMessagesJson !== null ? sha16(prePinMessagesJson) : null,
				postPinAssistantCount,
				isWorkerTurn1Kickoff: lastMessageText.includes("Begin work on your brief from coordinator"),
				systemPromptJson,
				messagesJson,
			});
			return origStreamFn(model, context, options);
		};
	};

	const scanRegistry = (trigger: string): void => {
		const reg = AgentRegistry.global();
		const mainRef = reg.get(MAIN_AGENT_ID);
		if (mainRef?.session instanceof AgentSession) wrapSession(MAIN_AGENT_ID, mainRef.session, trigger);
		for (const ref of reg.list()) {
			if (ref.session instanceof AgentSession) wrapSession(ref.id, ref.session, trigger);
		}
	};

	// Subscribe synchronously to ALL non-removal AgentRegistry events (`registered`, `status_changed`,
	// `metadata_changed`). Host 19.4.2 pre-registers workers with `session: null` and attaches the
	// session before `omp-adapter.ts:1543` emits `status_changed` ("idle") prior to kickoff.
	const unsubscribeRegistry = AgentRegistry.global().onChange(ev => {
		if (ev.type === "removed") return;
		if (ev.ref.session instanceof AgentSession) {
			wrapSession(ev.ref.id, ev.ref.session, `registry:${ev.type}`);
		}
	});
	scanRegistry("init");

	// Fail-closed pre-dispatch HTTP guard: if any worker session ever starts running without being
	// wrapped and sandboxed first, refuse outbound fetch BEFORE a single byte reaches the proxy.
	const origFetch = globalThis.fetch;
	const guardedFetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		if (workDir) {
			assertLiveWorkersSandboxed(
				AgentRegistry.global().list(),
				wrappedSessions,
				s => s instanceof AgentSession && (s.isStreaming || s.runStartedAt !== undefined),
				s => (s instanceof AgentSession ? s.agent.state.tools : []),
			);
		}
		return origFetch(input, init);
	}) as typeof fetch;
	if (proxyUrl) globalThis.fetch = guardedFetch;

	pi.on("session_start", () => {
		scanRegistry("session_start");
	});

	pi.on("before_agent_start", () => {
		scanRegistry("before_agent_start");
	});

	const pendingMergeCalls = new Map<string, string>();

	pi.on("tool_call", (event, ctx) => {
		scanRegistry("tool_call");
		const input = (event.input && typeof event.input === "object" ? event.input : {}) as Record<string, unknown>;
		if (ctx.agent.kind === "main" && swarmDir && event.toolName === "swarm" && input.action === "merge" && typeof input.name === "string") {
			pendingMergeCalls.set(event.toolCallId, input.name);
			writeSdk({
				kind: "merge_guard",
				phase: "before",
				toolCallId: event.toolCallId,
				target: input.name,
				...snapshotSwarmMember(swarmDir, input.name),
			});
		}
		if (ctx.agent.kind !== "main" || !workDir) return;
		if (event.toolName === "read") {
			const p = typeof input.path === "string" ? input.path : "";
			if (!isAllowedRelativePath(p, workDir, allowedMainFiles, true)) {
				return {
					block: true,
					reason: `sandbox blocked Main read outside allowed fixtures: ${p}`,
				};
			}
		}
		if (event.toolName === "write" || event.toolName === "grep") {
			return { block: true, reason: `sandbox blocked Main ${event.toolName} tool` };
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		scanRegistry("tool_execution_end");
		if (ctx.agent.kind === "main" && swarmDir && pendingMergeCalls.has(event.toolCallId)) {
			const target = pendingMergeCalls.get(event.toolCallId)!;
			pendingMergeCalls.delete(event.toolCallId);
			writeSdk({
				kind: "merge_guard",
				phase: "after",
				toolCallId: event.toolCallId,
				target,
				isError: event.isError,
				...snapshotSwarmMember(swarmDir, target),
			});
		}
	});

	pi.on("session_shutdown", () => {
		unsubscribeRegistry();
		if (globalThis.fetch === guardedFetch) globalThis.fetch = origFetch;
	});
}
