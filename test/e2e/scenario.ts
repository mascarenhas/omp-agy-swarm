// Scenario contract and the per-run omp launcher for the hermetic end-to-end suite.

import { join } from "node:path";
import { resolveOmpBin, stripNodeModulesBins } from "../../scripts/omp-bin.ts";
import { isolatedDaemonEnv } from "../helpers/daemon.ts";
import { type Ctx, listeningSockets, type RunResult } from "./check.ts";
import type { Checks } from "./check.ts";
import type { Script, ToolCallSpec } from "./mock-llm/server.ts";

export const REPO = join(import.meta.dir, "..", "..");
export const PROVIDER = join(import.meta.dir, "mock-llm", "provider.ts");

export interface RunSpec {
	prompt: string;
	/** Replaces the default plugin loading args (`--no-extensions -e <repo>`). */
	pluginArgs?: string[];
	args?: string[];
	env?: Record<string, string | undefined> | ((c: Ctx) => Record<string, string | undefined>);
	script?: (c: Ctx) => Script;
	killWhen?: (c: Ctx) => boolean;
	/** Runs before this omp run starts (e.g. delete a transcript between runs). */
	before?: (c: Ctx) => void;
	cwd?: (c: Ctx) => string;
}

export interface Scenario {
	id: string;
	title: string;
	script: (c: Ctx) => Script;
	setup?: (c: Ctx) => void | Promise<void>;
	runs: RunSpec[];
	check: (c: Ctx, k: Checks) => void | Promise<void>;
	maxMs?: number;
	/** Removes OMP_SWARM_DIR from the environment (ephemeral or artifacts dirs). */
	noSwarmDirEnv?: boolean;
}

export function tool(name: string, args: Record<string, unknown> = {}): ToolCallSpec {
	return { name, args };
}

/**
 * The environment of every omp process a scenario starts. Its home is the scenario's own (`T/home`),
 * so nothing it installs, links or saves reaches the user's `~/.omp`; and since the suite may
 * itself run inside omp, no `OMP_*` or `PI_*` setting is inherited.
 */
export function ompEnv(c: Ctx): Record<string, string | undefined> {
	const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:OMP|PI)_/.test(name)));
	const home = join(c.T, "home");
	const cache = c.cache ?? join(home, "cache");
	return {
		...inherited,
		PATH: stripNodeModulesBins(process.env.PATH),
		HOME: home,
		XDG_CONFIG_HOME: join(home, "config"),
		XDG_DATA_HOME: join(home, "data"),
		XDG_STATE_HOME: join(home, "state"),
		XDG_CACHE_HOME: cache,
		PI_CODING_AGENT_DIR: c.agent,
		PI_NATIVES_DIR: join(cache, "natives"),
		...isolatedDaemonEnv(join(c.T, "daemon")),
		MOCK_PORT: String(c.mock.port),
		OMP_SWARM_UI_TAILSCALE: "0", // Never touch the host's own Tailscale routes.
		NO_COLOR: "1",
	};
}

export async function runOmp(c: Ctx, run: RunSpec, noSwarmDirEnv: boolean): Promise<RunResult> {
	const plugin = run.pluginArgs ?? ["--no-extensions", "-e", REPO];
	const ompBin = resolveOmpBin();
	const cmd = [
		ompBin,
		"-p",
		run.prompt,
		"--model",
		"mock/coord",
		"--thinking",
		"high",
		...plugin,
		"-e",
		PROVIDER,
		"--session-dir",
		c.sessions,
		"--max-time",
		"120",
		...(run.args ?? []),
	];
	const env = {
		...ompEnv(c),
		OMP_SWARM_DIR: noSwarmDirEnv ? undefined : c.swarm,
		...(typeof run.env === "function" ? run.env(c) : run.env),
	};
	const t0 = performance.now();
	const proc = Bun.spawn(cmd, { cwd: run.cwd?.(c) ?? c.repo, env: env as Record<string, string>, stdout: "pipe", stderr: "pipe" });
	let listeners = 0;
	let killed = false;
	const sampler = setInterval(() => {
		listeners = Math.max(listeners, listeningSockets(proc.pid));
		if (!killed && run.killWhen?.(c)) {
			killed = true;
			proc.kill("SIGKILL");
		}
	}, 20);
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const code = await proc.exited;
	clearInterval(sampler);
	return { code, stdout, stderr, ms: performance.now() - t0, listeners };
}
