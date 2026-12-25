// The board router (§6.5): bursts of posts coalesce into one pushed delivery per member, bound
// to its generation. One explicit read can be receipted alongside a host-queued aside without
// consuming the aside's posts. Cursors advance only on host receipts; nothing is buffered, so
// unacknowledged work stays pending on the board for replay.

import type { BoardMessage, Page, PageMessage } from "../board/types.ts";
import { LIMITS, TIMING } from "../env.ts";
import { type Delivery, type Member, nextDeliveryId, type ReminderKey } from "./member.ts";
import { firstMessage, nudgeText, wakeText } from "./prompts.ts";
import type { SwarmRuntime } from "./runtime.ts";
import { settleRun, startCycle } from "./settle.ts";

export function toPageMessage(msg: BoardMessage, me: string): PageMessage {
	const out: PageMessage = { seq: msg.seq, agent: msg.agent, time: msg.time, ts: msg.ts, text: msg.text };
	if (msg.channel && msg.channel !== "main") out.channel = msg.channel;
	if (msg.control) out.control = msg.control;
	if (msg.agent !== me && msg.ring.mentions.has(me)) out.for_you = true;
	return out;
}

/** Whether some post on the page names the member itself or its group prefix (not only @all / @#channel). */
function namesDirectly(rt: SwarmRuntime, m: Member, posts: readonly BoardMessage[]): boolean {
	return posts.some(p => p.agent !== m.name && rt.board.addressees(p, [m.name]).mentions.includes(m.name));
}

/** Whether some post on the page addressed this member (`@name`, group prefix, `@all`, or subscribed `@#channel`). */
function hasAddressedPost(m: Member, posts: readonly BoardMessage[]): boolean {
	return posts.some(p => p.agent !== m.name && p.ring.mentions.has(m.name));
}

/** Where a member's next page starts: its cursor, or above posts it abandoned. */
export function pageFloor(m: Member): number {
	return Math.max(m.lastReadSeq, m.wakeFloor);
}

/**
 * The brief as the member should read it, recovered from its board post (`@<name> <brief>`
 * plus the slice line) when the in-memory brief was lost to a restart.
 */
export function briefFromPost(text: string, name: string): string {
	const prefix = `@${name}`;
	if (!text.startsWith(prefix)) return text;
	const rest = text.slice(prefix.length);
	return /^\s/.test(rest) ? rest.replace(/^[ \t]+/, "") : text;
}

export function wakePendingFor(rt: SwarmRuntime, m: Member, mode = m.idleWakeMode, limit = Infinity): BoardMessage[] {
	return rt.board.wakePending(m.name, mode, pageFloor(m), m.addressedRead, limit);
}

/** Registers a plain own-view read as a `tool` delivery (cursor moves on its receipt). */
export function registerReadDelivery(rt: SwarmRuntime, m: Member, toolCallId: string, page: Page, addressed = false): void {
	const aside = m.delivery;
	if (aside && (!aside.addressedSeqs || aside.status !== "dispatched" || aside.duringAsideRead)) return;
	const read: Delivery = {
		id: nextDeliveryId(),
		gen: m.gen,
		kind: "tool",
		status: "dispatched",
		since: page.since,
		through: page.next_since,
		noticeIds: [],
		reminderKeys: [],
		toolCallId,
		readSeqs: aside?.addressedSeqs?.length ? page.messages.map(p => p.seq) : undefined,
		carriesPosts: false,
		carriesBrief: false,
		addressed,
		direct: false,
		cause: "post",
		runIdAtDispatch: m.runId,
		dispatchedAt: Date.now(),
		nudge: false,
	};
	if (aside) aside.duringAsideRead = read;
	else m.delivery = read;
}

function acknowledgePosts(rt: SwarmRuntime, m: Member, d: Delivery): void {
	const seqs = d.addressedSeqs ?? d.readSeqs;
	if (seqs?.length) {
		const seen = (m.addressedRead ??= new Set());
		for (const seq of seqs) seen.add(seq);
	}
	if (!seqs) m.lastReadSeq = Math.max(m.lastReadSeq, d.through);
	// The brief is always in the startup prompt, even when its preceding page was truncated.
	if (d.carriesBrief && m.briefSeq > pageFloor(m)) (m.addressedRead ??= new Set()).add(m.briefSeq);
	m.pruneAddressedRead();
	// Fold sparse receipts into the cursor as soon as no unpresented own-view post is between them.
	const seen = m.addressedRead;
	if (seen) {
		let remaining = seen.size;
		for (let i = pageFloor(m); i < rt.board.head; i++) {
			const post = rt.board.messages[i]!;
			if (seen.has(post.seq)) {
				m.lastReadSeq = post.seq;
				if (--remaining === 0) break;
			} else if (rt.board.visibleTo(m.name, m.role, post)) break;
		}
		m.pruneAddressedRead();
	}
}

