// The read model over a swarm directory alone: it must tell what the session's own model told,
// follow a swarm another process is running, and never touch what it reads.

import { afterEach, beforeAll, afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dlopen } from "bun:ffi";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLease, acquireSharedLease, canProbeLocksWithoutLocking, isLeaseHeld, type Lease } from "../../src/board/lock.ts";
import { TIMING } from "../../src/env.ts";
import { RuntimeReadModel } from "../../src/runtime/read-model.ts";
import { DiskReadModel } from "../../src/ui/disk-model.ts";
import { project, type SwarmReadModel } from "../../src/ui/model.ts";
import { WebState } from "../../src/ui/web/state.ts";
import { fastTimers, Harness, REPO, until } from "../helpers/harness.ts";
import { addPost, postLine, replaceFile, Sessions, snapshot, type SwarmSpec, writePointer, writeRoster, writeSwarm, writeTranscript } from "../helpers/swarm-dir.ts";

const timing = { ...TIMING };
const cleanups: (() => void | Promise<void>)[] = [];

beforeAll(() => fastTimers({ uiFilePollMs: 10 }));
afterAll(() => void Object.assign(TIMING, timing));
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "swarm-disk-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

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

const rings = (m: SwarmReadModel) => m.messages().map(p => [p.seq, [...p.ring.mentions].sort(), [...p.ring.sees].sort()]);
const states = (m: SwarmReadModel) => Object.fromEntries(m.members().map(x => [x.name, x.state]));

