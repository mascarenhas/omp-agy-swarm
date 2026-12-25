// Member: persisted record fields plus live state (phase, generation, operation, delivery,
// cycle, activity tracker). Mutation happens in the runtime modules.

import type {
	FailureRecord,
	MemberRecord,
	MemberStats,
	Role,
	StoredSet,
	WakeMode,
	WorkspaceRecord,
} from "../board/types.ts";
import { isSystemRole, isTaskRole, memberRole } from "../board/roles.ts";
import type { DisposeResult } from "./workspace.ts";
import { ActivityTracker } from "./activity.ts";
import type { PendingSwitch, WorkerSession } from "./ports.ts";

export type Phase = "stopped" | "starting" | "working" | "switching" | "idle" | "killed";
export type OpKind = "start" | "revive" | "switch" | "kill" | "merge" | "profile";

/** One asynchronous lifecycle step; at most one per member (§3.4). */
export interface Op {
	readonly kind: OpKind;
	readonly gen: number;
	cancelled: boolean;
	disposal?: Promise<void>;
	/** Canonical external profile path reserved synchronously while an attach op is in flight. */
	reservedProfilePath?: string;
	readonly abort: AbortController;
}

export type DeliveryKind = "prompt" | "aside" | "tool" | "gate";

export interface Delivery {
	readonly id: string;
	readonly gen: number;
	readonly kind: DeliveryKind;
	status: "admitted" | "dispatched";
	/** Present only for a streaming aside; receipt covers these posts, not the gaps between them. */
	addressedSeqs?: number[];
	/** Explicit read while a wake owns the slot. Its page omits the queued post sequence numbers. */
	duringAsideRead?: Delivery;
	readSeqs?: number[];
	since: number;
	through: number;
	noticeIds: number[];
	reminderKeys: ReminderKey[];
	text?: string;
	toolCallId?: string;
	/** The page carried posts (starts a cycle on acknowledgement). */
	carriesPosts: boolean;
	/** The delivery carried the startup brief. */
	carriesBrief: boolean;
	/** Some post on the page addressed this member (`@name`, group prefix, `@all`, or subscribed `@#channel`). */
	addressed: boolean;
	direct: boolean;
	cause: CycleCause;
	runIdAtDispatch: number;
	dispatchedAt: number;
	nudge: boolean;
	receiptTimer?: Timer;
}

export type CycleCause = "brief" | "post" | "notice" | "resume" | "nudge";

export interface Cycle {
	cause: CycleCause;
	direct: boolean;
	posted: boolean;
}

export interface Notice {
	id: number;
	kind: string;
	text: string;
	at: number;
}

/** `swarm` is the coordinator's own: the quiescence, finish-retry or incomplete note. */
export type ReminderKey = "compacted" | "resume" | "restored" | "switched" | "fold" | "swarm";

export interface LiveStats extends Omit<MemberStats, "scout_tokens" | "scout_cost"> {
	scoutTokens: number;
	scoutCost: number;
	runs: number;
	posts: number;
	wakes: number;
	nudges: number;
	failures: number;
}

let deliverySeq = 0;
export function nextDeliveryId(): string {
	return `d-${++deliverySeq}`;
}

export function roleDefaultMode(role: Role): WakeMode {
	return isSystemRole(role) ? "anything" : "mentions";
}

export class Member {
	readonly name: string;
	readonly role: Role;
	conversationId = "";
	agentId = "";
	gen = 1;
	model = "";
	effort = "";
	addedBy = "";
	addedAt = "";
	fork = "";
	task = "";
	brief = "";
	briefSeq = 0;
	briefPresented = false;
	autobio = false;
	inheritedPrefix = false;
	profileName = "";
	profilePath = "";
	briefInContract = false;
	forkPinEntryId = "";
	mergeFromEntryId = "";
	channels: StoredSet = null;
	sessionFile: string | null = null;
	workspace: WorkspaceRecord;
	/** Configured with swarm{action:"channel", op:"subscribe", wake_mode}; see `idleWakeMode`. */
	wakeMode: WakeMode;
	lastReadSeq = 0;
	addressedRead: Set<number> | undefined;
	/** Posts at or below this seq were explicitly abandoned and never wake the member again. */
	wakeFloor = 0;
	lastNudgedSeq = 0;
	killed = false;
	killedAt: string | null = null;
	failure: FailureRecord | null = null;
	/** Head at reservation: posts at or below it predate the member. */
	addedSeq = 0;
	killedSeq: number | undefined;

