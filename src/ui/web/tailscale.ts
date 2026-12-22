// Shares a running web board on the tailnet with `tailscale serve`, and withdraws it again. The
// machine's other routes belong to other programs: this only ever adds one route, on a port nobody
// serves, and holds it with a foreground process. Tailscale drops a foreground route when its
// process ends, so there is nothing to undo: no `reset`, no `off`, no background configuration.

import { raceTimeout, TIMING } from "../../env.ts";
import { list, record, str } from "../model.ts";

export interface ServeProcess {
	/** Settles once the process is gone and all its output was delivered. */
	exited: Promise<void>;
	stop(): void;
}

/** The two ways this module runs `tailscale`; tests replace it. */
export interface TailscaleCli {
	/** A command's JSON output, or undefined when tailscale is missing, fails or takes too long. */
	json(args: readonly string[]): Promise<unknown>;
	/** Runs a command until stop(), or until this process is gone. */
	serve(args: readonly string[], onOutput: (text: string) => void): ServeProcess;
}

/**
 * Runs "$@" until it exits or stdin closes. The kernel closes our end of that pipe however this
 * process dies; without it a killed omp would leave its port served to the tailnet.
 */
const SUPERVISE = `exec 3<&0
"$@" 3<&- </dev/null & child=$!
{ read -r _ <&3; kill "$child" 2>/dev/null; } & watcher=$!
wait "$child"; status=$?
kill "$watcher" 2>/dev/null
exit "$status"`;

