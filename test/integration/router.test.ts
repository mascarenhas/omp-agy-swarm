// The board router: burst coalescing on a fake clock, wake modes, and a monitor that ticks on its
// own background timer. Also the split of native scout spend from a member's own requests.

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { skillBody } from "../../src/runtime/prompts.ts";
import { fastTimers, Harness, REPO, settle, until } from "../helpers/harness.ts";

const timer = { jobs: ["sleep"], agents: [], queued: false } as const;

let h: Harness;
beforeEach(() => fastTimers());
afterEach(async () => {
	jest.useRealTimers();
	await h?.close();
});

/** Adds a worker that posts "ready" and then records the text of each wake. */
async function addIdle(name: string, params: Record<string, unknown> = {}): Promise<string[]> {
	const wakes: string[] = [];
	h.factory.brains.set(name, async t => {
		if (t.session.inputs.length > 1) wakes.push(t.input);
		await t.call("post_message", { text: "ready" });
	});
	const r = await h.swarm({ action: "add", name, brief: "wait for work", ...params });
	expect(r.isError).toBeUndefined();
	await until(() => h.member(name).detail === "idle" && h.member(name).stats.posts > 0, 1000, `${name} idle`);
	return wakes;
}

/** Runs promise callbacks without letting real or fake time pass. */
async function flush(): Promise<void> {
	for (let i = 0; i < 50; i++) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
	jest.advanceTimersByTime(ms);
	await flush();
}

describe("coalescing window", () => {
	beforeEach(() => fastTimers({ routeQuietMs: 400, routeMaxMs: 2_000 }));

	test("a burst wakes the member once, 400 ms after its last post, and the window blocks finish", async () => {
		h = new Harness();
		const wakes = await addIdle("w");
		await h.call("read_board", {});
		jest.useFakeTimers();
		const cursor = h.member("w").lastReadSeq;
		for (const text of ["@w one", "@w two", "@w three"]) {
			expect((await h.post(text)).details.woke).toEqual(["w"]);
			await advance(300);
		}
		await advance(99);
		expect(h.factory.sent).toEqual([]);
		expect(h.member("w").lastReadSeq).toBe(cursor);
		expect(String((await h.swarm({ action: "finish", summary: "early" })).details.error)).toContain("w is waking");
		await advance(1);
		expect(h.factory.sent).toHaveLength(1);
		expect(wakes).toHaveLength(1);
		for (const text of ["@w one", "@w two", "@w three"]) expect(wakes[0]).toContain(text);
		expect(h.member("w").lastReadSeq).toBeGreaterThanOrEqual(cursor + 3);
	});

	test("a steady stream is delivered after 2 s at the latest, and the next post opens a new window", async () => {
		h = new Harness();
		const wakes = await addIdle("w");
		jest.useFakeTimers();
		for (let i = 0; i < 6; i++) {
			await h.post(`@w part-${i}`);
			await advance(i < 5 ? 350 : 249);
		}
		expect(wakes).toEqual([]);
		await advance(1);
		expect(wakes).toHaveLength(1);
		expect(wakes[0]).toContain("part-5");
		await h.post("@w afterwards");
		await advance(399);
		expect(wakes).toHaveLength(1);
		await advance(1);
		expect(wakes).toHaveLength(2);
	});

	test("a busy member gets the burst as one aside", async () => {
		h = new Harness();
		const step = Promise.withResolvers<void>();
		h.factory.brains.set("w", async t => {
			await t.call("post_message", { text: "ready" });
			await step.promise;
		});
		await h.swarm({ action: "add", name: "w", brief: "x" });
		await until(() => h.member("w").stats.posts === 1, 1000, "w busy");
		jest.useFakeTimers();
		await h.post("@w one");
		await advance(200);
		await h.post("@w two");
		await advance(399);
		expect(h.factory.sent).toEqual([]);
		await advance(1);
		expect(h.factory.sent).toHaveLength(1);
		expect(h.factory.sent[0]?.message.content).toContain("@w one");
		expect(h.factory.sent[0]?.message.content).toContain("@w two");
		step.resolve();
		await flush();
	});

	test("a post read during the window is not delivered again", async () => {
		h = new Harness();
		const wakes = await addIdle("w");
		jest.useFakeTimers();
		await h.post("@w one");
		h.member("w").lastReadSeq = h.rt.board.head;
		await advance(400);
		expect(wakes).toEqual([]);
		expect(h.member("w").detail).toBe("idle");
	});

	test("briefs and nudges do not wait for a window", async () => {
		h = new Harness();
		const inputs: string[] = [];
		h.factory.brains.set("w", async t => {
			inputs.push(t.input);
		});
		jest.useFakeTimers();
		// Fake time stands still, so anything that waited would never arrive.
		void h.swarm({ action: "add", name: "w", brief: "answer me" });
		for (let i = 0; i < 200 && inputs.length < 2; i++) await flush();
		expect(inputs[0]).toContain("answer me");
		expect(inputs[1]).toContain("You were asked something and have not posted");
	});

	test("a kill inside the window drops the wake; a restart keeps it owed until the revival", async () => {
		h = new Harness();
		const killed = await addIdle("gone");
		await addIdle("kept");
		jest.useFakeTimers();
		await h.post("@all still there?");
		void h.swarm({ action: "kill", name: "gone" });
		await flush();
		await h.rt.shutdown();
		await advance(5_000);
		expect(killed).toEqual([]);
		expect(h.factory.sent).toEqual([]);
		jest.useRealTimers();
		h.reopen();
		expect(h.rt.memberStatus(h.member("kept")).owed).toEqual([h.rt.board.head]);
		await h.swarm({ action: "revive", name: "kept" });
		await until(() => h.session("kept").inputs.length > 0, 1000, "revived");
		expect(h.session("kept").inputs[0]).toContain("still there?");
	});
});

