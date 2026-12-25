// The ONLY module with value imports from @oh-my-pi/pi-coding-agent and @oh-my-pi/pi-catalog.
// Every import is static: the compiled omp binary resolves @oh-my-pi/* only through static
// imports (H1). Restricted workers register in the host's process-global registry with CAS.

import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { getUpstreamPin } from "@oh-my-pi/pi-catalog/models";
import { clampThinkingLevelForModel, getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import {
	type AgentRef,
	AgentSession,
	AgentRegistry,
	createAgentSession,
	type CreateAgentSessionOptions,
	createSubagentSettings,
	type CustomTool,
	type ExtensionAPI,
	MAIN_AGENT_ID,
	SessionManager,
	type Settings,
	subagentLspWritethroughSettings,
	usageContextTokens,
	VERSION,
} from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "@oh-my-pi/pi-coding-agent/config/model-selector";
import { findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentLifecycleManager, type AgentLifecycleApi } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { CostGate, type CostCapRefusal } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, type SubagentLifecyclePayload } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { cfgTaskAgentModelOverrides, cfgTaskMaxEffort } from "@oh-my-pi/pi-coding-agent/task/settings";
import { TASK_SUBAGENT_EVENT_CHANNEL, type SubagentEventPayload } from "@oh-my-pi/pi-coding-agent/task/types";
import { cfgAsyncMaxJobs, cfgAsyncPrintWake } from "@oh-my-pi/pi-coding-agent/tools/settings";
import type { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import { parseFrontmatter } from "@oh-my-pi/pi-utils";
import { type ImageContent, type Model, type Tool, toolWireSchema, validateToolArguments } from "@oh-my-pi/pi-ai";
import { anthropicHostRunsTool } from "@oh-my-pi/pi-ai/providers/anthropic";
import { DEFAULT_SCOUT_EFFORT, isScoutEffort, MEMBER_TOOL_NAMES, raceTimeout, SCOUT_EFFORTS, TIMING } from "../env.ts";
import { readBoundedSessionHeaderMeta } from "../board/archive.ts";
import { isTaskRole } from "../board/roles.ts";
import { HubBridge } from "./hub-bridge.ts";
import { preferredAgentId } from "./member.ts";
import type { CoordinatorBinding } from "./coordinator.ts";
import { modelKey, WorkerAutobioError, WorkerStartupUnstopped } from "./ports.ts";
import { leasePrintWake } from "./print-wake.ts";
import type {
	AttachProfileOptions,
	CreateWorkerOptions,
	CustomWakeMessage,
	ImageAttachment,
	HostMessage,
	ModelInfo,
	RangeSummaryRequest,
	RangeSummaryResult,
	SessionFactory,
	RequestBill,
	RequestUsage,
	SpendRefusal,
	ThinkingCaps,
	UsageKind,
	TranscriptEntry,
	WakeSources,
	WorkerEvent,
	WorkerIdentity,
	WorkerSession,
} from "./ports.ts";

type PreparedExtension = NonNullable<CreateAgentSessionOptions["preloadedPreparedExtensions"]>[number];
type RegisteredToolDef = Parameters<ExtensionAPI["registerTool"]>[0];

const AUTOBIO_EXTENSION_NAME = "omp-autobio";
const AUTOBIO_CONFIG_ENTRY_TYPE = "omp-autobio:config";
const AUTOBIO_STATE_ENTRY_TYPE = "omp-autobio:state";
export const AUTOBIO_PIN_CUSTOM_TYPE = "autobio-pin";
export const SUMMARIZE_RANGE_EVENT = "omp-autobio:summarize-range";
const AUTOBIO_HEAD_MARKER = "# Autobiographical Context (omp-autobio)";
const AUTOBIO_FOLD_TOOL = "autobio_fold";
const AUTOBIO_TOOL_PREFIX = "autobio_";
const MATTERMOST_EXTENSION_NAME = "omp-mattermost";
const MATTERMOST_STATUS_TOOL = "mattermost_status";
const WORKER_MATTERMOST_HOOK = "<omp-mattermost>";
const AUTOBIO_PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const AUTOBIO_RESERVED_PROFILE_NAMES: Readonly<Record<string, true>> = { main: true, sub: true };
const MEMBER_TOOL_SET = new Set<string>(MEMBER_TOOL_NAMES);
const AUTOBIO_UNSUPPORTED_APIS: Readonly<Record<string, true>> = {
	"antigravity-acp": true,
	"cursor-agent": true,
	"gitlab-duo-agent": true,
	"devin-agent": true,
};
const AUTOBIO_UNSUPPORTED_PROVIDERS: Readonly<Record<string, true>> = {
	"antigravity-cli": true,
	cursor: true,
	"gitlab-duo-agent": true,
	devin: true,
};

/** Returns a user-facing refusal reason when `model` uses a server-side transport omp-autobio cannot fold. */
export function autobioTransportError(model: ModelInfo | undefined): string | undefined {
	if (!model) return undefined;
	const badApi = model.api !== undefined && Object.hasOwn(AUTOBIO_UNSUPPORTED_APIS, model.api);
	const badProvider = Object.hasOwn(AUTOBIO_UNSUPPORTED_PROVIDERS, model.provider);
	if (!badApi && !badProvider) return undefined;
	const apiSuffix = model.api ? ` (${model.api})` : "";
	return `autobio is not supported for ${model.provider}/${model.id}${apiSuffix}: that transport keeps server-side conversation state that omp-autobio cannot fold`;
}

interface PackageInfo {
	root: string;
	version?: string;
}

/** Whether an `omp-autobio` package version supports v0.2.0+ fork capabilities (`profileReadOnly`, `autobio-pin`, `summarize-range`). */
export function supportsAutobioForkFeatures(version: string | undefined): boolean {
	if (!version) return false;
	const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
	if (!m) return false;
	const major = Number(m[1]);
	const minor = Number(m[2]);
	return major > 0 || (major === 0 && minor >= 2);
}

/** Whether an `omp-autobio` package version supports v0.2.3+ `pauseNudgeMode` (`"nudge-only"` for orchestrated workers). */
export function supportsAutobioPauseNudge(version: string | undefined): boolean {
	if (!version) return false;
	const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
	if (!m) return false;
	const major = Number(m[1]);
	const minor = Number(m[2]);
	const patch = Number(m[3]);
	return major > 0 || minor > 2 || (minor === 2 && patch >= 3);
}

function findPackageInfo(entryPath: string, expectedName: string): PackageInfo | undefined {
	if (!entryPath || entryPath.startsWith("<")) return undefined;
	const candidates = [entryPath];
	try {
		const real = realpathSync(entryPath);
		if (real !== entryPath) candidates.push(real);
	} catch {}
	for (const candidate of candidates) {
		let dir = dirname(candidate);
		for (let depth = 0; depth < 4; depth++) {
			const pkgPath = join(dir, "package.json");
			if (existsSync(pkgPath)) {
				try {
					const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown; version?: unknown };
					if (pkg.name === expectedName) {
						return { root: dir, version: typeof pkg.version === "string" ? pkg.version : undefined };
					}
				} catch {}
				break;
			}
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	}
	return undefined;
}

export interface AutobioHostExtension {
	prepared: PreparedExtension;
	packageRoot: string;
	version?: string;
	/** True when `omp-autobio >= 0.2.0` is loaded and exposes `profileReadOnly` / pinned barriers / range summarization. */
	supportsForkFeatures: boolean;
	/** True when `omp-autobio >= 0.2.3` is loaded and accepts `pauseNudgeMode: "nudge-only"`. */
	supportsPauseNudge: boolean;
}

export interface MattermostHostExtension {
	prepared: PreparedExtension;
	packageRoot: string;
	version?: string;
}

export interface RegisteredToolRef {
	readonly extensionPath: string;
	readonly definition: { readonly name: string };
}

/**
 * Matches an active `omp-autobio` extension: requires BOTH a prepared module belonging to the
 * `omp-autobio` package AND an active `autobio_fold` tool owned by that same entrypoint in the
 * host runner. Rejects failed binds and unrelated extensions registering `autobio_fold`.
 */
export function matchAutobioExtension(
	preparedExtensions: readonly PreparedExtension[],
	registeredTools: readonly RegisteredToolRef[],
	hasSummarizeRangeListener?: boolean,
): AutobioHostExtension | undefined {
	const foldTools = registeredTools.filter(t => t.definition.name === AUTOBIO_FOLD_TOOL);
	if (!foldTools.length) return undefined;
	for (const prepared of preparedExtensions) {
		if (prepared.factory === null || prepared.error !== null) continue;
		const pkg = findPackageInfo(prepared.resolvedPath, AUTOBIO_EXTENSION_NAME);
		if (!pkg) continue;
		const ownsTool = foldTools.some(
			tool => sameRealPath(prepared.resolvedPath, tool.extensionPath) || sameRealPath(prepared.path, tool.extensionPath),
		);
		if (ownsTool) {
			const supportsForkFeatures =
				supportsAutobioForkFeatures(pkg.version) && (hasSummarizeRangeListener ?? true);
			const supportsPauseNudge = supportsAutobioPauseNudge(pkg.version);
			return { prepared, packageRoot: pkg.root, version: pkg.version, supportsForkFeatures, supportsPauseNudge };
		}
	}
	return undefined;
}

function findAutobioExtension(sid: string, events?: ExtensionAPI["events"]): AutobioHostExtension | undefined {
	const main = AgentRegistry.global().get(MAIN_AGENT_ID)?.session;
	if (!(main instanceof AgentSession) || main.sessionManager.getSessionId() !== sid) return undefined;
	const hasRangeListener = events ? events.hasListeners(SUMMARIZE_RANGE_EVENT) : undefined;
	return matchAutobioExtension(
		main.preparedExtensions ?? [],
		main.extensionRunner?.getAllRegisteredTools() ?? [],
		hasRangeListener,
	);
}

/**
 * Matches a loaded `omp-mattermost` extension: requires BOTH a prepared module belonging to the
 * `omp-mattermost` package AND a registered `mattermost_status` tool owned by that same entrypoint
 * in the host runner. Works even when Main itself has no Mattermost profile because `omp-mattermost`
 * registers its tools (`defaultInactive: true`) unconditionally on load.
 */
export function matchMattermostExtension(
	preparedExtensions: readonly PreparedExtension[],
	registeredTools: readonly RegisteredToolRef[],
): MattermostHostExtension | undefined {
	const statusTools = registeredTools.filter(t => t.definition.name === MATTERMOST_STATUS_TOOL);
	if (!statusTools.length) return undefined;
	for (const prepared of preparedExtensions) {
		if (prepared.factory === null || prepared.error !== null) continue;
		const pkg = findPackageInfo(prepared.resolvedPath, MATTERMOST_EXTENSION_NAME);
		if (!pkg) continue;
		const ownsTool = statusTools.some(
			tool => sameRealPath(prepared.resolvedPath, tool.extensionPath) || sameRealPath(prepared.path, tool.extensionPath),
		);
		if (ownsTool) {
			return { prepared, packageRoot: pkg.root, version: pkg.version };
		}
	}
	return undefined;
}

function findMattermostExtension(sid: string): MattermostHostExtension | undefined {
	const main = AgentRegistry.global().get(MAIN_AGENT_ID)?.session;
	if (!(main instanceof AgentSession) || main.sessionManager.getSessionId() !== sid) return undefined;
	return matchMattermostExtension(
		main.preparedExtensions ?? [],
		main.extensionRunner?.getAllRegisteredTools() ?? [],
	);
}

/** Whether `omp-autobio` is loaded and bound in the main session identified by `sid`. */
export function autobioAvailable(sid: string): boolean {
	return findAutobioExtension(sid) !== undefined;
}
/** Whether `omp-autobio` is currently active in the main session identified by `sid`. */
export function autobioActive(sid: string): boolean {
	if (!findAutobioExtension(sid)) return false;
	const main = AgentRegistry.global().get(MAIN_AGENT_ID)?.session;
	if (!(main instanceof AgentSession) || main.sessionManager.getSessionId() !== sid) return false;
	if (main.systemPrompt.some(b => b.includes(AUTOBIO_HEAD_MARKER))) return true;
	const cfg = effectiveAutobioConfig(main.sessionManager.getBranch() as readonly { type?: string; customType?: string; data?: unknown }[]);
	return cfg?.enabled === true;
}

/** Canonical path of the main session's currently bound `omp-autobio` profile, if any. */
export function autobioProfilePath(sid: string): string | undefined {
	if (!findAutobioExtension(sid)) return undefined;
	const main = AgentRegistry.global().get(MAIN_AGENT_ID)?.session;
	if (!(main instanceof AgentSession) || main.sessionManager.getSessionId() !== sid) return undefined;
	const cfg = effectiveAutobioConfig(main.sessionManager.getBranch() as readonly { type?: string; customType?: string; data?: unknown }[]);
	const rawPath =
		cfg?.agentProfile === null
			? undefined
			: cfg?.agentProfile?.path ?? extractProfileFromSystemPrompt(main.systemPrompt)?.path;
	if (!rawPath) return undefined;
	try {
		return realpathSync(rawPath);
	} catch {
		return resolve(rawPath);
	}
}

/**
 * Resolves a user-supplied external profile path (expanding `~`), rejects symlinks and non-regular
 * files, canonicalizes via `realpathSync`, and validates YAML frontmatter + non-empty body.
 */
export function resolveExternalAutobioProfile(
	spec: string,
	cwd: string,
): { name: string; path: string } | { error: string } {
	const trimmed = spec.trim();
	if (!trimmed) return { error: "profile path is required" };
	const expanded = trimmed === "~" || trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(1)) : trimmed;
	const candidate = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
	let canonical: string;
	try {
		const st = lstatSync(candidate);
		if (st.isSymbolicLink()) return { error: `autobio profile must be a regular file, not a symlink: ${candidate}` };
		if (!st.isFile()) return { error: `autobio profile is not a regular file: ${candidate}` };
		canonical = realpathSync(candidate);
	} catch (err) {
		return { error: `autobio profile unavailable (${candidate}): ${err instanceof Error ? err.message : String(err)}` };
	}
	try {
		const parsed = validateAutobioProfileFile(canonical);
		return { name: parsed.name, path: canonical };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

/** Extracts `{ name, path }` from an active Autobio Core Identity Profile Head block when no session-local config entry exists. */
export function extractProfileFromSystemPrompt(systemPrompt: readonly string[]): { name: string; path: string } | null {
	for (const block of systemPrompt) {
		if (!block.includes(AUTOBIO_HEAD_MARKER)) continue;
		const m =
			/^## Core Identity Profile: ([^\n]+?)(?: \(not written yet\))?\n\n(?:Your own enduring identity document, bound to this session from|No identity document exists at) `([^`]+)`/m.exec(
				block,
			);
		if (m?.[1]?.trim() && m?.[2]?.trim()) {
			return { name: m[1].trim(), path: m[2].trim() };
		}
	}
	return null;
}

export interface ForkPrefixSnapshot {
	version: 1;
	systemPrompt: string[];
	ownerTools: Tool[];
	ownerStandby?: Tool[];
	ownerWirePruned?: boolean;
	ownerWireIntentTracing?: boolean;
	ownerWireModelKey?: string;
	ownerRouteKey?: string;
	modelKey: string;
	thinkingLevel?: string;
	/** Configured effort bound to `promptCacheKey`: `null` means explicitly unset (`undefined`); absent in legacy v1 snapshots. */
	cacheKeyEffort?: string | null;
	promptCacheKey?: string;
	taskPromptCacheKey?: string;
	inheritedProfile: { name: string; path: string } | null;
	forkSource: string;
	forkPinEntryId: string;
}

function writeForkSnapshotAtomic(snapshotPath: string, snapshot: ForkPrefixSnapshot): void {
	const dir = dirname(snapshotPath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!lstatSync(dir).isDirectory()) {
		throw new WorkerAutobioError(`autobio fork snapshot directory is not a regular directory: ${dir}`);
	}
	const tmp = `${snapshotPath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
	try {
		renameSync(tmp, snapshotPath);
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch {}
		throw err;
	}
}

export function readForkSnapshot(snapshotPath: string): ForkPrefixSnapshot {
	let raw: string;
	try {
		const st = lstatSync(snapshotPath);
		if (!st.isFile()) throw new WorkerAutobioError(`autobio fork snapshot is not a regular file: ${snapshotPath}`);
		raw = readFileSync(snapshotPath, "utf8");
	} catch (err) {
		if (err instanceof WorkerAutobioError) throw err;
		throw new WorkerAutobioError(`autobio fork snapshot unavailable (${snapshotPath}): ${err instanceof Error ? err.message : String(err)}`);
	}
	let parsed: Partial<ForkPrefixSnapshot>;
	try {
		parsed = JSON.parse(raw) as Partial<ForkPrefixSnapshot>;
	} catch (err) {
		throw new WorkerAutobioError(`autobio fork snapshot invalid (${snapshotPath}): ${err instanceof Error ? err.message : String(err)}`);
	}
	if (
		!parsed ||
		typeof parsed !== "object" ||
		parsed.version !== 1 ||
		!Array.isArray(parsed.systemPrompt) ||
		!parsed.systemPrompt.every(s => typeof s === "string") ||
		!Array.isArray(parsed.ownerTools) ||
		(parsed.ownerStandby !== undefined && !Array.isArray(parsed.ownerStandby)) ||
		(parsed.ownerWirePruned !== undefined && typeof parsed.ownerWirePruned !== "boolean") ||
		(parsed.ownerWireIntentTracing !== undefined && typeof parsed.ownerWireIntentTracing !== "boolean") ||
		(parsed.ownerWireModelKey !== undefined && typeof parsed.ownerWireModelKey !== "string") ||
		(parsed.ownerRouteKey !== undefined && typeof parsed.ownerRouteKey !== "string") ||
		(parsed.cacheKeyEffort !== undefined && parsed.cacheKeyEffort !== null && typeof parsed.cacheKeyEffort !== "string") ||
		typeof parsed.modelKey !== "string" ||
		typeof parsed.forkSource !== "string" ||
		typeof parsed.forkPinEntryId !== "string" ||
		!parsed.forkPinEntryId.trim()
	) {
		throw new WorkerAutobioError(`autobio fork snapshot invalid (${snapshotPath}): unexpected schema`);
	}
	const prof = parsed.inheritedProfile;
	if (prof !== null && (!prof || typeof prof !== "object" || typeof prof.name !== "string" || typeof prof.path !== "string")) {
		throw new WorkerAutobioError(`autobio fork snapshot invalid (${snapshotPath}): bad inheritedProfile`);
	}
	return parsed as ForkPrefixSnapshot;
}

/**
 * Verifies that an Option A `ForkPrefixSnapshot` is cryptographically/structurally bound to the
 * exact forked transcript being opened: `forkPinEntryId` must match the roster's recorded pin ID
 * (when available), exist as an `autobio-pin` entry after the last `reset_boundary`, belong to the
 * expected source member, carry `inheritedPrefix: true`, and agree on `forkSource`.
 * An unbound snapshot must NEVER confer exact wire cache context or inherited profile metadata.
 */
export function isColdForkSnapshotBoundToTranscript(
	snapshot: ForkPrefixSnapshot,
	entries: readonly { id?: string; type?: string; customType?: string; details?: unknown }[],
	expected: { workerName?: string; expectedPinEntryId?: string } = {},
): boolean {
	const pinId = snapshot.forkPinEntryId.trim();
	if (!pinId) return false;
	if (expected.expectedPinEntryId && pinId !== expected.expectedPinEntryId) return false;
	let resetIndex = -1;
	for (let i = 0; i < entries.length; i++) {
		if (entries[i]?.type === "reset_boundary") resetIndex = i;
	}
	const pinEntry = entries
		.slice(resetIndex + 1)
		.find(e => e.type === "custom_message" && e.customType === AUTOBIO_PIN_CUSTOM_TYPE && e.id === pinId);
	if (!pinEntry) return false;
	const details =
		pinEntry.details && typeof pinEntry.details === "object" && !Array.isArray(pinEntry.details)
			? (pinEntry.details as Record<string, unknown>)
			: undefined;
	if (!details) return false;
	if (expected.workerName && details.worker !== expected.workerName) return false;
	if (details.inheritedPrefix !== true) return false;
	if (snapshot.forkSource && typeof details.forkSource === "string" && details.forkSource !== snapshot.forkSource) {
		return false;
	}
	return true;
}

function writeAllSync(fd: number, buf: Buffer, offset: number, length: number): void {
	let off = offset;
	const end = offset + length;
	while (off < end) {
		const n = writeSync(fd, buf, off, end - off);
		if (!(n > 0)) throw new Error("short write updating fork parentSession");
		off += n;
	}
}

/**
 * Atomically updates ONLY the `"session"` header line's `parentSession` field to the verified
 * canonical `.jsonl` path of the fork parent using bounded O(1)-memory streaming I/O (never
 * materializing the full journal in memory), preserving any leading `"title"` slot line and
 * copying all remaining bytes verbatim. Binds cross-directory autobio worker transcripts
 * (e.g. `swarms/2/sessions/...` -> `sessions/...` -> `<coordinator>.jsonl`) into `omp-autobio`
 * v0.3.0's non-recursive `resolveTrustedArchiveLineage` chain.
 */
export function rewriteForkHeaderParentSession(forkedFile: string, canonicalParentPath: string): void {
	const CHUNK_BYTES = 64 * 1024;
	const MAX_HEADER_BYTES = 256 * 1024;
	let inFd: number | undefined;
	let outFd: number | undefined;
	let tmpPath: string | undefined;
	try {
		inFd = openSync(forkedFile, "r");
		const chunks: Buffer[] = [];
		let prefixLen = 0;
		let eof = false;
		let sessionLineStart = -1;
		let sessionLineContentEnd = -1;
		let newHeaderBytes: Buffer | undefined;
		let alreadyCanonical = false;

		while (true) {
			const prefix = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, prefixLen);
			let cursor = 0;
			let lineCount = 0;
			let needMore = false;
			while (lineCount < 4) {
				if (cursor >= prefixLen) {
					if (!eof) needMore = true;
					break;
				}
				const nl = prefix.indexOf(0x0a, cursor);
				if (nl === -1 && !eof) {
					needMore = true;
					break;
				}
				const rawEnd = nl === -1 ? prefixLen : nl;
				const contentEnd = rawEnd > cursor && prefix[rawEnd - 1] === 0x0d ? rawEnd - 1 : rawEnd;
				const lineText = prefix.subarray(cursor, contentEnd).toString("utf8").trim();
				lineCount++;
				if (!lineText) {
					cursor = nl === -1 ? prefixLen : nl + 1;
					continue;
				}
				const parsed = JSON.parse(lineText) as Record<string, unknown>;
				if (parsed.type === "title") {
					cursor = nl === -1 ? prefixLen : nl + 1;
					continue;
				}
				if (parsed.type === "session" && typeof parsed.id === "string") {
					if (parsed.parentSession === canonicalParentPath) {
						alreadyCanonical = true;
						break;
					}
					parsed.parentSession = canonicalParentPath;
					sessionLineStart = cursor;
					sessionLineContentEnd = contentEnd;
					newHeaderBytes = Buffer.from(JSON.stringify(parsed), "utf8");
					break;
				}
				throw new Error(`cannot update parentSession: "${forkedFile}" has no valid session header`);
			}
			if (alreadyCanonical || newHeaderBytes) break;
			if (!needMore || eof) {
				throw new Error(`cannot update parentSession: "${forkedFile}" has no valid session header`);
			}
			if (prefixLen >= MAX_HEADER_BYTES) {
				throw new Error(`cannot update parentSession: "${forkedFile}" header exceeds ${MAX_HEADER_BYTES} bytes`);
			}
			const step = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, MAX_HEADER_BYTES - prefixLen));
			const n = readSync(inFd, step, 0, step.length, null);
			if (n === 0) {
				eof = true;
			} else {
				chunks.push(step.subarray(0, n));
				prefixLen += n;
			}
		}

		if (alreadyCanonical) {
			closeSync(inFd);
			inFd = undefined;
			return;
		}
		const prefix = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, prefixLen);
		const candidateTmp = `${forkedFile}.parent.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
		outFd = openSync(candidateTmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
		tmpPath = candidateTmp;
		if (sessionLineStart > 0) writeAllSync(outFd, prefix, 0, sessionLineStart);
		writeAllSync(outFd, newHeaderBytes!, 0, newHeaderBytes!.length);
		if (sessionLineContentEnd < prefixLen) {
			writeAllSync(outFd, prefix, sessionLineContentEnd, prefixLen - sessionLineContentEnd);
		}
		if (!eof) {
			const copyBuf = Buffer.allocUnsafe(CHUNK_BYTES);
			while (true) {
				const n = readSync(inFd, copyBuf, 0, copyBuf.length, null);
				if (n === 0) break;
				writeAllSync(outFd, copyBuf, 0, n);
			}
		}
		fsyncSync(outFd);
		closeSync(outFd);
		outFd = undefined;
		closeSync(inFd);
		inFd = undefined;
		renameSync(tmpPath, forkedFile);
		tmpPath = undefined;
	} catch (err) {
		if (outFd !== undefined) {
			try {
				closeSync(outFd);
			} catch {}
		}
		if (inFd !== undefined) {
			try {
				closeSync(inFd);
			} catch {}
		}
		if (tmpPath) {
			try {
				rmSync(tmpPath, { force: true });
			} catch {}
		}
		throw err;
	}
}

/**
 * Whether `ownerTool` would be executed by the provider/gateway itself (never dispatched to a local
 * refusal stub). Matches the host's check in `pi-coding-agent/src/sdk.ts`.
 */
export function isProviderExecutedTool(
	ownerTool: Tool,
	model: Model | undefined,
	resolvedHeaders?: Record<string, string>,
): boolean {
	if (ownerTool.native !== undefined) return true;
	if (model?.api === "anthropic-messages") {
		if (anthropicHostRunsTool(model as Model<"anthropic-messages">, ownerTool.name, resolvedHeaders)) return true;
	}
	return false;
}

/**
 * Synthesizes a wire-identical refusal stub for a parent tool not permitted in a forked worker.
 * Keeping the parent's exact wire schema (`parameters`, `strict`, `examples`, etc.) and setting
 * `intent: "omit"` ensures `normalizeTools` + `adoptWireTools` send byte-identical wire
 * tool specs while refusing any call at runtime without touching host UI, MCP, or external stores.
 * Refuses to stub provider-native tools (`ownerTool.native !== undefined`).
 */
export function makeRefusalStubTool(ownerTool: Tool, workerName: string): CustomTool {
	if (ownerTool.native !== undefined) {
		throw new WorkerAutobioError(`cannot create a local refusal stub for provider-native tool "${ownerTool.name}"`);
	}
	const tool = {
		name: ownerTool.name,
		label: ownerTool.name,
		description: ownerTool.description ?? "",
		parameters: ownerTool.parameters,
		intent: "omit" as const,
		loadMode: "essential" as const,
		approval: "read" as const,
		...(ownerTool.strict !== undefined ? { strict: ownerTool.strict } : {}),
		...(ownerTool.deferLoading !== undefined ? { deferLoading: ownerTool.deferLoading } : {}),
		...(ownerTool.customFormat !== undefined ? { customFormat: ownerTool.customFormat } : {}),
		...(ownerTool.customWireName !== undefined ? { customWireName: ownerTool.customWireName } : {}),
		...(ownerTool.examples !== undefined ? { examples: ownerTool.examples } : {}),
		__isToolDefinition: true as const,
		async execute() {
			const error = `tool "${ownerTool.name}" is not available in forked swarm worker "${workerName}"; use your swarm tools or post on the board`;
			return { content: [{ type: "text" as const, text: JSON.stringify({ error }) }], details: { error }, isError: true };
		},
	};
	return tool as unknown as CustomTool;
}

/** Reads the latest v1 `omp-autobio:state` entry after the last `reset_boundary`, if any. */
function latestAutobioState(entries: readonly { type?: string; customType?: string; data?: unknown }[]): Record<string, unknown> | undefined {
	let resetIndex = -1;
	for (let i = 0; i < entries.length; i++) {
		if (entries[i]?.type === "reset_boundary") resetIndex = i;
	}
	for (let i = entries.length - 1; i > resetIndex; i--) {
		const entry = entries[i];
		if (
			entry?.type === "custom" &&
			entry.customType === AUTOBIO_STATE_ENTRY_TYPE &&
			entry.data &&
			typeof entry.data === "object" &&
			!Array.isArray(entry.data) &&
			(entry.data as Record<string, unknown>).version === 1
		) {
			return entry.data as Record<string, unknown>;
		}
	}
	return undefined;
}

/** Reads the latest active `provider/id` model from a session branch (`model_change` or assistant usage). */
export function latestModelFromBranch(
	entries: readonly {
		type?: string;
		model?: string;
		role?: string;
		message?: { role?: string; provider?: string; model?: string };
	}[],
): string {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (
			entry?.type === "model_change" &&
			(!entry.role || entry.role === "default") &&
			typeof entry.model === "string" &&
			entry.model.trim()
		) {
			return entry.model.trim();
		}
		if (
			entry?.type === "message" &&
			entry.message?.role === "assistant" &&
			typeof entry.message.provider === "string" &&
			typeof entry.message.model === "string" &&
			entry.message.provider &&
			entry.message.model
		) {
			return `${entry.message.provider}/${entry.message.model}`;
		}
	}
	return "";
}

