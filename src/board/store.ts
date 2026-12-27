// Swarm directory, synchronous journal and roster checkpoints (§5.3). PURE: node builtins only.
//
// All writes are synchronous on the JS thread: a post is appended with writeSync before it is
// visible; the roster is written to a unique temp file, fsynced and renamed. Nothing is ever
// appended after a failed write: the journal is truncated back to the committed size, and if
// that cannot be confirmed the board becomes read-only for the rest of the session.

import {
	closeSync,
	copyFileSync,
	existsSync,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isScoutEffort, LIMITS } from "../env.ts";
import { acquireLease, type Lease, LeaseError } from "./lock.ts";
import type { BoardRecord, RosterFile } from "./types.ts";

export class StorageError extends Error {}
export class CorruptBoardError extends Error {}

export type WriteFn = (fd: number, buf: Uint8Array, offset: number, length: number, position: number) => number;

export interface StoreOptions {
	/** Test seam: replaces writeSync for the journal. */
	write?: WriteFn;
	/** Base swarm directory holding `current.json` (when `dir` is a nested generation `swarms/<N>`). */
	baseDir?: string;
	/** Skip acquiring `baseDir`'s lease during open (used when the caller already holds it for rotation handoff). */
	skipBaseLease?: boolean;
}

export interface LoadResult {
	records: BoardRecord[];
	roster: RosterFile | null;
	/** Human-readable notes about repairs made while loading (torn tail cut, newline restored). */
	repairs: string[];
}

const LEASE_FILES = /^(?:owner\.lock|owner\.json(?:\.\d+\.\d+\.tmp)?)$/;
/** What a crash of this session can leave behind before members.json is first written. */
const OWN_PRE_ROSTER_FILES = /^(?:board\.jsonl(?:\.corrupt-\d+)?|members\.json\.\d+\.\d+\.tmp)$/;
/** Uncommitted current.json atomic-write residue left if a prior attempt crashed before rename. */
const POINTER_TMP_FILES = /^current\.json\.\d+\.\d+\.tmp$/;

function foreignEntries(dir: string): string[] {
	return readdirSync(dir).filter(n => !LEASE_FILES.test(n));
}

function notOurs(dir: string): LeaseError {
	return new LeaseError(`${dir} is not empty and holds no swarm of this session; use an empty directory`);
}

/** Reads at most `max + 1` bytes of a file; `tooLarge` when it holds more than `max`. */
export function readBounded(path: string, max: number): { buf: Buffer; tooLarge: boolean } {
	const fd = openSync(path, "r");
	try {
		const cap = max + 1;
		const chunks: Buffer[] = [];
		let total = 0;
		while (total < cap) {
			const chunk = Buffer.allocUnsafe(Math.min(1 << 20, cap - total));
			const n = readSync(fd, chunk, 0, chunk.length, null);
			if (n <= 0) break;
			chunks.push(chunk.subarray(0, n));
			total += n;
		}
		const buf = Buffer.concat(chunks, total);
		return total > max ? { buf: buf.subarray(0, max), tooLarge: true } : { buf, tooLarge: false };
	} finally {
		closeSync(fd);
	}
}

export interface ArchivedSwarmRecord {
	generation: number;
	/** Relative path under the session's base swarm directory ("." for generation 1, "swarms/2", ...). */
	rel: string;
	title: string;
	head: number;
	archived_at: string;
}

export interface SwarmCurrentPointer {
	version: 1;
	session_id: string;
	generation: number;
	/** Strictly relative child path under baseDir (`swarms/<N>`). */
	active: string;
	archived: ArchivedSwarmRecord[];
}

export interface SwarmDirChoice {
	dir: string;
	/** Root swarm directory holding `current.json` and `swarms/<N>` (undefined for ephemeral swarms). */
	baseDir: string | undefined;
	generation: number;
	ephemeral: boolean;
}

const CURRENT_POINTER_FILE = "current.json";
const ACTIVE_REL_RE = /^swarms\/[1-9]\d*$/;

