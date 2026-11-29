import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileLock, IpcConnection, ipcEndpoint, Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { resolveOmpBin, stripNodeModulesBins } from "../../scripts/omp-bin.ts";
import { raceTimeout } from "../../src/env.ts";
import { isolatedDaemonEnv, shutdownIsolatedDaemon } from "../helpers/daemon.ts";

async function canConnect(endpoint: string): Promise<boolean> {
	try {
		const conn = await IpcConnection.connect(endpoint, { framing: "lines", timeoutMs: 150 });
		conn.destroy();
		return true;
	} catch {
		return false;
	}
}

function scratchDaemonEnv(daemonDir: string, root: string): Record<string, string> {
	const home = join(root, "home");
	const agent = join(root, "agent");
	for (const dir of [daemonDir, home, agent]) mkdirSync(dir, { recursive: true });
	const env: Record<string, string | undefined> = {
		...process.env,
		PATH: stripNodeModulesBins(process.env.PATH),
		HOME: home,
		PI_CODING_AGENT_DIR: agent,
		PI_CONFIG_DIR: ".omp",
		OMP_PROFILE: "",
		PI_PROFILE: "",
		XDG_CONFIG_HOME: join(home, "config"),
		XDG_DATA_HOME: join(home, "data"),
		XDG_STATE_HOME: join(home, "state"),
		XDG_CACHE_HOME: join(home, "cache"),
		...isolatedDaemonEnv(daemonDir),
		// Hold idle exit open for 60 s so only explicit shutdown terminates it quickly.
		OMP_DAEMON_IDLE_EXIT_GRACE_MS: "60000",
	};
	for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
	return env as Record<string, string>;
}

async function spawnPausedReplacement(
	reuseDir: string,
	reuseEnv: Record<string, string>,
	lockPath: string,
): Promise<Bun.Subprocess<"ignore", "ignore", "ignore">> {
	let gateLock: FileLock | undefined;
	let replacement: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
	try {
		gateLock = FileLock.tryAcquire(lockPath);
		expect(gateLock.acquired).toBe(true);
		replacement = Bun.spawn([resolveOmpBin(), "__omp_worker_daemon"], {
			cwd: reuseDir,
			env: { ...reuseEnv, OMP_DAEMON_RESUME: "1", OMP_DAEMON_RESUME_LEASE_GRACE_MS: "50" },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			detached: true,
		});
		const expectedExe = realpathSync(resolveOmpBin());
		const execDeadline = Date.now() + 5_000;
		while (!Process.fromPath(expectedExe).some(p => p.pid === replacement?.pid)) {
			if (replacement.exitCode !== null) throw new Error(`replacement exited prematurely (${replacement.exitCode})`);
			if (Date.now() >= execDeadline) throw new Error("timed out waiting for replacement exec");
			await Bun.sleep(10);
		}
		replacement.kill("SIGSTOP");
		gateLock.release();
		gateLock = undefined;
		expect(FileLock.isHeld(lockPath)).toBe(false);
		return replacement;
	} catch (err) {
		gateLock?.release();
		if (replacement && replacement.exitCode === null) {
			try { replacement.kill("SIGCONT"); } catch {}
			try { replacement.kill("SIGKILL"); } catch {}
			await replacement.exited;
		}
		throw err;
	}
}