describe("fidelity", () => {
	test("tells of a swarm with groups, channels, kills and unread posts what its own session tells", async () => {
		const h = new Harness({ mode: "tui" });
		cleanups.push(() => h.close());
		for (const name of ["lib-1", "lib-2", "gone"]) await h.swarm({ action: "add", name, brief: `${name} brief` });
		await until(() => [...h.rt.members.values()].every(m => !m.op && m.phase !== "working"), 2000, "workers idle");
		h.rt.createChannel(h.rt.coordinator, "docs", "manuals");
		h.rt.subscribe(h.rt.coordinator, "subscribe", "docs", [h.member("lib-2")]);
		await h.post("@lib both of you");
		await h.post("@#docs readers", "docs");
		await h.swarm({ action: "kill", name: "gone" });
		await h.post("@all without the one that is gone\nProgress: half way");
		await until(() => [...h.rt.members.values()].every(m => m.phase !== "working" && !m.delivery), 2000, "quiet");
		h.rt.flushStructural();
		h.rt.writeMetrics();

		const own = new RuntimeReadModel(h.rt);
		const disk = new DiskReadModel(h.dir);
		expect(disk.live).toBe(true);
		expect(disk.messages()).toEqual(own.messages());
		expect(rings(disk)).toEqual(rings(own));
		expect(disk.channels()).toEqual(own.channels());
		const told = (m: SwarmReadModel) => m.members().map(({ detail: _d, activity: _a, activityKind: _k, lastEventAt: _l, liveAgentId: _i, ...rest }) => rest);
		expect(told(disk)).toEqual(told(own));
		for (const key of ["sid", "title", "mode", "head", "swarmDir"] as const) expect(disk[key]).toBe(own[key]);
		expect(disk.spend()).toEqual(own.spend());
		expect(disk.coordinatorCursor()).toBe(own.coordinatorCursor());
		expect(disk.messages().map(m => disk.addressees(m))).toEqual(own.messages().map(m => own.addressees(m)));
		expect(project(disk).reel).toEqual(project(own).reel);
		expect(project(disk).unaddressed).toEqual(project(own).unaddressed);
	});

	test("a finished swarm keeps its outcome; without metrics.json the last [done] and the roster decide", () => {
		const members = { a: { stats: { steps: 2, tokens: 10, cost: 0.5, scout_tokens: 5, scout_cost: 0.25 } }, dead: { killed: true, killed_seq: 1 }, bad: { failure: { kind: "quota" as const, text: "429", at: "", at_seq: 1, count: 1 } } };
		const base: SwarmSpec = { sid: "s", members, posts: [["coordinator", "@a go"], ["a", "@coordinator [done] ok"], ["coordinator", "[done] shipped"]] };
		const of = (over: Partial<SwarmSpec>) => new DiskReadModel(writeSwarm(tmp(), { ...base, ...over }));

		const inferred = of({});
		expect(inferred.outcome()?.value).toBe("complete");
		expect(states(inferred)).toEqual({ coordinator: "waiting", a: "waiting", dead: "killed", bad: "stopped" });
		expect(inferred.spend()).toEqual({ tokens: 15, cost: 0.75, ceiling: null });
		expect(inferred.attention()).toMatchObject([{ kind: "quota", member: "bad" }]);
		expect(inferred.restored()).toBeNull();

		const recorded = of({ metrics: { mode: "headless", outcome: { value: "incomplete", reason: "deadline" }, spend: { tokens: 99, cost: 2, ceiling: 5, unknown: "a price" } } });
		expect(recorded.outcome()).toEqual({ value: "incomplete", reason: "deadline" });
		expect(recorded.mode).toBe("headless");
		expect(recorded.spend()).toEqual({ tokens: 99, cost: 2, ceiling: 5, unknown: "a price" });
		expect(states(recorded).a).toBe("stopped");

		// A [done] that calls on someone, or that work followed, ended nothing.
		for (const last of [["coordinator", "@a [done]? not yet"], ["coordinator", "[done] with this, @a go on"], ["a", "one more thing"]] as const) {
			const open = of({ posts: [...base.posts!, [...last]] });
			expect([last[1], open.outcome()]).toEqual([last[1], null]);
			expect(states(open).a).toBe("stopped");
		}
		expect(of({ posts: [["coordinator", "[done] rest dropped", { finish: { abandon: true, abandoned: [] } }]] }).outcome()?.value).toBe("complete_with_abandonment");
	});

	test("wrongly typed metadata never throws, and only a missing roster refuses to open", () => {
		const dir = writeSwarm(tmp(), { sid: "s", posts: [["coordinator", "hi"]] });
		for (const junk of [null, 1, "x", [], {}, { failure: 1, stats: "x", workspace: 3, addressed_read_seqs: ["x"], channels: [1, "docs"], role: "wizard" }]) {
			replaceFile(join(dir, "members.json"), JSON.stringify({ version: 1, id: "s", members: { coordinator: junk, w: junk } }));
			writeFileSync(join(dir, "metrics.json"), JSON.stringify({ members: junk, coordinator: junk, outcome: junk, spend: junk, retained_workspaces: junk }));
			const model = new DiskReadModel(dir);
			expect(() => [model.members(), model.attention(), model.spend(), model.outcome(), model.transcript("w"), project(model)]).not.toThrow();
		}
		unlinkSync(join(dir, "members.json"));
		expect(() => new DiskReadModel(dir)).toThrow("members.json");
	});
});

