// ToolDefinition wrappers bound to one member and one generation (identity by construction, §3.2).
// Marked with `__isToolDefinition: true` so `sdk.ts` registers them directly without `customToolToDefinition`
// stripping `effect` (which effect-scheduled bridges like Cursor MCP rely on).

import type { AgentSession, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import type { Member } from "../runtime/member.ts";
import type { CoordinatorPort, ThinkingCaps } from "../runtime/ports.ts";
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
import { DESCRIPTIONS, type Schemas } from "./schemas.ts";
const ROLE_TOOLS: Record<string, readonly string[]> = {
	worker: ["swarm", "post_message", "read_board", "swarm_wait"],
	narrator: ["read_board", "swarm_wait"],
	monitor: ["read_board", "swarm_wait", "post_message"],
};

interface BranchEntryLike {
	type?: string;
	message?: { role?: string; content?: unknown };
}

/** The tool calls of the response holding `toolCallId`, read from the session's branch (fallback for H12). */
function batchFromBranch(ctx: ExtensionContext, toolCallId: string): string[] | undefined {
	let branch: BranchEntryLike[];
	try {
		branch = ctx.sessionManager.getBranch() as BranchEntryLike[];
	} catch {
		return undefined;
	}
	for (let i = branch.length - 1; i >= 0 && i >= branch.length - 20; i--) {
		const msg = branch[i]?.message;
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		const ids = (msg.content as { type?: string; id?: string }[]).filter(c => c.type === "toolCall" && typeof c.id === "string").map(c => c.id as string);
		if (ids.includes(toolCallId)) return ids;
	}
	return undefined;
}

export interface MemberToolDeps {
	schemas: Schemas;
	caps: ThinkingCaps;
	binding: () => CoordinatorPort;
}
type MemberToolScheduling = Pick<AgentSession["state"]["tools"][number], "effect">;
export type MemberTool = ToolDefinition & MemberToolScheduling & { readonly __isToolDefinition: true };

export function makeMemberTools(rt: SwarmRuntime, m: Member, gen: number, deps: MemberToolDeps): MemberTool[] {
	const admit = (ctx: ExtensionContext): boolean => {
		if (rt.closing || m.killed || m.gen !== gen) return false;
		try {
			return ctx.sessionManager.getSessionId() === m.conversationId;
		} catch {
			return false;
		}
	};
	const opsCtx = (toolCallId: string, ctx: ExtensionContext, signal: AbortSignal | undefined): OpsContext => {
		const toolCall = ctx.toolContext?.toolCall as ToolCallBatchContext | undefined;
		return {
			rt,
			caller: m,
			ensure: () => ({ error: "workers cannot create a swarm" }),
			env: rt.env,
			binding: deps.binding(),
			caps: deps.caps,
			toolCallId,
			signal,
			batch: toolCall?.toolCalls?.length
				? toolCall.toolCalls.map(call => call.id)
				: (m.tracker.batchOf(toolCallId) ?? batchFromBranch(ctx, toolCallId)),
			isWorker: true,
		};
	};
	const wrap = <P>(
		name: string,
		parameters: unknown,
		approval: "read" | "write",
		run: (o: OpsContext, p: P) => ToolResult | Promise<ToolResult>,
		waitMatches: (call: EarlierCallLike) => boolean = everyEarlierCall,
		effect?: MemberToolScheduling["effect"],
	): MemberTool => {
		const tool = {
			name,
			label: name,
			description: name === "swarm_wait" ? DESCRIPTIONS.swarm_wait_worker : DESCRIPTIONS[name as keyof typeof DESCRIPTIONS],
			parameters,
			loadMode: "essential" as const,
			approval,
			...(effect ? { effect } : {}),
			__isToolDefinition: true as const,
			async execute(toolCallId: string, params: unknown, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
				if (!admit(ctx)) return fail(NOT_A_MEMBER);
				const aborted = () => (name === "swarm_wait" ? ok({ woke: "aborted" }, true) : fail("aborted"));
				if (signal?.aborted) return aborted();
				const barrier = waitEarlierCalls(ctx.toolContext?.toolCall as ToolCallBatchContext | undefined, signal, waitMatches);
				if (barrier) {
					await barrier;
					if (signal?.aborted) return aborted();
					if (!admit(ctx)) return fail(NOT_A_MEMBER);
				}
				return run(opsCtx(toolCallId, ctx, signal), (params ?? {}) as P);
			},
		};
		// The host's ToolDefinition generic is keyed to its schema type; ours is the zod-like schema it accepts.
		return tool as unknown as MemberTool;
	};
	const all: Record<string, MemberTool> = {
		swarm: wrap<SwarmParams>("swarm", deps.schemas.swarm, "write", swarmOp),
		post_message: wrap<PostParams>("post_message", deps.schemas.post_message, "write", postMessageOp),
		read_board: wrap<ReadParams>("read_board", deps.schemas.read_board, "read", readBoardOp, earlierBoardOrEffect),
		swarm_wait: wrap<WaitParams>("swarm_wait", deps.schemas.swarm_wait, "read", swarmWaitOp, everyEarlierCall, "write"),
	};
	return (ROLE_TOOLS[m.role] ?? []).map(n => all[n]).filter((t): t is MemberTool => !!t);
}
