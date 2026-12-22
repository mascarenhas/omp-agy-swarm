// I2 idle/wake matrix, I4 deliveries, I5 cycles and nudges, I6 failures, I12 compaction reminders.

import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { fastTimers, Harness, settle, until } from "../helpers/harness.ts";
import type { TurnCtx } from "../helpers/scripted-session.ts";

let h: Harness;
beforeAll(() => fastTimers());
afterEach(async () => {
	await h?.close();
});

/** Adds a worker that posts "ready" once and then only records the seqs each wake brings it. */
async function addIdle(name: string, woken: number[], params: Record<string, unknown> = {}) {
	h.factory.brains.set(name, async (t: TurnCtx) => {
		if (t.input.includes(`You are \`${name}\``)) await t.call("post_message", { text: "ready" });
		else woken.push(...[...t.input.matchAll(/^#(\d+) /gm)].map(m => Number(m[1])));
	});
	const r = await h.swarm({ action: "add", name, brief: "wait for work", ...params });
	expect(r.isError).toBeUndefined();
	await until(() => h.member(name).phase === "idle" && h.member(name).stats.posts > 0, 2000, `${name} idle`);
}

/** Waits until every named member is idle with nothing on its way. */
const quiet = (names: string[]): Promise<void> =>
	until(() => names.every(n => h.member(n).detail === "idle" && !h.member(n).nudgePending), 2000, "quiet");

describe("idle/wake matrix (I2)", () => {
	test("mentions vs anything, prefix, @all", async () => {
		h = new Harness();
		const a: number[] = [];
		const b: number[] = [];
		const g1: number[] = [];
		await addIdle("alpha", a);
		await addIdle("beta", b);
		await addIdle("grp-1", g1);
		await h.swarm({ action: "channel", op: "subscribe", name: "beta", wake_mode: "anything" });
		await quiet(["alpha", "beta", "grp-1"]);
		const p1 = await h.post("status update for nobody");
		expect(p1.details.woke).toEqual(["beta"]);
		await until(() => b.includes(Number(p1.details.seq)), 1000, "beta woke on any post");
		await quiet(["alpha", "beta", "grp-1"]);
		expect([...a, ...g1]).toEqual([]);
		const p2 = await h.post("@grp please look");
		expect((p2.details.woke as string[]).sort()).toEqual(["beta", "grp-1"]);
		await until(() => g1.includes(Number(p2.details.seq)), 1000, "group prefix woke grp-1");
		await quiet(["alpha", "beta", "grp-1"]);
		expect(a).toEqual([]);
		const p3 = await h.post("@all rule: no pushes");
		expect((p3.details.woke as string[]).sort()).toEqual(["alpha", "beta", "grp-1"]);
	});

	test("@#channel wakes subscribers only, never after archive", async () => {
		h = new Harness();
		await h.swarm({ action: "channel", op: "create", channel: "parser", topic: "the parser" });
		const sub: number[] = [];
		const other: number[] = [];
		await addIdle("lexer", sub, { channels: ["parser"] });
		await addIdle("docs", other);
		const r = await h.post("@#parser please rebase");
		expect(r.details.woke).toEqual(["lexer"]);
		expect(r.details.channel_mentions).toEqual(["parser"]);
		await until(() => sub.includes(Number(r.details.seq)), 1000, "subscriber woke");
		await quiet(["lexer", "docs"]);
		expect(other).toEqual([]);
		await h.swarm({ action: "channel", op: "archive", channel: "parser" });
		const r2 = await h.post("@#parser anyone?");
		expect(r2.details.woke).toEqual([]);
		const bad = await h.post("@#main hello");
		expect(bad.isError).toBe(true);
	});
});

describe("deliveries (I4)", () => {
	test("idle worker: @mention admits one aside; receipt advances the cursor", async () => {
		h = new Harness();
		const seen: string[] = [];
		h.factory.brains.set("idle", async t => {
			seen.push(t.input);
			if (t.input.includes("You are `idle`")) await t.call("post_message", { text: "@coordinator ok" });
			else await t.call("post_message", { text: "@coordinator got it" });
		});
		await h.swarm({ action: "add", name: "idle", brief: "x" });
		await until(() => h.member("idle").phase === "idle" && seen.length === 1, 1000, "idle");
		const p = await h.post("@idle take #2");
		expect(p.details.woke).toEqual(["idle"]);
		await until(() => seen.length === 2, 1000, "woken");
		expect(seen[1]).toContain(`#${p.details.seq} coordinator → @you`);
		await until(() => h.member("idle").lastReadSeq >= Number(p.details.seq), 1000, "cursor");
	});

	test("two same-tick posts batch into one delivery", async () => {
		h = new Harness();
		const seen: string[] = [];
		h.factory.brains.set("idle", async t => {
			seen.push(t.input);
			await t.call("post_message", { text: "@coordinator ok" });
		});
		await h.swarm({ action: "add", name: "idle", brief: "x" });
		await until(() => h.member("idle").phase === "idle" && seen.length === 1, 1000, "idle");
		void h.post("@idle a");
		void h.post("@idle b");
		await until(() => seen.length === 2, 1000, "woken once");
		await settle(10);
		expect(seen.length).toBe(2);
		expect(seen[1]).toContain("a");
		expect(seen[1]).toContain("@idle b");
	});

	test("dropped and rejected sends are released and replayed; exhausted retries notify the coordinator", async () => {
		h = new Harness();
		const seen: string[] = [];
		h.factory.brains.set("flaky", async t => {
			seen.push(t.input);
			await t.call("post_message", { text: "@coordinator ok" });
		});
		await h.swarm({ action: "add", name: "flaky", brief: "x" });
		await until(() => h.member("flaky").phase === "idle" && seen.length === 1, 1000, "idle");
		h.factory.sendModes.set("flaky", ["drop", "reject"]);
		const p = await h.post("@flaky please");
		await until(() => seen.length === 2, 2000, "delivered on the third attempt");
		expect(h.member("flaky").lastReadSeq).toBeGreaterThanOrEqual(Number(p.details.seq));
		h.factory.sendModes.set("flaky", ["drop", "drop", "drop", "drop"]);
		await h.post("@flaky again");
		await until(() => h.rt.coordinator.notices.some(n => n.kind === "delivery"), 3000, "delivery notice");
		expect(h.member("flaky").redeliveryExhausted).toBe(true);
	});

	test("a folded aside is acknowledged without a run", async () => {
		h = new Harness();
		h.factory.brains.set("f", async t => {
			await t.call("post_message", { text: "@coordinator ok" });
		});
		await h.swarm({ action: "add", name: "f", brief: "x" });
		await until(() => h.member("f").phase === "idle" && h.member("f").briefPresented, 1000, "idle");
		h.factory.sendModes.set("f", ["fold"]);
		const p = await h.post("@f fyi");
		await until(() => h.member("f").lastReadSeq >= Number(p.details.seq) && h.member("f").phase === "idle", 1000, "folded receipt");
	});

	test("an oversized backlog pages with more and names the trigger outside the page", async () => {
		h = new Harness();
		const seen: string[] = [];
		h.factory.brains.set("big", async t => {
			seen.push(t.input);
			await t.call("post_message", { text: "@coordinator ok" });
		});
		await h.swarm({ action: "add", name: "big", brief: "x" });
		await until(() => h.member("big").phase === "idle" && seen.length === 1, 1000, "idle");
		h.factory.sendModes.set("big", ["drop"]);
		await h.post("@big start");
		for (let i = 0; i < 24; i++) await h.post(`chatter ${i}`);
		await until(() => seen.length === 2, 2000, "woken");
		expect(seen[1]).toContain('More posts follow: read_board until "more" is false.');
	});

	test("interactive coordinator: aside on @coordinator, released without receipt", async () => {
		h = new Harness({ mode: "tui" });
		h.factory.brains.set("w", async t => {
			await t.call("post_message", { text: "@coordinator [done] report" });
		});
		await h.swarm({ action: "add", name: "w", brief: "x" });
		await until(() => h.binding.wakes.length >= 1, 1000, "coordinator wake");
		const c = h.rt.coordinator;
		expect(c.delivery?.kind).toBe("aside");
		await until(() => !c.delivery, 1000, "released after the receipt window");
		expect(c.lastReadSeq).toBe(0);
		const d0 = h.binding.wakes[0];
		h.rt.onMainAgentStart();
		h.rt.onMainAgentEnd({});
		await until(() => !!c.delivery, 1000, "redelivered once per run end");
		const d = c.delivery;
		h.rt.onMainAgentStart();
		h.rt.onMainMessageEnd({ role: "custom", customType: "swarm-wake", content: "", details: d ? { delivery_id: d.id } : {} });
		expect(c.lastReadSeq).toBe(2);
		expect(d0?.customType).toBe("swarm-wake");
	});
});

describe("cycles and nudges (I5)", () => {
	test("a silent finish after the brief is nudged once; a broadcast wake is not", async () => {
		h = new Harness();
		const seen: string[] = [];
		h.factory.brains.set("quiet", async t => {
			seen.push(t.input);
		});
		await h.swarm({ action: "add", name: "quiet", brief: "answer me" });
		await until(() => seen.length === 2, 1000, "nudged");
		expect(seen[1]).toContain("You were asked something and have not posted");
		await settle(20);
		expect(seen.length).toBe(2);
		await h.post("@all broadcast");
		await until(() => seen.length === 3, 1000, "broadcast wake");
		await settle(20);
		expect(seen.length).toBe(3);
	});

	test("role workers are never nudged", async () => {
		h = new Harness();
		const m: string[] = [];
		h.factory.brains.set("monitor", async t => {
			m.push(t.input);
		});
		await h.swarm({ action: "add", role: "monitor" });
		await until(() => m.length === 1, 1000, "monitor prompt");
		await settle(20);
		expect(m.length).toBe(1);
	});
});

describe("failures (I6)", () => {
	test("reports settled failures once; a queued aside can resume a failed loop, but only a new mention retries after the cap", async () => {
		h = new Harness();
		let runs = 0;
		const posted = Promise.withResolvers<void>();
		h.factory.brains.set("f", async t => {
			runs++;
			if (runs === 2) {
				await h.post("@f arrived during the failing run");
				await until(() => h.factory.sent.filter(s => s.name === "f").length === 2, 1000, "queued aside");
				posted.resolve();
			}
			t.fail("HTTP 429 RESOURCE_EXHAUSTED: quota");
		});
		await h.swarm({ action: "add", name: "f", brief: "x" });
		await until(() => h.member("f").failure?.count === 1, 1000, "failed");
		const m = h.member("f");
		expect(m.failure?.kind).toBe("quota");
		expect(m.briefPresented).toBe(true);
		await settle(30);
		expect(runs).toBe(1);
		await h.post("@f try again");
		await posted.promise;
		await until(() => m.failure?.count === 2, 1000, "second settled failure");
		await settle(40);
		// One already-queued aside drives a native loop; there is no swarm-initiated retry.
		expect(runs).toBe(3);
		expect(h.factory.sent.filter(s => s.name === "f")).toHaveLength(2);
		expect(h.rt.memberStatus(m).owed).toEqual([]);
		expect(h.rt.coordinator.notices.filter(n => n.kind === "failure").length).toBe(2);
		await h.post("@f once more");
		await until(() => runs === 4, 1000, "explicit retry by name");
	});

	test("compaction reminder rides the next wake only after a completed compaction (I12)", async () => {
		h = new Harness();
		const seen: string[] = [];
		h.factory.brains.set("c", async t => {
			seen.push(t.input);
			await t.call("post_message", { text: "@coordinator ok" });
		});
		await h.swarm({ action: "add", name: "c", brief: "x" });
		await until(() => h.member("c").phase === "idle" && seen.length === 1, 1000, "idle");
		const s = h.session("c");
		s.emit({ type: "auto_compaction_end", result: undefined, aborted: false, willRetry: false });
		expect(h.member("c").reminders.compacted).toBeUndefined();
		s.emit({ type: "auto_compaction_end", result: { summary: "x" }, aborted: false, willRetry: false });
		expect(h.member("c").reminders.compacted).toContain("compacted");
		await h.post("@c next");
		await until(() => seen.length === 2, 1000, "woken");
		expect(seen[1]).toContain("Your context was compacted");
		await until(() => h.member("c").reminders.compacted === undefined, 1000, "reminder consumed");
	});
});