describe("following a running swarm", () => {
	const spec: SwarmSpec = { sid: "s", members: { a: {} }, posts: [["coordinator", "@a go"]] };

	test("takes in complete lines only, and nothing changes when nothing was written", () => {
		const dir = writeSwarm(tmp(), spec);
		hold(dir);
		const model = new DiskReadModel(dir);
		const { version } = model;
		const messages = model.messages();
		expect(model.version).toBe(version);
		const line = postLine(2, ["a", "@coordinator half ünd half"]);
		const cut = Buffer.from(line).indexOf(0xc3) + 1; // Inside the ü.
		appendFileSync(join(dir, "board.jsonl"), Buffer.from(line).subarray(0, cut));
		void model.version;
		expect(model.head).toBe(1);
		appendFileSync(join(dir, "board.jsonl"), Buffer.from(line).subarray(cut));
		expect(model.version).toBeGreaterThan(version);
		expect(model.messages().at(-1)?.text).toBe("@coordinator half ünd half");
		expect(model.messages()).toBe(messages); // The same log, so readers go on from where they were.
	});

	test("a last line without its newline is a post only once nobody can be writing it", () => {
		const dir = writeSwarm(tmp(), spec);
		appendFileSync(join(dir, "board.jsonl"), postLine(2, ["a", "whole"]).trimEnd());
		const lease = hold(dir);
		expect(new DiskReadModel(dir).head).toBe(1);
		lease.release();
		const model = new DiskReadModel(dir);
		expect(model.head).toBe(2);
		// The next session restores the newline and goes on.
		appendFileSync(join(dir, "board.jsonl"), `\n${postLine(3, ["a", "next"])}`);
		void model.version;
		expect(model.messages().map(m => m.text)).toEqual(["@a go", "whole", "next"]);
		expect(model.attention()).toEqual([]);
	});

	test("a member added while watching is rung by its brief, however late its roster entry is seen", () => {
		for (const rosterFirst of [true, false]) {
			const dir = writeSwarm(tmp(), spec);
			hold(dir);
			const model = new DiskReadModel(dir);
			const steps = [() => writeRoster(dir, { ...spec, members: { a: {}, b: { added_seq: 1 } } }), () => addPost(dir, 2, ["coordinator", "@b your brief"])];
			for (const step of rosterFirst ? steps : steps.reverse()) {
				step();
				void model.version;
			}
			expect([rosterFirst, [...model.messages()[1]!.ring.mentions]]).toEqual([rosterFirst, ["b"]]);
			expect([...model.messages()[0]!.ring.sees]).toEqual(["a"]);
			expect(model.members().find(m => m.name === "b")?.owed).toBe(1);
		}
	});

	test("a replaced, shortened or rewritten board is read anew; a damaged one is shown up to the damage", () => {
		const dir = writeSwarm(tmp(), { ...spec, posts: [["coordinator", "one"], ["a", "two"], ["a", "three"]] });
		const path = join(dir, "board.jsonl");
		const model = new DiskReadModel(dir);
		const texts = () => {
			void model.version;
			return model.messages().map(m => m.text);
		};
		replaceFile(path, postLine(1, ["a", "another file, and a longer one than before ".repeat(20)]));
		expect(texts()).toHaveLength(1);
		writeFileSync(path, postLine(1, ["a", "short"]));
		expect(texts()).toEqual(["short"]);
		writeFileSync(path, ["in", "place", "longer"].map((t, i) => postLine(i + 1, ["a", t])).join(""));
		expect(texts()).toEqual(["in", "place", "longer"]);
		appendFileSync(path, `{"seq":9}\n${postLine(5, ["a", "beyond"])}`);
		expect(texts()).toEqual(["in", "place", "longer"]);
		expect(model.attention()).toMatchObject([{ kind: "storage", detail: "board.jsonl does not continue with post #4" }]);
		truncateSync(path, 0);
		expect(texts()).toEqual([]);
		expect(model.attention()).toEqual([]);
	});

	test("a rewrite that keeps the length, or everything's place, is still noticed and starts a new epoch", () => {
		const dir = writeSwarm(tmp(), { ...spec, posts: [["a", "one"]] });
		const path = join(dir, "board.jsonl");
		const model = new DiskReadModel(dir);
		const state = new WebState(model, []);
		const read = () => {
			state.sync();
			return [state.epoch, model.messages().map(m => m.text)] as const;
		};
		const write = (texts: string[], at: number) => {
			writeFileSync(path, texts.map((t, i) => postLine(i + 1, ["a", t])).join(""));
			utimesSync(path, at, at);
		};
		const [first] = read();
		write(["two"], 1000);
		const [second, texts] = read();
		expect(texts).toEqual(["two"]);
		expect(second).not.toBe(first);
		write(["two"], 2000); // Only its time changed.
		appendFileSync(path, postLine(2, ["a", "after"]));
		expect(read()).toEqual([second, ["two", "after"]]);
		write(["six", "after", "more"], 3000); // Rewritten and grown between two looks.
		const [third, grown] = read();
		expect(grown).toEqual(["six", "after", "more"]);
		expect(third).not.toBe(second);
		// The same behind a long first part, where only the end of what was read differs.
		const long = Array.from({ length: 40 }, () => "x".repeat(500));
		write([...long, "one"], 4000);
		const [fourth] = read();
		write([...long, "two", "more"], 5000);
		const [fifth, last] = read();
		expect(last.slice(-2)).toEqual(["two", "more"]);
		expect(fifth).not.toBe(fourth);
	});

	test("damage is reported as soon as it is there, even before any post, and forgotten with it", () => {
		const dir = writeSwarm(tmp(), spec);
		const path = join(dir, "board.jsonl");
		writeFileSync(path, "");
		const model = new DiskReadModel(dir);
		const state = new WebState(model, []);
		const warned = () => {
			state.sync();
			return state.overviewJson().includes("does not continue with post #1");
		};
		expect(warned()).toBe(false);
		writeFileSync(path, "{ broken\n");
		expect(warned()).toBe(true);
		writeFileSync(path, "");
		expect(warned()).toBe(false);
		writeFileSync(path, "{ broken\n");
		expect(warned()).toBe(true);
		writeFileSync(path, postLine(1, ["a", "mended"]));
		expect(warned()).toBe(false);
		expect(model.head).toBe(1);
	});

	test("a rotation is heard of without a single new post", async () => {
		const base = writeSwarm(tmp(), spec);
		hold(base);
		const model = new DiskReadModel(base);
		expect(model.live).toBe(true);
		const { contextKey } = model;
		let heard = 0;
		model.onChange(() => heard++);
		cleanups.push(() => model.dispose());
		writeSwarm(join(base, "swarms", "2"), spec);
		writePointer(base, "s", 2);
		await until(() => heard > 0, 1000, "the rotation");
		expect(model.live).toBe(false);
		expect(model.contextKey).not.toBe(contextKey);
		// The next one changes nothing about this generation, but its place among the others.
		heard = 0;
		writeSwarm(join(base, "swarms", "3"), spec);
		writePointer(base, "s", 3);
		await until(() => heard > 0, 1000, "the second rotation");
	});

	test("member states follow the lease and what the session last wrote", async () => {
		const dir = writeSwarm(tmp(), { ...spec, members: { a: {}, b: {}, c: {} }, metrics: { members: { b: { state: "working" }, c: { state: "stopped" } } } });
		const lease = hold(dir);
		const model = new DiskReadModel(dir);
		expect(states(model)).toEqual({ coordinator: "waiting", a: "waiting", b: "working", c: "stopped" });
		writeRoster(dir, { ...spec, members: { a: { pending_delivery: { id: "d", kind: "wake", through: 1 } }, b: {}, c: {} } });
		void model.version;
		expect(states(model).a).toBe("working");
		lease.release();
		await until(() => !model.live, 1000, "the lease seen gone");
		expect(states(model)).toEqual({ coordinator: "stopped", a: "stopped", b: "stopped", c: "stopped" });
	});

	test("listeners hear of posts, view files and transcripts; the files are polled only while someone listens", async () => {
		const dir = writeSwarm(tmp(), { ...spec, members: { a: { session_file: "a.jsonl" } } });
		hold(dir);
		const transcript = join(dir, "sessions", "a.jsonl");
		writeTranscript(transcript, "a", ["one"]);
		const model = new DiskReadModel(dir);
		let heard = 0;
		const listener = (): void => void heard++;
		const off = model.onChange(listener);
		const other = model.onChange(listener);
		off(); // Leaves the other subscription alone.
		const writes = [
			() => addPost(dir, 2, ["a", "news"]),
			() => writeFileSync(join(dir, "view.json"), "{}"),
			() => writeTranscript(transcript, "a", ["one", "two"]),
		];
		for (const write of writes) {
			const before = heard;
			write();
			await until(() => heard > before, 1000, "the listener told");
		}
		await Bun.sleep(40);
		const quiet = heard;
		await Bun.sleep(40);
		expect(heard).toBe(quiet);
		other();
		addPost(dir, 3, ["a", "unheard"]);
		await Bun.sleep(40);
		expect(heard).toBe(quiet);
		model.onChange(listener);
		model.dispose();
		addPost(dir, 4, ["a", "unheard too"]);
		await Bun.sleep(40);
		expect(heard).toBe(quiet);
	});
});

