// Worker contract, role block, first message and every runtime-authored text (§8.6, §6.5, §7).
// PURE: node builtins, board roles and types only.

import { isTaskRole } from "../board/roles.ts";
import type { BoardMessage, MemberRole, WorkspaceRecord } from "../board/types.ts";

export interface ContractInput {
	name: string;
	addedBy: string;
	workspace: WorkspaceRecord;
	cwd: string;
	baseDesc: string;
	swarmDir: string;
	backgroundJobs?: boolean;
	/** Whether omp-autobio context folding is active (brief lives in Foundation Head or pinned fork marker, or an external identity profile lives in Head). */
	autobio?: boolean;
	/** True when an autobio fork inherited its parent's Foundation Head & Core Identity Profile (contract + brief live in pinned fork marker). */
	inheritedPrefix?: boolean;
	/** True when the member owns an external persistent Core Identity Profile (`WHOAMI.md`), so the swarm brief arrives as a regular Turn-1 message. */
	externalProfile?: boolean;
	/** True when the member's transcript still holds a pinned `autobio-pin` fork marker carrying its brief (e.g. after an in-place profile attach on a prefix fork). */
	hasForkPin?: boolean;
	/** Brief carried durably in `<swarm_worker>` when an in-place profile attach replaced an internal brief-only profile. */
	carriedBrief?: { brief: string; task?: string; briefSeq: number };
}

export function workspaceParagraph(ws: WorkspaceRecord, cwd: string, baseDesc: string): string {
	if (ws.mode === "inherit")
		return `You share the working copy at \`${cwd}\` with other members; touch only the files you own.`;
	return (
		`You work in your own git worktree at \`${ws.path}\` on branch \`${ws.branch ?? ""}\`, started from ${baseDesc}. ` +
		"Ignored files (dependencies, build output) were not copied. Commit your work on that branch before you post " +
		"`[done]` and name the branch and commit in the post. Do not push and do not switch branches."
	);
}

/** Valid omp-autobio agent profile name for a swarm member (omp-autobio reserves "main" and "sub"). */
export function autobioProfileName(memberName: string): string {
	const lower = memberName.trim().toLowerCase();
	return lower === "main" || lower === "sub" ? `swarm-${memberName.trim()}` : memberName.trim();
}

/** Renders a worker's coordinator brief as a valid omp-autobio core identity profile document. */
export function autobioProfileMarkdown(input: { name: string; addedBy: string; brief: string; task?: string }): string {
	const profileName = autobioProfileName(input.name);
	const description = `Swarm worker ${input.name} brief (added by ${input.addedBy || "coordinator"})`;
	const body = input.task ? `${input.brief.trim()}\n\nYour slice: ${input.task.trim()}` : input.brief.trim();
	return `---\nname: ${JSON.stringify(profileName)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;
}

export interface ForkPaths {
	/** The other directories its inherited history was written in. */
	inherited: readonly string[];
	own: string;
}

/** Tells a fork that works elsewhere not to use the paths its inherited history shows, else "". */
function forkPathNote({ inherited, own }: ForkPaths): string {
	if (!inherited.length) return "";
	return ` The history above was written in ${inherited.map(d => `\`${d}\``).join(" and ")}, but you work in \`${own}\`. For a project file it names there, use the matching path under \`${own}\`.`;
}

