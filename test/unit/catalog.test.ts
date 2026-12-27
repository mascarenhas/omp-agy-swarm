// The archive's catalog: which directories are swarms, which one is live, what belongs together,
// and how little of each it reads.

import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { acquireLease, type Lease } from "../../src/board/lock.ts";
import { type CatalogSwarm, describeSwarm, SwarmCatalog } from "../../src/ui/catalog.ts";
import { addPost, Sessions, snapshot, type SwarmSpec, writePointer, writeRoster, writeSwarm } from "../helpers/swarm-dir.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

function sessions(): Sessions {
	const s = new Sessions();
	cleanups.push(() => s.close());
	return s;
}

function hold(dir: string): Lease {
	const lease = acquireLease(dir, "s");
	cleanups.push(() => lease.release());
	return lease;
}

const DAY = 86_400_000;
const T0 = Date.parse("2026-12-01T10:00:00Z");
const done = (over: Partial<SwarmSpec> & { sid: string }): SwarmSpec => ({ posts: [["coordinator", "[done] ok"]], metrics: { outcome: { value: "complete", reason: "" } }, ...over });
const all = (c: SwarmCatalog): CatalogSwarm[] => c.list({ refresh: true, includeScratch: true }).groups.flatMap(g => g.generations);

describe("discovery", () => {
	test("finds every generation and fork base from the sessions directory down to a base directory, and never through a link", () => {
		const s = sessions();
		const base = writeSwarm(s.session("-Code-titan", "s1"), done({ sid: "s1", title: "one" }));
		writeSwarm(join(base, "swarms", "2"), done({ sid: "s1", title: "two" }));
		writePointer(base, "s1", 2);
		writeSwarm(join(base, "by-session", "s2"), done({ sid: "s2", title: "fork" }));
		writeSwarm(s.session("-Code-meta", "s3"), done({ sid: "s3", title: "three" }));
		mkdirSync(join(base, "swarms", "notes"));
		mkdirSync(join(s.session("-Code-meta", "s4"), "empty"));
		symlinkSync(join(s.root, "-Code-titan"), join(s.root, "-Code-linked"));
		symlinkSync(join(base, "swarms", "2"), join(base, "swarms", "3"));
		const linked = s.session("-Code-meta", "s5");
		symlinkSync(join(base, "members.json"), join(linked, "members.json"));
		rmSync(s.session("-Code-meta", "s6"), { recursive: true });
		symlinkSync(base, join(s.file("-Code-meta", "s6").slice(0, -".jsonl".length), "swarm"));

		const titles = (root: string) => all(new SwarmCatalog({ root })).map(x => x.title).sort();
		expect(titles(s.root)).toEqual(["fork", "one", "three", "two"]);
		for (const root of [join(s.root, "-Code-titan"), join(base, ".."), base]) expect([root, titles(root)]).toEqual([root, ["fork", "one", "two"]]);
		expect(titles(join(s.root, "nowhere"))).toEqual([]);
	});

	test("a rotated session is live in its active generation only, though it holds the first one's lock too", () => {
		const s = sessions();
		const base = writeSwarm(s.session("-Code-x", "s1"), done({ sid: "s1" }));
		for (const n of [2, 3]) writeSwarm(join(base, "swarms", String(n)), done({ sid: "s1", startedAt: T0 + n * DAY }));
		writePointer(base, "s1", 3);
		const catalog = new SwarmCatalog({ root: s.root });
		const live = () => all(catalog).map(x => [x.generation, x.status, x.live, x.isCurrent]);
		expect(live()).toEqual([[3, "complete", false, true], [2, "complete", false, false], [1, "complete", false, false]]);
		hold(base);
		const lease = hold(join(base, "swarms", "3"));
		expect(live()).toEqual([[3, "live", true, true], [2, "complete", false, false], [1, "complete", false, false]]);
		const [group] = catalog.list().groups;
		expect(group).toMatchObject({ live: true, status: "live", generationCount: 3 });
		// Nobody can say which generation an unreadable pointer means.
		writeFileSync(join(base, "current.json"), "{ torn");
		expect(live().map(([, , l]) => l)).toEqual([false, false, false]);
		lease.release();
		rmSync(join(base, "current.json"));
		rmSync(join(base, "swarms"), { recursive: true });
		expect(live()).toEqual([[1, "live", true, true]]);
	});

	test("the context of a generation follows a rotation without being asked to scan", () => {
		const s = sessions();
		const base = writeSwarm(s.session("-Code-x", "s1"), { sid: "s1", title: "one", startedAt: T0 });
		hold(base);
		const catalog = new SwarmCatalog({ root: s.root });
		catalog.scan();
		const { id } = describeSwarm(base)!;
		const context = () => {
			const { live, generations } = catalog.context(id)!;
			return [live, generations.map(g => [g.title, g.live, g.current, g.status])];
		};
		expect(context()).toEqual([true, [["one", true, true, "live"]]]);
		const next = writeSwarm(join(base, "swarms", "2"), { sid: "s1", title: "two", startedAt: T0 + DAY });
		hold(next);
		writePointer(base, "s1", 2);
		expect(context()).toEqual([false, [["two", true, true, "live"], ["one", false, false, "stopped"]]]);
		expect(catalog.context("000000000000")).toBeUndefined();
	});

	test("a scan sees new, changed and removed swarms, and leaves everything untouched", () => {
		const s = sessions();
		const dir = writeSwarm(s.session("-Code-x", "s1"), { sid: "s1", title: "before", posts: [["coordinator", "go"]] });
		const catalog = new SwarmCatalog({ root: s.root });
		const files = snapshot(s.root);
		expect(all(catalog)).toMatchObject([{ title: "before", summary: "go", posts: 1 }]);
		expect(snapshot(s.root)).toEqual(files);
		addPost(dir, 2, ["coordinator", "[done] and gone"]);
		writeRoster(dir, { sid: "s1", title: "after", posts: [["", ""], ["", ""]] });
		const added = writeSwarm(s.session("-Code-x", "s2"), { sid: "s2", title: "new" });
		expect(catalog.list().groups).toHaveLength(1); // Recent enough to answer from.
		expect(all(catalog).map(x => [x.title, x.status, x.posts]).sort()).toEqual([["after", "complete", 2], ["new", "stopped", 0]]);
		const { id } = all(catalog).find(x => x.title === "new")!;
		rmSync(added, { recursive: true });
		expect(all(catalog)).toHaveLength(1);
		expect(catalog.find(id)).toBeUndefined();
		const third = describeSwarm(writeSwarm(s.session("-Code-x", "s3"), { sid: "s3" }))!;
		expect(catalog.find(third.id)?.swarm.sessionId).toBe("s3"); // Looked for again before giving up.
	});
});

