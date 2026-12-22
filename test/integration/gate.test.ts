// I8 completion and the headless gate, I9 stall/progress guards, and the SW-03 corrections:
// the held headless run, the one quiescence wake (D8), finish(abandon) fencing, run deadline;
// SW-13 live spend accounting.

import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { completionCurrent, decide, stopGate } from "../../src/runtime/gate.ts";
import { fastTimers, Harness, settle, until } from "../helpers/harness.ts";
import type { TurnCtx } from "../helpers/scripted-session.ts";

let h: Harness;
beforeAll(() => fastTimers());
afterEach(async () => {
	await h?.close();
});

const gate = () => stopGate(h.rt, { signal: new AbortController().signal, lastStopReason: "stop" });

/** A worker that reports and goes idle; `hold` blocks its first run until released. */
function reporter(text: string, hold?: Promise<void>) {
	return async (t: TurnCtx) => {
		if (hold && t.input.includes("You are `")) await hold;
		await t.call("post_message", { text });
	};
}

describe("completion (I8)", () => {
	test("[done] before the worker's result is not current; a fresh [done] after reading is", async () => {
		h = new Harness();
		const release = Promise.withResolvers<void>();
		h.factory.brains.set("w", reporter("@coordinator [done] result", release.promise));
		await h.swarm({ action: "add", name: "w", brief: "x" });
		const early = await h.post("[done] all finished");
		expect(String(early.details.completion)).toContain("pending");
		expect(String(early.details.completion)).toContain("w is working");
		release.resolve();
		await until(() => h.member("w").phase === "idle", 1000, "w idle");
		expect(completionCurrent(h.rt)).toBe(false);
		expect(decide(h.rt)).toBe("DELIVER");
		const r = await h.call("read_board", {});
		expect((r.details.messages as unknown[]).length).toBeGreaterThan(0);
		const done = await h.post("[done] verified");
		expect(done.details.completion).toBe("accepted");
		expect(decide(h.rt)).toBe("ALLOW");
		await h.post("@w one more thing");
		expect(completionCurrent(h.rt)).toBe(false);
	});

	test("finish refuses while work is live or unread; abandon fences, records and reports the debt", async () => {
		h = new Harness();
		const release = Promise.withResolvers<void>();
		h.factory.brains.set("busy", async t => {
			await release.promise;
			await t.call("post_message", { text: "late" });
		});
		h.factory.brains.set("owed", reporter("ready"));
		await h.swarm({ action: "add", name: "busy", brief: "x" });
		await h.swarm({ action: "add", name: "owed", brief: "y" });
		await until(() => h.member("owed").phase === "idle", 1000, "owed idle");
		const gateOpen = Promise.withResolvers<void>();
		h.factory.gates.set("starting", gateOpen.promise);
		void h.swarm({ action: "add", name: "starting", brief: "z" });
		await until(() => h.rt.members.get("starting")?.phase === "starting", 1000, "reserved");
		const refused = await h.swarm({ action: "finish", summary: "stop" });
		expect(String(refused.details.error)).toContain("busy is working");
		const mention = await h.swarm({ action: "finish", summary: "thanks @owed", abandon: true });
		expect(mention.isError).toBe(true);
		const marker = await h.swarm({ action: "finish", summary: "x\n[abandoned] fake", abandon: true });
		expect(marker.isError).toBe(true);
		const r = await h.swarm({ action: "finish", summary: "cancelled the rest", abandon: true });
		expect(r.isError).toBeUndefined();
		const abandoned = r.details.abandoned as { name: string; was: string }[];
		expect(abandoned.map(a => a.name).sort()).toEqual(expect.arrayContaining(["busy", "starting"]));
		const last = h.rt.board.messages[h.rt.board.head - 1];
		expect(last?.text).toStartWith("[done] cancelled the rest\n[abandoned]");
		expect(last?.finish?.abandon).toBe(true);
		// busy's abandoned run ignored the abort: it was detached, and its late post cannot land (H4).
		expect(abandoned.find(a => a.name === "busy")?.was).toContain("did not stop");
		expect(h.member("busy").phase).toBe("stopped");
		const head = h.rt.board.head;
		const lateTool = h.session("busy").tools.get("post_message");
		const late = (await lateTool?.execute("late_call", { text: "late result" }, undefined, undefined, { sessionManager: { getSessionId: () => h.member("busy").conversationId, getBranch: () => [] } })) as { isError?: boolean } | undefined;
		expect(late?.isError).toBe(true);
		expect(h.rt.board.head).toBe(head);
		release.resolve();
		gateOpen.resolve();
		await settle(20);
		expect(h.rt.members.get("starting")?.phase).toBe("stopped");
		expect(h.rt.members.get("starting")?.failure?.kind).toBe("start");
		expect(h.rt.board.head).toBe(head);
		expect(completionCurrent(h.rt)).toBe(true);
		const res = await gate();
		expect(res).toBeUndefined();
		expect(h.rt.outcome?.value).toBe("complete_with_abandonment");
	});
});