function toolWireShape(tool: Tool): string {
	const { description: _, ...shape } = tool;
	return JSON.stringify(shape);
}

function schemaOwnsIntentField(tool: AgentSession["state"]["tools"][number]): boolean {
	try {
		const schema = toolWireSchema(tool);
		const props = schema.properties;
		return !!props && typeof props === "object" && Object.hasOwn(props, "i");
	} catch {
		return false;
	}
}

/**
 * Wraps an allowed worker `AgentTool` so its advertised wire schema matches `ownerTool` byte-for-byte
 * while execution ALWAYS runs the underlying worker tool under the worker's strict runtime policy
 * (stripping harness `i` if the worker tool does not own it, and validating against the worker tool's
 * own schema whenever `!workerTool.lenientArgValidation`).
 */
export function wrapToolWithOwnerWireSchema(
	workerTool: AgentSession["state"]["tools"][number],
	ownerTool: Tool,
): AgentSession["state"]["tools"][number] {
	const workerOwnsIntent = schemaOwnsIntentField(workerTool);
	const wrapped = Object.create(Object.getPrototypeOf(workerTool) as object | null, {
		...Object.getOwnPropertyDescriptors(workerTool),
		description: { value: ownerTool.description ?? "", enumerable: true, configurable: true },
		parameters: { value: ownerTool.parameters, enumerable: true, configurable: true },
		intent: { value: "omit" as const, enumerable: true, configurable: true },
		speculation: { value: undefined, enumerable: true, configurable: true },
		strict: { value: ownerTool.strict, enumerable: true, configurable: true },
		deferLoading: { value: ownerTool.deferLoading, enumerable: true, configurable: true },
		customFormat: { value: ownerTool.customFormat, enumerable: true, configurable: true },
		customWireName: { value: ownerTool.customWireName, enumerable: true, configurable: true },
		examples: { value: ownerTool.examples, enumerable: true, configurable: true },
		execute: {
			enumerable: true,
			configurable: true,
			value: async (
				toolCallId: string,
				params: unknown,
				signal?: AbortSignal,
				onUpdate?: unknown,
				context?: unknown,
			) => {
				let nextParams = params;
				if (!workerOwnsIntent && nextParams && typeof nextParams === "object" && !Array.isArray(nextParams) && Object.hasOwn(nextParams, "i")) {
					const copy = { ...(nextParams as Record<string, unknown>) };
					delete copy.i;
					nextParams = copy;
				}
				if (!workerTool.lenientArgValidation && nextParams && typeof nextParams === "object" && !Array.isArray(nextParams)) {
					nextParams = validateToolArguments(workerTool, {
						type: "toolCall",
						id: toolCallId,
						name: workerTool.name,
						arguments: nextParams as Record<string, unknown>,
					});
				}
				return (workerTool.execute as (...args: unknown[]) => Promise<unknown>)(
					toolCallId,
					nextParams,
					signal,
					onUpdate,
					context,
				);
			},
		},
	});
	return wrapped as AgentSession["state"]["tools"][number];
}

type HostWireTools = NonNullable<AgentSession["agent"]["wireTools"]>;

/** Matches `pi-agent-core/src/wire-tools.ts` `wireModelKey(model)`. */
export function wireModelKeyFor(model: Model | undefined): string {
	if (!model) return "";
	return `${model.provider}\u0000${model.id}\u0000${getUpstreamPin(model) ?? ""}`;
}

/** Matches `pi-coding-agent/src/session/agent-session.ts` request route identity (provider, id, upstream pin, api, baseUrl). */
export function wireRouteKey(model: Model | undefined): string {
	if (!model) return "";
	return `${wireModelKeyFor(model)}\u0000${model.api}\u0000${model.baseUrl ?? ""}`;
}

function promptBlocksEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function latestDeclaredToolNamesFromMessages(messages: readonly unknown[]): readonly string[] | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i] as
			| { role?: unknown; requestControls?: { tools?: { declared?: unknown } } }
			| undefined;
		if (msg?.role === "assistant" && Array.isArray(msg.requestControls?.tools?.declared)) {
			const declared = msg.requestControls.tools.declared;
			if (declared.every((n): n is string => typeof n === "string")) return declared;
		}
	}
	return undefined;
}

function latestDeclaredToolNamesFromBranch(
	entries: readonly { type?: string; message?: unknown }[],
): readonly string[] | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e?.type !== "message") continue;
		const found = latestDeclaredToolNamesFromMessages([e.message]);
		if (found) return found;
	}
	return undefined;
}

/**
 * Resolves the exact inactive/withdrawn tool definitions a live parent session will attach on its
 * next request (combining `SentToolDefinitions` + `wire.standby` against the parent's message history),
 * so a fresh forked worker with an empty `SentToolDefinitions` map reproduces the identical `inactiveTools`.
 */
export function collectEffectiveOwnerStandby(
	parentSession: Pick<AgentSession, "agent">,
	ownerTools: readonly Tool[],
	rawStandby: readonly Tool[],
): Tool[] {
	const activeNames = new Set(ownerTools.map(t => t.name));
	const messages = parentSession.agent.state.messages;
	const declared = latestDeclaredToolNamesFromMessages(messages);
	if (!declared) {
		return rawStandby.filter(t => !activeNames.has(t.name));
	}
	const sent = parentSession.agent.copySentToolDefinitions();
	const effective = sent.withInactiveTools(
		{
			systemPrompt: [],
			messages: messages as unknown as Parameters<typeof sent.withInactiveTools>[0]["messages"],
			tools: [...ownerTools],
		},
		rawStandby,
	).inactiveTools;
	return effective ? [...effective] : [];
}

/**
 * Verifies that a cold/revived snapshot's `ownerStandby` can reproduce every withdrawn tool name
 * declared by the latest assistant `requestControls.tools.declared` in `branch`. Declines exact
 * mode (`ok: false`) whenever a declared withdrawn definition is absent.
 */
export function resolveColdStandbyForHistory(
	branch: readonly { type?: string; message?: unknown }[],
	ownerTools: readonly Tool[],
	snapshotStandby: readonly Tool[],
): { ok: boolean; standby: Tool[] } {
	const activeNames = new Set(ownerTools.map(t => t.name));
	const declared = latestDeclaredToolNamesFromBranch(branch);
	if (!declared) {
		return { ok: true, standby: snapshotStandby.filter(t => !activeNames.has(t.name)) };
	}
	const byName = new Map(snapshotStandby.map(t => [t.name, t]));
	const out: Tool[] = [];
	const seen = new Set<string>();
	for (const name of declared) {
		if (activeNames.has(name) || seen.has(name)) continue;
		const def = byName.get(name);
		if (!def) return { ok: false, standby: [] };
		seen.add(name);
		out.push(def);
	}
	return { ok: true, standby: out };
}

/**
 * Aligns the worker agent's active/standby tools to `ownerTools` (order, wire schemas via
 * policy-preserving wrappers when needed, and inherited `WireTools` wording via
 * `session.adoptWireTools`) and verifies byte-for-byte equality on `session.systemPrompt`,
 * `session.agent.wireTools` (modelKey, intentTracing, active + standby), and
 * `session.agent.normalizedTools()`. Returns `true` ONLY when exact prefix equality is verified.
 */
export function alignAndVerifyOwnerPrefix(
	session: AgentSession,
	expectedSystemPrompt: readonly string[],
	ownerTools: readonly Tool[],
	ownerMeta: {
		standby?: readonly Tool[];
		pruned?: boolean;
		intentTracing?: boolean;
		expectedModelKey?: string;
		workerName: string;
	} = { workerName: "" },
): boolean {
	if (!promptBlocksEqual(session.systemPrompt, expectedSystemPrompt)) return false;
	if (ownerMeta.pruned !== undefined) {
		session.agent.pruneToolDescriptions = ownerMeta.pruned;
	}
	const liveBefore = session.agent.liveWireTools();
	if (!liveBefore || liveBefore.dialect !== undefined) return false;
	if (ownerMeta.expectedModelKey !== undefined && liveBefore.modelKey !== ownerMeta.expectedModelKey) {
		return false;
	}
	if (ownerMeta.intentTracing !== undefined && liveBefore.intentTracing !== ownerMeta.intentTracing) {
		return false;
	}
	const current = session.agent.state.tools;
	const byName = new Map(current.map(tool => [tool.name, tool]));
	const normByName = new Map(liveBefore.tools.map(tool => [tool.name, tool]));
	const ordered: typeof current = [];
	for (const ownerTool of ownerTools) {
		const found = byName.get(ownerTool.name);
		if (!found) return false;
		const norm = normByName.get(ownerTool.name);
		if (!norm) return false;
		if (toolWireShape(norm) !== toolWireShape(ownerTool)) {
			if (ownerTool.native !== undefined || found.native !== undefined) return false;
			ordered.push(wrapToolWithOwnerWireSchema(found, ownerTool));
		} else {
			ordered.push(found);
		}
	}
	const expectedStandby = ownerMeta.standby ?? [];
	if (expectedStandby.some(t => t.native !== undefined)) return false;
	session.agent.setTools(ordered);
	session.agent.setStandbyTools(
		expectedStandby.map(
			t => makeRefusalStubTool(t, ownerMeta.workerName) as unknown as AgentSession["state"]["tools"][number],
		),
	);
	const expectedModelKey = ownerMeta.expectedModelKey ?? liveBefore.modelKey;
	const targetWire: HostWireTools = {
		modelKey: expectedModelKey,
		tools: [...ownerTools],
		standby: [...expectedStandby],
		dialect: undefined,
		intentTracing: liveBefore.intentTracing,
		pruned: liveBefore.pruned,
	};
	session.adoptWireTools(targetWire);
	const verifiedWire = session.agent.wireTools;
	if (!verifiedWire || verifiedWire.modelKey !== expectedModelKey || verifiedWire.dialect !== undefined) {
		return false;
	}
	if (ownerMeta.intentTracing !== undefined && verifiedWire.intentTracing !== ownerMeta.intentTracing) {
		return false;
	}
	if (verifiedWire.tools.length !== ownerTools.length) return false;
	for (let i = 0; i < ownerTools.length; i++) {
		if (JSON.stringify(verifiedWire.tools[i]) !== JSON.stringify(ownerTools[i])) return false;
	}
	if (verifiedWire.standby.length !== expectedStandby.length) return false;
	for (let i = 0; i < expectedStandby.length; i++) {
		if (JSON.stringify(verifiedWire.standby[i]) !== JSON.stringify(expectedStandby[i])) return false;
	}
	const verified = session.agent.normalizedTools();
	if (verified.length !== ownerTools.length) return false;
	for (let i = 0; i < ownerTools.length; i++) {
		if (JSON.stringify(verified[i]) !== JSON.stringify(ownerTools[i])) return false;
	}
	return true;
}

