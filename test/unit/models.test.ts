// §4.1–4.2 resolution and effort (with the SW-14 explicit alias-suffix parsing).

import { describe, expect, test } from "bun:test";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { applyCoordinatorSwitch, applyPreSwarmSwitch, effortsOf, resolveEffort, resolveSpec } from "../../src/runtime/models.ts";
import { rewriteScoutSpawnPatterns, sanitizeScoutOverrideModel, thinkingCaps } from "../../src/runtime/omp-adapter.ts";
import type { ModelInfo } from "../../src/runtime/ports.ts";
import { FakeBinding, fakeCaps, Harness } from "../helpers/harness.ts";

const LIST: ModelInfo[] = [
	{ provider: "zai", id: "glm-4.7:max", reasoning: true },
	{ provider: "ollama", id: "qwen3:8b", reasoning: true },
	{ provider: "or", id: "x:free", reasoning: true },
	{ provider: "odd", id: "literal:low", reasoning: true },
	{ provider: "odd", id: "literal:persistent", reasoning: true },
	{ provider: "odd", id: "literal", reasoning: true },
	{ provider: "anthropic", id: "claude-haiku-5-5", reasoning: true },
	{ provider: "openrouter", id: "claude-haiku-5-5", reasoning: true },
	{ provider: "mock", id: "worker-b", reasoning: true },
	{ provider: "mock", id: "worker-limited", reasoning: true },
	{ provider: "mock", id: "worker-persistent", reasoning: true },
	{ provider: "mock", id: "worker-default-high", reasoning: true },
	{ provider: "mock", id: "plain", reasoning: false },
];
const alias = (s: string) => (s === "@smol" ? LIST.find(m => m.id === "worker-b") : undefined);
const ok = (spec: string, caller?: ModelInfo) => {
	const r = resolveSpec(spec, LIST, caller, alias);
	if ("error" in r) throw new Error(r.error);
	return r;
};

describe("resolveSpec", () => {
	test("literal ids containing colons win before any effort split", () => {
		expect(ok("zai/glm-4.7:max").model.id).toBe("glm-4.7:max");
		expect(ok("glm-4.7:max").suffixEffort).toBeUndefined();
		expect(ok("qwen3:8b").model.provider).toBe("ollama");
		expect(ok("x:free").model.id).toBe("x:free");
		expect(ok("odd/literal:low").model.id).toBe("literal:low");
		expect(ok("odd/literal:low").suffixEffort).toBeUndefined();
		expect(ok("odd/literal:persistent").model.id).toBe("literal:persistent");
		expect(ok("odd/literal:persistent").suffixEffort).toBeUndefined();
	});

	test("a tagged id plus an effort suffix (including :persistent)", () => {
		const r = ok("zai/glm-4.7:max:high");
		expect(r.model.id).toBe("glm-4.7:max");
		expect(r.suffixEffort).toBe("high");
		const p = ok("mock/worker-persistent:persistent");
		expect(p.model.id).toBe("worker-persistent");
		expect(p.suffixEffort).toBe("persistent");
		const ap = ok("@smol:persistent");
		expect(ap.model.id).toBe("worker-b");
		expect(ap.suffixEffort).toBe("persistent");
	});

	test("bare ambiguity prefers the caller's provider, else fails with choices", () => {
		expect(ok("claude-haiku-5-5", { provider: "openrouter", id: "x" }).model.provider).toBe("openrouter");
		const r = resolveSpec("claude-haiku-5-5", LIST, { provider: "mock", id: "x" }, alias);
		expect("error" in r && r.error).toContain("ambiguous model id; use one of: anthropic/claude-haiku-5-5, openrouter/claude-haiku-5-5");
	});

	test("qualified unknown fails closed with suggestions; auto is rejected", () => {
		const r = resolveSpec("anthropic/claude-haiku-9", LIST, undefined, alias);
		expect("error" in r && r.error).toContain("unknown model anthropic/claude-haiku-9");
		expect("error" in r && r.error).toContain("anthropic/claude-haiku-5-5");
		const a = resolveSpec("mock/worker-b:auto", LIST, undefined, alias);
		expect("error" in a && a.error).toBe("auto effort is not supported");
	});

	test("@role aliases resolve through the host; suffixes are parsed explicitly", () => {
		const r = ok("@smol:high");
		expect(r.model.id).toBe("worker-b");
		expect(r.suffixEffort).toBe("high");
		expect(r.notes[0]).toContain("alias @smol → mock/worker-b");
		const bad = resolveSpec("@smol:fast", LIST, undefined, alias);
		expect("error" in bad && bad.error).toContain('invalid effort suffix ":fast"');
		const none = resolveSpec("@nope", LIST, undefined, alias);
		expect("error" in none).toBe(true);
	});
});

