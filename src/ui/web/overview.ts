// The Overview the web board draws: view.json when a narrator writes one, else plan.json and the
// roster, always merged with what the runtime itself reports. Both files are hand-written by
// agents, so every field is narrowed and every action is allowlisted here.

import { realpathSync, statSync } from "node:fs";
import type { BoardMessage } from "../../board/types.ts";
import { hasKey, LIMITS } from "../../env.ts";
import { type AttentionItem, list, type MemberView, record, str, type SwarmReadModel, type SwarmView, threadRow, type ViewFiles } from "../model.ts";
import { validTargetPath } from "../view-files.ts";

type Rec = Record<string, unknown>;

export interface OverviewAction {
	type: "open_conv" | "board_post" | "url" | "file";
	target: string | number;
	label: string;
}

/** What a narrator item points at: its first cited post and member, and its allowed actions. */
interface Links {
	seq?: number;
	member?: string;
	actions: OverviewAction[];
}

export interface OverviewRow extends Links {
	id: string;
	owners: string[];
	/** The first owner's live state; "" when nobody owns the work. */
	state: string;
	/** The narrator's own word for the work, or "". */
	workState: string;
	title: string;
	note: string;
	progress: { done: number; total: number } | null;
	result: string;
	resultSeq?: number;
}

export interface OverviewThread {
	id: string;
	title: string;
	goal: string;
	now: string;
	rows: OverviewRow[];
}

export interface OverviewAttention extends Links {
	id: string;
	kind: string;
	severity: string;
	title: string;
	line: string;
	detail: string;
	/** Set on the one item that stands for many posts: the newest of them, ascending. */
	seqs?: number[];
}

export interface OverviewNote extends Links {
	id: string;
	text: string;
}

export interface Overview {
	goal: { title: string; line: string };
	headline: string;
	summary: string;
	phase: { label: string; index: number; total: number } | null;
	threads: OverviewThread[];
	attention: OverviewAttention[];
	milestones: OverviewNote[];
	risks: OverviewNote[];
	/** Roster name → what it is doing, in the narrator's words. */
	now: Record<string, string>;
	feedbackAck: { throughSeq: number; text: string } | null;
	/** The board head the narrator had read, or 0 without a narrator. */
	asOfSeq: number;
	errors: { plan?: string; view?: string; html?: string };
}

const WORK_STATES: Readonly<Record<string, true>> = { queued: true, active: true, blocked: true, review: true, done: true, failed: true };
const NARRATOR_KINDS: Readonly<Record<string, true>> = { decision: true, failure: true, review: true, stuck: true, quota: true, error: true, fyi: true };
const SEVERITIES = ["high", "med", "low"];
/** Most urgent first; a runtime failure kind not listed here ranks with "error". */
const KIND_RANK = ["decision", "failure", "incomplete", "storage", "blocked", "review", "stuck", "quota", "error", "owed", "unaddressed", "workspace_retained", "fyi"];
const SYSTEM_SEVERITY: Readonly<Record<string, string>> = { stuck: "med", owed: "med", unaddressed: "med", workspace_retained: "low" };
/** From this many on, unaddressed posts become one item. */
const UNADDRESSED_GROUP = 3;
const ACTION_LISTS = ["attention", "workstreams", "milestones", "risks"];
const URL_HOST_RE = /(?:^|\.)(?:github\.com|docs\.google\.com)$/;

function records(v: unknown): Rec[] {
	const out: Rec[] = [];
	for (const x of list(v)) {
		const r = record(x);
		if (r) out.push(r);
	}
	return out;
}

/** A whole number of at least `min`, or undefined. */
function int(v: unknown, min: number): number | undefined {
	return typeof v === "number" && Number.isSafeInteger(v) && v >= min ? v : undefined;
}

/** `file` action targets in view.json that are regular files under a root right now. */
export function openableFiles(view: Rec | null, roots: readonly string[]): Set<string> {
	const out = new Set<string>();
	if (!view) return out;
	const declared = new Set<string>();
	for (const key of ACTION_LISTS) {
		for (const item of records(view[key])) {
			for (const a of records(item.actions)) if (a.type === "file" && validTargetPath(a.target)) declared.add(a.target);
		}
	}
	let checked = 0;
	for (const target of declared) {
		if (++checked > LIMITS.allowedFiles) break;
		try {
			const real = realpathSync(target);
			if (roots.some(r => real.startsWith(r)) && statSync(real).isFile()) out.add(target);
		} catch {}
	}
	return out;
}