/** Renders the standalone pinned fork identity marker (`autobio-pin`) separating parent history from a forked worker's own turns. */
export function forkPinMarker(input: {
	name: string;
	role: MemberRole;
	addedBy: string;
	forkSource: string;
	forkPaths: ForkPaths;
	contract: string;
	brief: string;
	task?: string;
	inheritedPrefix: boolean;
}): string {
	const by = input.addedBy || "coordinator";
	const paths = forkPathNote(input.forkPaths);
	if (input.inheritedPrefix) {
		const body = input.task ? `${input.brief.trim()}\n\nYour slice: ${input.task.trim()}` : input.brief.trim();
		return [
			"[swarm:fork-identity]",
			`You were forked from \`${input.forkSource}\`'s conversation to work as swarm worker \`${input.name}\` (added by \`${by}\`). Everything above this marker is \`${input.forkSource}\`'s prior history and memory; your own identity, role, and work begin here. This marker stays pinned in context across autobiographical folds, and your Core Identity Profile in the Foundation Head above is inherited read-only from \`${input.forkSource}\`.`,
			`Your role is \`${input.role}\`. Every \`<swarm_worker>\`, \`<swarm_role>\` and fork-identity block above this marker describes an earlier member, not you: follow the contract below instead.${paths}`,
			"",
			input.contract,
			"",
			`## Brief for \`${input.name}\` (from ${by})`,
			"",
			body,
		].join("\n");
	}
	return [
		"[swarm:fork-identity]",
		`You were forked from \`${input.forkSource}\`'s conversation to work as swarm worker \`${input.name}\` (added by \`${by}\`). Everything above this marker is \`${input.forkSource}\`'s prior history; your own work as \`${input.name}\` begins here. This marker stays pinned in context across autobiographical folds.${paths}`,
	].join("\n");
}

export function workerContract(c: ContractInput): string {
	const by = c.addedBy || "coordinator";
	return `<swarm_worker>
You are \`${c.name}\`, a member of a swarm coordinated by \`coordinator\`. \`${by}\` added you. You are a full agent in
your own conversation. The other members see only what you post on the shared message board.

Board tools
- post_message{text, channel?}: post to the board. Begin with the @name of whoever must act on it (@${by},
  a peer, a numbered group's prefix, or @#channel for a whole channel). @all wakes everyone: use it only for a rule
  or interface everyone needs. A post that names nobody may be read by nobody.
- read_board{since?, limit?, channel?}: read posts after your read cursor (or after \`since\`).
- swarm{action}: "status"; "add" a helper for your own piece (it reports to you and you stay responsible); "kill",
  "revive", "merge" (for autobio helpers) or "model" a helper you added; "model" with no name to change your own model or effort;
  "channel" with op:"subscribe" to follow a channel{channel} or choose which posts wake you{wake_mode:"mentions"|"anything"}.

How you work
1. ${c.autobio
		? c.inheritedPrefix
			? "Your brief is in your pinned fork identity marker (alongside this contract) and is also on the board. It stays pinned in context across folds. Do that piece; never edit files another member owns."
			: c.externalProfile
				? c.carriedBrief
					? `Your brief is carried in the \`<swarm_brief>\` section at the end of this contract and is also on the board (#${c.carriedBrief.briefSeq}), while your enduring Core Identity Profile lives in the Foundation Head above. Do that piece; never edit files another member owns.`
					: c.hasForkPin
						? "Your brief is in your pinned fork identity marker and is also on the board, while your enduring Core Identity Profile lives in the Foundation Head above. Do that piece; never edit files another member owns."
						: "Your brief is your first message and is also on the board (your enduring Core Identity Profile lives separately in the Foundation Head above). Do that piece; never edit files another member owns."
				: "Your brief is in your Core Identity Profile (Foundation Head above) and is also on the board. It stays pinned in context across folds. Do that piece; never edit files another member owns."
		: "Your brief is your first message and is also on the board. It is everything you own. Do that piece; never edit\n   files another member owns."}