describe("wake mode", () => {
	test("is set through subscribe, with or without a channel, and says what it changed", async () => {
		h = new Harness();
		await h.swarm({ action: "channel", op: "create", channel: "parser" });
		await addIdle("w");
		const head = h.rt.board.head;
		const alone = await h.swarm({ action: "channel", op: "subscribe", name: "w", wake_mode: "anything" });
		expect(alone.details).toEqual({ wake_mode: "anything", members: ["w"] });
		expect(h.rt.board.head).toBe(head); // no board record: nobody's view changed
		const both = await h.swarm({ action: "channel", op: "subscribe", name: "w", channel: "parser", wake_mode: "mentions" });
		expect(both.details).toEqual({ channel: "parser", wake_mode: "mentions", members: ["w"], seq: head + 1 });
		expect(h.rt.memberStatus(h.member("w"))).toMatchObject({ channels: ["main", "parser"], wake_mode: "mentions" });
		for (const [params, error] of [
			[{ op: "subscribe", name: "w" }, "needs a channel, a wake_mode, or both"],
			[{ op: "unsubscribe", name: "w", channel: "parser", wake_mode: "mentions" }, 'wake_mode goes with op:"subscribe"'],
			[{ op: "subscribe", name: "nobody", wake_mode: "mentions" }, "no member named nobody"],
			[{ op: "subscribe", channel: "parser", wake_mode: "anything" }, "the coordinator sees every channel"],
			[{ op: "list", wake_mode: "anything" }, 'wake_mode goes with op:"subscribe"'],
			[{ op: "archive" }, "archive needs a channel"],
			[{}, "channel needs op"],
		] as const) {
			const refused = await h.swarm({ action: "channel", ...params });
			expect(String(refused.details.error)).toContain(error);
		}
		expect(h.rt.coordinator.wakeMode).toBe("mentions"); // the last refusal changed nothing
	});

	test("anything wakes an interactive coordinator on every report; pending posts count at once", async () => {
		h = new Harness({ mode: "tui" });
		await addIdle("w");
		await settle(20);
		expect(h.binding.wakes).toEqual([]);
		await h.swarm({ action: "channel", op: "subscribe", wake_mode: "anything" });
		expect(await h.nextWake()).toContain("ready");
	});

	test("survives a restart; a parked wait's mode in an older roster does not become a setting", async () => {
		h = new Harness();
		await addIdle("w");
		await addIdle("old");
		await h.swarm({ action: "channel", op: "subscribe", name: "w", wake_mode: "anything" });
		await h.swarm({ action: "channel", op: "subscribe", wake_mode: "anything" });
		await h.rt.shutdown();
		const path = join(h.dir, "members.json");
		const roster = JSON.parse(readFileSync(path, "utf8"));
		Object.assign(roster.members.old, { wake_mode: "anything", wait_since: 3, wait_until: null, last_park_blocked_seq: 0 });
		writeFileSync(path, JSON.stringify(roster));
		h.reopen();
		expect(h.member("w").wakeMode).toBe("anything");
		expect(h.rt.coordinator.wakeMode).toBe("anything");
		expect(h.member("old").wakeMode).toBe("mentions");
	});

	test("a worker sets its own mode and its helpers', nobody else's", async () => {
		h = new Harness();
		await addIdle("peer");
		const results: Record<string, unknown>[] = [];
		h.factory.brains.set("lead", async t => {
			if (t.session.inputs.length > 1) return;
			await t.call("swarm", { action: "add", name: "helper", brief: "help" });
			for (const name of [undefined, "helper", "peer", "coordinator"])
				results.push((await t.call("swarm", { action: "channel", op: "subscribe", wake_mode: "anything", ...(name ? { name } : {}) })).details);
			await t.call("post_message", { text: "done" });
		});
		await h.swarm({ action: "add", name: "lead", brief: "x" });
		await until(() => results.length === 4, 1000, "four attempts");
		expect(results.slice(0, 2)).toEqual([
			{ wake_mode: "anything", members: ["lead"] },
			{ wake_mode: "anything", members: ["helper"] },
		]);
		for (const refused of results.slice(2)) expect(String(refused.error)).toContain("only of itself or its helpers");
	});
});