describe("resolveEffort", () => {
	test("clamps with a note; non-reasoning is off; inherit passes undefined", () => {
		const lim = LIST.find(m => m.id === "worker-limited")!;
		expect(resolveEffort(fakeCaps, lim, "medium")).toEqual({ effort: "low", note: "mock/worker-limited supports low, high; 'medium' → 'low'" });
		expect(resolveEffort(fakeCaps, lim, "high")).toEqual({ effort: "high" });
		expect(resolveEffort(fakeCaps, lim, "off")).toEqual({ effort: "off" });
		expect(resolveEffort(fakeCaps, lim, undefined)).toEqual({ effort: undefined });
		const plain = LIST.find(m => m.id === "plain")!;
		expect(resolveEffort(fakeCaps, plain, "high").effort).toBe("off");
		expect(resolveEffort(fakeCaps, plain, "high").note).toContain("does not reason");
	});

	test("persistent keeps persistent when supported, uses defaultLevel when declared, and falls back to unset default (never supported[0]) otherwise", () => {
		const pers = LIST.find(m => m.id === "worker-persistent")!;
		expect(resolveEffort(fakeCaps, pers, "persistent")).toEqual({ effort: "persistent" });
		expect(effortsOf(fakeCaps, pers)).toContain("persistent");

		const withDefault = LIST.find(m => m.id === "worker-default-high")!;
		expect(resolveEffort(fakeCaps, withDefault, "persistent")).toEqual({
			effort: "high",
			note: "mock/worker-default-high supports low, medium, high; 'persistent' → 'high'",
		});

		const lim = LIST.find(m => m.id === "worker-limited")!;
		expect(resolveEffort(fakeCaps, lim, "persistent")).toEqual({
			effort: undefined,
			unset: true,
			note: "mock/worker-limited supports low, high; 'persistent' → default",
		});

		const plain = LIST.find(m => m.id === "plain")!;
		expect(resolveEffort(fakeCaps, plain, "persistent")).toEqual({
			effort: "off",
			note: "mock/plain does not reason; effort 'persistent' → 'off'",
		});
	});

	test("reasoning model with empty effort ladder leaves effort unset instead of forcing off, and ordinary requests never promote to persistent", () => {
		const opaqueReasoner: ModelInfo = { provider: "mock", id: "opaque-reasoner", reasoning: true };
		const emptyCaps = {
			supportedEfforts: () => [] as string[],
			clamp: () => undefined,
		};
		expect(resolveEffort(emptyCaps, opaqueReasoner, "high")).toEqual({
			effort: undefined,
			unset: true,
			note: "mock/opaque-reasoner has no controllable effort levels; 'high' → default",
		});
		expect(resolveEffort(emptyCaps, opaqueReasoner, "persistent")).toEqual({
			effort: undefined,
			unset: true,
			note: "mock/opaque-reasoner has no controllable effort levels; 'persistent' → default",
		});
		expect(resolveEffort(emptyCaps, opaqueReasoner, "off")).toEqual({ effort: "off" });
		expect(resolveEffort(emptyCaps, opaqueReasoner, undefined)).toEqual({ effort: undefined });

		const persistentOnlyModel: ModelInfo = { provider: "mock", id: "persistent-only", reasoning: true };
		const persistentOnlyCaps = {
			supportedEfforts: () => ["persistent"],
			clamp: () => undefined,
		};
		expect(resolveEffort(persistentOnlyCaps, persistentOnlyModel, "high")).toEqual({
			effort: undefined,
			unset: true,
			note: "mock/persistent-only supports persistent; 'high' → default",
		});
		expect(resolveEffort(persistentOnlyCaps, persistentOnlyModel, "persistent")).toEqual({ effort: "persistent" });
	});

	test("scout override sanitizer and spawn hook exclude persistent while preserving literal :persistent model ids", () => {
		const isLiteral = (p: string) => p === "odd/literal:persistent" || p === "literal:persistent";
		expect(sanitizeScoutOverrideModel("openai-codex/gpt-6.3-astra:persistent", undefined, isLiteral)).toBe("openai-codex/gpt-6.3-astra");
		expect(sanitizeScoutOverrideModel("openai-codex/gpt-6.3-astra:pers", undefined, isLiteral)).toBe("openai-codex/gpt-6.3-astra");
		expect(sanitizeScoutOverrideModel("openai-codex/gpt-6.3-astra:persistent", "low", isLiteral)).toBe("openai-codex/gpt-6.3-astra:low");
		expect(sanitizeScoutOverrideModel("odd/literal:persistent", undefined, isLiteral)).toBe("odd/literal:persistent");
		expect(sanitizeScoutOverrideModel("odd/literal:persistent", "high", isLiteral)).toBe("odd/literal:persistent:high");

		expect(
			rewriteScoutSpawnPatterns(["openai-codex/gpt-6.3-astra:persistent", "openai-codex/gpt-6.3-astra:pers"], {
				overrideEffort: undefined,
				defaultEffort: "high",
				customThinkingLevel: undefined,
				isLiteralModel: isLiteral,
			}),
		).toEqual(["openai-codex/gpt-6.3-astra:high", "openai-codex/gpt-6.3-astra:high"]);

		expect(
			rewriteScoutSpawnPatterns(["openai-codex/gpt-6.3-astra"], {
				overrideEffort: undefined,
				defaultEffort: "high",
				customThinkingLevel: "persistent",
				isLiteralModel: isLiteral,
			}),
		).toEqual(["openai-codex/gpt-6.3-astra:high"]);

		expect(
			rewriteScoutSpawnPatterns(["openai-codex/gpt-6.3-astra:persistent", "mock/worker-a"], {
				overrideEffort: undefined,
				defaultEffort: "high",
				customThinkingLevel: "low",
				isLiteralModel: isLiteral,
			}),
		).toEqual(["openai-codex/gpt-6.3-astra:low", "mock/worker-a"]);

		expect(
			rewriteScoutSpawnPatterns(["odd/literal:persistent"], {
				overrideEffort: undefined,
				defaultEffort: "high",
				customThinkingLevel: undefined,
				isLiteralModel: isLiteral,
			}),
		).toEqual(["odd/literal:persistent:high"]);
	});

	test("real host thinkingCaps matches omp 19.6.0 persistent semantics on bundled catalog models", () => {
		const astra = getBundledModels("openai-codex").find(m => m.id === "gpt-6.3-astra");
		expect(astra).toBeDefined();
		expect(thinkingCaps.supportedEfforts(astra!)).toContain("persistent");
		expect(resolveEffort(thinkingCaps, astra!, "persistent")).toEqual({ effort: "persistent" });

		const fable = getBundledModels("anthropic").find(m => m.id === "claude-fable-5-2");
		expect(fable).toBeDefined();
		expect(thinkingCaps.supportedEfforts(fable!)).not.toContain("persistent");
		const fableRes = resolveEffort(thinkingCaps, fable!, "persistent");
		expect(fableRes.effort).toBeUndefined();
		expect(fableRes.unset).toBe(true);
		expect(fableRes.note).toContain("'persistent' → default");
	});
});

