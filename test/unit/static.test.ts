// §2 dependency rules, vendored file hashes vs NOTICE.md, and the worker prompt contract texts.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Board } from "../../src/board/board.ts";
import { SUPPORTED_HOST } from "../../src/env.ts";
import { autobioProfileMarkdown, autobioProfileName, firstMessage, forkPinMarker, roleBlock, skillBody, wakeText, workerContract } from "../../src/runtime/prompts.ts";
import { REPO } from "../helpers/harness.ts";

const SRC = join(REPO, "src");

function files(dir: string): string[] {
	const out: string[] = [];
	for (const e of readdirSync(dir)) {
		const p = join(dir, e);
		if (statSync(p).isDirectory()) out.push(...files(p));
		else if (p.endsWith(".ts")) out.push(p);
	}
	return out;
}

interface Imp {
	spec: string;
	typeOnly: boolean;
}

function imports(file: string): Imp[] {
	const text = readFileSync(file, "utf8");
	const out: Imp[] = [];
	for (const m of text.matchAll(/^import\s+(type\s+)?([\s\S]*?)\s+from\s+"([^"]+)";/gm)) {
		const clause = m[2] ?? "";
		const named = clause.match(/\{([\s\S]*)\}/)?.[1];
		const allTypeNamed = named !== undefined && !clause.replace(/\{[\s\S]*\}/, "").replace(/,/g, "").trim() && named.split(",").map(s => s.trim()).filter(Boolean).every(s => s.startsWith("type "));
		out.push({ spec: m[3] ?? "", typeOnly: !!m[1] || allTypeNamed });
	}
	for (const m of text.matchAll(/^import\s+"([^"]+)";/gm)) out.push({ spec: m[1] ?? "", typeOnly: false });
	return out;
}

const rel = (f: string) => relative(SRC, f);
const isBuiltin = (s: string) => s.startsWith("node:") || s.startsWith("bun:");

