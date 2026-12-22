// Sharing the web board with `tailscale serve`: one route of our own, never someone else's, gone
// with the board. A fake CLI stands in for Tailscale throughout; nothing here may reach the host's.

import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { readEnv, TIMING } from "../../src/env.ts";
import { CoordinatorBinding } from "../../src/runtime/coordinator.ts";
import { RuntimeReadModel } from "../../src/runtime/read-model.ts";
import { registerCommands } from "../../src/ui/commands.ts";
import { widgetLine } from "../../src/ui/tui/widget.ts";
import { type ServeProcess, TailnetShare, type TailscaleCli } from "../../src/ui/web/tailscale.ts";
import { fastTimers, Harness, REPO, until } from "../helpers/harness.ts";

const HOST = "box.tail1.ts.net";
const PORT = 43123;
const URL_ = `https://${HOST}:${PORT}/`;

interface ServeConfig {
	TCP?: Record<string, unknown>;
	Web?: Record<string, { Handlers: Record<string, unknown> }>;
	AllowFunnel?: Record<string, boolean>;
	Foreground?: Record<string, ServeConfig>;
}
const route = (port: number, proxy: string, path = "/"): ServeConfig => ({ TCP: { [port]: { HTTPS: true } }, Web: { [`${HOST}:${port}`]: { Handlers: { [path]: { Proxy: proxy } } } } });

interface Running extends ServeProcess {
	port: number;
	stopped: boolean;
	exit(): void;
}

/** Behaves like tailscale 1.106: a foreground route is listed while its process runs. */
class FakeTailscale implements TailscaleCli {
	status: unknown = { BackendState: "Running", Self: { DNSName: "Box.tail1.ts.net." }, CertDomains: [HOST] };
	background: ServeConfig = {};
	behaviour: "up" | "denied" | "hang" = "up";
	/** When false, a stopped process stays until exit() is called. */
	exitsOnStop = true;
	readonly commands: string[] = [];
	readonly running = new Set<Running>();

	async json(args: readonly string[]): Promise<unknown> {
		this.commands.push(args.join(" "));
		if (args[0] === "status") return this.status;
		if (args[0] !== "serve" || args[1] !== "status") throw new Error(`unexpected: tailscale ${args.join(" ")}`);
		const own = [...this.running].map(r => [`session${r.port}`, route(r.port, `http://127.0.0.1:${r.port}`)]);
		return { ...this.background, ...(own.length ? { Foreground: Object.fromEntries(own) } : {}) };
	}

	serve(args: readonly string[], onOutput: (text: string) => void): ServeProcess {
		this.commands.push(args.join(" "));
		const port = Number(/^--https=(\d+)$/.exec(args[2] ?? "")?.[1]);
		const { promise, resolve } = Promise.withResolvers<void>();
		const process: Running = {
			port,
			stopped: false,
			exited: promise,
			exit: () => {
				this.running.delete(process);
				resolve();
			},
			stop: () => {
				process.stopped = true;
				if (this.exitsOnStop) process.exit();
			},
		};
		this.running.add(process);
		queueMicrotask(() => {
			if (this.behaviour === "up") {
				onOutput("Available within your tailnet:\n\nhttps://");
				onOutput(`${HOST}:${port}/\n|-- proxy ${args[3]}\n\nPress Ctrl+C to exit.\n`);
			} else if (this.behaviour === "denied") {
				onOutput("sending serve config: Access denied: serve config denied\n\nUse 'sudo tailscale serve'.\n");
				process.exit();
			}
		});
		return process;
	}

	get served(): string[] {
		return this.commands.filter(c => c.startsWith("serve ") && !c.startsWith("serve status"));
	}
}

const never = () => {
	throw new Error("the route was not lost");
};
const waitMs = TIMING.tailscaleMs;
beforeAll(() => fastTimers());
afterEach(() => {
	Object.assign(TIMING, { tailscaleMs: waitMs });
});