	// live state
	phase: Phase;
	op: Op | undefined;
	delivery: Delivery | undefined;
	session: WorkerSession | undefined;
	awaiting = false;
	unsubscribe: (() => void) | undefined;
	cycle: Cycle | undefined;
	notices: Notice[] = [];
	droppedNotices = 0;
	reminders: Partial<Record<ReminderKey, string>> = {};
	pendingSwitch: PendingSwitch | undefined;
	retryToken = false;
	/** Earliest time (epoch ms) an automatic redelivery may be admitted. */
	notBefore = 0;
	/** The router's coalescing window: when it opened and when it closes (epoch ms). */
	routeSince = 0;
	routeAt = 0;
	/** When `reconcileTimer` fires: the window's end or a redelivery backoff, whichever is later. */
	reconcileDue = 0;
	redeliveryAttempts = 0;
	redeliveryExhausted = false;
	/** `through` of the newest dispatched delivery (failure retry eligibility). */
	lastDeliveredThrough = 0;
	/** Settles when the current start/revive operation's continuation has finished. */
	opSettled: Promise<unknown> | undefined;
	reconcileTimer: Timer | undefined;
	runId = 0;
	postsAtLoopStart = 0;
	settledRun = 0;
	/** An assistant error in any loop of this native run fences further pushed asides. */
	runSawError = false;
	/** The session's cost-cap refusal when the current run started (a newer one ends the run as a cost failure). */
	costRefusalSeen: unknown;
	nudgePending = false;
	/** Monotonic assignment/instruction epoch: advances on brief, addressed board posts, notices, and direct user steers. */
	workEpoch = 0;
	/** The run in which omp-autobio delivered a mid-loop `autobio-nudge` pause aside (`-1` when none/consumed). */
	autobioNudgeRunId = -1;
	/** `stats.posts` at the moment `autobio-nudge` arrived in `autobioNudgeRunId`. */
	postsAtAutobioNudge = 0;
	/** The run whose awaiting pause handed off a fold-resume boundary (`-1` when none). */
	foldPauseRunId = -1;
	/** Run and work epoch of the worker's latest terminal board report (`[done]` / `[blocked]`). */
	terminalReportRunId = -1;
	terminalReportEpoch = -1;
	stuckNotified = false;
	/** Direct user steers currently in flight (before run start / queue admission settles). */
	pendingSteers = 0;
	readonly steerAborters = new Set<() => void>();
	readonly claimedSteerReceipts = new WeakSet<object>();
	lastFailureNoticeAt = 0;
	/** Set when an exec-approved action in this binding started or revived the member (SW-09). */
	authorized = false;
	/** Coordinator was told this stopped member has owed posts (once per episode). */
	reviveNoticeSent = false;
	/** The member's session finished stopping after a kill (workspace removal is allowed). */
	stoppedCleanly = false;
	killPromise: Promise<DisposeResult | null> | undefined;
	/** Last detached generation's stop result; only pending disposal delays explicit revival. */
	drain: { promise: Promise<void>; pending: boolean } | undefined;
	readonly tracker = new ActivityTracker();
	stats: LiveStats = { steps: 0, tokens: 0, cost: 0, scoutTokens: 0, scoutCost: 0, runs: 0, posts: 0, wakes: 0, nudges: 0, failures: 0 };
	/** Model/effort the runtime expects the session to run (out-of-band change detection). */
	expectedModel = "";
	expectedEffort = "";

	constructor(name: string, role: Role, workspace: WorkspaceRecord, phase: Phase) {
		this.name = name;
		this.role = role;
		this.workspace = workspace;
		this.wakeMode = roleDefaultMode(role);
		this.phase = phase;
	}