describe("headless gate (I8)", () => {
	test("WAIT while members work, then DELIVER the result; acknowledged only on the continuation", async () => {
		h = new Harness();
		const release = Promise.withResolvers<void>();
		h.factory.brains.set("w", reporter("@coordinator [done] it works", release.promise));
		await h.swarm({ action: "add", name: "w", brief: "x" });
		const pending = gate();
		await settle(5);
		release.resolve();
		const res = await pending;
		expect(res?.decision).toBe("block");
		expect(res?.reason).toContain("it works");
		const c = h.rt.coordinator;
		expect(c.delivery?.kind).toBe("gate");
		const cursor = c.lastReadSeq;
		h.rt.onMainAgentEnd({ willContinue: true });
		expect(c.delivery?.kind).toBe("gate");
		h.rt.onMainAgentStart();
		h.rt.onMainMessageEnd({ role: "custom", customType: "session-stop-continuation", content: res?.reason ?? "" });
		expect(c.delivery).toBeUndefined();
		expect(c.lastReadSeq).toBeGreaterThan(cursor);
	});

	test("a dropped continuation is released at the run end; the refusal budget ends incomplete", async () => {
		h = new Harness({ env: { gateMaxRefusals: 2 } });
		const hold = Promise.withResolvers<void>();
		h.factory.brains.set("w", async t => {
			await hold.promise;
			await t.call("post_message", { text: "late" });
		});
		await h.swarm({ action: "add", name: "w", brief: "x" });
		const r1 = await gate();
		expect(r1?.reason).toContain("outstanding work: w is working");
		h.rt.onMainAgentStart();
		h.rt.onMainAgentEnd({});
		const r2 = await gate();
		expect(r2?.decision).toBe("block");
		const r3 = await gate();
		expect(r3).toBeUndefined();
		expect(h.rt.outcome?.value).toBe("incomplete");
		expect(h.logs.some(l => l.includes("outcome=incomplete"))).toBe(true);
		const metrics = JSON.parse(readFileSync(join(h.dir, "metrics.json"), "utf8"));
		expect(metrics.outcome.value).toBe("incomplete");
		hold.resolve();
	});

	test("the coordinator's own failed turn ends coordinator_failed", async () => {
		h = new Harness();
		await h.post("x");
		const res = await stopGate(h.rt, { signal: new AbortController().signal, lastStopReason: "error" });
		expect(res).toBeUndefined();
		expect(h.rt.outcome?.value).toBe("coordinator_failed");
	});

	test("Main's cancelled last job returns to the gate once without faking a receipt", async () => {
		h = new Harness();
		const hold = Promise.withResolvers<void>();
		h.factory.brains.set("w", reporter("@coordinator done", hold.promise));
		await h.swarm({ action: "add", name: "w", brief: "x" });
		h.rt.onMainAgentStart();
		h.rt.onMainAgentEnd({ willContinue: true, awaitingAsyncWork: true });
		expect(h.factory.printWake[0]).toBe(true);
		expect(h.rt.coordinator.settledRun).toBeLessThan(h.rt.coordinator.runId);
		h.rt.onMainAgentEnd({ mayResume: true });
		h.rt.onMainAgentEnd({ mayResume: true });
		expect(h.binding.wakes.map(w => w.customType)).toEqual(["swarm-gate-reminder"]);
		expect(h.rt.coordinator.delivery).toBeUndefined();
		expect(h.rt.gate.refusals).toBe(0);
		hold.resolve();
	});
});

