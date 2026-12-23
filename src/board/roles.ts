// Member roles: which do the swarm's work, which only watch it, and the board tools each holds.
// PURE: board types and env only.

import { MEMBER_TOOL_NAMES, type SwarmToolName } from "../env.ts";
import type { MemberRole, Role, SystemRole, TaskRole } from "./types.ts";

/** Every role `add` accepts. All but `worker` have a bundled `swarm_<role>` skill. */
export const MEMBER_ROLES = ["worker", "lead", "reviewer", "narrator", "monitor"] as const satisfies readonly MemberRole[];

/** Does the swarm's work: owes reports, keeps the swarm open, can have helpers, fork and be merged. */
export function isTaskRole(role: Role): role is TaskRole {
	return role === "worker" || role === "lead" || role === "reviewer";
}

/** Watches the swarm. It never keeps the swarm open. */
export function isSystemRole(role: Role): role is SystemRole {
	return role === "narrator" || role === "monitor";
}

/** The role in a saved record; an unknown one reads as `worker`. */
export function memberRole(v: unknown): MemberRole {
	return MEMBER_ROLES.find(r => r === v) ?? "worker";
}

/** The coordinator's own tools are the main session's. */
export const BOARD_TOOLS: Readonly<Record<Role, readonly SwarmToolName[]>> = {
	coordinator: [],
	// Equal for all task roles: a fork then keeps its source's tool list, and with it the cached prefix.
	worker: MEMBER_TOOL_NAMES,
	lead: MEMBER_TOOL_NAMES,
	reviewer: MEMBER_TOOL_NAMES,
	narrator: ["read_board"],
	monitor: ["read_board", "post_message"],
};