describe("description", () => {
	const one = (spec: Partial<SwarmSpec>, files: Record<string, unknown> = {}): CatalogSwarm => {
		const s = sessions();
		const dir = writeSwarm(s.session("-Code-x", "s1"), { sid: "s1", ...spec });
		for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
		return describeSwarm(dir)!;
	};

	test("counts, models, spend and times come from the roster and metrics.json", () => {
		const s = sessions();
		const dir = writeSwarm(s.session("-Code-titan", "s1"), {
			sid: "s1",
			title: "Ship\nit \u001b[31mnow",
			cwd: "/home/me/Code/titan",
			posts: [["coordinator", "go"], ["a", "ok"]],
			members: { a: { model: "m/one" }, b: { role: "lead", model: "m/one", killed: true }, n: { role: "narrator", failure: { kind: "error", text: "", at: "", at_seq: 0, count: 1 } }, r: { role: "reviewer", failure: { kind: "error", text: "", at: "", at_seq: 0, count: 1 } } },
			metrics: { mode: "headless", ended_at: new Date(T0 + 2 * DAY).toISOString(), outcome: { value: "complete", reason: "accepted" }, spend: { tokens: 7, cost: 1.5, unknown: "no price" } },
		});
		utimesSync(join(dir, "board.jsonl"), new Date(), new Date(T0 + DAY));
		const swarm = describeSwarm(dir)!;
		expect(swarm).toMatchObject({
			projectKey: "-Code-titan", project: "titan", scratch: false, sessionId: "s1", generation: 1, isCurrent: true, title: "Ship it now", status: "complete", live: false,
			outcome: { value: "complete", reason: "accepted" }, mode: "headless", startedAt: T0, updatedAt: T0 + DAY, endedAt: T0 + 2 * DAY, durationMs: DAY,
			posts: 2, channels: 1, members: 4, roles: { lead: 1, worker: 1, reviewer: 1, narrator: 1, monitor: 0 }, killed: 1, failed: 1,
			tokens: 7, cost: 1.5, spendUnknown: "no price", models: ["mock/coord", "m/one", "mock/worker-a"], memberNames: ["a", "b", "n", "r"], hasPlan: false, hasView: false, hasViewHtml: false,
		});
		expect(swarm.id).toMatch(/^[0-9a-f]{12}$/);
	});

	test("every recorded outcome has a status; without one the last posts decide", () => {
		const statuses = { complete: "complete", complete_with_abandonment: "complete_with_abandonment", incomplete: "incomplete", coordinator_failed: "incomplete", aborted: "abandoned", quiescent_no_done: "stopped" } as const;
		for (const [value, status] of Object.entries(statuses)) expect([value, one({ metrics: { outcome: { value, reason: "" } } }).status as string]).toEqual([value, status]);
		expect(one({ posts: [["coordinator", "[done] all"]] })).toMatchObject({ status: "complete", summary: "all" });
		expect(one({ posts: [["coordinator", "[done] all"], ["w", "wait"]], members: { w: {} } })).toMatchObject({ status: "stopped", summary: "all", outcome: null });
		expect(one({})).toMatchObject({ status: "stopped", title: "Untitled swarm", summary: "", posts: 0 });
	});

	test("the summary is the narrator's or the plan's line, else the [done] text, else the first post", () => {
		const posts: SwarmSpec["posts"] = [["coordinator", "@w **build** it"], ["coordinator", "@w [done]? no"], ["coordinator", "[done] — # Built\n\nand shipped"]];
		expect(one({ posts, members: { w: {} } }, { "view.json": { headline: "Nearly there" }, "plan.json": { goal: { title: "T", line: "L" } } })).toMatchObject({ summary: "Nearly there", title: "T", hasPlan: true, hasView: true });
		expect(one({ posts }, { "plan.json": { goal: { line: "Two steps." } } }).summary).toBe("Two steps.");
		expect(one({ posts }, { "plan.json": "{ torn", "view.html": "<p>" })).toMatchObject({ summary: "Built and shipped", hasPlan: false, hasViewHtml: true });
		expect(one({ posts: posts.slice(0, 1) }).summary).toBe("**build** it");
		expect(one({ posts: [["coordinator", `[done] ${"x".repeat(1000)}`]] }).summary).toHaveLength(280);
	});

	test("at most the end of the board is read, and it need not be a valid one", () => {
		const filler = Array.from({ length: 400 }, (_, i): [string, string] => ["w", `filler ${i} ${"é".repeat(200)}`]);
		const s = sessions();
		const dir = writeSwarm(s.session("-Code-x", "s1"), { sid: "s1", members: { w: {} }, posts: [...filler, ["coordinator", "[done] at last"]] });
		expect(describeSwarm(dir)).toMatchObject({ status: "complete", summary: "at last", posts: 401 });
		for (let i = 0; i < 200; i++) addPost(dir, 402 + i, ["w", `news ${i} ${"y".repeat(200)}`]);
		expect(describeSwarm(dir)?.summary).toStartWith("news 199"); // The [done] is out of reach now.
		writeFileSync(join(dir, "board.jsonl"), "\0garbage\n{\n");
		expect(describeSwarm(dir)).toMatchObject({ status: "stopped", summary: "" });
		writeFileSync(join(dir, "members.json"), "[]");
		expect(describeSwarm(dir)).toBeUndefined();
	});
});

