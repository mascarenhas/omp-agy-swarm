// swarm / post_message / read_board implementations shared by the main-session and
// member wrappers (§8). Host-agnostic: the wrappers supply an OpsContext.

import { existsSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
	discoverArchivedGenerations,
	parseCrossGenForkSpec,
	resolveOwnSwarmBase,
	shortSessionId,
	stageArchivedForkSource,
} from "../board/archive.ts";
import { addressWords, answersTo, channelMentions, effectiveChannels, MAIN } from "../board/channels.ts";
import { isSystemRole, isTaskRole, MEMBER_ROLES } from "../board/roles.ts";
import type { WakeMode, WorkspaceMode } from "../board/types.ts";
import {
	CHANNEL_RE,
	DEFAULT_SCOUT_EFFORT,
	EFFORTS,
	type Effort,
	hasKey,
	isEffort,
	LIMITS,
	NAME_RE,
	RESERVED_CHANNELS,
	RESERVED_NAMES,
	ROLE_WORKER_NAME_RE,
	SCOUT_EFFORTS,
	type SwarmEnv,
} from "../env.ts";
import { pageFloor, registerReadDelivery, toPageMessage, wakePendingFor } from "../runtime/delivery.ts";
import { completionLabel, mentionsNobody } from "../runtime/gate.ts";
import type { Member } from "../runtime/member.ts";
import { effortsOf, resolveEffort, resolveSpec, type SwitchEntry, switchMember } from "../runtime/models.ts";
import { type CoordinatorPort, type ModelInfo, modelKey, type ThinkingCaps } from "../runtime/ports.ts";
import { HEADLESS_HINT } from "../runtime/prompts.ts";
import type { RotateOutcome } from "../runtime/registry.ts";
import type { AddGroup, ReserveSpec, SwarmRuntime } from "../runtime/runtime.ts";
import { helperDepth, permitted } from "./permissions.ts";

export interface ToolResult {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown>;
	isError?: boolean;
	useless?: boolean;
}

function prune(v: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = x;
	return out;
}

export function ok(payload: Record<string, unknown>, useless = false): ToolResult {
	const details = prune(payload);
	const r: ToolResult = { content: [{ type: "text", text: JSON.stringify(details) }], details };
	if (useless) r.useless = true;
	return r;
}

export function fail(error: string, hint?: string): ToolResult {
	const details = prune({ error, hint });
	return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true };
}

export const NOT_A_MEMBER = "this session is no longer a member of the swarm";

export interface OpsContext {
	/** The runtime, or null when no swarm exists yet (main session only). */
	rt: SwarmRuntime | null;
	/** The calling member (null only for the main session before a swarm exists). */
	caller: Member | null;
	/** Main session: creates the swarm lazily (title, channel create, add). Workers: never called. */
	ensure(): SwarmRuntime | { error: string };
	/** Main session: archives the current swarm and starts a fresh empty board/roster. Workers: absent. */
	rotate?(opts: { title?: string; abandon: boolean }): Promise<RotateOutcome | { error: string }>;
	/** The plugin's environment (the object the runtime uses); readable before a swarm exists. */
	env: SwarmEnv;
	binding: CoordinatorPort;
	caps: ThinkingCaps;
	toolCallId: string;
	signal: AbortSignal | undefined;
	isWorker: boolean;
}

export interface EarlierCallLike {
	readonly name: string;
	readonly effect?: string;
}

export interface ToolCallBatchContext {
	earlierSettled?(matches: (call: EarlierCallLike) => boolean): Promise<void> | undefined;
}

/** Earlier calls that `read_board` must follow: board/swarm operations or any non-read tool call. */
export function earlierBoardOrEffect(call: EarlierCallLike): boolean {
	return call.name === "swarm" || call.name === "post_message" || call.name === "read_board" || call.effect !== "read";
}

/** Every earlier tool call in the same assistant response. */
export function everyEarlierCall(): boolean {
	return true;
}

/**
 * Returns a promise that resolves once matching earlier tool calls of the same assistant message
 * settle or `signal` aborts, or `undefined` when no earlier calls match (keeping the fast path
 * synchronous). Callers MUST recheck `signal?.aborted` immediately before dispatching the op.
 */
export function waitEarlierCalls(
	toolCall: ToolCallBatchContext | undefined,
	signal: AbortSignal | undefined,
	matches: (call: EarlierCallLike) => boolean,
): Promise<void> | undefined {
	if (signal?.aborted) return undefined;
	const settled = toolCall?.earlierSettled?.(matches);
	if (!settled) return undefined;
	if (!signal) return settled;
	const { promise, resolve } = Promise.withResolvers<void>();
	let done = false;
	const finish = () => {
		if (done) return;
		done = true;
		signal.removeEventListener("abort", finish);
		resolve();
	};
	signal.addEventListener("abort", finish, { once: true });
	void settled.then(finish, finish);
	return promise;
}

// ---------------------------------------------------------------------------
// Parameter shapes (validated per action here; schemas are flat)
// ---------------------------------------------------------------------------

export interface SwarmParams {
	action: string;
	name?: string;
	brief?: string;
	model?: string;
	effort?: string;
	tasks?: string[];
	n?: number;
	fork?: string;
	workspace?: string;
	channels?: string[];
	role?: string;
	autobio?: boolean;
	profile?: string;
	budget_tokens?: number;
	focus?: string;
	kill?: boolean;
	discard_ignored?: boolean;
	keep_workspace?: boolean;
	summary?: string;
	abandon?: boolean;
	title?: string;
	op?: string;
	channel?: string;
	wake_mode?: WakeMode;
	topic?: string;
	query?: string;
	provider?: string;
	limit?: number;
}

export interface PostParams {
	text: string;
	channel?: string;
}

export interface ReadParams {
	since?: number;
	limit?: number;
	channel?: string;
	status?: boolean;
}

function modeOf(binding: CoordinatorPort): "headless" | "interactive" {
	return binding.headless ? "headless" : "interactive";
}

function openBoard(rt: SwarmRuntime): string {
	return rt.webBoardLink?.() ?? (rt.binding.mode === "tui" ? "/swarm" : "");
}

function callerModel(ctx: OpsContext, caller: Member): ModelInfo | undefined {
	if (caller.role === "coordinator") return ctx.binding.model();
	return caller.session?.model ?? ctx.binding.models().find(m => modelKey(m) === caller.model);
}

function callerEffort(ctx: OpsContext, caller: Member): string | undefined {
	if (caller.role === "coordinator") return ctx.binding.thinkingLevel();
	return caller.session?.thinkingLevel ?? (caller.effort || undefined);
}