function isValidArchivedRecord(v: unknown): v is ArchivedSwarmRecord {
	if (!v || typeof v !== "object" || Array.isArray(v)) return false;
	const r = v as Partial<ArchivedSwarmRecord>;
	return (
		typeof r.generation === "number" &&
		Number.isSafeInteger(r.generation) &&
		r.generation >= 1 &&
		typeof r.rel === "string" &&
		(r.rel === "." || ACTIVE_REL_RE.test(r.rel)) &&
		typeof r.title === "string" &&
		typeof r.head === "number" &&
		Number.isSafeInteger(r.head) &&
		r.head >= 0 &&
		typeof r.archived_at === "string" &&
		r.archived_at.length > 0
	);
}

function assertNoSymlinkPathInsideBase(baseReal: string, rel: string, createMissing: boolean): string {
	const parts = rel.split("/").filter(Boolean);
	let cur = baseReal;
	for (const part of parts) {
		cur = join(cur, part);
		if (existsSync(cur)) {
			const st = lstatSync(cur);
			if (st.isSymbolicLink() || !st.isDirectory()) {
				throw new CorruptBoardError(`swarm active path "${rel}" must be a regular directory inside ${baseReal}`);
			}
		} else if (createMissing) {
			mkdirSync(cur, { mode: 0o700 });
		} else {
			return cur;
		}
	}
	const resolved = realpathSync(cur);
	const checkRel = relative(baseReal, resolved);
	if (!checkRel || checkRel.startsWith("..") || isAbsolute(checkRel)) {
		throw new CorruptBoardError(`swarm active path "${rel}" escapes base directory ${baseReal}`);
	}
	return resolved;
}

/**
 * Resolves a validated generation path inside `baseReal`, allowing `"."` (archived generation 1)
 * as well as `swarms/<N>` while rejecting symlinks and path escapes.
 */
export function resolveGenerationDirInsideBase(baseReal: string, rel: string): string {
	if (rel === ".") return baseReal;
	return assertNoSymlinkPathInsideBase(baseReal, rel, false);
}

/** Reads `<baseDir>/current.json` when present; returns null if absent. Throws CorruptBoardError/LeaseError if invalid. */
export function readCurrentPointer(baseDir: string, sid?: string): SwarmCurrentPointer | null {
	const pointerPath = join(baseDir, CURRENT_POINTER_FILE);
	if (!existsSync(pointerPath)) return null;
	let parsed: Partial<SwarmCurrentPointer>;
	try {
		const st = lstatSync(pointerPath);
		if (st.isSymbolicLink() || !st.isFile()) throw new CorruptBoardError("current.json must be a regular file");
		const { buf, tooLarge } = readBounded(pointerPath, 1024 * 1024);
		if (tooLarge) throw new CorruptBoardError("current.json is too large");
		parsed = JSON.parse(buf.toString("utf8")) as Partial<SwarmCurrentPointer>;
	} catch (err) {
		if (err instanceof CorruptBoardError) throw err;
		throw new CorruptBoardError(`current.json does not parse: ${(err as Error).message}`);
	}
	if (
		!parsed ||
		typeof parsed !== "object" ||
		Array.isArray(parsed) ||
		parsed.version !== 1 ||
		typeof parsed.session_id !== "string" ||
		!parsed.session_id ||
		typeof parsed.generation !== "number" ||
		!Number.isSafeInteger(parsed.generation) ||
		parsed.generation < 2 ||
		typeof parsed.active !== "string" ||
		!ACTIVE_REL_RE.test(parsed.active) ||
		parsed.active !== `swarms/${parsed.generation}` ||
		!Array.isArray(parsed.archived) ||
		!parsed.archived.every(isValidArchivedRecord)
	) {
		throw new CorruptBoardError("current.json is not a valid version 1 swarm pointer");
	}
	if (sid && parsed.session_id !== sid) {
		throw new LeaseError(`${baseDir} holds the swarm of session ${parsed.session_id}; use an empty directory`);
	}
	return parsed as SwarmCurrentPointer;
}

/** Peeks the active swarm dir under `baseDir` without creating any directory (used at session_start). */
export function peekActiveSwarmDir(baseDir: string, sid?: string): { dir: string; generation: number } {
	if (!existsSync(baseDir)) return { dir: baseDir, generation: 1 };
	const baseReal = realpathSync(baseDir);
	const ptr = readCurrentPointer(baseReal, sid);
	if (!ptr) return { dir: baseReal, generation: 1 };
	const dir = assertNoSymlinkPathInsideBase(baseReal, ptr.active, false);
	return { dir, generation: ptr.generation };
}