export function acknowledge(rt: SwarmRuntime, m: Member, d: Delivery): void {
	if (m.delivery !== d) return;
	clearTimeout(d.receiptTimer);
	acknowledgePosts(rt, m, d);
	if (d.noticeIds.length) {
		const ids = new Set(d.noticeIds);
		m.notices = m.notices.filter(n => !ids.has(n.id));
		m.droppedNotices = 0;
	}
	for (const k of d.reminderKeys) delete m.reminders[k];
	if (d.carriesBrief) m.briefPresented = true;
	if (d.carriesBrief || d.addressed || d.noticeIds.length > 0) m.workEpoch++;
	if (d.carriesBrief) startCycle(m, "brief", true);
	else if (
		d.carriesPosts &&
		!d.addressedSeqs &&
		(d.direct || !m.cycle || m.cycle.posted || (m.cycle.cause !== "brief" && !m.cycle.direct))
	) {
		startCycle(m, d.cause, d.direct);
	}
	if (d.carriesPosts || d.carriesBrief || d.noticeIds.length) m.stats.wakes++;
	m.delivery = d.duringAsideRead;
	m.redeliveryAttempts = 0;
	m.redeliveryExhausted = false;
	if (d.carriesBrief) rt.flushStructural();
	else rt.scheduleFlush();
	rt.changed();
	if (isStreaming(rt, m)) reconcile(rt, m);
}

/** A concurrent explicit read can settle without releasing the host-owned aside. */
export function settleToolDelivery(rt: SwarmRuntime, m: Member, toolCallId: string, isError: boolean): boolean {
	const d = m.delivery;
	if (!d) return false;
	if (d.kind === "tool" && d.toolCallId === toolCallId) {
		if (isError) {
			release(rt, m, "the tool result was an error");
			reconcile(rt, m);
		} else acknowledge(rt, m, d);
		return true;
	}
	const read = d.duringAsideRead;
	if (read?.toolCallId !== toolCallId) return false;
	d.duringAsideRead = undefined;
	if (!isError) {
		acknowledgePosts(rt, m, read);
		if (read.addressed) m.workEpoch++;
		rt.scheduleFlush();
		rt.changed();
	}
	return true;
}

/** Releases an unacknowledged delivery: everything stays pending; the cursor is untouched. */
export function release(rt: SwarmRuntime, m: Member, why: string, preserveRead = false): void {
	const d = m.delivery;
	if (!d) return;
	clearTimeout(d.receiptTimer);
	m.delivery = preserveRead ? d.duringAsideRead : undefined;
	if (m.phase === "starting" && !m.op) m.phase = m.hostWorking ? "working" : "idle";
	if (d.kind === "aside" || d.kind === "prompt") {
		if (m.role === "coordinator" && !d.addressedSeqs && !rt.binding.headless) {
			m.redeliveryExhausted = true;
		} else {
			m.redeliveryAttempts++;
			const backoff = TIMING.redeliveryMs[m.redeliveryAttempts - 1];
			if (backoff === undefined) {
				m.redeliveryExhausted = true;
				if (m.role === "coordinator") {
					if (!d.addressedSeqs) rt.coordinatorUnreachable(why);
				} else rt.noticeToCoordinator(
					m,
					"delivery",
					`${m.name} did not receive its wake after ${m.redeliveryAttempts} attempts (${why}); post to it by name or swarm{action:"revive", name:"${m.name}"} to retry.`,
				);
			} else m.notBefore = Date.now() + backoff;
		}
	}
	rt.scheduleFlush();
	rt.changed();
}

function isStreaming(rt: SwarmRuntime, m: Member): boolean {
	return m.role === "coordinator" ? rt.binding.isStreaming() : m.session?.isStreaming === true;
}

function streamingAside(rt: SwarmRuntime, m: Member): boolean {
	return m.phase === "working" && !m.awaiting && isStreaming(rt, m);
}