describe("the end of the work", () => {
	const anything = { action: "channel", op: "subscribe", name: "w", wake_mode: "anything" };

	for (const abandon of [false, true]) {
		test(`finish${abandon ? "{abandon}" : ""} does not wake a worker set to "anything", then or later`, async () => {
			h = new Harness();
			const wakes = await addIdle("w");
			await h.swarm(anything);
			await h.call("read_board", {});
			const r = await h.swarm({ action: "finish", summary: "all verified", abandon });
			expect(r.details).toEqual({ completion: "accepted", seq: h.rt.board.head });
			await h.swarm(anything); // looks for posts to deliver again
			await Bun.sleep(40);
			expect(wakes).toEqual([]);
			expect((await h.post("a new round")).details.woke).toEqual(["w"]);
			await until(() => wakes.length === 1, 1000, "woken by new work");
		});

		test(`finish${abandon ? "{abandon}" : ""} asks for no revival of stopped members`, async () => {
			h = new Harness();
			await addIdle("w");
			await h.swarm(anything);
			for (const role of ["narrator", "monitor"]) {
				await h.swarm({ action: "add", role });
				await until(() => h.member(role).detail === "idle", 1000, `${role} idle`);
			}
			await h.call("read_board", {});
			await h.rt.shutdown();
			h.reopen();
			const r = await h.swarm({ action: "finish", summary: "all verified", abandon });
			expect(r.details.completion).toBe("accepted");
			expect(h.rt.coordinator.notices).toEqual([]);
			expect((await h.post("[done] once more")).details).not.toHaveProperty("stopped");
			expect(h.rt.coordinator.notices).toEqual([]);
		});
	}

	test("a [done] that calls on someone is an ordinary post", async () => {
		h = new Harness();
		const wakes = await addIdle("w");
		await h.swarm(anything);
		await h.post("@other [done] with that part");
		await until(() => wakes.length === 1, 1000, "w sees it");
	});
});