describe("transcripts", () => {
	const text = (m: SwarmReadModel, name: string) => m.transcript(name)?.page({}).items.map(i => i.text);

	test("the coordinator's is its session's, from the first generation, a later one or a fork's own base", () => {
		const s = sessions();
		const base = s.session("-Code-x", "s1");
		const bases = [base, join(base, "swarms", "2"), join(base, "by-session", "s1"), join(base, "by-session", "s1", "swarms", "4")];
		for (const dir of bases) {
			writeSwarm(dir, { sid: "s1" });
			expect([dir, text(new DiskReadModel(dir), "coordinator")]).toEqual([dir, ["the coordinator's step"]]);
		}
		// Copied into another session by a fork, or kept somewhere else: the file next to it is not this swarm's.
		expect(text(new DiskReadModel(writeSwarm(s.session("-Code-x", "s2"), { sid: "s1" })), "coordinator")).toBeUndefined();
		expect(text(new DiskReadModel(writeSwarm(tmp(), { sid: "s1" })), "coordinator")).toBeUndefined();
	});

	test("only regular files inside the swarm's sessions folder are opened, checked on every request", () => {
		const s = sessions();
		const dir = writeSwarm(s.session("-Code-x", "s1"), { sid: "s1", members: { a: { session_file: "a.jsonl" }, up: { session_file: "../../outside.jsonl" }, none: {} } });
		const outside = join(s.root, "outside.jsonl");
		writeTranscript(outside, "o", ["secret"]);
		writeTranscript(join(dir, "sessions", "a.jsonl"), "a", ["mine"]);
		const model = new DiskReadModel(dir);
		expect(text(model, "a")).toEqual(["mine"]);
		for (const name of ["up", "none", "stranger", "__proto__"]) expect([name, model.transcript(name)]).toEqual([name, undefined]);
		unlinkSync(join(dir, "sessions", "a.jsonl"));
		symlinkSync(outside, join(dir, "sessions", "a.jsonl"));
		expect(model.transcript("a")).toBeUndefined();
		rmSync(join(dir, "sessions"), { recursive: true });
		mkdirSync(join(s.root, "elsewhere"));
		renameSync(outside, join(s.root, "elsewhere", "a.jsonl"));
		symlinkSync(join(s.root, "elsewhere"), join(dir, "sessions"));
		expect(model.transcript("a")).toBeUndefined();
		const journal = s.file("-Code-x", "s1");
		renameSync(journal, join(s.root, "moved.jsonl"));
		symlinkSync(join(s.root, "moved.jsonl"), journal);
		expect(model.transcript("coordinator")).toBeUndefined();
	});
});

