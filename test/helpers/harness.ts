// Integration harness: a real SwarmRuntime over scripted worker sessions and a fake main binding.
// Coordinator tool calls go through the real ops with the main-session receipts emulated.

import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import { readEnv, type SwarmEnv, TIMING } from "../../src/env.ts";
import type {
	CoordinatorPort,
	CustomWakeMessage,
	ModelInfo,
	PendingSwitch,
	ThinkingCaps,
	TranscriptEntry,
	UsageSource,
} from "../../src/runtime/ports.ts";
import { SwarmRegistry } from "../../src/runtime/registry.ts";
import { type RuntimeDeps, SwarmRuntime } from "../../src/runtime/runtime.ts";
import { defaultGit } from "../../src/runtime/workspace.ts";
import { makeMemberTools } from "../../src/tools/member-tools.ts";
import {
	type OpsContext,
	postMessageOp,
	readBoardOp,
	swarmOp,
	type ToolResult,
} from "../../src/tools/ops.ts";
import { buildSchemas, type Zod } from "../../src/tools/schemas.ts";
import { ScriptedFactory } from "./scripted-session.ts";

export const REPO = join(import.meta.dir, "..", "..");

export const MODELS: ModelInfo[] = [
	{ provider: "mock", id: "coord", reasoning: true },
	{ provider: "mock", id: "worker-a", reasoning: true },
	{ provider: "mock", id: "worker-b", reasoning: true },
	{ provider: "mock", id: "worker-limited", reasoning: true },
	{ provider: "mock", id: "worker-persistent", reasoning: true },
	{ provider: "mock", id: "worker-default-high", reasoning: true },
	{ provider: "mock", id: "plain", reasoning: false },
	{ provider: "mock", id: "always-429", reasoning: true },
];

const EFFORT_TABLE: Record<string, string[]> = {
	coord: ["low", "medium", "high"],
	"worker-a": ["low", "medium", "high"],
	"worker-b": ["low", "medium", "high"],
	"worker-limited": ["low", "high"],
	"worker-persistent": ["low", "medium", "high", "xhigh", "persistent"],
	"worker-default-high": ["low", "medium", "high"],
	plain: [],
	"always-429": ["low"],
};

const DEFAULT_LEVEL_TABLE: Record<string, string> = {
	"worker-default-high": "high",
};

const ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];

export const fakeCaps: ThinkingCaps = {
	supportedEfforts: m => EFFORT_TABLE[m.id] ?? (m.reasoning ? ["low", "medium", "high"] : []),
	clamp: (m, e) => {
		const s = EFFORT_TABLE[m.id] ?? [];
		if (!s.length) return undefined;
		if (s.includes(e)) return e;
		if (e === "persistent") {
			const def = DEFAULT_LEVEL_TABLE[m.id];
			return def !== undefined && s.includes(def) ? def : undefined;
		}
		const i = ORDER.indexOf(e);
		if (i === -1) return undefined;
		for (let k = i - 1; k >= 0; k--) if (s.includes(ORDER[k] as string)) return ORDER[k];
		for (let k = i + 1; k < ORDER.length; k++) if (s.includes(ORDER[k] as string)) return ORDER[k];
		return s[0];
	},
};

export class FakeBinding implements CoordinatorPort {
	readonly sessionId: string;
	mode: "tui" | "rpc" | "print" | "json";
	readonly cwd: string;
	currentModel: ModelInfo | undefined = MODELS[0];
	effort: string | undefined = "high";
	models_: ModelInfo[] = [...MODELS];
	wakes: CustomWakeMessage[] = [];
	notes: string[] = [];
	streaming = false;
	/** Whether the runtime holds the headless run open; `refuseHold` emulates the host's job cap. */
	held = false;
	refuseHold = false;
	pendingSelfSwitch: PendingSwitch | undefined;
	setModelResult: boolean | "throw" | "hang" = true;
	/** When set, setModel completes only after this promise resolves (a slow host switch). */
	setModelDelay: Promise<void> | undefined;
	entries: TranscriptEntry[] = [];
	tools: string[] = ["read", "bash", "edit", "write", "glob", "grep", "eval", "todo", "web_search", "lsp", "ast_grep", "ast_edit", "task", "wait"];
	file: string | undefined;
	/** Called for each wake sent to the interactive coordinator. */
	onWake: ((m: CustomWakeMessage) => void) | undefined;
	autobio = false;
	autobioIsActive = false;
	autobioProfile: string | undefined;