describe("held headless run", () => {
	test("the run stays open while members work, a report wakes the coordinator, and finish releases it before the stop", async () => {
		h = new Harness();
		const release = Promise.withResolvers<void>();
		h.factory.brains.set("w", reporter("@coordinator [done] it works", release.promise));
		h.startTurn();
		await h.swarm({ action: "add", name: "w", brief: "x" });
		await until(() => h.binding.held, 1000, "held");
		h.endTurn();
		expect(h.rt.coordinator.phase).toBe("idle");
		await Bun.sleep(80); // longer than stallMs: a working member is no stall
		expect(h.binding.wakes).toEqual([]);
		release.resolve();
		const text = await h.nextWake();
		expect(text).toContain("it works");
		expect(h.rt.coordinator.lastReadSeq).toBe(h.rt.board.head);
		await until(() => h.member("w").phase === "idle", 1000, "w idle");
		expect((await h.swarm({ action: "finish", summary: "verified" })).details.completion).toBe("accepted");
		await until(() => !h.binding.held, 1000, "released inside the turn");
		h.endTurn();
		expect(await gate()).toBeUndefined();
		expect(h.rt.outcome?.value).toBe("complete");
		expect(h.rt.metrics).toMatchObject({ gate_refusals: 0, stall_wakes: 0 });
	});

	test("at the host's job cap the stop-gate waits and delivers instead", async () => {
		h = new Harness();
		h.binding.refuseHold = true;
		const release = Promise.withResolvers<void>();
		h.factory.brains.set("w", reporter("@coordinator [done] it works", release.promise));
		h.startTurn();
		await h.swarm({ action: "add", name: "w", brief: "x" });
		const stop = gate();
		await until(() => h.rt.gate.waiting, 1000, "gate waits");
		release.resolve();
		expect((await stop)?.reason).toContain("it works");
		expect(h.binding.wakes).toEqual([]);
	});

	test("a coordinator whose own turn fails ends the run although members still work", async () => {
		h = new Harness();
		const hold = Promise.withResolvers<void>();
		h.factory.brains.set("w", reporter("late", hold.promise));
		h.startTurn();
		await h.swarm({ action: "add", name: "w", brief: "x" });
		await until(() => h.binding.held, 1000, "held");
		h.endTurn("error");
		expect(h.rt.outcome?.value).toBe("coordinator_failed");
		await until(() => !h.binding.held, 1000, "released");
		hold.resolve();
	});

	test("a hold that someone else cancels is taken again, and the report still arrives", async () => {
		h = new Harness();
		const release = Promise.withResolvers<void>();
		h.factory.brains.set("w", reporter("@coordinator hi", release.promise));
		h.startTurn();
		await h.swarm({ action: "add", name: "w", brief: "x" });
		for (const stop of [false, true]) {
			await until(() => h.binding.held, 1000, "held");
			if (stop) h.endTurn();
			h.binding.cancelHold?.();
			expect(h.rt.held).toBe(false);
		}
		await until(() => h.binding.held, 1000, "held again");
		release.resolve();
		expect(await h.nextWake()).toContain("@coordinator hi");
	});

	test("lost wakes retry with backoff, then end the run incomplete instead of hanging", async () => {
		h = new Harness();
		h.factory.brains.set("w", reporter("@coordinator hi"));
		h.startTurn();
		await h.swarm({ action: "add", name: "w", brief: "x" });
		await until(() => h.binding.held, 1000, "held");
		h.endTurn();
		// The host never starts a turn for any of them.
		await until(() => !h.binding.held, 3000, "gave up");
		expect(h.binding.wakes).toHaveLength(4);
		expect(new Set(h.binding.wakes.map(w => w.details.delivery_id)).size).toBe(4);
		expect(h.rt.outcome).toMatchObject({ value: "incomplete", reason: expect.stringContaining("could not be woken") });
		expect(h.rt.coordinator.lastReadSeq).toBe(0);
	});

	test("no progress ends the run incomplete and tells the waiting coordinator, which gets one last turn", async () => {
		h = new Harness({ env: { noProgressSeconds: 0.2 } });
		h.factory.brains.set("w", async t => {
			await t.call("post_message", { text: "background build started" });
			t.session.wakeSources = { jobs: ["build"], agents: [], queued: false };
		});
		h.startTurn();
		await h.swarm({ action: "add", name: "w", brief: "x" });
		await until(() => h.member("w").awaiting, 1000, "w waits on its job");
		h.endTurn();
		const text = await h.nextWake();
		expect(h.rt.outcome).toMatchObject({ value: "incomplete", terminal: true, reason: expect.stringContaining("no progress") });
		expect(text).toContain("The run is ending as incomplete: no progress");
		await until(() => !h.binding.held, 1000, "released inside the last turn");
	});

	test("the run deadline ends incomplete even while members keep posting", async () => {
		h = new Harness({ env: { deadlineSeconds: 0.2, noProgressSeconds: 0 } });
		h.factory.brains.set("w", async t => {
			for (;;) {
				await t.call("post_message", { text: "busy" });
				// Real delay on purpose: the run deadline is a monotonic wall-clock budget.
				await Bun.sleep(20);
				if (t.signal.aborted) return;
			}
		});
		await h.swarm({ action: "add", name: "w", brief: "x" });
		await until(() => h.rt.outcome?.value === "incomplete", 2000, "deadline");
		expect(h.rt.outcome?.reason).toContain("deadline");
	});
});