test("links are not followed to a swarm's own files", () => {
	const real = writeSwarm(tmp(), { sid: "s", posts: [["coordinator", "secret"]], metrics: { outcome: { value: "complete" } } });
	const dir = writeSwarm(tmp(), { sid: "s" });
	for (const name of ["board.jsonl", "metrics.json"]) {
		rmSync(join(dir, name), { force: true });
		symlinkSync(join(real, name), join(dir, name));
	}
	const model = new DiskReadModel(dir);
	expect(model.head).toBe(0);
	expect(model.outcome()).toBeNull();
	unlinkSync(join(dir, "members.json"));
	symlinkSync(join(real, "members.json"), join(dir, "members.json"));
	expect(() => new DiskReadModel(dir)).toThrow();
});

test("reading leaves the directory exactly as it was, and never stops its session from starting", () => {
	const s = sessions();
	const base = s.session("-Code-x", "s1");
	const spec: SwarmSpec = { sid: "s1", members: { a: { session_file: "a.jsonl" } }, posts: [["coordinator", "@a go"]], metrics: {} };
	writeSwarm(base, spec);
	writeSwarm(join(base, "swarms", "2"), spec);
	writePointer(base, "s1", 2);
	appendFileSync(join(base, "swarms", "2", "board.jsonl"), '{"seq":2,"agent":"a","te');
	unlinkSync(join(base, "swarms", "2", "owner.lock"));
	const before = snapshot(s.root);
	const models = [base, join(base, "swarms", "2")].map(dir => new DiskReadModel(dir));
	for (const m of models) {
		void m.version;
		project(m);
		m.transcript("coordinator")?.page({});
		expect(m.live).toBe(false);
	}
	expect(snapshot(s.root)).toEqual(before);
	const lease = acquireLease(base, "s1"); // Throws if a model held the lock.
	lease.release();
});

