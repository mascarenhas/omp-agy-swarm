// The standalone viewer's command line: what its options mean, which mode a path opens, and that
// it ends cleanly. A fake Tailscale stands in throughout; nothing here may reach the host's.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type CliHost, formatReach, parseCliArgs, runCli, USAGE } from "../../src/ui/web/cli.ts";
import type { TailscaleCli } from "../../src/ui/web/tailscale.ts";
import { REPO, until } from "../helpers/harness.ts";
import { Sessions, writePointer, writeSwarm } from "../helpers/swarm-dir.ts";

const cleanups: (() => void | Promise<unknown>)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

function sessions(): Sessions {
	const s = new Sessions();
	cleanups.push(() => s.close());
	return s;
}

describe("options", () => {
	const parse = (argv: string[], env: Record<string, string> = {}) => parseCliArgs(argv, env, "/work");

	test("defaults come from the environment, and flags win over it", () => {
		expect(parse([])).toEqual({ help: false, path: undefined, sessions: join(homedir(), ".omp/agent/sessions"), project: undefined, port: 0, roots: [], all: false, tailscale: true, open: false });
		const env = { OMP_AGENT_DIR: "/agent", OMP_SWARM_UI_PORT: "4000", OMP_SWARM_UI_ROOTS: "/r1:/r2", OMP_SWARM_UI_TAILSCALE: "0" };
		expect(parse([], env)).toMatchObject({ sessions: "/agent/sessions", port: 4000, roots: ["/r1", "/r2"], tailscale: false });
		expect(parse([], { ...env, PI_CODING_AGENT_DIR: "/pi" }).sessions).toBe("/pi/sessions");
		expect(parse(["some/dir", "--sessions", "s", "--project=titan", "--port", "0", "--roots", "a:/b:", "--all", "--no-tailscale", "--open"], env)).toEqual({
			help: false, path: "/work/some/dir", sessions: "/work/s", project: "titan", port: 0, roots: ["/work/a", "/b"], all: true, tailscale: false, open: true,
		});
		expect(parse(["-h"]).help).toBe(true);
	});

	test("anything malformed is refused", () => {
		for (const argv of [["--port", "x"], ["--port", "65536"], ["--port", "-1"], ["--port", ""], ["--port"], ["--nope"], ["a", "b"], ["--all=1"]]) expect(() => parse(argv)).toThrow();
	});
});

/** A tailnet that shares whatever it is asked to, until told to stop. */
class FakeTailnet implements TailscaleCli {
	running = 0;
	async json(args: readonly string[]): Promise<unknown> {
		return args[0] === "status" ? { BackendState: "Running", Self: { DNSName: "box.tail1.ts.net." }, CertDomains: ["box.tail1.ts.net"] } : {};
	}
	serve(args: readonly string[], onOutput: (text: string) => void) {
		const { promise: exited, resolve } = Promise.withResolvers<void>();
		this.running++;
		queueMicrotask(() => onOutput(`https://box.tail1.ts.net:${/\d+$/.exec(args[2]!)}/\n`));
		return {
			exited,
			stop: () => {
				this.running--;
				resolve();
			},
		};
	}
}