	/** Does the swarm's work and has not been killed. */
	get isTask(): boolean {
		return isTaskRole(this.role) && !this.killed;
	}

	/** The posts that wake it while idle. A monitor's own running timer leaves only mentions to wake it early. */
	get idleWakeMode(): WakeMode {
		return this.role === "monitor" && this.session?.wakeSources ? "mentions" : this.wakeMode;
	}

	/** Native work may start while a swarm operation still owns the phase. */
	get hostWorking(): boolean {
		const session = this.session;
		return !!session && (session.isStreaming || (!this.awaiting && session.isRunActive));
	}

	/** Reported state (§6.1). */
	get state(): "waiting" | "working" | "stopped" | "killed" {
		switch (this.phase) {
			case "killed":
				return "killed";
			case "stopped":
				return "stopped";
			case "idle":
				return this.pendingSteers > 0 ? "working" : "waiting";
			default:
				return "working";
		}
	}

	get detail(): string {
		switch (this.phase) {
			case "starting":
				return this.op?.kind === "revive" ? "reviving" : this.op?.kind === "merge" ? "merging" : this.op ? "starting" : "waking";
			case "switching":
				return "switching model";
			case "idle":
				if (this.op?.kind === "merge") return "merging";
				if (this.pendingSteers > 0) return "steering";
				if (this.awaiting) return "waiting on background work";
				if (this.failure) return `failed (${this.failure.kind})`;
				return this.reconcileTimer ? "waking" : "idle";
			case "stopped":
				return this.failure ? `stopped (${this.failure.kind})` : "stopped";
			default:
				return this.phase;
		}
	}

	restoreWakeMode(rec: MemberRecord): void {
		if (rec.last_park_blocked_seq !== undefined) return;
		if (rec.wake_mode === "mentions" || rec.wake_mode === "anything") this.wakeMode = rec.wake_mode;
	}

	restoreReadState(rec: MemberRecord): void {
		this.lastReadSeq = Number(rec.last_read_seq) || 0;
		this.wakeFloor = Number(rec.wake_floor) || 0;
		if (Array.isArray(rec.addressed_read_seqs)) {
			const floor = Math.max(this.lastReadSeq, this.wakeFloor);
			for (const seq of rec.addressed_read_seqs) {
				if (Number.isSafeInteger(seq) && seq > floor) (this.addressedRead ??= new Set()).add(seq);
			}
		}
	}

	restoreStats(rec: MemberRecord): void {
		const s = rec.stats;
		if (!s) return;
		this.stats.steps = Number(s.steps) || 0;
		this.stats.tokens = Number(s.tokens) || 0;
		this.stats.cost = Number(s.cost) || 0;
		this.stats.scoutTokens = Number(s.scout_tokens) || 0;
		this.stats.scoutCost = Number(s.scout_cost) || 0;
	}

	pruneAddressedRead(ceiling = Infinity): void {
		const seen = this.addressedRead;
		if (!seen) return;
		const floor = Math.max(this.lastReadSeq, this.wakeFloor);
		for (const seq of seen) if (seq <= floor || seq > ceiling) seen.delete(seq);
		if (!seen.size) this.addressedRead = undefined;
	}