// ---------------------------------------------------------------------------
// swarm
// ---------------------------------------------------------------------------

export async function swarmOp(ctx: OpsContext, p: SwarmParams): Promise<ToolResult> {
	const rt = ctx.rt;
	switch (p.action) {
		case "status":
			return statusOp(ctx);
		case "models":
			return modelsOp(ctx, p);
		case "add":
			return addOp(ctx, p);
		case "model":
			return modelOp(ctx, p);
		case "scout":
			return scoutOp(ctx, p);
		case "profile":
			return profileOp(ctx, p);
		case "kill":
			return killOp(ctx, p);
		case "revive":
			return reviveOp(ctx, p);
		case "merge":
			return mergeOp(ctx, p);
		case "new":
			return newOp(ctx, p);
		case "finish":
			return finishOp(ctx, p);
		case "title": {
			if (ctx.caller && ctx.caller.role !== "coordinator") return fail("only the coordinator can set the title");
			const title = (p.title ?? "").trim();
			if (!title) return fail("title is required");
			if (title.length > LIMITS.titleChars) return fail(`title is longer than ${LIMITS.titleChars} characters`);
			const r = rt ?? ctx.ensure();
			if ("error" in r) return fail(r.error);
			r.setTitle(title);
			return ok({ title });
		}
		case "channel":
			return channelOp(ctx, p);
		default:
			return fail(
				`unknown action ${JSON.stringify(p.action)}`,
				"status | models | add | model | scout | profile | kill | revive | merge | new | finish | title | channel",
			);
	}
}

const SCOUT_EFFORT_POLICY = `Worker scout effort: explicit swarm effort, then configured selector suffix or custom scout profile effort, then ${DEFAULT_SCOUT_EFFORT} (including model-only overrides without an explicit effort). Native per-call model pins are limited by the lower of task.maxEffort and the swarm effort (default ${DEFAULT_SCOUT_EFFORT}); swarm effort off disables worker model pins.`;

function currentSwarmBaseDir(ctx: OpsContext): { baseDir: string | undefined } | { error: string } {
	if (ctx.rt) return { baseDir: ctx.rt.ephemeral ? undefined : ctx.rt.baseDir };
	const own = resolveOwnSwarmBase({
		envDir: ctx.env.dir,
		artifactsDir: ctx.binding.artifactsDir(),
		sid: ctx.binding.sessionId,
		sessionFile: ctx.binding.sessionFile(),
	});
	return "error" in own ? own : { baseDir: own.baseDir };
}

function archivedGenerationsView(ctx: OpsContext): Array<Record<string, unknown>> | undefined {
	if (ctx.isWorker || (ctx.caller && ctx.caller.role !== "coordinator")) return undefined;
	const ownBase = currentSwarmBaseDir(ctx);
	const gens = discoverArchivedGenerations({
		currentBaseDir: "error" in ownBase ? undefined : ownBase.baseDir,
		currentSid: ctx.binding.sessionId,
		sessionFile: ctx.binding.sessionFile(),
		ephemeral: ctx.rt?.ephemeral === true,
	});
	if (gens.length === 0) return undefined;
	const genCounts = new Map<number, number>();
	for (const g of gens) genCounts.set(g.generation, (genCounts.get(g.generation) ?? 0) + 1);
	if (ctx.rt) genCounts.set(ctx.rt.generation, (genCounts.get(ctx.rt.generation) ?? 0) + 1);
	const extraSids = [ctx.binding.sessionId];
	return gens.map(g =>
		prune({
			generation: g.generation,
			session_id: g.sessionId,
			selector:
				(genCounts.get(g.generation) ?? 0) > 1
					? `${shortSessionId(g.sessionId, gens, extraSids)}:g${g.generation}`
					: `g${g.generation}`,
			title: g.title || undefined,
			head: g.head,
			source: g.source,
			archived_at: g.archivedAt,
			locked: g.locked ? true : undefined,
			members: g.members.map(m =>
				prune({
					name: m.name,
					role: m.role,
					autobio: m.autobio ? true : undefined,
					profile: m.profilePath,
					profile_name: m.profileName,
					forkable: m.hasTranscript && !g.locked && !g.missingLock ? true : false,
				}),
			),
		}),
	);
}

function statusOp(ctx: OpsContext): ToolResult {
	const rt = ctx.rt;
	const archivedGenerations = archivedGenerationsView(ctx);
	if (!rt || !ctx.caller)
		return ok({
			swarm: null,
			autobio_available: ctx.binding.autobioAvailable(),
			autobio_active: ctx.binding.autobioActive?.() ?? false,
			scout_default_effort: DEFAULT_SCOUT_EFFORT,
			scout_effort_policy: SCOUT_EFFORT_POLICY,
			archived_generations: archivedGenerations,
			hint: 'add a worker with swarm{action:"add", …}',
		});
	const c = rt.coordinator;
	const reminders = ctx.caller === c ? Object.values(c.reminders) : [];
	return ok({
		title: rt.title,
		generation: rt.generation,
		you: ctx.caller.name,
		mode: modeOf(rt.binding),
		head: rt.board.head,
		swarm_dir: rt.dir,
		open_board: openBoard(rt),
		completion: completionLabel(rt),
		outcome: rt.outcome ? rt.outcome.value : null,
		spend: rt.spendView(),
		scout: rt.scoutOverride ?? null,
		autobio_available: ctx.binding.autobioAvailable(),
		autobio_active: ctx.binding.autobioActive?.() ?? false,
		scout_default_effort: DEFAULT_SCOUT_EFFORT,
		scout_effort_policy: SCOUT_EFFORT_POLICY,
		members: [...rt.members.values()].filter(m => m.role !== "coordinator").map(m => rt.memberStatus(m)),
		archived_generations: archivedGenerations,
		attention: rt.attention(),
		reminder: reminders.length ? reminders.join(" ") : undefined,
		hint: rt.binding.headless ? HEADLESS_HINT : undefined,
	});
}

