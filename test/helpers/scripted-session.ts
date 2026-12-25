// Scripted WorkerSession/SessionFactory (§12.2). Scripted turns call the real member tools and
// emit the events the host emits (assistant message_end with tool-call lists before tool
// execution, tool_execution_start/end, custom/user message_end receipts, turn_end, agent_end).
// Sends can be told to drop, delay, reject or fold.

import { mkdirSync, writeFileSync } from "node:fs";
import type {
	AttachProfileOptions,
	CreateWorkerOptions,
	CustomWakeMessage,
	HostMessage,
	ImageAttachment,
	ModelInfo,
	RangeSummaryRequest,
	RangeSummaryResult,
	SessionFactory,
	TranscriptEntry,
	WakeSources,
	WorkerEvent,
	WorkerSession,
} from "../../src/runtime/ports.ts";
export interface ToolOut {
	details: Record<string, unknown>;
	isError?: boolean;
	useless?: boolean;
	content: { type: string; text: string }[];
}

export interface TurnCtx {
	readonly name: string;
	/** The text that started this run (prompt or wake). */
	readonly input: string;
	readonly signal: AbortSignal;
	readonly session: ScriptedSession;
	/** One tool call as its own response. */
	call(tool: string, params?: Record<string, unknown>): Promise<ToolOut>;
	/** Several tool calls in one response (executed concurrently, like the host's shared mode). */
	batch(calls: [string, Record<string, unknown>][]): Promise<ToolOut[]>;
	/** Ends the run with an error (stopReason "error"). */
	fail(message: string): never;
}

export type Brain = (t: TurnCtx) => Promise<void>;

export type SendMode = "normal" | "drop" | "reject" | "fold" | "hang";

class RunFailed extends Error {}

interface MemberToolLike {
	name: string;
	readonly __isToolDefinition: true;
	execute(toolCallId: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown): Promise<ToolOut>;
}
let callSeq = 0;
let entrySeq = 0;

export class ScriptedSession implements WorkerSession {
	readonly agentId: string;
	readonly sessionId: string;
	readonly sessionFile: string | undefined;
	readonly name: string;
	model: ModelInfo | undefined;
	thinkingLevel: string | undefined;
	readonly tools: Map<string, MemberToolLike>;
	readonly #listeners = new Set<(e: WorkerEvent) => void>();
	readonly #runListeners = new Set<(state: "running" | "idle") => void>();
	readonly teardown: string[] = [];
	readonly #factory: ScriptedFactory;
	readonly entries: TranscriptEntry[] = [];
	#run: { ac: AbortController; done: Promise<void> } | undefined;
	#asides: HostMessage[] = [];
	#steers: HostMessage[] = [];
	#runOpen = false;
	get isRunActive(): boolean {
		return this.#runOpen;
	}
	wakeSources: WakeSources | undefined;
	get hasBackgroundWork(): boolean {
		return !!this.wakeSources;
	}
	get hasPendingSteering(): boolean {
		return this.#steers.length > 0;
	}
	#last: HostMessage | undefined;
	#disposing = false;
	disposed = false;
	/** Set by a test (or a brain) to emulate the host cost gate refusing a request. */
	costCapRefusal: { readonly message: string } | undefined;
	readonly inputs: string[] = [];
	readonly steers: { text: string; images?: readonly ImageAttachment[] }[] = [];
	readonly opts: CreateWorkerOptions;
	readonly forkPinEntryId?: string;
	readonly mergeFromEntryId?: string;
	readonly inheritedPrefix?: boolean;
	readonly summaryRequests: RangeSummaryRequest[] = [];

	constructor(factory: ScriptedFactory, opts: CreateWorkerOptions, id: string) {
		this.#factory = factory;
		this.opts = opts;
		this.name = opts.name;
		this.agentId = factory.resolvedIds.get(opts.name) ?? opts.agentId;
		this.sessionId = id;
		this.sessionFile = `${opts.sessionsDir}/${id}.jsonl`;
		this.model = opts.model;
		this.thinkingLevel = opts.effort;
		this.tools = new Map((opts.customTools as MemberToolLike[]).map(t => [t.name, t]));
		this.inheritedPrefix = opts.autobio?.inheritedPrefix;
		if (opts.mode.kind === "fork" && opts.autobio?.forkPinText) {
			this.forkPinEntryId = `pin-${opts.name}-${id}`;
		} else if (opts.mode.kind === "fork" && opts.autobio?.externalProfile) {
			this.mergeFromEntryId = `cont-${opts.name}-${id}`;
		}
	}
	get isStreaming(): boolean {
		return !!this.#run;
	}

