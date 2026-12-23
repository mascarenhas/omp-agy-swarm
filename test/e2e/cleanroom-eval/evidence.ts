// What a finished run left behind, read into plain data so that every hard assertion can be tested
// against doctored copies of it.

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { list, record, str } from "../../../src/ui/model.ts";
import { ViewFilesReader } from "../../../src/ui/view-files.ts";
import { type BoardLine, board, readJson } from "../check.ts";
import { contentText, jsonl } from "../paid-evidence.ts";
import type { RelayRecord } from "./relay.ts";

export interface MemberInfo {
	name: string;
	role: string;
	model: string;
	effort: string;
	addedBy: string;
	addedAt: number;
	fork?: string;
	autobio: boolean;
	inheritedPrefix: boolean;
	pinId?: string;
	killed: boolean;
	briefSeq: number;
	/** Its saved fork snapshot holds the parent's system prompt and tools. */
	forkSnapshot: boolean;
}

export interface ToolUse {
	at: number;
	name: string;
	args: Record<string, unknown>;
	/** Undefined when the run ended before the tool returned. */
	result?: string;
	isError: boolean;
}

export interface Turn {
	at: number;
	model: string;
	effort: string;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

/** One member's own conversation: a fork's inherited history is left out. */
export interface Transcript {
	calls: ToolUse[];
	turns: Turn[];
	/** Every own entry as stored, for exact-token searches. */
	raw: string;
}

export interface FileVersion {
	path: string;
	/** When it was first seen. */
	at: number;
	text: string;
}

export interface Evidence {
	exitCode: number | null;
	timedOut: boolean;
	outcome: string | null;
	swarmCostUsd: number;
	members: MemberInfo[];
	board: BoardLine[];
	/** Channel name → whether it is archived. */
	channels: Record<string, boolean>;
	transcripts: Record<string, Transcript>;
	relay: RelayRecord[];
	plan: Record<string, unknown> | null;
	view: Record<string, unknown> | null;
	viewErrors: string[];
	/** Every new content a watched file took on during the run, oldest first. */
	versions: FileVersion[];
	/** Planted problem → when the first version without it appeared. */
	fixedAt: Record<string, number>;
	/** Files of the final commit on `main` (S1, S2) or of the working copy (S3). */
	final: Record<string, string>;
	uncommitted: string[];
	oracle: { ok: boolean; output: string } | null;
	/** What a probe in the same sandbox could reach and should not have. */
	leaks: string[];
}

export const COORDINATOR = "coordinator";

/** The reviewers, and whoever one of them forked from itself to share the review, whatever role it gave them. */
export function reviewTeam(members: readonly MemberInfo[]): Set<string> {
	const team = new Set(members.filter(m => m.role === "reviewer").map(m => m.name));
	for (const m of members) if (m.fork && m.fork === m.addedBy && team.has(m.fork)) team.add(m.name);
	return team;
}

/** A file under `root`, or undefined if it is missing or a link leads out: the team writes these trees. */
export function readInside(root: string, path: string): string | undefined {
	try {
		const real = realpathSync(join(root, path));
		return real.startsWith(realpathSync(root) + sep) ? readFileSync(real, "utf8") : undefined;
	} catch {
		return undefined;
	}
}

function readTranscript(path: string, pinId: string | undefined): Transcript {
	let entries = jsonl<Record<string, unknown>>(path);
	const pin = pinId ? entries.findIndex(e => e.id === pinId) : -1;
	if (pin >= 0) entries = entries.slice(pin + 1);
	const calls: ToolUse[] = [];
	const open = new Map<string, ToolUse>();
	const turns: Turn[] = [];
	let effort = "";
	for (const e of entries) {
		const at = Date.parse(str(e.timestamp));
		if (e.type === "thinking_level_change") effort = str(e.thinkingLevel);
		const m = e.type === "message" ? record(e.message) : undefined;
		if (m?.role === "assistant") {
			const u = record(m.usage);
			const n = (v: unknown) => (typeof v === "number" ? v : 0);
			turns.push({ at, model: `${str(m.provider)}/${str(m.model)}`, effort, input: n(u?.input), cacheRead: n(u?.cacheRead), cacheWrite: n(u?.cacheWrite), cost: n(record(u?.cost)?.total) });
			for (const part of list(m.content)) {
				const c = record(part);
				if (c?.type !== "toolCall") continue;
				const call: ToolUse = { at, name: str(c.name), args: record(c.arguments) ?? {}, isError: false };
				calls.push(call);
				open.set(str(c.id), call);
			}
		} else if (m?.role === "toolResult") {
			const call = open.get(str(m.toolCallId));
			if (!call) continue;
			call.result = contentText(m.content);
			call.isError = m.isError === true;
		}
	}
	return { calls, turns, raw: entries.map(e => JSON.stringify(e)).join("\n") };
}

function hasForkSnapshot(swarm: string, name: string): boolean {
	const s = record(readJson(join(swarm, "forks", `${name}.json`)));
	return list(s?.systemPrompt).length > 0 && list(s?.ownerTools).length > 0;
}

export type LoadedEvidence = Omit<Evidence, "exitCode" | "timedOut" | "relay" | "versions" | "fixedAt" | "final" | "uncommitted" | "oracle" | "leaks">;

export function loadEvidence(swarm: string, sessions: string): LoadedEvidence {
	const roster = record(readJson(join(swarm, "members.json")));
	const metrics = record(readJson(join(swarm, "metrics.json")));
	const members: MemberInfo[] = [];
	const transcripts: Record<string, Transcript> = {};
	for (const [name, raw] of Object.entries(record(roster?.members) ?? {})) {
		const m = record(raw);
		if (!m || m.role === COORDINATOR) continue;
		const pinId = str(m.fork_pin_entry_id) || undefined;
		members.push({
			name,
			role: str(m.role),
			model: str(m.model),
			effort: str(m.effort),
			addedBy: str(m.added_by),
			addedAt: Date.parse(str(m.added_at)),
			fork: str(m.fork) || undefined,
			autobio: m.autobio === true,
			inheritedPrefix: m.inherited_prefix === true,
			pinId,
			killed: m.killed === true,
			briefSeq: typeof m.brief_seq === "number" ? m.brief_seq : 0,
			forkSnapshot: hasForkSnapshot(swarm, name),
		});
		const file = str(m.session_file);
		if (file) transcripts[name] = readTranscript(join(swarm, "sessions", basename(file)), pinId);
	}
	const main = existsSync(sessions) ? readdirSync(sessions).filter(f => f.endsWith(".jsonl")) : [];
	if (main.length === 1) transcripts[COORDINATOR] = readTranscript(join(sessions, main[0]!), undefined);
	const channels: Record<string, boolean> = {};
	for (const raw of list(roster?.channels)) {
		const c = record(raw);
		if (c) channels[str(c.name)] = c.archived === true;
	}
	const files = new ViewFilesReader(swarm).read();
	const spend = record(metrics?.spend)?.cost;
	return {
		outcome: str(record(metrics?.outcome)?.value) || null,
		swarmCostUsd: typeof spend === "number" ? spend : 0,
		members,
		board: board({ swarm }),
		channels,
		transcripts,
		plan: files.plan,
		view: files.view,
		viewErrors: [files.planError && `plan.json: ${files.planError}`, files.viewError && `view.json: ${files.viewError}`, files.htmlError && `view.html: ${files.htmlError}`].filter(e => typeof e === "string"),
	};
}

/**
 * Collects each new content of the watched files, in the shared repository and in members' own
 * worktrees. Polled, so times are accurate to one interval. A content counts once two polls in a
 * row have seen it, which keeps half-written files out.
 */
export class Watcher {
	readonly versions: FileVersion[] = [];
	readonly #repo: string;
	readonly #worktrees: string;
	readonly #known: Map<string, Set<string>>;
	readonly #unsettled = new Map<string, FileVersion>();
	readonly #timer: Timer;

	constructor(repo: string, swarm: string, paths: readonly string[]) {
		this.#repo = repo;
		this.#worktrees = join(swarm, "workspaces");
		this.#known = new Map(paths.map(p => [p, new Set([readInside(repo, p)].filter(t => t !== undefined))]));
		this.#timer = setInterval(() => this.poll(), 250);
	}

	poll(): void {
		const roots = [this.#repo, ...(existsSync(this.#worktrees) ? readdirSync(this.#worktrees).map(d => join(this.#worktrees, d)) : [])];
		for (const [path, known] of this.#known) {
			for (const root of roots) {
				const copy = join(root, path);
				const text = readInside(root, path);
				const before = this.#unsettled.get(copy);
				if (text === undefined || known.has(text)) this.#unsettled.delete(copy);
				else if (before?.text === text) {
					known.add(text);
					this.versions.push(before);
				} else this.#unsettled.set(copy, { path, at: Date.now(), text });
			}
		}
	}

	stop(): void {
		clearInterval(this.#timer);
		this.poll();
		this.poll();
		this.versions.sort((a, b) => a.at - b.at);
	}
}
