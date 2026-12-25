// Flat parameter schemas, built once by the factory with pi.zod and reused for worker tools.
// Per-action validation happens in ops.ts with precise messages.

import type { ZodLikeSchema } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { MEMBER_ROLES } from "../board/roles.ts";
import { DEFAULT_SCOUT_EFFORT, EFFORTS } from "../env.ts";
import type { PostParams, ReadParams, SwarmParams } from "./ops.ts";

export type Zod = ExtensionAPI["zod"];

const OMIT_UNUSED = " Omit unused optional arguments; use null if your tool-call format requires a value.";

export const DESCRIPTIONS = {
	swarm:
		"Manage the swarm: parallel worker agents sharing one message board. Actions: status | models | add | model | scout | profile | kill | revive | merge | new | finish | title | channel. add{name, brief, model?, effort?, tasks?|n?, fork?, workspace?, channels?, role?, autobio?, profile?} starts a member and posts its brief as `@name brief`; without model/effort it runs on yours; role: worker (default) does one piece, lead plans a stream and forks helpers for it, reviewer checks others' work, narrator and monitor watch the swarm; only the coordinator adds a lead, narrator or monitor, and a reviewer starts fresh or forks a reviewer or the coordinator, never a worker or lead; fork accepts a member name, \"coordinator\", \"prev/<name>\" (most recent archived generation), \"g<N>/<name>\" (specific archived generation, including prior generations before /autobio roll or /fork), or \"<session_id>:g<N>/<name>\" (disambiguated by session ID; narrator and monitor accept archived forks only); autobio:true enables omp-autobio context folding (when omp-autobio is loaded, for any role including narrator and monitor) using brief as the Core Identity Profile (or, when combined with fork without profile from an autobio parent on the same model, preserving the parent's Foundation Head, profile read-only, compiled memories, and wire prefix with the worker contract and brief in a pinned fork marker); profile (coordinator-only, implies autobio:true, writable) binds an external persistent WHOAMI.md — combined with an archived fork (or profile:\"keep\" to carry forward the archived member's recorded profile), starts a clean continuation thread with all prior memories intact, no pinned fork marker, and the brief as a regular Turn-1 message. profile{name, profile} (coordinator-only) attaches a writable external WHOAMI.md in place to an idle or stopped member's existing thread. merge{name, budget_tokens?, focus?, kill?} returns a first-person autobiographical summary of an idle autobio worker's post-fork (or full) trajectory compressed to budget_tokens without killing it unless kill:true. new{title?, abandon?} archives the current swarm in place (leaving logs, transcripts, and worktrees untouched) and starts a fresh empty board and roster. model{name?, model?, effort?} changes a waiting member's (or your own) model or effort; it keeps its conversation. scout{model?, effort?} configures scouts for newly added or revived workers; omitting both resets the override. " +
		`Scout effort defaults to ${DEFAULT_SCOUT_EFFORT}, including model-only overrides, unless a configured selector suffix or custom scout profile specifies effort. An explicit swarm effort wins. Worker model pins, where allowed, are capped by the lower of task.maxEffort and the swarm effort (default ${DEFAULT_SCOUT_EFFORT}); swarm effort off disables worker model pins. ` +
		"kill{name} is permanent. channel{op:\"subscribe\", channel?, wake_mode?, name?} adds a channel to a member's view, sets which posts wake it while it is idle, or both. workspace: inherit = your working copy; share = its own git worktree starting from your working copy as it stands (uncommitted changes included, ignored files not); branch = its own worktree from your last commit. models{query?, provider?} lists runnable models with their effort levels. Coordinators: read skill://swarm before the first add." +
		' Omit unused parameters; use "omit" for unused enum fields, [] for arrays, or null for other optional fields.',
	post_message:
		"Post to the swarm's message board. Start with the @name of whoever must act on it (@all for everyone, @#channel for the members subscribed to a channel); a mention wakes that member. To wait for an answer, end your turn: the reply wakes you. Refer to earlier posts as #seq." +
		OMIT_UNUSED,
	read_board:
		'Read the swarm\'s message board: posts after `since` (default: your read cursor) in your own view; channel:"name" reads one channel, "*" all. status:true returns each member\'s state, wake mode and cursors instead of posts.' +
		OMIT_UNUSED,
} as const;

export interface Schemas {
	swarm: ZodLikeSchema<SwarmParams>;
	post_message: ZodLikeSchema<PostParams>;
	read_board: ZodLikeSchema<ReadParams>;
}

