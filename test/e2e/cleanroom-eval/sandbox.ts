// Runs one command in a bubblewrap sandbox: no network, no real home, no view of the host's /tmp or
// other processes. Only the run's scratch directory is writable, and the relay socket is the one
// way out. Model-written code (the finished repository's tests, git hooks) runs here too.

import { existsSync } from "node:fs";
import { join } from "node:path";

const GUEST = "/tmp/host";
const PORT = 8787;
export const RELAY_URL = `http://127.0.0.1:${PORT}`;
export const GUEST_OMP = `${GUEST}/omp`;
export const GUEST_PLUGIN = `${GUEST}/omp-agy-swarm`;
export const GUEST_AUTOBIO = `${GUEST}/omp-autobio`;
/** What the plugin needs at run time. The rest of the repository holds this evaluation's answers. */
export const PLUGIN_PARTS = ["package.json", "src", "skills", "web"] as const;

export interface SandboxSpec {
	/** Writable, and mounted at the same path. */
	scratch: string;
	cwd: string;
	argv: string[];
	env?: Record<string, string>;
	/** Extra read-only mounts: host path → sandbox path. */
	readOnly?: Record<string, string>;
	relaySocket?: string;
	timeoutMs: number;
}

export interface SandboxResult {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	ms: number;
}

export function pluginMounts(repo: string): Record<string, string> {
	return Object.fromEntries(PLUGIN_PARTS.map(p => [join(repo, p), `${GUEST_PLUGIN}/${p}`]));
}

export function sandboxArgv(s: SandboxSpec, bwrap = "/usr/bin/bwrap"): string[] {
	const mounts = { ...s.readOnly, ...(s.relaySocket ? { [s.relaySocket]: `${GUEST}/relay.sock`, [join(import.meta.dir, "bridge.py")]: `${GUEST}/bridge.py` } : {}) };
	const env: Record<string, string> = {
		PATH: "/usr/bin:/bin", HOME: join(s.scratch, "home"), LANG: "C.UTF-8", TERM: "dumb", NO_COLOR: "1", GIT_CONFIG_NOSYSTEM: "1", ...s.env,
	};
	const command = s.relaySocket
		? ["/usr/bin/bash", "-c",
			`/usr/bin/python3 ${GUEST}/bridge.py ${GUEST}/relay.sock ${PORT} & for _ in $(seq 100); do (exec 3<>/dev/tcp/127.0.0.1/${PORT}) 2>/dev/null && break; sleep 0.05; done; "$@"`,
			"sandbox", ...s.argv]
		: s.argv;
	return [
		bwrap, "--ro-bind", "/", "/",
		...HIDDEN_DIRS.flatMap(dir => (hidable(dir) ? ["--tmpfs", dir] : [])),
		...Object.entries(mounts).flatMap(([host, guest]) => ["--ro-bind", host, guest]),
		"--bind", s.scratch, s.scratch,
		"--dev", "/dev", "--proc", "/proc",
		"--unshare-pid", "--unshare-ipc", "--unshare-net", "--die-with-parent", "--new-session", "--clearenv",
		...Object.entries(env).flatMap(([k, v]) => ["--setenv", k, v]),
		"--chdir", s.cwd, "--", ...command,
	];
}

/** Where people keep files. Fedora Atomic links /home, /root, /mnt and /srv into /var, so both names are here. */
const HIDDEN_DIRS = ["/var/home", "/home", "/var/roothome", "/root", "/tmp", "/var/tmp", "/run", "/var/mnt", "/mnt", "/media", "/var/srv", "/srv"] as const;

/** Only a real directory can be covered; a symlink leads into one that is. */
function hidable(dir: string): boolean {
	return existsSync(dir) && Bun.spawnSync(["/usr/bin/test", "-L", dir]).exitCode !== 0;
}

export async function runSandboxed(s: SandboxSpec): Promise<SandboxResult> {
	const t0 = performance.now();
	const proc = Bun.spawn(sandboxArgv(s), { env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	let timedOut = false;
	// Killing bwrap ends its process namespace, so nothing inside outlives the run.
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill("SIGKILL");
	}, s.timeoutMs);
	try {
		const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { code, stdout, stderr, timedOut, ms: performance.now() - t0 };
	} finally {
		clearTimeout(timer);
	}
}