describe("asking who holds a lease", () => {
	/** Runs the prober on `dir` while `use` does its work; returns how many rounds it made. */
	async function beside(how: "query" | "share", dir: string, use: () => void): Promise<number> {
		const p = Bun.spawn([process.execPath, join(REPO, "test/helpers/lease-prober.ts"), how, dir], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
		cleanups.push(() => p.kill());
		const reader = p.stdout.getReader();
		await reader.read();
		use();
		await p.stdin.end();
		let text = "";
		for (let r = await reader.read(); !r.done; r = await reader.read()) text += new TextDecoder().decode(r.value);
		return Number(text);
	}

	test("tells an exclusive holder from a shared one and from none, in this process or another", () => {
		const dir = writeSwarm(tmp(), { sid: "s" });
		const held = () => isLeaseHeld(dir).held;
		expect(held()).toBe(false);
		const shared = acquireSharedLease(dir);
		if ("error" in shared) throw new Error(shared.error);
		expect(held()).toBe(false);
		shared.release();
		const lease = hold(dir);
		expect(held()).toBe(true);
		expect(isLeaseHeld(writeSwarm(tmp(), { sid: "s" })).held).toBe(false); // Another file's lock.
		expect(() => acquireLease(dir, "other")).toThrow("in use");
		expect("error" in acquireSharedLease(dir)).toBe(true);
		lease.release();
		expect(held()).toBe(false);
	});

	// One bare attempt each time: acquireLease would try again and hide a lock taken in passing.
	test("takes no lock when /proc/locks is usable: a bare writer beside it is never refused", async () => {
		const dir = writeSwarm(tmp(), { sid: "s" });
		if (!canProbeLocksWithoutLocking(dir)) return;
		let libc: ReturnType<typeof dlopen<{ flock: { args: ["i32", "i32"]; returns: "i32" } }>>;
		try {
			libc = dlopen("libc.so.6", { flock: { args: ["i32", "i32"], returns: "i32" } });
		} catch {
			return;
		}
		cleanups.push(() => libc.close());
		let refused = 0;
		const rounds = await beside("query", dir, () => {
			for (let i = 0; i < 20_000; i++) {
				const fd = openSync(join(dir, "owner.lock"), "a");
				if (libc.symbols.flock(fd, 2 | 4) !== 0) refused++;
				closeSync(fd);
			}
		});
		expect(rounds).toBeGreaterThan(0);
		expect(refused).toBe(0);
	});

	test("concurrent isLeaseHeld never fails acquireLease on either zero-lock or fallback paths", async () => {
		const dir = writeSwarm(tmp(), { sid: "s" });
		const rounds = await beside("query", dir, () => {
			for (let i = 0; i < 1_000; i++) acquireLease(dir, "s").release();
		});
		expect(rounds).toBeGreaterThan(0);
	});

	test("elsewhere it asks with a shared lock, which acquireLease waits out", async () => {
		const dir = writeSwarm(tmp(), { sid: "s" });
		await beside("share", dir, () => {
			for (let i = 0; i < 300; i++) acquireLease(dir, "s").release();
		});
	});
});