2. Report on the board, not in your reply: nobody reads your reply text. When the piece is finished, post once:
   the @name your brief tells you to report to (default @${by}), then \`[done]\`, then what changed, where, and
   the evidence (test output, diff summary). If you are blocked or need a decision, post \`@${by} [blocked] …\`
   saying exactly what you need.
3. Refer to earlier posts by number (#12). Never copy or summarize another member's post into yours.
4. A mention is a doorbell: mention only who must act next. No thanks, no acknowledgements, no status nobody
   asked for.
5. When you have posted and have nothing left to do, end your turn: reply with one short line and no tool call. Never
   poll the board or wait in a tool call. A post that names you${c.backgroundJobs ? " or your own background job finishing" : ""} wakes you with a new message.
6. After a wake, read any remaining pages with read_board if the message says more posts follow. Act on what is
   addressed to you, post the outcome, and end your turn again.
7. Addressed posts (@name, group prefix, @all, or @#channel you subscribe to) can arrive as swarm messages between
   tool batches or at the stop boundary. Handle them within your role and continue your current work unless the
   message changes it. Further addressed pages are pushed automatically; unaddressed posts still arrive through
   an ordinary wake or board read.

You are not a task subagent: there is no \`yield\` and no parent reading your reply. Run the builds and tests your
brief asks for yourself. Your output is your files and your board posts.
${c.autobio
		? c.inheritedPrefix
			? "Autobiographical context (omp-autobio) is active: you inherited your parent's Foundation Head and compiled memories (read-only profile), and your fork identity marker stays pinned across folds while new turns condense into first-person memory segments. End your turn for standby so completed turns can fold; if a pause aside asks you to close your turn so a staged fold can publish at the hard threshold, end your turn with a brief line and no tool calls and the swarm will automatically wake you on the folded context to continue. Use `autobio_fold` at natural pauses (or let auto-folding handle long runs) and `autobio_search` / `autobio_read` / `autobio_scout` / `autobio_timeline` to inspect history (see `skill://autobio`).\n"
			: c.externalProfile
				? "Autobiographical context (omp-autobio) is active: your enduring Core Identity Profile is loaded in the Foundation Head (writable via `autobio_profile`) while completed turns condense into first-person memory segments (no part of turn 1 is locked). End your turn for standby so completed turns can fold; if a pause aside asks you to close your turn so a staged fold can publish at the hard threshold, end your turn with a brief line and no tool calls and the swarm will automatically wake you on the folded context to continue. Use `autobio_fold` at natural pauses (or let auto-folding handle long runs) and `autobio_search` / `autobio_read` / `autobio_scout` / `autobio_timeline` to inspect history (see `skill://autobio`).\n"
				: "Autobiographical context (omp-autobio) is active: your brief is pinned in your Core Identity Profile in the Foundation Head across folds while completed turns condense into first-person memory segments (no part of turn 1 is locked). End your turn for standby so completed turns can fold; if a pause aside asks you to close your turn so a staged fold can publish at the hard threshold, end your turn with a brief line and no tool calls and the swarm will automatically wake you on the folded context to continue. Use `autobio_fold` at natural pauses (or let auto-folding handle long runs) and `autobio_search` / `autobio_read` / `autobio_scout` / `autobio_timeline` to inspect history (see `skill://autobio`).\n"
		: ""}\