/** §5.1: OMP_SWARM_DIR, else <artifacts>/swarm for persisted sessions, else a private mkdtemp dir. */
export function resolveSwarmDir(
	envDir: string | undefined,
	artifactsDir: string | null | undefined,
	sid?: string,
): SwarmDirChoice {
	const rawBase = envDir ?? (artifactsDir ? join(artifactsDir, "swarm") : undefined);
	if (rawBase) {
		mkdirSync(rawBase, { recursive: true, mode: 0o700 });
		const baseDir = realpathSync(rawBase);
		const ptr = readCurrentPointer(baseDir, sid);
		if (ptr) {
			const dir = assertNoSymlinkPathInsideBase(baseDir, ptr.active, true);
			return { dir, baseDir, generation: ptr.generation, ephemeral: false };
		}
		return { dir: baseDir, baseDir, generation: 1, ephemeral: false };
	}
	const dir = mkdtempSync(join(tmpdir(), "omp-agy-swarm-"));
	return { dir: realpathSync(dir), baseDir: undefined, generation: 1, ephemeral: true };
}

export interface PreparedRotation {
	baseReal: string;
	dir: string;
	generation: number;
	pointer: SwarmCurrentPointer;
}

/**
 * Allocates an empty next-generation directory under `baseDir/swarms/<N>` without yet publishing
 * `current.json`. Call `commitCurrentPointer` only after the new generation is leased and its
 * initial roster is durable on disk.
 */
export function prepareRotationDir(
	baseDir: string,
	sid: string,
	previous: { generation: number; title: string; head: number },
): PreparedRotation {
	mkdirSync(baseDir, { recursive: true, mode: 0o700 });
	const baseReal = realpathSync(baseDir);
	const prev = readCurrentPointer(baseReal, sid);
	const prevGen = prev?.generation ?? previous.generation;
	const prevRel = prev?.active ?? ".";
	const archived: ArchivedSwarmRecord[] = [
		...(prev?.archived ?? []),
		{
			generation: prevGen,
			rel: prevRel,
			title: previous.title,
			head: previous.head,
			archived_at: new Date().toISOString(),
		},
	];
	const swarmsRoot = join(baseReal, "swarms");
	if (existsSync(swarmsRoot)) {
		const st = lstatSync(swarmsRoot);
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new CorruptBoardError(`swarms directory under ${baseReal} must be a regular directory`);
		}
	} else {
		mkdirSync(swarmsRoot, { mode: 0o700 });
	}
	let nextGen = Math.max(prevGen + 1, 2);
	let rel = `swarms/${nextGen}`;
	let nextDir = resolve(baseReal, rel);
	while (existsSync(nextDir)) {
		nextGen++;
		rel = `swarms/${nextGen}`;
		nextDir = resolve(baseReal, rel);
	}
	const dir = assertNoSymlinkPathInsideBase(baseReal, rel, true);
	const pointer: SwarmCurrentPointer = {
		version: 1,
		session_id: sid,
		generation: nextGen,
		active: rel,
		archived,
	};
	return { baseReal, dir, generation: nextGen, pointer };
}

/**
 * Allocates an initial generation `>= 2` directory under `baseDir/swarms/<N>` (used when a
 * rolled-over session continues monotonic generation numbering from `parentSession` ancestors)
 * without publishing `current.json` until the new generation's roster is durable on disk.
 */
export function prepareInitialGenerationDir(baseReal: string, sid: string, startGen: number): PreparedRotation {
	const entries = foreignEntries(baseReal);
	const foreign = entries.filter(n => n !== "swarms" && !POINTER_TMP_FILES.test(n));
	if (foreign.length > 0) throw notOurs(baseReal);
	for (const name of entries) {
		if (!POINTER_TMP_FILES.test(name)) continue;
		const tmpPath = join(baseReal, name);
		const st = lstatSync(tmpPath);
		if (st.isSymbolicLink() || !st.isFile()) throw notOurs(baseReal);
		unlinkSync(tmpPath);
	}
	const swarmsRoot = join(baseReal, "swarms");
	if (existsSync(swarmsRoot)) {
		const st = lstatSync(swarmsRoot);
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new CorruptBoardError(`swarms directory under ${baseReal} must be a regular directory`);
		}
	} else {
		mkdirSync(swarmsRoot, { mode: 0o700 });
	}
	let gen = Math.max(Math.trunc(startGen), 2);
	let rel = `swarms/${gen}`;
	let nextDir = resolve(baseReal, rel);
	while (existsSync(nextDir)) {
		gen++;
		rel = `swarms/${gen}`;
		nextDir = resolve(baseReal, rel);
	}
	const dir = assertNoSymlinkPathInsideBase(baseReal, rel, true);
	const pointer: SwarmCurrentPointer = {
		version: 1,
		session_id: sid,
		generation: gen,
		active: rel,
		archived: [],
	};
	return { baseReal, dir, generation: gen, pointer };
}