async function verifyDaemonCleanup(daemonDir: string, root: string): Promise<void> {
	const env = scratchDaemonEnv(daemonDir, root);
	const endpoint = ipcEndpoint(daemonDir, "daemon");
	const lockPath = join(daemonDir, "daemon.lock");
	const tokenPath = join(daemonDir, "token");
	let child: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
	try {
		child = Bun.spawn([resolveOmpBin(), "__omp_worker_daemon"], {
			cwd: daemonDir,
			env,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			detached: true,
		});

		// Real OS process startup: wait until the daemon holds its lock (without gating
		// on a filesystem lock sidecar, since Windows uses a named kernel mutex), wrote
		// its token, and answers on its platform IPC endpoint.
		const readyDeadline = Date.now() + 10_000;
		for (;;) {
			if (child.exitCode !== null) throw new Error(`daemon exited prematurely with code ${child.exitCode}`);
			if (existsSync(tokenPath) && FileLock.isHeld(lockPath) && await canConnect(endpoint)) break;
			if (Date.now() >= readyDeadline) throw new Error(`timed out waiting for compiled omp daemon at ${endpoint}`);
			await Bun.sleep(25);
		}

		const pinned = Process.fromPid(child.pid);
		expect(pinned?.status()).toBe(ProcessStatus.Running);
		expect(FileLock.isHeld(lockPath)).toBe(true);

		await shutdownIsolatedDaemon(daemonDir);

		const exitCode = await raceTimeout(child.exited, 2_000, "timeout" as const);
		expect(exitCode).toBe(0);
		expect(pinned?.status()).toBe(ProcessStatus.Exited);
		expect(FileLock.isHeld(lockPath)).toBe(false);

		// Calling shutdown a second time after clean exit is an idempotent no-op.
		await shutdownIsolatedDaemon(daemonDir);
	} finally {
		if (child && child.exitCode === null) {
			try { child.kill("SIGKILL"); } catch {}
			await child.exited;
		}
	}
}