describe("applyPreSwarmSwitch", () => {
	test("reports a synchronous effort failure after changing the model", async () => {
		const binding = new FakeBinding("pre-swarm", "print", process.cwd());
		binding.pendingSelfSwitch = { model: "mock/worker-b", effort: "low" };
		binding.setThinkingLevel = () => { throw new Error("could not apply effort"); };

		expect(await applyPreSwarmSwitch(binding, 200)).toEqual({
			state: "failed",
			text: "[swarm] Your model is now mock/worker-b (high), but applying effort low failed (could not apply effort). Continue.",
		});
		expect(binding.pendingSelfSwitch).toBeUndefined();
	});

	test("reports a synchronous model failure without changing effort", async () => {
		const binding = new FakeBinding("pre-swarm", "print", process.cwd());
		binding.pendingSelfSwitch = { model: "mock/worker-b", effort: "low" };
		binding.setModel = () => { throw new Error("could not apply model"); };

		expect(await applyPreSwarmSwitch(binding, 200)).toEqual({
			state: "failed",
			text: "[swarm] Your switch to mock/worker-b failed (could not apply model); you are on mock/coord (high). Continue.",
		});
		expect(binding.pendingSelfSwitch).toBeUndefined();
	});
});

test("applyCoordinatorSwitch reports a synchronous model failure without changing effort", async () => {
	const h = new Harness();
	try {
		h.rt.coordinatorSwitch = { model: "mock/worker-b", effort: "low" };
		h.binding.setModel = () => { throw new Error("could not apply model"); };

		expect(await applyCoordinatorSwitch(h.rt, 200)).toEqual({
			state: "failed",
			text: "[swarm] Your switch to mock/worker-b failed (could not apply model); you are on mock/coord (high). Continue.",
		});
		expect(h.rt.coordinatorSwitch).toBeUndefined();
	} finally {
		await h.close();
	}
});

test("applyPreSwarmSwitch and applyCoordinatorSwitch clear effort via inherit when unsetEffort is true", async () => {
	const binding = new FakeBinding("pre-swarm-unset", "print", process.cwd());
	binding.effort = "persistent";
	binding.pendingSelfSwitch = { model: "mock/worker-b", effort: undefined, unsetEffort: true };
	expect(await applyPreSwarmSwitch(binding, 200)).toEqual({
		state: "ok",
		text: "[swarm] Your model is now mock/worker-b (default). Continue.",
	});
	expect(binding.effort).toBeUndefined();

	const h = new Harness();
	try {
		h.binding.effort = "persistent";
		h.rt.coordinatorSwitch = { model: "mock/worker-b", effort: undefined, unsetEffort: true };
		expect(await applyCoordinatorSwitch(h.rt, 200)).toEqual({
			state: "ok",
			text: "[swarm] Your model is now mock/worker-b (default). Continue.",
		});
		expect(h.binding.effort).toBeUndefined();
		expect(h.rt.coordinator.effort).toBe("");
	} finally {
		await h.close();
	}
});