	emit(e: WorkerEvent): void {
		if (!this.disposed && e.type === "message_end" && "message" in e && e.message.role === "assistant" && e.message.usage)
			this.opts.onOwnedUsage?.({ usage: e.message.usage, model: e.message.model, provider: e.message.provider });
		for (const l of [...this.#listeners]) l(e);
	}

	subscribe(listener: (event: WorkerEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	subscribeRunState(listener: (state: "running" | "idle") => void): () => void {
		this.#runListeners.add(listener);
		return () => this.#runListeners.delete(listener);
	}

	/** Emulates cancelled jobs whose results are suppressed: a paused run ends without a turn. */
	cancelBackgroundWork(): void {
		this.teardown.push("cancelJobs");
		if (!this.wakeSources) return;
		this.wakeSources = undefined;
		if (!this.#run) this.endRun();
	}

	#entry(message: HostMessage): void {
		const id = `e${++entrySeq}`;
		this.entries.push({ type: "message", id, parentId: this.entries[this.entries.length - 1]?.id ?? null, message, timestamp: new Date().toISOString() });
	}

	#toolCtx() {
		return {
			sessionManager: {
				getSessionId: () => this.sessionId,
				getBranch: () => this.entries,
			},
		};
	}

	#receive(message: HostMessage): void {
		this.emit({ type: "message_start", message });
		this.emit({ type: "message_end", message });
		this.#entry(message);
	}

	#drainAsides(): string | undefined {
		const queued = this.#asides;
		this.#asides = [];
		for (const message of queued) this.#receive(message);
		const last = queued[queued.length - 1];
		if (!last) return undefined;
		return typeof last.content === "string" ? last.content : (last.content ?? []).map(b => b.text ?? "").join("");
	}

	#drainSteers(): string | undefined {
		const queued = this.#steers;
		this.#steers = [];
		for (const message of queued) this.#receive(message);
		const last = queued[queued.length - 1];
		if (!last) return undefined;
		return typeof last.content === "string" ? last.content : (last.content ?? []).map(b => b.text ?? "").join("");
	}

	#beginDispose(): void {
		if (this.#disposing) return;
		this.#disposing = true;
		this.#drainAsides();
	}

