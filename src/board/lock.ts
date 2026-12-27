// Exclusive single-writer lease on a swarm directory (SW-05).
//
// The lock is a lifetime OS-exclusive `flock(LOCK_EX | LOCK_NB)` on `owner.lock`, a stable file
// that is never unlinked or replaced, so its inode never changes. The kernel releases the lock
// when the owning process dies, so a crashed owner needs no stale-lease takeover protocol, and
// two processes racing for one directory can never both win. `owner.json` is metadata only
// (who holds the lock, for messages); it never decides ownership.
//
// If the lock cannot be established at all (no flock on this platform), acquisition fails
// closed: the session has no swarm. PURE: node builtins and bun:ffi only.

import { dlopen, FFIType } from "bun:ffi";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

type FlockFn = (fd: number, op: number) => number;
let flockFn: FlockFn | null | undefined;

function loadFlock(): FlockFn | null {
	if (flockFn !== undefined) return flockFn;
	const candidates =
		process.platform === "darwin" ? ["libc.dylib", "/usr/lib/libSystem.B.dylib"] : ["libc.so.6", "libc.so"];
	for (const lib of candidates) {
		try {
			const handle = dlopen(lib, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
			const fn = handle.symbols.flock as unknown as FlockFn;
			flockFn = (fd, op) => Number(fn(fd, op));
			return flockFn;
		} catch {}
	}
	flockFn = null;
	return null;
}

export class LeaseError extends Error {}

export interface OwnerInfo {
	session_id: string;
	pid: number;
	host: string;
	acquired_at: string;
}

export interface Lease {
	readonly dir: string;
	readonly fd: number;
	/** What owner.json said when this lease was taken (metadata only). */
	readonly previous: OwnerInfo | null;
	/**
	 * Records this session in owner.json. Called by the store only after it has validated the
	 * directory, so a refused open never touches owner.json.
	 */
	commitOwner(): void;
	release(): void;
}

export interface SharedLease {
	readonly dir: string;
	readonly fd: number;
	release(): void;
}
export interface SharedLeaseError {
	error: string;
	reason: "locked" | "missing" | "invalid" | "unavailable";
	owner: OwnerInfo | null;
}

/** owner.json is a few hundred bytes; anything past 4 KB is not ours and is ignored (bounded read). */
function readOwner(dir: string): OwnerInfo | null {
	let fd: number | undefined;
	try {
		fd = openSync(join(dir, "owner.json"), "r");
		const buf = Buffer.allocUnsafe(4097);
		const n = readSync(fd, buf, 0, buf.length, 0);
		if (n > 4096) return null;
		const v = JSON.parse(buf.subarray(0, n).toString("utf8")) as Partial<OwnerInfo>;
		if (typeof v.session_id === "string" && typeof v.pid === "number") return v as OwnerInfo;
	} catch {
		// absent or unreadable: no owner metadata
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
	return null;
}

let tmpCounter = 0;

const PROBE_RETRIES = 5;
const PROBE_RETRY_MS = 2;

/**
 * Takes the exclusive lease on `dir` for session `sid`. Throws `LeaseError` when another live
 * process holds it or the lock cannot be established. Does not inspect the directory's
 * contents and writes nothing but the lock file; the store validates the directory under the
 * lease and then calls `commitOwner()`.
 */
export function acquireLease(dir: string, sid: string): Lease {
	const flock = loadFlock();
	if (!flock) throw new LeaseError(`cannot take an exclusive lock on ${dir}: flock is unavailable on this platform`);
	let fd: number;
	try {
		fd = openSync(join(dir, "owner.lock"), "a", 0o600);
	} catch (err) {
		throw new LeaseError(`cannot open ${join(dir, "owner.lock")}: ${(err as Error).message}`);
	}
	let won = flock(fd, LOCK_EX | LOCK_NB) === 0;
	// Where isLeaseHeld has to ask with a shared lock, it is gone again within moments.
	for (let retry = 0; !won && retry < PROBE_RETRIES; retry++) {
		Bun.sleepSync(PROBE_RETRY_MS);
		won = flock(fd, LOCK_EX | LOCK_NB) === 0;
	}
	if (!won) {
		closeSync(fd);
		const o = readOwner(dir);
		throw new LeaseError(
			o
				? `swarm directory ${dir} is in use by pid ${o.pid} (session ${o.session_id})`
				: `swarm directory ${dir} is in use by another process`,
		);
	}
	const previous = readOwner(dir);
	let released = false;
	return {
		dir,
		fd,
		previous,
		commitOwner() {
			if (released) return;
			const info: OwnerInfo = { session_id: sid, pid: process.pid, host: hostname(), acquired_at: new Date().toISOString() };
			const tmp = join(dir, `owner.json.${process.pid}.${++tmpCounter}.tmp`);
			try {
				writeFileSync(tmp, `${JSON.stringify(info)}\n`, { mode: 0o600 });
				renameSync(tmp, join(dir, "owner.json"));
			} catch {
				// owner.json is metadata only; the flock is the lease.
				try {
					unlinkSync(tmp);
				} catch {}
			}
		},
		release() {
			if (released) return;
			released = true;
			try {
				flock(fd, LOCK_UN);
			} catch {}
			try {
				closeSync(fd);
			} catch {}
		},
	};
}

/** Who `owner.json` says holds the lease (metadata, for messages and tests). */
export function leaseOwner(dir: string): OwnerInfo | null {
	return readOwner(dir);
}

/** Filesystems whose flocks /proc/locks lists under the device mountinfo names and the inode stat reports. */
const LISTED_FILESYSTEMS: ReadonlySet<string> = new Set(["btrfs", "ext2", "ext3", "ext4", "xfs", "tmpfs", "f2fs", "bcachefs"]);
/** The kernel's fixed name for the first PID namespace. Any other one is not shown the locks held outside of it. */
const FIRST_PID_NAMESPACE = "pid:[4026531836]";
/** One read of a /proc list is at most a page; a longer list can shift between two of them. */
const PROC_PAGE = 4096;

/**
 * Whether anyone holds an exclusive flock on the open file, from Linux's own list of locks and so
 * without taking one. Undefined where that list cannot tell.
 */
function listedExclusiveLock(fd: number): boolean | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		const mount = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
		const line = readFileSync("/proc/self/mountinfo", "utf8").split("\n").find(l => l.startsWith(`${mount} `));
		// `id parent major:minor root target options [tags] - type source options`
		const device = /^\d+ \d+ (\d+):(\d+) .*? - (\S+) /.exec(line ?? "");
		if (!device || !LISTED_FILESYSTEMS.has(device[3]!)) return undefined;
		const hex = (n: string): string => Number(n).toString(16).padStart(2, "0");
		const file = `${hex(device[1]!)}:${hex(device[2]!)}:${fstatSync(fd, { bigint: true }).ino}`;
		for (let look = 0; look < 2; look++) {
			const locks = readFileSync("/proc/locks", "utf8");
			// `1: FLOCK  ADVISORY  WRITE 4242 00:25:991 0 EOF`; a waiter's line has `->` before FLOCK.
			for (const lock of locks.split("\n")) {
				const [, kind, , access, , target] = lock.trim().split(/\s+/);
				if (kind === "FLOCK" && access === "WRITE" && target === file) return true;
			}
			if (locks.length < PROC_PAGE) break;
		}
		return readlinkSync("/proc/self/ns/pid") === FIRST_PID_NAMESPACE ? false : undefined;
	} catch {
		return undefined;
	}
}