export function buildSchemas(z: Zod): Schemas {
	// Keep one concrete wire type per field for CCA and Cursor. The host
	// already drops null for non-nullable optional enum and array inputs.
	const text = z.string().nullable().transform(value => value?.trim() ? value : undefined).optional();
	const bool = z.boolean().nullable().transform(value => value ?? undefined).optional();
	const array = z.array(z.string()).transform(value => value.length ? value : undefined).optional();
	const integer = z.number().int().min(0);
	const seq = integer.nullable().transform(value => value ?? undefined).optional();
	const count = (schema: ZodLikeSchema<number>) =>
		schema.nullable().transform(value => value === 0 ? undefined : value ?? undefined).optional();
	const choice = <T extends string>(values: readonly T[]) =>
		z.enum(["omit", ...values]).transform((value): T | undefined => value === "omit" ? undefined : value as T).optional();
	return {
		swarm: z.object({
			action: z
				.enum(["status", "models", "add", "model", "scout", "profile", "kill", "revive", "merge", "new", "finish", "title", "channel"])
				.describe("What to do"),
			name: text.describe("add: worker name or group prefix; model/kill/revive: member or group prefix; profile/merge: single member name; channel (un)subscribe: member"),
			brief: text.describe("add: what the worker owns (≤ 6000 characters); optional for role narrator|monitor"),
			model: text.describe('add, model, scout: "provider/id" | bare id | "@role", optional ":effort" suffix'),
			effort: choice(EFFORTS).describe(`When omitted, use the model suffix or, for add/model, inherited/current effort; scouts default to ${DEFAULT_SCOUT_EFFORT} and reject "persistent". "off" explicitly disables reasoning`),
			tasks: array.describe("add: 1..16 slices, each ≤ 1500 characters → <name>-1..<name>-k; [] omits"),
			n: count(integer).describe("add: 2..16 homogeneous copies (not with tasks); 0 or null omits"),
			fork: text.describe('add: member name, "coordinator", "prev/<name>" (previous archived generation), "g<N>/<name>", or "<session_id>:g<N>/<name>" (specific archived generation, across swarm rotations, /autobio roll, and /fork) whose conversation the worker starts from'),
			workspace: choice(["inherit", "share", "branch"]).describe("add: where the worker works (defaults to inherit)"),
			channels: array.describe('add: initial subscriptions; first is the brief channel; [] omits; ["main"] selects only main'),
			role: choice(MEMBER_ROLES).describe("add: defaults to worker; lead and reviewer need a name and brief like a worker"),
			autobio: bool.describe("add: enable omp-autobio context folding for this member (any role; uses brief as Core Identity Profile, or inherits parent prefix/profile read-only on fork without profile)"),
			profile: text.describe('add, profile (coordinator-only): path to a writable external omp-autobio WHOAMI.md profile (implies autobio:true; on add with an archived fork, continues cleanly without a pinned marker and delivers brief as Turn-1; pass "keep" to carry forward an archived member\'s recorded profile)'),
			budget_tokens: count(integer).describe("merge: target token budget for the compressed autobiographical summary (100..32000; default 2000; 0 or null omits)"),
			focus: text.describe("merge: optional focus or aspect to emphasize in the summary (≤ 500 characters)"),
			kill: bool.describe("merge: permanently kill the merged worker after summarizing (default false)"),
			discard_ignored: bool.describe("kill, merge(kill:true): also remove ignored files in the worktree"),
			keep_workspace: bool.describe("kill, merge(kill:true): keep the worktree"),
			summary: text.describe("finish: the [done] summary (no @mentions)"),
			abandon: bool.describe("finish, new: cancel what is still running and record it before finishing or archiving"),
			title: text.describe("title, new: swarm title (≤ 80 characters)"),
			op: choice(["create", "list", "subscribe", "unsubscribe", "archive"]).describe("channel: operation; omit for other actions"),
			channel: text.describe("channel: channel name"),
			wake_mode: choice(["mentions", "anything"]).describe("channel subscribe: posts that wake the member while it is idle: those naming it, or any post it can see"),
			topic: text.describe("channel create: topic"),
			query: text.describe("models: terms that must all match provider/id or name"),
			provider: text.describe("models: exact provider"),
			limit: count(integer).describe("models: 1..100 (0 or null uses default 40)"),
		}),
		post_message: z.object({
			text: z.string().describe("The post (1..8000 characters). Start with the @name of whoever must act."),
			channel: text.describe("Channel (default: your default channel, else main)"),
		}),
		read_board: z.object({
			since: seq.describe("Posts after this seq (0 reads from the start; null uses your read cursor)"),
			limit: count(integer.max(200)).describe("At most this many posts (0 or null uses default 50)"),
			channel: text.describe('"*" = every channel; a name = that channel only; omitted = your own view'),
			status: bool.describe("true: member status instead of posts"),
		}),
	};
}