describe("TailnetShare", () => {
	test("adds one foreground route on the board's own port, and ends it with its own process", async () => {
		const cli = new FakeTailscale();
		cli.background = { ...route(443, "http://127.0.0.1:9120"), AllowFunnel: { [`${HOST}:8443`]: true } };
		const share = new TailnetShare(cli);
		expect(await share.open(PORT, never)).toEqual({ url: URL_, reason: "" });
		expect(share.url(PORT)).toBe(URL_);
		expect(cli.served).toEqual([`serve --yes --https=${PORT} http://127.0.0.1:${PORT}`]);
		expect(await share.open(PORT, never)).toEqual({ url: URL_, reason: "" }); // Already open: no second process.
		expect(cli.running.size).toBe(1);
		share.close(PORT);
		expect(share.url(PORT)).toBeUndefined();
		expect(cli.running.size).toBe(0);
		expect(cli.served).toHaveLength(1); // No `off`, no `reset`.
		share.close(PORT);
	});

	test("port 443 is shared without a port in the address", async () => {
		expect(await new TailnetShare(new FakeTailscale()).open(443, never)).toEqual({ url: `https://${HOST}/`, reason: "" });
	});

	test("missing, stopped or uncertified Tailscale never starts a process, and only the last is worth a reason", async () => {
		for (const [status, reason] of [
			[undefined, ""],
			[{ BackendState: "Stopped", Self: { DNSName: `${HOST}.` }, CertDomains: [HOST] }, ""],
			[{ BackendState: "NeedsLogin", Self: null }, ""],
			[{ BackendState: "Running", Self: { DNSName: "" } }, "this machine has no ts.net name"],
			[{ BackendState: "Running", Self: { DNSName: "box.headscale.example." }, CertDomains: ["box.headscale.example"] }, "this machine has no ts.net name"],
			[{ BackendState: "Running", Self: { DNSName: `${HOST}.` }, CertDomains: null }, "HTTPS certificates are not enabled for this tailnet"],
		] as const) {
			const cli = new FakeTailscale();
			cli.status = status;
			const share = new TailnetShare(cli);
			expect(await share.open(PORT, never)).toEqual({ reason });
			expect(cli.served).toEqual([]);
			expect(share.url(PORT)).toBeUndefined();
		}
	});

	test("a port that already has a route, in the background, in another foreground session or on Funnel, is left alone", async () => {
		const other = "http://127.0.0.1:9";
		for (const [config, reason] of [
			[route(PORT, other), "already uses port"],
			[{ Foreground: { someone: route(PORT, other) } }, "already uses port"],
			[route(PORT, `http://127.0.0.1:${PORT}`, "/app"), "already uses port"],
			[{ TCP: { [PORT]: { TCPForward: "127.0.0.1:22" } } }, "already uses port"],
			[{ AllowFunnel: { [`${HOST}:${PORT}`]: true } }, "open to the internet"],
			[{ ...route(PORT, `http://127.0.0.1:${PORT}`), AllowFunnel: { [`${HOST}:${PORT}`]: true } }, "open to the internet"],
			// A plain-HTTP route to the board is not the https:// address we would announce.
			[{ ...route(PORT, `http://127.0.0.1:${PORT}`), TCP: { [PORT]: { HTTP: true } } }, "already uses port"],
			// Funnel is found wherever it is recorded, even after a route that looks like ours.
			[{ ...route(PORT, `http://127.0.0.1:${PORT}`), Foreground: { someone: { AllowFunnel: { [`${HOST}:${PORT}`]: true } } } }, "open to the internet"],
		] as const) {
			const cli = new FakeTailscale();
			cli.background = config;
			const shared = await new TailnetShare(cli).open(PORT, never);
			expect(shared?.url).toBeUndefined();
			expect(shared?.reason).toContain(reason);
			expect(cli.served).toEqual([]);
		}
	});

	test("a route the user already made to this board is used but never stopped", async () => {
		const cli = new FakeTailscale();
		cli.background = route(PORT, `http://127.0.0.1:${PORT}`);
		const share = new TailnetShare(cli);
		expect(await share.open(PORT, never)).toEqual({ url: URL_, reason: "" });
		expect(share.url(PORT)).toBe(URL_);
		share.close(PORT);
		expect(share.url(PORT)).toBeUndefined();
		expect(cli.served).toEqual([]);
	});

	test("a refused or silent `serve` gives its reason, leaves no process, and can be retried", async () => {
		Object.assign(TIMING, { tailscaleMs: 20 });
		const cli = new FakeTailscale();
		const share = new TailnetShare(cli);
		cli.behaviour = "denied";
		expect(await share.open(PORT, never)).toEqual({ reason: "sending serve config: Access denied: serve config denied" });
		cli.behaviour = "hang";
		expect(await share.open(PORT, never)).toEqual({ reason: "tailscale serve did not stay up" });
		expect(cli.running.size).toBe(0);
		cli.behaviour = "up";
		expect((await share.open(PORT, never))?.url).toBe(URL_);
	});

	test("closing while it opens leaves nothing behind, whichever step it interrupts", async () => {
		for (let steps = 0; steps < 12; steps++) {
			const cli = new FakeTailscale();
			const share = new TailnetShare(cli);
			const opening = share.open(PORT, never);
			for (let i = 0; i < steps; i++) await Promise.resolve();
			share.close(PORT);
			await opening;
			expect([steps, share.url(PORT), cli.running.size]).toEqual([steps, undefined, 0]);
		}
	});

	test("reopening a port waits for the earlier route to go instead of taking it for someone else's", async () => {
		const cli = new FakeTailscale();
		cli.exitsOnStop = false;
		const share = new TailnetShare(cli);
		await share.open(PORT, never);
		const [first] = cli.running;
		share.close(PORT);
		const again = share.open(PORT, never);
		await until(() => first!.stopped, 1000, "asked to stop");
		expect(cli.served).toHaveLength(1);
		first!.exit();
		expect(await again).toEqual({ url: URL_, reason: "" });
		expect(share.url(PORT)).toBe(URL_);
		expect(cli.served).toHaveLength(2);
	});

	test("a route that ends on its own is reported once and can be opened again", async () => {
		const cli = new FakeTailscale();
		const share = new TailnetShare(cli);
		let lost = 0;
		await share.open(PORT, () => lost++);
		for (const p of cli.running) p.exit();
		await until(() => lost === 1, 1000, "loss reported");
		expect(share.url(PORT)).toBeUndefined();
		expect((await share.status(PORT))?.reason).toContain("tailscale serve ended");
		expect(cli.running.size).toBe(0);
		expect((await share.open(PORT, () => lost++))?.url).toBe(URL_);
		share.close(PORT);
		await Promise.resolve();
		expect(lost).toBe(1);
	});

	test("status() repeats the last outcome without running anything, and forgets it once closed", async () => {
		const cli = new FakeTailscale();
		const share = new TailnetShare(cli);
		expect(await share.status(PORT)).toEqual({ reason: "" });
		expect(cli.commands).toEqual([]);
		cli.behaviour = "denied";
		const failed = await share.open(PORT, never);
		const ran = cli.commands.length;
		cli.behaviour = "up";
		expect(await share.status(PORT)).toEqual(failed!);
		share.close(PORT);
		await Promise.resolve();
		expect(await share.status(PORT)).toEqual({ reason: "" });
		expect(cli.commands).toHaveLength(ran);
	});
});