test("shutdownIsolatedDaemon cleanly stops compiled daemons across short, long-path, delayed initial/replacement boots, unresolved deadlines, and decoys", async () => {
	const root = mkdtempSync(join(tmpdir(), "omp-swarm-daemon-cleanup-"));
	try {
		// No-op before any daemon starts.
		await shutdownIsolatedDaemon(join(root, "missing"));

		await verifyDaemonCleanup(join(root, "daemon"), join(root, "short"));

		// Deliberately exceed sun_path (> 108 bytes) so ipcEndpoint uses the hashed fallback socket.
		const longDir = join(root, "long", "segment-".repeat(16), "daemon");
		if (process.platform !== "win32") {
			expect(ipcEndpoint(longDir, "daemon")).not.toBe(join(longDir, "daemon.sock"));
		}
		await verifyDaemonCleanup(longDir, join(root, "long-env"));

		// Delayed-before-lock initial boot: schedule spawn directly in this process so
		// `finally` owns and reaps the compiled daemon even if teardown fails.
		const delayedDir = join(root, "delayed-daemon");
		const delayedEnv = scratchDaemonEnv(delayedDir, join(root, "delayed-env"));
		writeFileSync(join(delayedDir, "token"), "a".repeat(64), { mode: 0o600 });
		let delayedChild: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
		let delayedSpawnTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			delayedSpawnTimer = setTimeout(() => {
				delayedChild = Bun.spawn([resolveOmpBin(), "__omp_worker_daemon"], {
					cwd: delayedDir,
					env: delayedEnv,
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					detached: true,
				});
			}, 700);
			await shutdownIsolatedDaemon(delayedDir);
			expect(delayedChild).toBeDefined();
			const delayedExit = await raceTimeout(delayedChild!.exited, 2_000, "timeout" as const);
			expect(delayedExit).toBe(0);
			expect(FileLock.isHeld(join(delayedDir, "daemon.lock"))).toBe(false);
		} finally {
			clearTimeout(delayedSpawnTimer);
			if (delayedChild && delayedChild.exitCode === null) {
				try { delayedChild.kill("SIGKILL"); } catch {}
				await delayedChild.exited;
			}
		}

		// Delayed-before-lock replacement boot in the *same* directory after a first clean
		// shutdown (`daemon.db` already exists, lock is free when teardown starts):
		// 1) Recovery within window (700 ms pause -> SIGCONT -> graceful shutdown exit 0).
		// 2) Unresolved replacement at deadline (250 ms injectable timeout):
		//    - Without Linux /proc ownership proof (non-Linux branch): fails closed with an
		//      ambiguous-cleanup error, preserves token/dir, and never signals the unverified process.
		//    - With Linux /proc ownership proof: escalates through the verified pinned handle and
		//      clears token so a subsequent idempotent call returns immediately.
		if (process.platform !== "win32") {
			const reuseDir = join(root, "reuse-daemon");
			const reuseEnv = scratchDaemonEnv(reuseDir, join(root, "reuse-env"));
			await verifyDaemonCleanup(reuseDir, join(root, "reuse-env"));
			const lockPath = join(reuseDir, "daemon.lock");
			const tokenPath = join(reuseDir, "token");
			expect(existsSync(join(reuseDir, "daemon.db"))).toBe(true);
			expect(FileLock.isHeld(lockPath)).toBe(false);

			// 1) Delayed replacement recovers within window.
			writeFileSync(tokenPath, "b".repeat(64), { mode: 0o600 });
			let replacement: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
			let resumeTimer: ReturnType<typeof setTimeout> | undefined;
			try {
				replacement = await spawnPausedReplacement(reuseDir, reuseEnv, lockPath);
				resumeTimer = setTimeout(() => {
					try { replacement?.kill("SIGCONT"); } catch {}
				}, 700);
				await shutdownIsolatedDaemon(reuseDir);
				const replacementExit = await raceTimeout(replacement.exited, 2_000, "timeout" as const);
				expect(replacementExit).toBe(0);
				expect(FileLock.isHeld(lockPath)).toBe(false);
			} finally {
				clearTimeout(resumeTimer);
				if (replacement && replacement.exitCode === null) {
					try { replacement.kill("SIGCONT"); } catch {}
					try { replacement.kill("SIGKILL"); } catch {}
					await replacement.exited;
				}
			}

			// 2) Unresolved replacement at deadline (short injectable 250 ms timeout).
			writeFileSync(tokenPath, "c".repeat(64), { mode: 0o600 });
			let paused: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
			try {
				paused = await spawnPausedReplacement(reuseDir, reuseEnv, lockPath);
				const pausedHandle = Process.fromPid(paused.pid);
				expect(pausedHandle?.status()).toBe(ProcessStatus.Running);

				// Non-Linux branch: preserves token/directory, refuses to signal unverified candidate,
				// and rejects instead of declaring the directory safe to remove.
				await expect(
					shutdownIsolatedDaemon(reuseDir, { startupTimeoutMs: 250, verifyOwnerViaProc: false }),
				).rejects.toThrow(/remained ambiguous after 250 ms/);
				expect(pausedHandle?.status()).toBe(ProcessStatus.Running);
				expect(existsSync(tokenPath)).toBe(true);

				if (process.platform === "linux") {
					// Linux branch: verified /proc ownership escalates through the pinned handle.

					await shutdownIsolatedDaemon(reuseDir, { startupTimeoutMs: 250 });
					await raceTimeout(paused.exited, 2_000, "timeout" as const);
					expect(pausedHandle?.status()).toBe(ProcessStatus.Exited);
					expect(FileLock.isHeld(lockPath)).toBe(false);
					expect(existsSync(tokenPath)).toBe(false);

					// Idempotent repeat call after token was cleared does not wait on startupTimeoutMs.
					const t0 = performance.now();
					await shutdownIsolatedDaemon(reuseDir, { startupTimeoutMs: 5_000, verifyOwnerViaProc: false });
					expect(performance.now() - t0).toBeLessThan(500);
				}
			} finally {
				if (paused && paused.exitCode === null) {
					try { paused.kill("SIGCONT"); } catch {}
					try { paused.kill("SIGKILL"); } catch {}
					await paused.exited;
				}
			}
			// 3) Overlapping two-generation race: live daemon A holds the lock and ACKs
			// shutdown while contender B is already spawned and paused before lock acquisition.
			// Non-Linux path must shut down A, then fail closed on remaining contender B
			// without clearing token or signaling B; once B resumes, a follow-up drain stops B.
			const twoGenDir = join(root, "two-gen-daemon");
			const twoGenEnv = scratchDaemonEnv(twoGenDir, join(root, "two-gen-env"));
			const twoGenEndpoint = ipcEndpoint(twoGenDir, "daemon");
			const twoGenLock = join(twoGenDir, "daemon.lock");
			const twoGenToken = join(twoGenDir, "token");
			let genA: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
			let genB: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
			let resumeB: ReturnType<typeof setTimeout> | undefined;
			try {
				genA = Bun.spawn([resolveOmpBin(), "__omp_worker_daemon"], {
					cwd: twoGenDir,
					env: twoGenEnv,
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					detached: true,
				});
				const readyDeadline = Date.now() + 10_000;
				for (;;) {
					if (genA.exitCode !== null) throw new Error(`genA exited prematurely (${genA.exitCode})`);
					if (existsSync(twoGenToken) && FileLock.isHeld(twoGenLock) && await canConnect(twoGenEndpoint)) break;
					if (Date.now() >= readyDeadline) throw new Error("timed out waiting for genA");
					await Bun.sleep(25);
				}
				// Spawn contender B while A holds the lock, then pause B before A exits.
				genB = Bun.spawn([resolveOmpBin(), "__omp_worker_daemon"], {
					cwd: twoGenDir,
					env: { ...twoGenEnv, OMP_DAEMON_RESUME: "1", OMP_DAEMON_RESUME_LEASE_GRACE_MS: "50" },
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					detached: true,
				});
				const expectedExe = realpathSync(resolveOmpBin());
				const execDeadline = Date.now() + 5_000;
				while (!Process.fromPath(expectedExe).some(p => p.pid === genB?.pid)) {
					if (genB.exitCode !== null) throw new Error(`genB exited prematurely (${genB.exitCode})`);
					if (Date.now() >= execDeadline) throw new Error("timed out waiting for genB exec");
					await Bun.sleep(10);
				}
				genB.kill("SIGSTOP");
				const genBHandle = Process.fromPid(genB.pid);
				expect(genBHandle?.status()).toBe(ProcessStatus.Running);

				await expect(
					shutdownIsolatedDaemon(twoGenDir, { startupTimeoutMs: 250, verifyOwnerViaProc: false }),
				).rejects.toThrow(/remained ambiguous after 250 ms/);
				expect(await raceTimeout(genA.exited, 2_000, "timeout" as const)).toBe(0);
				expect(genBHandle?.status()).toBe(ProcessStatus.Running);
				expect(existsSync(twoGenToken)).toBe(true);

				// Resume B: follow-up drain shuts B down cleanly and clears token.
				resumeB = setTimeout(() => {
					try { genB?.kill("SIGCONT"); } catch {}
				}, 150);
				await shutdownIsolatedDaemon(twoGenDir, { verifyOwnerViaProc: false });
				expect(await raceTimeout(genB.exited, 2_000, "timeout" as const)).toBe(0);
				expect(FileLock.isHeld(twoGenLock)).toBe(false);
				expect(existsSync(twoGenToken)).toBe(false);
			} finally {
				clearTimeout(resumeB);
				for (const proc of [genA, genB]) {
					if (proc && proc.exitCode === null) {
						try { proc.kill("SIGCONT"); } catch {}
						try { proc.kill("SIGKILL"); } catch {}
						await proc.exited;
					}
				}
			}

			// 4) Live continuous lock handoff: ready contender B is already polling for
			// `daemon.lock` while A holds it; B takes the lock immediately when A releases it
			// (no observable unlocked gap). One shutdownIsolatedDaemon call must drain both
			// generations cleanly with exit code 0.
			const handoffDir = join(root, "handoff-daemon");
			const handoffEnv = scratchDaemonEnv(handoffDir, join(root, "handoff-env"));
			const handoffEndpoint = ipcEndpoint(handoffDir, "daemon");
			const handoffLock = join(handoffDir, "daemon.lock");
			const handoffToken = join(handoffDir, "token");
			let liveA: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
			let liveB: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
			try {
				liveA = Bun.spawn([resolveOmpBin(), "__omp_worker_daemon"], {
					cwd: handoffDir,
					env: handoffEnv,
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					detached: true,
				});
				const readyDeadline = Date.now() + 10_000;
				for (;;) {
					if (liveA.exitCode !== null) throw new Error(`liveA exited prematurely (${liveA.exitCode})`);
					if (existsSync(handoffToken) && FileLock.isHeld(handoffLock) && await canConnect(handoffEndpoint)) break;
					if (Date.now() >= readyDeadline) throw new Error("timed out waiting for liveA");
					await Bun.sleep(25);
				}
				liveB = Bun.spawn([resolveOmpBin(), "__omp_worker_daemon"], {
					cwd: handoffDir,
					env: { ...handoffEnv, OMP_DAEMON_RESUME: "1", OMP_DAEMON_RESUME_LEASE_GRACE_MS: "50" },
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					detached: true,
				});
				const expectedExe = realpathSync(resolveOmpBin());
				const execDeadline = Date.now() + 5_000;
				while (!Process.fromPath(expectedExe).some(p => p.pid === liveB?.pid)) {
					if (liveB.exitCode !== null) throw new Error(`liveB exited prematurely (${liveB.exitCode})`);
					if (Date.now() >= execDeadline) throw new Error("timed out waiting for liveB exec");
					await Bun.sleep(10);
				}
				// Wait briefly so liveB is actively contending on acquireDaemonLock before A shuts down.
				await Bun.sleep(100);
				expect(liveB.exitCode).toBeNull();

				await shutdownIsolatedDaemon(handoffDir, { verifyOwnerViaProc: false });
				expect(await raceTimeout(liveA.exited, 2_000, "timeout" as const)).toBe(0);
				expect(await raceTimeout(liveB.exited, 2_000, "timeout" as const)).toBe(0);
				expect(FileLock.isHeld(handoffLock)).toBe(false);
				expect(existsSync(handoffToken)).toBe(false);
			} finally {
				for (const proc of [liveA, liveB]) {
					if (proc && proc.exitCode === null) {
						try { proc.kill("SIGKILL"); } catch {}
						await proc.exited;
					}
				}
			}
		}

		// Exact 2-argv non-omp decoy (`[bun, "__omp_worker_daemon"]`) under the scratch cwd
		// and OMP_DAEMON_DIR: only executable-image verification distinguishes it from omp.
		const decoyDir = join(root, "decoy-daemon");
		const decoyEnv = scratchDaemonEnv(decoyDir, join(root, "decoy-env"));
		writeFileSync(join(decoyDir, "__omp_worker_daemon"), "await Bun.sleep(15_000);\n");
		let decoy: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
		try {
			decoy = Bun.spawn([process.execPath, "__omp_worker_daemon"], {
				cwd: decoyDir,
				env: decoyEnv,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			});
			const decoyProc = Process.fromPid(decoy.pid);
			expect(decoyProc).not.toBeNull();
			const decoyDeadline = Date.now() + 5_000;
			while (decoyProc!.args().length !== 2) {
				if (decoy.exitCode !== null) throw new Error(`decoy exited prematurely (${decoy.exitCode})`);
				if (Date.now() >= decoyDeadline) throw new Error(`timed out waiting for decoy args: ${JSON.stringify(decoyProc!.args())}`);
				await Bun.sleep(10);
			}
			expect(decoyProc!.status()).toBe(ProcessStatus.Running);
			expect(decoyProc!.args()).toEqual([process.execPath, "__omp_worker_daemon"]);
			await shutdownIsolatedDaemon(decoyDir);
			expect(decoyProc!.status()).toBe(ProcessStatus.Running);
		} finally {
			if (decoy && decoy.exitCode === null) {
				try { decoy.kill("SIGKILL"); } catch {}
				await decoy.exited;
			}
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 45_000);