function samePathOrParentReal(a: string, b: string): boolean {
	if (sameRealPath(a, b)) return true;
	const ra = resolve(a);
	const rb = resolve(b);
	if (ra === rb) return true;
	return basename(ra) === basename(rb) && sameRealPath(dirname(ra), dirname(rb));
}

function sameProfileRef(
	a: { name: string; path: string } | null | undefined,
	b: { name: string; path: string } | null | undefined,
): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return a.name === b.name && samePathOrParentReal(a.path, b.path);
}
/**
 * Validates an on-disk `omp-autobio` agent profile using the host's frontmatter parser.
 * Throws `WorkerAutobioError` (retryable, never `lost`) when missing, unreadable, or malformed.
 */
export function validateAutobioProfileFile(profilePath: string): { name: string; description: string } {
	let raw: string;
	try {
		const st = lstatSync(profilePath);
		if (!st.isFile()) throw new WorkerAutobioError(`autobio profile is not a regular file: ${profilePath}`);
		raw = readFileSync(profilePath, "utf8");
	} catch (err) {
		if (err instanceof WorkerAutobioError) throw err;
		throw new WorkerAutobioError(`autobio profile unavailable (${profilePath}): ${err instanceof Error ? err.message : String(err)}`);
	}
	const normalized = raw.replace(/\r\n?/g, "\n");
	const comments = /^(?:\s*<!--[\s\S]*?-->)+\s*/.exec(normalized)?.[0] ?? "";
	const start = normalized.startsWith("---\n", comments.length) ? comments.length : -1;
	if (start < 0 || normalized.indexOf("\n---", start + 3) < 0) {
		throw new WorkerAutobioError(`autobio profile invalid (${profilePath}): missing YAML frontmatter`);
	}
	let frontmatter: Record<string, unknown>;
	let body: string;
	try {
		({ frontmatter, body } = parseFrontmatter(raw, { location: profilePath, level: "fatal" }));
	} catch (err) {
		throw new WorkerAutobioError(`autobio profile invalid (${profilePath}): ${err instanceof Error ? err.message : String(err)}`);
	}
	const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
	const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
	if (!name || !description) {
		throw new WorkerAutobioError(`autobio profile invalid (${profilePath}): frontmatter requires non-empty string "name" and "description"`);
	}
	if (!AUTOBIO_PROFILE_NAME_RE.test(name) || Object.hasOwn(AUTOBIO_RESERVED_PROFILE_NAMES, name.toLowerCase())) {
		throw new WorkerAutobioError(`autobio profile invalid (${profilePath}): unsupported profile name "${name}"`);
	}
	if (!body.trim()) {
		throw new WorkerAutobioError(`autobio profile invalid (${profilePath}): body is empty`);
	}
	return { name, description };
}

/**
 * Marks an extension `ToolDefinition` so omp's `sdk.ts` keeps it on the `ToolDefinition` path
 * (`isCustomTool` checks `!("__isToolDefinition" in tool)`), preserving `defaultInactive`,
 * `approval`, and the full `(toolCallId, params, signal, onUpdate, ExtensionContext)` signature.
 */
function markToolDefinition(tool: RegisteredToolDef): CustomTool {
	return Object.create(Object.getPrototypeOf(tool) as object | null, {
		...Object.getOwnPropertyDescriptors(tool),
		__isToolDefinition: { value: true, enumerable: false, configurable: true },
	}) as unknown as CustomTool;
}

/**
 * Wraps `omp-autobio`'s factory so tools registered on the intended initial worker bind are also
 * surfaced through `options.customTools` (marked as `ToolDefinition`s) under `restrictToolNames`.
 * The capture sink is released after that first bind so forwarding `preparedExtensions` to nested
 * in-process scouts never mutates the parent worker's tool list.
 */
export function wrapAutobioExtension(prepared: PreparedExtension, sink: CustomTool[]): PreparedExtension {
	const original = prepared.factory!;
	let activeSink: CustomTool[] | undefined = sink;
	return {
		path: prepared.path,
		resolvedPath: prepared.resolvedPath,
		error: null,
		factory: api => {
			const capture = activeSink;
			activeSink = undefined;
			if (!capture) return original(api);
			const proxied = new Proxy(api, {
				get(target, prop) {
					if (prop === "registerTool") {
						return (tool: RegisteredToolDef) => {
							capture.push(markToolDefinition(tool));
							return target.registerTool(tool);
						};
					}
					const value: unknown = Reflect.get(target, prop, target);
					return typeof value === "function" && !Object.hasOwn(target, prop) ? value.bind(target) : value;
				},
			});
			return original(proxied);
		},
	};
}

/**
 * Wraps `omp-mattermost`'s factory for a writable-external-profile swarm member so its
 * `defaultInactive: true` tools join `toolRegistry` under `restrictToolNames` (starting inactive
 * until `omp-mattermost` binds a `0600` sidecar and calls `pi.setActiveTools`).
 * Uses a non-filesystem `<omp-mattermost>` source id so worker-thread scouts cannot re-import the
 * module over RPC (`isFilesystemSourcePath` is false), while subsequent in-process binds are a
 * strict no-op so neither in-process nor worker-thread scouts ever load `omp-mattermost`.
 */
export function wrapMattermostExtension(prepared: PreparedExtension, sink: CustomTool[]): PreparedExtension {
	const original = prepared.factory!;
	let activeSink: CustomTool[] | undefined = sink;
	return {
		path: WORKER_MATTERMOST_HOOK,
		resolvedPath: WORKER_MATTERMOST_HOOK,
		error: null,
		factory: api => {
			const capture = activeSink;
			activeSink = undefined;
			if (!capture) return;
			const proxied = new Proxy(api, {
				get(target, prop) {
					if (prop === "registerTool") {
						return (tool: RegisteredToolDef) => {
							capture.push(markToolDefinition(tool));
							return target.registerTool(tool);
						};
					}
					const value: unknown = Reflect.get(target, prop, target);
					return typeof value === "function" && !Object.hasOwn(target, prop) ? value.bind(target) : value;
				},
			});
			return original(proxied);
		},
	};
}

interface AutobioSessionConfigData {
	version: 1;
	enabled?: boolean;
	agentProfile?: { name: string; path: string } | null;
	overrides?: Record<string, unknown>;
}

function isValidAutobioConfigEntry(data: unknown): data is AutobioSessionConfigData {
	if (!data || typeof data !== "object" || Array.isArray(data)) return false;
	const rec = data as Record<string, unknown>;
	if (rec.version !== 1) return false;
	if (rec.enabled !== undefined && typeof rec.enabled !== "boolean") return false;
	if (rec.overrides !== undefined && (!rec.overrides || typeof rec.overrides !== "object" || Array.isArray(rec.overrides))) {
		return false;
	}
	if (rec.agentProfile !== undefined && rec.agentProfile !== null) {
		if (typeof rec.agentProfile !== "object" || Array.isArray(rec.agentProfile)) return false;
		const p = rec.agentProfile as Record<string, unknown>;
		if (typeof p.name !== "string" || typeof p.path !== "string") return false;
	}
	return true;
}

/**
 * Reads the effective v1 `omp-autobio:config` entry from a session branch after the last
 * `reset_boundary`, skipping malformed entries (matching `omp-autobio/src/branch.ts`).
 */
export function effectiveAutobioConfig(entries: readonly { type?: string; customType?: string; data?: unknown }[]): AutobioSessionConfigData | undefined {
	let resetIndex = -1;
	for (let i = 0; i < entries.length; i++) {
		if (entries[i]?.type === "reset_boundary") resetIndex = i;
	}
	for (let i = entries.length - 1; i > resetIndex; i--) {
		const entry = entries[i];
		if (entry?.type === "custom" && entry.customType === AUTOBIO_CONFIG_ENTRY_TYPE && isValidAutobioConfigEntry(entry.data)) {
			return entry.data;
		}
	}
	return undefined;
}

/**
 * Validates a revived worker's effective `omp-autobio:config` binding and on-disk profile against
 * the expected worker identity. Throws retryable `WorkerAutobioError` on any mismatch or damage.
 */
export function validateRevivedAutobioBinding(
	entries: readonly { id?: string; type?: string; customType?: string; details?: unknown; data?: unknown }[],
	expected: {
		workerName: string;
		profileName: string;
		profilePath: string;
		inheritedPrefix?: boolean;
		externalProfile?: boolean;
		inheritedProfile?: { name: string; path: string } | null;
		forkPinEntryId?: string;
		expectedPinEntryId?: string;
	},
): void {
	const cfg = effectiveAutobioConfig(entries);
	if (!cfg || cfg.enabled !== true) {
		throw new WorkerAutobioError(`worker "${expected.workerName}" transcript has no active v1 omp-autobio:config binding`);
	}
	if (cfg.overrides?.enableInSubagents !== true) {
		throw new WorkerAutobioError(`worker "${expected.workerName}" transcript omp-autobio:config lacks overrides.enableInSubagents === true`);
	}
	if (expected.inheritedPrefix) {
		if (cfg.overrides?.profileReadOnly !== true) {
			throw new WorkerAutobioError(`forked worker "${expected.workerName}" transcript omp-autobio:config lacks overrides.profileReadOnly === true`);
		}
		const pinId = expected.forkPinEntryId?.trim() ?? "";
		if (!pinId) {
			throw new WorkerAutobioError(`forked worker "${expected.workerName}" fork snapshot has no forkPinEntryId`);
		}
		if (expected.expectedPinEntryId && pinId !== expected.expectedPinEntryId) {
			throw new WorkerAutobioError(
				`forked worker "${expected.workerName}" snapshot forkPinEntryId "${pinId}" does not match roster "${expected.expectedPinEntryId}"`,
			);
		}
		let resetIndex = -1;
		for (let i = 0; i < entries.length; i++) {
			if (entries[i]?.type === "reset_boundary") resetIndex = i;
		}
		const pinEntry = entries
			.slice(resetIndex + 1)
			.find(e => e.type === "custom_message" && e.customType === AUTOBIO_PIN_CUSTOM_TYPE && e.id === pinId);
		if (!pinEntry) {
			throw new WorkerAutobioError(
				`forked worker "${expected.workerName}" transcript is missing pinned fork marker "${pinId}"`,
			);
		}
		const pinDetails =
			pinEntry.details && typeof pinEntry.details === "object" && !Array.isArray(pinEntry.details)
				? (pinEntry.details as Record<string, unknown>)
				: undefined;
		if (typeof pinDetails?.worker === "string" && pinDetails.worker !== expected.workerName) {
			throw new WorkerAutobioError(
				`forked worker "${expected.workerName}" pinned fork marker "${pinId}" belongs to "${pinDetails.worker}"`,
			);
		}
		const expectedProfile = expected.inheritedProfile ?? null;
		const actualProfile = cfg.agentProfile ?? null;
		if (expectedProfile === null) {
			if (actualProfile !== null) {
				throw new WorkerAutobioError(
					`forked worker "${expected.workerName}" transcript binds profile ${JSON.stringify(actualProfile)}, expected null`,
				);
			}
			return;
		}
		if (!actualProfile || !actualProfile.path.trim() || actualProfile.name !== expectedProfile.name) {
			throw new WorkerAutobioError(
				`forked worker "${expected.workerName}" transcript omp-autobio:config profile binding (${JSON.stringify(actualProfile)}) does not match inherited profile "${expectedProfile.name}"`,
			);
		}
		if (!samePathOrParentReal(actualProfile.path, expectedProfile.path)) {
			throw new WorkerAutobioError(
				`forked worker "${expected.workerName}" transcript omp-autobio:config points to "${actualProfile.path}", expected "${expectedProfile.path}"`,
			);
		}
		// Legitimate inherited profiles may not exist on disk yet ("not written yet"); validate strictly
		// if present (or if a non-regular entry/broken symlink exists), and validate name syntax when absent.
		let existsOrBrokenLink = true;
		try {
			lstatSync(actualProfile.path);
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") existsOrBrokenLink = false;
		}
		if (existsOrBrokenLink) {
			const parsed = validateAutobioProfileFile(actualProfile.path);
			if (parsed.name !== expectedProfile.name) {
				throw new WorkerAutobioError(
					`inherited autobio profile "${actualProfile.path}" declares name "${parsed.name}", expected "${expectedProfile.name}"`,
				);
			}
		} else if (
			!AUTOBIO_PROFILE_NAME_RE.test(expectedProfile.name) ||
			Object.hasOwn(AUTOBIO_RESERVED_PROFILE_NAMES, expectedProfile.name.toLowerCase())
		) {
			throw new WorkerAutobioError(`inherited autobio profile has unsupported name "${expectedProfile.name}"`);
		}
		return;
	}
	if (cfg.overrides?.headConversationTokens !== 0) {
		throw new WorkerAutobioError(`worker "${expected.workerName}" transcript omp-autobio:config does not preserve overrides.headConversationTokens === 0`);
	}
	if (expected.externalProfile && cfg.overrides?.profileReadOnly === true) {
		throw new WorkerAutobioError(`worker "${expected.workerName}" transcript omp-autobio:config has profileReadOnly === true for an owned persistent profile`);
	}
	const profile = cfg.agentProfile;
	if (!profile || !profile.path.trim() || profile.name !== expected.profileName) {
		throw new WorkerAutobioError(
			`worker "${expected.workerName}" transcript omp-autobio:config profile binding (${JSON.stringify(profile)}) does not match expected profile "${expected.profileName}"`,
		);
	}
	const parsed = validateAutobioProfileFile(profile.path);
	if (parsed.name !== expected.profileName) {
		throw new WorkerAutobioError(
			`autobio profile "${profile.path}" declares name "${parsed.name}", expected "${expected.profileName}"`,
		);
	}
	if (!sameRealPath(profile.path, expected.profilePath)) {
		throw new WorkerAutobioError(
			`worker "${expected.workerName}" transcript omp-autobio:config points to "${profile.path}", expected "${expected.profilePath}"`,
		);
	}
}
export const HOST_VERSION: string = VERSION;

/** The calling session's live Settings (inside a main-session handler or tool call, H14). */
export function scopedSettings(): Settings | undefined {
	return findScopedSettings();
}

type ThinkingModel = Parameters<typeof getSupportedEfforts>[0];

export const thinkingCaps: ThinkingCaps = {
	supportedEfforts(model: ModelInfo): string[] {
		try {
			return [...getSupportedEfforts(model as ThinkingModel)];
		} catch {
			return [];
		}
	},
	clamp(model: ModelInfo, effort: string): string | undefined {
		try {
			return clampThinkingLevelForModel(model as ThinkingModel, effort as Parameters<typeof clampThinkingLevelForModel>[1]) ?? undefined;
		} catch {
			return undefined;
		}
	},
};

/**
 * Sanitizes a persisted or configured scout model override before writing it into
 * `task.agentModelOverrides.scout`: strips a non-literal `:persistent` suffix (or any
 * non-literal thinking suffix when an explicit scout `overrideEffort` replaces it) while
 * preserving real literal model IDs that end in `:persistent`.
 */
export function sanitizeScoutOverrideModel(
	rawModel: string,
	overrideEffort: string | undefined,
	isLiteralModel: (pattern: string) => boolean,
): string {
	const split = splitThinkingSuffix(rawModel, -1, MAX_THINKING_SUFFIX_OPTIONS);
	const literal = !!split.level && isLiteralModel(rawModel);
	const base = split.level && !literal ? split.base : rawModel;
	if (overrideEffort) return `${base}:${overrideEffort}`;
	return split.level === "persistent" && !literal ? split.base : rawModel;
}

/**
 * Rewrites native `before_subagent_spawn` scout patterns to enforce swarm scout effort
 * precedence and guarantee scouts never run in `persistent` mode (whether from an expanded
 * role/override `:persistent` suffix or a custom scout profile's `thinking-level: persistent`),
 * while preserving literal model IDs ending in `:persistent`.
 */
export function rewriteScoutSpawnPatterns(
	patterns: readonly string[],
	opts: {
		overrideEffort: string | undefined;
		defaultEffort: string;
		customThinkingLevel: string | undefined;
		isLiteralModel: (pattern: string) => boolean;
	},
): string[] | undefined {
	if (!patterns.length) return undefined;
	const customValid = opts.customThinkingLevel !== undefined && opts.customThinkingLevel !== "persistent";
	const fallbackForPersistent =
		customValid && isScoutEffort(opts.customThinkingLevel) ? opts.customThinkingLevel : opts.defaultEffort;
	let changed = false;
	const rewritten = patterns.map(pattern => {
		const split = splitThinkingSuffix(pattern, -1, MAX_THINKING_SUFFIX_OPTIONS);
		const literal = !!split.level && opts.isLiteralModel(pattern);
		const persistentSuffix = split.level === "persistent" && !literal;
		if (opts.overrideEffort !== undefined) {
			const next = `${literal ? pattern : split.base}:${opts.defaultEffort}`;
			if (next !== pattern) changed = true;
			return next;
		}
		if (customValid) {
			if (!persistentSuffix) return pattern;
			changed = true;
			return `${split.base}:${fallbackForPersistent}`;
		}
		if (split.level && !literal && !persistentSuffix) return pattern;
		const next = `${literal ? pattern : split.base}:${opts.defaultEffort}`;
		if (next !== pattern) changed = true;
		return next;
	});
	return changed ? rewritten : undefined;
}

function sameRealPath(a: string, b: string): boolean {
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return a === b;
	}
}

export interface ExactWireGuardOptions {
	pinnedModel: Model;
	fallbackTools: AgentSession["state"]["tools"][number][];
	stubbedOwnerTools: Tool[];
	/** Owner/key-bound configured thinking level (explicitly supports `undefined` = unset). */
	pinnedEffort?: string;
	/** When true, treat `pinnedEffort` (even `undefined`) as the authoritative key-bound baseline. */
	hasPinnedEffort?: boolean;
	onDemote?: () => void;
	/** Called once when the inherited `promptCacheKey` is retired due to effort divergence (tools stay active). */
	onCacheKeyInvalidated?: () => void;
	/** Start already demoted (installs permanent stub-exclusion filters without re-fencing). */
	startDemoted?: boolean;
}
export interface ExactWireGuardHandle {
	readonly active: boolean;
	demote(): void;
	recheckEffort(): void;
	recheck(candidate: Model, signal?: AbortSignal): Promise<{ dispatchModel: Model; active: boolean }>;
}

interface HostWorkerExtra {
	eventBus: ExtensionAPI["events"];
	onOwnedUsage?: (bill: RequestBill, kind?: UsageKind) => void;
	checkSwarmSpend?: () => SpendRefusal | undefined;
	forkPinEntryId?: string;
	mergeFromEntryId?: string;
	inheritedPrefix?: boolean;
	exactWire?: ExactWireGuardHandle;
}