function deliveryAllowed(rt: SwarmRuntime, m: Member, midTurn: boolean): boolean {
	if (rt.closing || m.killed || m.op || m.phase === "switching") return false;
	if (midTurn && (m.pendingSwitch || (m.role === "coordinator" && rt.coordinatorSwitch))) return false;
	// omp can continue a failed loop with an aside it already owns. Unless host retry
	// succeeds, block new wakes in that run, including while it awaits background work.
	if (m.runSawError && (midTurn || m.awaiting)) return false;
	if (rt.finishing && (midTurn || m.isTask)) return false;
	// The coordinator can still receive reports and wrap up at the ceiling.
	// Idle wakes and mid-turn asides use the same policy: the ceiling gates non-coordinator wakes.
	if (m.role !== "coordinator") return !rt.spendExceeded();
	if (!rt.binding.headless) return true;
	// The stop-gate delivers for itself. An idle headless run can be woken only while it is held
	// open, and after a terminal outcome only to be told so.
	if (rt.gate.waiting) return false;
	if (midTurn) return !rt.outcome?.terminal;
	return rt.held && (!rt.outcome?.terminal || m.reminders.swarm !== undefined);
}

function needsBrief(m: Member): boolean {
	return m.role !== "coordinator" && m.briefSeq > 0 && !m.briefPresented;
}

/** Startup can owe earlier context even though the brief itself has a receipt. */
function hasBriefBacklog(m: Member): boolean {
	return m.briefPresented && m.addressedRead?.has(m.briefSeq) === true;
}

/**
 * A post or notice for `m` opens its coalescing window or extends an open one. Returns whether
 * it is on its way: queued now, or due when the window (or a redelivery backoff) ends.
 */
export function route(rt: SwarmRuntime, m: Member): boolean {
	const now = Date.now();
	// While a delivery is in flight there is no timer, but the posts it holds back share a window.
	if (now >= m.routeAt && (!m.reconcileTimer || !m.routeAt)) m.routeSince = now;
	m.routeAt = Math.min(now + TIMING.routeQuietMs, m.routeSince + TIMING.routeMaxMs);
	const before = m.delivery;
	reconcile(rt, m);
	return m.reconcileTimer !== undefined || m.delivery !== before;
}

/** Drops the open window; what it was waiting for stays pending on the board. */
export function cancelRoute(m: Member): void {
	clearTimeout(m.reconcileTimer);
	m.reconcileTimer = undefined;
	m.routeAt = 0;
}

function reconcileAt(rt: SwarmRuntime, m: Member, at: number): void {
	if (m.reconcileTimer && m.reconcileDue === at) return;
	const opened = !m.reconcileTimer;
	clearTimeout(m.reconcileTimer);
	m.reconcileDue = at;
	m.reconcileTimer = setTimeout(() => {
		cancelRoute(m);
		reconcile(rt, m);
		// An open window is live work, so its end can complete the swarm.
		if (!m.delivery && !m.reconcileTimer) rt.changed();
	}, at - Date.now());
	if (opened) rt.changed(); // its state is now "waking"
}

/** Starts at most one wake or non-interrupting streaming aside. */
export function reconcile(rt: SwarmRuntime, m: Member): void {
	if (m.delivery || (m.failure && !m.retryToken) || m.redeliveryExhausted) return;
	const midTurn = streamingAside(rt, m);
	if (!deliveryAllowed(rt, m, midTurn)) return;
	if (midTurn ? needsBrief(m) : m.phase !== "idle" || m.hostWorking || isStreaming(rt, m)) return;
	// The runtime's own messages are single events: only posts and notices wait for a burst to end.
	const immediate =
		!midTurn &&
		(needsBrief(m) ||
			hasBriefBacklog(m) ||
			m.nudgePending ||
			m.reminders.resume !== undefined ||
			m.reminders.fold !== undefined ||
			m.reminders.swarm !== undefined);
	if (!immediate && m.notices.length === 0 && wakePendingFor(rt, m, midTurn ? "mentions" : m.idleWakeMode, 1).length === 0) return;
	const at = immediate ? m.notBefore : Math.max(m.notBefore, m.routeAt);
	if (Date.now() < at) reconcileAt(rt, m, at);
	else admitDelivery(rt, m);
}