/** Runs the command in this process; `stop` ends it as a signal would and returns its exit code. */
function run(argv: string[], env: Record<string, string> = {}) {
	const out = { text: "", errors: "", opened: [] as string[] };
	const tailnet = new FakeTailnet();
	const { promise, resolve } = Promise.withResolvers<void>();
	const host: Partial<CliHost> = {
		env,
		tailscale: tailnet,
		webDir: join(REPO, "web"),
		out: t => void (out.text += t),
		err: t => void (out.errors += t),
		openBrowser: url => void out.opened.push(url),
		stopped: () => promise,
	};
	const code = runCli(argv, host);
	const stop = () => {
		resolve();
		return code;
	};
	cleanups.push(stop);
	return { out, tailnet, code, stop, url: () => /http:\/\/127\.0\.0\.1:\d+\//.exec(out.text)?.[0] ?? "" };
}

describe("running", () => {
	test("shares the archive on the tailnet, and withdraws it and the listener when stopped", async () => {
		const s = sessions();
		writeSwarm(s.session("-Code-x", "s1"), { sid: "s1" });
		writeSwarm(s.session("-tmp-x", "t1"), { sid: "t1" });
		const r = run(["--sessions", s.root, "--open"]);
		const { port } = new URL(r.url()); // Printed before anything else is known.
		expect(r.out.text).toContain("1 swarm, 0 live");
		expect(r.out.text).toContain("1 from temporary directories hidden");
		expect(r.out.opened).toEqual([r.url()]);
		await until(() => r.out.text.includes("Ctrl-C"), 2000, "the tailnet address");
		expect(r.out.text).toContain(`https://box.tail1.ts.net:${port}/`);
		expect(r.tailnet.running).toBe(1);
		expect((await fetch(`${r.url()}api/catalog`)).status).toBe(200);
		expect(await r.stop()).toBe(0);
		expect(r.tailnet.running).toBe(0);
		await expect(fetch(r.url())).rejects.toThrow();
		expect(r.out.errors).toBe("");
	});

	test("--no-tailscale and OMP_SWARM_UI_TAILSCALE=0 never start it", async () => {
		const s = sessions();
		for (const [argv, env] of [[["--no-tailscale"], {}], [[], { OMP_SWARM_UI_TAILSCALE: "0" }]] as const) {
			const r = run(["--sessions", s.root, ...argv], env);
			await until(() => r.out.text.includes("ssh -L"), 1000, "the hint");
			expect(r.tailnet.running).toBe(0);
			expect(await r.stop()).toBe(0);
		}
		expect(formatReach(5, { reason: "no certificates" })).toContain("Not shared on your tailnet: no certificates");
	});

	test("a path to one swarm opens its board, any other its catalog", async () => {
		const s = sessions();
		const single = writeSwarm(s.session("-Code-x", "s1"), { sid: "s1" });
		const base = writeSwarm(s.session("-Code-x", "s2"), { sid: "s2" });
		const generation = writeSwarm(join(base, "swarms", "2"), { sid: "s2" });
		writePointer(base, "s2", 2);
		symlinkSync(single, join(s.root, "link"));
		for (const [path, catalog] of [[single, false], [generation, false], [join(s.root, "link"), false], [base, true], [join(s.root, "-Code-x"), true], [s.root, true]] as const) {
			const r = run([path, "--no-tailscale"]);
			expect([path, (await fetch(`${r.url()}api/catalog`)).status]).toEqual([path, catalog ? 200 : 404]);
			expect((await fetch(`${r.url()}api/context`)).status).toBe(catalog ? 404 : 200);
			await r.stop();
		}
	});

	test("explains what it cannot do and returns a failure", async () => {
		const s = sessions();
		mkdirSync(join(s.root, "empty"));
		writeFileSync(join(s.root, "file"), "");
		const failures: [string[], number, string][] = [
			[["--nope"], 2, "--help"],
			[[join(s.root, "missing")], 1, "is not a directory"],
			[[join(s.root, "file")], 1, "is not a directory"],
			[[join(s.root, "empty")], 1, "no swarms found"],
		];
		for (const [argv, code, message] of failures) {
			const r = run([...argv, "--no-tailscale"]);
			expect([argv, await r.code]).toEqual([argv, code]);
			expect(r.out.errors).toContain(message);
		}
		const taken = run(["--sessions", s.root, "--no-tailscale"]);
		const again = run(["--sessions", s.root, "--no-tailscale", "--port", new URL(taken.url()).port]);
		expect(await again.code).toBe(1);
		expect(again.out.errors).toContain("could not listen");
		const help = run(["--help"]);
		expect([await help.code, help.out.text]).toEqual([0, USAGE]);
	});

	test("the installed command serves until SIGINT or SIGTERM and then exits with 0", async () => {
		const s = sessions();
		const link = join(s.root, "omp-swarm-ui"); // As a package manager installs it.
		symlinkSync(join(REPO, "bin", "omp-swarm-ui.ts"), link);
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			const p = Bun.spawn([link, "--sessions", s.root, "--no-tailscale"], { cwd: s.root, env: { PATH: process.env.PATH, HOME: s.root }, stdout: "pipe", stderr: "pipe" });
			cleanups.push(() => p.kill("SIGKILL"));
			const reader = p.stdout.getReader();
			let text = "";
			while (!text.includes("Ctrl-C")) {
				const { done, value } = await reader.read();
				if (done) throw new Error(await new Response(p.stderr).text());
				text += new TextDecoder().decode(value);
			}
			const page = await fetch(/http:\S+/.exec(text)![0]);
			expect(await page.text()).toContain("<!doctype html>");
			p.kill(signal);
			expect([signal, await p.exited]).toEqual([signal, 0]);
		}
	}, 20_000);
});
