// Completion, the headless stop-gate, the one quiescence wake and the progress budgets (§7,
// SW-03). Completion is derived from the board each time; nothing is stored separately.

import { channelMentions, mentionsOf } from "../board/channels.ts";
import { LIMITS, TIMING } from "../env.ts";
import { pageFloor, reconcile, release } from "./delivery.ts";
import { type Delivery, type Member, nextDeliveryId, type ReminderKey } from "./member.ts";
import { applyCoordinatorSwitch } from "./models.ts";
import { FINISH_RETRY_NOTE, incompleteNote, QUIESCENT_NOTE, stallNote, waitText, wakeText } from "./prompts.ts";
import type { Outcome, SwarmRuntime } from "./runtime.ts";

export function isTask(m: Member): boolean {
	return m.role === "worker" && !m.killed;
}

/** §7.1: active work, including an open routing window and native background work. */
export function liveTaskWork(rt: SwarmRuntime): Member[] {
	const out: Member[] = [];
	for (const m of rt.members.values()) {
		if (!isTask(m)) continue;
		const live =
			m.phase === "starting" ||
			(m.phase === "working" || (m.phase === "idle" && m.hostWorking)) ||
			m.phase === "switching" ||
			!!m.op ||
			!!m.delivery ||
			m.pendingSteers > 0 ||
			!!m.session?.hasPendingSteering ||
			m.reconcileTimer !== undefined ||
			m.awaiting || !!m.session?.wakeSources;
		if (live) out.push(m);
	}
	return out;
}

export function liveWorkReason(m: Member): string {
	if (m.awaiting || m.session?.wakeSources) return `${m.name} is ${m.state === "waiting" ? "waiting on" : "working with pending"} background work.`;
	if (m.phase === "working" && m.runId > m.settledRun && m.stats.posts > m.postsAtLoopStart) return `${m.name} posted, but its turn is still open.`;
	return `${m.name} is ${m.detail}.`;
}

export interface Owed {
	posts: number[];
	notices: number;
}

/** §7.1 owed(c, floor): unread posts visible to the coordinator (mentions ⊆ them) and its notices. */
export function owed(rt: SwarmRuntime, floor = 0): Owed {
	const c = rt.coordinator;
	const from = Math.max(pageFloor(c), floor);
	return { posts: rt.board.gateUnread(from, c.addressedRead).map(p => p.seq), notices: c.notices.length };
}

function isOwedEmpty(o: Owed): boolean {
	return o.posts.length === 0 && o.notices === 0;
}

export interface DoneMarker {
	seq: number;
	abandoned: boolean;
}

/** The latest coordinator post starting with `[done]` that mentions nobody. */
export function doneMarker(rt: SwarmRuntime): DoneMarker | undefined {
	const done = rt.board.donePosts();
	if (!done.length) return undefined;
	const names = [...rt.members.keys()];
	for (let i = done.length - 1; i >= 0; i--) {
		const msg = rt.board.messages[done[i]! - 1]!;
		if (mentionsNobody(msg.text, names)) return { seq: msg.seq, abandoned: msg.finish?.abandon === true };
	}
	return undefined;
}

export function mentionsNobody(text: string, names: readonly string[]): boolean {
	const m = mentionsOf(text, names);
	return m.mentions.length === 0 && !m.all && channelMentions(text).length === 0;
}

export function completionCurrent(rt: SwarmRuntime): boolean {
	const d = doneMarker(rt);
	if (!d) return false;
	for (let i = d.seq; i < rt.board.messages.length; i++) {
		const msg = rt.board.messages[i];
		if (!msg || msg.control) continue;
		const author = rt.members.get(msg.agent);
		if (msg.agent === "coordinator" || (author && isTask(author))) return false;
	}
	if (liveTaskWork(rt).length) return false;
	return isOwedEmpty(owed(rt, d.abandoned ? d.seq : 0));
}

