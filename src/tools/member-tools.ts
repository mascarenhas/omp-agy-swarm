// ToolDefinition wrappers bound to one member and one generation (identity by construction, §3.2).
// Marked with `__isToolDefinition: true` so `sdk.ts` registers them directly, without `customToolToDefinition`.

import type { ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import type { Member } from "../runtime/member.ts";
import type { CoordinatorPort, ThinkingCaps } from "../runtime/ports.ts";
import type { SwarmRuntime } from "../runtime/runtime.ts";
import {
	earlierBoardOrEffect,
	type EarlierCallLike,
	everyEarlierCall,
	fail,
	NOT_A_MEMBER,
	type OpsContext,
	type PostParams,
	postMessageOp,
	type ReadParams,
	readBoardOp,
	type SwarmParams,
	swarmOp,
	type ToolCallBatchContext,
	type ToolResult,
	waitEarlierCalls,
} from "./ops.ts";
import { DESCRIPTIONS, type Schemas } from "./schemas.ts";
const ROLE_TOOLS: Record<string, readonly string[]> = {
	worker: ["swarm", "post_message", "read_board"],
	narrator: ["read_board"],
	monitor: ["read_board", "post_message"],
};

export interface MemberToolDeps {
	schemas: Schemas;
	caps: ThinkingCaps;
	binding: () => CoordinatorPort;
}
export type MemberTool = ToolDefinition & { readonly __isToolDefinition: true };

export function makeMemberTools(rt: SwarmRuntime, m: Member, gen: number, deps: MemberToolDeps): MemberTool[] {
	const admit = (ctx: ExtensionContext): boolean => {
		if (rt.closing || m.killed || m.gen !== gen) return false;
		try {
			return ctx.sessionManager.getSessionId() === m.conversationId;
		} catch {
			return false;
		}
	};
	const wrap = <P>(
		name: keyof Schemas,
		parameters: unknown,
		approval: "read" | "write",
		run: (o: OpsContext, p: P) => ToolResult | Promise<ToolResult>,
		waitMatches: (call: EarlierCallLike) => boolean = everyEarlierCall,
	): MemberTool => {
		const tool = {
			name,
			label: name,
			description: DESCRIPTIONS[name],
			parameters,
			loadMode: "essential" as const,
			approval,
			__isToolDefinition: true as const,
			async execute(toolCallId: string, params: unknown, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
				if (!admit(ctx)) return fail(NOT_A_MEMBER);
				if (signal?.aborted) return fail("aborted");
				const barrier = waitEarlierCalls(ctx.toolContext?.toolCall as ToolCallBatchContext | undefined, signal, waitMatches);
				if (barrier) {
					await barrier;
					if (signal?.aborted) return fail("aborted");
					if (!admit(ctx)) return fail(NOT_A_MEMBER);
				}
				const o: OpsContext = {
					rt,
					caller: m,
					ensure: () => ({ error: "workers cannot create a swarm" }),
					env: rt.env,
					binding: deps.binding(),
					caps: deps.caps,
					toolCallId,
					signal,
					isWorker: true,
				};
				return run(o, (params ?? {}) as P);
			},
		};
		// The host's ToolDefinition generic is keyed to its schema type; ours is the zod-like schema it accepts.
		return tool as unknown as MemberTool;
	};
	const all: Record<string, MemberTool> = {
		swarm: wrap<SwarmParams>("swarm", deps.schemas.swarm, "write", swarmOp),
		post_message: wrap<PostParams>("post_message", deps.schemas.post_message, "write", postMessageOp),
		read_board: wrap<ReadParams>("read_board", deps.schemas.read_board, "read", readBoardOp, earlierBoardOrEffect),
	};
	return (ROLE_TOOLS[m.role] ?? []).map(n => all[n]).filter((t): t is MemberTool => !!t);
}