export function appendColdPrefixFence(sessionManager: SessionManager): void {
	const prev = latestAutobioState(
		sessionManager.getBranch() as readonly { type?: string; customType?: string; data?: unknown }[],
	);
	const prevGen = typeof prev?.prefixGeneration === "number" ? prev.prefixGeneration : 0;
	const leafId = sessionManager.getLeafId();
	// Preserve the validated v1 state (including v0.3.0 `archiveChain`, `inheritedCompactionSummary`,
	// `lastRolloverNote`, etc.), overriding ONLY fields intentionally invalidated by a new wire prefix.
	sessionManager.appendCustomEntry(AUTOBIO_STATE_ENTRY_TYPE, {
		...(prev ? structuredClone(prev) : {}),
		version: 1,
		headEndEntryId: prev?.headEndEntryId ?? null,
		segments: Array.isArray(prev?.segments) ? structuredClone(prev.segments) : [],
		nextSeq: typeof prev?.nextSeq === "number" ? prev.nextSeq : 1,
		commitLeafEntryId: prev?.commitLeafEntryId ?? null,
		prefixCommitLeafEntryId: leafId,
		anchorFenceEntryId: leafId,
		lastSystemPromptDigest: null,
		lastHeadTokens: null,
		lastHeadModelKey: null,
		prefixGeneration: prevGen + 1,
		stats:
			prev?.stats && typeof prev.stats === "object" && !Array.isArray(prev.stats)
				? structuredClone(prev.stats)
				: { foldCount: 0, halvingCount: 0, lastFoldAt: 0, lastFoldTokensBefore: 0, lastFoldTokensAfter: 0 },
	});
}

/**
 * Resolves dynamic Anthropic headers once into a pinned model snapshot matching omp 19.4.2
 * (`pi-coding-agent/src/sdk.ts:1833-1837`) so provider-executed tool admission and dispatch
 * ALWAYS observe the exact same resolved headers.
 */
export async function resolveModelForToolCheck(
	model: Model,
	signal?: AbortSignal,
): Promise<{ resolved: Model; headers?: Record<string, string>; ok: boolean }> {
	if (model.api !== "anthropic-messages" || !model.resolveHeaders) {
		return { resolved: model, headers: model.headers, ok: true };
	}
	try {
		const resolvedHeaders = { ...(await model.resolveHeaders(signal)) };
		const resolved: Model = { ...model, resolveHeaders: undefined, headers: resolvedHeaders };
		return { resolved, headers: resolvedHeaders, ok: true };
	} catch {
		return { resolved: model, headers: undefined, ok: false };
	}
}
function scrubMessagesForImmediateDemote(messages: readonly unknown[]): unknown[] {
	const out: unknown[] = [];
	for (const raw of messages) {
		if (!raw || typeof raw !== "object" || (raw as { role?: unknown }).role !== "assistant") {
			out.push(raw);
			continue;
		}
		const msg = raw as Record<string, unknown>;
		const content = Array.isArray(msg.content) ? msg.content : undefined;
		let nextContent = content;
		if (content) {
			const cleaned: unknown[] = [];
			for (const block of content) {
				if (!block || typeof block !== "object") {
					cleaned.push(block);
					continue;
				}
				const b = block as Record<string, unknown>;
				if (b.type === "redactedThinking") continue;
				if (b.type === "thinking" && b.thinkingSignature !== undefined) continue;
				if (b.type === "toolCall" && b.thoughtSignature !== undefined) {
					const { thoughtSignature: _stale, ...rest } = b;
					cleaned.push(rest);
					continue;
				}
				cleaned.push(block);
			}
			if (cleaned.length === 0) continue;
			nextContent = cleaned;
		}
		if (nextContent !== content || msg.providerPayload !== undefined || msg.responseId !== undefined) {
			const copy: Record<string, unknown> = { ...msg, ...(nextContent ? { content: nextContent } : {}) };
			delete copy.providerPayload;
			delete copy.responseId;
			out.push(copy);
		} else {
			out.push(raw);
		}
	}
	return out;
}

/**
 * Enforces the Option A exact-wire refusal-stub invariant on the underlying `AgentSession` at BOTH:
 * 1. Model-change boundaries (`model_changed` / `retry_fallback_applied`), covering native `agent://<id>/model`
 *    writes (`applyAgentModelChange`), `swarm{action:"model"}`, and automatic fallbacks; AND
 * 2. Pre-dispatch (`session.agent.streamFn`), resolving dynamic Anthropic headers once into a pinned
 *    model snapshot and demoting + stripping stubs/signed reasoning before any request leaves if the
 *    model or gateway tool-execution policy changed.
 */
export function installExactWireGuard(session: AgentSession, opts: ExactWireGuardOptions): ExactWireGuardHandle {
	let active = !opts.startDemoted;
	const stubbedNames = new Set(opts.stubbedOwnerTools.map(t => t.name));
	const fallbackNames = opts.fallbackTools.map(t => t.name);
	const hasPinnedEffort =
		opts.hasPinnedEffort ?? (typeof session.configuredThinkingLevel === "function");
	const pinnedEffort = opts.hasPinnedEffort
		? opts.pinnedEffort
		: typeof session.configuredThinkingLevel === "function"
			? session.configuredThinkingLevel()
			: undefined;
	const pinnedCacheKey = session.agent.promptCacheKey;
	let cacheKeyDropped = !active || pinnedCacheKey === undefined;
	const pinnedRouteKey = wireRouteKey(opts.pinnedModel);
	const samePinnedModel = (m: Model | undefined): boolean =>
		!!m && wireRouteKey(m) === pinnedRouteKey;

	const dropHeaderCacheKey = (): void => {
		if (!pinnedCacheKey) return;
		const drop = session.sessionManager?.dropProviderPromptCacheKey;
		if (typeof drop === "function") {
			void drop.call(session.sessionManager, pinnedCacheKey).catch(() => {});
		}
	};

	const retireCacheKey = (): void => {
		if (cacheKeyDropped) return;
		cacheKeyDropped = true;
		session.agent.promptCacheKey = undefined;
		dropHeaderCacheKey();
		opts.onCacheKeyInvalidated?.();
	};

	const recheckEffort = (): void => {
		if (cacheKeyDropped || !hasPinnedEffort || typeof session.configuredThinkingLevel !== "function") return;
		if (session.configuredThinkingLevel() !== pinnedEffort) {
			retireCacheKey();
		}
	};

	// Permanently prevent host model-dependent reconciliation (`reconcileThinkTool`, `#restoreCommittedHead`,
	// `applyActiveToolsByName`) from re-advertising excluded refusal stubs in live tools, standby, or wireTools.
	const origSetTools = session.agent.setTools.bind(session.agent);
	session.agent.setTools = (nextTools => {
		if (active || stubbedNames.size === 0) {
			origSetTools(nextTools);
			return;
		}
		origSetTools(nextTools.filter(t => !stubbedNames.has(t.name)));
	}) as typeof session.agent.setTools;

	const origSetStandbyTools =
		typeof session.agent.setStandbyTools === "function"
			? session.agent.setStandbyTools.bind(session.agent)
			: undefined;
	if (origSetStandbyTools) {
		session.agent.setStandbyTools = (nextStandby => {
			if (active || stubbedNames.size === 0) {
				origSetStandbyTools(nextStandby);
				return;
			}
			origSetStandbyTools(nextStandby.filter(t => !stubbedNames.has(t.name)));
		}) as typeof session.agent.setStandbyTools;
	}

	const origSetWireTools =
		typeof session.agent.setWireTools === "function"
			? session.agent.setWireTools.bind(session.agent)
			: undefined;
	if (origSetWireTools) {
		session.agent.setWireTools = (wire => {
			if (active || !wire || stubbedNames.size === 0) {
				origSetWireTools(wire);
				return;
			}
			const hasStub =
				wire.tools.some(t => stubbedNames.has(t.name)) ||
				wire.standby.some(t => stubbedNames.has(t.name));
			if (!hasStub) {
				origSetWireTools(wire);
				return;
			}
			origSetWireTools({
				...wire,
				tools: wire.tools.filter(t => !stubbedNames.has(t.name)),
				standby: wire.standby.filter(t => !stubbedNames.has(t.name)),
			});
		}) as typeof session.agent.setWireTools;
	}

	const demote = (): void => {
		if (!active) return;
		active = false;
		cacheKeyDropped = true;
		origSetTools(opts.fallbackTools);
		origSetStandbyTools?.([]);
		origSetWireTools?.(undefined);
		session.agent.promptCacheKey = undefined;
		dropHeaderCacheKey();
		if (typeof session.setActiveToolsByName === "function") {
			void session
				.setActiveToolsByName(fallbackNames)
				.then(() => session.forceHeadFold?.())
				.catch(() => {});
		} else if (typeof session.forceHeadFold === "function") {
			void session.forceHeadFold().catch(() => {});
		}
		appendColdPrefixFence(session.sessionManager);
		opts.onDemote?.();
	};

	const recheck = async (candidate: Model, signal?: AbortSignal): Promise<{ dispatchModel: Model; active: boolean }> => {
		if (!active) return { dispatchModel: candidate, active: false };
		if (!samePinnedModel(candidate)) {
			demote();
			return { dispatchModel: candidate, active: false };
		}
		const checked = await resolveModelForToolCheck(candidate, signal);
		const unsafeStub =
			!checked.ok ||
			opts.stubbedOwnerTools.some(t => isProviderExecutedTool(t, checked.resolved, checked.headers));
		if (unsafeStub) {
			demote();
			return { dispatchModel: checked.ok ? checked.resolved : candidate, active: false };
		}
		return { dispatchModel: checked.resolved, active: true };
	};

	const unsub = session.subscribe(ev => {
		if (!active) return;
		if (ev.type === "model_changed" || ev.type === "retry_fallback_applied") {
			if (!samePinnedModel(session.model)) demote();
		} else if (ev.type === "thinking_level_changed") {
			recheckEffort();
		}
	});
	session.addDisposer(unsub);

	const filterInactive = (inactive: readonly Tool[] | undefined): Tool[] | undefined => {
		if (!inactive) return undefined;
		const kept = stubbedNames.size > 0 ? inactive.filter(t => !stubbedNames.has(t.name)) : [...inactive];
		return kept.length > 0 ? kept : undefined;
	};

	// Protect side dispatches (`runEphemeralTurn`, `handoff`) which use `#sideStreamFn` instead of
	// `agent.streamFn` and reconstruct `inactiveTools` from `Agent.#sentToolDefinitions`.
	const origBuildSide =
		typeof session.agent.buildSideRequestContext === "function"
			? session.agent.buildSideRequestContext.bind(session.agent)
			: undefined;
	if (origBuildSide) {
		session.agent.buildSideRequestContext = (async (llmMessages, systemPrompt, signal) => {
			if (active && session.model && !samePinnedModel(session.model)) {
				demote();
			} else if (active) {
				recheckEffort();
			}
			const ctx = await origBuildSide(llmMessages, systemPrompt, signal);
			if (active || stubbedNames.size === 0) return ctx;
			const hasStubActive = Boolean(ctx.tools?.some(t => stubbedNames.has(t.name)));
			const hasStubInactive = Boolean(ctx.inactiveTools?.some(t => stubbedNames.has(t.name)));
			if (!hasStubActive && !hasStubInactive) return ctx;
			return {
				...ctx,
				tools: hasStubActive ? ctx.tools!.filter(t => !stubbedNames.has(t.name)) : ctx.tools,
				inactiveTools: hasStubInactive ? filterInactive(ctx.inactiveTools) : ctx.inactiveTools,
			};
		}) as typeof session.agent.buildSideRequestContext;
	}

	const origStreamFn = session.agent.streamFn;
	session.agent.streamFn = async (streamModel, context, streamOptions) => {
		if (!active) {
			const hasStubActive = stubbedNames.size > 0 && Boolean(context.tools?.some(t => stubbedNames.has(t.name)));
			const hasStubInactive = stubbedNames.size > 0 && Boolean(context.inactiveTools?.some(t => stubbedNames.has(t.name)));
			if (hasStubActive || hasStubInactive) {
				const filteredTools = hasStubActive ? context.tools!.filter(t => !stubbedNames.has(t.name)) : context.tools;
				const filteredInactive = hasStubInactive ? filterInactive(context.inactiveTools) : context.inactiveTools;
				const curTools = session.agent.state?.tools;
				if (Array.isArray(curTools) && curTools.some(t => stubbedNames.has(t.name))) {
					origSetTools(curTools.filter(t => !stubbedNames.has(t.name)));
				}
				return origStreamFn(
					streamModel,
					{ ...context, tools: filteredTools, inactiveTools: filteredInactive },
					{ ...streamOptions, promptCacheKey: undefined },
				);
			}
			return origStreamFn(streamModel, context, streamOptions);
		}
		const res = await recheck(streamModel, streamOptions?.signal);
		if (!res.active) {
			const safeTools = session.agent.normalizedTools().filter(t => !stubbedNames.has(t.name));
			const safeInactive = filterInactive(context.inactiveTools);
			const safeMessages = scrubMessagesForImmediateDemote(context.messages) as typeof context.messages;
			return origStreamFn(
				res.dispatchModel,
				{ ...context, tools: safeTools, inactiveTools: safeInactive, messages: safeMessages },
				{ ...streamOptions, promptCacheKey: undefined },
			);
		}
		recheckEffort();
		const effectiveOptions =
			cacheKeyDropped && pinnedCacheKey !== undefined && streamOptions?.promptCacheKey === pinnedCacheKey
				? { ...streamOptions, promptCacheKey: undefined }
				: streamOptions;
		return origStreamFn(res.dispatchModel, context, effectiveOptions);
	};

	return {
		get active(): boolean {
			return active;
		},
		demote,
		recheckEffort,
		recheck,
	};
}

/**
 * Whether reviving an inherited-prefix autobio worker must append a cold-prefix fence before
 * initializing extensions: true whenever the transcript previously used Option A exact wire cache
 * and this revival cannot use it (including stopped-worker model changes where `sameModel` is false),
 * or whenever the revival target model differs from the transcript's latest recorded model.
 */
export function revivalNeedsColdPrefixFence(
	plan: { hadExactWireCache?: boolean; actualBranchModel?: string } | undefined,
	exactWireCache: boolean,
	targetModelKey: string,
): boolean {
	if (!plan || exactWireCache) return false;
	if (plan.hadExactWireCache) return true;
	return !!plan.actualBranchModel && plan.actualBranchModel !== targetModelKey;
}

class HostWorkerSession implements WorkerSession {
	readonly #s: AgentSession;
	readonly #binding: CoordinatorBinding;
	readonly #host: WorkerRegistration;
	readonly #eventBus: ExtensionAPI["events"];
	readonly #onOwnedUsage?: (bill: RequestBill, kind?: UsageKind) => void;
	readonly #checkSwarmSpend?: () => SpendRefusal | undefined;
	readonly #exactWire?: ExactWireGuardHandle;
	readonly forkPinEntryId?: string;
	readonly mergeFromEntryId?: string;
	readonly inheritedPrefix?: boolean;

	constructor(session: AgentSession, binding: CoordinatorBinding, host: WorkerRegistration, extra: HostWorkerExtra) {
		this.#s = session;
		this.#binding = binding;
		this.#host = host;
		this.#eventBus = extra.eventBus;
		this.#onOwnedUsage = extra.onOwnedUsage;
		this.#checkSwarmSpend = extra.checkSwarmSpend;
		this.#exactWire = extra.exactWire;
		this.forkPinEntryId = extra.forkPinEntryId;
		this.mergeFromEntryId = extra.mergeFromEntryId;
		this.inheritedPrefix = extra.inheritedPrefix;
	}
	get agentId(): string {
		return this.#host.id;
	}
	get sessionId(): string {
		return this.#s.sessionManager.getSessionId();
	}
	get sessionFile(): string | undefined {
		return this.#s.sessionFile;
	}
	get model(): ModelInfo | undefined {
		return this.#s.model;
	}
	get thinkingLevel(): string | undefined {
		return this.#s.thinkingLevel ?? undefined;
	}
	get isStreaming(): boolean {
		return this.#s.isStreaming;
	}
	get isRunActive(): boolean {
		return this.#s.isRunActive;
	}
	get wakeSources(): WakeSources | undefined {
		return this.#s.wakeSources;
	}
	get hasBackgroundWork(): boolean {
		return !!this.#s.wakeSources || this.#host.hasOwnerWork();
	}
	get hasPendingSteering(): boolean {
		return this.#s.getQueuedMessages().steering.length > 0;
	}
	get costCapRefusal(): { readonly message: string } | undefined {
		return this.#s.costCapRefusal;
	}
	prompt(text: string): Promise<unknown> {
		return this.#s.prompt(text);
	}
	steer(text: string, images?: readonly ImageAttachment[], onAdmitted?: () => void): Promise<boolean> {
		return this.#s.prompt(text, {
			streamingBehavior: "steer",
			images: images?.length ? ([...images] as ImageContent[]) : undefined,
			expandPromptTemplates: false,
			runCommands: false,
			throwOnDrop: true,
			onPromptAdmitted: onAdmitted,
		});
	}
	sendCustomMessage(message: CustomWakeMessage, options: { deliverAs: "aside" }): Promise<boolean> {
		return this.#s.sendCustomMessage(message, options);
	}
	abort(): Promise<void> {
		return this.#s.abort();
	}
	waitForIdle(): Promise<void> {
		return this.#s.waitForIdle();
	}
	waitForStreamEnd(): Promise<void> {
		return this.#s.waitForStreamEnd();
	}
	async setModelTemporary(model: ModelInfo, effort?: string): Promise<void> {
		const host = this.#binding.hostModel(model);
		if (!host) throw new Error(`model ${model.provider}/${model.id} is not available`);
		const checked = this.#exactWire ? await this.#exactWire.recheck(host) : undefined;
		await this.#s.setModelTemporary(checked?.dispatchModel ?? host, effort as Parameters<AgentSession["setModelTemporary"]>[1]);
	}
	setThinkingLevel(effort: string | undefined): void {
		this.#s.setThinkingLevel(effort as Parameters<AgentSession["setThinkingLevel"]>[0]);
		this.#exactWire?.recheckEffort();
	}
	subscribe(listener: (event: WorkerEvent) => void): () => void {
		return this.#s.subscribe(ev => listener(ev as WorkerEvent));
	}
	getLastAssistantMessage(): HostMessage | undefined {
		return this.#s.getLastAssistantMessage() as HostMessage | undefined;
	}
	branchEntries(): readonly TranscriptEntry[] {
		return this.#s.sessionManager.getBranch() as unknown as TranscriptEntry[];
	}
	cancelBackgroundWork(): void {
		this.#host.cancelJobs();
	}
	async summarizeRange(request: RangeSummaryRequest): Promise<RangeSummaryResult> {
		if (this.#s.isDisposed) return { status: "blocked", reason: "worker session is disposed" };
		const ac = new AbortController();
		const onAbort = () => ac.abort();
		if (request.signal) {
			if (request.signal.aborted) return { status: "aborted", reason: "aborted" };
			request.signal.addEventListener("abort", onAbort, { once: true });
		}
		let pending: Promise<RangeSummaryResult> | undefined;
		let spendBlocked = false;
		try {
			this.#eventBus.emit(SUMMARIZE_RANGE_EVENT, {
				version: 1,
				sessionId: this.sessionId,
				options: {
					fromEntryId: request.fromEntryId,
					toEntryId: request.toEntryId,
					budgetTokens: request.budgetTokens,
					focus: request.focus,
					personaName: request.personaName,
					signal: ac.signal,
					onUsage: (usage: RequestUsage, model: Model) => {
						this.#onOwnedUsage?.({ provider: model.provider, model: model.id, usage }, "own");
						if (this.#checkSwarmSpend?.()) {
							spendBlocked = true;
							ac.abort();
						}
					},
				},
				respond: (p: Promise<RangeSummaryResult>) => {
					if (!pending) pending = p;
				},
			});
			if (!pending) {
				return {
					status: "blocked",
					reason: "worker's omp-autobio did not handle summarize-range (requires omp-autobio >= 0.2.0)",
				};
			}
			const result = await pending;
			if (spendBlocked && result.status === "aborted") {
				return { status: "blocked", reason: this.#checkSwarmSpend?.()?.message ?? "swarm spend ceiling reached during merge" };
			}
			return result;
		} finally {
			request.signal?.removeEventListener("abort", onAbort);
		}
	}
	stop(): Promise<void> {
		return this.#host.dispose(true);
	}
	dispose(): Promise<void> {
		return this.#host.dispose();
	}
}

