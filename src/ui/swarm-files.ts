// Read-only access to the files a swarm session leaves in its directory, shared by the archive's
// catalog and its disk read model. Nothing here writes, repairs or locks; links are never followed.

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { controlOf, mentionsNobody } from "../board/channels.ts";
import { isTaskRole, memberRole } from "../board/roles.ts";
import { parseRosterFile, validRecord } from "../board/store.ts";
import type { BoardRecord, MemberRecord, Role, RosterFile } from "../board/types.ts";
import { LIMITS } from "../env.ts";
import { list, type Outcome, record, str } from "./model.ts";

/** Changes whenever the file is replaced, grows or is edited; "-" when there is no such regular file. */
export function fileKey(path: string): string {
	try {
		const st = lstatSync(path);
		return st.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}` : "-";
	} catch {
		return "-";
	}
}

export interface OpenedFile {
	fd: number;
	ino: number;
	size: number;
}

/** Runs `use` on the open file; undefined when `path` is not a regular file that can be read. */
export function withFile<T>(path: string, use: (file: OpenedFile) => T): T | undefined {
	let fd: number;
	try {
		// Non-blocking: opening a pipe someone put here must not hang.
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch {
		return undefined;
	}
	try {
		const st = fstatSync(fd);
		return st.isFile() ? use({ fd, ino: st.ino, size: st.size }) : undefined;
	} finally {
		closeSync(fd);
	}
}

/** The bytes from `start` to `end`, fewer when the file ends before. */
export function readRange(fd: number, start: number, end: number): Buffer {
	const buf = Buffer.allocUnsafe(Math.max(0, end - start));
	let n = 0;
	while (n < buf.length) {
		const read = readSync(fd, buf, n, buf.length - n, start + n);
		if (read <= 0) break;
		n += read;
	}
	return buf.subarray(0, n);
}

function readText(path: string, maxBytes: number): string | undefined {
	return withFile(path, f => (f.size > maxBytes ? undefined : readRange(f.fd, 0, f.size).toString("utf8")));
}

/** A JSON object file, or undefined when it is missing, too large or something else. */
export function readJson(path: string, maxBytes: number): Record<string, unknown> | undefined {
	const text = readText(path, maxBytes);
	if (text === undefined) return undefined;
	try {
		return record(JSON.parse(text));
	} catch {
		return undefined;
	}
}

/** members.json and its text, or undefined when there is no valid one. */
export function readRoster(dir: string): { roster: RosterFile; text: string } | undefined {
	const text = readText(join(dir, "members.json"), LIMITS.rosterFile);
	if (text === undefined) return undefined;
	try {
		return { roster: parseRosterFile(text), text };
	} catch {
		return undefined;
	}
}

/** The roster's usable entries, whatever else someone wrote into it. */
export function rosterMembers(roster: RosterFile): [name: string, role: Role, rec: Partial<MemberRecord>][] {
	return Object.entries(roster.members).flatMap(([name, value]) => {
		const rec = record(value) as Partial<MemberRecord> | undefined;
		return rec ? [[name, rec.role === "coordinator" ? rec.role : memberRole(rec.role), rec]] : [];
	});
}

export function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Epoch ms of a stored ISO time, or 0. */
export function timeOf(v: unknown): number {
	return Date.parse(str(v)) || 0;
}

export interface Spend {
	tokens: number;
	cost: number;
	ceiling: number | null;
	unknown?: string;
}

/** What metrics.json says, as far as it is there and well-formed. */
export interface Metrics {
	title: string;
	mode: "interactive" | "headless";
	startedAt: number;
	endedAt: number;
	outcome: Outcome | null;
	spend?: Spend;
	/** Per member, the coordinator included. */
	members: ReadonlyMap<string, Record<string, unknown>>;
	retained: { name: string; reason: string }[];
}

export function readMetrics(dir: string): Metrics | undefined {
	const m = readJson(join(dir, "metrics.json"), LIMITS.rosterFile);
	if (!m) return undefined;
	const members = new Map<string, Record<string, unknown>>();
	for (const [name, row] of [...Object.entries(record(m.members) ?? {}), ["coordinator", m.coordinator] as const]) {
		const r = record(row);
		if (r) members.set(name, r);
	}
	const outcome = record(m.outcome);
	const spend = record(m.spend);
	return {
		title: str(m.title),
		mode: m.mode === "headless" ? "headless" : "interactive",
		startedAt: timeOf(m.started_at),
		endedAt: timeOf(m.ended_at),
		outcome: outcome && str(outcome.value) ? { value: str(outcome.value), reason: str(outcome.reason) } : null,
		spend: spend && {
			tokens: num(spend.tokens),
			cost: num(spend.cost),
			ceiling: num(spend.ceiling) || null,
			...(str(spend.unknown) ? { unknown: str(spend.unknown) } : {}),
		},
		members,
		retained: list(m.retained_workspaces).flatMap(v => {
			const r = record(v);
			return r ? [{ name: str(r.name), reason: str(r.reason) }] : [];
		}),
	};
}

/** What the swarm paid for: as its session last reported it, else the sum over the roster. */
export function spendOf(roster: RosterFile, metrics: Metrics | undefined): Spend {
	if (metrics?.spend) return metrics.spend;
	let tokens = 0;
	let cost = 0;
	for (const [, , { stats }] of rosterMembers(roster)) {
		tokens += num(stats?.tokens) + num(stats?.scout_tokens);
		cost += num(stats?.cost) + num(stats?.scout_cost);
	}
	return { tokens, cost: Number(cost.toFixed(6)), ceiling: null, ...(roster.spend_unknown ? { unknown: roster.spend_unknown } : {}) };
}

/**
 * How a session that recorded no outcome left its swarm: complete when the coordinator's last post
 * is a `[done]` that calls on nobody and no worker posted after it, as the runtime decides it.
 */
export function inferOutcome(posts: readonly BoardRecord[], roles: ReadonlyMap<string, Role>): Outcome | null {
	for (let i = posts.length - 1; i >= 0; i--) {
		const post = posts[i]!;
		if (controlOf(post)) continue;
		if (post.agent === "coordinator") {
			if (!post.text.trimStart().startsWith("[done]") || !mentionsNobody(post.text, [...roles.keys()])) return null;
			return { value: post.finish?.abandon === true ? "complete_with_abandonment" : "complete", reason: `[done] in #${post.seq}` };
		}
		const role = roles.get(post.agent);
		if (role && isTaskRole(role)) return null;
	}
	return null;
}

/** One board.jsonl line, when it holds a valid post; `seq` checks its number too. */
export function parsePost(line: string, seq?: number): BoardRecord | undefined {
	try {
		const v = JSON.parse(line) as unknown;
		return validRecord(v, seq ?? num(record(v)?.seq)) ? v : undefined;
	} catch {
		return undefined;
	}
}

/** The posts in the last `maxBytes` of board.jsonl. */
export function lastPosts(dir: string, maxBytes: number): BoardRecord[] {
	const text = withFile(join(dir, "board.jsonl"), f => {
		const start = Math.max(0, f.size - maxBytes);
		const tail = readRange(f.fd, start, f.size);
		return tail.toString("utf8", start ? tail.indexOf(10) + 1 : 0); // A cut first line is not a post.
	});
	return (text ?? "").split("\n").flatMap(line => (line ? parsePost(line) ?? [] : []));
}