for (const mode of ["print", "tui"] as const) {
	test(`${mode}: a wake that another trigger's run never received is sent again once that run pauses`, async () => {
		h = new Harness({ mode });
		h.factory.brains.set("w", reporter("@coordinator hi"));
		h.startTurn();
		await h.swarm({ action: "add", name: "w", brief: "x" });
		h.endTurn();
		await until(() => h.binding.wakes.length === 1, 1000, "first wake");
		h.startTurn(); // the user, or the coordinator's own job, got there first
		h.binding.streaming = false;
		h.rt.onMainAgentEnd({ willContinue: true, awaitingAsyncWork: true });
		await until(() => h.binding.wakes.length === 2, 1000, "second wake");
		expect(h.rt.coordinator.lastReadSeq).toBe(0);
		h.startTurn(h.binding.wakes[1]);
		expect(h.rt.coordinator.lastReadSeq).toBe(h.rt.board.head);
	});
}

describe("quiescence (I9, SW-03)", () => {
	for (const mode of ["print", "tui"] as const) {
		test(`${mode}: results addressed to nobody wake the coordinator once, when every worker is idle (D8)`, async () => {
			h = new Harness({ mode });
			const last = Promise.withResolvers<void>();
			h.factory.brains.set("a", reporter("[done] tests pass, nobody named"));
			h.factory.brains.set("b", reporter("[done] docs too", last.promise));
			h.startTurn();
			await h.swarm({ action: "add", name: "a", brief: "x" });
			await h.swarm({ action: "add", name: "b", brief: "x" });
			h.endTurn();
			await until(() => h.member("a").phase === "idle", 1000, "a idle");
			await Bun.sleep(80);
			expect(h.binding.wakes).toEqual([]);
			last.resolve();
			const text = await h.nextWake();
			expect(text).toContain("not addressed to you");
			expect(text).toContain("tests pass, nobody named");
			expect(text).toContain("docs too");
			h.endTurn();
			await Bun.sleep(80);
			expect(h.binding.wakes).toHaveLength(1);
		});
	}

	test("a silent swarm wakes the coordinator with a stall note once; then a headless run ends", async () => {
		h = new Harness();
		h.factory.brains.set("w", reporter("@coordinator hi"));
		h.startTurn();
		await h.swarm({ action: "add", name: "w", brief: "x" });
		await until(() => h.member("w").phase === "idle", 1000, "w idle");
		await h.call("read_board", {});
		const again = Promise.withResolvers<void>();
		h.factory.brains.set("w", async t => {
			if (t.input.includes("next step")) await again.promise;
		});
		await h.post("@w next step");
		h.endTurn();
		again.resolve();
		const text = await h.nextWake();
		expect(text).toContain("Every worker is idle and nothing is unread (w idle, last post #2)");
		expect(h.rt.metrics.stall_wakes).toBe(1);
		await until(() => !h.binding.held, 1000, "nothing left to wait for");
		h.endTurn();
		expect(await gate()).toBeUndefined();
		expect(h.rt.outcome?.value).toBe("quiescent_no_done");
	});

	test("interactive: stopping again after a stall note is quiet and the widget says so", async () => {
		h = new Harness({ mode: "tui" });
		const hold = Promise.withResolvers<void>();
		h.factory.brains.set("w", async () => {
			await hold.promise;
		});
		h.startTurn();
		await h.swarm({ action: "add", name: "w", brief: "x" });
		h.endTurn();
		hold.resolve();
		expect(await h.nextWake()).toContain("Every worker is idle");
		expect(h.rt.stall.stalled).toBe(false);
		h.endTurn();
		expect(h.rt.stall.stalled).toBe(true);
		await Bun.sleep(80);
		expect(h.binding.wakes).toHaveLength(1);
		h.startTurn();
		expect(h.rt.stall.stalled).toBe(false);
	});

	for (const mode of ["print", "tui"] as const) {
		test(`${mode}: a [done] posted while the last worker closes its turn completes with no further wake`, async () => {
			h = new Harness({ mode });
			const close = Promise.withResolvers<void>();
			h.factory.brains.set("w", async t => {
				await t.call("post_message", { text: "[done] all of it" });
				await close.promise;
			});
			h.startTurn();
			await h.swarm({ action: "add", name: "w", brief: "x" });
			await until(() => h.rt.board.head === 2, 1000, "reported");
			await h.call("read_board", {});
			await h.post("[done] verified");
			h.endTurn();
			expect(completionCurrent(h.rt)).toBe(false);
			close.resolve();
			await until(() => completionCurrent(h.rt), 1000, "complete");
			await Bun.sleep(80); // longer than stallMs
			expect(h.binding.wakes).toEqual([]);
			expect(h.rt.metrics.stall_wakes).toBe(0);
			expect(h.binding.held).toBe(false);
			if (mode === "tui") return;
			h.rt.onMainAgentEnd({ mayResume: true }); // the host ends a paused run that nothing holds
			expect(h.rt.outcome?.value).toBe("complete");
		});
	}

	test("interactive: a coordinator that stops with nothing running stays asleep", async () => {
		h = new Harness({ mode: "tui" });
		h.factory.brains.set("w", reporter("@coordinator hi"));
		h.startTurn();
		await h.swarm({ action: "add", name: "w", brief: "x" });
		await until(() => h.member("w").phase === "idle", 1000, "w idle");
		await h.call("read_board", {});
		await until(() => !h.rt.coordinator.delivery, 1000, "read");
		const before = h.binding.wakes.length;
		h.endTurn();
		await Bun.sleep(80);
		expect(h.binding.wakes).toHaveLength(before);
		expect(h.rt.stall.stalled).toBe(false);
	});

	for (const mode of ["print", "tui"] as const) {
		test(`${mode}: after a refused finish the coordinator is woken to retry as soon as the work is over`, async () => {
			h = new Harness({ mode });
			const close = Promise.withResolvers<void>();
			h.factory.brains.set("w", async t => {
				await t.call("post_message", { text: "[done] all of it" });
				await close.promise;
			});
			h.startTurn();
			await h.swarm({ action: "add", name: "w", brief: "x" });
			await until(() => h.rt.board.head === 2, 1000, "reported");
			await h.call("read_board", {});
			expect((await h.swarm({ action: "finish", summary: "done" })).details.error).toContain("its turn is still open");
			// The worker settles before the coordinator does: nothing is live when it stops.
			close.resolve();
			await until(() => h.member("w").phase === "idle", 1000, "w idle");
			h.endTurn();
			expect(await h.nextWake()).toContain("The work that blocked finish is over");
			expect(h.rt.metrics.stall_wakes).toBe(0);
			expect((await h.swarm({ action: "finish", summary: "done" })).details.completion).toBe("accepted");
			h.endTurn();
			await Bun.sleep(80);
			expect(h.binding.wakes).toHaveLength(1);
			expect(h.binding.held).toBe(false);
		});
	}
});