describe("grouping", () => {
	test("sessions that continue or fork another belong together, through a parent without a swarm too; siblings of nothing do not", () => {
		const s = sessions();
		const add = (sid: string, day: number, parent?: string, bucket = "-Code-x") => writeSwarm(s.session(bucket, sid, parent), done({ sid, title: sid, startedAt: T0 + day * DAY }));
		const first = add("a1", 0);
		writeSwarm(join(first, "swarms", "2"), done({ sid: "a1", title: "a1 g2", startedAt: T0 + DAY }));
		writePointer(first, "a1", 2);
		s.session("-Code-x", "between", s.file("-Code-x", "a1"));
		add("a2", 2, "between"); // By id, as omp's /fork writes it.
		add("a3", 3, s.file("-Code-x", "a2"), "-Code-y"); // By path, as a rollover writes it.
		s.session("-Code-x", "bare");
		add("b1", 4, "bare");
		add("b2", 5, "bare");
		const { groups, totals, projects } = new SwarmCatalog({ root: s.root }).list();
		expect(groups.map(g => g.generations.map(x => x.title)).sort()).toEqual([["a3", "a2", "a1 g2", "a1"], ["b1"], ["b2"]]);
		expect(totals).toMatchObject({ groups: 3, swarms: 6 });
		const lineage = groups.find(g => g.generationCount === 4)!;
		// It counts in every project it has a swarm in.
		expect(projects.map(p => [p.key, p.swarms, p.groups])).toEqual([["-Code-x", 5, 3], ["-Code-y", 1, 1]]);
		expect(lineage).toMatchObject({ title: "a3", projectKey: "-Code-y", startedAt: T0, totalPosts: 4, latestId: lineage.generations[0]!.id });
		expect(new Set(lineage.generations.map(x => x.lineageId))).toEqual(new Set([lineage.id]));
		// The id stays when the lineage grows.
		add("a4", 9, s.file("-Code-y", "a3"));
		expect(new SwarmCatalog({ root: s.root }).list().groups.find(g => g.generationCount === 5)?.id).toBe(lineage.id);
	});

	test("a parent that turns up late joins its continuations on the next scan", () => {
		const s = sessions();
		for (const parent of ["p", s.file("-Code-x", "p")]) {
			const child = s.session("-Code-x", "c", parent);
			writeSwarm(child, done({ sid: "c", startedAt: T0 + DAY }));
			const catalog = new SwarmCatalog({ root: s.root });
			expect(catalog.list().groups).toHaveLength(1);
			writeSwarm(s.session("-Code-x", "p"), done({ sid: "p" }));
			expect(catalog.list({ refresh: true }).groups.map(g => g.generations.map(x => x.sessionId))).toEqual([["c", "p"]]);
			rmSync(join(s.root, "-Code-x"), { recursive: true });
		}
	});

	test("the copy of its parent's swarms that a fork starts with is not listed again", () => {
		for (const [parent, child] of [["a", "b"], ["b", "a"]] as const) {
			const s = sessions();
			const original = writeSwarm(s.session("-Code-x", parent), done({ sid: parent, title: "parent" }));
			const copy = s.session("-Code-x", child, parent);
			cpSync(original, copy, { recursive: true });
			writeSwarm(join(copy, "by-session", child), done({ sid: child, title: "child", startedAt: T0 + DAY }));
			const catalog = new SwarmCatalog({ root: s.root });
			expect(all(catalog).map(x => x.title)).toEqual(["child", "parent"]);
			expect(catalog.find(all(catalog)[1]!.id)?.dir).toBe(original);
			// Of a parent that is gone, the copy is all there is.
			renameSync(join(original, ".."), join(s.root, "gone"));
			rmSync(join(s.root, "gone"), { recursive: true });
			expect(all(catalog).map(x => x.title)).toEqual(["child", "parent"]);
		}
	});

	test("temporary projects are hidden but counted, and a filter keeps matching projects only", () => {
		const s = sessions();
		const add = (bucket: string, sid: string, cwd: string) => writeSwarm(s.session(bucket, sid), done({ sid, cwd, metrics: { spend: { tokens: 10, cost: 1 } } }));
		add("-Code-titan", "t1", "/me/Code/titan");
		add("-Code-titan", "t2", "/me/Code/titan/sub"); // Its session moved elsewhere.
		add("-Code-Dark Sun", "d1", "/me/Code/Dark Sun");
		add("-tmp-smoke-1", "x1", "/tmp/smoke-1");
		const catalog = new SwarmCatalog({ root: s.root });
		const list = catalog.list();
		expect(list).toMatchObject({ mode: "catalog", includeScratchDefault: false, includeScratch: false, scratchCount: 1, projectFilter: null, totals: { groups: 3, swarms: 3, live: 0, posts: 3, tokens: 30, cost: 3 } });
		expect(list.projects).toEqual([
			{ key: "-Code-Dark Sun", label: "Dark Sun", swarms: 1, groups: 1, live: 0, scratch: false },
			{ key: "-Code-titan", label: "titan", swarms: 2, groups: 2, live: 0, scratch: false },
		]);
		const shown = catalog.list({ includeScratch: true });
		expect(shown).toMatchObject({ includeScratch: true, includeScratchDefault: false, totals: { swarms: 4 } });
		expect(shown.projects.at(-1)).toMatchObject({ key: "-tmp-smoke-1", label: "smoke-1", scratch: true });
		expect(new SwarmCatalog({ root: s.root, includeScratch: true }).list().totals.swarms).toBe(4);
		expect(new SwarmCatalog({ root: join(s.root, "-tmp-smoke-1") }).list().totals.swarms).toBe(1);

		const titan = new SwarmCatalog({ root: s.root, projectFilter: "TITAN" });
		expect(titan.list()).toMatchObject({ projectFilter: "TITAN", scratchCount: 0, totals: { swarms: 2 } });
		expect(titan.find(all(catalog).find(x => x.project === "Dark Sun")!.id)).toBeUndefined();
	});

	test("two projects never share a label, and no response names a swarm's directory", () => {
		const s = sessions();
		for (const [bucket, sid] of [["-Code-app", "a"], ["-Work-app", "b"]] as const) writeSwarm(s.session(bucket, sid), done({ sid, cwd: "/me/app" }));
		const list = new SwarmCatalog({ root: s.root }).list();
		expect(list.projects.map(p => p.label)).toEqual(["Code-app", "Work-app"]);
		expect(JSON.stringify({ ...list, root: "" })).not.toContain(s.root);
		expect(new SwarmCatalog({ root: join(homedir(), "no", "such") }).list().root).toBe("~/no/such");
	});
});
