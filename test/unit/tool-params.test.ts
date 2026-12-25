import { expect, test } from "bun:test";
import * as zod from "@oh-my-pi/omptype/zod";
import { adaptSchemaForStrict, normalizeSchemaForMCP, toolWireSchema, validateJsonSchemaValue, validateToolArguments } from "@oh-my-pi/pi-ai";
import { type AgentTool, resolveToolEffect } from "@oh-my-pi/pi-agent-core";
import { CursorExecOrder } from "@oh-my-pi/pi-ai/providers/cursor/exec-order";
import { RegisteredToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { customToolToDefinition } from "@oh-my-pi/pi-coding-agent/sdk";
import { buildMcpToolDefinitions } from "@oh-my-pi/pi-ai/providers/cursor";
import { convertTools as convertGoogleTools } from "@oh-my-pi/pi-ai/providers/google-shared";
import { convertOpenAICodexResponsesTools } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { decodeJsonValue } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { EFFORTS } from "../../src/env.ts";
import { mainToolDefinitions } from "../../src/tools/main-tools.ts";
import { makeMemberTools } from "../../src/tools/member-tools.ts";
import { callLine } from "../../src/tools/render.ts";
import { buildSchemas } from "../../src/tools/schemas.ts";
import { legacyAdd, paddedAdd, paddedRead } from "../fixtures/zero-filled.ts";
import { Harness } from "../helpers/harness.ts";

const schemas = buildSchemas(zod);
type Tool = keyof typeof schemas;

// Run the same host preflight used for the main and member ToolDefinitions.
function validate(name: Tool, args: Record<string, unknown>) {
	const tool = { name, description: "", parameters: schemas[name] };
	const call = { type: "toolCall" as const, id: "probe", name, arguments: args };
	const parsed = validateToolArguments(tool, call);
	return Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined));
}

const swarmEmpty = {
	...paddedAdd,
	name: "\t ",
	brief: "",
	model: "",
	workspace: "omit",
	role: "omit",
	autobio: null,
	profile: "",
	budget_tokens: 0,
	focus: "",
	kill: null,
	discard_ignored: null,
	keep_workspace: null,
	abandon: null,
	limit: 0,
};
const cases: [string, Tool, Record<string, unknown>, Record<string, unknown>][] = [
	["status", "swarm", { ...swarmEmpty, action: "status" }, { action: "status" }],
	["models", "swarm", { ...swarmEmpty, action: "models" }, { action: "models" }],
	["model", "swarm", { ...swarmEmpty, action: "model", effort: " omit\t", model: "mock/coord" }, { action: "model", model: "mock/coord" }],
	["scout set", "swarm", { ...swarmEmpty, action: "scout", effort: " omit\t", model: "mock/worker-b:low" }, { action: "scout", model: "mock/worker-b:low" }],
	["scout reset", "swarm", { ...swarmEmpty, action: "scout" }, { action: "scout" }],
	["profile", "swarm", { ...swarmEmpty, action: "profile", name: "probe", profile: "~/.aster/WHOAMI.md" }, { action: "profile", name: "probe", profile: "~/.aster/WHOAMI.md" }],
	["kill", "swarm", { ...swarmEmpty, action: "kill", name: "probe" }, { action: "kill", name: "probe" }],
	["revive", "swarm", { ...swarmEmpty, action: "revive" }, { action: "revive" }],
	["merge", "swarm", { ...swarmEmpty, action: "merge", name: "probe" }, { action: "merge", name: "probe" }],
	["new", "swarm", { ...swarmEmpty, action: "new", title: "Fresh" }, { action: "new", title: "Fresh" }],
	["channel", "swarm", { ...swarmEmpty, action: "channel", op: "create", channel: "build" }, { action: "channel", op: "create", channel: "build" }],
	["title", "swarm", { ...swarmEmpty, action: "title", title: "Build" }, { action: "title", title: "Build" }],
	["finish", "swarm", { ...swarmEmpty, action: "finish", summary: "finished" }, { action: "finish", summary: "finished" }],
	["wake mode", "swarm", { ...swarmEmpty, action: "channel", op: "subscribe", wake_mode: "anything" }, { action: "channel", op: "subscribe", wake_mode: "anything" }],
];

test.each(cases)("%s pads the same arguments as omission", (_label, tool, padded, minimal) => {
	expect(validate(tool, padded)).toEqual(validate(tool, minimal));
});