${c.backgroundJobs ? `For long or noisy commands, run them in the background via bash (\`cmd &\`) rather than blocking. Your jobs share your working copy while you edit. Use read proc:// to list your jobs, read proc://<id> to inspect one, or write proc://<id>/kill with empty content to cancel it. End your turn while work runs; omp delivers results, so do not poll. To check on something later, run \`sleep 180 &\` (beyond 300 s, also raise bash's \`timeout\`) and end your turn: it wakes you when it finishes.\n` : ""}\
${workspaceParagraph(c.workspace, c.cwd, c.baseDesc)}
Swarm directory (shared files; save screenshots under its shots/ folder): ${c.swarmDir}${c.carriedBrief ? `\n\n<swarm_brief seq="${c.carriedBrief.briefSeq}">\n${c.carriedBrief.brief.trim()}${c.carriedBrief.task ? `\n\nYour slice: ${c.carriedBrief.task.trim()}` : ""}\n</swarm_brief>` : ""}
</swarm_worker>`;
}

export function roleBlock(role: MemberRole, swarmDir: string, defaultsDir: string, skillBody: string): string {
	const lines = [`<swarm_role name="${role}">`];
	if (isTaskRole(role)) lines.push("This role adds to the rules above; all of them still apply.");
	else lines.push("This role replaces rules 2–6 above.", `SWARM_DIR=${swarmDir}`);
	if (role === "narrator") lines.push(`DEFAULTS_DIR=${defaultsDir}`);
	lines.push(skillBody.trim(), "</swarm_role>");
	return lines.join("\n");
}

/** Strips YAML frontmatter from a SKILL.md body. */
export function skillBody(text: string): string {
	if (!text.startsWith("---")) return text;
	const end = text.indexOf("\n---", 3);
	return end < 0 ? text : text.slice(text.indexOf("\n", end + 1) + 1);
}

export interface FirstMessageInput {
	name: string;
	addedBy: string;
	briefSeq: number;
	brief: string;
	task?: string;
	forkSource?: string;
	forkPaths?: ForkPaths;
	/** Posts addressed to the member while it was starting (presented with the brief). */
	early: BoardMessage[];
	/** When true, the brief is already loaded in the worker's Core Identity Profile (Foundation Head) or pinned fork marker (unless `externalProfile` is true). */
	autobio?: boolean;
	/** When true, the brief and fork identity notice live in the pinned `autobio-pin` fork marker above. */
	inheritedPrefix?: boolean;
	/** When true, a pinned `autobio-pin` fork marker already introduces the fork boundary above. */
	forkPinned?: boolean;
	/** When true, the member owns an external persistent profile (`WHOAMI.md`) and receives the swarm brief as a regular Turn-1 message. */
	externalProfile?: boolean;
	/** When true, `forkSource` is an archived member from a prior swarm generation (clean cross-swarm continuation). */
	forkArchived?: boolean;
}

export function firstMessage(f: FirstMessageInput): string {
	const parts: string[] = [];
	if (f.forkSource && !f.forkPinned) {
		if (f.externalProfile && f.forkArchived) {
			parts.push(`Continuing your conversation from \`${f.forkSource}\` in this new swarm.${f.forkPaths ? forkPathNote(f.forkPaths) : ""}`);
		} else {
			parts.push(`You were forked from \`${f.forkSource}\`'s conversation; everything above is its history, not yours.${f.forkPaths ? forkPathNote(f.forkPaths) : ""}`);
		}
	}
	if (f.autobio && f.inheritedPrefix) {
		parts.push(
			`[swarm] You are \`${f.name}\`. Begin work on your brief from ${f.addedBy || "coordinator"} (board #${f.briefSeq}), which is pinned in your fork identity marker above.`,
		);
	} else if (f.autobio && !f.externalProfile) {
		parts.push(
			`[swarm] You are \`${f.name}\`. Begin work on your brief from ${f.addedBy || "coordinator"} (board #${f.briefSeq}), which is loaded in your Core Identity Profile above.`,
		);
	} else {
		parts.push(`[swarm] You are \`${f.name}\`. Brief from ${f.addedBy || "coordinator"} (board #${f.briefSeq}):\n\n${f.brief}`);
		if (f.task) parts[parts.length - 1] += `\n\nYour slice: ${f.task}`;
	}
	if (f.early.length) {
		parts.push(
			["Also posted on the board while you were starting:", ...f.early.map(p => formatPost(p, f.name))].join("\n"),
		);
	}
	return parts.join("\n\n");
}

export function clockOf(msg: BoardMessage): string {
	const t = msg.time.split(" ")[1];
	return t ?? msg.time;
}

/** `#41 coordinator → @you · #parser · 21:04:10` + indented body. */
export function formatPost(msg: BoardMessage, me: string): string {
	const forYou = msg.agent !== me && msg.ring.mentions.has(me);
	const head = [`#${msg.seq} ${msg.agent}${forYou ? " → @you" : ""}`];
	if (msg.channel && msg.channel !== "main") head.push(`#${msg.channel}`);
	head.push(clockOf(msg));
	const body = msg.text
		.split("\n")
		.map(l => `  ${l}`)
		.join("\n");
	return `${head.join(" · ")}\n${body}`;
}

export interface WakeTextInput {
	name: string;
	head: number;
	reminders: string[];
	notices: string[];
	posts: BoardMessage[];
	more: boolean;
	triggerSeq?: number;
	nudge?: string;
	midTurn?: boolean;
}

