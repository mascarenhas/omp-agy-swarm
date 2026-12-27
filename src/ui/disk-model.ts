// SwarmReadModel over a swarm directory alone: a finished or archived swarm, or one that another
// process is still running. Strictly read-only: it takes no lease and never repairs what it finds.

import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import { coordinatorSessionFile, generationLocation, isGenerationLive, resolveRegularFileInside } from "../board/archive.ts";
import { Board, type BoardMember } from "../board/board.ts";
import { effectiveChannels, MAIN } from "../board/channels.ts";
import { isTaskRole } from "../board/roles.ts";
import type { BoardMessage, BoardRecord, ChannelRecord, MemberRecord, Role, RosterFile } from "../board/types.ts";
import { LIMITS, TIMING } from "../env.ts";
import type { AttentionItem, MemberView, Outcome, SwarmReadModel, TranscriptSource, ViewFiles } from "./model.ts";
import { record, str } from "./model.ts";
import { fileKey, inferOutcome, type Metrics, num, parsePost, readMetrics, readRange, readRoster, rosterMembers, spendOf, timeOf, withFile } from "./swarm-files.ts";
import { FileTranscript } from "./transcript.ts";
import { ViewFilesReader } from "./view-files.ts";

/** What fixes whom a post rings, from the roster. */
function boardMembers(roster: RosterFile): BoardMember[] {
	return rosterMembers(roster).map(([name, role, rec]) => ({
		name,
		role,
		addedSeq: num(rec.added_seq),
		killedSeq: rec.killed === true ? num(rec.killed_seq) || Number.MAX_SAFE_INTEGER : undefined,
	}));
}

const SAMPLE_BYTES = 4096;

export class DiskReadModel implements SwarmReadModel {
	readonly swarmDir: string;
	readonly #files: ViewFilesReader;
	#version = 0;
	#roster: RosterFile;
	#rosterText: string;
	#rosterKey: string;
	#metrics: Metrics | undefined;
	#metricsKey = "";

	#directory: BoardMember[];
	#board: Board;
	#boardKey = "";
	#ino = 0;
	/** Bytes of board.jsonl already on #board, their digest, and the first and last of them. */
	#read = 0;
	#digest = new Bun.CryptoHasher("sha256");
	#first = Buffer.alloc(0);
	#last = Buffer.alloc(0);
	/** Why reading stopped; the file is read anew once it changes. */
	#damage: string | undefined;

	#live = false;
	/** The base directory's pointer to its active generation. */
	#pointerKey = "";
	/** When each member's transcript last grew. */
	#activity: ReadonlyMap<string, number> = new Map();
	#probedAt = 0;

	#members: { version: number; views: MemberView[] } | undefined;
	#inferred: { version: number; outcome: Outcome | null } | undefined;
	readonly #transcripts = new Map<string, FileTranscript>();

	readonly #listeners = new Set<() => void>();
	#timer: Timer | undefined;
	#announced = "";

	/** Throws when `dir` holds no valid roster. */
	constructor(dir: string) {
		this.swarmDir = dir;
		this.#files = new ViewFilesReader(dir);
		this.#rosterKey = fileKey(join(dir, "members.json"));
		const read = readRoster(dir);
		if (!read) throw new Error(`${dir} holds no readable members.json`);
		this.#roster = read.roster;
		this.#rosterText = read.text;
		this.#directory = boardMembers(this.#roster);
		this.#board = this.#newBoard();
		this.#refresh();
	}

	// -------------------------------------------------------------------------
	// Following the files
	// -------------------------------------------------------------------------

	/** Every read of the version looks at the files first, so a request never answers from a stale board. */
	get version(): number {
		this.#refresh();
		return this.#version;
	}

	/** Whether another process is still running this swarm. */
	get live(): boolean {
		this.#refresh();
		return this.#live;
	}

	/** Changes when this swarm starts or stops running, or its session goes on to another generation. */
	get contextKey(): string {
		this.#refresh();
		return `${this.#live}|${this.#pointerKey}`;
	}

	#refresh(): void {
		let changed = this.#probe();
		// Before the board: a member is in the roster before anything is posted to it.
		if (this.#readRoster()) changed = true;
		if (this.#readBoard()) {
			changed = true;
			this.#readRoster(); // Its brief's number is written right after the brief.
		}
		const key = fileKey(join(this.swarmDir, "metrics.json"));
		if (key !== this.#metricsKey) {
			this.#metricsKey = key;
			this.#metrics = readMetrics(this.swarmDir) ?? this.#metrics;
			changed = true;
		}
		if (changed) this.#version++;
	}

