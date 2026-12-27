// §2 dependency rules, web asset hygiene, package pins, and the worker prompt contract texts.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { YAML } from "bun";
import { Board } from "../../src/board/board.ts";
import { MEMBER_ROLES } from "../../src/board/roles.ts";
import { SUPPORTED_HOST } from "../../src/env.ts";
import { autobioProfileMarkdown, autobioProfileName, firstMessage, forkPinMarker, roleBlock, skillBody, wakeText, workerContract } from "../../src/runtime/prompts.ts";
import { REPO } from "../helpers/harness.ts";

const SRC = join(REPO, "src");

function files(dir: string, ext?: string): string[] {
	const out: string[] = [];
	for (const e of readdirSync(dir)) {
		const p = join(dir, e);
		if (statSync(p).isDirectory()) out.push(...files(p, ext));
		else if (!ext || p.endsWith(ext)) out.push(p);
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
	const all = files(SRC, ".ts");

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
					expect(file.startsWith("ui/tui/")).toBe(true);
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

	test("the standalone viewer runs without omp: nothing it loads imports the host or the runtime", () => {
		const loaded = new Set<string>();
		const load = (file: string): void => {
			if (loaded.has(file)) return;
			loaded.add(file);
			for (const i of imports(file)) {
				if (i.typeOnly || isBuiltin(i.spec)) continue;
				expect([relative(REPO, file), i.spec]).toEqual([relative(REPO, file), expect.stringMatching(/^\./)]);
				load(join(dirname(file), i.spec));
			}
		};
		load(join(REPO, "bin", "omp-swarm-ui.ts"));
		const names = [...loaded].map(rel);
		expect(names).toContain("ui/disk-model.ts");
		expect(names.filter(n => n.startsWith("runtime/") || n.startsWith("tools/") || n.startsWith("ui/tui/"))).toEqual([]);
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

describe("web files", () => {
	const web = join(REPO, "web");
	const all = files(web);
	const texts = all.filter(f => /\.(?:html|css|js|svg)$/.test(f));

	test("web/ holds only file types the board serves, and nothing vendored", () => {
		const served: Record<string, true> = { ".html": true, ".js": true, ".css": true, ".svg": true, ".png": true, ".webp": true };
		for (const f of all) {
			expect([relative(web, f), Object.hasOwn(served, extname(f))]).toEqual([relative(web, f), true]);
			expect(relative(web, f)).not.toMatch(/(?:^|\/)(?:vendor|node_modules)\//);
		}
		expect(all.filter(f => f.endsWith(".html")).map(f => relative(web, f)).sort()).toEqual(["catalog.html", "index.html"]);
		// Images are preloaded into memory with the scripts.
		expect(all.reduce((bytes, f) => bytes + statSync(f).size, 0)).toBeLessThan(1024 * 1024);
	});

	test("no web file loads anything remote or carries an HTML-string or code-string sink", () => {
		for (const f of texts) {
			const text = readFileSync(f, "utf8").replaceAll("http://www.w3.org/", ""); // XML namespaces are names, not requests.
			const name = relative(web, f);
			// The two hosts a narrator may link to are compared as host names, never as URLs.
			expect([name, text.match(/(?:https?:)?\/\/[a-z0-9-]+\.[a-z0-9.-]+/gi)]).toEqual([name, null]);
			expect([name, /@import|\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|srcdoc)\b|\beval\(|new Function\(/.exec(text)?.[0]]).toEqual([name, undefined]);
		}
	});

	test.each(["index.html", "catalog.html"])("%s has no inline script, style or handler, and every file it names exists", page => {
		const html = readFileSync(join(web, page), "utf8");
		expect(html).not.toMatch(/<style|\sstyle=|\son[a-z]+=|javascript:/i);
		for (const [tag] of html.matchAll(/<script\b[^>]*>/g)) expect(tag).toMatch(/\ssrc="\//);
		const named = [...html.matchAll(/\s(?:src|href)="(\/[^"#?]+)/g)].map(m => m[1]!);
		expect(named.length).toBeGreaterThan(0);
		const present = new Set(all.map(f => `/${relative(web, f)}`));
		for (const path of named) expect([path, present.has(path)]).toEqual([path, true]);
	});
});

describe("package", () => {
	test("stays private while its history holds Antigravity files; NOTICE.md records what replaced them", () => {
		const notice = readFileSync(join(REPO, "NOTICE.md"), "utf8");
		const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
		for (const replaced of ["src/board/channels.ts", "skills/"]) expect(notice).toContain(replaced);
		expect(notice).not.toMatch(/^#+ .*derived from/im);
		expect(notice).not.toContain("web/vendor");
		// The upstream file that an old test compared against must not become a dependency again.
		for (const doc of [notice, readFileSync(join(REPO, "README.md"), "utf8")]) expect(doc).not.toContain("AGY_SWARM_REF");
		expect(pkg.private).toBe(true);
		expect(pkg.omp.extensions).toEqual(["./src/index.ts"]);
		expect(pkg.pi.extensions).toEqual(["./src/index.ts"]);
		expect(pkg.bin).toEqual({ "omp-swarm-ui": "./bin/omp-swarm-ui.ts" });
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
});

describe("skills", () => {
	const root = join(REPO, "skills");
	const skills = readdirSync(root).map(dir => {
		const text = readFileSync(join(root, dir, "SKILL.md"), "utf8");
		return { dir, meta: YAML.parse(/^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "") as Record<string, unknown>, body: skillBody(text).trim() };
	});

	test("each is named after its folder and has a description and a body", () => {
		for (const { dir, meta, body } of skills)
			expect([dir, meta?.name, typeof meta?.description === "string" && meta.description.length > 0, body.length > 0]).toEqual([dir, dir, true, true]);
	});

	test("every role but worker has one, and exactly those are hidden from the skill list", () => {
		const roles = MEMBER_ROLES.filter(r => r !== "worker").map(r => `swarm_${r}`);
		expect(skills.filter(s => s.meta?.hide === true).map(s => s.dir).sort()).toEqual(roles.sort());
	});
});

describe("prompts", () => {
	const ws = { mode: "share" as const, path: "/s/workspaces/p", branch: "swarm/sid/p" };
	test("worker contract names the member, adder, workspace and swarm dir, and says how to wait", () => {
		const t = workerContract({ name: "parser", addedBy: "lead", workspace: ws, cwd: ws.path, baseDesc: "commit abc", swarmDir: "/s" });
		expect(t).toStartWith("<swarm_worker>\nYou are `parser`");
		expect(t).toContain("`lead` added you");
		expect(t).toContain("default @lead");
		expect(t).toContain("own git worktree at `/s/workspaces/p` on branch `swarm/sid/p`, started from commit abc");
		expect(t).toContain("nothing left to do, end your turn");
		expect(t).not.toContain("sleep 180 &");
		expect(workerContract({ name: "parser", addedBy: "lead", workspace: ws, cwd: ws.path, baseDesc: "commit abc", swarmDir: "/s", backgroundJobs: true })).toContain("sleep 180 &");
		expect(t).toContain("Swarm directory (shared files; save screenshots under its shots/ folder): /s");
	});

	test("role block: a watching role replaces rules 2–6 and gets its directories, a working role adds to the rules", () => {
		const body = skillBody("---\nname: x\nhide: true\n---\n\n# Body\ntext");
		expect(body.trim()).toBe("# Body\ntext");
		const replaces = "This role replaces rules 2–6 above.\nSWARM_DIR=/s\n";
		expect(roleBlock("narrator", "/s", "/d", body)).toBe(`<swarm_role name="narrator">\n${replaces}DEFAULTS_DIR=/d\n# Body\ntext\n</swarm_role>`);
		expect(roleBlock("monitor", "/s", "/d", body)).toBe(`<swarm_role name="monitor">\n${replaces}# Body\ntext\n</swarm_role>`);
		for (const role of ["lead", "reviewer"] as const)
			expect(roleBlock(role, "/s", "/d", body)).toBe(`<swarm_role name="${role}">\nThis role adds to the rules above; all of them still apply.\n# Body\ntext\n</swarm_role>`);
	});

	test("first message and wake text", () => {
		const board = new Board({ boardMembers: () => [{ name: "p", role: "worker", addedSeq: 0, killedSeq: undefined }] });
		const m = board.append({ seq: 1, agent: "coordinator", text: "@p take the tests", time: "2026-11-20 21:04:10" });
		expect(firstMessage({ name: "p", addedBy: "coordinator", briefSeq: 3, brief: "do it", task: "slice", early: [m] })).toBe(
			"[swarm] You are `p`. Brief from coordinator (board #3):\n\ndo it\n\nYour slice: slice\n\nAlso posted on the board while you were starting:\n#1 coordinator → @you · 21:04:10\n  @p take the tests",
		);
		const w = wakeText({ name: "p", head: 44, reminders: ["Your context was compacted."], notices: ["lexer failed"], posts: [m], more: true, triggerSeq: 57 });
		expect(w).toBe(
			"[swarm] New on the board for you (p) — head #44\n(Your context was compacted.)\n! lexer failed\n#1 coordinator → @you · 21:04:10\n  @p take the tests\nMore posts follow: read_board until \"more\" is false. The post that woke you is #57.\nAct on the posts marked \"→ @you\", post the outcome, then end your turn.",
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
			autobio: true,
		});
		expect(contract).toContain("Core Identity Profile (Foundation Head above)");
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
			autobio: true,
			inheritedPrefix: true,
		});
		expect(inheritedContract).toContain("pinned fork identity marker");
		expect(inheritedContract).toContain("read-only profile");

		const pin = forkPinMarker({
			name: "branch-a",
			role: "worker",
			addedBy: "coordinator",
			forkSource: "coordinator",
			forkPaths: { inherited: ["/repo"], own: ws.path },
			contract: inheritedContract,
			brief: "Investigate parser.",
			task: "slice A",
			inheritedPrefix: true,
		});
		expect(pin).toContain("[swarm:fork-identity]");
		expect(pin).toContain("Your role is `worker`. Every `<swarm_worker>`, `<swarm_role>` and fork-identity block above this marker describes an earlier member");
		expect(pin).toContain(`written in \`/repo\`, but you work in \`${ws.path}\`.`);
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

		const externalContract = workerContract({
			name: "aster",
			addedBy: "coordinator",
			workspace: ws,
			cwd: ws.path,
			baseDesc: "commit abc",
			swarmDir: "/s",
			autobio: true,
			externalProfile: true,
		});
		expect(externalContract).toContain("Your brief is your first message and is also on the board (your enduring Core Identity Profile lives separately in the Foundation Head above)");
		expect(externalContract).toContain("writable via `autobio_profile`");

		const fmExternalFresh = firstMessage({
			name: "aster",
			addedBy: "coordinator",
			briefSeq: 5,
			brief: "Review the new parser.",
			early: [],
			autobio: true,
			externalProfile: true,
		});
		expect(fmExternalFresh).toBe("[swarm] You are `aster`. Brief from coordinator (board #5):\n\nReview the new parser.");

		const fmExternalContinued = firstMessage({
			name: "aster",
			addedBy: "coordinator",
			briefSeq: 6,
			brief: "Continue reviewing parser v2.",
			forkSource: "g17/rev-astra-2",
			forkPaths: { inherited: ["/old-repo"], own: ws.path },
			early: [],
			autobio: true,
			externalProfile: true,
			forkArchived: true,
		});
		expect(fmExternalContinued).toContain("Continuing your conversation from `g17/rev-astra-2` in this new swarm.");
		expect(fmExternalContinued).toContain(`written in \`/old-repo\`, but you work in \`${ws.path}\`.`);
		expect(fmExternalContinued).toContain("[swarm] You are `aster`. Brief from coordinator (board #6):\n\nContinue reviewing parser v2.");

		const fmExternalLiveFork = firstMessage({
			name: "aster",
			addedBy: "coordinator",
			briefSeq: 7,
			brief: "Fresh fork from live peer.",
			forkSource: "peer",
			early: [],
			autobio: true,
			externalProfile: true,
			forkArchived: false,
		});
		expect(fmExternalLiveFork).toContain("You were forked from `peer`'s conversation; everything above is its history, not yours.");
		expect(fmExternalLiveFork).not.toContain("in this new swarm");
	});
});
