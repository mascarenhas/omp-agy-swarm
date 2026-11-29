// Isolate and tear down omp's per-user worker daemon (`__omp_worker_daemon`) for
// tests that create a scratch HOME/temp root, so detached daemons never outlive
// temp-dir cleanup.

import { existsSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { constants } from "node:os";
import { basename, join, resolve } from "node:path";
import { FileLock, IpcConnection, ipcEndpoint, Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { resolveOmpBin } from "../../scripts/omp-bin.ts";

const DAEMON_PROTOCOL_VERSION = 1;
const DAEMON_WORKER_ARG = "__omp_worker_daemon";
/** Matches omp's `START_TIMEOUT_MS` in `daemon/client.ts` for a freshly spawned daemon. */
const START_TIMEOUT_MS = 10_000;

export interface ShutdownDaemonOptions {
	ompBin?: string;
	startupTimeoutMs?: number;
	/** Test seam: disable Linux `/proc` ownership proof to exercise the non-Linux ambiguous-candidate branch. */
	verifyOwnerViaProc?: boolean;
}

export function isolatedDaemonEnv(daemonDir: string): Record<string, string | undefined> {
	return {
		OMP_DAEMON_DIR: daemonDir,
		OMP_DAEMON_TCP: undefined,
		OMP_DAEMON_IDLE_EXIT_GRACE_MS: "200",
	};
}

function readToken(tokenPath: string): string | undefined {
	try {
		return readFileSync(tokenPath, "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

function canonicalPath(filePath: string): string {
	try {
		return realpathSync(filePath);
	} catch {
		return resolve(filePath);
	}
}

function linuxExeMatches(pid: number, expectedExe: string): boolean {
	try {
		const exe = readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "");
		return exe === expectedExe || canonicalPath(exe) === expectedExe;
	} catch {
		return false;
	}
}

function exeNameMatches(proc: Process, expectedExe: string): boolean {
	const name = proc.executableName();
	if (!name) return false;
	const expectedName = basename(expectedExe);
	return process.platform === "win32" ? name.toLowerCase() === expectedName.toLowerCase() : name === expectedName;
}

function isExpectedDaemonInvocation(proc: Process, expectedExe: string): boolean {
	const args = proc.args();
	if (args.length !== 2 || args[1] !== DAEMON_WORKER_ARG) return false;
	const argv0 = args[0];
	if (!argv0) return false;
	if (process.platform === "linux") return linuxExeMatches(proc.pid, expectedExe);
	if (!exeNameMatches(proc, expectedExe)) return false;
	return canonicalPath(argv0) === expectedExe;
}

function linuxProcMatchesDaemonDir(pid: number, rawDir: string, realDir: string): boolean {
	try {
		const cwd = readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, "");
		if (cwd === rawDir || cwd === realDir) return true;
	} catch {}
	try {
		const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
		if (env.includes(`OMP_DAEMON_DIR=${rawDir}`) || env.includes(`OMP_DAEMON_DIR=${realDir}`)) return true;
	} catch {}
	return false;
}

function pinWelcomeDaemon(
	pid: number,
	startedAt: number | undefined,
	rawDir: string,
	realDir: string,
	expectedExe: string,
	useLinuxProc: boolean,
): Process | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return undefined;
	const proc = Process.fromPid(pid);
	if (!proc || proc.status() !== ProcessStatus.Running) return undefined;
	if (!isExpectedDaemonInvocation(proc, expectedExe)) return undefined;
	const startTime = proc.startTime();
	if (startedAt === undefined || startTime === null) return undefined;
	if (startTime > startedAt + 5_000 || startedAt - startTime > 60_000) return undefined;
	if (useLinuxProc && !linuxProcMatchesDaemonDir(proc.pid, rawDir, realDir)) return undefined;
	return proc;
}

function findLinuxDaemonProcesses(daemonDir: string, expectedExe: string): Process[] {
	const rawDir = resolve(daemonDir);
	const realDir = canonicalPath(daemonDir);
	const matched: Process[] = [];
	for (const proc of Process.fromPath(expectedExe)) {
		if (proc.pid === process.pid || proc.status() !== ProcessStatus.Running) continue;
		if (!isExpectedDaemonInvocation(proc, expectedExe)) continue;
		if (!linuxProcMatchesDaemonDir(proc.pid, rawDir, realDir)) continue;
		matched.push(proc);
	}
	return matched;
}

function daemonDirMinStartMs(daemonDir: string): number {
	try {
		const st = statSync(daemonDir);
		const created = st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs;
		return Math.min(created, st.ctimeMs, st.mtimeMs) - 5_000;
	} catch {
		return Date.now() - 60_000;
	}
}

/**
 * Non-Linux boot probe: finds recently started compiled omp daemons so delayed
 * replacement boots and overlapping spawn contenders are drained or fail closed
 * independently of historical `daemon.db`. Never signaled without welcome ownership.
 */
function findRecentDaemonCandidates(expectedExe: string, minStartTimeMs: number): Process[] {
	const matched: Process[] = [];
	for (const proc of Process.fromPath(expectedExe)) {
		if (proc.pid === process.pid || proc.status() !== ProcessStatus.Running) continue;
		if (!isExpectedDaemonInvocation(proc, expectedExe)) continue;
		const startTime = proc.startTime();
		if (startTime !== null && startTime < minStartTimeMs) continue;
		matched.push(proc);
	}
	return matched;
}

interface ShutdownReply {
	proc?: Process;
	acknowledged: boolean;
	shuttingDown: boolean;
}

async function requestDaemonShutdown(
	endpoint: string,
	token: string,
	rawDir: string,
	realDir: string,
	expectedExe: string,
	useLinuxProc: boolean,
): Promise<ShutdownReply> {
	let conn: IpcConnection;
	try {
		conn = await IpcConnection.connect(endpoint, { framing: "lines", timeoutMs: 250 });
	} catch {
		return { acknowledged: false, shuttingDown: false };
	}
	const { promise, resolve: resolveReply } = Promise.withResolvers<ShutdownReply>();
	let settled = false;
	let welcomed = false;
	let proc: Process | undefined;
	let acknowledged = false;
	let shuttingDown = false;
	const finish = () => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		conn.destroy();
		resolveReply({ proc, acknowledged, shuttingDown });
	};
	const timer = setTimeout(finish, 1_500);
	timer.unref();
	conn.start(
		line => {
			let parsed: Record<string, unknown>;
			try {
				parsed = JSON.parse(line) as Record<string, unknown>;
			} catch {
				finish();
				return;
			}
			if (!welcomed) {
				if (typeof parsed.error === "string") {
					if (parsed.error.includes("shutting down")) shuttingDown = true;
					finish();
					return;
				}
				const daemon = parsed.daemon as { pid?: unknown; startedAt?: unknown } | undefined;
				if (typeof daemon?.pid === "number") {
					const startedAt = typeof daemon.startedAt === "number" ? daemon.startedAt : undefined;
					proc = pinWelcomeDaemon(daemon.pid, startedAt, rawDir, realDir, expectedExe, useLinuxProc);
				}
				welcomed = true;
				conn.send(JSON.stringify({ id: "cleanup", op: "shutdown" }));
			} else {
				if (parsed.id === "cleanup" && parsed.ok === true) acknowledged = true;
				finish();
			}
		},
		() => finish(),
	);
	conn.send(JSON.stringify({
		v: DAEMON_PROTOCOL_VERSION,
		token,
		client: { pid: process.pid, build: "", exe: [] },
	}));
	return promise;
}

function clearTokenAfterConfirmedShutdown(tokenPath: string): void {
	try {
		rmSync(tokenPath, { force: true });
	} catch {}
}

/**
 * Gracefully drains and shuts down every omp worker daemon generation rooted in
 * `daemonDir` (including overlapping spawn contenders and delayed boots) and waits
 * for the lock to release and pinned process handles to exit before the caller
 * removes its temporary directory. Throws if any owned daemon stays alive after
 * bounded escalation or if any unverified candidate or initial boot remains
 * ambiguous at `startupTimeoutMs`, preserving `token` and the directory.
 * Clears `token` only after confirmed full drain so idempotent repeat calls
 * return immediately.
 * Only call this for a test-owned isolated `OMP_DAEMON_DIR`, never the user's
 * shared daemon directory.
 */
export async function shutdownIsolatedDaemon(
	daemonDir: string,
	options: ShutdownDaemonOptions = {},
): Promise<void> {
	if (!existsSync(daemonDir)) return;
	const ompBin = options.ompBin ?? resolveOmpBin();
	const startupTimeoutMs = options.startupTimeoutMs ?? START_TIMEOUT_MS;
	const useLinuxProc = options.verifyOwnerViaProc ?? (process.platform === "linux");
	const endpoint = ipcEndpoint(daemonDir, "daemon");
	const lockPath = join(daemonDir, "daemon.lock");
	const tokenPath = join(daemonDir, "token");
	const dbPath = join(daemonDir, "daemon.db");
	const rawDir = resolve(daemonDir);
	const realDir = canonicalPath(daemonDir);
	const expectedExe = canonicalPath(ompBin);
	const minStartTimeMs = daemonDirMinStartMs(daemonDir);
	const pinned = new Map<number, Process>();
	const remember = (proc: Process | undefined) => {
		if (proc && !pinned.has(proc.pid)) pinned.set(proc.pid, proc);
	};

	const hasRunningPinned = (): boolean => {
		for (const proc of pinned.values()) {
			if (proc.status() === ProcessStatus.Running) return true;
		}
		return false;
	};

	const waitForProcessExit = async (proc: Process, timeoutMs: number): Promise<boolean> => {
		const end = Date.now() + timeoutMs;
		for (;;) {
			if (proc.status() !== ProcessStatus.Running) return true;
			if (Date.now() >= end) return false;
			await Bun.sleep(25);
		}
	};

	const isOwnedSettled = (): boolean => {
		if (FileLock.isHeld(lockPath)) return false;
		if (hasRunningPinned()) return false;
		if (useLinuxProc && findLinuxDaemonProcesses(daemonDir, expectedExe).length > 0) return false;
		return true;
	};

	const waitUntilOwnedSettled = async (timeoutMs: number): Promise<boolean> => {
		const end = Date.now() + timeoutMs;
		for (;;) {
			if (isOwnedSettled()) return true;
			if (Date.now() >= end) return false;
			await Bun.sleep(25);
		}
	};

	// Unified multi-generation drain loop: an ACK shuts down one generation, then
	// continues checking for overlapping contenders (which `client.ts` may spawn
	// every `RESPAWN_MS`), held locks, Linux-verified processes, or non-Linux candidates.
	let everObservedDaemon = false;
	const started = Date.now();
	const hardDeadline = started + Math.max(startupTimeoutMs * 3, 1_000);
	let deadline = Math.min(hardDeadline, started + startupTimeoutMs);
	for (;;) {
		const token = readToken(tokenPath);
		if (token) {
			const reply = await requestDaemonShutdown(endpoint, token, rawDir, realDir, expectedExe, useLinuxProc);
			remember(reply.proc);
			if (reply.acknowledged || reply.shuttingDown) {
				everObservedDaemon = true;
				if (reply.proc) {
					const exited = await waitForProcessExit(reply.proc, 3_000);
					if (!exited) break;
					// Pinned generation exited; re-probe immediately without requiring an
					// observed unlocked gap (a live contender may already hold the lock).
					deadline = Math.min(hardDeadline, Date.now() + startupTimeoutMs);
					continue;
				}
				// Closing generation returned no PID (e.g. "Daemon is shutting down"):
				// keep probing within the absolute deadline rather than requiring an unlocked gap.
				if (Date.now() >= hardDeadline) break;
				await Bun.sleep(25);
				continue;
			}
		}
		const lockHeld = FileLock.isHeld(lockPath);
		const linuxLive = useLinuxProc ? findLinuxDaemonProcesses(daemonDir, expectedExe) : [];
		for (const proc of linuxLive) remember(proc);
		const tokenExists = existsSync(tokenPath);
		const nonLinuxCandidates = !useLinuxProc && tokenExists ? findRecentDaemonCandidates(expectedExe, minStartTimeMs) : [];
		const bootPending = !everObservedDaemon && tokenExists && !existsSync(dbPath);
		if (!lockHeld && !hasRunningPinned() && linuxLive.length === 0 && nonLinuxCandidates.length === 0 && !bootPending) {
			clearTokenAfterConfirmedShutdown(tokenPath);
			return;
		}
		if (Date.now() >= deadline) break;
		await Bun.sleep(25);
	}

	// Escalate ONLY through verified, OS-pinned Process handles (never unverified candidates).
	if (useLinuxProc) {
		for (const proc of findLinuxDaemonProcesses(daemonDir, expectedExe)) remember(proc);
	}
	if (!isOwnedSettled()) {
		if (!await waitUntilOwnedSettled(1_000)) {
			for (const signal of [constants.signals.SIGTERM, constants.signals.SIGKILL] as const) {
				for (const proc of pinned.values()) {
					if (proc.status() !== ProcessStatus.Running) continue;
					try {
						proc.signal(signal);
					} catch {}
				}
				if (await waitUntilOwnedSettled(signal === constants.signals.SIGTERM ? 1_500 : 1_000)) break;
			}
		}
	}

	if (!isOwnedSettled()) {
		const remainingPids = [...pinned.values()].filter(p => p.status() === ProcessStatus.Running).map(p => p.pid);
		if (useLinuxProc) {
			for (const proc of findLinuxDaemonProcesses(daemonDir, expectedExe)) {
				if (!remainingPids.includes(proc.pid)) remainingPids.push(proc.pid);
			}
		}
		throw new Error(
			`isolated omp daemon in ${daemonDir} did not exit (lockHeld=${FileLock.isHeld(lockPath)}, pids=[${remainingPids.join(", ")}])`,
		);
	}

	// Final non-Linux / initial-boot ambiguity check BEFORE clearing token:
	// even if an earlier generation acknowledged shutdown, any remaining unverified
	// pre-lock candidate fails closed and preserves the directory.
	if (existsSync(tokenPath)) {
		if (!useLinuxProc) {
			const remainingCandidates = findRecentDaemonCandidates(expectedExe, minStartTimeMs);
			if (remainingCandidates.length > 0) {
				throw new Error(
					`isolated omp daemon cleanup in ${daemonDir} remained ambiguous after ${startupTimeoutMs} ms ` +
					`(unverified recent omp daemon candidate pids=[${remainingCandidates.map(p => p.pid).join(", ")}]); preserving directory`,
				);
			}
		}
		if (!everObservedDaemon && !existsSync(dbPath)) {
			throw new Error(
				`isolated omp daemon boot in ${daemonDir} remained ambiguous after ${startupTimeoutMs} ms ` +
				`(token present without daemon.db); preserving directory`,
			);
		}
	}

	clearTokenAfterConfirmedShutdown(tokenPath);
}