/** Atomically publishes `<baseReal>/current.json` via unique temp file, fsync, and rename. */
export function commitCurrentPointer(prepared: PreparedRotation): void {
	const tmp = join(prepared.baseReal, `${CURRENT_POINTER_FILE}.${process.pid}.${++tmpCounter}.tmp`);
	const fd = openSync(tmp, "w", 0o600);
	try {
		const bytes = Buffer.from(`${JSON.stringify(prepared.pointer, null, 1)}\n`, "utf8");
		let off = 0;
		while (off < bytes.length) {
			const n = writeSync(fd, bytes, off, bytes.length - off);
			if (!(n > 0)) throw new StorageError("short write to current.json");
			off += n;
		}
		fsyncSync(fd);
	} catch (err) {
		closeSync(fd);
		try {
			unlinkSync(tmp);
		} catch {}
		throw err;
	}
	closeSync(fd);
	renameSync(tmp, join(prepared.baseReal, CURRENT_POINTER_FILE));
}

/** Convenience wrapper: allocates and publishes the next generation directory. */
export function rotateSwarmDir(
	baseDir: string,
	sid: string,
	previous: { generation: number; title: string; head: number },
): { dir: string; generation: number; pointer: SwarmCurrentPointer } {
	const prepared = prepareRotationDir(baseDir, sid, previous);
	commitCurrentPointer(prepared);
	return { dir: prepared.dir, generation: prepared.generation, pointer: prepared.pointer };
}
/** Whether a directory holds an existing roster (cheap check used at session_start). */
export function hasRoster(dir: string): boolean {
	return existsSync(join(dir, "members.json"));
}
export function parseRosterFile(text: string): RosterFile {
	const v = JSON.parse(text) as Partial<RosterFile>;
	if (!v || typeof v !== "object" || v.version !== 1 || typeof v.id !== "string" || !v.members || typeof v.members !== "object")
		throw new CorruptBoardError("members.json is not a version 1 roster");
	const model = typeof v.scout?.model === "string" ? v.scout.model.trim() : "";
	const effort = typeof v.scout?.effort === "string" && isScoutEffort(v.scout.effort) ? v.scout.effort : undefined;
	return {
		version: 1,
		id: v.id,
		title: typeof v.title === "string" ? v.title : "",
		created_at: typeof v.created_at === "string" ? v.created_at : new Date().toISOString(),
		board_head: Number(v.board_head) || 0,
		channels: Array.isArray(v.channels) ? v.channels : [],
		...(model || effort ? { scout: { model: model || undefined, effort } } : {}),
		...(typeof v.spend_unknown === "string" && v.spend_unknown ? { spend_unknown: v.spend_unknown } : {}),
		members: v.members,
	};
}

export function validRecord(v: unknown, seq: number): v is BoardRecord {
	if (!v || typeof v !== "object") return false;
	const r = v as Partial<BoardRecord>;
	return r.seq === seq && typeof r.agent === "string" && typeof r.text === "string" && typeof r.time === "string";
}

let tmpCounter = 0;

export class SwarmStore {
	readonly dir: string;
	readonly lease: Lease;
	#baseLease: Lease | undefined;
	#leaseDetached = false;
	readonly #write: WriteFn;
	#fd = -1;
	#committed = 0;
	#readOnly: string | null = null;
	#closed = false;

	private constructor(dir: string, lease: Lease, baseLease: Lease | undefined, opts: StoreOptions) {
		this.dir = dir;
		this.lease = lease;
		this.#baseLease = baseLease;
		this.#write = opts.write ?? ((fd, buf, off, len, pos) => writeSync(fd, buf, off, len, pos));
	}

