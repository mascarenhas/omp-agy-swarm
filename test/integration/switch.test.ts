// I7 model/effort switching with the SW-04 corrections (recovery by actual resulting state).

import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEnv } from "../../src/env.ts";
import { stopGate } from "../../src/runtime/gate.ts";
import { applyPreSwarmSwitch } from "../../src/runtime/models.ts";
import { type OpsContext, swarmOp } from "../../src/tools/ops.ts";
import { FakeBinding, fakeCaps, fastTimers, Harness, MODELS, settle, until } from "../helpers/harness.ts";
import type { TurnCtx } from "../helpers/scripted-session.ts";

let h: Harness;
beforeAll(() => fastTimers());
afterEach(async () => {
	await h?.close();
});

async function idle(name: string, model = "mock/worker-a", effort = "low") {
	h.factory.brains.set(name, async (t: TurnCtx) => {
		await t.call("post_message", { text: t.input.includes("You are `") ? "ready" : "@coordinator ack" });
	});
	await h.swarm({ action: "add", name, brief: "x", model, effort });
	await until(() => h.member(name).phase === "idle", 2000, `${name} idle`);
}

describe("switch (I7, SW-04)", () => {
	test("effort-only change on an idle worker is immediate and does not wake it", async () => {
		h = new Harness();
		await idle("w");
		const r = await h.swarm({ action: "model", name: "w", effort: "high" });
		const sw = (r.details.switched as { effort: string; resumed: boolean }[])[0];
		expect(sw?.effort).toBe("high");
		expect(sw?.resumed).toBe(false);
		expect(h.member("w").phase).toBe("idle");
		expect(h.session("w").model?.id).toBe("worker-a");
	});

	test("idle worker: the switch keeps its session, then exactly one wake carries a post from meanwhile", async () => {
		h = new Harness();
		await idle("w");
		const original = h.session("w");
		const gen = h.member("w").gen;
		h.factory.switchModes.set("w", "slow");
		const switching = h.swarm({ action: "model", name: "w", model: "mock/worker-b", effort: "high" });
		await until(() => h.member("w").phase === "switching", 1000, "switching");
		const p = await h.post("@w new info");
		expect(p.details.woke).toEqual([]);
		const r = await switching;
		const sw = (r.details.switched as { model: string; effort: string; resumed: boolean }[])[0];
		expect(sw?.model).toBe("mock/worker-b");
		expect(sw?.effort).toBe("high");
		expect(sw?.resumed).toBe(true);
		const s = h.session("w");
		expect(s).toBe(original);
		expect(h.factory.created).toHaveLength(1);
		expect(h.member("w").gen).toBe(gen);
		expect(h.member("w").agentId).toBe(original.agentId);
		await until(() => s.inputs.length === 2, 1000, "one wake");
		expect(s.inputs[1]).toContain("new info");
		await settle(10);
		expect(s.inputs).toHaveLength(2);
	});

	test("kill during a switch wins: no resume, no roster model change", async () => {
		h = new Harness();
		await idle("w");
		h.factory.switchModes.set("w", "slow");
		const switching = h.swarm({ action: "model", name: "w", model: "mock/worker-b" });
		await until(() => h.member("w").phase === "switching", 1000, "switching");
		await h.swarm({ action: "kill", name: "w" });
		const r = await switching;
		expect(r.details.errors).toBeDefined();
		expect(h.member("w").killed).toBe(true);
		await settle(10);
		expect(h.session("w").inputs.length).toBe(1);
	});

	test("an exception after the host switched reads back the actual model and restores a viable phase", async () => {
		h = new Harness();
		await idle("w");
		h.factory.switchModes.set("w", "throw-after");
		const r = await h.swarm({ action: "model", name: "w", model: "mock/worker-b" });
		const err = (r.details.errors as { error: string }[])[0]?.error ?? "";
		expect(err).toContain("is on mock/worker-b");
		const m = h.member("w");
		expect(m.model).toBe("mock/worker-b");
		expect(m.op).toBeUndefined();
		expect(m.phase).toBe("idle");
		await h.post("@w carry on");
		await until(() => h.session("w").inputs.length === 2, 1000, "still wakes");
	});

	test("effort switch on a failed idle worker clears the failure and resumes it (resumed: true)", async () => {
		h = new Harness();
		let runs = 0;
		h.factory.brains.set("f", async t => {
			runs++;
			if (runs === 1) t.fail("upstream error");
			await t.call("post_message", { text: "@coordinator recovered" });
		});
		await h.swarm({ action: "add", name: "f", brief: "x", model: "mock/worker-a", effort: "low" });
		await until(() => h.member("f").failure !== null, 1000, "failed");
		const r = await h.swarm({ action: "model", name: "f", effort: "high" });
		expect((r.details.switched as { resumed: boolean }[])[0]?.resumed).toBe(true);
		await until(() => runs === 2, 1000, "resumed");
		expect(h.member("f").failure).toBeNull();
	});

	test("missing credentials leave the member untouched", async () => {
		h = new Harness();
		h.binding.models_ = [...MODELS, { provider: "mock", id: "noauth", reasoning: true }];
		await idle("w");
		const r = await h.swarm({ action: "model", name: "w", model: "mock/noauth" });
		expect(String((r.details.errors as { error: string }[])[0]?.error)).toContain("credentials");
		expect(h.member("w").phase).toBe("idle");
		expect(h.member("w").model).toBe("mock/worker-a");
	});

	test("worker self switch is scheduled and applied at its run boundary", async () => {
		h = new Harness();
		let n = 0;
		h.factory.brains.set("self", async t => {
			n++;
			if (n === 1) {
				const r = await t.call("swarm", { action: "model", model: "mock/worker-b" });
				expect(r.details.scheduled).toBeDefined();
				await t.call("post_message", { text: "@coordinator switching" });
			} else await t.call("post_message", { text: "@coordinator on b" });
		});
		await h.swarm({ action: "add", name: "self", brief: "x" });
		await until(() => n === 2, 2000, "resumed after the boundary switch");
		expect(h.member("self").model).toBe("mock/worker-b");
		expect(h.session("self").inputs[1]).toContain("Your model is now mock/worker-b");
	});

	test("out-of-band model change is read back and reported", async () => {
		h = new Harness();
		await idle("w");
		const s = h.session("w");
		s.model = MODELS[2];
		s.emit({ type: "model_changed" });
		expect(h.member("w").model).toBe("mock/worker-b");
		expect(h.rt.coordinator.notices.some(n => n.kind === "external_change")).toBe(true);
	});

	test("coordinator self switch: interactive at agent_end; effort only if the model switch succeeded", async () => {
		h = new Harness({ mode: "tui" });
		await h.post("x");
		const r = await h.swarm({ action: "model", model: "mock/worker-b", effort: "low" });
		expect(r.details.scheduled).toBeDefined();
		expect(h.binding.currentModel?.id).toBe("coord");
		h.rt.onMainAgentStart();
		h.rt.onMainAgentEnd({});
		await until(() => h.binding.currentModel?.id === "worker-b" && h.binding.effort === "low", 1000, "applied");
		expect(h.binding.effort).toBe("low");
		h.binding.setModelResult = false;
		await h.swarm({ action: "model", model: "mock/worker-a", effort: "medium" });
		h.rt.onMainAgentStart();
		h.rt.onMainAgentEnd({});
		await until(() => h.rt.coordinator.notices.some(n => n.text.includes("failed")), 1000, "failure notice");
		expect(h.binding.effort).toBe("low");
	});

	test("coordinator self switch headless: applied inside the stop-gate, which continues the run without a refusal", async () => {
		h = new Harness();
		await h.post("x");
		await h.swarm({ action: "model", model: "mock/worker-b", effort: "medium" });
		const before = h.rt.gate.refusals;
		const res = await stopGate(h.rt, { signal: new AbortController().signal, lastStopReason: "stop" });
		expect(res?.decision).toBe("block");
		expect(res?.reason).toContain("Your model is now mock/worker-b (medium)");
		// A completed switch is not a refusal: it does not spend the refusal budget (H4).
		expect(h.rt.gate.refusals).toBe(before);
		expect(h.rt.metrics.gate_refusals).toBe(0);
	});

	test("headless switch that does not finish inside the stop fails closed: no turn on the old model (H4)", async () => {
		h = new Harness();
		await h.post("x");
		h.binding.setModelResult = "hang";
		await h.swarm({ action: "model", model: "mock/worker-a", effort: "low" });
		const res = await stopGate(h.rt, { signal: new AbortController().signal, lastStopReason: "stop" });
		expect(res).toBeUndefined();
		expect(h.rt.outcome?.value).toBe("incomplete");
		expect(h.rt.outcome?.reason).toContain("model switch did not finish");
		expect(h.binding.effort).toBe("high");
	});

	for (const failed of [false, true]) {
		test(`held headless run: ${failed ? "a failed turn applies no switch" : "a switch that does not finish starts no turn"}, and the run ends`, async () => {
			h = new Harness();
			const work = Promise.withResolvers<void>();
			h.factory.brains.set("w", () => work.promise);
			h.startTurn();
			await h.swarm({ action: "add", name: "w", brief: "x" });
			await until(() => h.binding.held, 1000, "held");
			h.binding.setModelResult = "hang";
			const setModel = spyOn(h.binding, "setModel");
			await h.swarm({ action: "model", model: "mock/worker-a", effort: "low" });
			h.endTurn(failed ? "error" : "stop");
			await until(() => !h.binding.held, 1000, "released");
			expect(setModel).toHaveBeenCalledTimes(failed ? 0 : 1);
			expect(h.rt.outcome).toMatchObject(failed
				? { value: "coordinator_failed", terminal: true }
				: { value: "incomplete", terminal: true, reason: expect.stringContaining("model switch did not finish") });
			expect(h.binding.wakes).toEqual([]);
			work.resolve();
		});
	}

	test("a late interactive completion of a coordinator self switch leaves effort alone (H4)", async () => {
		h = new Harness({ mode: "tui" });
		await h.post("x");
		await h.swarm({ action: "model", model: "mock/worker-b", effort: "low" });
		const slow = Promise.withResolvers<void>();
		h.binding.setModelDelay = slow.promise;
		h.rt.onMainAgentStart();
		h.rt.onMainAgentEnd({});
		await until(() => h.rt.coordinator.notices.some(n => n.text.includes("still being applied")), 1000, "pending notice");
		// The coordinator works on (old model) while the host is still switching.
		h.rt.onMainAgentStart();
		slow.resolve();
		await until(() => h.rt.coordinator.notices.some(n => n.text.includes("completed late")), 1000, "late notice");
		expect(h.binding.currentModel?.id).toBe("worker-b");
		expect(h.binding.effort).toBe("high"); // never applied mid-turn
	});
});