export function admitDelivery(rt: SwarmRuntime, m: Member): boolean {
	const midTurn = streamingAside(rt, m);
	if (m.delivery || !deliveryAllowed(rt, m, midTurn)) return false;
	if (midTurn ? needsBrief(m) : m.phase !== "idle" || m.hostWorking || isStreaming(rt, m)) return false;
	const kind = needsBrief(m) ? "prompt" : "aside";
	const d: Delivery = {
		id: nextDeliveryId(),
		gen: m.gen,
		kind,
		status: "admitted",
		since: pageFloor(m),
		through: pageFloor(m),
		noticeIds: [],
		reminderKeys: [],
		carriesPosts: false,
		carriesBrief: false,
		addressed: false,
		direct: false,
		cause: "post",
		runIdAtDispatch: m.runId,
		dispatchedAt: 0,
		nudge: !midTurn && m.nudgePending,
		addressedSeqs: midTurn ? [] : undefined,
	};
	cancelRoute(m);
	m.delivery = d;
	if (!midTurn) m.phase = "starting";
	rt.changed();
	queueMicrotask(() => dispatch(rt, m, d.id)); // same-tick posts batch into one delivery
	return true;
}

function cancel(rt: SwarmRuntime, m: Member, d: Delivery): void {
	if (m.delivery !== d) return;
	m.delivery = undefined;
	if (m.phase === "starting" && !m.op) m.phase = "idle";
	rt.changed();
}

/** The dedicated start→prompt handoff: the operation that created the session ends here. */
export function handoffPrompt(rt: SwarmRuntime, m: Member): void {
	m.op = undefined;
	m.phase = m.hostWorking ? "working" : "idle";
	admitDelivery(rt, m);
}

export function dispatch(rt: SwarmRuntime, m: Member, id: string): void {
	const d = m.delivery;
	if (!d || d.id !== id || d.status !== "admitted") return;
	const midTurn = d.addressedSeqs !== undefined;
	if (m.gen !== d.gen || !deliveryAllowed(rt, m, midTurn)) return cancel(rt, m, d);
	if (midTurn && !streamingAside(rt, m)) {
		cancel(rt, m, d);
		return reconcile(rt, m);
	}
	if (!midTurn && isStreaming(rt, m)) {
		cancel(rt, m, d);
		return reconcile(rt, m);
	}
	let text: string;
	if (d.kind === "prompt") {
		// Everything the member can see between its reservation and the brief rides with the
		// brief, bounded like any wake page. When the page stops short of the brief, the cursor
		// advances only through the last presented post; the rest arrives with the next wake.
		const floor = pageFloor(m);
		const page = rt.board.page(m.name, m.role, floor, { ...LIMITS.wakePage, exclude: m.addressedRead });
		const early = page.messages.filter(p => p.seq < m.briefSeq);
		const truncated = page.more && page.next_since < m.briefSeq;
		const stored = m.brief ? undefined : briefFromPost(rt.board.messages[m.briefSeq - 1]?.text ?? "", m.name);
		text = firstMessage({
			name: m.name,
			addedBy: m.addedBy,
			briefSeq: m.briefSeq,
			// After a restart only the brief post survives; it already carries the slice line.
			brief: m.brief || stored || "",
			task: m.brief ? m.task || undefined : undefined,
			forkSource: m.fork || undefined,
			forkPaths: rt.forkPaths(m, m.workspace.path),
			early,
			autobio: m.autobio,
			inheritedPrefix: m.inheritedPrefix,
			forkPinned: !!m.forkPinEntryId,
			externalProfile: Boolean(m.profilePath),
			forkArchived: m.fork.includes("/"),
		});
		d.carriesBrief = true;
		d.carriesPosts = early.length > 0;
		d.addressed = true;
		d.through = truncated ? page.next_since : Math.max(floor, m.briefSeq);
		d.cause = "brief";
		d.direct = true;
		const reminderEntries = Object.entries(m.reminders) as [ReminderKey, string][];
		if (reminderEntries.length) {
			text = `${reminderEntries.map(([, t]) => `(${t})`).join("\n")}\n\n${text}`;
			d.reminderKeys = reminderEntries.map(([k]) => k);
		}
	} else {
		const page = rt.board.page(m.name, m.role, pageFloor(m), {
			...LIMITS.wakePage, addressedOnly: midTurn, exclude: m.addressedRead,
		});
		const notices = m.notices.slice();
		const reminderEntries: [ReminderKey, string][] = midTurn
			? m.reminders.compacted === undefined ? [] : [["compacted", m.reminders.compacted]]
			: Object.entries(m.reminders) as [ReminderKey, string][];
		const nudge = d.nudge && m.isTask ? nudgeText(m.addedBy) : undefined;
		if (!page.messages.length && !notices.length && !reminderEntries.length && !nudge) return cancel(rt, m, d);
		const trigger = midTurn ? undefined : wakePendingFor(rt, m, m.idleWakeMode, 1)[0]?.seq;
		const noticeTexts = notices.map(n => n.text);
		if (m.droppedNotices > 0) noticeTexts.unshift(`${m.droppedNotices} earlier notices dropped`);
		text = wakeText({
			name: m.name,
			head: rt.board.head,
			reminders: reminderEntries.map(([, t]) => t),
			notices: noticeTexts,
			posts: page.messages,
			more: page.more,
			triggerSeq: trigger,
			midTurn,
			nudge,
		});
		d.through = page.next_since;
		if (d.addressedSeqs) for (const p of page.messages) d.addressedSeqs.push(p.seq);
		d.carriesPosts = page.messages.length > 0;
		d.addressed = hasAddressedPost(m, page.messages);
		d.direct = namesDirectly(rt, m, page.messages);
		d.noticeIds = notices.map(n => n.id);
		d.reminderKeys = reminderEntries.map(([k]) => k);
		d.cause = d.carriesPosts ? "post" : notices.length ? "notice" : (m.reminders.resume || m.reminders.fold) ? "resume" : "nudge";
	}
	d.text = text;
	d.status = "dispatched";
	d.dispatchedAt = Date.now();
	d.runIdAtDispatch = m.runId;
	if (!midTurn) m.lastDeliveredThrough = d.through;
	if (d.nudge) {
		m.nudgePending = false;
		m.stats.nudges++;
	}
	rt.scheduleFlush();
	rt.changed();
	if (m.role === "coordinator") {
		rt.binding.sendWake({ customType: "swarm-wake", content: text, display: true, details: { delivery_id: d.id } });
		if (!midTurn && m.delivery === d) {
			d.receiptTimer = setTimeout(() => {
				if (m.delivery !== d || m.phase !== "starting") return;
				release(rt, m, "no receipt");
				reconcile(rt, m);
			}, TIMING.coordinatorReceiptMs);
		}
		return;
	}
	const session = m.session;
	if (!session) return release(rt, m, "no session");
	const sent =
		d.kind === "prompt"
			? session.prompt(text)
			: session.sendCustomMessage(
					{ customType: "swarm-wake", content: text, display: true, details: { delivery_id: d.id } },
					{ deliverAs: "aside" },
				);
	const gen = m.gen;
	sent.then(
		() => afterSend(rt, m, d, gen),
		(err: unknown) => sendFailed(rt, m, d, gen, err),
	);
}

