// `omp-swarm-ui`: the standalone viewer's command line. It needs no omp session, only the
// directories sessions left behind.

import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readEnv } from "../../env.ts";
import { type CatalogResponse, SwarmCatalog } from "../catalog.ts";
import { sanitizeLine } from "../sanitize.ts";
import { type Shared, type TailscaleCli, tailscaleCli, TailnetShare } from "./tailscale.ts";
import { ViewerServer } from "./viewer-server.ts";

export const USAGE = `omp-swarm-ui: browse finished, archived and running swarms in the browser (read-only)

Usage: omp-swarm-ui [path] [options]

  path               a sessions, project, session or swarm directory;
                     the directory of one swarm opens its board alone

  --sessions <dir>   sessions directory (default: ~/.omp/agent/sessions)
  --project <text>   only projects whose name contains <text>
  --port <n>         port on 127.0.0.1 (default: OMP_SWARM_UI_PORT, else any free one)
  --roots <p1:p2>    more directories whose screenshots and files boards may show
                     (default: OMP_SWARM_UI_ROOTS)
  --all              also list swarms of temporary directories
  --no-tailscale     do not share on your tailnet (also OMP_SWARM_UI_TAILSCALE=0)
  --open             open the browser
  -h, --help         show this help
`;

type Env = Record<string, string | undefined>;

export interface CliOptions {
	help: boolean;
	path: string | undefined;
	/** Where sessions are kept, and what is listed when no path is given. */
	sessions: string;
	project: string | undefined;
	port: number;
	roots: string[];
	all: boolean;
	tailscale: boolean;
	open: boolean;
}