	constructor(sid: string, mode: "tui" | "rpc" | "print" | "json", cwd: string) {
		this.sessionId = sid;
		this.mode = mode;
		this.cwd = cwd;
	}
	get headless(): boolean {
		return this.mode === "print" || this.mode === "json";
	}
	sessionFile(): string | undefined {
		return this.file;
	}
	artifactsDir(): string | null {
		return null;
	}
	model(): ModelInfo | undefined {
		return this.currentModel;
	}
	thinkingLevel(): string | undefined {
		return this.effort;
	}
	models(): ModelInfo[] {
		return this.models_;
	}
	resolveModel(spec: string): ModelInfo | undefined {
		if (spec === "@smol") return this.models_.find(m => m.id === "worker-b");
		return this.models_.find(m => `${m.provider}/${m.id}` === spec || m.id === spec);
	}
	hasAuth(model: ModelInfo): boolean {
		return model.id !== "noauth";
	}
	autobioAvailable(): boolean {
		return this.autobio;
	}
	autobioActive(): boolean {
		return this.autobio && this.autobioIsActive;
	}
	autobioProfilePath(): string | undefined {
		return this.autobioProfile;
	}
	validateAutobioProfile(spec: string, cwd: string): { name: string; path: string } | { error: string } {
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
		const raw = readFileSync(canonical, "utf8").replace(/\r\n?/g, "\n");
		const end = raw.startsWith("---\n") ? raw.indexOf("\n---", 3) : -1;
		if (end < 0) return { error: `autobio profile invalid (${canonical}): missing YAML frontmatter` };
		const fm = raw.slice(4, end);
		const body = raw.slice(end + 4).trim();
		const nameM = /^name:\s*"?([^"\n]+)"?\s*$/m.exec(fm);
		const descM = /^description:\s*"?([^"\n]+)"?\s*$/m.exec(fm);
		const name = nameM?.[1]?.trim() ?? "";
		const desc = descM?.[1]?.trim() ?? "";
		if (!name || !desc || !body) {
			return { error: `autobio profile invalid (${canonical}): frontmatter requires non-empty name, description, and body` };
		}
		if (name.toLowerCase() === "main" || name.toLowerCase() === "sub") {
			return { error: `autobio profile invalid (${canonical}): unsupported profile name "${name}"` };
		}
		return { name, path: canonical };
	}
	autobioTransportError(model: ModelInfo | undefined): string | undefined {
		if (!model) return undefined;
		if (model.provider === "antigravity-cli" || model.provider === "cursor" || model.api === "antigravity-acp") {
			return `autobio is not supported for ${model.provider}/${model.id}: server-side transport`;
		}
		return undefined;
	}
	async setModel(model: ModelInfo): Promise<boolean> {
		if (this.setModelResult === "throw") throw new Error("setModel failed");
		if (this.setModelResult === "hang") return new Promise(() => {});
		if (this.setModelDelay) await this.setModelDelay;
		if (this.setModelResult) this.currentModel = model;
		return this.setModelResult;
	}
	setThinkingLevel(effort: string): void {
		this.effort = effort === "inherit" ? undefined : effort;
	}
	isStreaming(): boolean {
		return this.streaming;
	}
	sendWake(message: CustomWakeMessage): void {
		this.wakes.push(message);
		this.onWake?.(message);
	}
	/** Cancels the hold as anyone can through `proc://<id>/kill`. */
	cancelHold: (() => void) | undefined;
	holdRun(onEnded: () => void): (() => void) | undefined {
		if (this.refuseHold) return undefined;
		this.held = true;
		this.cancelHold = () => {
			this.held = false;
			onEnded();
		};
		return this.cancelHold;
	}
	activeTools(): string[] {
		return this.tools;
	}
	branchEntries(): readonly TranscriptEntry[] {
		return this.entries;
	}
	notify(text: string): void {
		this.notes.push(text);
	}
	usage(): UsageSource | undefined {
		return undefined;
	}
}

export interface HarnessOptions {
	mode?: "tui" | "rpc" | "print" | "json";
	env?: Partial<SwarmEnv>;
	root?: string;
	sid?: string;
	cwd?: string;
	/** Where the bundled role skills are read from (default: this repository). */
	packageDir?: string;
}

let callSeq = 0;

export class Harness {
	readonly root: string;
	readonly dir: string;
	readonly binding: FakeBinding;
	readonly factory: ScriptedFactory;
	readonly deps: RuntimeDeps;
	readonly registry = new SwarmRegistry();
	readonly logs: string[] = [];
	rt: SwarmRuntime;
	readonly schemas = buildSchemas(zod as unknown as Zod);

	constructor(opts: HarnessOptions = {}) {
		this.root = opts.root ?? mkdtempSync(join(tmpdir(), "swarm-it-"));
		this.dir = join(this.root, "swarm");
		mkdirSync(this.dir, { recursive: true });
		const cwd = opts.cwd ?? join(this.root, "work");
		mkdirSync(cwd, { recursive: true });
		this.binding = new FakeBinding(opts.sid ?? "01a1fc2e-701b-741a-8abd-a6061302517d", opts.mode ?? "print", cwd);
		this.factory = new ScriptedFactory();
		// Off, so that no test can add a route to the host's own Tailscale by starting a web board.
		const env: SwarmEnv = { ...readEnv({}), uiTailscale: false, dir: this.dir, ...opts.env };
		this.deps = {
			makeFactory: () => this.factory,
			caps: fakeCaps,
			makeMemberTools: (rt, m, gen) => makeMemberTools(rt, m, gen, { schemas: this.schemas, caps: fakeCaps, binding: () => rt.binding }),
			packageDir: opts.packageDir ?? REPO,
			defaultsDir: join(this.root, "defaults"),
			env,
			git: defaultGit,
			log: l => this.logs.push(l),
		};
		const opened = this.registry.ensure(this.binding, this.deps);
		if ("error" in opened) throw new Error(opened.error);
		this.rt = opened;
	}