describe("session_clear and spend (SW-03, SW-13)", () => {
	test("session_clear keeps the runtime and invalidates the delivery epoch", async () => {
		h = new Harness({ mode: "tui" });
		const rt = h.rt;
		const epoch = rt.epoch;
		rt.onSessionClear();
		expect(rt.epoch).toBe(epoch + 1);
		expect(rt.coordinator.reminders.restored).toContain("cleared");
		expect(h.rt).toBe(rt);
	});

	test("spend is accounted live per completed message; the ceiling stops new work", async () => {
		h = new Harness({ env: { maxCostUsd: 0.0015 } });
		h.factory.brains.set("w", reporter("@coordinator hi"));
		await h.swarm({ action: "add", name: "w", brief: "x" });
		await until(() => h.member("w").stats.cost > 0, 1000, "spend recorded");
		const st = await h.swarm({ action: "status" });
		const row = (st.details.members as { name: string; cost?: number; tokens?: number }[]).find(m => m.name === "w");
		expect(row?.tokens).toBeGreaterThan(0);
		await until(() => {
			try {
				return JSON.parse(readFileSync(join(h.dir, "metrics.json"), "utf8")).spend.cost > 0;
			} catch {
				return false;
			}
		}, 1000, "metrics spend");
		await until(() => h.rt.spendExceeded(), 1000, "ceiling reached");
		const refused = await h.swarm({ action: "add", name: "more", brief: "x" });
		expect(String(refused.details.error)).toContain("spend ceiling");
		expect(h.rt.outcome?.value).toBe("incomplete");
	});

	test("under a ceiling, tokens without a price make the spend unknown, which fails closed (H6)", async () => {
		h = new Harness({ env: { maxCostUsd: 5 } });
		h.factory.usage.set("free", { totalTokens: 40 });
		h.factory.brains.set("free", reporter("@coordinator hi"));
		await h.swarm({ action: "add", name: "free", brief: "x" });
		await until(() => h.rt.spendExceeded(), 1000, "spend unknown");
		expect(h.rt.spendUnknown).toContain("without a price");
		expect(h.rt.coordinator.notices.some(n => n.kind === "cost" && n.text.includes("unknown"))).toBe(true);
		expect(h.rt.outcome?.value).toBe("incomplete");
		const st = await h.swarm({ action: "status" });
		expect((st.details.spend as { unknown?: string }).unknown).toContain("without a price");
		const refused = await h.swarm({ action: "add", name: "more", brief: "x" });
		expect(String(refused.details.error)).toContain("spend ceiling");
		h.rt.writeMetrics();
		expect(JSON.parse(readFileSync(join(h.dir, "metrics.json"), "utf8")).spend.unknown).toContain("without a price");
	});

	test("without a ceiling an unpriced message is only counted, never refused", async () => {
		h = new Harness();
		h.factory.usage.set("free", { totalTokens: 40 });
		h.factory.brains.set("free", reporter("@coordinator hi"));
		await h.swarm({ action: "add", name: "free", brief: "x" });
		await until(() => h.member("free").stats.tokens > 0, 1000, "tokens counted");
		expect(h.rt.spendExceeded()).toBe(false);
		expect(h.rt.spendUnknown).toBeUndefined();
	});

	test("a host cost-cap refusal ends the run as a cost failure without an automatic retry (H6)", async () => {
		h = new Harness();
		h.factory.brains.set("capped", async t => {
			t.session.costCapRefusal = { message: "Session spend $1.02 reached the $1.00 cap" };
		});
		await h.swarm({ action: "add", name: "capped", brief: "x" });
		const m = h.member("capped");
		await until(() => m.failure !== null, 1000, "failure recorded");
		expect(m.failure?.kind).toBe("cost");
		expect(m.failure?.text).toContain("$1.00 cap");
		expect(m.retryToken).toBe(false);
		expect(h.rt.coordinator.notices.some(n => n.kind === "failure")).toBe(true);
	});

	test("in-flight overshoot across workers is accounted and matches metrics.json (H6)", async () => {
		h = new Harness({ env: { maxCostUsd: 0.0025 } });
		const go = Promise.withResolvers<void>();
		const busy = async (t: TurnCtx) => {
			await go.promise;
			for (let i = 0; i < 3; i++) await t.call("read_board", {});
			await t.call("post_message", { text: "@coordinator done" });
		};
		h.factory.brains.set("a", busy);
		h.factory.brains.set("b", busy);
		await h.swarm({ action: "add", name: "a", brief: "x" });
		await h.swarm({ action: "add", name: "b", brief: "x" });
		go.resolve();
		await until(() => ["a", "b"].every(n => h.member(n).phase === "idle"), 2000, "both settled");
		const total = h.member("a").stats.cost + h.member("b").stats.cost;
		// Both runs were already in flight: they finished, overshooting the ceiling.
		expect(total).toBeGreaterThan(0.0025);
		expect(h.rt.spendExceeded()).toBe(true);
		h.rt.writeMetrics();
		const live = JSON.parse(readFileSync(join(h.dir, "metrics.json"), "utf8"));
		expect(live.spend.cost).toBeCloseTo(total, 6);
		expect(live.members.a.cost + live.members.b.cost).toBeCloseTo(total, 6);
		await h.rt.shutdown();
		const final = JSON.parse(readFileSync(join(h.dir, "metrics.json"), "utf8"));
		expect(final.spend.cost).toBeCloseTo(total, 6);
	});
});