/** Throws an Error whose message is meant for the user. */
export function parseCliArgs(argv: readonly string[], env: Env = process.env, cwd = process.cwd()): CliOptions {
	const { values, positionals } = parseArgs({
		args: [...argv],
		allowPositionals: true,
		options: {
			sessions: { type: "string" },
			project: { type: "string" },
			port: { type: "string" },
			roots: { type: "string" },
			all: { type: "boolean", default: false },
			"no-tailscale": { type: "boolean", default: false },
			open: { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	if (positionals.length > 1) throw new Error(`expected one path, got ${positionals.length}`);
	const defaults = readEnv(env);
	const port = values.port === undefined ? defaults.uiPort : Number(values.port);
	if (values.port !== undefined && (!/^\d{1,5}$/.test(values.port) || port > 65535)) throw new Error(`invalid port ${JSON.stringify(values.port)}`);
	const agentDir = env.PI_CODING_AGENT_DIR || env.OMP_AGENT_DIR || join(homedir(), ".omp", "agent");
	return {
		help: values.help,
		path: positionals[0] === undefined ? undefined : resolve(cwd, positionals[0]),
		sessions: resolve(cwd, values.sessions ?? join(agentDir, "sessions")),
		project: values.project || undefined,
		port,
		roots: values.roots === undefined ? defaults.uiRoots : values.roots.split(":").filter(Boolean).map(p => resolve(cwd, p)),
		all: values.all,
		tailscale: defaults.uiTailscale && !values["no-tailscale"],
		open: values.open,
	};
}

function has(dir: string, name: string): boolean {
	try {
		lstatSync(join(dir, name));
		return true;
	} catch {
		return false;
	}
}

/** Whether `dir` holds exactly one swarm: a session that never started a second one, or one generation. */
function isSingleSwarm(dir: string): boolean {
	return has(dir, "members.json") && !has(dir, "current.json") && !has(dir, "swarms") && !has(dir, "by-session");
}

function plural(n: number, noun: string): string {
	return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function describeCatalog({ totals, root, projectFilter, scratchCount, includeScratch }: CatalogResponse): string {
	const hidden = scratchCount && !includeScratch ? ` (${scratchCount} from temporary directories hidden; --all lists them)` : "";
	const filter = projectFilter ? ` matching ${JSON.stringify(projectFilter)}` : "";
	return `${plural(totals.swarms, "swarm")}, ${totals.live} live, in ${sanitizeLine(root)}${filter}${hidden}`;
}

/** Printed as soon as the viewer listens. */
export function formatStartupBanner(what: string, link: string): string {
	return `Swarm viewer: ${what}\n  ${link}\n`;
}

/** Printed once it is known what sharing came to; `shared` is undefined when it was not wanted. */
export function formatReach(port: number, shared: Shared | undefined): string {
	if (shared?.url) return `  ${shared.url}\nRead-only. Anyone who can reach this machine on your tailnet can read it. Ctrl-C stops it.\n`;
	const reason = shared?.reason ? `Not shared on your tailnet: ${shared.reason}\n` : "";
	return `${reason}From another machine: ssh -L ${port}:127.0.0.1:${port} <host>\nRead-only. Ctrl-C stops it.\n`;
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** What `runCli` touches outside this module; tests replace it. */
export interface CliHost {
	env: Env;
	webDir: string;
	tailscale: TailscaleCli;
	out(text: string): void;
	err(text: string): void;
	openBrowser(url: string): void;
	/** Settles when the viewer should end. */
	stopped(): Promise<void>;
}

const processHost: CliHost = {
	env: process.env,
	webDir: join(import.meta.dir, "..", "..", "..", "web"),
	tailscale: tailscaleCli,
	out: text => void process.stdout.write(text),
	err: text => void process.stderr.write(text),
	openBrowser(url) {
		try {
			Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
		} catch {} // The address is on the screen.
	},
	stopped() {
		const { promise, resolve: stop } = Promise.withResolvers<void>();
		const onSignal = (): void => {
			// A second signal gets its default effect and ends the process at once.
			for (const s of SIGNALS) process.off(s, onSignal);
			stop();
		};
		for (const s of SIGNALS) process.on(s, onSignal);
		return promise;
	},
};

/** The server for what the options name, and what to say about it. Throws an Error meant for the user. */
function createViewer(opts: CliOptions, webDir: string): { viewer: ViewerServer; what: string } {
	const target = opts.path ?? opts.sessions;
	let root: string;
	try {
		root = realpathSync(target);
		if (!lstatSync(root).isDirectory()) throw new Error("not a directory");
	} catch {
		throw new Error(`${target} is not a directory`);
	}
	const { roots: extraRoots } = opts;
	if (opts.path !== undefined && isSingleSwarm(root)) return { viewer: new ViewerServer({ mode: "single", webDir, dir: root, extraRoots }), what: sanitizeLine(root) };
	const catalog = new SwarmCatalog({ root, includeScratch: opts.all, projectFilter: opts.project, sessionsRoot: opts.sessions });
	const listed = catalog.list();
	if (opts.path !== undefined && !listed.totals.swarms && !listed.scratchCount) throw new Error(`no swarms found in ${target}`);
	return { viewer: new ViewerServer({ mode: "catalog", webDir, catalog, extraRoots }), what: describeCatalog(listed) };
}

/** Serves until told to stop; returns the exit code. */
export async function runCli(argv: readonly string[], overrides: Partial<CliHost> = {}): Promise<number> {
	const host = { ...processHost, ...overrides };
	let opts: CliOptions;
	try {
		opts = parseCliArgs(argv, host.env);
	} catch (err) {
		host.err(`omp-swarm-ui: ${(err as Error).message}\nTry omp-swarm-ui --help\n`);
		return 2;
	}
	if (opts.help) {
		host.out(USAGE);
		return 0;
	}
	let viewer: ViewerServer;
	let what: string;
	try {
		({ viewer, what } = createViewer(opts, host.webDir));
	} catch (err) {
		host.err(`omp-swarm-ui: ${(err as Error).message}\n`);
		return 1;
	}
	let port: number;
	try {
		port = viewer.start(opts.port);
	} catch (err) {
		host.err(`omp-swarm-ui: could not listen on 127.0.0.1:${opts.port}: ${(err as Error).message}\n`);
		return 1;
	}
	const link = `http://127.0.0.1:${port}/`;
	const tailnet = opts.tailscale ? new TailnetShare(host.tailscale) : undefined;
	const stopped = host.stopped();
	host.out(formatStartupBanner(what, link));
	if (opts.open) host.openBrowser(link);
	if (tailnet) {
		void tailnet.open(port, () => host.err("Tailscale stopped sharing the viewer; restart it to share it again.\n")).then(shared => {
			if (shared) host.out(formatReach(port, shared)); // Otherwise stopped meanwhile.
		});
	} else host.out(formatReach(port, undefined));
	await stopped;
	tailnet?.close(port);
	viewer.stop();
	return 0;
}