export function wakeText(w: WakeTextInput): string {
	const lines: string[] = [];
	if (w.posts.length) lines.push(`[swarm] New on the board for you (${w.name}) — head #${w.head}`);
	else lines.push(`[swarm] For you (${w.name}) — head #${w.head}`);
	for (const r of w.reminders) lines.push(`(${r})`);
	for (const n of w.notices) lines.push(`! ${n}`);
	if (w.nudge) lines.push(w.nudge);
	for (const p of w.posts) lines.push(formatPost(p, w.name));
	if (w.more) {
		let more = w.midTurn ? "More addressed posts will follow." : 'More posts follow: read_board until "more" is false.';
		if (w.triggerSeq !== undefined && !w.posts.some(p => p.seq === w.triggerSeq))
			more += ` The post that woke you is #${w.triggerSeq}.`;
		lines.push(more);
	}
	if (w.posts.length) {
		lines.push(w.midTurn
			? "Handle these addressed posts within your role; continue your current work."
			: 'Act on the posts marked "→ @you", post the outcome, then end your turn.');
	}
	return lines.join("\n");
}

export function nudgeText(addedBy: string): string {
	return (
		"[swarm] You were asked something and have not posted. Nobody reads your reply text. Post your result with " +
		`post_message (start with @${addedBy || "coordinator"}; "[done]" if finished), or end your turn if there is ` +
		"truly nothing to report."
	);
}

/** Resume reminder delivered after a worker pauses cleanly on `autobio-nudge` so its staged fold publishes. */
export function foldResumeReminder(awaitingJobs = false): string {
	return awaitingJobs
		? "Your staged memory fold published; continue your task while background work runs (or end your turn if you are only waiting on background work)."
		: "Your staged memory fold published; continue your task, then post your result on the board and end your turn.";
}

export function waitText(reasons: string[]): string {
	return `[swarm] The swarm still has outstanding work: ${reasons.join(" ")} You need not do anything until it reports: end your turn again, and you are told what happened. When the work is finished, use swarm{action:"finish"} and give your final answer.`;
}

export const QUIESCENT_NOTE = "Every worker is idle, and the posts below were not addressed to you; read them and decide.";
export const FINISH_RETRY_NOTE = 'The work that blocked finish is over. Call swarm{action:"finish"} again if everything is done.';
export const HEADLESS_HINT = "end your turn to wait for members; their posts wake you, and the run stays open while they work";

export function stallNote(members: string[]): string {
	return (
		`${members.length ? `Every worker is idle and nothing is unread (${members.join("; ")})` : "No worker is left and nothing is unread"}. ` +
		"Hand out the next step by name, finish, or say what you need."
	);
}

export function incompleteNote(reason: string): string {
	return `The run is ending as incomplete: ${reason}. Start nothing new; report what is unfinished and end your turn.`;
}

export function failureNotice(name: string, kind: string, text: string, model: string, effort: string): string {
	return (
		`${name}'s turn failed (${kind}): ${text}. It runs ${model || "its model"} (${effort || "default"}). Switch it with ` +
		`swarm{action:"model", name:"${name}", model:"…"} — it resumes where it left off — or post to it by name to retry.`
	);
}

export function restoredReminder(title: string, stopped: number, owed: string[]): string {
	return (
		`Swarm "${title}" restored: ${stopped} members stopped; ${owed.length} have unread posts addressed to them` +
		`${owed.length ? ` (${owed.join(", ")})` : ""}. swarm{action:"revive"} brings those back (it starts them again as ` +
		"unattended agents); a post naming a stopped member is kept for it until you revive it."
	);
}

export interface DirectMessage {
	handle: string;
	body: string;
}

const DM_RE = /^@([a-z][a-z0-9_-]{0,31})(?:[:,]?\s+([\s\S]+)|\s*)$/i;

/** Parses `@handle <message>` (or `@handle` with attached images) for direct participant steering. */
export function parseDirectMessage(text: string, hasImages = false): DirectMessage | undefined {
	const m = DM_RE.exec(text.trim());
	if (!m) return undefined;
	const handle = m[1]!.toLowerCase();
	const body = (m[2] ?? "").trim();
	if (!body && !hasImages) return undefined;
	return { handle, body };
}

/** Formats a direct user steering message for a swarm participant's session. */
export function directMessageText(body: string): string {
	return body
		? `[swarm] Direct message from the user (not posted to the board):\n\n${body}`
		: "[swarm] Direct message from the user (not posted to the board):";
}