	/** What no single file tells, looked up at most once per poll interval. */
	#probe(): boolean {
		const now = Date.now();
		if (this.#probedAt && now - this.#probedAt < TIMING.uiFilePollMs) return false;
		const first = !this.#probedAt;
		this.#probedAt = now;
		const was = this.#live;
		this.#live = isGenerationLive(this.swarmDir);
		if (this.#live !== was) this.#boardKey = ""; // Whether an unterminated last line counts depends on it.
		const pointer = this.#pointerKey;
		this.#pointerKey = fileKey(join(generationLocation(this.swarmDir).baseDir, "current.json"));
		const rotated = this.#pointerKey !== pointer;
		if (!first && !this.#live && !was) return rotated;
		const activity = new Map<string, number>();
		for (const [name] of rosterMembers(this.#roster)) {
			const path = this.#transcriptPath(name);
			if (!path) continue;
			try {
				activity.set(name, lstatSync(path).mtimeMs);
			} catch {} // Removed since.
		}
		const moved = [...activity].some(([name, at]) => at !== this.#activity.get(name));
		this.#activity = activity;
		return moved || rotated || this.#live !== was;
	}

	#readRoster(): boolean {
		const key = fileKey(join(this.swarmDir, "members.json"));
		if (key === this.#rosterKey) return false;
		this.#rosterKey = key;
		const read = readRoster(this.swarmDir);
		if (!read) return false; // The last good one stays.
		this.#roster = read.roster;
		this.#rosterText = read.text;
		this.#updateDirectory(boardMembers(read.roster));
		return true;
	}

	/** Posts keep the ring sets they were read with, unless the roster now says otherwise about one of them. */
	#updateDirectory(next: BoardMember[]): void {
		const before = new Map(this.#directory.map(m => [m.name, m]));
		const { head } = this.#board;
		const added = next.filter(m => !before.has(m.name));
		const stale = next.some(m => {
			const was = before.get(m.name);
			if (!was) return m.addedSeq < head;
			return m.role !== was.role || m.addedSeq !== was.addedSeq || (m.killedSeq !== was.killedSeq && Math.min(m.killedSeq ?? Infinity, was.killedSeq ?? Infinity) < head);
		});
		this.#directory = next;
		if (stale) {
			const { messages } = this.#board;
			this.#board = this.#newBoard();
			this.#board.load(messages);
		} else for (const m of added) this.#seed(this.#board, m.name);
	}

	#newBoard(): Board {
		const board = new Board({ boardMembers: () => this.#directory });
		for (const m of this.#directory) this.#seed(board, m.name);
		return board;
	}

	#seed(board: Board, name: string): void {
		const channels = record(this.#roster.members[name])?.channels;
		board.seedStoredSet(name, name !== "coordinator" && Array.isArray(channels) ? channels.filter(c => typeof c === "string") : null);
	}

	#readBoard(): boolean {
		const path = join(this.swarmDir, "board.jsonl");
		const key = fileKey(path);
		if (key === this.#boardKey) return false;
		this.#boardKey = key;
		return withFile(path, ({ fd, ino, size }) => {
			let changed = false;
			if (ino !== this.#ino || this.#damage !== undefined || !this.#stillBegins(fd, size)) {
				changed = this.#board.head > 0 || this.#damage !== undefined;
				this.#restart(ino);
			}
			return this.#append(fd, size) || changed;
		}) ?? false;
	}

	/** Whether the file still starts with what was read. Growth is checked at both ends of that only, so that following a long board stays cheap. */
	#stillBegins(fd: number, size: number): boolean {
		const read = this.#read;
		if (size < read) return false;
		if (size === read) return new Bun.CryptoHasher("sha256").update(readRange(fd, 0, read)).digest("hex") === this.#digest.copy().digest("hex");
		return readRange(fd, 0, this.#first.length).equals(this.#first) && readRange(fd, read - this.#last.length, read).equals(this.#last);
	}

	#consume(bytes: Buffer): void {
		this.#read += bytes.length;
		this.#digest.update(bytes);
		this.#first = Buffer.concat([this.#first, bytes.subarray(0, SAMPLE_BYTES - this.#first.length)]);
		this.#last = Buffer.from(Buffer.concat([this.#last, bytes.subarray(-SAMPLE_BYTES)]).subarray(-SAMPLE_BYTES));
	}

	#restart(ino: number): void {
		this.#ino = ino;
		this.#read = 0;
		this.#digest = new Bun.CryptoHasher("sha256");
		this.#first = this.#last = Buffer.alloc(0);
		this.#damage = undefined;
		if (this.#board.head) this.#board = this.#newBoard();
	}

	/** Takes in the complete lines after #read; returns whether that added posts or found damage. */
	#append(fd: number, size: number): boolean {
		if (size - this.#read > LIMITS.journalFile) {
			this.#damage = "board.jsonl is too large to load";
			return true;
		}
		const { head } = this.#board;
		const buf = readRange(fd, this.#read, size);
		let end = buf.lastIndexOf(10) + 1;
		const posts: BoardRecord[] = [];
		for (const line of buf.toString("utf8", 0, end).split("\n")) {
			if (!line) continue;
			const post = parsePost(line, head + posts.length + 1);
			if (!post) {
				this.#damage = `board.jsonl does not continue with post #${head + posts.length + 1}`;
				break;
			}
			posts.push(post);
		}
		// A last line without its newline is still being written, or was cut off by a crash; whole, it counts then.
		if (!this.#live && this.#damage === undefined && end < buf.length) {
			const post = parsePost(buf.toString("utf8", end), head + posts.length + 1);
			if (post) {
				posts.push(post);
				end = buf.length;
			}
		}
		this.#consume(buf.subarray(0, end));
		if (head) for (const post of posts) this.#board.append(post);
		else this.#board.load(posts);
		return posts.length > 0 || this.#damage !== undefined;
	}

	// -------------------------------------------------------------------------
	// SwarmReadModel
	// -------------------------------------------------------------------------

	get sid(): string {
		return this.#roster.id;
	}
	get title(): string {
		return this.#roster.title || this.#metrics?.title || "";
	}
	get mode(): "interactive" | "headless" {
		return this.#metrics?.mode ?? "interactive";
	}
	get head(): number {
		return this.#board.head;
	}

	messages(): readonly BoardMessage[] {
		return this.#board.messages;
	}

	channels(): readonly ChannelRecord[] {
		return this.#board.channels();
	}

	members(): readonly MemberView[] {
		if (this.#members?.version !== this.#version)
			this.#members = { version: this.#version, views: rosterMembers(this.#roster).map(([name, role, rec]) => this.#view(name, role, rec)) };
		return this.#members.views;
	}

	#state(rec: Partial<MemberRecord>, row: Record<string, unknown> | undefined): Pick<MemberView, "state" | "detail"> {
		if (rec.killed === true) return { state: "killed", detail: "killed" };
		const failed = rec.failure ? ` (${str(rec.failure.kind)})` : "";
		if (this.#live) {
			if (rec.pending_delivery || row?.state === "working") return { state: "working", detail: "working" };
			if (row?.state === "stopped") return { state: "stopped", detail: `stopped${failed}` };
			return { state: "waiting", detail: failed ? `failed${failed}` : "idle" };
		}
		if (!failed && this.outcome()?.value.startsWith("complete")) return { state: "waiting", detail: "finished" };
		return { state: "stopped", detail: failed ? `stopped${failed}` : "archived" };
	}

	#view(name: string, role: Role, rec: Partial<MemberRecord>): MemberView {
		const board = this.#board;
		const row = this.#metrics?.members.get(name);
		const posts = board.postsBy(name);
		const last = posts.at(-1);
		const lastPostTs = last === undefined ? undefined : board.messages[last - 1]?.ts;
		const killed = rec.killed === true;
		const wakeMode = rec.wake_mode === "anything" ? "anything" : "mentions";
		const lastReadSeq = num(rec.last_read_seq);
		const floor = Math.max(lastReadSeq, num(rec.wake_floor));
		const addressed = new Set(Array.isArray(rec.addressed_read_seqs) ? rec.addressed_read_seqs.filter(s => num(s) > floor) : []);
		const owed = killed || role === "coordinator" ? 0 : board.wakePendingCount(name, wakeMode, floor, addressed);
		const channels = effectiveChannels(role, board.storedSet(name), name);
		const { stats } = rec;
		const ws = rec.workspace;
		return {
			name,
			role,
			...this.#state(rec, row),
			model: str(rec.model),
			effort: str(rec.effort),
			addedBy: str(rec.added_by),
			channels: channels.includes("*") ? ["all"] : [MAIN, ...channels.filter(c => c !== MAIN)],
			defaultChannel: board.storedSet(name)?.find(c => c !== "*" && c !== MAIN) ?? MAIN,
			workspace: { mode: str(ws?.mode), path: str(ws?.path), branch: ws?.branch, state: ws?.state, reason: ws?.retained_reason, cleanup: ws?.cleanup },
			wakeMode,
			lastReadSeq,
			unread: board.uiUnread(name, role, lastReadSeq, addressed),
			owed,
			owedSeqs: owed ? board.wakePending(name, wakeMode, floor, addressed, LIMITS.listedSeqs).map(p => p.seq) : [],
			posts: posts.length,
			lastPostSeq: last,
			lastPostTs,
			steps: num(stats?.steps ?? row?.steps),
			activity: "",
			activityKind: "",
			failure: rec.failure ? { kind: str(rec.failure.kind), text: str(rec.failure.text) } : undefined,
			tokens: num(stats?.tokens ?? row?.tokens),
			cost: num(stats?.cost ?? row?.cost),
			scoutTokens: num(stats?.scout_tokens ?? row?.scout_tokens),
			scoutCost: num(stats?.scout_cost ?? row?.scout_cost),
			killed,
			conversationId: str(rec.conversation_id),
			sessionFile: str(rec.session_file) || undefined,
			briefSeq: num(rec.brief_seq),
			task: str(rec.task),
			lastEventAt: Math.max(this.#activity.get(name) ?? 0, lastPostTs ?? 0, timeOf(rec.added_at)),
		};
	}

	attention(): readonly AttentionItem[] {
		const out: AttentionItem[] = [];
		for (const m of this.members())
			if (m.failure && !m.killed && m.role !== "coordinator") out.push({ kind: m.failure.kind, member: m.name, text: `${m.name}: last turn failed (${m.failure.kind})`, detail: m.failure.text });
		for (const r of this.#metrics?.retained ?? []) out.push({ kind: "workspace_retained", member: r.name, text: `${r.name}: workspace kept`, detail: r.reason });
		if (this.#damage !== undefined) out.push({ kind: "storage", text: `the board is shown up to #${this.head}`, detail: this.#damage });
		const outcome = this.outcome();
		if (outcome?.value === "incomplete") out.push({ kind: "incomplete", text: `run incomplete: ${outcome.reason}` });
		return out;
	}

	#inferredOutcome(): Outcome | null {
		if (this.#inferred?.version !== this.#version)
			this.#inferred = { version: this.#version, outcome: inferOutcome(this.#board.messages, new Map(this.#directory.map(m => [m.name, m.role]))) };
		return this.#inferred.outcome;
	}

	/** A running session has only the outcome it recorded itself. */
	outcome(): Outcome | null {
		return this.#metrics?.outcome ?? (this.#live ? null : this.#inferredOutcome());
	}

	completion(): string {
		if (this.#inferredOutcome()) return "accepted";
		if (!this.#live) return "stopped without a final [done]";
		const working = this.members().filter(m => isTaskRole(m.role) && m.state === "working");
		if (working.length === 1) return `pending: ${working[0]!.name} is working`;
		return working.length ? `pending: ${working.length} task workers active` : "pending: no [done] yet";
	}

	spend(): { tokens: number; cost: number; ceiling: number | null; unknown?: string } {
		return spendOf(this.#roster, this.#metrics);
	}

	files(): ViewFiles {
		return this.#files.read();
	}

	/** Checked on every use: the file is inside this swarm, or is its own session's, and is no link. */
	#transcriptPath(name: string): string | undefined {
		const rec = record(this.#roster.members[name]);
		if (rec?.role === "coordinator") return coordinatorSessionFile(this.swarmDir, this.sid);
		const file = basename(str(rec?.session_file));
		return file ? resolveRegularFileInside(this.swarmDir, "sessions", file) : undefined;
	}

	transcript(name: string): TranscriptSource | undefined {
		const path = this.#transcriptPath(name);
		if (!path) return undefined;
		let source = this.#transcripts.get(path);
		if (!source) this.#transcripts.set(path, (source = new FileTranscript(path)));
		return source;
	}

	/** The files are polled only while someone listens. */
	onChange(cb: () => void): () => void {
		const listener = (): void => cb(); // One subscription per call, even for the same function.
		this.#listeners.add(listener);
		if (!this.#timer) {
			this.#announced = this.#changeKey();
			this.#timer = setInterval(() => this.#poll(), TIMING.uiFilePollMs);
			this.#timer.unref();
		}
		return () => {
			this.#listeners.delete(listener);
			if (!this.#listeners.size) this.dispose();
		};
	}

	/** Stops the polling and forgets who listened. */
	dispose(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.#listeners.clear();
	}

	#changeKey(): string {
		return `${this.version}|${this.#files.read().key}`;
	}

	#poll(): void {
		const key = this.#changeKey();
		if (key === this.#announced) return;
		this.#announced = key;
		for (const cb of this.#listeners) cb();
	}

	/** Nothing here can be revived, so nothing waits to be. */
	restored(): null {
		return null;
	}

	stalled(): boolean {
		return false;
	}

	coordinatorCursor(): number {
		return num(record(this.#roster.members.coordinator)?.last_read_seq);
	}

	rawRoster(): string {
		return this.#rosterText;
	}

	addressees(msg: BoardMessage): { mentions: string[]; all: boolean; channels: string[] } {
		return this.#board.addressees(msg, this.#directory.map(m => m.name).filter(n => n !== msg.agent));
	}
}
