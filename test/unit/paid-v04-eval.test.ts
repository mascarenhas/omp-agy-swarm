// Deterministic unit tests for the v0.4.0 paid evaluation's safety gates, bundled tariff validator,
// credential stripping, request-shape validation, strict ordered SSE/JSON finality state machine,
// parent-owned HTTP billing proxy (cap enforcement, redirect rejection, single-use settlement),
// and unconditional process-group reaping.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assertHardCapUsd,
	buildAllowedChildEnv,
	createParentBillingProxy,
	isProcessGroupAlive,
	paidGate,
	parseArgs,
	reapProcessGroup,
	validateAuthorizedModel,
} from "../e2e/paid-autobio-v04.ts";
import {
	assertLiveWorkersSandboxed,
	type AuthorizedTarget,
	computeUsd,
	computeWorstCaseReservationUsd,
	createOpenAiSseFinalityTracker,
	extractOpenAiUsage,
	hasSandboxedReadWriteTools,
	parseTerminalOpenAiJsonUsage,
	parseTerminalOpenAiStreamUsage,
	SANDBOXED_TOOL_MARKER,
	validateProxyRequestShape,
} from "../e2e/paid-v04-observer.ts";

describe("paid-autobio-v04 gates, tariff pinning, and env isolation", () => {
	test("paidGate refuses CI, skips without dual opt-in, and admits clean local run", () => {
		const args = parseArgs(["--paid", "--max-usd", "10"]);
		expect(paidGate(args, { CI: "true", OMP_SWARM_PAID: "1" })).toMatchObject({ run: false, exitCode: 2 });
		expect(paidGate(args, { GITHUB_ACTIONS: "true", OMP_SWARM_PAID: "1" })).toMatchObject({ run: false, exitCode: 2 });
		expect(paidGate(args, {})).toMatchObject({ run: false, exitCode: 0 });
		expect(paidGate(parseArgs([]), { OMP_SWARM_PAID: "1" })).toMatchObject({ run: false, exitCode: 0 });
		expect(paidGate(args, { OMP_SWARM_PAID: "1" })).toEqual({ run: true, exitCode: 0, message: "" });
		expect(() => parseArgs(["--paid", "--max-usd", "10.01"])).toThrow();
	});

	test("validateAuthorizedModel pins bundled HTTPS fixed-rate models and rejects local HTTP & tiered routes", () => {
		const valid = {
			provider: "opencode-go",
			id: "deepseek-v4.1-flash",
			api: "openai-completions",
			baseUrl: "https://opencode.ai/inference/go/v1",
			contextWindow: 1_000_000,
			maxTokens: 384_000,
			cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
		};
		const okRes = validateAuthorizedModel("opencode-go/deepseek-v4.1-flash", valid);
		expect(okRes.ok).toBe(true);
		if (okRes.ok) expect(okRes.target.endpoint).toBe("https://opencode.ai/inference/go/v1/chat/completions");

		// Local HTTP MUST be rejected in production (only permitted with explicit test flag).
		expect(validateAuthorizedModel("x/y", { ...valid, baseUrl: "http://127.0.0.1:8080/v1" }).ok).toBe(false);
		expect(validateAuthorizedModel("x/y", { ...valid, baseUrl: "http://127.0.0.1:8080/v1" }, { allowLocalHttpForTest: true }).ok).toBe(true);
		expect(validateAuthorizedModel("x/y", { ...valid, api: "anthropic-messages" }).ok).toBe(false);
		expect(validateAuthorizedModel("openrouter/x", { ...valid, provider: "openrouter" }).ok).toBe(false);
		expect(validateAuthorizedModel("x/y", { ...valid, cost: { ...valid.cost, longContext: { threshold: 1 } } }).ok).toBe(false);
		expect(validateAuthorizedModel("x/y", { ...valid, serviceTiers: ["flex"] }).ok).toBe(false);
	});

	test("buildAllowedChildEnv uses strict allowlist excluding broker, copilot, and arbitrary credentials", () => {
		const cleaned = buildAllowedChildEnv({
			PATH: "/usr/bin",
			HOME: "/tmp/home",
			OMP_AUTH_BROKER_URL: "http://127.0.0.1:9999",
			OMP_AUTH_BROKER_TOKEN: "broker-tok",
			COPILOT_GITHUB_TOKEN: "ghu-secret",
			OPENAI_API_KEY: "sk-secret",
			OPENCODE_API_KEY: "oc-secret",
			ANTHROPIC_AUTH_TOKEN: "ant-secret",
			MY_CUSTOM_SECRET: "nope",
			RANDOM_UNLISTED_VAR: "dropped",
		});
		expect(cleaned.PATH).toBe("/usr/bin");
		expect(cleaned.HOME).toBe("/tmp/home");
		expect(cleaned.OMP_AUTH_BROKER_URL).toBeUndefined();
		expect(cleaned.OMP_AUTH_BROKER_TOKEN).toBeUndefined();
		expect(cleaned.COPILOT_GITHUB_TOKEN).toBeUndefined();
		expect(cleaned.OPENAI_API_KEY).toBeUndefined();
		expect(cleaned.OPENCODE_API_KEY).toBeUndefined();
		expect(cleaned.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
		expect(cleaned.MY_CUSTOM_SECRET).toBeUndefined();
		expect(cleaned.RANDOM_UNLISTED_VAR).toBeUndefined();
	});

	test("hard <= $10 spend cap is enforced directly at billing boundary (not only CLI parseArgs)", () => {
		expect(() => assertHardCapUsd(10)).not.toThrow();
		expect(() => assertHardCapUsd(10.01)).toThrow();
		expect(() => assertHardCapUsd(0)).toThrow();
		expect(() => assertHardCapUsd(-1)).toThrow();
		expect(() => assertHardCapUsd(Number.NaN)).toThrow();
		expect(() => assertHardCapUsd(Number.POSITIVE_INFINITY)).toThrow();
		const target: AuthorizedTarget = {
			key: "opencode-go/deepseek-v4.1-flash",
			provider: "opencode-go",
			id: "deepseek-v4.1-flash",
			endpoint: "https://opencode.ai/inference/go/v1/chat/completions",
			contextWindow: 1_000_000,
			maxTokens: 100_000,
			maxTokensField: "max_completion_tokens",
			cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
		};
		for (const badCap of [10.01, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() =>
				createParentBillingProxy({ capUsd: badCap, target, upstreamApiKey: "k", logPath: "/tmp/unused-ledger.jsonl" }),
			).toThrow();
		}
	});
});

describe("paid-v04-observer request validation, strict ordered SSE finality, and parent proxy", () => {
	const target: AuthorizedTarget = {
		key: "opencode-go/deepseek-v4.1-flash",
		provider: "opencode-go",
		id: "deepseek-v4.1-flash",
		endpoint: "https://opencode.ai/inference/go/v1/chat/completions",
		contextWindow: 1_000_000,
		maxTokens: 100_000,
		maxTokensField: "max_completion_tokens",
		cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
	};

	test("validateProxyRequestShape rejects ambiguous/mismatched output caps, multi-choice, multimodal parts, non-default service_tier, and wrong model", () => {
		const ok = validateProxyRequestShape(
			JSON.stringify({ model: target.id, max_completion_tokens: 4_000, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
			target,
		);
		expect(ok.ok).toBe(true);
		expect(ok.requestedMaxOut).toBe(4_000);

		// Ambiguous dual output limit fields -> rejected!
		expect(
			validateProxyRequestShape(
				JSON.stringify({ model: target.id, max_completion_tokens: 4_000, max_tokens: 8_000, messages: [{ role: "user", content: "hi" }] }),
				target,
			).ok,
		).toBe(false);
		// Wrong field for target.maxTokensField -> rejected!
		expect(
			validateProxyRequestShape(
				JSON.stringify({ model: target.id, max_tokens: 4_000, messages: [{ role: "user", content: "hi" }] }),
				target,
			).ok,
		).toBe(false);
		// When target.maxTokensField is undefined, single field validates bounds but reserves full target.maxTokens (requestedMaxOut=undefined)!
		const unpinned = validateProxyRequestShape(
			JSON.stringify({ model: target.id, max_completion_tokens: 4_000, messages: [{ role: "user", content: "hi" }] }),
			{ ...target, maxTokensField: undefined },
		);
		expect(unpinned.ok).toBe(true);
		expect(unpinned.requestedMaxOut).toBeUndefined();

		expect(validateProxyRequestShape(JSON.stringify({ model: "other", messages: [{ role: "user", content: "hi" }] }), target).ok).toBe(false);
		expect(validateProxyRequestShape(JSON.stringify({ model: target.id, n: 2, messages: [{ role: "user", content: "hi" }] }), target).ok).toBe(false);
		expect(validateProxyRequestShape(JSON.stringify({ model: target.id, service_tier: "priority", messages: [{ role: "user", content: "hi" }] }), target).ok).toBe(false);
		expect(
			validateProxyRequestShape(
				JSON.stringify({ model: target.id, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }] }),
				target,
			).ok,
		).toBe(false);
	});

	test("extractOpenAiUsage handles DeepSeek cache hit/miss, ignores zero masks, and rejects conflicting counters", () => {
		expect(
			extractOpenAiUsage({
				usage: {
					prompt_tokens: 100,
					completion_tokens: 20,
					prompt_tokens_details: { cached_tokens: 0 },
					prompt_cache_hit_tokens: 80,
					prompt_cache_miss_tokens: 20,
				},
			}),
		).toEqual({ input: 20, output: 20, cacheRead: 80, cacheWrite: 0 });
		expect(extractOpenAiUsage({ usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 10 } })).toBeUndefined();
		expect(extractOpenAiUsage({ usage: { prompt_tokens: 100, completion_tokens: 20, cached_tokens: 50, prompt_cache_hit_tokens: 80 } })).toBeUndefined();
	});

	test("strict ordered SSE state machine rejects malformed frames, error frames, [DONE]-before-usage, and choice index !== 0", () => {
		const validSse = [
			'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}',
			'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":200,"prompt_cache_hit_tokens":800,"prompt_cache_miss_tokens":200}}',
			"data: [DONE]",
		].join("\n");
		expect(parseTerminalOpenAiStreamUsage(validSse)).toMatchObject({
			trustworthy: true,
			state: "saw_done",
			usage: { input: 200, output: 200, cacheRead: 800, cacheWrite: 0 },
		});

		// Malformed JSON frame invalidates the entire stream even if later trailer looks clean.
		const malformedMid = [
			"data: {not-json",
			'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
			'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}',
			"data: [DONE]",
		].join("\n");
		expect(parseTerminalOpenAiStreamUsage(malformedMid).trustworthy).toBe(false);

		// Provider error frame invalidates stream.
		const errorFrame = [
			'data: {"error":{"message":"rate limit"}}',
			'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":10}}',
			"data: [DONE]",
		].join("\n");
		expect(parseTerminalOpenAiStreamUsage(errorFrame).trustworthy).toBe(false);

		// [DONE] preceding usage invalidates stream.
		const doneBeforeUsage = [
			'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
			"data: [DONE]",
			'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}',
		].join("\n");
		expect(parseTerminalOpenAiStreamUsage(doneBeforeUsage).trustworthy).toBe(false);

		// Multi-choice index !== 0 invalidates stream.
		const multiChoice = [
			'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"},{"index":1,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":10}}',
			"data: [DONE]",
		].join("\n");
		expect(parseTerminalOpenAiStreamUsage(multiChoice).trustworthy).toBe(false);

		// Poisoned trailer after valid finish usage invalidates stream.
		const poisoned = createOpenAiSseFinalityTracker();
		poisoned.consumeData('{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":10}}');
		poisoned.consumeData('{"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10,"prompt_cache_hit_tokens":80,"prompt_cache_miss_tokens":5}}');
		poisoned.consumeData("[DONE]");
		expect(poisoned.finish().trustworthy).toBe(false);
		// Content/choice arriving AFTER finish_reason invalidates stream!
		const postFinishContent = [
			'data: {"choices":[{"index":0,"delta":{"content":"a"},"finish_reason":"stop"}]}',
			'data: {"choices":[{"index":0,"delta":{"content":"late"}}]}',
			'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}',
			"data: [DONE]",
		].join("\n");
		expect(parseTerminalOpenAiStreamUsage(postFinishContent).trustworthy).toBe(false);

		// Conflicting valid usage trailers fail closed instead of letting last-writer-win!
		const conflictingTrailers = [
			'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":50}}',
			'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}',
			"data: [DONE]",
		].join("\n");
		expect(parseTerminalOpenAiStreamUsage(conflictingTrailers).trustworthy).toBe(false);

		// Identical repeated usage trailer stays valid.
		const identicalTrailers = [
			'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":50}}',
			'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":50}}',
			"data: [DONE]",
		].join("\n");
		expect(parseTerminalOpenAiStreamUsage(identicalTrailers).trustworthy).toBe(true);

		// Non-streaming JSON requires choices.length === 1 with index 0 and finish_reason.
		expect(parseTerminalOpenAiJsonUsage('{"choices":[{"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":10}}').trustworthy).toBe(true);
		expect(parseTerminalOpenAiJsonUsage('{"choices":[{"index":1,"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":10}}').trustworthy).toBe(false);
		expect(parseTerminalOpenAiJsonUsage('{"choices":[{"finish_reason":"stop"},{"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":10}}').trustworthy).toBe(false);
		expect(parseTerminalOpenAiJsonUsage('{"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":10}}').trustworthy).toBe(false);
	});

	test("parent billing proxy injects real auth, enforces cap & redirect:'error', settles once, and retains full reservation on ambiguity", async () => {
		const dir = mkdtempSync(join(tmpdir(), "paid-v04-proxy-"));
		const seenHeaders: string[] = [];
		const seenRedirects: string[] = [];
		let mode: "ok-sse" | "ambiguous-sse" | "http-500" = "ok-sse";
		const fakeUpstream: typeof fetch = (async (_url, init) => {
			const hdrs = (init?.headers ?? {}) as Record<string, string>;
			seenHeaders.push(hdrs.authorization ?? "");
			seenRedirects.push(String(init?.redirect ?? ""));
			if (mode === "http-500") return new Response("boom", { status: 500, headers: { "content-type": "text/plain" } });
			const sse =
				mode === "ok-sse"
					? [
							'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}',
							'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":500,"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":1000}}',
							"data: [DONE]",
						].join("\n") + "\n"
					: ['data: {"choices":[{"index":0,"delta":{"content":"cut"}}]}', "data: [DONE]"].join("\n") + "\n";
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		}) as typeof fetch;

		const body = JSON.stringify({ model: target.id, max_completion_tokens: 4_000, stream: true, messages: [{ role: "user", content: "hello" }] });
		const reserve = computeWorstCaseReservationUsd(body, target, 4_000);
		// Cap allows 1 settled cheap call + 1 ambiguous full-reservation call, then blocks a 3rd.
		const proxy = createParentBillingProxy({
			capUsd: reserve * 1.4,
			target,
			upstreamApiKey: "sk-real-parent-secret",
			logPath: join(dir, "ledger.jsonl"),
			fetchImpl: fakeUpstream,
		});
		try {
			// Unauthorized dummy key -> 401 before touching upstream.
			const unauth = await fetch(`${proxy.baseUrl}/chat/completions`, { method: "POST", headers: { authorization: "Bearer wrong" }, body });
			expect(unauth.status).toBe(401);
			expect(seenHeaders.length).toBe(0);

			// Invalid shape (n=2) -> 400 before touching upstream.
			const badShape = await fetch(`${proxy.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
				body: JSON.stringify({ model: target.id, n: 2, messages: [{ role: "user", content: "hi" }] }),
			});
			expect(badShape.status).toBe(400);
			expect(proxy.rejectedShapeCount()).toBe(1);
			expect(seenHeaders.length).toBe(0);

			// 1st valid call -> settles to actual cheap usage; upstream saw real key & redirect:'error'.
			const r1 = await fetch(`${proxy.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
				body,
			});
			expect(r1.status).toBe(200);
			await r1.text();
			expect(seenHeaders[0]).toBe("Bearer sk-real-parent-secret");
			expect(seenRedirects[0]).toBe("error");
			const expectedActual = computeUsd({ input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 }, target.cost);
			expect(proxy.committedUsd()).toBeCloseTo(expectedActual, 10);

			// 2nd call with ambiguous SSE ([DONE] before finish) -> retains FULL worst-case reservation!
			mode = "ambiguous-sse";
			const r2 = await fetch(`${proxy.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
				body,
			});
			expect(r2.status).toBe(200);
			await r2.text();
			expect(proxy.incompleteCount()).toBe(1);
			expect(proxy.committedUsd()).toBeCloseTo(expectedActual + reserve, 10);

			// 3rd call would exceed cap (expectedActual + reserve + reserve > reserve * 1.4) -> 402 BEFORE upstream!
			mode = "ok-sse";
			const r3 = await fetch(`${proxy.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
				body,
			});
			expect(r3.status).toBe(402);
			expect(proxy.refusedCount()).toBe(1);
			expect(seenHeaders.length).toBe(2);
		} finally {
			proxy.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("parent billing proxy settles ok when client closes right after [DONE], but fails closed on mid-stream cancel", async () => {
		const dir = mkdtempSync(join(tmpdir(), "paid-v04-cancel-"));
		let scenario: "after-done" | "before-done" = "after-done";
		const fakeUpstream = (async () => {
			const enc = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					if (scenario === "after-done") {
						// Upstream delivers complete finish_reason + usage + [DONE], then leaves socket open
						// (like HTTP keep-alive before EOF when OpenAI SDK breaks on [DONE] and cancels).
						controller.enqueue(
							enc.encode(
								[
									'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}',
									'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":200,"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":1000}}',
									"data: [DONE]",
								].join("\n") + "\n\n",
							),
						);
					} else {
						// Upstream delivered finish_reason + usage WITHOUT [DONE] yet.
						controller.enqueue(
							enc.encode(
								[
									'data: {"choices":[{"index":0,"delta":{"content":"cut"},"finish_reason":"stop"}]}',
									'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":200,"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":1000}}',
								].join("\n") + "\n\n",
							),
						);
					}
				},
			});
			return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		}) as unknown as typeof fetch;

		const reqBody = JSON.stringify({ model: target.id, max_completion_tokens: 4_000, stream: true, messages: [{ role: "user", content: "hi" }] });
		const reserve = computeWorstCaseReservationUsd(reqBody, target, 4_000);
		const expectedActual = computeUsd({ input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }, target.cost);
		const proxy = createParentBillingProxy({
			capUsd: reserve * 3,
			target,
			upstreamApiKey: "sk-real-secret",
			logPath: join(dir, "ledger.jsonl"),
			fetchImpl: fakeUpstream,
		});
		try {
			// Case A: client reads chunk with [DONE] and immediately cancels -> settles "ok" at exact usage.
			scenario = "after-done";
			const r1 = await fetch(`${proxy.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
				body: reqBody,
			});
			const reader1 = r1.body!.getReader();
			const c1 = await reader1.read();
			expect(new TextDecoder().decode(c1.value)).toContain("data: [DONE]");
			await reader1.cancel("sdk done");
			// Give server cancel() tick to settle.
			await Bun.sleep(50);
			expect(proxy.incompleteCount()).toBe(0);
			expect(proxy.unsettledCount()).toBe(0);
			expect(proxy.committedUsd()).toBeCloseTo(expectedActual, 10);

			// Case B: client cancels BEFORE [DONE] -> MUST fail closed as incomplete-usage & retain full reservation.
			scenario = "before-done";
			const r2 = await fetch(`${proxy.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
				body: reqBody,
			});
			const reader2 = r2.body!.getReader();
			await reader2.read();
			await reader2.cancel("client aborted early");
			await Bun.sleep(50);
			expect(proxy.incompleteCount()).toBe(1);
			expect(proxy.unsettledCount()).toBe(0);
			expect(proxy.committedUsd()).toBeCloseTo(expectedActual + reserve, 10);
		} finally {
			proxy.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("reapProcessGroup terminates orphaned grandchild even AFTER leader process has exited", async () => {
		const setsid = Bun.which("setsid") ?? "/usr/bin/setsid";
		// Leader spawns a long-lived background child and exits immediately!
		const proc = Bun.spawn([setsid, "sh", "-c", "sleep 60 </dev/null >/dev/null 2>&1 &"], {
			stdout: "ignore",
			stderr: "ignore",
		});
		const pgid = proc.pid;
		expect(await proc.exited).toBe(0);
		// Even though leader exited, grandchild is STILL alive in process group `-pgid`!
		expect(isProcessGroupAlive(pgid)).toBe(true);
		const reap = await reapProcessGroup(pgid, 1_000);
		expect(reap.residualFound).toBe(true);
		expect(reap.reapedCleanly).toBe(true);
		expect(isProcessGroupAlive(pgid)).toBe(false);
	});

	test("assertLiveWorkersSandboxed fails closed on unwrapped or unsandboxed active workers and allows constructing/sandboxed workers", () => {
		const wrapped = new WeakSet<object>();
		const idleUnderConstruction = { id: "idle-session", active: false, tools: [{ name: "read" }] };
		const unwrappedRunning = { id: "unwrapped-session", active: true, tools: [{ name: "read" }] };
		const wrappedUnsandboxed = { id: "wrapped-unsandboxed", active: true, tools: [{ name: "read" }] };
		const wrappedSandboxed = {
			id: "wrapped-sandboxed",
			active: true,
			tools: [
				{ name: "read", [SANDBOXED_TOOL_MARKER]: true },
				{ name: "write", [SANDBOXED_TOOL_MARKER]: true },
				{ name: "post_message" },
			],
		};
		wrapped.add(wrappedUnsandboxed);
		wrapped.add(wrappedSandboxed);

		const isActive = (s: object) => (s as { active: boolean }).active;
		const getTools = (s: object) => (s as { tools: { name: string }[] }).tools;

		expect(hasSandboxedReadWriteTools(wrappedSandboxed.tools)).toBe(true);
		expect(hasSandboxedReadWriteTools(wrappedUnsandboxed.tools)).toBe(false);

		// Idle worker under construction + properly sandboxed active worker -> allowed.
		expect(() =>
			assertLiveWorkersSandboxed(
				[
					{ id: "Main", session: unwrappedRunning },
					{ id: "swarm~constructing", session: idleUnderConstruction },
					{ id: "swarm~explorer", session: wrappedSandboxed },
				],
				wrapped,
				isActive,
				getTools,
			),
		).not.toThrow();

		// Unwrapped active worker -> FAILS CLOSED!
		expect(() =>
			assertLiveWorkersSandboxed([{ id: "swarm~raced", session: unwrappedRunning }], wrapped, isActive, getTools),
		).toThrow(/started before observer wrapped/);

		// Wrapped active worker missing sandbox marker on read/write -> FAILS CLOSED!
		expect(() =>
			assertLiveWorkersSandboxed([{ id: "swarm~unsandboxed", session: wrappedUnsandboxed }], wrapped, isActive, getTools),
		).toThrow(/unsandboxed read\/write tools/);
	});
});
