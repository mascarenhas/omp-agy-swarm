// Worker contract, role block, first message and every runtime-authored text (§8.6, §6.5, §7).
// PURE: node builtins and board types only.

import type { BoardMessage, WakeMode, WorkspaceRecord } from "../board/types.ts";

export interface ContractInput {
	name: string;
	addedBy: string;
	workspace: WorkspaceRecord;
	cwd: string;
	baseDesc: string;
	swarmDir: string;
	backgroundJobs?: boolean;
	/** The member's provider bills a turn only when it ends, so standby ends the turn (see waits.ts). */
	turnEndStandby?: boolean;
	/** Whether omp-autobio context folding is active (brief lives in Foundation Head or pinned fork marker; standby ends turns). */
	autobio?: boolean;
	/** True when an autobio fork inherited its parent's Foundation Head & Core Identity Profile (contract + brief live in pinned fork marker). */
	inheritedPrefix?: boolean;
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

/** Renders the standalone pinned fork identity marker (`autobio-pin`) separating parent history from a forked worker's own turns. */
export function forkPinMarker(input: {
	name: string;
	addedBy: string;
	forkSource: string;
	contract: string;
	brief: string;
	task?: string;
	inheritedPrefix: boolean;
}): string {
	const by = input.addedBy || "coordinator";
	if (input.inheritedPrefix) {
		const body = input.task ? `${input.brief.trim()}\n\nYour slice: ${input.task.trim()}` : input.brief.trim();
		return [
			"[swarm:fork-identity]",
			`You were forked from \`${input.forkSource}\`'s conversation to work as swarm worker \`${input.name}\` (added by \`${by}\`). Everything above this marker is \`${input.forkSource}\`'s prior history and memory; your own identity, role, and work begin here. This marker stays pinned in context across autobiographical folds, and your Core Identity Profile in the Foundation Head above is inherited read-only from \`${input.forkSource}\`.`,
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
		`You were forked from \`${input.forkSource}\`'s conversation to work as swarm worker \`${input.name}\` (added by \`${by}\`). Everything above this marker is \`${input.forkSource}\`'s prior history; your own work as \`${input.name}\` begins here. This marker stays pinned in context across autobiographical folds.`,
	].join("\n");
}

export function workerContract(c: ContractInput): string {
	const by = c.addedBy || "coordinator";
	const jobWoke = c.backgroundJobs ? `, or woke:"job" if omp has background work ready to deliver next` : "";
	const standbyReason = c.autobio
		? "with autobio enabled, default-mode standby ends the turn so completed turns can fold"
		: "on your model, standby ends the turn";
	const waitTool = c.turnEndStandby
		? `- swarm_wait{mentions_only?, timeout_seconds}: wake yourself on a deadline: sleep until a post names you
  (mentions_only:false: any post you can see) or timeout_seconds pass. It returns the new posts${jobWoke}.
  Without timeout_seconds in your default wake mode (when nothing is pending), it returns woke:"end_turn" once per run:
  ${standbyReason}. Call it on its own: it must be the only tool call of its response.`
		: `- swarm_wait{mentions_only?, timeout_seconds?}: sleep until a post names you (mentions_only:false: any post you can
  see; timeout_seconds: at the latest then). It returns the new posts${jobWoke}. Call it on its own:
  it must be the only tool call of its response.`;
	const standby = c.turnEndStandby
		? `5. For standby after posting, end your turn: reply with one short line and no tool call. A post that names you${c.backgroundJobs ? " or your own managed background job finishing" : ""}
   wakes you with a new message. Use swarm_wait with timeout_seconds only if you must wake yourself on a deadline.
6. After a wake or swarm_wait result, read any remaining pages with read_board if the result says more posts
   follow. Act on what is addressed to you, post the outcome, and end your turn again.`
		: `5. For ordinary standby after posting, end your turn or use untimed swarm_wait{}. Set a timeout only if you must
   wake yourself on a deadline.${c.backgroundJobs ? " Both directed board posts and the results of your own managed background jobs can wake you." : ""}
6. After an ordinary wake or swarm_wait result, read any remaining pages with read_board if the result says more
   posts follow. Act on what is addressed to you, post the outcome, and wait again.`;
	const whileJobsRun = c.turnEndStandby ? "End your turn" : "End your turn or use swarm_wait{}";
	return `<swarm_worker>
You are \`${c.name}\`, a member of a swarm coordinated by \`coordinator\`. \`${by}\` added you. You are a full agent in
your own conversation. The other members see only what you post on the shared message board.

Board tools
- post_message{text, channel?}: post to the board. Begin with the @name of whoever must act on it (@${by},
  a peer, a numbered group's prefix, or @#channel for a whole channel). @all wakes everyone: use it only for a rule
  or interface everyone needs. A post that names nobody may be read by nobody.
- read_board{since?, limit?, channel?}: read posts after your read cursor (or after \`since\`).
${waitTool}
- swarm{action}: "status"; "add" a helper for your own piece (it reports to you and you stay responsible); "kill",
  "revive", "merge" (for autobio helpers) or "model" a helper you added; "model" with no name to change your own model or effort.

How you work
1. ${c.autobio
		? c.inheritedPrefix
			? "Your brief is in your pinned fork identity marker (alongside this contract) and is also on the board. It stays pinned in context across folds. Do that piece; never edit files another member owns."
			: "Your brief is in your Core Identity Profile (Foundation Head above) and is also on the board. It stays pinned in context across folds. Do that piece; never edit files another member owns."
		: "Your brief is your first message and is also on the board. It is everything you own. Do that piece; never edit\n   files another member owns."}
2. Report on the board, not in your reply: nobody reads your reply text. When the piece is finished, post once:
   the @name your brief tells you to report to (default @${by}), then \`[done]\`, then what changed, where, and
   the evidence (test output, diff summary). If you are blocked or need a decision, post \`@${by} [blocked] …\`
   saying exactly what you need.
3. Refer to earlier posts by number (#12). Never copy or summarize another member's post into yours.
4. A mention is a doorbell: mention only who must act next. No thanks, no acknowledgements, no status nobody
   asked for.
${standby}
7. Addressed posts (@name, group prefix, @all, or @#channel you subscribe to) can arrive as swarm messages between
   tool batches or at the stop boundary. Handle them within your role and continue your current work unless the
   message changes it. Further addressed pages are pushed automatically; unaddressed posts still arrive through
   an ordinary wake or board read.

You are not a task subagent: there is no \`yield\` and no parent reading your reply. Run the builds and tests your
brief asks for yourself. Your output is your files and your board posts.
${c.autobio
		? c.inheritedPrefix
			? "Autobiographical context (omp-autobio) is active: you inherited your parent's Foundation Head and compiled memories (read-only profile), and your fork identity marker stays pinned across folds while new turns condense into first-person memory segments. End your turn for standby so completed turns can fold; if a pause aside asks you to close your turn so a staged fold can publish at the hard threshold, end your turn with a brief line and no tool calls and the swarm will automatically wake you on the folded context to continue. Use `autobio_fold` at natural pauses (or let auto-folding handle long runs) and `autobio_search` / `autobio_read` / `autobio_scout` / `autobio_timeline` to inspect history (see `skill://autobio`).\n"
			: "Autobiographical context (omp-autobio) is active: your brief is pinned in your Core Identity Profile in the Foundation Head across folds while completed turns condense into first-person memory segments (no part of turn 1 is locked). End your turn for standby so completed turns can fold; if a pause aside asks you to close your turn so a staged fold can publish at the hard threshold, end your turn with a brief line and no tool calls and the swarm will automatically wake you on the folded context to continue. Use `autobio_fold` at natural pauses (or let auto-folding handle long runs) and `autobio_search` / `autobio_read` / `autobio_scout` / `autobio_timeline` to inspect history (see `skill://autobio`).\n"
		: ""}\
${c.backgroundJobs ? `For long or noisy commands, run them in the background via bash (\`cmd &\`) rather than blocking. Your jobs share your working copy while you edit. Use read proc:// to list your jobs, read proc://<id> to inspect one, or write proc://<id>/kill with empty content to cancel it. ${whileJobsRun} while work runs; omp delivers results, so do not poll.\n` : ""}\
${workspaceParagraph(c.workspace, c.cwd, c.baseDesc)}
Swarm directory (shared files; save screenshots under its shots/ folder): ${c.swarmDir}
</swarm_worker>`;
}

export function roleBlock(role: string, swarmDir: string, defaultsDir: string, skillBody: string): string {
	const lines = [`<swarm_role name="${role}">`, "This role replaces rules 2–6 above.", `SWARM_DIR=${swarmDir}`];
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
	/** Posts addressed to the member while it was starting (presented with the brief). */
	early: BoardMessage[];
	/** When true, the brief is already loaded in the worker's Core Identity Profile (Foundation Head) or pinned fork marker. */
	autobio?: boolean;
	/** When true, the brief and fork identity notice live in the pinned `autobio-pin` fork marker above. */
	inheritedPrefix?: boolean;
	/** When true, a pinned `autobio-pin` fork marker already introduces the fork boundary above. */
	forkPinned?: boolean;
}

export function firstMessage(f: FirstMessageInput): string {
	const parts: string[] = [];
	if (f.forkSource && !f.forkPinned)
		parts.push(`You were forked from \`${f.forkSource}\`'s conversation; everything above is its history, not yours.`);
	if (f.autobio && f.inheritedPrefix) {
		parts.push(
			`[swarm] You are \`${f.name}\`. Begin work on your brief from ${f.addedBy || "coordinator"} (board #${f.briefSeq}), which is pinned in your fork identity marker above.`,
		);
	} else if (f.autobio) {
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
	/** The reader stands by by ending its turn rather than with swarm_wait. */
	turnEnd?: boolean;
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
			: `Act on the posts marked "→ @you", post the outcome, then ${w.turnEnd ? "end your turn" : "call swarm_wait"}.`);
	}
	return lines.join("\n");
}