const loggedMissing = new Set<string>();

type WorkerBus = ExtensionAPI["events"];

type BillSink = (bill: RequestBill, kind: UsageKind) => void;
type Owner = { ref: AgentRef; bill: BillSink; children: Set<AgentRef>; costGate?: AgentSession["costGate"] };

// The compiled host does not expose a runtime import for the mirror class.
export function isRemoteScoutSession(session: AgentRef["session"] | undefined): session is RemoteAgentSession {
	return !!session && "home" in session && typeof session.home === "string"
		&& "applyEntries" in session && typeof session.applyEntries === "function"
		&& "close" in session && typeof session.close === "function";
}

/** Use the host's request guard, including retries and auxiliary calls, in every worker tree. */
class SwarmWorkerCostGate extends CostGate {
	constructor(settings: Settings, initialSpend: number, readonly swarmCheck: () => CostCapRefusal | undefined, warn: (message: string) => void) {
		super(settings, initialSpend, warn);
	}

	override get capped(): boolean {
		return true;
	}

	override check(): CostCapRefusal | undefined {
		return this.swarmCheck() ?? super.check();
	}
}

const WORKER_SCOUT_HOOK = "<inline-0>";

/** Keep durable entry identities across native park/reopen and mirror replacements. */
class ScoutJournal {
	constructor(readonly seen: Set<string>, readonly since: number, readonly bill: BillSink, readonly log: (line: string) => void) {}

	record(id: string, entry: RequestBill): void {
		if (this.seen.has(id)) return;
		this.seen.add(id);
		reportBill(this.bill, this.log, entry, "scout");
	}

	scan(entries: readonly SessionEntry[]): void {
		for (const entry of entries) {
			// A discarded assistant is already billed from its raw message_end.
			if (entry.type !== "model_usage" || entry.purpose === "discarded-turn" || this.seen.has(entry.id)) continue;
			if (Date.parse(entry.timestamp) >= this.since) this.record(entry.id, entry);
		}
	}
}

function reportBill(bill: BillSink, log: (line: string) => void, entry: RequestBill, kind: UsageKind): void {
	try { bill(entry, kind); } catch (error) { log(`omp-agy-swarm: model usage accounting failed: ${String(error)}`); }
}

type AuxUsageSubscriber = (entryId: string, usage: RequestBill) => void;
interface AuxUsageDispatch {
	readonly original: SessionManager["appendModelUsage"];
	readonly subscribers: Set<AuxUsageSubscriber>;
}
const auxUsageDispatchers = new WeakMap<SessionManager, AuxUsageDispatch>();

/**
 * Stateless eval and other auxiliary calls are journaled, not assistant events.
 * Uses a single per-SessionManager subscriber Set so rotating runtimes can subscribe/unsubscribe
 * in any order without chaining wrappers or retaining archived runtimes.
 */
export function observeAuxiliaryUsage(
	manager: SessionManager,
	bill: BillSink,
	log: (line: string) => void,
	journal?: ScoutJournal,
): () => void {
	let dispatch = auxUsageDispatchers.get(manager);
	if (!dispatch) {
		const original = manager.appendModelUsage;
		const subscribers = new Set<AuxUsageSubscriber>();
		const wrapped: typeof original = function (usage, owner) {
			const entryId = original.call(manager, usage, owner);
			if (entryId !== undefined) {
				for (const sub of [...subscribers]) sub(entryId, usage);
			}
			return entryId;
		};
		manager.appendModelUsage = wrapped;
		dispatch = { original, subscribers };
		auxUsageDispatchers.set(manager, dispatch);
	}
	const subscriber: AuxUsageSubscriber = (entryId, usage) => {
		if (journal) journal.record(entryId, usage);
		else reportBill(bill, log, usage, "own");
	};
	dispatch.subscribers.add(subscriber);
	// Auto-prewalk can journal before the first started frame.
	if (journal) journal.scan(manager.getEntriesView());
	return () => {
		const cur = auxUsageDispatchers.get(manager);
		if (!cur) return;
		cur.subscribers.delete(subscriber);
		if (cur.subscribers.size === 0) {
			manager.appendModelUsage = cur.original;
			auxUsageDispatchers.delete(manager);
		}
	};
}
/** One observer per swarm. Registry refs, not the spelling of ids, establish ownership. */
class ScoutUsage {
	readonly #registry = AgentRegistry.global();
	readonly #roots = new Map<string, Owner>();
	readonly #paths = new WeakMap<AgentRef, Owner>();
	/** Host 19.1 publishes the same request object synchronously on the native bus. */
	readonly #sources = new WeakMap<object, AgentRef>();
	readonly #requests = new WeakSet<object>();
	readonly #aux = new Map<AgentRef, () => void>();
	readonly #journalEntries = new Map<string, Set<string>>();
	readonly #scoutHomes = new WeakMap<AgentRef, RemoteAgentSession["home"]>();
	readonly #retiring = new Map<string, AgentRef>();
	readonly #off: (() => void)[];
	#main: Owner | undefined;
	#mainSid: string | undefined;