	/**
	 * Takes the exclusive lease on `dir` (and on `opts.baseDir` when `dir` is a nested generation
	 * and `!opts.skipBaseLease`), checks that the directory is ours, and loads what it holds.
	 * Throws LeaseError or CorruptBoardError; in both cases all newly acquired leases are released.
	 */
	static open(dir: string, sid: string, opts: StoreOptions = {}): { store: SwarmStore; loaded: LoadResult } {
		const rosterPath = join(dir, "members.json");
		// A directory with user files and no swarm is refused before even the lock file is created.
		if (existsSync(dir) && !existsSync(rosterPath) && !existsSync(join(dir, "owner.lock")) && foreignEntries(dir).length > 0) throw notOurs(dir);
		let baseLease: Lease | undefined;
		if (opts.baseDir && !opts.skipBaseLease) {
			const baseReal = existsSync(opts.baseDir) ? realpathSync(opts.baseDir) : opts.baseDir;
			const dirReal = existsSync(dir) ? realpathSync(dir) : dir;
			if (baseReal !== dirReal) {
				baseLease = acquireLease(baseReal, sid);
			}
		}
		let lease: Lease;
		try {
			lease = acquireLease(dir, sid);
		} catch (err) {
			baseLease?.release();
			throw err;
		}
		try {
			let roster: RosterFile | null = null;
			if (existsSync(rosterPath)) {
				const { buf, tooLarge } = readBounded(rosterPath, LIMITS.rosterFile);
				if (tooLarge) throw new CorruptBoardError("members.json is too large");
				try {
					roster = parseRosterFile(buf.toString("utf8"));
				} catch (err) {
					if (err instanceof CorruptBoardError) throw err;
					throw new CorruptBoardError(`members.json does not parse: ${(err as Error).message}`);
				}
				if (roster.id !== sid)
					throw new LeaseError(`${dir} holds the swarm of session ${roster.id}; use an empty directory`);
			} else {
				// No roster: only an empty directory, or what this session's own interrupted first
				// open left (owner.json names it, and nothing but its journal and temp files exist).
				const foreign = foreignEntries(dir);
				const ownLeftovers = lease.previous?.session_id === sid && foreign.every(n => OWN_PRE_ROSTER_FILES.test(n));
				if (foreign.length > 0 && !ownLeftovers) throw notOurs(dir);
			}
			const store = new SwarmStore(dir, lease, baseLease, opts);
			const loaded = store.#loadJournal(roster);
			lease.commitOwner();
			baseLease?.commitOwner();
			return { store, loaded };
		} catch (err) {
			lease.release();
			baseLease?.release();
			throw err;
		}
	}

	/** Transfers base-directory lease ownership to a successor generation store without ever releasing the flock. */
	detachBaseLease(): Lease {
		if (this.#baseLease) {
			const l = this.#baseLease;
			this.#baseLease = undefined;
			return l;
		}
		this.#leaseDetached = true;
		return this.lease;
	}