export function nudgeText(addedBy: string, turnEnd = false): string {
	return (
		"[swarm] You were asked something and have not posted. Nobody reads your reply text. Post your result with " +
		`post_message (start with @${addedBy || "coordinator"}; "[done]" if finished), or ${turnEnd ? "end your turn" : "call swarm_wait"} if there is ` +
		"truly nothing to report."
	);
}

/** Resume reminder delivered after a worker pauses cleanly on `autobio-nudge` so its staged fold publishes. */
export function foldResumeReminder(awaitingJobs = false): string {
	return awaitingJobs
		? "Your staged memory fold published; continue your task while background work runs (or end your turn if you are only waiting on background work)."
		: "Your staged memory fold published; continue your task, then post your result on the board and end your turn.";
}

/** swarm_wait's answer when standby ends the turn (see waits.ts). */
export function endTurnNote(coordinator: boolean, mode: WakeMode, jobs: boolean): string {
	if (coordinator) return "Nothing is waiting for you. End your turn now with a short status for the user; a post that names you wakes you.";
	const waker = mode === "anything" ? "Any post you can see" : `A post that names you${jobs ? " or your background work finishing" : ""}`;
	return `Nothing is waiting for you. End your turn now: reply with one short line and no tool call. ${waker} wakes you with a new message.`;
}

export function waitText(reasons: string[]): string {
	return `[swarm] The swarm still has outstanding work: ${reasons.join(" ")} Call swarm_wait{} to wait for board activity or quiescence. When the work is finished, use swarm{action:"finish"} and give your final answer.`;
}

export const STALL_NOTE =
	"Every member is waiting and nothing is addressed to you. Hand out the next step by name, or finish.";
export const QUIESCENT_NOTE = "Every member is waiting. These posts were not addressed to you; read them and decide.";
export const INCOMPLETE_NOTE = "Stop waiting. Report what is unfinished and end your turn.";
export const HEADLESS_HINT = "call swarm_wait to wait for members; a stop while they work is refused";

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