async function modelsOp(ctx: OpsContext, p: SwarmParams): Promise<ToolResult> {
	const list = ctx.binding.models();
	const caller = ctx.caller;
	const cur = caller ? callerModel(ctx, caller) : ctx.binding.model();
	const providers: Record<string, number> = {};
	for (const m of list) providers[m.provider] = (providers[m.provider] ?? 0) + 1;
	let selected: ModelInfo[];
	const terms = (p.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
	if (p.provider || terms.length) {
		selected = list.filter(m => {
			if (p.provider && m.provider !== p.provider) return false;
			const hay = `${modelKey(m)} ${m.name ?? ""}`.toLowerCase();
			return terms.every(t => hay.includes(t));
		});
	} else {
		const inUse = new Set(ctx.rt ? [...ctx.rt.members.values()].filter(m => !m.killed).map(m => m.model) : []);
		selected = list.filter(m => m.provider === cur?.provider || inUse.has(modelKey(m)));
	}
	const limit = Math.max(1, Math.min(100, Math.trunc(p.limit ?? 40)));
	const shown = selected.slice(0, limit);
	const quota = await (ctx.rt?.quota.get(ctx.binding) ?? Promise.resolve(null));
	const quotaShown: Record<string, unknown> = {};
	if (quota) for (const prov of new Set(shown.map(m => m.provider))) if (quota[prov]) quotaShown[prov] = quota[prov];
	return ok({
		current: { model: modelKey(cur), effort: caller ? callerEffort(ctx, caller) ?? "" : ctx.binding.thinkingLevel() ?? "" },
		total: list.length,
		shown: shown.length,
		providers,
		models: shown.map(m => ({
			model: modelKey(m),
			name: m.name,
			efforts: effortsOf(ctx.caps, m),
			context: m.contextWindow,
		})),
		quota: Object.keys(quotaShown).length ? quotaShown : undefined,
		note: "Pass model as provider/id; effort separately or as provider/id:effort. Narrow with query/provider.",
	});
}

/** §4.1–4.2 for one request: the model and the effective effort, with notes. */
function resolveModelAndEffort(
	ctx: OpsContext,
	spec: string | undefined,
	effortParam: string | undefined,
	fallbackModel: ModelInfo | undefined,
	fallbackEffort: string | undefined,
): { model: ModelInfo | undefined; effort: string | undefined; unsetEffort?: boolean; suffixEffort?: Effort; notes: string[] } | { error: string } {
	if (effortParam !== undefined && !isEffort(effortParam)) {
		if (effortParam === "auto") return { error: "auto effort is not supported" };
		return { error: `effort must be one of ${EFFORTS.join(", ")}` };
	}
	const notes: string[] = [];
	let model = fallbackModel;
	let suffix: Effort | undefined;
	if (spec !== undefined) {
		const r = resolveSpec(spec, ctx.binding.models(), callerModel(ctx, ctx.caller ?? ({ role: "coordinator" } as Member)), s =>
			ctx.binding.resolveModel(s),
		);
		if ("error" in r) return r;
		model = r.model;
		suffix = r.suffixEffort;
		notes.push(...r.notes);
	}
	if (effortParam !== undefined && suffix !== undefined && effortParam !== suffix) return { error: "effort given twice" };
	const requested = effortParam ?? suffix ?? fallbackEffort;
	if (!model) return { model: undefined, effort: requested, suffixEffort: suffix, notes };
	const e = resolveEffort(ctx.caps, model, requested);
	if (e.note) notes.push(e.note);
	return { model, effort: e.effort, ...(e.unset ? { unsetEffort: true } : {}), suffixEffort: suffix, notes };
}

function scoutOp(ctx: OpsContext, p: SwarmParams): ToolResult {
	if (ctx.caller) {
		const denied = permitted("scout", ctx.caller);
		if (denied) return fail(denied);
	}
	const spec = p.model?.trim() || undefined;
	const effort = p.effort || undefined;
	if (effort === "persistent") return fail(`persistent effort is not supported for scouts; use one of ${SCOUT_EFFORTS.join(", ")}`);
	const resolved = resolveModelAndEffort(ctx, spec, effort, undefined, undefined);
	if ("error" in resolved) return fail(resolved.error);
	if (resolved.suffixEffort === "persistent" || resolved.effort === "persistent") {
		return fail(`persistent effort is not supported for scouts; use one of ${SCOUT_EFFORTS.join(", ")}`);
	}
	const override = spec || effort ? { model: modelKey(resolved.model) || undefined, effort: resolved.effort } : undefined;
	// Bare action resets without creating an otherwise absent swarm.
	const rt = ctx.rt ?? (override ? ctx.ensure() : null);
	if (rt && "error" in rt) return fail(rt.error);
	rt?.setScoutOverride(override);
	return ok({
		scout: override ?? null,
		scout_default_effort: DEFAULT_SCOUT_EFFORT,
		scope: "newly added or revived workers",
		scout_effort_policy: SCOUT_EFFORT_POLICY,
		notes: resolved.notes.length ? resolved.notes : undefined,
	});
}

const REVIEWER_FORK = "a reviewer can fork only a reviewer or the coordinator, because a fork of an author inherits the author's view of its own work. Omit fork to start it fresh";

async function addOp(ctx: OpsContext, p: SwarmParams): Promise<ToolResult> {
	const caller0 = ctx.caller;
	if (caller0 && isSystemRole(caller0.role)) return fail(`${caller0.role} members cannot add members`);
	const role = p.role === undefined ? "worker" : MEMBER_ROLES.find(r => r === p.role);
	if (!role) return fail(`role must be one of ${MEMBER_ROLES.join(", ")}`);
	const ws: WorkspaceMode = p.workspace === "share" || p.workspace === "branch" ? p.workspace : "inherit";
	if (p.workspace !== undefined && p.workspace !== "inherit" && p.workspace !== "share" && p.workspace !== "branch")
		return fail('workspace must be "inherit", "share" or "branch"');
	// Everything is validated before the swarm is created: a refused add never leaves a swarm
	// directory behind. `rt0` is null before the first swarm (no members, no channels yet).
	const rt0 = ctx.rt;
	const callerRole = ctx.caller?.role ?? "coordinator";
	if (rt0?.finishing) return fail("finish is in progress");
	if (rt0?.spendExceeded()) return fail(`the swarm's spend ceiling ($${ctx.env.maxCostUsd}) was reached; no new members are started`);
	if (callerRole !== "coordinator" && ctx.caller && rt0) {
		if (role !== "worker" && role !== "reviewer") return fail(`only the coordinator adds a ${role}`);
		const depth = helperDepth(ctx.caller.name, n => rt0.members.get(n)?.addedBy);
		if (depth >= LIMITS.helperDepth) return fail(`helpers can be nested at most ${LIMITS.helperDepth} deep`);
	}
	const crossGen = p.fork !== undefined && p.fork !== "coordinator" ? parseCrossGenForkSpec(p.fork) : null;
	let brief = (p.brief ?? "").trim();
	const specs: ReserveSpec[] = [];
	if (isSystemRole(role)) {
		if (p.n !== undefined || p.tasks !== undefined || p.channels !== undefined || ws !== "inherit")
			return fail(`n, tasks, channels and workspace are not available for role ${role}`);
		if (p.fork !== undefined && (!crossGen || crossGen.kind === "invalid")) {
			return fail(
				crossGen?.kind === "invalid"
					? crossGen.reason
					: `fork on role ${role} only accepts an archived generation (prev/<name>, g<N>/<name>, or <session_id>:g<N>/<name>)`,
			);
		}
		const live = rt0?.workersOf(role) ?? [];
		if (live.length) return fail(`a ${role} is already live (${live.map(m => m.name).join(", ")})`);
		let next = role as string;
		for (let i = 2; rt0?.members.has(next); i++) next = `${role}-${i}`;
		if (p.name !== undefined && p.name !== next) return fail(`a ${role}'s name is assigned: omit name (next is ${next})`);
		specs.push({ name: next });
		if (!brief)
			brief =
				role === "narrator"
					? "You are the narrator. Follow your role block: keep the Overview files current."
					: "You are the monitor. Follow your role block: watch for stalls and nudge only when needed.";
	} else {
		const name = (p.name ?? "").trim();
		if (!name) return fail("name is required");
		if (ROLE_WORKER_NAME_RE.test(name)) return fail(`a ${role} may not be named ${name}; use role:"narrator" or role:"monitor"`);
		if (!brief) return fail("brief is required");
		if (p.tasks !== undefined && p.n !== undefined) return fail("use tasks or n, not both");
		if (p.tasks !== undefined) {
			if (!Array.isArray(p.tasks) || p.tasks.length < 1 || p.tasks.length > LIMITS.groupMax)
				return fail(`tasks must list 1..${LIMITS.groupMax} slices`);
			for (const [i, t] of p.tasks.entries()) {
				if (typeof t !== "string" || !t.trim()) return fail(`task ${i + 1} is empty`);
				if (t.length > LIMITS.taskChars) return fail(`task ${i + 1} is longer than ${LIMITS.taskChars} characters`);
				specs.push({ name: `${name}-${i + 1}`, task: t.trim() });
			}
		} else if (p.n !== undefined) {
			if (!Number.isInteger(p.n) || p.n < 2 || p.n > LIMITS.groupMax) return fail(`n must be an integer 2..${LIMITS.groupMax}`);
			for (let i = 1; i <= p.n; i++) specs.push({ name: `${name}-${i}` });
		} else specs.push({ name });
	}
	if (brief.length > LIMITS.briefChars) return fail(`brief is longer than ${LIMITS.briefChars} characters`);
	for (const s of specs) {
		if (!NAME_RE.test(s.name)) return fail(`invalid name ${s.name}: use ^[a-z][a-z0-9_-]{0,31}$`);
		if (hasKey(RESERVED_NAMES, s.name)) return fail(`${s.name} is reserved`);
		if (rt0?.members.has(s.name)) return fail(`${s.name} is already used (names are never reused, killed members included)`);
	}
	if ((rt0?.nonKilledCount() ?? 0) + specs.length > ctx.env.maxWorkers)
		return fail(`the swarm is limited to ${ctx.env.maxWorkers} members (OMP_SWARM_MAX_WORKERS)`);
	let channels: string[] | undefined;
	if (p.channels !== undefined) {
		channels = [];
		for (const c of p.channels) {
			if (c === MAIN) continue;
			const ch = rt0?.board.channel(c);
			if (!ch) return fail(`channel #${c} does not exist`);
			if (ch.archived) return fail(`channel #${c} is archived`);
			if (!channels.includes(c)) channels.push(c);
		}
	}
	const rawProfileSpec = p.profile?.trim();
	if (rawProfileSpec !== undefined) {
		if (callerRole !== "coordinator") return fail("only the coordinator can bind an agent profile");
		if (p.autobio === false) return fail("profile requires autobio (omit autobio or set autobio: true)");
		if (p.n !== undefined || p.tasks !== undefined) {
			return fail("profile cannot be combined with n or tasks (at most one member per swarm may own a writable profile)");
		}
	}
	let fork: AddGroup["fork"];
	if (p.fork !== undefined) {
		if (p.fork === "coordinator") {
			if (callerRole !== "coordinator") return fail("only the coordinator can fork the coordinator");
			const file = ctx.binding.sessionFile();
			if (!file || !existsSync(file)) return fail("the coordinator has no saved transcript yet");
			fork = { source: "coordinator", file };
		} else if (crossGen) {
			if (callerRole !== "coordinator") return fail("only the coordinator can fork from an archived swarm generation");
			if (crossGen.kind === "invalid") return fail(crossGen.reason);
		} else {
			const src = rt0?.members.get(p.fork);
			if (!rt0 || !src || src.role === "coordinator") return fail(`unknown fork source ${p.fork}`);
			const denied = permitted("fork", ctx.caller ?? rt0.coordinator, { name: src.name, role: src.role, addedBy: src.addedBy });
			if (denied) return fail(denied);
			if (role === "reviewer" && src.role !== "reviewer") return fail(REVIEWER_FORK);
			const file = src.sessionFile ? join(rt0.dir, "sessions", basename(src.sessionFile)) : "";
			if (!file || !existsSync(file)) return fail(`${src.name} has no saved transcript`);
			fork = { source: src.name, file };
		}
	}
	const fallbackModel = ctx.caller ? callerModel(ctx, ctx.caller) : ctx.binding.model();
	const fallbackEffort = ctx.caller ? callerEffort(ctx, ctx.caller) : ctx.binding.thinkingLevel();
	const callerKnown = ctx.caller !== undefined || fallbackModel !== undefined;
	const me = resolveModelAndEffort(ctx, p.model, p.effort, fallbackModel, fallbackEffort);
	if ("error" in me) return fail(me.error);
	if (me.model && !ctx.binding.hasAuth(me.model)) return fail(`no credentials are configured for ${modelKey(me.model)}`);
	const wantAutobio = p.autobio === true || rawProfileSpec !== undefined;
	if (wantAutobio) {
		if (!ctx.binding.autobioAvailable()) return fail("autobio is requested, but omp-autobio is not loaded in this omp session");
		const transportErr = ctx.binding.autobioTransportError(me.model);
		if (transportErr) return fail(transportErr);
	}
	if (rawProfileSpec !== undefined && rawProfileSpec.toLowerCase() === "keep" && (!crossGen || crossGen.kind === "invalid")) {
		return fail('profile:"keep" requires forking an archived member (prev/<name>, g<N>/<name>, or <session_id>:g<N>/<name>) that has a recorded profile');
	}
	let cleanupStagedFork: (() => void) | undefined;
	if (crossGen && crossGen.kind !== "invalid") {
		const ownBase = currentSwarmBaseDir(ctx);
		if ("error" in ownBase) return fail(ownBase.error);
		const staged = stageArchivedForkSource(crossGen, {
			currentBaseDir: ownBase.baseDir,
			currentSid: ctx.binding.sessionId,
			sessionFile: ctx.binding.sessionFile(),
			ephemeral: rt0?.ephemeral === true,
			currentGeneration: rt0?.generation,
		});
		if ("error" in staged) return fail(staged.error);
		if (role === "reviewer" && staged.archived.role !== "reviewer") {
			staged.cleanup();
			return fail(REVIEWER_FORK);
		}
		cleanupStagedFork = staged.cleanup;
		fork = {
			source: staged.source,
			file: staged.stagedFile,
			canonicalFile: staged.canonicalFile,
			archived: {
				generation: staged.archived.generation,
				dir: staged.archived.dir,
				memberName: staged.archived.memberName,
				autobio: staged.archived.autobio,
				inheritedPrefix: staged.archived.inheritedPrefix,
				profileName: staged.archived.profileName,
				profilePath: staged.archived.profilePath,
				conversationId: staged.archived.conversationId,
				forkPinEntryId: staged.archived.forkPinEntryId,
				snapshotPath: staged.stagedSnapshotPath,
			},
		};
	}
	try {
		let validatedProfile: { name: string; path: string } | undefined;
		if (rawProfileSpec !== undefined) {
			let specToResolve = rawProfileSpec;
			if (rawProfileSpec.toLowerCase() === "keep") {
				if (!fork?.archived?.profilePath) {
					return fail(`${fork?.source ?? p.fork} has no recorded persistent profile to keep; pass an explicit profile path instead`);
				}
				specToResolve = fork.archived.profilePath;
			}
			const resolved = ctx.binding.validateAutobioProfile
				? ctx.binding.validateAutobioProfile(specToResolve, ctx.binding.cwd)
				: { error: "profile validation is unavailable in this host" };
			if ("error" in resolved) return fail(resolved.error);
			const coordPath = ctx.binding.autobioProfilePath?.();
			if (coordPath) {
				let sameAsCoord = false;
				try {
					sameAsCoord = realpathSync(resolved.path) === realpathSync(coordPath);
				} catch {
					sameAsCoord = resolve(resolved.path) === resolve(coordPath);
				}
				if (sameAsCoord) {
					return fail("cannot bind the coordinator's own profile as a writable member profile; omit profile on a fork to inherit it read-only");
				}
			}
			if (rt0) {
				const conflict = rt0.externalProfileConflict(resolved.path);
				if (conflict) return fail(conflict);
			}
			validatedProfile = resolved;
		}
		const rtOrErr = rt0 ?? ctx.ensure();
		if ("error" in rtOrErr) return fail(rtOrErr.error);
		const rt = rtOrErr;
		const caller = ctx.caller ?? rt.coordinator;
		// A swarm opened just now (an interrupted earlier open of this session) may already hold names or profile bindings.
		if (!rt0) {
			for (const s of specs) if (rt.members.has(s.name)) return fail(`${s.name} is already used (names are never reused, killed members included)`);
			if (validatedProfile) {
				const conflict = rt.externalProfileConflict(validatedProfile.path);
				if (conflict) return fail(conflict);
			}
		}
		const inheritUnsetEffort =
			me.unsetEffort === true ||
			(callerKnown && me.effort === undefined && p.effort === undefined && me.suffixEffort === undefined && fallbackEffort === undefined);
		const group: AddGroup = {
			role,
			brief,
			model: me.model,
			effort: me.effort,
			...(inheritUnsetEffort ? { unsetEffort: true } : {}),
			workspace: ws,
			channels,
			fork,
			autobio: wantAutobio,
			...(validatedProfile ? { profile: validatedProfile } : {}),
		};
		if (caller.role === "coordinator") rt.gate.refusals = 0;
		const reserved = rt.reserve(caller, specs, group);
		const out = await rt.startReserved(caller, reserved, group);
		return ok({
			added: out.added.map(m =>
				prune({
					name: m.name,
					agent_id: m.agentId,
					role: m.role,
					model: m.model,
					effort: m.effort,
					autobio: m.autobio ? true : undefined,
					profile: m.profilePath || undefined,
					profile_name: m.profileName || undefined,
					workspace: prune({ mode: m.workspace.mode, path: m.workspace.path, branch: m.workspace.branch, base: m.workspace.base?.slice(0, 9) }),
					channels: rt.channelsView(m),
					brief_seq: m.briefSeq,
				}),
			),
			notes: [...me.notes, ...out.notes].length ? [...me.notes, ...out.notes] : undefined,
			errors: out.errors.length ? out.errors : undefined,
			head: rt.board.head,
			mode: modeOf(rt.binding),
			hint: rt.binding.headless ? HEADLESS_HINT : undefined,
			swarm_dir: rt.dir,
			open_board: openBoard(rt),
		});
	} finally {
		cleanupStagedFork?.();
	}
}

async function modelOp(ctx: OpsContext, p: SwarmParams): Promise<ToolResult> {
	const rt = ctx.rt;
	const caller = ctx.caller;
	if (!rt || !caller) {
		// No swarm yet: only the coordinator's own model, and nothing is created on disk (§8.1).
		// An effort-only change applies now; a model change waits on the binding for the run
		// boundary (or for the runtime, if a swarm is created first).
		if (p.name !== undefined) return fail("no swarm yet");
		if (p.model === undefined && p.effort === undefined) return fail("give model and/or effort");
		const b = ctx.binding;
		const me = resolveModelAndEffort(ctx, p.model, p.effort, b.model(), b.thinkingLevel());
		if ("error" in me) return fail(me.error);
		if (!me.model) return fail("the coordinator's model is not available; give model");
		const previous = { model: modelKey(b.model()), effort: b.thinkingLevel() ?? "" };
		const targetKey = modelKey(me.model);
		const notes = me.notes.length ? me.notes : undefined;
		if (targetKey === previous.model) {
			if (me.effort !== undefined) b.setThinkingLevel(me.effort);
			else if (me.unsetEffort) b.setThinkingLevel("inherit");
			const entry: SwitchEntry = { name: "coordinator", model: modelKey(b.model()), effort: b.thinkingLevel() ?? "", previous };
			return ok({ switched: [entry], notes });
		}
		b.pendingSelfSwitch = { model: targetKey, effort: me.effort, ...(me.unsetEffort ? { unsetEffort: true } : {}) };
		const entry: SwitchEntry = { name: "coordinator", model: previous.model, effort: previous.effort, previous, note: "Applies at your next turn boundary." };
		return ok({ scheduled: [entry], notes });
	}
	const targets = p.name !== undefined ? rt.expand(p.name) : [caller];
	if (!targets.length) return fail(`no member named ${p.name}`);
	const switched: SwitchEntry[] = [];
	const scheduled: SwitchEntry[] = [];
	const notes: string[] = [];
	const errors: { name: string; error: string }[] = [];
	for (const t of targets) {
		const denied = permitted("model", caller, { name: t.name, role: t.role, addedBy: t.addedBy });
		if (denied) {
			errors.push({ name: t.name, error: denied });
			continue;
		}
		let spec = p.model;
		if (spec === undefined && p.effort === undefined) {
			if (t === caller) {
				errors.push({ name: t.name, error: "give model and/or effort" });
				continue;
			}
			spec = modelKey(callerModel(ctx, caller));
		}
		const current = t.role === "coordinator" ? ctx.binding.model() : ctx.binding.models().find(m => modelKey(m) === t.model) ?? t.session?.model;
		const targetEffort = t.role === "coordinator" ? ctx.binding.thinkingLevel() : t.effort || undefined;
		const me = resolveModelAndEffort(ctx, spec, p.effort, current, targetEffort);
		if ("error" in me) {
			errors.push({ name: t.name, error: me.error });
			continue;
		}
		if (!me.model) {
			errors.push({ name: t.name, error: `${t.name}'s model ${t.model || "?"} is not available; give model` });
			continue;
		}
		if (t.autobio) {
			const transportErr = ctx.binding.autobioTransportError(me.model);
			if (transportErr) {
				errors.push({ name: t.name, error: transportErr });
				continue;
			}
		}
		for (const n of me.notes) if (!notes.includes(n)) notes.push(n);
		const out = await switchMember(rt, caller, t, me.model, me.effort, me.unsetEffort === true);
		if (out.kind === "error") errors.push({ name: t.name, error: out.error });
		else if (out.kind === "scheduled") scheduled.push(out.entry);
		else switched.push(out.entry);
	}
	return ok({
		switched: switched.length ? switched : undefined,
		scheduled: scheduled.length ? scheduled : undefined,
		notes: notes.length ? notes : undefined,
		errors: errors.length ? errors : undefined,
	});
}

async function killOp(ctx: OpsContext, p: SwarmParams): Promise<ToolResult> {
	const rt = ctx.rt;
	const caller = ctx.caller;
	if (!rt || !caller) return fail("no swarm yet");
	if (!p.name) return fail("name is required");
	const targets = rt.expand(p.name);
	if (!targets.length) return fail(`no member named ${p.name}`);
	const killed: string[] = [];
	const workspaces: unknown[] = [];
	const errors: { name: string; error: string }[] = [];
	await Promise.all(
		targets.map(async t => {
			const denied = permitted("kill", caller, { name: t.name, role: t.role, addedBy: t.addedBy });
			if (denied) {
				errors.push({ name: t.name, error: denied });
				return;
			}
			if (t === caller) {
				errors.push({ name: t.name, error: "a member cannot kill itself" });
				return;
			}
			const ws = await rt.kill(t, { discardIgnored: p.discard_ignored === true, keepWorkspace: p.keep_workspace === true });
			killed.push(t.name);
			if (ws) workspaces.push(ws);
		}),
	);
	return ok({ killed, workspaces: workspaces.length ? workspaces : undefined, errors: errors.length ? errors : undefined });
}

function reviveOp(ctx: OpsContext, p: SwarmParams): ToolResult {
	const rt = ctx.rt;
	const caller = ctx.caller;
	if (!rt || !caller) return fail("no swarm yet");
	const targets =
		p.name !== undefined
			? rt.expand(p.name)
			: [...rt.members.values()].filter(m => m.phase === "stopped" && wakePendingFor(rt, m).length > 0);
	if (p.name !== undefined && !targets.length) return fail(`no member named ${p.name}`);
	const reviving: string[] = [];
	const skipped: { name: string; reason: string }[] = [];
	for (const t of targets) {
		const denied = permitted("revive", caller, { name: t.name, role: t.role, addedBy: t.addedBy });
		if (denied) {
			skipped.push({ name: t.name, reason: denied });
			continue;
		}
		const why = rt.revive(t);
		if (why) skipped.push({ name: t.name, reason: why });
		else reviving.push(t.name);
	}
	if (caller.role === "coordinator") rt.gate.refusals = 0;
	return ok({ reviving, skipped: skipped.length ? skipped : undefined });
}

async function profileOp(ctx: OpsContext, p: SwarmParams): Promise<ToolResult> {
	const rt = ctx.rt;
	const caller = ctx.caller;
	if (!rt || !caller) return fail("no swarm yet");
	const name = (p.name ?? "").trim();
	if (!name) return fail("name is required");
	const profileSpec = (p.profile ?? "").trim();
	if (!profileSpec) return fail("profile path is required");
	const target = rt.members.get(name);
	if (!target) {
		const expanded = rt.expand(name);
		if (expanded.length > 1) return fail(`profile targets one member at a time; specify a single member instead of group prefix ${name}`);
		return fail(`no member named ${name}`);
	}
	const denied = permitted("profile", caller, { name: target.name, role: target.role, addedBy: target.addedBy });
	if (denied) return fail(denied);
	const out = await rt.attachProfile(target, profileSpec, ctx.binding.cwd);
	if ("error" in out) return fail(out.error);
	return ok({
		member: out.member,
		profile_name: out.profileName,
		profile: out.profilePath,
		reloaded: out.reloaded,
		unchanged: out.unchanged,
		note: out.note,
	});
}

async function mergeOp(ctx: OpsContext, p: SwarmParams): Promise<ToolResult> {
	const rt = ctx.rt;
	const caller = ctx.caller;
	if (!rt || !caller) return fail("no swarm yet");
	const name = (p.name ?? "").trim();
	if (!name) return fail("name is required");
	const target = rt.members.get(name);
	if (!target) {
		const expanded = rt.expand(name);
		if (expanded.length > 1) return fail(`merge targets one worker at a time; specify a single member instead of group prefix ${name}`);
		return fail(`no member named ${name}`);
	}
	const denied = permitted("merge", caller, { name: target.name, role: target.role, addedBy: target.addedBy });
	if (denied) return fail(denied);
	const budgetTokens = p.budget_tokens ?? LIMITS.mergeDefaultBudgetTokens;
	if (!Number.isInteger(budgetTokens) || budgetTokens < LIMITS.mergeMinBudgetTokens || budgetTokens > LIMITS.mergeMaxBudgetTokens) {
		return fail(`budget_tokens must be an integer ${LIMITS.mergeMinBudgetTokens}..${LIMITS.mergeMaxBudgetTokens}`);
	}
	const focus = p.focus?.trim() || undefined;
	if (focus && focus.length > LIMITS.mergeFocusChars) {
		return fail(`focus is longer than ${LIMITS.mergeFocusChars} characters`);
	}
	const wantKill = p.kill === true;
	const out = await rt.merge(target, {
		budgetTokens,
		focus,
		kill: wantKill,
		discardIgnored: p.discard_ignored === true,
		keepWorkspace: p.keep_workspace === true,
		signal: ctx.signal,
	});
	if ("error" in out) return fail(out.error);
	const r = out.result;
	if (r.status === "empty") {
		return ok({
			merged: out.member,
			status: "empty",
			summary: "",
			budget_tokens: budgetTokens,
			reason: r.reason ?? "no post-fork work to summarize",
			note: wantKill ? "worker was not killed because there was nothing to merge; call kill separately if intended" : undefined,
		});
	}
	return ok({
		merged: out.member,
		status: r.status,
		summary: r.summary ?? "",
		summary_tokens: r.summaryTokens,
		budget_tokens: budgetTokens,
		from_entry_id: r.fromEntryId,
		to_entry_id: r.toEntryId,
		last_included_entry_id: r.lastIncludedEntryId,
		start_turn: r.startTurn,
		end_turn: r.endTurn,
		segments_included: r.segmentIdsIncluded,
		verbatim_turns_included: r.verbatimTurnsIncluded,
		passes: r.passes,
		model: r.modelKey,
		usage: r.usage,
		killed: out.killed,
		workspace: out.workspace,
	});
}

async function newOp(ctx: OpsContext, p: SwarmParams): Promise<ToolResult> {
	if (ctx.isWorker || (ctx.caller && ctx.caller.role !== "coordinator")) {
		return fail("only the coordinator can start a new swarm");
	}
	if (!ctx.rotate) return fail("starting a new swarm is not supported in this host context");
	const title = p.title?.trim() || undefined;
	if (title && title.length > LIMITS.titleChars) {
		return fail(`title is longer than ${LIMITS.titleChars} characters`);
	}
	const out = await ctx.rotate({ title, abandon: p.abandon === true });
	if ("error" in out) return fail(out.error);
	return ok({
		generation: out.generation,
		swarm_dir: out.swarm_dir,
		title: out.title,
		open_board: openBoard(out.rt),
		archived: out.archived,
		abandoned: out.abandoned?.length ? out.abandoned : undefined,
	});
}

async function finishOp(ctx: OpsContext, p: SwarmParams): Promise<ToolResult> {
	const rt = ctx.rt;
	const caller = ctx.caller;
	if (!rt || !caller) return fail("no swarm yet");
	if (caller.role !== "coordinator") return fail("only the coordinator can finish");
	const summary = (p.summary ?? "").trim();
	if (!summary) return fail("summary is required");
	if (summary.length > LIMITS.summaryChars) return fail(`summary is longer than ${LIMITS.summaryChars} characters`);
	if (!mentionsNobody(summary, [...rt.members.keys()]) || /(^|\s)@/.test(summary))
		return fail("the summary must not mention anyone (no @name, @all or @#channel): a [done] post that names someone is not a completion");
	if (/^\s*\[abandoned\]/im.test(summary)) return fail("the summary must not contain an [abandoned] line; pass abandon:true instead");
	rt.gate.refusals = 0;
	const r = await rt.finish(summary, p.abandon === true);
	if ("error" in r) return fail(r.error);
	return ok({ completion: completionLabel(rt), seq: r.seq, abandoned: r.abandoned.length ? r.abandoned : undefined });
}

function channelOp(ctx: OpsContext, p: SwarmParams): ToolResult {
	const caller0 = ctx.caller;
	const op = p.op;
	if (op !== "create" && op !== "list" && op !== "subscribe" && op !== "unsubscribe" && op !== "archive")
		return fail('channel needs op: "create" | "list" | "subscribe" | "unsubscribe" | "archive"');
	if (p.wake_mode !== undefined && op !== "subscribe") return fail('wake_mode goes with op:"subscribe"');
	if (op === "list") {
		if (!ctx.rt) return ok({ channels: [] });
		return ok({ channels: ctx.rt.channelList() });
	}
	const name = (p.channel ?? "").trim().toLowerCase();
	if (op === "create") {
		if (caller0 && caller0.role !== "coordinator") return fail("only the coordinator can create channels");
		if (!CHANNEL_RE.test(name) || hasKey(RESERVED_CHANNELS, name)) return fail(`invalid channel name ${JSON.stringify(name)}: ^[a-z][a-z0-9-]{0,23}$, not main/all/here`);
		const rt = ctx.rt ?? ctx.ensure();
		if ("error" in rt) return fail(rt.error);
		if (rt.board.channel(name)) return fail(`channel #${name} already exists`);
		const topic = (p.topic ?? "").trim().slice(0, 200);
		const r = rt.createChannel(rt.coordinator, name, topic);
		if ("error" in r) return fail(r.error);
		return ok({ channel: name, seq: r.msg.seq });
	}
	const rt = ctx.rt;
	const caller = ctx.caller;
	if (!rt || !caller) return fail("no swarm yet");
	if (!name && p.wake_mode === undefined) return fail(op === "subscribe" ? "subscribe needs a channel, a wake_mode, or both" : `${op} needs a channel`);
	const ch = rt.board.channel(name);
	if (!ch && name) return fail(`channel #${name} does not exist`);
	if (op === "archive" && ch) {
		const denied = permitted("channel_archive", caller);
		if (denied) return fail(denied);
		if (ch.archived) return fail(`channel #${name} is already archived`);
		const r = rt.archiveChannel(caller, name);
		if ("error" in r) return fail(r.error);
		return ok({ channel: name, seq: r.msg.seq });
	}
	if (ch?.archived) return fail(`channel #${name} is archived`);
	const targets = p.name !== undefined ? rt.expand(p.name) : [caller];
	if (!targets.length) return fail(`no member named ${p.name}`);
	for (const t of targets) {
		const target = { name: t.name, role: t.role, addedBy: t.addedBy };
		const denied = (ch && permitted("channel_subscribe", caller, target)) || (p.wake_mode && permitted("wake_mode", caller, target));
		if (denied) return fail(denied);
		if (t.killed) return fail(`${t.name} is killed`);
	}
	const members = targets.map(t => t.name);
	let seq: number | undefined;
	if (ch) {
		const r = rt.subscribe(caller, op === "unsubscribe" ? op : "subscribe", name, targets);
		if ("error" in r) return fail(r.error);
		seq = r.msg.seq;
	}
	if (p.wake_mode) rt.setWakeMode(targets, p.wake_mode);
	return ok({ channel: ch ? name : undefined, wake_mode: p.wake_mode, members, seq });
}

// ---------------------------------------------------------------------------
// post_message
// ---------------------------------------------------------------------------

function unknownMentions(rt: SwarmRuntime, text: string): string[] {
	const out = new Set<string>();
	const names = [...rt.members.keys()];
	for (const { channel, word, token } of addressWords(text)) {
		const known = channel ? word === MAIN || !!rt.board.channel(word) : word === "all" || names.some(n => answersTo(n, word));
		if (!known) out.add(token);
	}
	return [...out];
}

export function postMessageOp(ctx: OpsContext, p: PostParams): ToolResult {
	const rt = ctx.rt;
	const caller = ctx.caller;
	if (!rt || !caller) return fail("no swarm yet", 'add a worker first with swarm{action:"add", …}');
	if (caller.role === "narrator") return fail("the narrator does not post");
	const text = typeof p.text === "string" ? p.text : "";
	if (!text.trim()) return fail("text is empty");
	if (text.length > LIMITS.postChars) return fail(`text is longer than ${LIMITS.postChars} characters`);
	if (channelMentions(text).includes(MAIN)) return fail("@#main calls nobody; name members, or use @all");
	let channel = p.channel?.trim().toLowerCase();
	if (!channel) {
		channel = rt.defaultChannel(caller);
		const ch = channel === MAIN ? undefined : rt.board.channel(channel);
		if (ch?.archived) return fail(`your default channel #${channel} is archived; pass channel explicitly`);
	}
	if (channel !== MAIN) {
		const ch = rt.board.channel(channel);
		if (!ch) return fail(`channel #${channel} does not exist`);
		if (ch.archived) return fail(`channel #${channel} is archived`);
		if (isTaskRole(caller.role)) {
			const set = effectiveChannels(caller.role, caller.channels, caller.name);
			if (!set.includes(channel) && !set.includes("*")) return fail(`${caller.name} is not subscribed to #${channel}; post in main or one of your channels`);
		}
	}
	const r = rt.commitPost(caller, text, { channel });
	if ("error" in r) return fail(r.error);
	const addr = rt.board.addressees(r.msg, [...rt.members.keys()].filter(n => n !== caller.name));
	const isDone = caller.role === "coordinator" && text.trimStart().startsWith("[done]");
	return ok({
		seq: r.msg.seq,
		channel,
		mentions: addr.mentions,
		all: addr.all,
		channel_mentions: addr.channels,
		woke: r.woke,
		unknown_mentions: (() => {
			const u = unknownMentions(rt, text);
			return u.length ? u : undefined;
		})(),
		stopped: r.stopped.length ? r.stopped : undefined,
		hint: r.stopped.length
			? `${r.stopped.join(", ")} ${r.stopped.length > 1 ? "are" : "is"} stopped; swarm{action:"revive", name} starts ${r.stopped.length > 1 ? "them" : "it"} again`
			: undefined,
		completion: isDone ? completionLabel(rt) : undefined,
	});
}

// ---------------------------------------------------------------------------
// read_board
// ---------------------------------------------------------------------------

function statusRows(rt: SwarmRuntime): Record<string, unknown>[] {
	return [...rt.members.values()].map(m => {
		const posts = rt.board.postsBy(m.name);
		const last = posts[posts.length - 1];
		const row: Record<string, unknown> = {
			name: m.name,
			role: m.role,
			state: m.state,
			detail: m.detail,
			wake_mode: m.wakeMode,
			last_read_seq: m.lastReadSeq,
			channels: rt.channelsView(m),
		};
		if (last !== undefined) {
			row.last_post_seq = last;
			row.last_post_time = rt.board.messages[last - 1]?.time;
		}
		if (m.failure) row.error = `${m.failure.kind}: ${m.failure.text}`;
		return row;
	});
}

export function readBoardOp(ctx: OpsContext, p: ReadParams): ToolResult {
	const rt = ctx.rt;
	const caller = ctx.caller;
	if (!rt || !caller) return ok({ swarm: null, head: 0, messages: [] }, true);
	const head = rt.board.head;
	if (p.status) return ok({ head, tail_from_seq: 1, members: statusRows(rt) });
	if (p.since !== undefined && (!Number.isInteger(p.since) || p.since < 0)) return fail("since must be an integer ≥ 0");
	if (p.since !== undefined && p.since > head) return fail(`since ${p.since} is beyond the board head ${head}`);
	const limit = Math.max(1, Math.min(LIMITS.readPage.maxLimit, Math.trunc(p.limit ?? LIMITS.readPage.limit)));
	const channel = p.channel?.trim().toLowerCase();
	if (channel !== undefined && channel !== "*" && channel !== MAIN && !rt.board.channel(channel))
		return fail(`channel #${channel} does not exist`);
	const cursor = pageFloor(caller);
	let since = p.since ?? cursor;
	let sinceNote: number | undefined;
	if (channel === undefined && since > cursor) {
		sinceNote = since;
		since = cursor; // never skip an unread post
	}
	const ownView = channel === undefined;
	const history = ownView && since < cursor;
	const aside = ownView && caller.delivery?.addressedSeqs ? caller.delivery : undefined;
	const excludeQueued = !history && aside?.status === "dispatched" ? aside.addressedSeqs : undefined;
	const page = rt.board.page(caller.name, caller.role, since, {
		limit, maxBytes: LIMITS.readPage.maxBytes, channel,
		exclude: ownView && !history ? caller.addressedRead : undefined,
		excludeQueued,
	});
	if (ownView && page.messages.length && !(history && aside)) {
		// Before dispatch a current read can take over the slot. After dispatch it can only
		// acknowledge posts not in the host-owned aside.
		if (aside?.status === "admitted") caller.delivery = undefined;
		const newAddressed =
			!history &&
			page.messages.some(
				p => p.seq > cursor && p.agent !== caller.name && p.ring.mentions.has(caller.name) && !caller.addressedRead?.has(p.seq),
			);
		registerReadDelivery(rt, caller, ctx.toolCallId, page, newAddressed);
	}
	return ok(
		{
			head,
			since,
			since_used: sinceNote !== undefined ? since : undefined,
			messages: page.messages.map(m => toPageMessage(m, caller.name)),
			more: page.more,
			next_since: page.next_since,
		},
		page.messages.length === 0,
	);
}