export const tailscaleCli: TailscaleCli = {
	async json(args) {
		try {
			const p = Bun.spawn(["tailscale", ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: TIMING.tailscaleMs });
			const text = await new Response(p.stdout).text();
			return (await p.exited) === 0 ? (JSON.parse(text) as unknown) : undefined;
		} catch {
			return undefined;
		}
	},
	serve(args, onOutput) {
		const p = Bun.spawn(["sh", "-c", SUPERVISE, "sh", "tailscale", ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		p.unref();
		const read = (stream: ReadableStream<Uint8Array>): Promise<void> => {
			const decoder = new TextDecoder();
			return stream.pipeTo(new WritableStream({ write: chunk => onOutput(decoder.decode(chunk, { stream: true })) }));
		};
		return {
			exited: Promise.allSettled([read(p.stdout), read(p.stderr), p.exited]).then(() => {}),
			stop: () => void p.stdin.end(),
		};
	},
};

export interface Shared {
	/** The board's address on the tailnet, or undefined when it is not shared. */
	url?: string;
	/** Why not, when that is worth telling the user; "" when Tailscale is simply absent or off. */
	reason: string;
}

interface Route {
	/** close() was called: whatever is still under way must come to nothing. */
	closed: boolean;
	/** It did not open, or ended on its own. Kept for status() until close() or the next open(). */
	failed: boolean;
	/** Set while the route is up. */
	url?: string;
	/** Set while it runs, which may be a while after the route failed or was closed. */
	process?: ServeProcess;
	outcome: Promise<Shared | undefined>;
}

export class TailnetShare {
	readonly #cli: TailscaleCli;
	/** Opening, open, failed and closing routes, by port. */
	readonly #routes = new Map<number, Route>();

	constructor(cli: TailscaleCli) {
		this.#cli = cli;
	}

	url(port: number): string | undefined {
		return this.#routes.get(port)?.url;
	}

	/**
	 * Shares http://127.0.0.1:<port> at https://<this machine>:<port>/. Repeated calls return the
	 * route already open; after a failure they try again. Undefined: close() came first. `onLost`
	 * runs if an open route ends on its own.
	 */
	open(port: number, onLost: () => void): Promise<Shared | undefined> {
		const previous = this.#routes.get(port);
		if (previous && !previous.closed && !previous.failed) return previous.outcome;
		const route: Route = { closed: false, failed: false, outcome: Promise.resolve(undefined) };
		this.#routes.set(port, route);
		route.outcome = this.#start(route, port, previous, onLost)
			.catch((err: unknown): Shared => ({ reason: err instanceof Error ? err.message : String(err) }))
			.then(shared => {
				route.failed = !shared.url;
				return route.closed ? undefined : shared;
			});
		return route.outcome;
	}

	/** What the last open() came to, or how its route ended since. Never opens anything. */
	status(port: number): Promise<Shared | undefined> {
		return this.#routes.get(port)?.outcome ?? Promise.resolve({ reason: "" });
	}

	close(port: number): void {
		const route = this.#routes.get(port);
		if (!route) return;
		route.closed = true;
		route.url = undefined;
		if (route.process) route.process.stop();
		else void route.outcome.then(() => this.#forget(port, route));
	}

	#forget(port: number, route: Route): void {
		if (this.#routes.get(port) === route) this.#routes.delete(port);
	}

	async #start(route: Route, port: number, previous: Route | undefined, onLost: () => void): Promise<Shared> {
		if (previous) {
			// Our own route on this port is still being withdrawn; do not mistake it for someone else's.
			await previous.outcome;
			if (previous.process) await raceTimeout(previous.process.exited, TIMING.tailscaleMs, undefined);
		}
		const status = record(await this.#cli.json(["status", "--json", "--peers=false"]));
		if (status?.BackendState !== "Running") return { reason: "" };
		const host = str(record(status.Self)?.DNSName).replace(/\.$/, "").toLowerCase();
		if (!host.endsWith(".ts.net")) return { reason: "this machine has no ts.net name" };
		if (!list(status.CertDomains).includes(host)) return { reason: "HTTPS certificates are not enabled for this tailnet" };

		const config = record(await this.#cli.json(["serve", "status", "--json"]));
		if (!config) return { reason: "the current tailscale serve routes could not be read" };
		const authority = `${host}:${port}`;
		const url = port === 443 ? `https://${host}/` : `https://${authority}/`;
		const target = `http://127.0.0.1:${port}`;
		const configs = [config, ...Object.values(record(config.Foreground) ?? {}).map(record)];
		if (configs.some(c => record(c?.AllowFunnel)?.[authority])) return { reason: `port ${port} is open to the internet through Tailscale Funnel` };
		for (const c of configs) {
			const listener = record(c?.TCP)?.[port];
			if (!listener) continue;
			const handlers = record(record(record(c?.Web)?.[authority])?.Handlers) ?? {};
			// The user may already serve this very board; that route is theirs to stop.
			const ours = record(listener)?.HTTPS === true && Object.keys(handlers).length === 1 && record(handlers["/"])?.Proxy === target;
			if (!ours) return { reason: `tailscale serve already uses port ${port} for something else` };
			if (!route.closed) route.url = url;
			return { url, reason: "" };
		}
		if (route.closed) return { reason: "" };

		let output = "";
		let state: "starting" | "up" | "gone" = "starting";
		const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
		const process = this.#cli.serve(["serve", "--yes", `--https=${port}`, target], text => {
			if (state !== "starting") return;
			output += text;
			// It prints the address once the route is in place.
			if (!output.includes(`https://${host}`)) return;
			state = "up";
			if (!route.closed) route.url = url;
			settle();
		});
		route.process = process;
		void process.exited.then(() => {
			const lost = route.url !== undefined;
			state = "gone";
			route.url = undefined;
			route.process = undefined;
			settle();
			if (route.closed) this.#forget(port, route);
			if (!lost) return;
			route.failed = true;
			route.outcome = Promise.resolve({ reason: "tailscale serve ended; /swarm-ui start shares the board again" });
			onLost();
		});
		await raceTimeout(settled, TIMING.tailscaleMs, undefined);
		if (route.url) return { url, reason: "" };
		process.stop();
		const complaint = output.includes(`https://${host}`) ? "" : output.trim().split("\n")[0]!.slice(0, 200);
		return { reason: complaint || "tailscale serve did not stay up" };
	}
}
