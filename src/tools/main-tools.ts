// ToolDefinition wrappers for the main session (§8.1). Registered `defaultInactive` + `essential`
// and admitted only in the main session_start (H13).

import type { ZodLikeSchema } from "@oh-my-pi/omptype/zod";
import type { AgentSession, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import type { SwarmEnv } from "../env.ts";
import type { CoordinatorBinding } from "../runtime/coordinator.ts";
import type { ThinkingCaps } from "../runtime/ports.ts";
import type { RotateOutcome } from "../runtime/registry.ts";
import type { SwarmRuntime } from "../runtime/runtime.ts";
import {
	earlierBoardOrEffect,
	type EarlierCallLike,
	everyEarlierCall,
	fail,
	NOT_A_MEMBER,
	ok,
	type OpsContext,
	type PostParams,
	postMessageOp,
	type ReadParams,
	readBoardOp,
	type SwarmParams,
	swarmOp,
	swarmWaitOp,
	type ToolCallBatchContext,
	type ToolResult,
	type WaitParams,
	waitEarlierCalls,
} from "./ops.ts";
import { callLine, lineComponent, resultLine } from "./render.ts";
import { DESCRIPTIONS, type Schemas } from "./schemas.ts";

// The host forwards `interruptible` and `effect` even though ToolDefinition doesn't declare them.
// Batch ordering in omp 19.4.2 uses `ctx.toolContext.toolCall.earlierSettled` in the agent loop
// and `effect` (`resolveToolEffect`) on bridges such as Cursor MCP that schedule by tool effect.
type ToolScheduling = Pick<AgentSession["state"]["tools"][number], "interruptible" | "effect">;
export type MainTool = ToolDefinition & ToolScheduling;
export interface MainToolHost {
	schemas: Schemas;
	caps: ThinkingCaps;
	env: SwarmEnv;
	/** Refreshes and returns the binding for a main-session call. */
	bind(ctx: ExtensionContext): CoordinatorBinding;
	/** The main session's cwd as its binding last saw it (session_start onward), if bound yet. */
	boundCwd(): string | undefined;
	runtime(sid: string): SwarmRuntime | undefined;
	ensure(binding: CoordinatorBinding): SwarmRuntime | { error: string };
	rotate?(binding: CoordinatorBinding, opts: { title?: string; abandon: boolean }): Promise<RotateOutcome | { error: string }>;
	refusal(sid: string): string | undefined;
}

const EXEC_ACTIONS: Readonly<Record<string, true>> = { add: true, revive: true, kill: true, new: true, finish: true };
const READ_ACTIONS: Readonly<Record<string, true>> = { status: true, models: true };

export function swarmApproval(cwd: () => string) {
	return (args: unknown): "read" | "write" | { tier: "exec"; reason: string } => {
		const a = args && typeof args === "object" ? (args as { action?: unknown; op?: unknown; kill?: unknown }) : {};
		const action = typeof a.action === "string" ? a.action : "";
		if (Object.hasOwn(READ_ACTIONS, action) || (action === "channel" && a.op === "list")) return "read";
		if (action === "merge") {
			return a.kill === true
				? { tier: "exec", reason: "summarizes a worker and permanently kills it (may remove its git worktree)" }
				: "write";
		}
		if (Object.hasOwn(EXEC_ACTIONS, action)) {
			const reason =
				action === "add" || action === "revive"
					? `starts unattended agents that run with all their tools auto-approved in ${cwd()}`
					: action === "kill"
						? "stops a member permanently and may remove its git worktree"
						: action === "new"
							? "archives the current swarm and starts a fresh empty board and roster"
							: "ends the swarm's work and may cancel running members";
			return { tier: "exec", reason };
		}
		return "write";
	};
}

export function mainToolDefinitions(host: MainToolHost): MainTool[] {
	const run = async <P>(
		name: keyof Schemas,
		toolCallId: string,
		params: P,
		signal: AbortSignal | undefined,
		ctx: ExtensionContext,
		op: (o: OpsContext, p: P) => ToolResult | Promise<ToolResult>,
		waitMatches: (call: EarlierCallLike) => boolean,
	): Promise<ToolResult> => {
		if (ctx.agent.kind !== "main") return fail(NOT_A_MEMBER);
		const aborted = () => (name === "swarm_wait" ? ok({ woke: "aborted" }, true) : fail("aborted"));
		if (signal?.aborted) return aborted();
		const toolCall = ctx.toolContext?.toolCall as ToolCallBatchContext | undefined;
		const barrier = waitEarlierCalls(toolCall, signal, waitMatches);
		if (barrier) {
			await barrier;
			if (signal?.aborted) return aborted();
		}
		const binding = host.bind(ctx);
		const rt = host.runtime(binding.sessionId);
		if (!rt) {
			const refusal = host.refusal(binding.sessionId);
			if (refusal) return fail(refusal);
		} else rt.rebind(binding);
		const batch = toolCall?.toolCalls?.length
			? toolCall.toolCalls.map(call => call.id)
			: rt?.coordinator.tracker.batchOf(toolCallId);
		const o: OpsContext = {
			rt: rt ?? null,
			caller: rt?.coordinator ?? null,
			ensure: () => host.ensure(binding),
			rotate: host.rotate ? opts => host.rotate!(binding, opts) : undefined,
			env: host.env,
			binding,
			caps: host.caps,
			toolCallId,
			signal,
			batch,
			isWorker: false,
		};
		return op(o, params);
	};
	const define = <P>(
		name: keyof Schemas,
		parameters: ZodLikeSchema<P>,
		approval: MainTool["approval"],
		op: (o: OpsContext, p: P) => ToolResult | Promise<ToolResult>,
		waitMatches: (call: EarlierCallLike) => boolean = everyEarlierCall,
		flags: ToolScheduling = {},
	): MainTool => ({
		name,
		label: name,
		description: DESCRIPTIONS[name],
		// The SDK accepts pi.zod at runtime; its generic TSchema doesn't model all ZodLikeSchema instantiations.
		parameters: parameters as unknown as MainTool["parameters"],
		loadMode: "essential",
		defaultInactive: true,
		approval,
		...flags,
		renderCall: args => lineComponent(callLine(name, (args ?? {}) as Record<string, unknown>)),
		renderResult: ({ details }) => {
			const text = resultLine(name, details as Record<string, unknown> | undefined);
			return text ? lineComponent(text) : undefined;
		},
		execute: (toolCallId, params, signal, _onUpdate, ctx) =>
			run(name, toolCallId, (params ?? {}) as P, signal, ctx, op, waitMatches),
	});
	return [
		// The approval prompt runs before execute: its cwd comes from the binding session_start set.
		// `effect: "write"` keeps `swarm` and `swarm_wait` serialized behind earlier batch calls on
		// effect-scheduled bridges (e.g. Cursor MCP) without raising their approval tiers.
		define<SwarmParams>("swarm", host.schemas.swarm, swarmApproval(() => host.boundCwd() ?? process.cwd()), swarmOp, everyEarlierCall, { effect: "write" }),
		define<PostParams>("post_message", host.schemas.post_message, "write", postMessageOp),
		define<ReadParams>("read_board", host.schemas.read_board, "read", readBoardOp, earlierBoardOrEffect),
		define<WaitParams>("swarm_wait", host.schemas.swarm_wait, "read", swarmWaitOp, everyEarlierCall, { interruptible: true, effect: "write" }),
	];
}