	toRecord(): MemberRecord {
		const r: MemberRecord = {
			role: this.role,
			conversation_id: this.conversationId,
			model: this.model,
			effort: this.effort,
			added_by: this.addedBy,
			channels: this.channels,
			session_file: this.sessionFile,
			workspace: this.workspace,
			wake_mode: this.wakeMode,
			last_read_seq: this.lastReadSeq,
			last_nudged_seq: this.lastNudgedSeq,
			pending_delivery:
				this.delivery && this.delivery.status === "dispatched"
					? { id: this.delivery.id, kind: this.delivery.kind, through: this.delivery.through }
					: null,
			killed: this.killed,
		};
		if (this.role !== "coordinator") {
			r.agent_id = this.agentId;
			r.gen = this.gen;
			r.added_at = this.addedAt;
			r.fork = this.fork;
			r.brief_seq = this.briefSeq;
			r.brief_presented = this.briefPresented;
			if (this.task) r.task = this.task;
			if (this.autobio) r.autobio = true;
			if (this.inheritedPrefix) r.inherited_prefix = true;
			if (this.profileName && this.profilePath) {
				r.profile_name = this.profileName;
				r.profile_path = this.profilePath;
			}
			if (this.briefInContract) r.brief_in_contract = true;
			if (this.forkPinEntryId) r.fork_pin_entry_id = this.forkPinEntryId;
			if (this.mergeFromEntryId) r.merge_from_entry_id = this.mergeFromEntryId;
			r.killed_at = this.killedAt;
			r.failure = this.failure;
		}
		const s = this.stats;
		r.stats = { steps: s.steps, tokens: s.tokens, cost: s.cost, scout_tokens: s.scoutTokens, scout_cost: s.scoutCost };
		if (this.wakeFloor > 0) r.wake_floor = this.wakeFloor;
		if (this.addressedRead) r.addressed_read_seqs = Array.from(this.addressedRead).sort((a, b) => a - b);
		if (this.addedSeq > 0) r.added_seq = this.addedSeq;
		if (this.killedSeq !== undefined) r.killed_seq = this.killedSeq;
		return r;
	}
}

export function preferredAgentId(name: string): string {
	return `swarm~${name}`;
}

/** Fields restored from a roster record (on attach). */
export function memberFromRecord(name: string, rec: MemberRecord): Member {
	const m = new Member(name, rec.role === "coordinator" ? rec.role : memberRole(rec.role), rec.workspace ?? { mode: "inherit", path: "" }, rec.killed ? "killed" : "stopped");
	m.conversationId = typeof rec.conversation_id === "string" ? rec.conversation_id : "";
	m.agentId = typeof rec.agent_id === "string" && rec.agent_id ? rec.agent_id : preferredAgentId(name);
	// A loaded roster holds no live worker from the previous lease.
	m.stoppedCleanly = m.killed;
	m.gen = Number(rec.gen) || 1;
	m.model = rec.model ?? "";
	m.effort = rec.effort ?? "";
	m.addedBy = rec.added_by ?? "";
	m.addedAt = rec.added_at ?? "";
	m.fork = rec.fork ?? "";
	m.task = rec.task ?? "";
	m.briefSeq = Number(rec.brief_seq) || 0;
	m.briefPresented = rec.brief_presented === true;
	m.autobio = rec.autobio === true;
	m.inheritedPrefix = rec.inherited_prefix === true;
	if (
		m.autobio &&
		!m.inheritedPrefix &&
		typeof rec.profile_name === "string" &&
		rec.profile_name.trim().length > 0 &&
		typeof rec.profile_path === "string" &&
		rec.profile_path.trim().length > 0
	) {
		m.profileName = rec.profile_name.trim();
		m.profilePath = rec.profile_path.trim();
	}
	m.briefInContract = rec.brief_in_contract === true;
	m.forkPinEntryId = typeof rec.fork_pin_entry_id === "string" ? rec.fork_pin_entry_id : "";
	m.mergeFromEntryId = typeof rec.merge_from_entry_id === "string" ? rec.merge_from_entry_id : "";
	m.channels = Array.isArray(rec.channels) ? rec.channels : null;
	m.sessionFile = typeof rec.session_file === "string" ? rec.session_file : null;
	m.restoreReadState(rec);
	m.lastNudgedSeq = Number(rec.last_nudged_seq) || 0;
	m.killed = rec.killed === true;
	m.killedAt = rec.killed_at ?? null;
	m.failure = rec.failure ?? null;
	m.addedSeq = Number(rec.added_seq) || 0;
	m.killedSeq = rec.killed ? (Number(rec.killed_seq) || Number.MAX_SAFE_INTEGER) : undefined;
	m.restoreWakeMode(rec);
	m.restoreStats(rec);
	return m;
}