/** "accepted" or "pending: parser working; unread #41, #44; notices: 1". `compact` counts instead of listing. */
export function completionLabel(rt: SwarmRuntime, compact = false): string {
	if (completionCurrent(rt)) return "accepted";
	const parts: string[] = [];
	const live = liveTaskWork(rt);
	if (live.length) {
		if (compact && live.length > 1) parts.push(`${live.length} task workers active`);
		else parts.push(live.map(liveWorkReason).join(" "));
	}
	const d = doneMarker(rt);
	const o = owed(rt, d?.abandoned ? d.seq : 0);
	if (o.posts.length) parts.push(compact ? `${o.posts.length} unread` : `unread ${o.posts.map(s => `#${s}`).join(", ")}`);
	if (o.notices) parts.push(`notices: ${o.notices}`);
	if (!d) parts.push("no [done] yet");
	else if (!parts.length) parts.push(`activity after #${d.seq}`);
	return `pending: ${parts.join("; ")}`;
}

export type Decision = "ALLOW" | "DELIVER" | "WAIT";

export function decide(rt: SwarmRuntime): Decision {
	if (rt.outcome?.terminal) return "ALLOW";
	if (completionCurrent(rt)) return "ALLOW";
	if (!isOwedEmpty(owed(rt))) return "DELIVER";
	if (liveTaskWork(rt).length) return "WAIT";
	return "ALLOW";
}

export function recordOutcome(rt: SwarmRuntime, value: Outcome["value"], reason: string, terminal = false): void {
	if (rt.outcome?.terminal) return;
	rt.outcome = { value, reason, at: new Date().toISOString(), terminal };
	rt.writeMetrics();
	rt.changed();
}

/** §7.4 declareIncomplete: durable terminal outcome, one stderr line, a waiting coordinator is told. */
export function declareIncomplete(rt: SwarmRuntime, reason: string): void {
	if (rt.outcome?.terminal) return;
	recordOutcome(rt, "incomplete", reason, true);
	const live = liveTaskWork(rt).map(m => m.name);
	const unread = owed(rt).posts.map(s => `#${s}`);
	rt.log(`omp-agy-swarm: outcome=incomplete (${reason}); live: ${live.join(", ") || "none"}; unread: ${unread.join(", ") || "none"}`);
	const c = rt.coordinator;
	if (!rt.held || c.phase !== "idle") return;
	c.reminders.swarm = incompleteNote(reason);
	reconcile(rt, c);
}

function budgetExceeded(rt: SwarmRuntime): boolean {
	return rt.gate.refusals >= rt.env.gateMaxRefusals;
}

/** Reserves a gate delivery (page from the coordinator's cursor plus notices). */
function reserveGate(rt: SwarmRuntime): string {
	const c = rt.coordinator;
	const page = rt.board.page("coordinator", "coordinator", pageFloor(c), { ...LIMITS.wakePage, exclude: c.addressedRead });
	const notices = c.notices.slice();
	const noticeTexts = notices.map(n => n.text);
	if (c.droppedNotices > 0) noticeTexts.unshift(`${c.droppedNotices} earlier notices dropped`);
	const reminders = Object.entries(c.reminders) as [ReminderKey, string][];
	const text = wakeText({
		name: "coordinator",
		head: rt.board.head,
		reminders: reminders.map(([, t]) => t),
		notices: noticeTexts,
		posts: page.messages,
		more: page.more,
	});
	const d: Delivery = {
		id: nextDeliveryId(),
		gen: c.gen,
		kind: "gate",
		status: "dispatched",
		since: page.since,
		through: page.next_since,
		noticeIds: notices.map(n => n.id),
		reminderKeys: reminders.map(([k]) => k),
		text,
		carriesPosts: page.messages.length > 0,
		carriesBrief: false,
		addressed: false,
		direct: false,
		cause: "post",
		runIdAtDispatch: c.runId,
		dispatchedAt: Date.now(),
		nudge: false,
	};
	c.delivery = d;
	rt.changed();
	return text;
}

export interface GateEvent {
	signal: AbortSignal;
	lastStopReason: string | undefined;
}

export type GateResult = { decision: "block"; reason: string } | undefined;

/** A no-wake terminal loop may reach here directly instead of via the stop hook. */
export function recordGateCompletion(rt: SwarmRuntime): void {
	if (rt.outcome?.terminal) return;
	const d = doneMarker(rt);
	if (completionCurrent(rt)) recordOutcome(rt, d?.abandoned ? "complete_with_abandonment" : "complete", "completion accepted");
	else recordOutcome(rt, "quiescent_no_done", "nothing running, nothing unread, no [done]");
}

/** §7.3 headless stop-gate (session_stop, print/json). Never waits longer than the 20 s budget. */
export async function stopGate(rt: SwarmRuntime, ev: GateEvent): Promise<GateResult> {
	if (ev.signal.aborted || rt.closing) return undefined;
	if (ev.lastStopReason === "error" || ev.lastStopReason === "aborted") {
		recordOutcome(rt, "coordinator_failed", `the coordinator's turn ended with ${ev.lastStopReason}`, true);
		return undefined;
	}
	if (rt.outcome?.terminal) return undefined;
	if (decide(rt) !== "ALLOW" && deadlineReached(rt)) return undefined;
	if (rt.coordinatorSwitch) {
		// The switch completes inside this stop, before any further turn. A host that does not
		// finish in time fails closed: no turn may start while setModel is still mutating.
		const res = await applyCoordinatorSwitch(rt, TIMING.gateSwitchMs);
		if (ev.signal.aborted) return undefined;
		if (res?.state === "pending") {
			declareIncomplete(rt, `the coordinator's model switch did not finish within ${TIMING.gateSwitchMs / 1000} s`);
			return undefined;
		}
		// A completed switch is not a refusal; a failed one is (it made no progress).
		if (res?.state === "ok") return { decision: "block", reason: res.text };
		if (res) return block(rt, res.text);
	}
	const c = rt.coordinator;
	// A delivery still unacknowledged at a stop never reached the model: release it (posts stay owed).
	if (c.delivery) release(rt, c, "the coordinator stopped before receiving it");
	const deadline = Date.now() + rt.env.gateWaitSeconds * 1000;
	rt.gate.waiting = true;
	try {
		for (;;) {
			const v = rt.version;
			switch (decide(rt)) {
				case "ALLOW":
					if (rt.stall.armed === "finish" && !rt.outcome?.terminal && !completionCurrent(rt) && !budgetExceeded(rt)) {
						rt.stall.armed = undefined;
						return block(rt, `[swarm] ${FINISH_RETRY_NOTE}`);
					}
					recordGateCompletion(rt);
					return undefined;
				case "DELIVER":
					if (deadlineReached(rt)) return undefined;
					if (budgetExceeded(rt)) {
						declareIncomplete(rt, `the coordinator stopped ${rt.gate.refusals} times without progress`);
						return undefined;
					}
					return block(rt, reserveGate(rt));
				case "WAIT": {
					if (deadlineReached(rt)) return undefined;
					if (rt.noProgressExceeded()) {
						declareIncomplete(rt, `no progress for ${rt.env.noProgressSeconds} s`);
						return undefined;
					}
					if (Date.now() >= deadline) {
						if (budgetExceeded(rt)) {
							declareIncomplete(rt, `the coordinator stopped ${rt.gate.refusals} times while members worked`);
							return undefined;
						}
						return block(rt, waitText(liveTaskWork(rt).map(liveWorkReason)));
					}
					await rt.changedSince(v, deadline, ev.signal);
					if (ev.signal.aborted) return undefined;
					break;
				}
			}
		}
	} finally {
		rt.gate.waiting = false;
	}
}

/** The run deadline ends the run incomplete wherever the gate notices it (not only on the tick). */
function deadlineReached(rt: SwarmRuntime): boolean {
	if (!rt.deadlineExceeded()) return false;
	declareIncomplete(rt, `run deadline of ${rt.env.deadlineSeconds} s passed`);
	return true;
}

function block(rt: SwarmRuntime, reason: string): GateResult {
	rt.gate.refusals++;
	rt.metrics.gate_refusals++;
	return { decision: "block", reason };
}

// ---------------------------------------------------------------------------
// Quiescence (§7.4 with SW-03). Evaluated after every state change.
// ---------------------------------------------------------------------------

/**
 * The coordinator's turn ended. Running work or unread results arm one wake for when everything
 * is over; with neither it stays asleep (it may have asked the user something).
 */
export function coordinatorStopped(rt: SwarmRuntime): void {
	const s = rt.stall;
	const complete = completionCurrent(rt);
	if (complete) s.armed = undefined;
	else if (liveTaskWork(rt).length || owed(rt).posts.length) s.armed ??= "work";
	s.stalled = s.told && !s.armed && !complete;
	s.told = false;
}

/**
 * Wakes a sleeping coordinator once the work it left is over: with results nobody addressed to
 * it, to retry a refused finish, or after `stallMs` because every worker went quiet.
 */
export function evaluateQuiescence(rt: SwarmRuntime, settled = false): void {
	const c = rt.coordinator;
	const s = rt.stall;
	const asleep = c.phase === "idle" && !c.delivery && !c.reconcileTimer && !rt.binding.isStreaming();
	const over =
		s.armed !== undefined &&
		!rt.closing &&
		!rt.outcome?.terminal &&
		asleep &&
		(!rt.binding.headless || rt.held) &&
		liveTaskWork(rt).length === 0 &&
		![...rt.members.values()].some(m => m.op?.kind === "revive");
	const unread = over && owed(rt).posts.length > 0;
	if (over && !unread && s.armed === "work" && !settled) {
		s.timer ??= setTimeout(() => {
			s.timer = undefined;
			evaluateQuiescence(rt, true);
		}, TIMING.stallMs);
		return;
	}
	clearTimeout(s.timer);
	s.timer = undefined;
	if (!over) return;
	if (unread) c.reminders.swarm = QUIESCENT_NOTE;
	else if (s.armed === "finish") c.reminders.swarm = FINISH_RETRY_NOTE;
	else {
		s.told = true;
		rt.metrics.stall_wakes++;
		c.reminders.swarm = stallNote(
			[...rt.members.values()].filter(isTask).map(m => {
				const last = rt.board.postsBy(m.name).at(-1);
				return `${m.name} ${m.detail}${last === undefined ? "" : `, last post #${last}`}`;
			}),
		);
	}
	s.armed = undefined;
	c.redeliveryExhausted = false;
	reconcile(rt, c);
}