/** Whether `isLeaseHeld(dir)` can inspect an unlocked `owner.lock` via `/proc/locks` without taking a lock. */
export function canProbeLocksWithoutLocking(dir: string): boolean {
	if (process.platform !== "linux") return false;
	const lockPath = join(dir, "owner.lock");
	let fd: number;
	try {
		const st = lstatSync(lockPath);
		if (st.isSymbolicLink() || !st.isFile()) return false;
		fd = openSync(lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	} catch {
		return false;
	}
	try {
		return listedExclusiveLock(fd) !== undefined;
	} finally {
		try {
			closeSync(fd);
		} catch {}
	}
}

/**
 * Read-only check whether a live process currently holds the exclusive flock on `dir`. On Linux it
 * reads the kernel's list of locks and takes none; where that cannot tell, it tries a shared lock
 * for a moment, which `acquireLease` waits out. Never creates `owner.lock`. Reports `missingLock: true` when `owner.lock` is absent so callers
 * do not advertise an unlockable archive as forkable. Fails closed (`held: true`) if `owner.lock`
 * is a symlink/unreadable or flock is unavailable while `owner.lock` exists.
 */
export function isLeaseHeld(dir: string): { held: boolean; owner: OwnerInfo | null; missingLock: boolean } {
	const lockPath = join(dir, "owner.lock");
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(lockPath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { held: false, owner: null, missingLock: true };
		return { held: true, owner: readOwner(dir), missingLock: false };
	}
	if (st.isSymbolicLink() || !st.isFile()) return { held: true, owner: null, missingLock: false };
	let fd: number;
	try {
		fd = openSync(lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	} catch {
		return { held: true, owner: readOwner(dir), missingLock: false };
	}
	try {
		const listed = listedExclusiveLock(fd);
		if (listed !== undefined) return { held: listed, owner: listed ? readOwner(dir) : null, missingLock: false };
		const flock = loadFlock();
		if (!flock) return { held: true, owner: readOwner(dir), missingLock: false };
		if (flock(fd, LOCK_SH | LOCK_NB) !== 0) {
			return { held: true, owner: readOwner(dir), missingLock: false };
		}
		try {
			flock(fd, LOCK_UN);
		} catch {}
		return { held: false, owner: null, missingLock: false };
	} finally {
		try {
			closeSync(fd);
		} catch {}
	}
}

/**
 * Acquires a fail-closed, strictly read-only shared OS flock (`LOCK_SH | LOCK_NB`) on an existing
 * `<dir>/owner.lock` and holds it until `release()`. NEVER creates `owner.lock` (`O_CREAT` is not
 * used): a missing, symlinked, or non-regular lock file fails explicitly without modifying `dir`.
 * Blocks concurrent `acquireLease` (`LOCK_EX`) calls while held.
 */
export function acquireSharedLease(dir: string): SharedLease | SharedLeaseError {
	const flock = loadFlock();
	if (!flock) {
		return {
			error: `cannot take a shared lock on ${dir}: flock is unavailable on this platform`,
			reason: "unavailable",
			owner: readOwner(dir),
		};
	}
	const lockPath = join(dir, "owner.lock");
	const noFollow = constants.O_NOFOLLOW ?? 0;
	try {
		const st = lstatSync(lockPath);
		if (st.isSymbolicLink() || !st.isFile()) {
			return {
				error: `cannot take a shared lock on ${dir}: owner.lock must be a regular file`,
				reason: "invalid",
				owner: null,
			};
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return {
				error: `cannot take a shared lock on ${dir}: owner.lock is missing`,
				reason: "missing",
				owner: readOwner(dir),
			};
		}
		return {
			error: `cannot inspect ${lockPath}: ${(err as Error).message}`,
			reason: "invalid",
			owner: readOwner(dir),
		};
	}
	let fd: number;
	try {
		fd = openSync(lockPath, constants.O_RDONLY | noFollow);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return {
				error: `cannot take a shared lock on ${dir}: owner.lock is missing`,
				reason: "missing",
				owner: readOwner(dir),
			};
		}
		return {
			error: `cannot open ${lockPath}: ${(err as Error).message}`,
			reason: "invalid",
			owner: readOwner(dir),
		};
	}
	if (flock(fd, LOCK_SH | LOCK_NB) !== 0) {
		try {
			closeSync(fd);
		} catch {}
		const owner = readOwner(dir);
		return {
			error: owner
				? `swarm directory ${dir} is in use by pid ${owner.pid} (session ${owner.session_id})`
				: `swarm directory ${dir} is in use by another process`,
			reason: "locked",
			owner,
		};
	}
	let released = false;
	return {
		dir,
		fd,
		release() {
			if (released) return;
			released = true;
			try {
				flock(fd, LOCK_UN);
			} catch {}
			try {
				closeSync(fd);
			} catch {}
		},
	};
}