describe("monitor", () => {
	/** A monitor that starts its timer on every turn until `dormant`. */
	async function addMonitor(state: { dormant: boolean }): Promise<string[]> {
		const inputs: string[] = [];
		h.factory.brains.set("monitor", async t => {
			inputs.push(t.input);
			await t.call("read_board", {});
			t.session.wakeSources = state.dormant ? undefined : timer;
		});
		await h.swarm({ action: "add", role: "monitor" });
		await until(() => inputs.length === 1 && h.member("monitor").phase === "idle", 1000, "monitor idle");
		return inputs;
	}

	test("has a shell and background jobs, and its contract carries the shipped monitor skill", async () => {
		h = new Harness();
		await addMonitor({ dormant: false });
		const o = h.session("monitor").opts;
		expect(o.toolNames).toEqual(["bash", "read_board", "post_message"]);
		expect(o.appendSystemPrompt).toContain("run them in the background via bash");
		expect(o.appendSystemPrompt).toContain(skillBody(readFileSync(join(REPO, "skills", "swarm_monitor", "SKILL.md"), "utf8")).trim());
	});

	test("while its timer runs only a mention wakes it early; dormant, any post does", async () => {
		h = new Harness();
		const state = { dormant: false };
		const inputs = await addMonitor(state);
		const m = h.member("monitor");
		expect(m.wakeMode).toBe("anything");
		expect((await h.post("chatter")).details.woke).toEqual([]);
		state.dormant = true;
		expect((await h.post("@monitor go dormant")).details.woke).toEqual(["monitor"]);
		await until(() => inputs.length === 2 && m.detail === "idle", 1000, "dormant");
		expect(inputs[1]).toContain("chatter");
		expect((await h.post("work resumed")).details.woke).toEqual(["monitor"]);
		await until(() => inputs.length === 3, 1000, "any post woke it");
	});

	for (const abandon of [false, true]) {
		test(`its timer neither blocks finish${abandon ? "{abandon}" : ""} nor outlives it, and [done] does not wake it`, async () => {
			h = new Harness();
			const inputs = await addMonitor({ dormant: false });
			const s = h.session("monitor");
			await h.post("one more unread post");
			const r = await h.swarm({ action: "finish", summary: "all verified", abandon });
			expect(r.details.completion).toBe("accepted");
			expect(r.details.abandoned).toBeUndefined();
			expect(s.teardown).toEqual(["cancelJobs"]);
			expect(h.member("monitor").awaiting).toBe(false);
			await Bun.sleep(40);
			expect(inputs).toHaveLength(1);
			// A later round of work wakes it again.
			await h.post("a new round");
			await until(() => inputs.length === 2, 1000, "woken by new work");
		});
	}

	test("finish drops what a dormant monitor was about to be woken for", async () => {
		fastTimers({ routeQuietMs: 40, routeMaxMs: 200 });
		h = new Harness();
		const inputs = await addMonitor({ dormant: true });
		expect((await h.post("last words")).details.woke).toEqual(["monitor"]);
		expect((await h.swarm({ action: "finish", summary: "all verified" })).details.completion).toBe("accepted");
		expect(h.member("monitor").detail).toBe("idle");
		await Bun.sleep(80);
		expect(inputs).toHaveLength(1);
	});

	test("kill ends the timer with the session", async () => {
		h = new Harness();
		await addMonitor({ dormant: false });
		const s = h.session("monitor");
		await h.swarm({ action: "kill", name: "monitor" });
		expect(s.disposed).toBe(true);
		expect(s.wakeSources).toBeUndefined();
	});
});

test("native scout spend stays out of the member's own numbers but counts toward swarm spend", async () => {
	h = new Harness();
	await addIdle("w", { model: "mock/worker-a" });
	const own = { tokens: h.member("w").stats.tokens, cost: h.member("w").stats.cost };
	const spent = h.rt.spendView();
	h.session("w").opts.onOwnedUsage?.({ provider: "anthropic", model: "claude-haiku-5-5", usage: { totalTokens: 1000, cost: { total: 0.25 } } }, "scout");
	expect(h.member("w").stats).toMatchObject({ ...own, scoutTokens: 1000, scoutCost: 0.25 });
	expect(h.rt.spendView().tokens).toBe(spent.tokens + 1000);
	expect(h.rt.spendView().cost).toBeCloseTo(spent.cost + 0.25, 10);

	h.rt.writeMetrics();
	expect(JSON.parse(readFileSync(join(h.dir, "metrics.json"), "utf8")).members.w).toMatchObject({ ...own, scout_tokens: 1000, scout_cost: 0.25 });
	await h.rt.shutdown();
	expect(JSON.parse(readFileSync(join(h.dir, "members.json"), "utf8")).members.w.stats).toMatchObject({ ...own, scout_tokens: 1000, scout_cost: 0.25 });
	h.reopen();
	expect(h.member("w").stats).toMatchObject({ ...own, scoutTokens: 1000, scoutCost: 0.25 });
});