	constructor(bus: WorkerBus, readonly log: (line: string) => void) {
		this.#off = [
			this.#registry.onChange(({ type, ref }) => {
				if (type === "registered") {
					this.#retiring.delete(ref.id);
					this.#own(ref);
					if (ref.status === "parked" || ref.status === "aborted") this.#fenceColdRevival(ref);
				} else if (type === "status_changed") this.#fenceColdRevival(ref);
				else if (type === "removed") {
					this.#paths.get(ref)?.children.delete(ref);
					// A worker unregisters before draining jobs; keep its journal hook
					// through disposal rather than unhooking on loss of visibility.
					if (this.#roots.get(ref.id)?.ref !== ref && !this.#scoutHomes.has(ref)) {
						this.#aux.get(ref)?.();
						this.#aux.delete(ref);
					}
				}
			}),
			bus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
				const frame = data as SubagentLifecyclePayload;
				if (frame.status !== "started") {
					this.#retiring.delete(frame.id);
					return;
				}
				const ref = this.#registry.get(frame.id);
				if (!ref || (frame.sessionFile && frame.sessionFile !== ref.sessionFile)) return;
				let owner = this.#own(ref);
				if (!owner && frame.agent === "scout" && this.#main && ref.parentId === this.#main.ref.id
					&& this.#registry.get(ref.parentId) === this.#main.ref
					&& this.#main.ref.session instanceof AgentSession
					&& this.#main.ref.session.sessionManager.getSessionId() === this.#mainSid) {
					owner = this.#main;
					this.#paths.set(ref, owner);
				}
				if (!owner || this.#aux.has(ref)) return;
				const session = ref.session;
				if (!(session instanceof AgentSession) && !isRemoteScoutSession(session)) return;
				this.#scoutHomes.set(ref, session instanceof AgentSession ? "main" : session.home);
				const transcript = session.sessionManager.getSessionId();
				let seen = this.#journalEntries.get(transcript);
				if (!seen) this.#journalEntries.set(transcript, seen = new Set());
				const journal = new ScoutJournal(seen, ref.createdAt, owner.bill, this.log);
				if (!(session instanceof AgentSession)) {
					// The bridge mirrors entries only under a watch. Usage-only deltas
					// don't emit a session event, so account at the delta itself.
					const apply = session.applyEntries;
					const close = session.close;
					const onEntries: typeof apply = delta => {
						apply.call(session, delta);
						if (!session.closed) journal.scan(delta.entries);
					};
					const onClose: typeof close = reason => {
						close.call(session, reason);
						off();
						if (this.#aux.get(ref) === off) this.#aux.delete(ref);
					};
					session.applyEntries = onEntries;
					session.close = onClose;
					// Establish a watch; the usage entries arrive independently.
					const off = () => {
						if (session.applyEntries === onEntries) session.applyEntries = apply;
						if (session.close === onClose) session.close = close;
						unwatch();
					};
					const unwatch = session.subscribe(() => {});
					this.#aux.set(ref, off);
					journal.scan(session.sessionManager.getEntries());
					return;
				}
				const offUsage = observeAuxiliaryUsage(session.sessionManager, owner.bill, this.log, journal);
				// The native monitor attaches after its started frame. Pin the
				// emitter's actual generation before the coordinator sees its bill.
				const offSource = session.subscribe(event => {
					if (event.type === "message_end" && event.message.role === "assistant")
						this.#sources.set(event.message, ref);
				});
				const off = () => { offUsage(); offSource(); };
				this.#aux.set(ref, off);
				session.addDisposer(() => {
					off();
					if (this.#aux.get(ref) === off) this.#aux.delete(ref);
				});
			}),
			bus.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
				const frame = data as SubagentEventPayload;
				const event = frame.event;
				if (event?.type !== "message_end" || event.message.role !== "assistant" || !event.message.usage) return;
				if (this.#requests.has(event.message)) return;
				const ref = this.#sources.get(event.message) ?? this.#registry.get(frame.id) ?? this.#retiring.get(frame.id);
				if (!ref || ref.id !== frame.id || event.message.timestamp < ref.createdAt) return;
				const owner = this.#own(ref);
				if (!owner) return;
				this.#requests.add(event.message);
				reportBill(owner.bill, this.log, event.message, "scout");
			}),
		];
	}

	#fenceColdRevival(ref: AgentRef): void {
		const owner = this.#paths.get(ref);
		if (!owner || owner === this.#main) return;
		const session = ref.session;
		const home = this.#scoutHomes.get(ref);
		if (!session && (ref.status === "aborted" || (ref.status === "parked" && home === undefined))) {
			// An aborted ref or a scout parked before its home was observed has
			// no known warm reviver. Native cold revival would use Main's gate.
			if (home !== undefined) this.#retiring.set(ref.id, ref);
			this.#registry.unregister(ref.id, ref);
		} else if (ref.status === "running" && session && owner.costGate) {
			// Warm revival retains the worker's gate and the original home.
			// After a thread loss the host can cold-revive the same parked ref;
			// SDK publishes this attachment before ensureLive returns a handle.
			const wrongGate = session instanceof AgentSession && session.costGate !== owner.costGate;
			const wrongHome = isRemoteScoutSession(session) && home !== undefined && session.home !== home;
			if (wrongGate || wrongHome) this.#registry.unregister(ref.id, ref);
		}
	}

	#own(ref: AgentRef): Owner | undefined {
		const prior = this.#paths.get(ref);
		if (prior || !ref.parentId) return prior;
		let id: string | undefined = ref.parentId;
		let parent: AgentRef | undefined;
		const visited = new Set([ref.id]);
		while (id !== undefined && !visited.has(id)) {
			visited.add(id);
			parent = this.#registry.get(id);
			const root = this.#roots.get(id);
			// The worker reserves its id until disposal/reaping completes. A
			// late child can register after we unpublish that exact root.
			const owner = root && (!parent || parent === root.ref) ? root : parent && this.#paths.get(parent);
			if (owner) {
				this.#paths.set(ref, owner);
				if (owner !== this.#main) owner.children.add(ref);
				return owner;
			}
			id = parent?.parentId;
		}
		return undefined;
	}

	coordinator(sid: string, bill: BillSink): void {
		const ref = this.#registry.get(MAIN_AGENT_ID);
		if (!(ref?.session instanceof AgentSession) || ref.session.sessionManager.getSessionId() !== sid) {
			this.log("omp-agy-swarm: Main usage observer could not bind to the coordinator's native session");
			return;
		}
		this.#mainSid = sid;
		this.#main = { ref, bill, children: new Set() };
		const manager = ref.session.sessionManager;
		this.#off.push(observeAuxiliaryUsage(manager, (usage, kind) => {
			if (manager.getSessionId() === sid) bill(usage, kind);
		}, this.log));
	}

	worker(ref: AgentRef, raw: AgentSession, bill: BillSink): Owner {
		const owner: Owner = { ref, bill, children: new Set(), costGate: raw.costGate };
		this.#roots.set(ref.id, owner);
		const offUsage = observeAuxiliaryUsage(raw.sessionManager, bill, this.log);
		const offDirect = raw.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant") reportBill(bill, this.log, event.message, "own");
		});
		this.#aux.set(ref, () => { offUsage(); offDirect(); });
		return owner;
	}

	async release(owner: Owner, lifecycle: AgentLifecycleApi, jobs: AsyncJobManager | undefined, tombstone: boolean): Promise<void> {
		const deadlineAt = Date.now() + TIMING.killStopMs;
		try {
			let failed: PromiseRejectedResult | undefined;
			while (owner.children.size) {
				const children = [...owner.children];
				owner.children.clear();
				const stopped = await Promise.allSettled(children.map(async child => {
					if (this.#registry.get(child.id) !== child) return;
					const session = child.session;
					try {
						jobs?.cancelAll({ ownerId: child.id });
						await lifecycle.release(child.id, child, { tombstone });
						if (session instanceof AgentSession) {
							await session.waitForIdle();
							if (!session.isDisposed) throw new Error(`Scout "${child.id}" did not dispose.`);
						}
						const current = this.#registry.get(child.id);
						if (jobs && (!current || current === child)) {
							const { completion } = await jobs.cancelAndReapOwnerJobs(child.id, deadlineAt);
							await completion;
						}
					} finally {
						this.#registry.unregister(child.id, child);
					}
				}));
				failed ??= stopped.find(r => r.status === "rejected");
			}
			if (failed) throw failed.reason;
		} finally {
			if (this.#roots.get(owner.ref.id) === owner) this.#roots.delete(owner.ref.id);
			this.#aux.get(owner.ref)?.();
			this.#aux.delete(owner.ref);
		}
	}

	close(): void {
		for (const off of this.#off) off();
		for (const off of this.#aux.values()) off();
		this.#aux.clear();
		this.#journalEntries.clear();
		this.#retiring.clear();
		this.#roots.clear();
		this.#main = undefined;
	}
}

/** Do not re-prompt Main from a terminal hook while the root is disposing or aborting. */
export function mainCanResume(sid: string): boolean {
	const main = AgentRegistry.global().get(MAIN_AGENT_ID)?.session;
	return main instanceof AgentSession && main.sessionManager.getSessionId() === sid && !main.isDisposed && !main.isAborting;
}
// Cover the async gap before the SDK CAS, and keep a stopped id unavailable until
// release completes (Tray's native stop path does not pass an exact ref).
const reservedIds = new Set<string>();

class RegistryIdOccupied extends Error {}

class WorkerRegistration {
	readonly #registry: AgentRegistryApi;
	readonly #lifecycle: AgentLifecycleApi;
	readonly #jobs: AsyncJobManager | undefined;
	readonly #options: CreateWorkerOptions;
	readonly #coordinatorId: string;
	readonly #identity: WorkerIdentity;
	readonly #unwatch: () => void;
	#ref: AgentRef | undefined;
	#raw: AgentSession | undefined;
	#rawDisposal: Promise<void> | undefined;
	#hostClose: Promise<void> | undefined;
	#bridge: HubBridge | undefined;
	#unsubscribe: (() => void) | undefined;
	#owner: "local" | "hostKill" | "hostRemove" | undefined;
	#disposal: Promise<void> | undefined;
	#constructionDone = false;
	#retired = false;
	#hostDone: { promise: Promise<void>; resolve: () => void } | undefined;
	#externalReleaseHook = false;
	#releaseNotified = false;
	#usageOwner: Owner | undefined;
	#localKill = false;

	constructor(registry: AgentRegistryApi, lifecycle: AgentLifecycleApi, options: CreateWorkerOptions, identity: WorkerIdentity, coordinatorId: string, jobs: AsyncJobManager | undefined) {
		this.#registry = registry;
		this.#lifecycle = lifecycle;
		this.#jobs = jobs;
		this.#options = options;
		this.#coordinatorId = coordinatorId;
		this.#identity = identity;
		this.#unwatch = registry.onChange(({ type, ref }) => {
			if (ref.id !== identity.agentId) return;
			const killed = ref.status === "aborted" && !ref.session;
			if (!this.#ref) {
				if (ref.sessionFile !== identity.sessionFile || (type !== "registered" && !(type === "status_changed" && killed))) return;
				this.#ref = ref;
				if (!killed) {
					lifecycle.adopt(ref.id, { idleTtlMs: 0, onRelease: () => this.#released() }, ref);
					this.#externalReleaseHook = true;
					if (options.signal.aborted) this.#cancel();
					return;
				}
			}
			if (this.#owner) return;
			if (ref === this.#ref && killed && (type === "status_changed" || type === "registered")) {
				this.#owner = "hostKill";
				this.#hostDone = Promise.withResolvers<void>();
				// Remove the tombstone while the native release still excludes cold revival.
				queueMicrotask(() => registry.unregister(ref.id, ref));
				try {
					options.onHostKill(identity);
				} finally {
					this.#jobs?.cancelAll({ ownerId: ref.id });
					this.#quiesce(true);
					// The terminal registry event fences swarm tools before the host awaits
					// tombstone persistence. Start native suppression in that same fence.
					this.#raw?.beginDispose();
				}
			} else if (this.#raw && ((type === "removed" && ref === this.#ref) || (type === "registered" && ref !== this.#ref))) {
				// Before attach, SDK's own failed initialization also emits "removed".
				this.#normalDisposal(type === "removed");
			}
		});
		options.signal.addEventListener("abort", this.#cancel, { once: true });
	}

	get id(): string {
		return this.#identity.agentId;
	}

	get registered(): boolean {
		return this.#ref !== undefined;
	}

	readonly #cancel = (): void => {
		// If the SDK has not registered yet, the observer above fences a late registration.
		if (this.#ref) void this.dispose().catch(() => {});
	};

	#ownsRef(): boolean {
		return this.#ref !== undefined && this.#registry.get(this.id) === this.#ref;
	}

	check(): void {
		this.#options.signal.throwIfAborted();
		if (this.#owner || !this.#ownsRef() || !this.#raw || this.#ref?.session !== this.#raw || this.#raw.isDisposed)
			throw new Error(`Agent "${this.id}" was stopped or replaced during session initialization.`);
	}

	attach(raw: AgentSession, events: WorkerBus, usage: ScoutUsage | undefined): void {
		this.#raw = raw;
		this.check();
		const ref = this.#ref;
		if (!ref) throw new Error(`Agent "${this.id}" did not register.`);
		const bill = this.#options.onOwnedUsage;
		if (bill) this.#usageOwner = usage?.worker(ref, raw, bill);
		const bridge = this.#bridge = new HubBridge({
			id: ref.id, name: this.#options.name, role: this.#options.role,
			brief: this.#options.brief, sessionFile: raw.sessionFile, bus: events,
			ownsRef: () => this.#ownsRef(),
			activity: text => this.#registry.setActivity(ref.id, text, ref),
			model: () => {
				const model = raw.model;
				const identity = model ? `${model.provider}/${model.id}` : undefined;
				const effort = raw.thinkingLevel ?? undefined;
				const serving = raw.servingModel;
				if (serving?.isFallback) return {
					resolvedModel: serving.selector, resolvedModelIdentity: serving.modelIdentity,
					resolvedModelIsFallback: true,
					resolvedThinkingLevel: serving.thinkingLevel, contextWindow: serving.contextWindow ?? undefined,
				};
				return {
					resolvedModel: identity && effort ? `${identity}:${effort}` : identity,
					resolvedModelIdentity: identity, resolvedThinkingLevel: effort, contextWindow: model?.contextWindow ?? undefined,
				};
			},
			occupiedContext: usageContextTokens,
		});
		const sync = this.#registry.syncSessionStatus(ref.id, raw);
		const listen = raw.subscribe(ev => bridge.event(ev));
		const runState = (state: "running" | "idle"): void => {
			if (state === "running") bridge.start(raw.runStartedAt ?? Date.now());
			else bridge.idle();
		};
		const run = raw.subscribeRunState(runState);
		this.#unsubscribe = () => { sync(); listen(); run(); };
		// The SDK's core dispose is memoized, but its wrapper is not. Capture a
		// single completion before beginDispose fires, whoever called raw.dispose.
		const dispose = raw.dispose.bind(raw);
		raw.dispose = options => {
			if (this.#rawDisposal) return this.#rawDisposal;
			const done = Promise.withResolvers<void>();
			this.#rawDisposal = done.promise;
			this.#jobs?.cancelAll({ ownerId: ref.id });
			void dispose(options).catch(async err => {
				// Fence the old transcript writer even on a failed native teardown.
				// The failure still cannot authorize destructive workspace cleanup.
				raw.sessionManager.seal();
				await Promise.allSettled([raw.sessionManager.close(), raw.abort().catch(() => {}).then(() => raw.waitForIdle())]);
				throw err;
			}).finally(async () => {
				// Dispose fences new admission and drains tool handlers. Re-scan
				// owner jobs afterwards; cancellation alone does not reap them.
				if (this.#jobs) {
					const { completion } = await this.#jobs.cancelAndReapOwnerJobs(ref.id, Date.now() + TIMING.killStopMs);
					await completion;
				}
				if (this.#usageOwner) await usage?.release(this.#usageOwner, this.#lifecycle, this.#jobs, this.#localKill || this.#owner === "hostKill");
			}).then(done.resolve, done.reject);
			return done.promise;
		};
		raw.addDisposer(() => this.#normalDisposal());
		const state = raw.runStartedAt === undefined ? "idle" : "running";
		this.#registry.setStatus(ref.id, state, ref);
		runState(state);
	}

	constructionDone(): void {
		if (this.#constructionDone) return;
		this.#constructionDone = true;
		this.#options.signal.removeEventListener("abort", this.#cancel);
		// A synchronous registry subscriber can stop the unattached ref before our
		// adoption callback is installed. SDK construction has now also unwound.
		if (this.#owner === "hostKill" && !this.#externalReleaseHook) void this.#released();
		if (this.#retired) reservedIds.delete(this.id.toLowerCase());
	}

	hasOwnerWork(): boolean {
		if (!this.#jobs) return false;
		const filter = { ownerId: this.id };
		return this.#jobs.getRunningJobs(filter).length > 0 || this.#jobs.hasPendingDeliveries(filter);
	}

	/**
	 * Drops the results first: omp reports a cancelled shell job to its owner, which would wake it,
	 * and a job that just ended may still have its result queued.
	 */
	cancelJobs(): void {
		if (!this.#jobs) return;
		const filter = { ownerId: this.id };
		this.#jobs.acknowledgeDeliveries(this.#jobs.getAllJobs(filter).map(job => job.id));
		this.#jobs.cancelAll(filter);
	}

	#quiesce(killed = false, removed = false): void {
		this.#unwatch();
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#bridge?.close(killed, removed ? () => this.#registry.get(this.id) === undefined : undefined);
		this.#bridge = undefined;
	}

	#retire(): void {
		if (this.#retired) return;
		this.#retired = true;
		if (this.#ref && this.#ownsRef()) this.#registry.unregister(this.id, this.#ref);
		if (this.#constructionDone) reservedIds.delete(this.id.toLowerCase());
	}

	#normalDisposal(removed = false): void {
		if (this.#owner) return;
		this.#owner = "hostRemove";
		const main = this.#registry.get(MAIN_AGENT_ID)?.session;
		const rootClosing = main instanceof AgentSession && main.isDisposed && main.sessionManager.getSessionId() === this.#coordinatorId;
		const raw = this.#raw;
		// A standalone beginDispose or registry removal might not have called
		// dispose yet. Start it after the synchronous disposal fence returns.
		const closed = this.#hostClose = Promise.resolve().then(async () => {
			await raw?.dispose();
			await raw?.waitForIdle();
		});
		void closed.then(() => this.#retire(), () => this.#retire());
		try {
			this.#options.onHostDispose(this.#identity, rootClosing, closed);
		} finally {
			this.#quiesce(false, removed);
			if (this.#ref && this.#ownsRef()) this.#registry.unregister(this.id, this.#ref);
		}
	}

	async #released(): Promise<void> {
		if (this.#owner === "local" || this.#releaseNotified) return;
		this.#releaseNotified = true;
		if (this.#owner !== "hostKill") {
			this.#normalDisposal();
			return;
		}
		this.#retire();
		this.#hostDone?.resolve();
		// Runtime waits for creation outside this hook before probing idle.
		this.#options.onHostRelease(async () => {
			const raw = this.#raw;
			if (!raw) return;
			if (!raw.isDisposed) throw new Error(`Agent "${this.id}" did not dispose.`);
			await this.#rawDisposal;
			await raw.waitForIdle();
		});
	}

	dispose(kill = false): Promise<void> {
		if (this.#disposal) return this.#disposal;
		if (this.#hostDone) return this.#hostDone.promise.then(() => this.#raw?.waitForIdle());
		if (this.#hostClose) return this.#hostClose;
		this.#owner = "local";
		this.#localKill = kill;
		const settled = Promise.withResolvers<void>();
		this.#disposal = settled.promise;
		this.#quiesce(kill);
		const raw = this.#raw;
		const ref = this.#ref;
		const stop = async (): Promise<void> => {
			if (kill && raw) {
				// Fence the native aside queue, too: abort alone can start a fresh
				// loop for a stranded aside before disposal begins.
				if (ref) this.#registry.unregister(this.id, ref);
				raw.beginDispose();
				this.#jobs?.cancelAll({ ownerId: this.id });
				const abort = raw.abort().then(() => ({ ok: true as const }), err => ({ ok: false as const, err }));
				await raceTimeout(abort, TIMING.killStopMs / 2, undefined, { unref: true });
				await raw.dispose();
				const result = await abort;
				if (!result.ok) throw result.err;
			} else if (ref) {
				const release = this.#lifecycle.release(this.id, ref);
				this.#registry.unregister(this.id, ref);
				await release;
			}
			const session = this.#raw;
			if (session && !session.isDisposed) await session.dispose();
			await this.#rawDisposal;
			await session?.waitForIdle();
		};
		void stop().then(
			() => { this.#retire(); settled.resolve(); },
			err => { this.#retire(); settled.reject(err); },
		);
		return settled.promise;
	}
}

/** Host registration is identical in TUI, RPC, print and JSON. */
export function createSessionFactory(binding: CoordinatorBinding, events: WorkerBus, log: (line: string) => void): SessionFactory {
	let manager: AsyncJobManager | undefined;
	let usage: ScoutUsage | undefined;
	const sid = binding.sessionId;
	let factoryDisposal: Promise<void> | undefined;
	let leasedSettings: Settings | undefined;
	let releasePrintWake: (() => void) | undefined;
	return {
		setPrintWake(active) {
			const settings = active && binding.headless ? binding.settings : undefined;
			if (leasedSettings === settings) return;
			releasePrintWake?.();
			leasedSettings = settings;
			releasePrintWake = settings ? leasePrintWake(settings, cfgAsyncPrintWake) : undefined;
		},
		observeCoordinatorUsage(onUsage) {
			(usage ??= new ScoutUsage(events, log)).coordinator(sid, onUsage);
		},
		dispose(deadlineAt) {
			if (!factoryDisposal) {
				releasePrintWake?.();
				releasePrintWake = undefined;
				leasedSettings = undefined;
				factoryDisposal = (manager?.dispose({ timeoutMs: Math.max(0, deadlineAt - Date.now()) }) ?? Promise.resolve())
					.then(() => {}).finally(() => usage?.close());
			}
			return factoryDisposal;
		},
		async attachProfile(o: AttachProfileOptions): Promise<void> {
			const coordinatorId = binding.sessionId;
			const autobioHost = findAutobioExtension(coordinatorId, events);
			if (!autobioHost) throw new WorkerAutobioError("omp-autobio is not loaded in this omp session");
			const parsed = validateAutobioProfileFile(o.profilePath);
			if (parsed.name !== o.profileName) {
				throw new WorkerAutobioError(
					`autobio profile "${o.profilePath}" declares name "${parsed.name}", expected "${o.profileName}"`,
				);
			}
			const sessionManager = await SessionManager.open(o.file, undefined, undefined, {
				throwIfMissing: true,
				initialCwd: o.cwd,
				suppressBreadcrumb: true,
			});
			try {
				if (sessionManager.getSessionId() !== o.conversationId) {
					throw new WorkerAutobioError(
						`the transcript's conversation ${sessionManager.getSessionId()} does not match ${o.conversationId}`,
					);
				}
				if (!sameRealPath(sessionManager.getCwd(), o.cwd)) {
					throw new WorkerAutobioError(
						`the transcript's cwd ${sessionManager.getCwd()} does not match the workspace ${o.cwd}`,
					);
				}
				const existingCfg = effectiveAutobioConfig(
					sessionManager.getBranch() as readonly { type?: string; customType?: string; data?: unknown }[],
				);
				const nextOverrides: Record<string, unknown> = { ...(existingCfg?.overrides ?? {}) };
				delete nextOverrides.personaName;
				if (!autobioHost.supportsPauseNudge) delete nextOverrides.pauseNudgeMode;
				sessionManager.appendCustomEntry(AUTOBIO_CONFIG_ENTRY_TYPE, {
					version: 1,
					enabled: true,
					agentProfile: { name: o.profileName, path: o.profilePath },
					overrides: {
						...nextOverrides,
						enableInSubagents: true,
						profileReadOnly: false,
						headConversationTokens: 0,
						...(autobioHost.supportsPauseNudge ? { pauseNudgeMode: "nudge-only" } : {}),
					},
				});
				appendColdPrefixFence(sessionManager);
				if (o.wasInheritedPrefix) {
					const headerKey = sessionManager.getHeader()?.providerPromptCacheKey;
					if (headerKey) {
						await sessionManager.dropProviderPromptCacheKey(headerKey).catch(() => {});
					}
				}
				await sessionManager.flush();
				const flushedId = sessionManager.getSessionId();
				const flushedFile = sessionManager.getSessionFile();
				if (flushedId !== o.conversationId || !flushedFile || !sameRealPath(flushedFile, o.file)) {
					throw new WorkerAutobioError(
						`transcript flush moved session ownership (expected ${o.conversationId} at ${o.file}, got ${flushedId} at ${flushedFile ?? "none"})`,
					);
				}
			} finally {
				await sessionManager.close().catch(() => {});
			}
		},
		async create(o: CreateWorkerOptions): Promise<WorkerSession> {
			o.signal.throwIfAborted();
			const coordinatorId = binding.sessionId;
			const rootFile = binding.sessionFile();
			const base = binding.settings;
			if (!base) throw new Error("the coordinator's settings are not captured yet");
			const autobioHost = o.autobio ? findAutobioExtension(coordinatorId, events) : undefined;
			if (o.autobio && !autobioHost) throw new WorkerAutobioError("omp-autobio is not loaded in this omp session");
			if (o.autobio?.inheritedPrefix && !autobioHost?.supportsForkFeatures) {
				throw new WorkerAutobioError(
					`inherited-prefix autobio fork requires omp-autobio >= 0.2.0 with profileReadOnly and pinned barrier support (loaded ${autobioHost?.version ?? "unknown"})`,
				);
			}
			// Forward `omp-mattermost` ONLY to members owning a writable external `WHOAMI.md` profile
			// (never to plain members, brief-only autobio workers, or read-only inherited-prefix forks).
			const mattermostHost =
				autobioHost && o.autobio?.externalProfile === true && !o.autobio.inheritedPrefix
					? findMattermostExtension(coordinatorId)
					: undefined;
			const model: Model | undefined = o.model ? binding.hostModel(o.model) : undefined;
			const targetModelKey = modelKey(model ?? o.model);
			const targetWireModelKey = wireModelKeyFor(model);
			const targetRouteKey = wireRouteKey(model);
			const registry = AgentRegistry.global();
			const lifecycle = AgentLifecycleManager.global();

			// Flush live parent session before SessionManager.forkFrom so recent entries are durable on disk.
			// Require BOTH matching sessionId AND matching transcript path so a stopped parent's recycled
			// agentId can never pair an unrelated live registry session with the requested transcript.
			let liveParentSession: AgentSession | undefined;
			if (o.mode.kind === "fork") {
				const sourceName = o.autobio?.forkSource;
				if (sourceName === "coordinator" || (!sourceName && rootFile && sameRealPath(o.mode.sourceFile, rootFile))) {
					const main = registry.get(MAIN_AGENT_ID)?.session;
					if (
						main instanceof AgentSession &&
						main.sessionManager.getSessionId() === coordinatorId &&
						main.sessionManager.getSessionFile() &&
						sameRealPath(main.sessionManager.getSessionFile()!, o.mode.sourceFile)
					) {
						liveParentSession = main;
					}
				} else if (o.mode.sourceAgentId) {
					const worker = registry.get(o.mode.sourceAgentId)?.session;
					if (
						worker instanceof AgentSession &&
						worker.sessionManager.getSessionId() === o.mode.expectedSourceConversationId &&
						worker.sessionManager.getSessionFile() &&
						sameRealPath(worker.sessionManager.getSessionFile()!, o.mode.sourceFile)
					) {
						liveParentSession = worker;
					}
				}
				if (liveParentSession) {
					await liveParentSession.sessionManager.ensureOnDisk();
					await liveParentSession.sessionManager.flush();
					o.signal.throwIfAborted();
				}
			}

			const jobs = o.role !== "narrator"
				? (manager ??= new AsyncJobManager({
					backgroundLifecycle: "interactive",
					maxRunningJobs: () => Math.min(100, cfgAsyncMaxJobs.get(base)),
				}))
				: undefined;
			const scoped = sameRealPath(o.cwd, base.getCwd()) ? base : await base.cloneForCwd(o.cwd);
			const requestedScout = isTaskRole(o.role) && o.toolNames.includes("task");
			const override = requestedScout ? o.scoutOverride : undefined;
			const effort = isScoutEffort(override?.effort) ? override.effort : DEFAULT_SCOUT_EFFORT;
			const operatorCap = requestedScout && cfgTaskMaxEffort.get(scoped);
			const pinCap =
				operatorCap &&
				(effort === "off" || (isScoutEffort(operatorCap) && SCOUT_EFFORTS.indexOf(effort) < SCOUT_EFFORTS.indexOf(operatorCap))
					? effort
					: operatorCap);
			// ALWAYS enforce the worker's full runtime policy (scout pin effort cap, "off" prohibition,
			// task.enableEffort: false). Option A exact wire cache separates advertised wire schemas
			// from execution policy instead of weakening runtime settings.
			const settings = createSubagentSettings(scoped, {
				...subagentLspWritethroughSettings(scoped),
				// Worker sessions disable IRC; don't advertise cross-instance agents either.
				"task.crossInstance": false,
				// Remote journals can arrive after another request in the same eval cell.
				// Keep capped worker trees on the billing thread without changing concurrency.
				...(jobs && o.checkSwarmSpend ? { "task.workerThreads": 0 } : {}),
				// omp applies maxEffort to worker-supplied model pins, not native
				// configured selectors. Its ceiling cannot express "off".
				...(pinCap === "off" ? { "task.perCallModel": "off" } : pinCap ? { "task.maxEffort": pinCap } : {}),
				// A scout runs at the swarm's scout effort, also under a member that thinks less.
				...(requestedScout ? { "task.capEffortAtParent": false } : {}),
				...(jobs ? { "task.enableEffort": false } : {}),
			});
			mkdirSync(o.sessionsDir, { recursive: true, mode: 0o700 });
			// leases, so restore Main's spelling (e.g. /home vs /var/home) whenever
			// o.sessionsDir lies inside Main's physical swarm directory (including swarms/<N>).
			const rootBase = rootFile?.endsWith(".jsonl") ? join(rootFile.slice(0, -".jsonl".length), "swarm") : undefined;
			let sessionsDir = o.sessionsDir;
			if (rootBase && existsSync(rootBase)) {
				try {
					const rootBaseReal = realpathSync(rootBase);
					const sessionsReal = realpathSync(o.sessionsDir);
					const rel = relative(rootBaseReal, sessionsReal);
					if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
						const candidate = join(rootBase, rel);
						if (candidate !== o.sessionsDir && sameRealPath(candidate, o.sessionsDir)) sessionsDir = candidate;
					}
				} catch {}
			}
			let sessionManager: SessionManager;
			if (o.mode.kind === "revive") {
				const file = dirname(o.mode.file) === o.sessionsDir ? join(sessionsDir, basename(o.mode.file)) : o.mode.file;
				sessionManager = await SessionManager.open(file, undefined, undefined, {
					throwIfMissing: true,
					initialCwd: o.cwd,
					suppressBreadcrumb: true,
				});
				if (sessionManager.getSessionId() !== o.mode.conversationId)
					throw new Error(`the transcript's conversation ${sessionManager.getSessionId()} does not match ${o.mode.conversationId}`);
				if (!sameRealPath(sessionManager.getCwd(), o.cwd))
					throw new Error(`the transcript's cwd ${sessionManager.getCwd()} does not match the workspace ${o.cwd}`);
			} else if (o.mode.kind === "fork") {
				if (o.mode.expectedSourceConversationId) {
					const srcMeta = readBoundedSessionHeaderMeta(o.mode.sourceFile);
					if (!srcMeta || srcMeta.id !== o.mode.expectedSourceConversationId) {
						throw new WorkerAutobioError(
							`fork source transcript header id "${srcMeta?.id ?? "invalid"}" does not match expected conversation "${o.mode.expectedSourceConversationId}"`,
						);
					}
				}
				let canonicalParentFile = o.mode.canonicalSourceFile;
				if (!canonicalParentFile && isAbsolute(o.mode.sourceFile) && o.mode.sourceFile.endsWith(".jsonl")) {
					try {
						const st = lstatSync(o.mode.sourceFile);
						if (!st.isSymbolicLink() && st.isFile()) {
							canonicalParentFile = realpathSync(o.mode.sourceFile);
						}
					} catch {}
				}
				sessionManager = await SessionManager.forkFrom(o.mode.sourceFile, o.cwd, sessionsDir, undefined, {
					repairInterruptedTail: true,
					resetInheritedCost: true,
					suppressBreadcrumb: true,
					copyArtifacts: false,
				});
				const forkedFile = sessionManager.getSessionFile();
				// Rewrite `parentSession` to the verified canonical `.jsonl` path ONLY when `omp-autobio`
				// is enabled AND the parent lives in a different directory (e.g. coordinator session dir or
				// an archived generation dir) where host bare-ID sibling lookup would not find it.
				const needsCanonicalParent =
					!!o.autobio &&
					!!forkedFile &&
					!!canonicalParentFile &&
					isAbsolute(canonicalParentFile) &&
					canonicalParentFile.endsWith(".jsonl") &&
					!sameRealPath(dirname(forkedFile), dirname(canonicalParentFile));
				if (needsCanonicalParent) {
					try {
						await sessionManager.close();
						rewriteForkHeaderParentSession(forkedFile!, canonicalParentFile!);
						sessionManager = await SessionManager.open(forkedFile!, undefined, undefined, {
							throwIfMissing: true,
							initialCwd: o.cwd,
							suppressBreadcrumb: true,
						});
					} catch (err) {
						try {
							rmSync(forkedFile!, { force: true });
						} catch {}
						throw err;
					}
				}
			} else {
				// Like native Task, never replace Main's terminal breadcrumb. The
				// fresh persisted factory has no suppression option;
				// persisting an empty manager retains the host's normal file naming.
				sessionManager = await SessionManager.inMemory(o.cwd).persistCopy({ sessionDir: sessionsDir, suppressBreadcrumb: true });
			}
			interface InheritedPrefixPlan {
				systemPrompt: string[];
				ownerTools: Tool[];
				ownerStandby: Tool[];
				ownerWirePruned?: boolean;
				ownerWireIntentTracing?: boolean;
				ownerWireModelKey?: string;
				ownerRouteKey?: string;
				ownerEffort?: string;
				hasOwnerEffort: boolean;
				parentModelKey: string;
				promptCacheKey?: string;
				taskPromptCacheKey?: string;
				credentialSourceSessionId?: string;
				persistentThinkingSource?: CreateAgentSessionOptions["persistentThinkingSource"];
				inheritedProfile: { name: string; path: string } | null;
				parentOverrides?: Record<string, unknown>;
				exactWireCache: boolean;
				hadExactWireCache?: boolean;
				actualBranchModel?: string;
			}
			let inheritedPlan: InheritedPrefixPlan | undefined;
			let revivedSnapshot: ForkPrefixSnapshot | undefined;
			let forkPinEntryId: string | undefined;
			let mergeFromEntryId: string | undefined;
			let rawBranchForAutobio:
				| readonly {
						id?: string;
						type?: string;
						customType?: string;
						details?: unknown;
						data?: unknown;
						model?: string;
						role?: string;
						message?: { role?: string; provider?: string; model?: string };
				  }[]
				| undefined;
			if (o.autobio) {
				const transportErr = autobioTransportError(model ?? o.model);
				if (transportErr) {
					await sessionManager.close().catch(() => {});
					throw new WorkerAutobioError(transportErr);
				}
				const rawBranch = sessionManager.getBranch() as readonly {
					id?: string;
					type?: string;
					customType?: string;
					details?: unknown;
					data?: unknown;
					model?: string;
					role?: string;
					message?: { role?: string; provider?: string; model?: string };
				}[];
				rawBranchForAutobio = rawBranch;
				if (o.mode.kind === "revive" && o.autobio.inheritedPrefix) {
					if (!o.autobio.forkSnapshotPath) {
						await sessionManager.close().catch(() => {});
						throw new WorkerAutobioError(`forked worker "${o.name}" has no fork snapshot path to revive`);
					}
					try {
						revivedSnapshot = readForkSnapshot(o.autobio.forkSnapshotPath);
						validateRevivedAutobioBinding(rawBranch, {
							workerName: o.name,
							profileName: o.autobio.profileName,
							profilePath: o.autobio.profilePath,
							inheritedPrefix: true,
							inheritedProfile: revivedSnapshot.inheritedProfile,
							forkPinEntryId: revivedSnapshot.forkPinEntryId,
							expectedPinEntryId: o.autobio.expectedForkPinEntryId,
						});
					} catch (err) {
						await sessionManager.close().catch(() => {});
						throw err;
					}
					forkPinEntryId = revivedSnapshot.forkPinEntryId;
					const actualBranchModel = latestModelFromBranch(rawBranch);
					const hadExactWireCache =
						!!revivedSnapshot.modelKey &&
						revivedSnapshot.systemPrompt.length > 0 &&
						revivedSnapshot.ownerTools.length > 0;
					const routeMatches =
						(!revivedSnapshot.ownerWireModelKey || revivedSnapshot.ownerWireModelKey === targetWireModelKey) &&
						(!revivedSnapshot.ownerRouteKey || revivedSnapshot.ownerRouteKey === targetRouteKey);
					const resolvedStandby = resolveColdStandbyForHistory(
						rawBranch,
						revivedSnapshot.ownerTools,
						revivedSnapshot.ownerStandby ?? [],
					);
					const sameModel =
						hadExactWireCache &&
						revivedSnapshot.modelKey === targetModelKey &&
						routeMatches &&
						resolvedStandby.ok &&
						(!actualBranchModel || actualBranchModel === revivedSnapshot.modelKey);
					const hasSnapEffort =
						revivedSnapshot.cacheKeyEffort !== undefined || revivedSnapshot.thinkingLevel !== undefined;
					const snapEffort =
						revivedSnapshot.cacheKeyEffort !== undefined
							? (revivedSnapshot.cacheKeyEffort ?? undefined)
							: revivedSnapshot.thinkingLevel;
					const requestedEffortMatches =
						hasSnapEffort &&
						(o.effort !== undefined
							? o.effort === snapEffort
							: o.unsetEffort
								? snapEffort === undefined
								: true);
					inheritedPlan = {
						systemPrompt: revivedSnapshot.systemPrompt,
						ownerTools: revivedSnapshot.ownerTools,
						ownerStandby: resolvedStandby.standby,
						ownerWirePruned: revivedSnapshot.ownerWirePruned,
						ownerWireIntentTracing: revivedSnapshot.ownerWireIntentTracing,
						ownerWireModelKey: revivedSnapshot.ownerWireModelKey,
						ownerRouteKey: revivedSnapshot.ownerRouteKey,
						ownerEffort: snapEffort,
						hasOwnerEffort: hasSnapEffort,
						parentModelKey: revivedSnapshot.modelKey,
						promptCacheKey: sameModel && requestedEffortMatches ? revivedSnapshot.promptCacheKey : undefined,
						taskPromptCacheKey: sameModel ? revivedSnapshot.taskPromptCacheKey : undefined,
						inheritedProfile: revivedSnapshot.inheritedProfile,
						exactWireCache: sameModel,
						hadExactWireCache,
						actualBranchModel,
					};
				} else if (o.mode.kind === "revive") {
					try {
						validateRevivedAutobioBinding(rawBranch, {
							workerName: o.name,
							profileName: o.autobio.profileName,
							profilePath: o.autobio.profilePath,
							inheritedPrefix: false,
							externalProfile: o.autobio.externalProfile === true,
						});
					} catch (err) {
						await sessionManager.close().catch(() => {});
						throw err;
					}
				} else if (o.mode.kind === "fork" && o.autobio.inheritedPrefix) {
					const parentCfg = effectiveAutobioConfig(rawBranch);
					if (liveParentSession) {
						const parentPrompt = [...liveParentSession.systemPrompt];
						const rawParentWire = liveParentSession.agent.wireTools;
						const liveParentWire = liveParentSession.agent.liveWireTools();
						const parentWire =
							rawParentWire && liveParentWire && rawParentWire.modelKey === liveParentWire.modelKey
								? rawParentWire
								: liveParentWire;
						const ownerTools = parentWire && parentWire.dialect === undefined ? [...parentWire.tools] : [];
						const rawStandby = parentWire && parentWire.dialect === undefined ? [...parentWire.standby] : [];
						const ownerStandby =
							ownerTools.length > 0 ? collectEffectiveOwnerStandby(liveParentSession, ownerTools, rawStandby) : [];
						const parentModelKey = modelKey(liveParentSession.model);
						const parentWireModelKey = parentWire?.modelKey ?? wireModelKeyFor(liveParentSession.model);
						const parentRouteKey = wireRouteKey(liveParentSession.model);
						const parentEffort = liveParentSession.configuredThinkingLevel();
						const taskPromptCacheKey = liveParentSession.sessionManager.getHeader()?.taskPromptCacheKey;
						const promptCacheKey =
							liveParentSession.agent.promptCacheKey ??
							(taskPromptCacheKey === undefined ? liveParentSession.sessionId : undefined);
						const inheritedProfile =
							parentCfg?.agentProfile !== undefined
								? parentCfg.agentProfile
								: extractProfileFromSystemPrompt(parentPrompt);
						const sameModel =
							!!parentModelKey &&
							parentModelKey === targetModelKey &&
							!!parentRouteKey &&
							parentRouteKey === targetRouteKey &&
							(!parentWireModelKey || parentWireModelKey === targetWireModelKey);
						const requestedEffortMatches =
							o.effort !== undefined
								? o.effort === parentEffort
								: o.unsetEffort
									? parentEffort === undefined
									: true;
						inheritedPlan = {
							systemPrompt: parentPrompt,
							ownerTools,
							ownerStandby,
							ownerWirePruned: parentWire?.pruned,
							ownerWireIntentTracing: parentWire?.intentTracing,
							ownerWireModelKey: parentWireModelKey,
							ownerRouteKey: parentRouteKey,
							ownerEffort: parentEffort,
							hasOwnerEffort: true,
							parentModelKey,
							promptCacheKey: sameModel && requestedEffortMatches ? promptCacheKey : undefined,
							taskPromptCacheKey: sameModel ? taskPromptCacheKey : undefined,
							credentialSourceSessionId: sameModel ? liveParentSession.agent.sessionId : undefined,
							persistentThinkingSource: sameModel ? liveParentSession.persistentThinking : undefined,
							inheritedProfile,
							parentOverrides: parentCfg?.overrides,
							exactWireCache: sameModel && parentPrompt.length > 0 && ownerTools.length > 0,
						};
					} else {
						// Cold fork from a stopped autobio worker: derive the parent's ACTUAL latest model and
						// session-local overrides from the forked transcript rather than a stale creation snapshot.
						const actualParentModelKey = latestModelFromBranch(rawBranch);
						let srcSnap: ForkPrefixSnapshot | undefined;
						if (o.autobio.forkSourceSnapshotPath && existsSync(o.autobio.forkSourceSnapshotPath)) {
							try {
								srcSnap = readForkSnapshot(o.autobio.forkSourceSnapshotPath);
							} catch (err) {
								await sessionManager.close().catch(() => {});
								throw err;
							}
						}
						const boundSnap =
							srcSnap &&
							isColdForkSnapshotBoundToTranscript(srcSnap, rawBranch, {
								workerName: o.autobio.forkSourceMemberName,
								expectedPinEntryId: o.autobio.forkSourcePinEntryId,
							})
								? srcSnap
								: undefined;
						const inheritedProfile =
							parentCfg?.agentProfile !== undefined
								? parentCfg.agentProfile
								: (boundSnap?.inheritedProfile ?? null);
						const routeMatches =
							!!boundSnap &&
							(!boundSnap.ownerWireModelKey || boundSnap.ownerWireModelKey === targetWireModelKey) &&
							(!boundSnap.ownerRouteKey || boundSnap.ownerRouteKey === targetRouteKey);
						const resolvedStandby = boundSnap
							? resolveColdStandbyForHistory(rawBranch, boundSnap.ownerTools, boundSnap.ownerStandby ?? [])
							: { ok: false, standby: [] };
						const snapshotValid =
							!!boundSnap &&
							!!actualParentModelKey &&
							boundSnap.modelKey === actualParentModelKey &&
							actualParentModelKey === targetModelKey &&
							routeMatches &&
							resolvedStandby.ok &&
							boundSnap.systemPrompt.length > 0 &&
							boundSnap.ownerTools.length > 0 &&
							sameProfileRef(inheritedProfile, boundSnap.inheritedProfile);
						const hasSnapEffort =
							snapshotValid &&
							(boundSnap!.cacheKeyEffort !== undefined || boundSnap!.thinkingLevel !== undefined);
						const snapEffort =
							snapshotValid && boundSnap!.cacheKeyEffort !== undefined
								? (boundSnap!.cacheKeyEffort ?? undefined)
								: snapshotValid
									? boundSnap!.thinkingLevel
									: undefined;
						const requestedEffortMatches =
							hasSnapEffort &&
							(o.effort !== undefined
								? o.effort === snapEffort
								: o.unsetEffort
									? snapEffort === undefined
									: true);
						inheritedPlan = {
							systemPrompt: snapshotValid ? boundSnap!.systemPrompt : [],
							ownerTools: snapshotValid ? boundSnap!.ownerTools : [],
							ownerStandby: snapshotValid ? resolvedStandby.standby : [],
							ownerWirePruned: snapshotValid ? boundSnap!.ownerWirePruned : undefined,
							ownerWireIntentTracing: snapshotValid ? boundSnap!.ownerWireIntentTracing : undefined,
							ownerWireModelKey: snapshotValid ? boundSnap!.ownerWireModelKey : undefined,
							ownerRouteKey: snapshotValid ? boundSnap!.ownerRouteKey : undefined,
							ownerEffort: snapEffort,
							hasOwnerEffort: hasSnapEffort,
							parentModelKey: actualParentModelKey,
							promptCacheKey: snapshotValid && requestedEffortMatches ? boundSnap!.promptCacheKey : undefined,
							taskPromptCacheKey: snapshotValid ? boundSnap!.taskPromptCacheKey : undefined,
							inheritedProfile,
							parentOverrides: parentCfg?.overrides,
							exactWireCache: snapshotValid,
						};
					}
				} else {
					try {
						const parsed = validateAutobioProfileFile(o.autobio.profilePath);
						if (o.autobio.externalProfile && parsed.name !== o.autobio.profileName) {
							throw new WorkerAutobioError(
								`autobio profile "${o.autobio.profilePath}" declares name "${parsed.name}", expected "${o.autobio.profileName}"`,
							);
						}
					} catch (err) {
						await sessionManager.close().catch(() => {});
						throw err;
					}
				}
				if (o.mode.kind === "fork" && o.autobio.forkPinText) {
					// Append standalone pinned fork identity marker BEFORE createAgentSession (and before the retry loop)
					// so AgentSession loads it directly into messages and omp-autobio treats it as a fold/merge barrier.
					forkPinEntryId = sessionManager.appendCustomMessageEntry(
						AUTOBIO_PIN_CUSTOM_TYPE,
						o.autobio.forkPinText,
						true,
						{
							label: o.autobio.forkPinLabel ?? `fork:${o.name}`,
							forkSource: o.autobio.forkSource,
							worker: o.name,
							inheritedPrefix: o.autobio.inheritedPrefix === true,
						},
					);
				}
			}
			// Pre-check provider-executed excluded tools before claiming exact wire cache: a local refusal stub
			// cannot stop a provider/gateway-executed tool (e.g. Umans Anthropic gateway web_search or native tools).
			// Resolve dynamic Anthropic headers ONCE and dispatch the exact same resolved model (omp 19.4.2 sdk.ts:1833).
			let exactWireCache = inheritedPlan?.exactWireCache === true;
			let dispatchModel: Model | undefined = model;
			const stubbedOwnerTools: Tool[] = [];
			if (exactWireCache && inheritedPlan && model) {
				const allowedBuiltins = new Set(o.toolNames.filter(n => !MEMBER_TOOL_SET.has(n)));
				const memberNames = new Set((o.customTools as { name?: string }[]).map(t => t.name).filter((n): n is string => !!n));
				const checked = await resolveModelForToolCheck(model, o.signal);
				if (!checked.ok) {
					exactWireCache = false;
				} else {
					for (const ownerTool of [...inheritedPlan.ownerTools, ...inheritedPlan.ownerStandby]) {
						if (memberNames.has(ownerTool.name) || allowedBuiltins.has(ownerTool.name) || ownerTool.name.startsWith(AUTOBIO_TOOL_PREFIX)) continue;
						if (isProviderExecutedTool(ownerTool, checked.resolved, checked.headers)) {
							exactWireCache = false;
							break;
						}
						stubbedOwnerTools.push(ownerTool);
					}
					if (exactWireCache) dispatchModel = checked.resolved;
				}
			}
			class ExactWireFallbackRetry extends Error {}
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error(`Agent "${o.name}" has no transcript path.`);
			const baseId = preferredAgentId(o.name);
			const preferredKey = o.agentId.toLowerCase();
			let attempt = 0;
			let autobioSeeded = false;
			let coldFenceAppended = false;
			let exactFallbackRetried = false;
			for (;;) {
				if (o.signal.aborted) {
					await sessionManager.close().catch(() => {});
					o.signal.throwIfAborted();
				}
				let id: string;
				let key: string;
				const occupied = new Set(registry.list().map(ref => ref.id.toLowerCase()));
				do {
					const preferred = attempt === 0;
					id = preferred ? o.agentId : attempt === 1 ? baseId : `${baseId}~${attempt}`;
					attempt++;
					key = id.toLowerCase();
					if (!preferred && key === preferredKey) continue;
					if (!occupied.has(key) && !reservedIds.has(key)) break;
				} while (true);
				reservedIds.add(key);
				const registration = new WorkerRegistration(registry, lifecycle, o, { agentId: id, sessionId: sessionManager.getSessionId(), sessionFile: file }, coordinatorId, jobs);
				let sdkReturned = false;
				try {
					let checkedSlot = false;
					let scoutToolActive = requestedScout;
					let workerSession: AgentSession | undefined;
					const costGate = o.checkSwarmSpend
						? new SwarmWorkerCostGate(settings, sessionManager.getUsageStatistics().cost, o.checkSwarmSpend,
							message => workerSession?.emitNotice("warning", message, "cost-gate"))
						: undefined;
					if (override?.model) {
						const native = cfgTaskAgentModelOverrides.get(scoped);
						const models = binding.ctx.models.list();
						const scout = sanitizeScoutOverrideModel(
							override.model,
							isScoutEffort(override.effort) ? override.effort : undefined,
							pattern => models.some(m => m.id === pattern || `${m.provider}/${m.id}` === pattern),
						);
						cfgTaskAgentModelOverrides.override(settings, { ...native, scout });
					}
					const customTools: CustomTool[] = [...(o.customTools as CustomTool[])];
					let toolNames = o.toolNames;
					if (exactWireCache && inheritedPlan) {
						const allowedBuiltins = new Set(o.toolNames.filter(n => !MEMBER_TOOL_SET.has(n)));
						const memberNames = new Set((o.customTools as { name?: string }[]).map(t => t.name).filter((n): n is string => !!n));
						for (const ownerTool of inheritedPlan.ownerTools) {
							if (memberNames.has(ownerTool.name) || allowedBuiltins.has(ownerTool.name) || ownerTool.name.startsWith(AUTOBIO_TOOL_PREFIX)) continue;
							customTools.push(makeRefusalStubTool(ownerTool, o.name));
						}
						toolNames = inheritedPlan.ownerTools.map(t => t.name);
					}
					const preparedExtensions: PreparedExtension[] = [];
					if (requestedScout) {
						preparedExtensions.push({
							path: WORKER_SCOUT_HOOK, resolvedPath: WORKER_SCOUT_HOOK, error: null,
							factory: pi => pi.on("before_subagent_spawn", async (event, ctx) => {
								if (ctx.agent.id !== id || event.agent !== "scout" || !event.patterns.length) return;
								let customThinkingLevel: string | undefined;
								if (override?.effort === undefined) {
									const { agents } = await discoverAgents(ctx.cwd, undefined, workerSession?.effectiveExtensionRoots);
									const scout = getAgent(agents, "scout");
									if (scout && scout.source !== "bundled") customThinkingLevel = scout.thinkingLevel;
								}
								// The core hook leaves modelRole intact. Using its live
								// patterns preserves aliases and the current parent model.
								let models: Model[] | undefined;
								const model = rewriteScoutSpawnPatterns(event.patterns, {
									overrideEffort: isScoutEffort(override?.effort) ? override.effort : undefined,
									defaultEffort: effort,
									customThinkingLevel,
									isLiteralModel: pattern =>
										(models ??= ctx.models.list()).some(m => m.id === pattern || `${m.provider}/${m.id}` === pattern),
								});
								return model ? { model } : undefined;
							}),
						});
					}
					if (autobioHost) preparedExtensions.push(wrapAutobioExtension(autobioHost.prepared, customTools));
					if (mattermostHost) preparedExtensions.push(wrapMattermostExtension(mattermostHost.prepared, customTools));
					const extraExtensionPaths = [
						...(autobioHost?.packageRoot ? [autobioHost.packageRoot] : []),
						...(mattermostHost?.packageRoot && mattermostHost.packageRoot !== autobioHost?.packageRoot
							? [mattermostHost.packageRoot]
							: []),
					];
					const { session, eventBus: workerEventBus } = await createAgentSession({
						cwd: o.cwd,
						authStorage: binding.ctx.modelRegistry.authStorage,
						modelRegistry: binding.ctx.modelRegistry,
						settings,
						asyncJobManager: jobs,
						...(jobs ? { backgroundLifecycle: "interactive" as const } : { timedPromotion: false }),
						sessionManager,
						costGate,
						model: exactWireCache ? dispatchModel : model,
						thinkingLevel: (o.effort ?? (o.unsetEffort || (o.mode.kind === "revive" && o.effort === undefined) ? "inherit" : undefined)) as CreateAgentSessionOptions["thinkingLevel"],
						restrictToolNames: true,
						allowRestrictedCustomTools: true,
						toolNames,
						customTools,
						disableExtensionDiscovery: true,
						additionalExtensionPaths: extraExtensionPaths.length ? extraExtensionPaths : undefined,
						enableMCP: false,
						enableIrc: false,
						enableLsp: exactWireCache && inheritedPlan ? inheritedPlan.ownerTools.some(t => t.name === "lsp") : o.enableLsp,
						lspReadOnly: false,
						skipPythonPreflight: true,
						hasUI: false,
						// The eval agent/workpool bridges consult this policy even
						// when the native task tool is absent.
						get spawns(): string {
							return scoutToolActive && !o.checkSwarmSpend?.() ? "scout" : "";
						},
						preloadedPreparedExtensions: preparedExtensions.length ? preparedExtensions : undefined,
						parentTaskPrefix: id,
						agentId: id,
						agentDisplayName: o.name,
						get expectedAgentRef(): null {
							// The SDK first reads this option immediately before its
							// CAS. Reject late occupants here: its normal null-CAS
							// fallback may otherwise reclaim a parked ref.
							if (!checkedSlot) {
								o.signal.throwIfAborted();
								if (registry.list().some(ref => ref.id.toLowerCase() === key)) throw new RegistryIdOccupied(id);
								checkedSlot = true;
							}
							return null;
						},
						subagentEventBus: events,
						disableModelFallback: true,
						disableServerSideFallback: true,
						cacheWarming: "off",
						...(exactWireCache && inheritedPlan
							? {
									systemPrompt: inheritedPlan.systemPrompt,
									providerPromptCacheKey:
										inheritedPlan.taskPromptCacheKey === undefined ? inheritedPlan.promptCacheKey : undefined,
									providerPromptCacheKeySource:
										inheritedPlan.taskPromptCacheKey === undefined && inheritedPlan.promptCacheKey
											? ("explicit" as const)
											: undefined,
									taskPromptCacheKey: inheritedPlan.taskPromptCacheKey,
									credentialSourceSessionId: inheritedPlan.credentialSourceSessionId,
									persistentThinkingSource: inheritedPlan.persistentThinkingSource,
								}
							: { appendSystemPrompt: o.appendSystemPrompt }),
					});
					sdkReturned = true;
					workerSession = session;
					scoutToolActive &&= session.getActiveToolNames().includes("task");
					if (o.onOwnedUsage && !usage) usage = new ScoutUsage(events, log);
					registration.attach(session, events, usage);
					if (o.mode.kind === "fork") {
						// Drop inherited parent todo list reminders so the fork works on its own brief.
						try {
							session.setTodoPhases([]);
						} catch {}
					}
					const rawAllowedToolNames = new Set([...o.toolNames, ...MEMBER_TOOL_NAMES]);
					const triggerColdFallbackRetry = async (): Promise<never> => {
						await sessionManager.flush();
						throw new ExactWireFallbackRetry("exact wire prefix verification failed; recreating cold worker session");
					};
					if (!exactWireCache && (o.mode.kind === "fork" || o.mode.kind === "revive")) {
						// omp 19.8+ adopts a persisted `committed-head` on same-model forks AND revivals while
						// the prior cache is warm (e.g. a fork stopped before its first dispatch, a demoted
						// worker, or a worker revived under a narrower tool policy). Force a fresh head fold
						// so non-exact forks and revivals ALWAYS use the worker's own prompt & restricted tools.
						await session.forceHeadFold();
					}
					let activeCacheKey: string | undefined =
						exactWireCache && inheritedPlan && inheritedPlan.taskPromptCacheKey === undefined
							? inheritedPlan.promptCacheKey
							: undefined;
					let cacheKeyEffortMismatch = false;
					if (exactWireCache && inheritedPlan) {
						// If the forked transcript carried a parent `committed-head` whose base prompt lacked
						// per-turn extension blocks (e.g. omp-autobio's Head), `SessionTools` temporarily adopted
						// that stale head; force-fold back to `options.systemPrompt` (keeping the explicit cache key).
						if (!promptBlocksEqual(session.systemPrompt, inheritedPlan.systemPrompt)) {
							await session.forceHeadFold();
						}
						if (inheritedPlan.ownerWirePruned !== undefined) {
							session.agent.pruneToolDescriptions = inheritedPlan.ownerWirePruned;
						}
						// Verify exact-prefix preconditions BEFORE seeding omp-autobio:state or initializing
						// extensions; on any drift, tear down and recreate a clean cold worker session with
						// normal worker `appendSystemPrompt` and `o.toolNames` (never leaving the owner's fixed prompt).
						const sysOk = promptBlocksEqual(session.systemPrompt, inheritedPlan.systemPrompt);
						const allKnownNames = new Set([
							...session.getActiveToolNames(),
							...(customTools as { name?: string }[]).map(t => t.name).filter((n): n is string => !!n),
						]);
						const liveWire = session.agent.liveWireTools();
						const hasLiveTools = !!liveWire && liveWire.dialect === undefined && liveWire.tools.length > 0;
						const modelKeyOk =
							!inheritedPlan.ownerWireModelKey || liveWire?.modelKey === inheritedPlan.ownerWireModelKey;
						const intentOk =
							inheritedPlan.ownerWireIntentTracing === undefined ||
							liveWire?.intentTracing === inheritedPlan.ownerWireIntentTracing;
						const allOwnerPresent = inheritedPlan.ownerTools.every(t => allKnownNames.has(t.name));
						if (!sysOk || !hasLiveTools || !modelKeyOk || !intentOk || !allOwnerPresent) {
							await triggerColdFallbackRetry();
						}
						// Verify configured effort matches the owner/key-bound effort (including `undefined` = unset).
						const actualEffort = session.configuredThinkingLevel();
						if (activeCacheKey && (!inheritedPlan.hasOwnerEffort || actualEffort !== inheritedPlan.ownerEffort)) {
							activeCacheKey = undefined;
							cacheKeyEffortMismatch = true;
							session.agent.promptCacheKey = undefined;
						}
					}
					if (!activeCacheKey && (o.mode.kind === "fork" || o.autobio?.inheritedPrefix)) {
						const headerKey = sessionManager.getHeader()?.providerPromptCacheKey;
						if (headerKey) {
							await sessionManager.dropProviderPromptCacheKey(headerKey).catch(() => {});
						}
					}
					if (
						o.autobio?.inheritedPrefix &&
						!exactWireCache &&
						!coldFenceAppended &&
						((o.mode.kind === "revive" && revivalNeedsColdPrefixFence(inheritedPlan, exactWireCache, targetModelKey)) ||
							(o.mode.kind === "fork" && autobioSeeded))
					) {
						appendColdPrefixFence(sessionManager);
						coldFenceAppended = true;
					}
					if (o.autobio && o.mode.kind === "revive" && autobioHost?.supportsPauseNudge && !autobioSeeded) {
						autobioSeeded = true;
						const existingCfg = effectiveAutobioConfig(
							sessionManager.getBranch() as readonly { type?: string; customType?: string; data?: unknown }[],
						);
						if (existingCfg && existingCfg.overrides?.pauseNudgeMode !== "nudge-only") {
							sessionManager.appendCustomEntry(AUTOBIO_CONFIG_ENTRY_TYPE, {
								version: 1,
								enabled: existingCfg.enabled ?? true,
								...(existingCfg.agentProfile !== undefined ? { agentProfile: existingCfg.agentProfile } : {}),
								overrides: {
									...(existingCfg.overrides ?? {}),
									pauseNudgeMode: "nudge-only",
								},
							});
						}
					}
					if (o.autobio && o.mode.kind !== "revive" && !autobioSeeded) {
						autobioSeeded = true;
						const pauseOverride = autobioHost?.supportsPauseNudge ? { pauseNudgeMode: "nudge-only" } : {};
						if (o.mode.kind === "fork" && o.autobio.inheritedPrefix && inheritedPlan) {
							const parentOverrides = { ...(inheritedPlan.parentOverrides ?? {}) };
							if (!autobioHost?.supportsPauseNudge) delete parentOverrides.pauseNudgeMode;
							sessionManager.appendCustomEntry(AUTOBIO_CONFIG_ENTRY_TYPE, {
								version: 1,
								enabled: true,
								agentProfile: inheritedPlan.inheritedProfile,
								overrides: {
									...parentOverrides,
									enableInSubagents: true,
									profileReadOnly: true,
									personaName: o.name,
									...pauseOverride,
								},
							});
							if (!exactWireCache && !coldFenceAppended) {
								// Cross-model (or cold) fork from an autobio parent: keep compiled segments & headEndEntryId,
								// but advance prefixCommitLeafEntryId so prior-model signed reasoning is scrubbed cleanly.
								appendColdPrefixFence(sessionManager);
								coldFenceAppended = true;
							}
						} else if (o.mode.kind === "fork" && o.autobio.externalProfile) {
							// Continuing a persistent agent into a new swarm: keep all prior memories and
							// archiveChain, unlock profile self-editing, omit `autobio-pin`, and record the
							// metadata-only config entry ID as the default `merge` boundary for this swarm.
							const parentCfg = rawBranchForAutobio ? effectiveAutobioConfig(rawBranchForAutobio) : undefined;
							const nextOverrides: Record<string, unknown> = { ...(parentCfg?.overrides ?? {}) };
							delete nextOverrides.personaName;
							if (!autobioHost?.supportsPauseNudge) delete nextOverrides.pauseNudgeMode;
							mergeFromEntryId = sessionManager.appendCustomEntry(AUTOBIO_CONFIG_ENTRY_TYPE, {
								version: 1,
								enabled: true,
								agentProfile: { name: o.autobio.profileName, path: o.autobio.profilePath },
								overrides: {
									...nextOverrides,
									enableInSubagents: true,
									profileReadOnly: false,
									headConversationTokens: 0,
									...pauseOverride,
								},
							});
							appendColdPrefixFence(sessionManager);
							coldFenceAppended = true;
						} else {
							// Seed AFTER createAgentSession so new sessions keep native model_change and
							// thinking_level_change journaling, and BEFORE initializeExtensions emits
							// session_start so omp-autobio reads the binding on startup.
							const overrides: Record<string, unknown> = {
								enableInSubagents: true,
								headConversationTokens: 0,
								...pauseOverride,
							};
							if (o.autobio.externalProfile) {
								overrides.profileReadOnly = false;
							} else {
								overrides.personaName = o.name;
							}
							sessionManager.appendCustomEntry(AUTOBIO_CONFIG_ENTRY_TYPE, {
								version: 1,
								enabled: true,
								agentProfile: { name: o.autobio.profileName, path: o.autobio.profilePath },
								overrides,
							});
							if (o.mode.kind === "fork") {
								// Forking a non-autobio parent: retain raw history, fence prefix at fork point,
								// and start with an empty segment list under this worker's own brief profile.
								sessionManager.appendCustomEntry(AUTOBIO_STATE_ENTRY_TYPE, {
									version: 1,
									headEndEntryId: null,
									segments: [],
									nextSeq: 1,
									commitLeafEntryId: null,
									prefixCommitLeafEntryId: sessionManager.getLeafId(),
									lastSystemPromptDigest: null,
									prefixGeneration: 1,
									stats: { foldCount: 0, halvingCount: 0, lastFoldAt: 0, lastFoldTokensBefore: 0, lastFoldTokensAfter: 0 },
								});
							}
						}
					}
					await initializeExtensions(session, {
						mode: "print",
						reportSendError: (_action, err) => log(`omp-agy-swarm: ${o.name}: send failed: ${err.message}`),
						reportRuntimeError: err => log(`omp-agy-swarm: ${o.name}: extension error: ${err.error}`),
					});
					const unwrappedPermittedTools = session.agent.state.tools.filter(
						t => rawAllowedToolNames.has(t.name) || t.name.startsWith(AUTOBIO_TOOL_PREFIX),
					);
					let exactVerified = false;
					if (exactWireCache && inheritedPlan) {
						// Align exact wire tool order, schemas, and owner wording AFTER initializeExtensions (syncTools),
						// then verify the normalized prefix byte-for-byte before claiming exact cache preservation.
						exactVerified = alignAndVerifyOwnerPrefix(session, inheritedPlan.systemPrompt, inheritedPlan.ownerTools, {
							standby: inheritedPlan.ownerStandby,
							pruned: inheritedPlan.ownerWirePruned,
							intentTracing: inheritedPlan.ownerWireIntentTracing,
							expectedModelKey: inheritedPlan.ownerWireModelKey,
							workerName: o.name,
						});
						if (!exactVerified) {
							// Verification failed: tear down this exact-attempt session and recreate a clean cold
							// worker session with normal worker `appendSystemPrompt` and `o.toolNames`.
							await triggerColdFallbackRetry();
						}
					}
					if (!exactVerified) toolNames = o.toolNames;
					const resolvedWorkerEffort = session.configuredThinkingLevel();
					const writeSnapshot = (exact: boolean, includeCacheKey = true): void => {
						if (!o.autobio?.inheritedPrefix || !inheritedPlan || !o.autobio.forkSnapshotPath) return;
						const persistedKey = exact && includeCacheKey ? activeCacheKey : undefined;
						writeForkSnapshotAtomic(o.autobio.forkSnapshotPath, {
							version: 1,
							systemPrompt: exact ? inheritedPlan.systemPrompt : [],
							ownerTools: exact ? inheritedPlan.ownerTools : [],
							ownerStandby: exact ? inheritedPlan.ownerStandby : undefined,
							ownerWirePruned: exact ? inheritedPlan.ownerWirePruned : undefined,
							ownerWireIntentTracing: exact ? inheritedPlan.ownerWireIntentTracing : undefined,
							ownerWireModelKey: exact ? (inheritedPlan.ownerWireModelKey ?? targetWireModelKey) : undefined,
							ownerRouteKey: exact ? (inheritedPlan.ownerRouteKey ?? targetRouteKey) : undefined,
							modelKey: exact ? inheritedPlan.parentModelKey : "",
							thinkingLevel: resolvedWorkerEffort,
							cacheKeyEffort: persistedKey !== undefined ? (resolvedWorkerEffort ?? null) : undefined,
							promptCacheKey: persistedKey,
							taskPromptCacheKey: exact ? inheritedPlan.taskPromptCacheKey : undefined,
							inheritedProfile: inheritedPlan.inheritedProfile,
							forkSource: o.autobio.forkSource ?? revivedSnapshot?.forkSource ?? "",
							forkPinEntryId: forkPinEntryId ?? "",
						});
					};
					if (
						o.mode.kind === "fork" ||
						(o.mode.kind === "revive" &&
							((inheritedPlan?.hadExactWireCache && !exactVerified) ||
								(revivedSnapshot?.promptCacheKey !== undefined &&
									activeCacheKey !== revivedSnapshot.promptCacheKey) ||
								cacheKeyEffortMismatch))
					) {
						writeSnapshot(exactVerified);
					}
					let exactWireGuard: ExactWireGuardHandle | undefined;
					if (exactVerified && dispatchModel) {
						exactWireGuard = installExactWireGuard(session, {
							pinnedModel: dispatchModel,
							fallbackTools: unwrappedPermittedTools,
							stubbedOwnerTools,
							pinnedEffort: inheritedPlan?.hasOwnerEffort ? inheritedPlan.ownerEffort : resolvedWorkerEffort,
							hasPinnedEffort: true,
							onDemote: () => {
								activeCacheKey = undefined;
								writeSnapshot(false, false);
							},
							onCacheKeyInvalidated: () => {
								activeCacheKey = undefined;
								writeSnapshot(true, false);
							},
						});
					}
					const active = new Set(session.getActiveToolNames());
					if (o.autobio && !active.has(AUTOBIO_FOLD_TOOL)) {
						throw new WorkerAutobioError(`omp-autobio did not activate for worker "${o.name}" (check model transport and omp-autobio configuration)`);
					}
					for (const name of toolNames) {
						if (!active.has(name) && !loggedMissing.has(name)) {
							loggedMissing.add(name);
							log(`omp-agy-swarm: tool ${name} is not available to workers in this host; dropped`);
						}
					}
					return new HostWorkerSession(session, binding, registration, {
						eventBus: workerEventBus,
						onOwnedUsage: o.onOwnedUsage,
						checkSwarmSpend: o.checkSwarmSpend,
						forkPinEntryId,
						mergeFromEntryId,
						inheritedPrefix: o.autobio?.inheritedPrefix,
						exactWire: exactWireGuard,
					});
				} catch (err) {
					const collision = !registration.registered && (err instanceof RegistryIdOccupied
						|| (err instanceof Error && err.message === `Agent "${id}" is already owned by another session generation.`));
					// A pre-attach native kill can finish only after construction unwinds.
					// Local cancellation instead drains the raw session before settling launch.
					const disposal = registration.dispose();
					registration.constructionDone();
					const stopped = await raceTimeout(disposal.then(() => true, () => false), TIMING.killStopMs, false, { unref: true });
					if (!stopped) throw new WorkerStartupUnstopped(err, disposal);
					if (err instanceof ExactWireFallbackRetry && !exactFallbackRetried) {
						exactFallbackRetried = true;
						exactWireCache = false;
						dispatchModel = model;
						stubbedOwnerTools.length = 0;
						attempt = 0;
						sessionManager = await SessionManager.open(file, undefined, undefined, {
							throwIfMissing: true,
							initialCwd: o.cwd,
							suppressBreadcrumb: true,
						});
						continue;
					}
					if (!collision) {
						if (!sdkReturned) await sessionManager.close().catch(() => {});
						throw err;
					}
				} finally {
					registration.constructionDone();
				}
			}
		},
	};
}