	async #startRun(input: string, receipt: HostMessage): Promise<void> {
		const ac = new AbortController();
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#run = { ac, done: promise };
		this.inputs.push(input);
		if (!this.#runOpen) {
			this.#runOpen = true;
			for (const listener of this.#runListeners) listener("running");
		}
		this.emit({ type: "agent_start" });
		this.#receive(receipt);
		const brain = this.#factory.brains.get(this.name) ?? this.#factory.defaultBrain;
		let turnInput = input;
		let stopReason: string;
		const ctx: TurnCtx = {
			name: this.name,
			get input() { return turnInput; },
			signal: ac.signal,
			session: this,
			call: (tool, params = {}) => ctx.batch([[tool, params]]).then(r => r[0] as ToolOut),
			batch: async calls => {
				if (ac.signal.aborted) throw new RunFailed("aborted");
				const ids = calls.map(() => `call_${++callSeq}`);
				const assistant: HostMessage = {
					role: "assistant",
					content: calls.map(([name, args], i) => ({ type: "toolCall", id: ids[i], name, arguments: args })),
					stopReason: "toolUse",
					provider: this.model?.provider,
					model: this.model?.id,
					usage: this.#factory.usage.get(this.name) ?? { totalTokens: 15, cost: { total: 0.001 } },
				};
				this.emit({ type: "message_end", message: assistant });
				this.#entry(assistant);
				const results = await Promise.all(
					calls.map(async ([name, args], i) => {
						const id = ids[i] as string;
						this.emit({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
						const tool = this.tools.get(name);
						const out: ToolOut = tool
							? await tool.execute(id, args, ac.signal, undefined, this.#toolCtx())
							: { details: { error: `unknown tool ${name}` }, isError: true, content: [{ type: "text", text: "" }] };
						this.emit({ type: "tool_execution_end", toolCallId: id, toolName: name, isError: !!out.isError, result: out });
						this.#entry({ role: "toolResult", toolCallId: id, toolName: name, isError: !!out.isError, content: out.content as HostMessage["content"] });
						return out;
					}),
				);
				this.emit({ type: "turn_end" });
				if (ac.signal.aborted) throw new RunFailed("aborted");
				this.#drainAsides();
				return results;
			},
			fail: (message: string): never => {
				throw new RunFailed(`error:${message}`);
			},
		};
		for (;;) {
			stopReason = "stop";
			let errorMessage: string | undefined;
			try {
				await brain(ctx);
				if (ac.signal.aborted) stopReason = "aborted";
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (ac.signal.aborted || msg === "aborted") stopReason = "aborted";
				else {
					stopReason = "error";
					errorMessage = msg.startsWith("error:") ? msg.slice(6) : msg;
				}
			}
			this.#last = {
				role: "assistant",
				content: [{ type: "text", text: "turn end" }],
				stopReason,
				errorMessage,
				provider: this.model?.provider,
				model: this.model?.id,
				usage: this.#factory.usage.get(this.name) ?? { totalTokens: 5, cost: { total: 0.0005 } },
			};
			this.emit({ type: "message_end", message: this.#last });
			this.#entry(this.#last);
			this.emit({ type: "turn_end" });
			// A stop-boundary steer or aside buys another model turn in the same loop.
			const next = stopReason === "stop" && !this.#disposing ? (this.#drainSteers() ?? this.#drainAsides()) : undefined;
			if (next === undefined) break;
			turnInput = next;
		}
		this.#run = undefined;
		// The host announces the end of an errored loop as non-final before a stranded
		// aside or steer resumes it. This is a new agent_start in the same native run.
		const stranded = this.#disposing ? undefined : (this.#steers.shift() ?? this.#asides.shift());
		if (stranded) {
			this.emit({ type: "agent_pause", yielded: true, awaiting: false });
			const strandedText = typeof stranded.content === "string" ? stranded.content : (stranded.content ?? []).map(b => b.text ?? "").join("");
			void this.#startRun(strandedText, stranded);
		} else if (stopReason !== "aborted" && this.wakeSources) this.emit({ type: "agent_pause", yielded: true, awaiting: true });
		else this.endRun();
		resolve();
	}

	endRun(): void {
		if (!this.#runOpen) return;
		this.#runOpen = false;
		for (const listener of this.#runListeners) listener("idle");
		this.emit({ type: "agent_end" });
	}

	async prompt(text: string): Promise<unknown> {
		const mode = this.#factory.sendMode(this.name);
		if (mode === "reject") throw new Error("prompt rejected (scripted)");
		if (mode === "drop") return false;
		if (mode === "hang") return new Promise(() => {});
		await this.#startRun(text, { role: "user", content: [{ type: "text", text }] });
		return true;
	}

	async steer(text: string, images?: readonly ImageAttachment[], onAdmitted?: () => void): Promise<boolean> {
		if (this.#disposing) return false;
		const mode = this.#factory.sendMode(this.name);
		const gate = this.#factory.steerGates.get(this.name);
		if (gate) await gate;
		if (this.#disposing || this.disposed) return false;
		if (mode === "reject") throw new Error("steer rejected (scripted)");
		if (mode === "drop") throw new Error("steer dropped (scripted)");
		if (mode === "hang") return new Promise(() => {});
		this.steers.push({ text, images });
		const receipt: HostMessage = { role: "user", content: [{ type: "text", text }] };
		if (this.#run) {
			this.#steers.push(receipt);
			onAdmitted?.();
			return true;
		}
		onAdmitted?.();
		await this.#startRun(text, receipt);
		return true;
	}

	async sendCustomMessage(message: CustomWakeMessage, _options: { deliverAs: "aside" }): Promise<boolean> {
		if (this.#disposing) return false;
		const mode = this.#factory.sendMode(this.name);
		this.#factory.sent.push({ name: this.name, message });
		if (mode === "reject") throw new Error("send rejected (scripted)");
		if (mode === "drop") return false;
		if (mode === "hang") return new Promise(() => {});
		const receipt: HostMessage = { role: "custom", customType: message.customType, content: message.content, details: message.details };
		if (mode === "fold") {
			this.#receive(receipt);
			return false;
		}
		if (this.#run) {
			this.#asides.push(receipt);
			return false;
		}
		await this.#startRun(message.content, receipt);
		return true;
	}

	async abort(): Promise<void> {
		this.teardown.push("abort");
		const r = this.#run;
		if (!r) return;
		r.ac.abort();
		await r.done;
	}

	async waitForIdle(): Promise<void> {
		while (this.#run) await this.#run.done;
	}

	async setModelTemporary(model: ModelInfo, effort?: string): Promise<void> {
		const f = this.#factory.switchBehavior(this.name);
		if (f === "throw-before") throw new Error("switch failed before applying (scripted)");
		this.model = model;
		if (effort === "inherit") this.thinkingLevel = undefined;
		else if (effort !== undefined) this.thinkingLevel = effort;
		const gate = this.#factory.switchGates.get(this.name);
		if (gate) await gate;
		if (f === "throw-after") throw new Error("reconcile failed after applying (scripted)");
		if (f === "slow") await Bun.sleep(50);
	}

	setThinkingLevel(effort: string | undefined): void {
		this.thinkingLevel = effort;
		this.emit({ type: "thinking_level_changed", thinkingLevel: effort });
	}

	getLastAssistantMessage(): HostMessage | undefined {
		return this.#last;
	}

	branchEntries(): readonly TranscriptEntry[] {
		return this.entries;
	}

	async summarizeRange(request: RangeSummaryRequest): Promise<RangeSummaryResult> {
		this.summaryRequests.push(request);
		const handler = this.#factory.summaryHandlers.get(this.name);
		if (handler) return handler(request, this);
		return {
			status: "ok",
			summary: `Autobiographical summary for ${this.name} (budget ${request.budgetTokens})`,
			summaryTokens: 42,
			fromEntryId: request.fromEntryId ?? this.forkPinEntryId,
			toEntryId: this.entries.at(-1)?.id ?? "leaf",
			startTurn: 1,
			endTurn: Math.max(1, this.inputs.length),
			segmentIdsIncluded: [],
			verbatimTurnsIncluded: Math.max(1, this.inputs.length),
			passes: 1,
			modelKey: this.model ? `${this.model.provider}/${this.model.id}` : "mock/worker-a",
			usage: { input: 200, output: 42, cacheRead: 0, cacheWrite: 0, totalTokens: 242, costTotal: 0.0005 },
		};
	}

	async stop(): Promise<void> {
		this.#beginDispose();
		await this.abort();
		await this.dispose();
	}

	hostKill(): void {
		this.teardown.push("hostKill");
		this.opts.onHostKill(this);
		this.#beginDispose();
	}

	async hostRelease(killed: boolean): Promise<void> {
		const disposed = Promise.resolve().then(() => this.dispose());
		if (!killed) this.opts.onHostDispose(this, false, disposed.then(() => this.waitForIdle()));
		await disposed;
		this.teardown.push("hostRelease");
		if (killed) this.opts.onHostRelease(() => this.waitForIdle());
	}

	async dispose(): Promise<void> {
		this.teardown.push("dispose");
		this.#beginDispose();
		if (this.#factory.disposeHangs.has(this.name)) return new Promise(() => {});
		const gate = this.#factory.disposeGates.get(this.name);
		if (gate) await gate;
		this.disposed = true;
		if (this.wakeSources) {
			this.teardown.push(`cancel/reap ${this.agentId}`);
			this.wakeSources = undefined;
		}
		this.#run?.ac.abort();
	}
}

export class ScriptedFactory implements SessionFactory {
	readonly brains = new Map<string, Brain>();
	readonly sessions = new Map<string, ScriptedSession>();
	readonly resolvedIds = new Map<string, string>();
	readonly all: ScriptedSession[] = [];
	readonly created: CreateWorkerOptions[] = [];
	readonly sent: { name: string; message: CustomWakeMessage }[] = [];
	readonly sendModes = new Map<string, SendMode[]>();
	readonly switchModes = new Map<string, string>();
	readonly switchGates = new Map<string, Promise<void>>();
	readonly steerGates = new Map<string, Promise<void>>();
	readonly disposeHangs = new Set<string>();
	readonly disposeGates = new Map<string, Promise<void>>();
	/** Gates construction per name (resolve to let it finish). */
	readonly gates = new Map<string, Promise<void>>();
	readonly failCreate = new Map<string, string | Error>();
	readonly failAttachProfile = new Map<string, string | Error>();
	readonly attachedProfiles: AttachProfileOptions[] = [];
	readonly summaryHandlers = new Map<string, (req: RangeSummaryRequest, session: ScriptedSession) => Promise<RangeSummaryResult> | RangeSummaryResult>();
	/** Usage every assistant message of a member reports (default: priced). */
	readonly usage = new Map<string, HostMessage["usage"]>();
	defaultBrain: Brain = async () => {};
	#ids = 0;
	readonly printWake: boolean[] = [];
	setPrintWake(active: boolean): void {
		this.printWake.push(active);
	}
	async dispose(): Promise<void> {}

	sendMode(name: string): SendMode {
		const q = this.sendModes.get(name);
		return q?.shift() ?? "normal";
	}

	switchBehavior(name: string): string {
		return this.switchModes.get(name) ?? "ok";
	}

	async attachProfile(o: AttachProfileOptions): Promise<void> {
		const fail = this.failAttachProfile.get(o.name);
		if (fail) throw typeof fail === "string" ? new Error(fail) : fail;
		this.attachedProfiles.push(o);
	}

	async create(o: CreateWorkerOptions): Promise<WorkerSession> {
		this.created.push(o);
		const gate = this.gates.get(o.name);
		if (gate) await gate;
		const fail = this.failCreate.get(o.name);
		if (fail) throw typeof fail === "string" ? new Error(fail) : fail;
		const id = o.mode.kind === "revive" ? o.mode.conversationId : `conv-${o.name}-${++this.#ids}`;
		const s = new ScriptedSession(this, o, id);
		if (o.mode.kind !== "revive" && s.sessionFile) {
			mkdirSync(o.sessionsDir, { recursive: true });
			writeFileSync(s.sessionFile, `${JSON.stringify({ type: "session", version: 3, id, cwd: o.cwd })}\n`);
		}
		this.sessions.set(o.name, s);
		this.all.push(s);
		return s;
	}
}