test("the padded add starts one worker at inherited effort", async () => {
	const h = new Harness();
	try {
		const codex = { provider: "openai-codex", id: "gpt-6-luna", reasoning: true };
		h.binding.currentModel = codex;
		h.binding.models_ = [codex];
		h.binding.effort = "low";
		// The old effort value is a real setting and conflicts with the selector's suffix.
		const old = await h.swarm(validate("swarm", legacyAdd));
		expect(old.details.error).toBe("effort given twice");
		expect(validate("swarm", paddedAdd)).not.toHaveProperty("effort");
		const result = await h.swarm(validate("swarm", { ...paddedAdd, model: "openai-codex/gpt-6-luna" }));
		expect(result.isError).toBeUndefined();
		expect(result.details.added).toMatchObject([{ name: "probe", effort: "low", role: "worker" }]);
		expect([...h.rt.members.keys()]).toEqual(["coordinator", "probe"]);
	} finally {
		await h.close();
	}
});

test("false, zero cursor, and nonempty values are still explicit choices", () => {
	const read = { since: 0, limit: 50, status: false, channel: "*" };
	const add = { action: "add", effort: "off", workspace: "branch", role: "monitor", n: 2, channels: ["main"], tasks: ["build"] };
	expect(validate("read_board", read)).toEqual(read);
	expect(validate("swarm", add)).toEqual(add);
	expect(validate("swarm", { action: "model", model: "mock/coord:off" })).toEqual({ action: "model", model: "mock/coord:off" });
	expect(validate("swarm", { action: "add", role: null, workspace: null, effort: null, op: null, tasks: null, channels: null })).toEqual({ action: "add" });
	expect(() => validate("swarm", { action: "" })).toThrow();
	expect(() => validate("post_message", { text: null })).toThrow();
	expect(() => validate("swarm", { action: "channel", op: "subscribe", wake_mode: "all" })).toThrow();
	expect(() => validate("swarm", { action: "add", effort: "bogus" })).toThrow();
});

test("Codex can pad optional enums without selecting an operation or effort", () => {
	const tool = { name: "swarm", description: "", parameters: schemas.swarm };
	const model = {} as Parameters<typeof convertOpenAICodexResponsesTools>[1];
	const [normal] = convertOpenAICodexResponsesTools([tool], model);
	if (normal?.type !== "function") throw new Error("swarm is not a Codex function tool");
	expect(normal.parameters.required).toEqual(["action"]);
	const properties = normal.parameters.properties as Record<string, { enum?: string[] }>;
	for (const name of ["effort", "workspace", "role", "op", "wake_mode"]) expect(properties[name]?.enum?.[0]).toBe("omit");
	expect(properties.effort?.enum).toContain("off");
	// Exercise explicit strictification without depending on the host's PI_NO_STRICT setting.
	const strict = adaptSchemaForStrict(normal.parameters, true);
	expect(strict).toMatchObject({
		strict: true,
		schema: {
			required: expect.arrayContaining(["action", "effort"]),
			properties: { effort: { anyOf: expect.arrayContaining([{ type: "null" }]) } },
		},
	});
});

const enums = {
	action: ["status", "models", "add", "model", "scout", "profile", "kill", "revive", "merge", "new", "finish", "title", "channel"],
	effort: ["omit", ...EFFORTS],
	workspace: ["omit", "inherit", "share", "branch"],
	role: ["omit", "worker", "lead", "reviewer", "narrator", "monitor"],
	op: ["omit", "create", "list", "subscribe", "unsubscribe", "archive"],
	wake_mode: ["omit", "mentions", "anything"],
};

const fields: Record<Tool, Record<string, string>> = {
	swarm: {
		action: "string", name: "string", brief: "string", model: "string", effort: "string",
		tasks: "array", n: "integer", fork: "string", workspace: "string", channels: "array", role: "string", autobio: "boolean",
		profile: "string", budget_tokens: "integer", focus: "string", kill: "boolean",
		discard_ignored: "boolean", keep_workspace: "boolean", summary: "string", abandon: "boolean", title: "string",
		op: "string", channel: "string", wake_mode: "string", topic: "string", query: "string", provider: "string", limit: "integer",
	},
	post_message: { text: "string", channel: "string" },
	read_board: { since: "integer", limit: "integer", channel: "string", status: "boolean" },
};