function safeUrl(target: string): string | undefined {
	const url = URL.parse(target);
	return url && url.protocol === "https:" && !url.port && !url.username && !url.password && URL_HOST_RE.test(url.hostname) ? url.href : undefined;
}

export function buildOverview(model: SwarmReadModel, files: ViewFiles, projected: SwarmView, openable: ReadonlySet<string>): Overview {
	const messages: readonly BoardMessage[] = model.messages();
	const byName = new Map<string, MemberView>(model.members().map(m => [m.name, m]));
	const view: Rec = files.view ?? {};

	const actionOf = (a: Rec): OverviewAction | undefined => {
		const label = str(a.label).slice(0, 80);
		const target = a.target;
		if (a.type === "board_post") {
			const seq = int(target, 1);
			return seq !== undefined && seq <= messages.length ? { type: "board_post", target: seq, label: label || `Post #${seq}` } : undefined;
		}
		if (typeof target !== "string") return undefined;
		if (a.type === "open_conv") return byName.has(target) ? { type: "open_conv", target, label: label || `Open ${target}` } : undefined;
		if (a.type === "file") return openable.has(target) ? { type: "file", target, label: label || target.slice(target.lastIndexOf("/") + 1) } : undefined;
		if (a.type !== "url") return undefined;
		const url = safeUrl(target);
		return url ? { type: "url", target: url, label: label || url } : undefined;
	};
	const links = (item: Rec): Links => {
		let seq: number | undefined;
		let member: string | undefined;
		for (const ref of records(item.refs)) {
			seq ??= int(ref.seq, 1);
			member ??= str(ref.member) || undefined;
		}
		const actions: OverviewAction[] = [];
		for (const raw of records(item.actions)) {
			const a = actionOf(raw);
			if (a) actions.push(a);
		}
		return { seq, member, actions };
	};

	const workRow = (w: Rec, i: number): OverviewRow => {
		const short = record(w.short);
		const owners = list(w.owners).map(str).filter(Boolean);
		const base = threadRow(owners[0] ?? "", str(short?.title) || str(w.title) || "Untitled work", byName, messages);
		const progress = record(w.progress);
		const total = int(progress?.total, 1);
		return {
			id: str(w.id) || `work-${i}`,
			owners,
			state: owners.length ? base.state : "",
			workState: hasKey(WORK_STATES, str(w.state)) ? str(w.state) : "",
			title: base.title,
			note: str(short?.line) || str(w.note),
			progress: total === undefined ? null : { done: Math.min(total, int(progress?.done, 0) ?? 0), total },
			result: base.result,
			resultSeq: base.resultSeq,
			...links(w),
		};
	};

	const threads: OverviewThread[] = [];
	const work = new Map(records(view.workstreams).map((w, i) => {
		const row = workRow(w, i);
		return [row.id, row];
	}));
	if (work.size || Array.isArray(view.threads)) {
		const loose = new Map(work);
		for (const [i, t] of records(view.threads).entries()) {
			const rows: OverviewRow[] = [];
			for (const id of list(t.workstreams)) {
				const row = loose.get(str(id));
				if (!row) continue;
				loose.delete(row.id);
				rows.push(row);
			}
			threads.push({ id: str(t.id) || `thread-${i}`, title: str(t.title) || "Thread", goal: str(t.goal), now: str(t.now), rows });
		}
		if (loose.size) threads.push({ id: "other-work", title: threads.length ? "Other work" : "Work", goal: "", now: "", rows: [...loose.values()] });
	}
	if (!threads.length) {
		const planned = records(record(files.plan)?.threads);
		for (const [i, t] of projected.threads.entries()) {
			threads.push({
				id: t.id || `thread-${i}`,
				title: t.title,
				goal: t.id ? str(planned.find(p => p.id === t.id)?.goal) : "",
				now: "",
				rows: t.rows.map(r => ({
					id: r.owner,
					owners: [r.owner],
					state: r.state,
					workState: "",
					title: r.title,
					note: "",
					progress: null,
					result: r.result,
					resultSeq: r.resultSeq,
					actions: [],
				})),
			});
		}
	}

	const systemItem = (a: AttentionItem): OverviewAttention => {
		const actions: OverviewAction[] = [];
		if (a.seq !== undefined) actions.push({ type: "board_post", target: a.seq, label: `Post #${a.seq}` });
		if (a.member && byName.has(a.member)) actions.push({ type: "open_conv", target: a.member, label: `Open ${a.member}` });
		return {
			id: `system:${a.kind}:${a.member ?? ""}:${a.seq ?? ""}`,
			kind: a.kind,
			severity: SYSTEM_SEVERITY[a.kind] ?? "high",
			title: a.text,
			line: "",
			detail: a.detail ?? "",
			member: a.member,
			seq: a.seq,
			actions,
		};
	};
	const narratorItem = (a: Rec, i: number): OverviewAttention => {
		const short = record(a.short);
		const full = str(a.title) || str(a.text);
		const title = str(short?.title) || full || "Needs attention";
		return {
			id: str(a.id) || `attention-${i}`,
			kind: hasKey(NARRATOR_KINDS, str(a.kind)) ? str(a.kind) : "fyi",
			severity: SEVERITIES.includes(str(a.severity)) ? str(a.severity) : "low",
			title,
			line: str(short?.line),
			detail: [full === title ? "" : full, str(a.why)].filter(Boolean).join("\n\n"),
			...links(a),
		};
	};
	const rank = (a: OverviewAttention): number => {
		const kind = KIND_RANK.indexOf(a.kind);
		return (kind < 0 ? KIND_RANK.indexOf("error") : kind) * SEVERITIES.length + SEVERITIES.indexOf(a.severity);
	};
	const loose = projected.unaddressed;
	const looseItems = loose.length < UNADDRESSED_GROUP ? loose.map(systemItem) : [{
		id: "system:unaddressed",
		kind: "unaddressed",
		severity: SYSTEM_SEVERITY.unaddressed ?? "med",
		title: `${loose.length} results were addressed to nobody`,
		line: loose.length > LIMITS.listedSeqs ? `The newest ${LIMITS.listedSeqs} are listed.` : "",
		detail: "",
		seqs: loose.slice(-LIMITS.listedSeqs).flatMap(a => a.seq ?? []),
		actions: [],
	}];
	const attention = [...projected.systemAttention.map(systemItem), ...looseItems, ...records(view.attention).map(narratorItem)].sort((a, b) => rank(a) - rank(b));

	const notes = (v: unknown, prefix: string): OverviewNote[] =>
		records(v).map((n, i) => ({ id: str(n.id) || `${prefix}-${i}`, text: str(n.text) || str(n.title), ...links(n) }));
	const goalSource = view.goal ?? files.plan?.goal;
	const goal = record(goalSource);
	const goalTitle = str(goal?.title) || str(goalSource) || model.title;
	const goalLine = str(goal?.line);
	const phase = record(view.phase);
	const ack = record(view.feedback_ack);
	const now: Record<string, string> = {};
	for (const [name, text] of Object.entries(record(view.now) ?? {})) if (byName.has(name) && typeof text === "string") now[name] = text;

	return {
		goal: goalTitle ? { title: goalTitle, line: goalLine } : { title: goalLine, line: "" },
		headline: str(view.headline),
		summary: str(view.running_summary),
		phase: phase && str(phase.label) ? { label: str(phase.label), index: int(phase.index, 0) ?? 0, total: int(phase.total, 0) ?? 0 } : null,
		threads,
		attention,
		milestones: notes(view.milestones, "milestone"),
		risks: notes(view.risks, "risk"),
		now,
		feedbackAck: ack && str(ack.text) ? { throughSeq: int(ack.through_seq, 0) ?? 0, text: str(ack.text) } : null,
		asOfSeq: int(view.as_of_seq, 0) ?? 0,
		errors: { plan: files.planError, view: files.viewError, html: files.htmlError },
	};
}