/** The send promise resolved: if no run started since dispatch, the wake was folded or dropped. */
function afterSend(rt: SwarmRuntime, m: Member, d: Delivery, gen: number): void {
	if (m.gen !== gen || m.killed || rt.closing) return;
	// A streaming aside resolves as soon as it is queued (false is not a rejection).
	// Until a receipt or the run boundary, resending here could duplicate it.
	if (d.addressedSeqs) return;
	if (m.runId !== d.runIdAtDispatch) return; // a run started; agent_end settles it
	if (m.delivery === d) {
		release(rt, m, "the wake did not start a turn");
		reconcile(rt, m);
	} else if ((m.phase === "starting" || m.phase === "working") && !m.hostWorking) {
		m.phase = "idle";
		rt.changed();
		reconcile(rt, m);
	}
}

function sendFailed(rt: SwarmRuntime, m: Member, d: Delivery, gen: number, err: unknown): void {
	if (m.gen !== gen || m.killed || rt.closing) return;
	if (d.addressedSeqs && m.delivery !== d) return;
	const text = err instanceof Error ? err.message : String(err);
	if (m.delivery === d) release(rt, m, text, true);
	if (d.kind === "aside" && (d.addressedSeqs || m.runId === d.runIdAtDispatch)) {
		// A rejected wake is a release, not a failed turn: it is replayed with backoff.
		if (m.phase === "starting") m.phase = m.hostWorking ? "working" : "idle";
		reconcile(rt, m);
		return;
	}
	if (m.hostWorking) return;
	// prompt() rejected: this is the run's failure (single report through settleRun, §6.7).
	if (m.runId === d.runIdAtDispatch) m.runId++;
	settleRun(rt, m, text);
}