	/** Adopts an already-held base-directory lease during zero-gap swarm rotation. */
	adoptBaseLease(lease: Lease): void {
		if (this.#closed) {
			lease.release();
			return;
		}
		if (this.#baseLease && this.#baseLease !== lease) this.#baseLease.release();
		this.#baseLease = lease;
	}

	#loadJournal(roster: RosterFile | null): LoadResult {
		const path = join(this.dir, "board.jsonl");
		const repairs: string[] = [];
		const records: BoardRecord[] = [];
		if (existsSync(path)) {
			const { buf, tooLarge } = readBounded(path, LIMITS.journalFile);
			if (tooLarge) throw new CorruptBoardError("board.jsonl is too large to load");
			const text = buf.toString("utf8");
			const lines = text.split("\n");
			const endsWithNewline = text.length === 0 || text.endsWith("\n");
			const tail = lines.pop() ?? "";
			for (let i = 0; i < lines.length; i++) {
				let v: unknown;
				try {
					v = JSON.parse(lines[i] ?? "");
				} catch {
					throw new CorruptBoardError(`board.jsonl line ${i + 1} does not parse`);
				}
				if (!validRecord(v, i + 1)) throw new CorruptBoardError(`board.jsonl line ${i + 1} is not post #${i + 1}`);
				records.push(v);
			}
			let keepBytes = Buffer.byteLength(text, "utf8");
			let needNewline = false;
			if (!endsWithNewline) {
				let v: unknown;
				let ok = false;
				try {
					v = JSON.parse(tail);
					ok = validRecord(v, records.length + 1);
				} catch {}
				if (ok) {
					records.push(v as BoardRecord);
					needNewline = true;
					repairs.push(`restored the missing newline after post #${records.length}`);
				} else {
					const copy = join(this.dir, `board.jsonl.corrupt-${Date.now()}`);
					copyFileSync(path, copy);
					keepBytes -= Buffer.byteLength(tail, "utf8");
					repairs.push(`cut a torn last line (copy in ${copy})`);
				}
			}
			this.#fd = openSync(path, "r+", 0o600);
			if (fstatSync(this.#fd).size !== keepBytes) ftruncateSync(this.#fd, keepBytes);
			this.#committed = keepBytes;
			if (needNewline) this.#writeAt(Buffer.from("\n"));
		} else {
			this.#fd = openSync(path, "wx+", 0o600);
			this.#committed = 0;
		}
		return { records, roster, repairs };
	}

	get readOnly(): string | null {
		return this.#readOnly;
	}

	/** Writes `bytes` at the committed end; advances the committed size only when all landed. */
	#writeAt(bytes: Buffer): void {
		const start = this.#committed;
		let off = 0;
		while (off < bytes.length) {
			const n = this.#write(this.#fd, bytes, off, bytes.length - off, start + off);
			if (!(n > 0)) throw new Error("short write");
			off += n;
		}
		this.#committed = start + bytes.length;
	}

	/** Appends one record durably (page cache) before the caller makes it visible. */
	appendRecord(record: BoardRecord): void {
		if (this.#closed) throw new StorageError("the board is closed");
		if (this.#readOnly) throw new StorageError(`the board is read-only: ${this.#readOnly}`);
		try {
			const size = fstatSync(this.#fd).size;
			if (size !== this.#committed) {
				ftruncateSync(this.#fd, this.#committed);
				if (fstatSync(this.#fd).size !== this.#committed) throw new Error("size mismatch");
			}
		} catch (err) {
			this.#readOnly = `cannot confirm the journal size: ${(err as Error).message}`;
			throw new StorageError(this.#readOnly);
		}
		const bytes = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
		const before = this.#committed;
		try {
			this.#writeAt(bytes);
		} catch (err) {
			this.#committed = before;
			try {
				ftruncateSync(this.#fd, before);
			} catch {
				this.#readOnly = "a failed write could not be truncated";
			}
			throw new StorageError((err as Error).message);
		}
	}

	/** fsyncs the journal (structural checkpoints and shutdown). */
	syncJournal(): void {
		if (this.#fd >= 0 && !this.#closed) {
			try {
				fsyncSync(this.#fd);
			} catch {}
		}
	}

	/**
	 * Writes members.json atomically: unique temp file, fsync, rename. A structural checkpoint
	 * fsyncs the journal first, so a published board_head never runs ahead of the durable journal.
	 */
	writeRoster(roster: RosterFile, structural: boolean): void {
		if (this.#closed) return;
		const tmp = join(this.dir, `members.json.${process.pid}.${++tmpCounter}.tmp`);
		const fd = openSync(tmp, "w", 0o600);
		try {
			const bytes = Buffer.from(`${JSON.stringify(roster, null, 1)}\n`, "utf8");
			let off = 0;
			while (off < bytes.length) {
				const n = writeSync(fd, bytes, off, bytes.length - off);
				if (!(n > 0)) throw new StorageError("short write to members.json");
				off += n;
			}
			fsyncSync(fd);
		} catch (err) {
			closeSync(fd);
			try {
				unlinkSync(tmp);
			} catch {}
			throw err;
		}
		closeSync(fd);
		if (structural) this.syncJournal();
		renameSync(tmp, join(this.dir, "members.json"));
	}

	close(): void {
		if (this.#closed) return;
		this.syncJournal();
		this.#closed = true;
		try {
			closeSync(this.#fd);
		} catch {}
		if (!this.#leaseDetached) this.lease.release();
		this.#baseLease?.release();
		this.#baseLease = undefined;
	}
}