describe("before any swarm exists (M3)", () => {
	test("the coordinator's own model and effort change without creating a swarm; a refused add creates none either", async () => {
		const root = mkdtempSync(join(tmpdir(), "swarm-pre-"));
		const swarmDir = join(root, "swarm");
		try {
			const binding = new FakeBinding("01a1fc2e-701b-741a-8abd-a6061302517e", "print", root);
			let ensured = 0;
			const ctx: OpsContext = {
				rt: null,
				caller: null,
				ensure: () => {
					ensured++;
					return { error: "would create a swarm" };
				},
				env: { ...readEnv({}), dir: swarmDir },
				binding,
				caps: fakeCaps,
				toolCallId: "t1",
				signal: undefined,
				isWorker: false,
			};
			const effort = await swarmOp(ctx, { action: "model", effort: "low" });
			expect(effort.isError).toBeUndefined();
			expect(binding.effort).toBe("low");
			const sched = await swarmOp(ctx, { action: "model", model: "mock/worker-b", effort: "medium" });
			expect(sched.details.scheduled).toBeDefined();
			expect(binding.pendingSelfSwitch).toEqual({ model: "mock/worker-b", effort: "medium" });
			expect(binding.currentModel?.id).toBe("coord");
			const badAdd = await swarmOp(ctx, { action: "add", name: "x" });
			expect(badAdd.isError).toBe(true);
			const badChannel = await swarmOp(ctx, { action: "add", name: "x", brief: "y", channels: ["nope"] });
			expect(badChannel.isError).toBe(true);
			expect(ensured).toBe(0);
			expect(existsSync(swarmDir)).toBe(false);
			expect(readdirSync(root)).toEqual([]);
			// At the run boundary the binding applies it: model first, effort only after success.
			const res = await applyPreSwarmSwitch(binding, 200);
			expect(res?.state).toBe("ok");
			expect(binding.currentModel?.id).toBe("worker-b");
			expect(binding.effort).toBe("medium");
			expect(binding.pendingSelfSwitch).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a pre-swarm self switch is handed to the runtime when a swarm is created first", async () => {
		h = new Harness({ mode: "tui" });
		await h.rt.shutdown();
		h.binding.pendingSelfSwitch = { model: "mock/worker-b", effort: "low" };
		const rt = h.reopen();
		expect(rt.coordinatorSwitch).toEqual({ model: "mock/worker-b", effort: "low" });
		expect(h.binding.pendingSelfSwitch).toBeUndefined();
	});

	test("persistent effort stays persistent on supporting models and clears to default (never low) on unsupported models", async () => {
		h = new Harness();
		h.binding.currentModel = MODELS.find(m => m.id === "worker-persistent");
		h.binding.effort = "persistent";

		// Inherited persistent onto a supporting model keeps persistent.
		const supportedAdd = await h.swarm({ action: "add", name: "pers", brief: "run persistent" });
		expect(supportedAdd.isError).toBeUndefined();
		expect(h.session("pers").opts.effort).toBe("persistent");
		expect(h.session("pers").opts.unsetEffort).toBeUndefined();

		// Inherited persistent onto an unsupported model without defaultLevel clears to unset default (never supported[0] = low).
		const unsupportedAdd = await h.swarm({ action: "add", name: "fable", brief: "run default", model: "mock/worker-limited" });
		expect(unsupportedAdd.isError).toBeUndefined();
		expect(h.session("fable").opts.effort).toBeUndefined();
		expect(h.session("fable").opts.unsetEffort).toBe(true);
		expect(String((unsupportedAdd.details.notes as string[])?.[0] ?? "")).toContain("'persistent' → default");

		// Switching an idle worker from high to persistent on an unsupported model clears effort to default.
		await idle("w", "mock/worker-limited", "high");
		const sw = await h.swarm({ action: "model", name: "w", effort: "persistent" });
		expect(sw.isError).toBeUndefined();
		expect(h.session("w").thinkingLevel).toBeUndefined();
		expect(h.member("w").effort).toBe("");

		// Switching an idle worker from mock/worker-persistent:persistent to mock/worker-limited clears effort via inherit.
		await idle("wp", "mock/worker-persistent", "persistent");
		const swModel = await h.swarm({ action: "model", name: "wp", model: "mock/worker-limited" });
		expect(swModel.isError).toBeUndefined();
		expect(h.session("wp").model?.id).toBe("worker-limited");
		expect(h.session("wp").thinkingLevel).toBeUndefined();
		expect(h.member("wp").effort).toBe("");

		// Second-generation add and fork from a differently configured source inherit the caller's unset effort explicitly.
		await idle("hi", "mock/worker-a", "high");
		const hiFile = join(h.dir, "sessions", h.member("hi").sessionFile!);
		mkdirSync(join(h.dir, "sessions"), { recursive: true });
		writeFileSync(hiFile, `${JSON.stringify({ type: "session", version: 3, id: h.member("hi").conversationId, timestamp: new Date().toISOString(), cwd: h.dir })}\n`);
		h.binding.currentModel = MODELS.find(m => m.id === "worker-limited");
		h.binding.effort = undefined;
		const secondGen = await h.swarm({ action: "add", name: "gen2", brief: "inherit unset from coordinator" });
		expect(secondGen.isError).toBeUndefined();
		expect(h.session("gen2").opts.effort).toBeUndefined();
		expect(h.session("gen2").opts.unsetEffort).toBe(true);

		const forkFromHigh = await h.swarm({ action: "add", name: "forked", brief: "fork high with unset caller", fork: "hi" });
		expect(forkFromHigh.isError).toBeUndefined();
		expect(h.session("forked").opts.effort).toBeUndefined();
		expect(h.session("forked").opts.unsetEffort).toBe(true);
	});
});