describe("the real process wrapper, around a stand-in `tailscale`", () => {
	test("a killed parent takes the serve process with it; a missing binary reads as absent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "swarm-ts-"));
		try {
			const bin = join(dir, "bin");
			const pidFile = join(dir, "pid");
			mkdirSync(bin);
			writeFileSync(join(bin, "tailscale"), `#!/bin/sh\necho "$@"\necho $$ > ${pidFile}.tmp && mv ${pidFile}.tmp ${pidFile}\nexec sleep 60\n`);
			chmodSync(join(bin, "tailscale"), 0o755);
			const program = `
				import { tailscaleCli } from ${JSON.stringify(join(REPO, "src/ui/web/tailscale.ts"))};
				console.log("json", JSON.stringify(await tailscaleCli.json(["status"])) ?? "absent");
				if (process.argv.at(-1) === "serve") { tailscaleCli.serve(["serve", "x y"], text => console.log("said", text.trim())); setInterval(() => {}, 1000); }`;
			const spawn = (path: string, ...args: string[]) => Bun.spawn([process.execPath, "-e", program, ...args], { env: { ...process.env, PATH: path }, stdout: "pipe", stderr: "inherit" });
			expect(await new Response(spawn(join(dir, "nothing-here")).stdout).text()).toBe("json absent\n");

			writeFileSync(join(bin, "tailscale"), readFileSync(join(bin, "tailscale"), "utf8").replace("#!/bin/sh\n", '#!/bin/sh\n[ "$1" = status ] && { echo "{}"; exit; }\n'));
			const parent = spawn(`${bin}:${process.env.PATH}`, "serve");
			await until(() => existsSync(pidFile), 5000, "stand-in running");
			const pid = Number(readFileSync(pidFile, "utf8"));
			const alive = () => {
				try {
					process.kill(pid, 0);
					return true;
				} catch {
					return false;
				}
			};
			expect(alive()).toBe(true);
			parent.kill("SIGKILL");
			await until(() => !alive(), 5000, "stand-in gone with its parent");
			expect(await new Response(parent.stdout).text()).toBe("json {}\nsaid serve x y\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 15_000);
});

describe("/swarm-ui", () => {
	let h: Harness;
	let shutdown: () => void;
	afterEach(async () => {
		shutdown();
		await h.close();
	});

	function commands(cli: TailscaleCli, env: Record<string, string> = {}) {
		h = new Harness({ mode: "tui" });
		const notices: string[] = [];
		const toasts: string[] = [];
		type Command = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
		const registered = new Map<string, Command>();
		const pi = {
			registerMessageRenderer: () => {},
			registerCommand: (name: string, command: { handler: Command }) => registered.set(name, command.handler),
			sendMessage: (m: { customType: string; content: string }) => notices.push(m.content),
			getThinkingLevel: () => undefined,
		} as unknown as ExtensionAPI;
		const ctx = {
			agent: { kind: "main" },
			mode: "tui",
			ui: { notify: (text: string) => toasts.push(text), setWidget: () => {} },
			sessionManager: { getSessionId: () => h.rt.sid },
		};
		const binding = new CoordinatorBinding(pi, ctx as unknown as ExtensionContext, undefined);
		h.rt.rebind(binding);
		const parsed = readEnv(env);
		const handle = registerCommands(pi, {
			runtime: () => h.rt,
			refusal: () => undefined,
			bind: () => binding,
			env: { ...h.rt.deps.env, ui: parsed.ui, uiTailscale: parsed.uiTailscale },
			packageDir: REPO,
			tailscale: cli,
		});
		shutdown = () => handle.onShutdown(h.rt);
		handle.onRuntime(h.rt);
		return { notices, toasts, run: (args: string) => registered.get("swarm-ui")!(args, ctx as unknown as ExtensionCommandContext) };
	}
	const portOf = (notice: string) => /^http:\/\/127\.0\.0\.1:(\d+)\/\n/.exec(notice)![1]!;

	test("start and status post both addresses; stop withdraws the route before the port is free", async () => {
		const cli = new FakeTailscale();
		const { notices, toasts, run } = commands(cli);
		await run("start");
		await until(() => notices.length === 1, 1000, "notice");
		const port = portOf(notices[0]!);
		const text = `http://127.0.0.1:${port}/\nhttps://${HOST}:${port}/\nssh -L ${port}:127.0.0.1:${port} <host>\nRead-only. Anyone who can reach this machine on your tailnet can read it.`;
		expect(notices).toEqual([text]);
		expect(toasts).toContain(`Web board: http://127.0.0.1:${port}/`);
		await run("status");
		await until(() => notices.length === 2, 1000, "second notice");
		expect(notices[1]).toBe(text);
		expect(cli.running.size).toBe(1);
		await run("stop");
		expect(cli.running.size).toBe(0);
		await run(`start ${port}`);
		await until(() => notices.length === 3, 1000, "third notice");
		expect(notices[2]).toBe(text);
		expect(cli.served).toEqual(Array(2).fill(`serve --yes --https=${port} http://127.0.0.1:${port}`));
	});

	test("shutdown withdraws the route of an auto-started board", async () => {
		const cli = new FakeTailscale();
		const { notices } = commands(cli, { OMP_SWARM_UI: "1" });
		await until(() => notices.length === 1, 1000, "notice");
		expect(cli.running.size).toBe(1);
		shutdown();
		expect(cli.running.size).toBe(0);
	});

	test("without a route the notice keeps the manual command, with the reason when there is one", async () => {
		const cli = new FakeTailscale();
		cli.status = undefined;
		const { notices, run } = commands(cli);
		await run("start");
		await until(() => notices.length === 1, 1000, "notice");
		const port = portOf(notices[0]!);
		const manual = `tailscale serve ${port}\nssh -L ${port}:127.0.0.1:${port} <host>\nRead-only. Anyone who can reach the board can read it.`;
		expect(notices[0]).toBe(`http://127.0.0.1:${port}/\n${manual}`);
		cli.status = new FakeTailscale().status;
		cli.background = route(Number(port), "http://127.0.0.1:9");
		await run("start");
		await until(() => notices.length === 2, 1000, "second notice");
		expect(notices[1]).toBe(`http://127.0.0.1:${port}/\nNot shared on your tailnet: tailscale serve already uses port ${port} for something else\n${manual}`);
	});

	test("status never puts a board on the tailnet that is not there; start does", async () => {
		const cli = new FakeTailscale();
		cli.status = undefined;
		const { notices, toasts, run } = commands(cli);
		await run("start");
		await until(() => notices.length === 1, 1000, "notice");
		cli.status = new FakeTailscale().status; // Tailscale comes up later.
		const ran = cli.commands.length;
		await run("status");
		await until(() => notices.length === 2, 1000, "status");
		expect(notices[1]).toBe(notices[0]!);
		expect(cli.commands).toHaveLength(ran);
		await run("start");
		await until(() => notices.length === 3, 1000, "shared");
		expect(notices[2]).toContain(`https://${HOST}:`);
		for (const p of cli.running) p.exit(); // Lost: status says so and leaves it at that.
		await until(() => toasts.some(t => t.startsWith("Tailscale stopped sharing")), 1000, "loss announced");
		await run("status");
		await until(() => notices.length === 4, 1000, "status after the loss");
		expect(notices[3]).toContain("Not shared on your tailnet: tailscale serve ended; /swarm-ui start shares the board again");
		expect(cli.running.size).toBe(0);
	});

	test("stopping while Tailscale is still answering posts nothing and serves nothing", async () => {
		const cli = new FakeTailscale();
		const answer = Promise.withResolvers<void>();
		const json = cli.json.bind(cli);
		cli.json = async args => {
			await answer.promise;
			return json(args);
		};
		const { notices, run } = commands(cli);
		await run("start");
		await run("stop");
		answer.resolve();
		await until(() => cli.commands.length > 0, 1000, "answered");
		await run("start");
		await until(() => notices.length > 0, 1000, "notice of the second start");
		expect(notices).toHaveLength(1);
		expect(cli.running.size).toBe(1);
		expect(cli.served).toEqual([`serve --yes --https=${portOf(notices[0]!)} http://127.0.0.1:${portOf(notices[0]!)}`]);
	});

	test("OMP_SWARM_UI_TAILSCALE=0 never runs tailscale at all", async () => {
		const cli = new FakeTailscale();
		const { notices, run } = commands(cli, { OMP_SWARM_UI_TAILSCALE: "0" });
		await run("start");
		await until(() => notices.length === 1, 1000, "notice");
		await run("stop");
		expect(notices[0]).toContain("\ntailscale serve ");
		expect(cli.commands).toEqual([]);
	});

	test("the widget line shows the tailnet address only where the counts still fit beside it", () => {
		commands(new FakeTailscale(), { OMP_SWARM_UI_TAILSCALE: "0" });
		const model = new RuntimeReadModel(h.rt);
		const local = `http://127.0.0.1:${PORT}/`;
		const counts = "●0 ○0 · #0 · /swarm";
		const both = `swarm · ${local} · ${URL_} · ${counts}`;
		expect(widgetLine(model, local, both.length, URL_)).toBe(both);
		expect(widgetLine(model, local, both.length - 1, URL_)).toBe(`swarm · ${local} · ${counts}`);
	});
});