test("main and member schemas survive Google, Cursor and Antigravity CLI conversion", async () => {
	const h = new Harness();
	try {
		expect((await h.swarm({ action: "add", name: "probe", brief: "probe schemas" })).isError).toBeUndefined();
		const member = h.member("probe");
		const mainTools = mainToolDefinitions({
			schemas, caps: h.deps.caps, env: h.deps.env,
			bind: () => { throw new Error("conversion should not execute or bind the tool"); },
			boundCwd: () => h.binding.cwd, runtime: () => h.rt, ensure: () => h.rt, refusal: () => undefined,
		});
		const memberTools = makeMemberTools(h.rt, member, member.gen, { schemas, caps: h.deps.caps, binding: () => h.binding });
		for (const tools of [mainTools, memberTools]) {
			const google = convertGoogleTools(tools)?.[0]?.functionDeclarations ?? [];
			const cursor = buildMcpToolDefinitions(tools, true);
			// Antigravity CLI advertises this schema over MCP and validates incoming args
			// against it before handing the call to the host's argument normalizer.
			const agy = new Map(tools.map(tool => [tool.name, normalizeSchemaForMCP(toolWireSchema(tool))]));
			expect(google.map(tool => tool.name)).toEqual(Object.keys(fields));
			expect(cursor.map(tool => tool.name)).toEqual(Object.keys(fields));
			expect([...agy.keys()]).toEqual(Object.keys(fields));
			for (const name of Object.keys(fields) as Tool[]) {
				const encoded = cursor.find(tool => tool.name === name)?.inputSchema;
				const googleParams = google.find(tool => tool.name === name)?.parametersJsonSchema;
				const cursorParams = encoded && decodeJsonValue(encoded);
				for (const raw of [googleParams, cursorParams, agy.get(name)]) {
					const schema = raw as { type: string; required?: string[]; properties: Record<string, { type: string | string[]; enum?: string[] }> };
					expect(schema.type).toBe("object");
					expect(schema.required ?? []).toEqual(name === "swarm" ? ["action"] : name === "post_message" ? ["text"] : []);
					expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(fields[name]).sort());
					for (const [key, type] of Object.entries(fields[name])) {
						const prop = schema.properties[key];
						expect(Array.isArray(prop?.type) ? prop.type.filter(t => t !== "null") : [prop?.type]).toEqual([type]);
						expect(prop?.enum ?? []).not.toContain(""); // Gemini rejects empty enum members before generation.
						if (name === "swarm" && Object.hasOwn(enums, key)) expect(prop?.enum).toEqual(enums[key as keyof typeof enums]);
					}
				}
			}
			for (const [name, payload] of [
				["swarm", paddedAdd],
				["swarm", legacyAdd],
				["swarm", { ...paddedAdd, action: "scout", model: "mock/worker-b:low" }],
				["swarm", { action: "add", name: null, brief: null, model: null, n: null, fork: null, autobio: null, discard_ignored: null, keep_workspace: null, summary: null, abandon: null, title: null, channel: null, topic: null, query: null, provider: null, limit: null }],
				["post_message", { text: "padding probe", channel: "" }],
				["post_message", { text: "padding probe", channel: null }],
				["read_board", paddedRead],
				["read_board", { since: null, limit: null, channel: null, status: null }],
			] as const) {
				expect(validateJsonSchemaValue(agy.get(name), payload)).toMatchObject({ success: true });
			}
		}
	} finally {
		await h.close();
	}
});

test("renderers omit raw null or blank placeholders but show an explicit zero cursor", () => {
	expect(callLine("read_board", { since: null, channel: " " })).toBe("read_board");
	expect(callLine("read_board", { since: 0 })).toBe("read_board after #0");
	expect(callLine("post_message", { text: "hello", channel: " " })).toBe("post");
	expect(callLine("swarm", { action: "model", name: "" })).toBe(callLine("swarm", { action: "model" }));
	expect(callLine("swarm", { action: "add", name: "probe", effort: "omit", role: "omit", workspace: "omit" })).toBe("swarm add probe");
	expect(callLine("swarm", { action: "add", name: "probe", role: "worker" })).toBe("swarm add probe");
	expect(callLine("swarm", { action: "add", name: "core", role: "lead", workspace: "share" })).toBe("swarm add lead core (share)");
	expect(callLine("swarm", { action: "add", role: "narrator" })).toBe("swarm add narrator");
	expect(callLine("swarm", { action: "add", name: "probe", autobio: true })).toBe("swarm add probe (autobio)");
	expect(callLine("swarm", { action: "add", name: "probe", profile: "~/.aster/WHOAMI.md" })).toBe("swarm add probe (profile)");
	expect(callLine("swarm", { action: "profile", name: "probe", profile: "~/.aster/WHOAMI.md" })).toBe("swarm profile probe → ~/.aster/WHOAMI.md");
	expect(callLine("swarm", { action: "add", name: "probe", autobio: false })).toBe("swarm add probe");
	expect(callLine("swarm", { action: "channel", op: "subscribe", channel: "", wake_mode: "omit" })).toBe("swarm channel subscribe");
	expect(callLine("swarm", { action: "channel", op: "subscribe", name: "w", channel: "ui", wake_mode: "anything" })).toBe("swarm channel subscribe w #ui wakes on anything");
});