describe("dependency rules (§2)", () => {
	const all = files(SRC);

	test("pure modules import builtins and each other only (value imports)", () => {
		const pure = all.filter(f => {
			const r = rel(f);
			return r.startsWith("board/") || r === "tools/permissions.ts" || r === "ui/model.ts" || r === "runtime/prompts.ts" || r === "env.ts";
		});
		expect(pure.length).toBeGreaterThan(5);
		for (const f of pure) {
			for (const i of imports(f)) {
				if (i.typeOnly || isBuiltin(i.spec)) continue;
				expect([rel(f), i.spec.startsWith(".")]).toEqual([rel(f), true]);
				const target = rel(join(f, "..", i.spec));
				expect([rel(f), target.startsWith("board/") || target === "env.ts"]).toEqual([rel(f), true]);
			}
		}
	});

	test("host values stay in the adapter or observer bridge; TUI values stay at rendering boundaries", () => {
		for (const f of all) {
			for (const i of imports(f)) {
				if (i.typeOnly) continue;
				const file = rel(f);
				if (i.spec === "@oh-my-pi/pi-coding-agent/task/session-observer-registry") {
					expect(["runtime/omp-adapter.ts", "runtime/hub-bridge.ts"]).toContain(file);
				} else if (i.spec.startsWith("@oh-my-pi/pi-coding-agent") || i.spec.startsWith("@oh-my-pi/pi-catalog")) {
					expect(file).toBe("runtime/omp-adapter.ts");
				} else if (i.spec.startsWith("@oh-my-pi/pi-tui")) {
					expect(file.startsWith("ui/tui/") || file === "ui/sanitize.ts").toBe(true);
				}
			}
		}
	});


	test("no terminal-driver imports, native builder values, or wire values in src", () => {
		for (const f of all) {
			for (const i of imports(f)) {
				expect([rel(f), i.spec.startsWith("@oh-my-pi/pi-tui/driver/")]).toEqual([rel(f), false]);
				if (i.spec.startsWith("@oh-my-pi/pi-tui/native") || i.spec.startsWith("@oh-my-pi/pi-wire")) {
					expect([rel(f), i.spec, i.typeOnly]).toEqual([rel(f), i.spec, true]);
				}
			}
		}
	});
	test("ui/web is imported only by ui/commands.ts; TUI/web/model never import the runtime by value", () => {
		for (const f of all) {
			for (const i of imports(f)) {
				if (!i.spec.startsWith(".")) continue;
				const target = rel(join(f, "..", i.spec));
				if (target.startsWith("ui/web/") && !rel(f).startsWith("ui/web/")) expect(rel(f)).toBe("ui/commands.ts");
				const uiPure = rel(f).startsWith("ui/tui/") || rel(f).startsWith("ui/web/") || rel(f) === "ui/model.ts";
				if (uiPure && !i.typeOnly) expect([rel(f), target.startsWith("runtime/")]).toEqual([rel(f), false]);
			}
		}
	});

	test("no dynamic host imports and no `as any` anywhere in src", () => {
		for (const f of all) {
			const text = readFileSync(f, "utf8");
			expect([rel(f), /import\(\s*["'`]@oh-my-pi/.test(text)]).toEqual([rel(f), false]);
			expect([rel(f), /await import\(/.test(text)]).toEqual([rel(f), false]);
			expect([rel(f), /\bas any\b/.test(text)]).toEqual([rel(f), false]);
		}
	});
});

describe("vendored files", () => {
	test("hashes match NOTICE.md; the package stays private while web/vendor exists", () => {
		const notice = readFileSync(join(REPO, "NOTICE.md"), "utf8");
		const vendor = join(REPO, "web", "vendor");
		const names = readdirSync(vendor).sort();
		expect(names).toEqual(["app.js", "hive.css", "hive.js", "narrator_bootstrap.js", "styles.css"]);
		for (const n of names) {
			const sha = createHash("sha256").update(readFileSync(join(vendor, n))).digest("hex");
			expect(notice).toContain(`\`web/vendor/${n}\` | \`${sha}\``);
		}
		const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
		if (existsSync(vendor)) expect(pkg.private).toBe(true);
		expect(pkg.omp.extensions).toEqual(["./src/index.ts"]);
		expect(pkg.pi.extensions).toEqual(["./src/index.ts"]);
	});

	test("package.json @oh-my-pi/* pins agree with each other and src/env.ts SUPPORTED_HOST", () => {
		const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
		const pinned = new Set<string>();
		for (const section of ["peerDependencies", "devDependencies", "dependencies"] as const) {
			for (const [name, version] of Object.entries(pkg[section] ?? {})) {
				if (name.startsWith("@oh-my-pi/")) pinned.add(version);
			}
		}
		expect([...pinned].length).toBe(1);
		const [version] = [...pinned];
		expect(SUPPORTED_HOST).toContain(version!);
	});

	test("index.html loads preload first, bridge last, and no remote URL", () => {
		const html = readFileSync(join(REPO, "web", "index.html"), "utf8");
		const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
		expect(scripts).toEqual(["/preload.js", "/hive.js", "/app.js", "/omp-bridge.js"]);
		expect(/https?:\/\//.test(html)).toBe(false);
		expect(html).toContain(`content="frame-src 'none'; child-src 'none'"`);
	});
});

describe("prompts", () => {
	const ws = { mode: "share" as const, path: "/s/workspaces/p", branch: "swarm/sid/p" };
	test("worker contract names the member, adder, workspace and swarm dir; sole-call wait rule", () => {
		const t = workerContract({ name: "parser", addedBy: "lead", workspace: ws, cwd: ws.path, baseDesc: "commit abc", swarmDir: "/s" });
		expect(t).toStartWith("<swarm_worker>\nYou are `parser`");
		expect(t).toContain("`lead` added you");
		expect(t).toContain("default @lead");
		expect(t).toContain("own git worktree at `/s/workspaces/p` on branch `swarm/sid/p`, started from commit abc");
		expect(t).toContain("it must be the only tool");
		expect(t).toContain("Swarm directory (shared files; save screenshots under its shots/ folder): /s");
	});

	test("role block carries SWARM_DIR, DEFAULTS_DIR (narrator) and the skill body without frontmatter", () => {
		const body = skillBody("---\nname: x\nhide: true\n---\n\n# Body\ntext");
		expect(body.trim()).toBe("# Body\ntext");
		const b = roleBlock("narrator", "/s", "/d", body);
		expect(b).toContain("SWARM_DIR=/s\nDEFAULTS_DIR=/d");
		expect(roleBlock("monitor", "/s", "/d", body)).not.toContain("DEFAULTS_DIR");
	});

	test("first message and wake text", () => {
		const board = new Board({ boardMembers: () => [{ name: "p", role: "worker", addedSeq: 0, killedSeq: undefined }] });
		const m = board.append({ seq: 1, agent: "coordinator", text: "@p take the tests", time: "2026-11-20 21:04:10" });
		expect(firstMessage({ name: "p", addedBy: "coordinator", briefSeq: 3, brief: "do it", task: "slice", early: [m] })).toBe(
			"[swarm] You are `p`. Brief from coordinator (board #3):\n\ndo it\n\nYour slice: slice\n\nAlso posted on the board while you were starting:\n#1 coordinator → @you · 21:04:10\n  @p take the tests",
		);
		const w = wakeText({ name: "p", head: 44, reminders: ["Your context was compacted."], notices: ["lexer failed"], posts: [m], more: true, triggerSeq: 57 });
		expect(w).toBe(
			"[swarm] New on the board for you (p) — head #44\n(Your context was compacted.)\n! lexer failed\n#1 coordinator → @you · 21:04:10\n  @p take the tests\nMore posts follow: read_board until \"more\" is false. The post that woke you is #57.\nAct on the posts marked \"→ @you\", post the outcome, then call swarm_wait.",
		);
	});

	test("autobio profile naming, markdown, contract and first message", () => {
		expect(autobioProfileName("parser")).toBe("parser");
		expect(autobioProfileName("sub")).toBe("swarm-sub");
		expect(autobioProfileName("main")).toBe("swarm-main");
		const md = autobioProfileMarkdown({
			name: "sub",
			addedBy: "coordinator",
			brief: "## Role\nOwn parser.\n\n---\n\n## Initial task\nParse tokens.",
			task: "slice 1",
		});
		expect(md).toStartWith('---\nname: "swarm-sub"\ndescription: "Swarm worker sub brief (added by coordinator)"\n---\n\n');
		expect(md).toContain("## Role\nOwn parser.\n\n---\n\n## Initial task\nParse tokens.\n\nYour slice: slice 1\n");

		const contract = workerContract({
			name: "parser",
			addedBy: "coordinator",
			workspace: ws,
			cwd: ws.path,
			baseDesc: "commit abc",
			swarmDir: "/s",
			turnEndStandby: true,
			autobio: true,
		});
		expect(contract).toContain("Core Identity Profile (Foundation Head above)");
		expect(contract).toContain("with autobio enabled, default-mode standby ends the turn so completed turns can fold");
		expect(contract).toContain("Autobiographical context (omp-autobio) is active");
		expect(contract).toContain("skill://autobio");

		const board = new Board({ boardMembers: () => [{ name: "p", role: "worker", addedSeq: 0, killedSeq: undefined }] });
		const m = board.append({ seq: 1, agent: "coordinator", text: "@p heads up", time: "2026-11-20 21:04:10" });
		const fm = firstMessage({ name: "p", addedBy: "coordinator", briefSeq: 3, brief: "SECRET_BRIEF_BODY", task: "SECRET_SLICE", early: [m], autobio: true });
		expect(fm).toBe(
			"[swarm] You are `p`. Begin work on your brief from coordinator (board #3), which is loaded in your Core Identity Profile above.\n\nAlso posted on the board while you were starting:\n#1 coordinator → @you · 21:04:10\n  @p heads up",
		);
		expect(fm).not.toContain("SECRET_BRIEF_BODY");
		expect(fm).not.toContain("SECRET_SLICE");

		const inheritedContract = workerContract({
			name: "branch-a",
			addedBy: "coordinator",
			workspace: ws,
			cwd: ws.path,
			baseDesc: "commit abc",
			swarmDir: "/s",
			turnEndStandby: true,
			autobio: true,
			inheritedPrefix: true,
		});
		expect(inheritedContract).toContain("pinned fork identity marker");
		expect(inheritedContract).toContain("read-only profile");

		const pin = forkPinMarker({
			name: "branch-a",
			addedBy: "coordinator",
			forkSource: "coordinator",
			contract: inheritedContract,
			brief: "Investigate parser.",
			task: "slice A",
			inheritedPrefix: true,
		});
		expect(pin).toContain("[swarm:fork-identity]");
		expect(pin).toContain("<swarm_worker>");
		expect(pin).toContain("Investigate parser.");
		expect(pin).toContain("Your slice: slice A");

		const fmInherited = firstMessage({
			name: "branch-a",
			addedBy: "coordinator",
			briefSeq: 4,
			brief: "Investigate parser.",
			forkSource: "coordinator",
			early: [],
			autobio: true,
			inheritedPrefix: true,
			forkPinned: true,
		});
		expect(fmInherited).toBe(
			"[swarm] You are `branch-a`. Begin work on your brief from coordinator (board #4), which is pinned in your fork identity marker above.",
		);
		expect(fmInherited).not.toContain("Investigate parser.");
	});
});
