// Worker session events, run-end handling, cycles, nudges and the failure path (§6.6, §6.7).

import { QUOTA_RE, LIMITS, TIMING } from "../env.ts";
import { messageText } from "./activity.ts";
import { acknowledge, reconcile, release, settleToolDelivery, wakePendingFor } from "./delivery.ts";
import { type CycleCause, type Member, roleDefaultMode } from "./member.ts";
import { startBoundarySwitch } from "./models.ts";
import type { HostMessage, WorkerEvent } from "./ports.ts";
import { modelKey } from "./ports.ts";
import { failureNotice, foldResumeReminder } from "./prompts.ts";
import type { SwarmRuntime } from "./runtime.ts";

export function startCycle(m: Member, cause: CycleCause, direct: boolean): void {
	m.cycle = { cause, direct, posted: false, nudged: false };
}

export function closeCycle(m: Member): void {
	m.cycle = undefined;
}

const TERMINAL_WORKER_REPORT_RE = /^(?:@(?:[a-z][a-z0-9_-]{0,31}|#[a-z0-9_-]+)[,:]?\s+)*\[(?:done|blocked)\](?=$|[\s:.,;-])/i;

/** Whether a worker board post is a terminal completion/blocker report (`@… [done]` or `@… [blocked]`). */
export function isTerminalWorkerReport(text: string): boolean {
	return TERMINAL_WORKER_REPORT_RE.test(text.trimStart());
}

/** Whether an autobio worker stopped cleanly to obey a mid-loop `autobio-nudge` pause aside. */
function isFoldPauseEligible(m: Member, runId: number, stop: string | undefined, nudged: boolean): boolean {
	return (
		nudged &&
		m.autobio &&
		m.role === "worker" &&
		stop === "stop" &&
		m.stats.posts === m.postsAtAutobioNudge &&
		!(m.terminalReportRunId === runId && m.terminalReportEpoch === m.workEpoch) &&
		!(m.standbyRunId === runId && m.standbyEpoch === m.workEpoch)
	);
}

/** §6.7 silent-finish nudge eligibility. */
export function nudgeDue(rt: SwarmRuntime, m: Member): boolean {
	const c = m.cycle;
	return (
		!rt.closing && m.role === "worker" && !!c && (c.cause === "brief" || c.direct) && !c.posted && !c.nudged
		&& !m.awaiting && !m.session?.wakeSources
	);
}

function compactionDone(ev: WorkerEvent): boolean {
	if (ev.type !== "auto_compaction_end" || !("result" in ev)) return false;
	return !!ev.result && !ev.aborted && !ev.willRetry && !ev.errorMessage && !ev.skipped;
}

export function compactedReminder(m: Member): string {
	return m.role === "coordinator"
		? "Your context was compacted. You are the coordinator; read_board shows the board."
		: `Your context was compacted. You are \`${m.name}\`; your brief is #${m.briefSeq}.`;
}

/** Worker events (session.subscribe), bound to the generation that created the session. */
export function onWorkerEvent(rt: SwarmRuntime, m: Member, gen: number, ev: WorkerEvent): void {
	if (m.gen !== gen || m.killed || rt.closing) return;
	const msg = (ev.type === "message_start" || ev.type === "message_end") && "message" in ev ? ev.message as HostMessage : undefined;
	if (msg?.role === "custom" && msg.customType === "swarm-wake") {
		const d = m.delivery;
		if (ev.type === "message_end" && d?.kind === "aside" && d.status === "dispatched" && deliveryIdOf(msg) === d.id) acknowledge(rt, m, d);
		// Inbound board messages are not worker activity (including a stale receipt).
		return;
	}
	if (msg?.role === "custom" && msg.customType === "autobio-nudge") {
		if (ev.type === "message_end" && m.autobio && m.role === "worker") {
			m.autobioNudgeRunId = m.runId;
			m.postsAtAutobioNudge = m.stats.posts;
		}
		// System-injected fold-pause aside is not worker activity.
		return;
	}
	m.tracker.touch();
	m.stuckNotified = false;
	switch (ev.type) {
		case "agent_start":
			m.awaiting = false;
			m.foldPauseRunId = -1;
			m.postsAtLoopStart = m.stats.posts;
			// If another wake (background job result, direct user steer, etc.) started this run on the
			// folded context before our fold-resume delivery dispatched, drop the superseded fold reminder.
			if (m.reminders.fold !== undefined && !(m.delivery?.status === "dispatched" && m.delivery.reminderKeys.includes("fold"))) {
				delete m.reminders.fold;
			}
			// A run's first loop records the cost-cap refusal it starts with (19.0.1 emits agent_start
			// per model loop; later loops of the same run keep the first record).
			if (m.runId === m.settledRun) {
				m.costRefusalSeen = m.session?.costCapRefusal;
				m.runSawError = false;
			}
			m.runId++;
			m.stats.runs++;
			if (m.phase === "starting" || m.phase === "idle") m.phase = "working";
			if (m.role === "worker") rt.progress();
			rt.changed();
			reconcile(rt, m);
			return;
		case "message_end": {
			if (!msg) return;
			if (msg.role === "assistant") {
				if (msg.stopReason === "error") m.runSawError = true;
				m.tracker.onAssistant(msg);
				rt.changedActivity();
				return;
			}
			const d = m.delivery;
			if (!d || d.status !== "dispatched") return;
			// The prompt's receipt is the user message carrying exactly the text that was sent.
			if (msg.role === "user" && d.kind === "prompt" && d.text !== undefined && messageText(msg).trim() === d.text.trim()) acknowledge(rt, m, d);
			return;
		}
		case "tool_execution_start":
			if ("toolName" in ev) m.tracker.onToolStart(String(ev.toolName), "args" in ev ? ev.args : undefined);
			rt.changedActivity();
			return;
		case "tool_execution_end": {
			if (!("toolCallId" in ev)) return;
			settleToolDelivery(rt, m, ev.toolCallId, "isError" in ev && ev.isError === true);
			if (m.role === "worker") rt.progress();
			return;
		}
		case "turn_end":
			m.tracker.steps++;
			m.stats.steps++;
			rt.changedActivity();
			return;
		case "agent_pause": {
			if (!("awaiting" in ev) || !ev.awaiting || m.awaiting || m.session?.isStreaming) return;
			m.awaiting = true;
			m.nudgePending = false;
			m.tracker.onRunEnd();
			const stop = m.session?.getLastAssistantMessage()?.stopReason;
			const refusal = m.session?.costCapRefusal;
			const cleanPause = stop !== "error" && stop !== "aborted" && (!refusal || refusal === m.costRefusalSeen);
			if (cleanPause) {
				m.failure = null;
				m.retryToken = false;
			}
			const nudgedThisRun = m.autobioNudgeRunId === m.runId;
			if (nudgedThisRun) m.autobioNudgeRunId = -1;
			const pausedForFold = cleanPause && isFoldPauseEligible(m, m.runId, stop, nudgedThisRun);
			const foldPause = pausedForFold && !rt.finishing && !rt.spendExceeded();
			if (pausedForFold && m.op?.kind !== "switch" && !m.waiter) m.foldPauseRunId = m.runId;
			// A paused run can still own an aside queued by the host.
			if (m.delivery && !m.delivery.addressedSeqs) release(rt, m, "the loop paused before the wake was received");
			if (m.op?.kind !== "switch" && !m.waiter) {
				m.phase = "idle";
				m.wakeMode = roleDefaultMode(m.role);
				m.waitSince = m.lastReadSeq;
			}
			if (m.pendingSwitch && !m.op && m.phase === "idle") {
				rt.changed();
				startBoundarySwitch(rt, m);
				return;
			}
			if (foldPause && m.op?.kind !== "switch" && !m.waiter) {
				m.reminders.fold = foldResumeReminder(true);
			}
			reconcile(rt, m);
			rt.changed();
			return;
		}
		case "agent_end":
			if (m.session?.isStreaming) return;
			if (m.awaiting) {
				m.awaiting = false;
				rt.changed();
			}
			settleRun(rt, m);
			return;
		case "auto_retry_start":
			if ("attempt" in ev) m.tracker.onRetry(Number(ev.attempt), Number(ev.maxAttempts), String(ev.errorMessage ?? ""));
			rt.changedActivity();
			return;
		case "auto_retry_end":
			if ("success" in ev && ev.success === true && m.runSawError) {
				m.runSawError = false;
				reconcile(rt, m);
			}
			return;
		case "auto_compaction_end":
			if (compactionDone(ev)) {
				m.reminders.compacted = compactedReminder(m);
				rt.changed();
			}
			return;
		case "model_changed":
		case "thinking_level_changed":
		case "retry_fallback_applied":
			detectExternalChange(rt, m);
			return;
		default:
			return;
	}
}

export function deliveryIdOf(msg: HostMessage): string | undefined {
	const d = msg.details;
	if (d && typeof d === "object" && "delivery_id" in d && typeof d.delivery_id === "string") return d.delivery_id;
	return undefined;
}

/** A model/effort change the runtime did not initiate: read back into the roster, notify (§4.3). */
export function detectExternalChange(rt: SwarmRuntime, m: Member): void {
	if (m.op?.kind === "switch" || !m.session) return;
	const model = modelKey(m.session.model);
	const effort = m.session.thinkingLevel ?? "";
	if (model === m.expectedModel && effort === m.expectedEffort) return;
	m.model = model;
	m.effort = effort;
	m.expectedModel = model;
	m.expectedEffort = effort;
	rt.noticeToCoordinator(m, "external_change", `${m.name}'s model changed outside the swarm: now ${model || "?"} (${effort || "default"}).`);
	rt.flushStructural();
	rt.changed();
}

/** Run end (agent_end, or a rejected send that started no run). Idempotent per run. */
export function settleRun(rt: SwarmRuntime, m: Member, error?: string): void {
	const runId = m.runId;
	if (runId <= m.settledRun) return;
	m.settledRun = runId;
	if (rt.closing || m.killed) return;
	m.tracker.onRunEnd();
	const queuedAside = m.delivery?.addressedSeqs !== undefined;
	const handedOffFold = m.foldPauseRunId === runId;
	if (handedOffFold) m.foldPauseRunId = -1;
	const nudgedThisRun = m.autobioNudgeRunId === runId;
	if (nudgedThisRun) m.autobioNudgeRunId = -1;
	const refusal = m.session?.costCapRefusal;
	const costFailure = !error && !!refusal && refusal !== m.costRefusalSeen;
	const last = m.session?.getLastAssistantMessage();
	const cleanStop = !error && !costFailure && last?.stopReason === "stop";
	// When an awaiting pause already handed off a fold-resume wake (admitted or dispatched) for this
	// same run and the last background wake source disappeared before the next `agent_start`, keep that
	// wake and the preserved cycle intact instead of releasing it and raising a silent-finish scold.
	const keepFoldDelivery =
		handedOffFold &&
		cleanStop &&
		m.op?.kind !== "switch" &&
		!rt.finishing &&
		!rt.spendExceeded() &&
		!m.pendingSwitch &&
		!!m.delivery &&
		!m.delivery.addressedSeqs;
	if (m.delivery && !keepFoldDelivery) release(rt, m, "the run ended before the wake was received");
	if (m.op?.kind === "switch") return;
	if (m.role === "worker") rt.progress();
	if (keepFoldDelivery) {
		m.failure = null;
		m.retryToken = false;
		if (m.delivery?.status === "admitted" && m.reminders.fold !== undefined) {
			m.reminders.fold = foldResumeReminder(false);
		}
		rt.writeMetrics();
		rt.changed();
		return;
	}
	// The host's cost gate refused a request of this run: a cost failure whatever the stop reason.
	if (costFailure && refusal) {
		m.costRefusalSeen = refusal;
		failurePath(rt, m, refusal.message, "cost");
		return;
	}
	if (!error && last?.stopReason === "aborted") {
		delete m.reminders.fold;
		closeCycle(m);
		m.phase = "idle";
		m.wakeMode = roleDefaultMode(m.role);
		m.waitSince = m.lastReadSeq;
		rt.changed();
		if (queuedAside) {
			if (m.pendingSwitch) startBoundarySwitch(rt, m);
			else reconcile(rt, m);
		}
		return;
	}
	if (error || last?.stopReason === "error") {
		failurePath(rt, m, error ?? last?.errorMessage ?? (last ? messageText(last) : "") ?? "error");
		return;
	}
	m.failure = null;
	m.retryToken = false;
	const pausedForFold =
		handedOffFold || isFoldPauseEligible(m, runId, last?.stopReason, nudgedThisRun);
	const resumeFoldPause = pausedForFold && !rt.finishing && !rt.spendExceeded();
	if (!resumeFoldPause) {
		delete m.reminders.fold;
		const due = !pausedForFold && nudgeDue(rt, m);
		if (due && m.cycle) m.cycle.nudged = true;
		closeCycle(m);
		if (due) m.nudgePending = true;
	}
	m.phase = "idle";
	m.wakeMode = roleDefaultMode(m.role);
	m.waitSince = m.lastReadSeq;
	if (m.pendingSwitch) {
		delete m.reminders.fold;
		startBoundarySwitch(rt, m);
		return;
	}
	if (resumeFoldPause && (!handedOffFold || m.reminders.fold !== undefined)) {
		m.reminders.fold = foldResumeReminder(false);
	}
	rt.writeMetrics();
	rt.changed();
	reconcile(rt, m);
}

const COST_RE = /cost (?:cap|limit|ceiling)|max[- ]cost|budget exceeded/i;

/** §6.7 failure path: the notice is queued before the member's phase leaves `working`. */
export function failurePath(rt: SwarmRuntime, m: Member, rawText: string, kindHint?: "cost"): void {
	const text = rawText.replace(/\s+/g, " ").trim().slice(0, LIMITS.failureTextChars) || "error";
	const kind = kindHint ?? (COST_RE.test(text) ? "cost" : QUOTA_RE.test(text) ? "quota" : "error");
	const count = (m.failure?.count ?? 0) + 1;
	m.failure = { kind, text, at: new Date().toISOString(), at_seq: rt.board.head, count };
	m.stats.failures++;
	const now = Date.now();
	if (now - m.lastFailureNoticeAt >= TIMING.failureNoticeMs) {
		m.lastFailureNoticeAt = now;
		rt.noticeToCoordinator(m, "failure", failureNotice(m.name, kind, text, m.model, m.effort));
	}
	const newer = wakePendingFor(rt, m).some(p => p.seq > m.lastDeliveredThrough);
	// An unpresented startup brief is owed work too: replay it (bounded by the same retry budget).
	const briefOwed = m.role !== "coordinator" && m.briefSeq > 0 && !m.briefPresented;
	// A cost refusal would refuse again: no automatic retry (a model change or revive is explicit).
	m.retryToken = kind !== "cost" && count < 2 && (newer || briefOwed);
	closeCycle(m);
	m.nudgePending = false;
	m.foldPauseRunId = -1;
	delete m.reminders.fold;
	m.phase = "idle";
	m.wakeMode = roleDefaultMode(m.role);
	m.waitSince = m.lastReadSeq;
	m.notBefore = now + TIMING.failureRetryMs;
	rt.flushStructural();
	rt.changed();
	reconcile(rt, m);
}