test("main and member tools honor omp 19.4.2 earlierSettled batch ordering and abort cancellation", async () => {
	const h = new Harness();
	try {
		expect((await h.swarm({ action: "add", name: "worker1", brief: "work" })).isError).toBeUndefined();
		const member = h.member("worker1");
		const mainTools = mainToolDefinitions({
			schemas, caps: h.deps.caps, env: h.deps.env,
			bind: () => h.binding as never,
			boundCwd: () => h.binding.cwd, runtime: () => h.rt, ensure: () => h.rt, refusal: () => undefined,
		});
		const memberTools = makeMemberTools(h.rt, member, member.gen, { schemas, caps: h.deps.caps, binding: () => h.binding });
		const mainSwarm = mainTools.find(t => t.name === "swarm")!;
		const mainRead = mainTools.find(t => t.name === "read_board")!;
		const mainPost = mainTools.find(t => t.name === "post_message")!;
		const memberPost = memberTools.find(t => t.name === "post_message")!;
		const memberRead = memberTools.find(t => t.name === "read_board")!;
		// Simulate the exact `sdk.ts:4196-4204` registration pipeline (`isCustomTool` -> `customToolToDefinition` -> `RegisteredToolAdapter`)
		// and verify Main's `swarm` keeps `effect: "write"` on Cursor MCP even where its approval is `read`.
		const registerLikeSdk = (tool: unknown): AgentTool => {
			const def = tool && typeof tool === "object" && "__isToolDefinition" in tool ? tool : customToolToDefinition(tool as never);
			return new RegisteredToolAdapter({ definition: def as never, extensionPath: "<sdk>" } as never, { getNativeDelegationGuidance: () => undefined } as never);
		};
		const wrapMain = (tool: unknown): AgentTool =>
			new RegisteredToolAdapter({ definition: tool as never, extensionPath: "<ext>" } as never, { getNativeDelegationGuidance: () => undefined } as never);
		const regMainRead = wrapMain(mainRead);
		const regMainSwarm = wrapMain(mainSwarm);
		expect(typeof regMainSwarm.approval === "function" ? regMainSwarm.approval({ action: "status" }, undefined as never, { prompts: false }) : regMainSwarm.approval).toBe("read");
		expect(resolveToolEffect(regMainSwarm, { action: "status" })).toBe("write");
		expect(resolveToolEffect(regMainRead, {})).toBe("read");
		expect(resolveToolEffect(registerLikeSdk(memberRead), {})).toBe("read");
		const cursorOrder = new CursorExecOrder();
		expect(await cursorOrder.enter("c-read", resolveToolEffect(regMainRead, {}))).toBe(true);
		let swarmAdmitted = false;
		const swarmEnter = cursorOrder.enter("c-swarm", resolveToolEffect(regMainSwarm, { action: "status" })).then(ok => {
			swarmAdmitted = ok;
			return ok;
		});
		await Promise.resolve();
		expect(swarmAdmitted).toBe(false);
		cursorOrder.leave("c-read");
		expect(await swarmEnter).toBe(true);
		cursorOrder.leave("c-swarm");

		// A `swarm` call after a `post_message` in the same response runs after it.
		const gate = Promise.withResolvers<void>();
		let matchesPost = false;
		let statusDone = false;
		const status = mainSwarm.execute("tc-status", { action: "status" }, undefined, undefined, {
			agent: { kind: "main" },
			toolContext: {
				toolCall: {
					toolCalls: [{ id: "tc-post" }, { id: "tc-status" }],
					earlierSettled: (matches: (call: { name: string; effect?: string }) => boolean) => {
						matchesPost = matches({ name: "post_message", effect: "write" });
						return gate.promise;
					},
				},
			},
		} as never).then(res => {
			statusDone = true;
			return res;
		});
		await Promise.resolve();
		expect(matchesPost).toBe(true);
		expect(statusDone).toBe(false);
		expect((await memberPost.execute("tc-wpost", { text: "@coordinator ready" }, undefined, undefined, { sessionManager: { getSessionId: () => member.conversationId, getBranch: () => [] } } as never)).isError).toBeUndefined();
		const headAfterPost = h.rt.board.head;
		gate.resolve();
		expect((await status).details).toMatchObject({ head: headAfterPost });

		// read_board skips earlier read-only non-board calls (e.g. file `read`), but waits for `post_message`/`write`.
		let matchedFileRead: boolean | undefined;
		let matchedPost: boolean | undefined;
		await mainRead.execute(
			"tc-read",
			{},
			undefined,
			undefined,
			{
				agent: { kind: "main" },
				toolContext: {
					toolCall: {
						toolCalls: [{ id: "tc-r1" }, { id: "tc-read" }],
						earlierSettled: (matches: (call: { name: string; effect?: string }) => boolean) => {
							matchedFileRead = matches({ name: "read", effect: "read" });
							matchedPost = matches({ name: "post_message", effect: "write" });
							return undefined;
						},
					},
				},
			} as never,
		);
		expect(matchedFileRead).toBe(false);
		expect(matchedPost).toBe(true);

		// Worker [edit, post_message] aborted while waiting on edit refuses to post.
		const ac = new AbortController();
		const { promise: neverSettles } = Promise.withResolvers<void>();
		const postPromise = memberPost.execute(
			"tc-mpost",
			{ text: "@coordinator [done] stale" },
			ac.signal,
			undefined,
			{
				sessionManager: { getSessionId: () => member.conversationId, getBranch: () => [] },
				toolContext: {
					toolCall: {
						toolCalls: [{ id: "tc-edit" }, { id: "tc-mpost" }],
						earlierSettled: () => neverSettles,
					},
				},
			} as never,
		);
		ac.abort();
		const abortedPost = await postPromise;
		expect(abortedPost.isError).toBe(true);
		expect((abortedPost.details as { error?: string }).error).toBe("aborted");
		expect(h.rt.board.page("coordinator", "coordinator", 0, { channel: "*", limit: 50, maxBytes: 64_000 }).messages.some(p => p.text.includes("stale"))).toBe(false);

		// Cancellation landing in the handoff between barrier resolution and dispatch MUST NOT post.
		const handoffGate = Promise.withResolvers<void>();
		const handoffAc = new AbortController();
		const handoffPostPromise = mainPost.execute(
			"tc-handoff",
			{ text: "@worker1 handoff-stale" },
			handoffAc.signal,
			undefined,
			{
				agent: { kind: "main" },
				toolContext: {
					toolCall: {
						toolCalls: [{ id: "tc-prev" }, { id: "tc-handoff" }],
						earlierSettled: () => handoffGate.promise,
					},
				},
			} as never,
		);
		// Abort in a microtask AFTER `handoffGate.resolve()` so the barrier's own reaction runs first,
		// exercising the actual gap between barrier resolution and wrapper dispatch.
		handoffGate.resolve();
		queueMicrotask(() => handoffAc.abort());
		const handoffRes = await handoffPostPromise;
		expect(handoffRes.isError).toBe(true);
		expect((handoffRes.details as { error?: string }).error).toBe("aborted");
		expect(h.rt.board.page("coordinator", "coordinator", 0, { channel: "*", limit: 50, maxBytes: 64_000 }).messages.some(p => p.text.includes("handoff-stale"))).toBe(false);

		// Pre-aborted signal with no matching earlier call (`earlierSettled` returns undefined) MUST NOT post.
		const preAborted = new AbortController();
		preAborted.abort();
		const preRes = await mainPost.execute(
			"tc-preabort",
			{ text: "@worker1 preabort-stale" },
			preAborted.signal,
			undefined,
			{
				agent: { kind: "main" },
				toolContext: { toolCall: { toolCalls: [{ id: "tc-preabort" }], earlierSettled: () => undefined } },
			} as never,
		);
		expect(preRes.isError).toBe(true);
		expect((preRes.details as { error?: string }).error).toBe("aborted");
		expect(h.rt.board.page("coordinator", "coordinator", 0, { channel: "*", limit: 50, maxBytes: 64_000 }).messages.some(p => p.text.includes("preabort-stale"))).toBe(false);
	} finally {
		await h.close();
	}
});