	/** Re-opens the active swarm dir as a new process would (after shutdown or a simulated crash). */
	reopen(): SwarmRuntime {
		this.factory.sessions.clear();
		const reg = new SwarmRegistry();
		const attached = reg.attach(this.binding, this.deps);
		if (!attached) {
			const created = reg.ensure(this.binding, this.deps);
			if ("error" in created) throw new Error(created.error);
			this.rt = created;
		} else {
			this.rt = attached;
		}
		return this.rt;
	}

	#ctx(id: string, signal?: AbortSignal): OpsContext {
		return {
			rt: this.rt,
			caller: this.rt.coordinator,
			ensure: () => this.rt,
			rotate: async opts => {
				const out = await this.registry.rotate(this.binding, this.deps, opts);
				if (!("error" in out)) this.rt = out.rt;
				return out;
			},
			env: this.deps.env,
			binding: this.binding,
			caps: fakeCaps,
			toolCallId: id,
			signal,
			isWorker: false,
		};
	}
	/** A coordinator tool call with the host's receipts (message_end before, tool_execution_end after). */
	async call(tool: "swarm" | "post_message" | "read_board", params: Record<string, unknown>, opts: { signal?: AbortSignal; id?: string } = {}): Promise<ToolResult> {
		const id = opts.id ?? `ccall_${++callSeq}`;
		this.rt.onMainMessageEnd({ role: "assistant", content: [{ type: "toolCall", id, name: tool }] });
		const ctx = this.#ctx(id, opts.signal);
		const op = tool === "swarm" ? swarmOp : tool === "post_message" ? postMessageOp : readBoardOp;
		const res = await (op as (c: OpsContext, p: unknown) => Promise<ToolResult> | ToolResult)(ctx, params);
		this.rt.onMainToolEnd(id, !!res.isError);
		return res;
	}

	swarm(params: Record<string, unknown>): Promise<ToolResult> {
		return this.call("swarm", params);
	}

	post(text: string, channel?: string): Promise<ToolResult> {
		return this.call("post_message", channel ? { text, channel } : { text });
	}

	/** The coordinator's run starts: the user's prompt, or the host handing it a wake. */
	startTurn(wake?: CustomWakeMessage): void {
		this.binding.streaming = true;
		this.rt.onMainAgentStart();
		if (wake) this.rt.onMainMessageEnd({ role: "custom", customType: wake.customType, content: wake.content, details: wake.details });
	}

	/** Its turn ends as the host reports it: paused while the run is held open, else for good. */
	endTurn(stopReason = "stop"): void {
		this.rt.onMainMessageEnd({ role: "assistant", content: [{ type: "text", text: "turn end" }], stopReason });
		this.binding.streaming = false;
		this.rt.onMainAgentEnd(this.binding.held ? { willContinue: true, awaitingAsyncWork: true } : {});
	}

	/** Waits for the next wake, delivers it, and returns its text. */
	async nextWake(ms = 3000): Promise<string> {
		const n = this.binding.wakes.length;
		await until(() => this.binding.wakes.length > n || this.rt.coordinator.delivery?.status === "dispatched", ms, "a coordinator wake");
		const wake = this.binding.wakes.at(-1)!;
		this.startTurn(wake);
		return wake.content;
	}

	session(name: string) {
		const s = this.factory.sessions.get(name);
		if (!s) throw new Error(`no session for ${name}`);
		return s;
	}

	member(name: string) {
		const m = this.rt.members.get(name);
		if (!m) throw new Error(`no member ${name}`);
		return m;
	}

	async close(): Promise<void> {
		await this.rt.shutdown();
		rmSync(this.root, { recursive: true, force: true });
	}
}

/** Waits until `pred` holds (polling every 5 ms) or throws after `ms`. */
export async function until(pred: () => boolean, ms = 3000, what = "condition"): Promise<void> {
	const end = Date.now() + ms;
	while (!pred()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(5);
	}
}

/** Lets queued microtasks and immediate timers run. */
export async function settle(times = 3): Promise<void> {
	for (let i = 0; i < times; i++) await Bun.sleep(0);
}

/** Shortens the runtime's timers for tests (the constants are module state shared by the run). */
export function fastTimers(overrides: Partial<Record<keyof typeof TIMING, unknown>> = {}): void {
	const t = TIMING as unknown as Record<string, unknown>;
	t.stallMs = 60;
	t.redeliveryMs = [20, 40, 60];
	t.failureRetryMs = 10;
	t.coordinatorReceiptMs = 60;
	t.killStopMs = 200;
	t.gateBudgetMs = 300;
	t.failureNoticeMs = 0;
	t.coordinatorSwitchMs = 200;
	t.gateSwitchMs = 300;
	t.keepAliveMs = 50;
	t.metricsDebounceMs = 20;
	t.shutdownDisposeMs = 100;
	t.routeQuietMs = 5;
	t.routeMaxMs = 20;
	Object.assign(t, overrides);
}
