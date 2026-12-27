// Swarm directories as a session leaves them, written without running one.

import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardRecord, MemberRecord, RosterFile } from "../../src/board/types.ts";

export type Post = [agent: string, text: string, more?: Partial<BoardRecord>];

export interface SwarmSpec {
	sid: string;
	title?: string;
	startedAt?: number;
	posts?: Post[];
	/** Besides the coordinator. */
	members?: Record<string, Partial<MemberRecord>>;
	/** The coordinator's working directory. */
	cwd?: string;
	/** metrics.json; none when absent. */
	metrics?: Record<string, unknown>;
}

const T0 = Date.parse("2026-12-01T10:00:00Z");

export function postLine(seq: number, [agent, text, more]: Post, ts = T0 + seq * 60_000): string {
	return `${JSON.stringify({ seq, agent, text, time: new Date(ts).toISOString().slice(0, 19).replace("T", " "), ts, ...more })}\n`;
}

export function memberRecord(over: Partial<MemberRecord> = {}): MemberRecord {
	return {
		role: "worker",
		conversation_id: "",
		model: "mock/worker-a",
		effort: "high",
		added_by: "coordinator",
		channels: null,
		session_file: null,
		workspace: { mode: "inherit", path: "/work" },
		wake_mode: "mentions",
		last_read_seq: 0,
		last_nudged_seq: 0,
		pending_delivery: null,
		killed: false,
		...over,
	};
}

export function rosterOf(s: SwarmSpec): RosterFile {
	const members: Record<string, MemberRecord> = {
		coordinator: memberRecord({ role: "coordinator", conversation_id: s.sid, model: "mock/coord", added_by: "", workspace: { mode: "inherit", path: s.cwd ?? "/work" } }),
	};
	for (const [name, over] of Object.entries(s.members ?? {})) members[name] = memberRecord(over);
	return { version: 1, id: s.sid, title: s.title ?? "", created_at: new Date(s.startedAt ?? T0).toISOString(), board_head: s.posts?.length ?? 0, channels: [], members };
}

/** Replaces a file as the runtime does, by renaming a complete one over it. */
export function replaceFile(path: string, text: string): void {
	writeFileSync(`${path}.tmp`, text);
	renameSync(`${path}.tmp`, path);
}

export function writeRoster(dir: string, s: SwarmSpec): void {
	replaceFile(join(dir, "members.json"), JSON.stringify(rosterOf(s)));
}

export function writeSwarm(dir: string, s: SwarmSpec): string {
	mkdirSync(join(dir, "sessions"), { recursive: true });
	writeFileSync(join(dir, "board.jsonl"), (s.posts ?? []).map((p, i) => postLine(i + 1, p)).join(""));
	writeFileSync(join(dir, "owner.lock"), "");
	if (s.metrics) writeFileSync(join(dir, "metrics.json"), JSON.stringify(s.metrics));
	writeRoster(dir, s);
	return dir;
}

export function addPost(dir: string, seq: number, post: Post): void {
	appendFileSync(join(dir, "board.jsonl"), postLine(seq, post));
}

/** Points a base directory at its active generation. */
export function writePointer(baseDir: string, sid: string, generation: number): void {
	const archived = Array.from({ length: generation - 1 }, (_, i) => ({ generation: i + 1, rel: i ? `swarms/${i + 1}` : ".", title: "", head: 0, archived_at: new Date(T0).toISOString() }));
	writeFileSync(join(baseDir, "current.json"), JSON.stringify({ version: 1, session_id: sid, generation, active: `swarms/${generation}`, archived }));
}

/** A session transcript of one assistant message per step. */
export function writeTranscript(path: string, id: string, steps: readonly string[] = [], parentSession?: string): void {
	const lines: object[] = [{ type: "session", version: 3, id, cwd: "/work", ...(parentSession ? { parentSession } : {}) }];
	steps.forEach((text, i) => lines.push({ type: "message", id: `e${i}`, parentId: i ? `e${i - 1}` : null, message: { role: "assistant", content: [{ type: "text", text }] } }));
	writeFileSync(path, lines.map(l => `${JSON.stringify(l)}\n`).join(""));
}

/** A sessions directory; `session` adds one with its transcript and returns its base swarm directory. */
export class Sessions {
	readonly root = mkdtempSync(join(tmpdir(), "swarm-sessions-"));

	file(bucket: string, sid: string): string {
		return join(this.root, bucket, `2026-12-01T10-00-00-000Z_${sid}.jsonl`);
	}

	session(bucket: string, sid: string, parentSession?: string): string {
		const file = this.file(bucket, sid);
		const dir = join(file.slice(0, -".jsonl".length), "swarm");
		mkdirSync(dir, { recursive: true });
		writeTranscript(file, sid, ["the coordinator's step"], parentSession);
		return dir;
	}

	close(): void {
		rmSync(this.root, { recursive: true, force: true });
	}
}

/** Every path below `dir` with its content, inode, size and times: equal only when nobody touched it. */
export function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
		const path = join(dir, name);
		const st = lstatSync(path);
		out[name] = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.isFile() ? Bun.hash(readFileSync(path)) : ""}`;
	}
	return out;
}
