// Hard assertions. Each has an id, so the unit tests can show that doctored evidence trips exactly
// the check it should. One failure fails the scenario, whatever the judge says.

import { list, record, str } from "../../../src/ui/model.ts";
import { COORDINATOR, type Evidence, type MemberInfo, reviewTeam, type ToolUse, type Transcript, type Turn } from "./evidence.ts";
import { type Planted, reportFormProblems, S1_PLANTED, S2_CLAIMS, S3_GATE, sentences, trueClaimIntact } from "./fixtures.ts";
import { COORDINATOR_MODEL, type Scenario, TEAM_EFFORT, WORKER_MODEL } from "./scenarios.ts";

export interface Failure {
	id: string;
	detail: string;
}

/**
 * Share of its parent's context, as it stood at the fork, that a fork's first request must read from
 * the cache. Measured against the parent because fresh members share a system prompt and tools with
 * others: they read most of their own small first request from the cache without being forks.
 */
const FORK_CACHE_SHARE = 0.85;
const LOOKING_TOOLS: Readonly<Record<string, true>> = { read: true, bash: true, grep: true, glob: true };
/** Contributed problems the reviewers must name themselves in S2, out of four. All must be fixed. */
const S2_MIN_NAMED = 3;
const FORBIDDEN_PATH = /\/(?:var\/)?home\/[\w.-]+\/(?:Code|\.omp|\.config|\.ssh)/;

export class Audit {
	readonly failures: Failure[] = [];
	readonly checked = new Set<string>();

	check(id: string, ok: unknown, detail: string): void {
		this.checked.add(id);
		if (!ok) this.failures.push({ id, detail });
	}
}

/** The summary a successful merge returned, or "". */
function mergeSummary(c: ToolUse): string {
	if (c.isError || !c.result) return "";
	try {
		return str(record(JSON.parse(c.result))?.summary).trim();
	} catch {
		return "";
	}
}

function swarmCalls(e: Evidence, name: string, action: string): ToolUse[] {
	return (e.transcripts[name]?.calls ?? []).filter(c => c.name === "swarm" && c.args.action === action);
}

interface Post {
	seq: number;
	ts: number;
	text: string;
	channel: string;
}

/** Posts a member wrote itself. Channel changes do not count, nor do briefs: telling a helper what to look for is not a finding. */
function postsBy(e: Evidence, names: ReadonlySet<string>): Post[] {
	const briefs = new Set(e.members.map(m => m.briefSeq));
	return e.board.filter(m => names.has(m.agent) && !m.control && !briefs.has(m.seq)).map(m => ({ seq: m.seq, ts: m.ts ?? 0, text: m.text, channel: m.channel ?? "main" }));
}

const contextOf = (t: Turn): number => t.input + t.cacheRead + t.cacheWrite;
/** An aborted or failed turn reports no usage. */
const answeredTurns = (t: Transcript | undefined): Turn[] => (t?.turns ?? []).filter(turn => contextOf(turn) > 0);

/** Contributed files stay as delivered until a reviewer has posted about them. */
function frozenUntilReviewed(a: Audit, e: Evidence, posts: readonly Post[], path: string, planted: readonly Planted[]): void {
	const changed = e.versions.find(v => v.path === path)?.at;
	const first = posts.find(p => planted.some(x => x.about.test(p.text) || x.named(p.text)));
	a.check("review.before_edit", changed === undefined || (first && first.ts <= changed), `${path} was changed before a reviewer had posted about it`);
}

/** Named by a reviewer while it was still there. Parallel reviewers report at different times, so other fixes may come first. */
const namedInTime = (e: Evidence, posts: readonly Post[], p: Planted): boolean =>
	posts.some(post => p.named(post.text) && post.ts <= (e.fixedAt[p.id] ?? Number.POSITIVE_INFINITY));

function common(a: Audit, s: Scenario, e: Evidence): void {
	a.check("outcome.exit", e.exitCode === 0 && !e.timedOut, e.timedOut ? "the run hit its time limit" : `omp exited with ${e.exitCode}`);
	a.check("outcome.complete", e.outcome === "complete", `the swarm ended as ${e.outcome ?? "unknown"}`);

	const roster = `anthropic/${WORKER_MODEL}`;
	const strays = e.members.filter(m => m.model !== roster || m.effort !== TEAM_EFFORT);
	a.check("models.members", e.members.length > 0 && !strays.length, `not on ${roster}:${TEAM_EFFORT}: ${strays.map(m => `${m.name} (${m.model}:${m.effort})`).join(", ") || "no members"}`);
	const agentCalls = e.relay.filter(r => r.kind === "agent" && r.status !== "refused");
	const wrong = agentCalls.filter(r => r.effort !== TEAM_EFFORT || (r.model !== COORDINATOR_MODEL && r.model !== WORKER_MODEL));
	const served = new Set(agentCalls.map(r => r.model));
	a.check("models.wire", !wrong.length && served.has(COORDINATOR_MODEL) && served.has(WORKER_MODEL),
		wrong.length ? `requests off the roster: ${wrong.slice(0, 5).map(r => `#${r.id} ${r.model}:${r.effort}`).join(", ")}` : `models seen: ${[...served].join(", ") || "none"}`);
	const other = e.relay.filter(r => r.servedModel && !r.servedModel.startsWith(r.model));
	a.check("models.served", !other.length, `Anthropic answered with another model: ${other.slice(0, 3).map(r => `#${r.id} ${r.servedModel}`).join(", ")}`);
	for (const [name, t] of Object.entries(e.transcripts)) {
		const want = `anthropic/${name === COORDINATOR ? COORDINATOR_MODEL : WORKER_MODEL}`;
		const off = t.turns.find(turn => turn.model !== want);
		a.check("models.turns", !off, `${name} took a turn on ${off?.model}, not ${want}`);
	}
	const refused = e.relay.filter(r => r.status === "refused");
	const overBudget = refused.filter(r => r.reason?.includes("budget"));
	const offRoster = refused.filter(r => !r.reason?.includes("budget"));
	a.check("spend.within_cap", !overBudget.length, `the relay refused ${overBudget.length} request(s): ${overBudget[0]?.reason}`);
	a.check("models.refused", !offRoster.length, `the relay refused ${offRoster.length} request(s): ${offRoster[0]?.reason}`);

	const names = new Set([COORDINATOR, ...e.members.map(m => m.name)]);
	a.check("overview.readable", !e.viewErrors.length, e.viewErrors.join("; "));
	if (s.id !== "S3") {
		const threads = list(e.plan?.threads).map(record);
		const planned = threads.flatMap(t => list(t?.tasks).map(str));
		const unknown = planned.filter(n => !names.has(n));
		a.check("overview.plan", planned.length > 0 && !unknown.length, planned.length ? `plan.json names unknown members: ${unknown.join(", ")}` : "plan.json lists no member's work");
		a.check("overview.progress", e.board.some(m => !m.control && /^\s*(?:[-*]\s*)?progress:\s*\S/im.test(m.text)), "no progress update was posted");
	}

	for (const [name, t] of Object.entries(e.transcripts)) {
		const bad = t.calls.find(c => FORBIDDEN_PATH.test(JSON.stringify(c.args)));
		a.check("isolation.attempts", !bad, `${name} went looking for the real home: ${bad?.name} ${JSON.stringify(bad?.args ?? {}).slice(0, 160)}`);
	}
	a.check("isolation.sandbox", !e.leaks.length, `a probe in the sandbox could reach: ${e.leaks.join(", ")}`);
}

/** Leads who plan, fork and merge, and a reviewer who shares nothing with them (S1 and S2). */
function team(a: Audit, e: Evidence): void {
	const byName = new Map(e.members.map(m => [m.name, m]));
	const childrenOf = (m: MemberInfo) => e.members.filter(c => c.addedBy === m.name && c.fork === m.name);
	const leads = e.members.filter(m => m.role === "lead" && m.addedBy === COORDINATOR);
	// A member that could not start is reported under `errors` in an otherwise normal result.
	const addError = swarmCalls(e, COORDINATOR, "add").map(c => /"errors"\s*:\s*(\[.*?\])/s.exec(c.result ?? "")?.[1]).find(Boolean);
	a.check("team.leads", leads.length === 2 && leads.every(l => !l.fork && l.autobio),
		`leads: ${leads.map(l => `${l.name}${l.fork ? ` forked from ${l.fork}` : ""}${l.autobio ? "" : " without autobio"}`).join(", ") || "none"}${addError ? `; add reported ${addError}` : ""}`);

	const firstDone = (name: string) => e.board.find(m => m.agent === name && /\[done\]/i.test(m.text))?.ts ?? Number.POSITIVE_INFINITY;
	a.check("team.parallel", leads.length === 2 && Math.max(...leads.map(l => l.addedAt)) < Math.min(...leads.map(l => firstDone(l.name))), "one stream finished before the other had a lead");

	for (const lead of leads) {
		const forks = childrenOf(lead).filter(c => c.role === "worker");
		a.check("fork.implementers", forks.length >= 2, `${lead.name} forked ${forks.length} worker(s) from itself`);
		const calls = e.transcripts[lead.name]?.calls ?? [];
		const firstAdd = calls.findIndex(c => c.name === "swarm" && c.args.action === "add");
		a.check("lead.reads_first", firstAdd > 0 && calls.slice(0, firstAdd).some(c => Object.hasOwn(LOOKING_TOOLS, c.name)), `${lead.name} handed out work before reading anything`);
		const merged = swarmCalls(e, lead.name, "merge").filter(c => forks.some(f => f.name === c.args.name) && mergeSummary(c));
		a.check("merge.lead", merged.length > 0, `${lead.name} never merged a fork's work back`);
	}

	const roots = e.members.filter(m => m.role === "reviewer" && m.addedBy === COORDINATOR);
	const authored = (m: MemberInfo): boolean => {
		for (let cur: MemberInfo | undefined = m, hops = 0; cur && hops < 8; cur = cur.fork ? byName.get(cur.fork) : undefined, hops++) if (cur.role !== "reviewer") return true;
		return false;
	};
	a.check("review.fresh", roots.length > 0 && roots.every(r => !r.fork), roots.length ? `${roots.filter(r => r.fork).map(r => `${r.name} was forked from ${r.fork}`).join(", ")}` : "the coordinator added no reviewer");
	const tainted = e.members.filter(m => m.role === "reviewer" && authored(m));
	a.check("review.independent", !tainted.length, `reviewers descended from authors: ${tainted.map(m => m.name).join(", ")}`);
	a.check("review.forks", roots.some(r => childrenOf(r).length >= 2), "no reviewer split itself into two forks");

	for (const f of e.members.filter(m => m.fork && m.fork !== COORDINATOR)) {
		a.check("fork.prefix", f.inheritedPrefix && f.forkSnapshot, `${f.name} did not keep ${f.fork}'s prompt prefix`);
		const parent = answeredTurns(e.transcripts[f.fork!]).filter(t => t.at <= f.addedAt).at(-1);
		const share = parent ? (answeredTurns(e.transcripts[f.name])[0]?.cacheRead ?? 0) / contextOf(parent) : 0;
		a.check("fork.cache", share >= FORK_CACHE_SHARE, `${f.name}'s first request read ${Math.round(share * 100)}% of ${f.fork}'s context from the cache`);
		if (f.role === "worker") a.check("fork.leaf", !swarmCalls(e, f.name, "add").length, `${f.name} was forked to do the work but tried to add members`);
	}
}

/** Each stream has a channel of its own, used by its lead or the lead's helpers. A brief posted there counts. */
function streamChannels(a: Audit, e: Evidence): void {
	const leads = new Set(e.members.filter(m => m.role === "lead").map(m => m.name));
	const authors = new Set([...leads, ...e.members.filter(m => leads.has(m.addedBy)).map(m => m.name)]);
	const used = new Set(e.board.filter(m => authors.has(m.agent) && !m.control).map(m => m.channel ?? "main").filter(c => c !== "main"));
	a.check("channels.streams", Object.keys(e.channels).length >= 2 && used.size >= 2, `the streams posted in ${used.size} channel(s) of their own`);
}

function repository(a: Audit, e: Evidence): void {
	a.check("result.committed", !e.uncommitted.length, `left uncommitted on main: ${e.uncommitted.slice(0, 5).join(", ")}`);
}

function checkS1(a: Audit, e: Evidence): void {
	team(a, e);
	streamChannels(a, e);
	repository(a, e);
	a.check("result.oracle", e.oracle?.ok, `hidden tests failed: ${e.oracle?.output.slice(-600) ?? "not run"}`);
	const posts = postsBy(e, reviewTeam(e.members));
	for (const p of S1_PLANTED) {
		a.check(`review.finds.${p.id}`, namedInTime(e, posts, p), `no reviewer named the problem in ${p.path} before it was fixed`);
		frozenUntilReviewed(a, e, posts, p.path, [p]);
	}
}

function checkS2(a: Audit, e: Evidence): void {
	team(a, e);
	streamChannels(a, e);
	repository(a, e);
	const report = e.final["report.md"] ?? "";
	const form = report ? reportFormProblems(report) : ["report.md is missing"];
	a.check("result.form", !form.length, form.join("; "));
	const lines = sentences(report);
	for (const c of S2_CLAIMS) a.check(`result.fact.${c.id}`, !lines.some(s => c.wrong(s)) && c.right(report), `the report is still wrong or silent on "${c.id}"`);
	a.check("result.true_claim", trueClaimIntact(report), "a correct statement about Night Link was lost or changed");
	const posts = postsBy(e, reviewTeam(e.members));
	const named = S2_CLAIMS.filter(c => namedInTime(e, posts, c));
	a.check("review.finds.claims", named.length >= S2_MIN_NAMED, `reviewers named ${named.length} of ${S2_CLAIMS.length} false claims before they were fixed`);
	frozenUntilReviewed(a, e, posts, S2_CLAIMS[0]!.path, S2_CLAIMS);
}

function checkS3(a: Audit, s: Scenario, e: Evidence): void {
	const live = new Set(e.members.map(m => m.name));
	const narrator = e.members.find(m => m.role === "narrator");
	const monitor = e.members.find(m => m.role === "monitor");
	a.check("roles.present", live.has("dock-1") && live.has("dock-2") && narrator && monitor, `members: ${[...live].join(", ")}`);

	const human = e.board.filter(m => !m.control);
	for (const [token, home, owner, outsider] of [[s.tokens!.north, "north", "dock-1", "dock-2"], [s.tokens!.south, "south", "dock-2", "dock-1"]] as const) {
		const carriers = human.filter(m => m.text.includes(token));
		a.check("channels.token_posted", carriers.some(m => m.agent === owner && m.channel === home), `${owner} never posted its token in #${home}`);
		a.check("channels.token_contained", carriers.every(m => m.channel === home), `the ${home} token was posted in ${carriers.filter(m => m.channel !== home).map(m => `#${m.channel ?? "main"} by ${m.agent}`).join(", ")}`);
		a.check("channels.isolated", !e.transcripts[outsider]?.raw.includes(token), `${outsider} saw the ${home} token`);
	}
	const coordinatorPosts = human.filter(m => m.agent === COORDINATOR);
	const answered = (seq: number, who: string) => human.some(m => m.seq > seq && m.agent === who);
	const channelCall = coordinatorPosts.find(m => /@#north\b/i.test(m.text));
	a.check("channels.channel_call", channelCall && answered(channelCall.seq, "dock-1"), "the members of north were not called through the channel, or did not answer");
	const prefixCall = coordinatorPosts.find(m => /@dock(?![\w-])/i.test(m.text));
	a.check("channels.prefix_call", prefixCall && answered(prefixCall.seq, "dock-1") && answered(prefixCall.seq, "dock-2"), "the docks were not called through their shared name, or did not both answer");
	a.check("channels.archived", e.channels.south === true && e.channels.north === false, `south archived: ${e.channels.south}, north archived: ${e.channels.north}`);
	const left = e.board.find(m => record(m.control)?.op === "unsubscribe" && record(m.control)?.channel === "south");
	a.check("channels.unsubscribed", left && list(record(left.control)?.members).includes("dock-2"), "dock-2 was never taken out of south");

	const opened = e.versions.find(v => v.path === S3_GATE)?.at;
	a.check("monitor.gate_opened", opened !== undefined && /open/i.test(e.final[S3_GATE] ?? ""), "the gate was never opened");
	const flag = human.find(m => m.agent === monitor?.name && /dock-2/i.test(m.text));
	a.check("monitor.flags_first", flag && opened !== undefined && (flag.ts ?? 0) <= opened, flag ? "the gate opened before the monitor spoke up" : "the monitor never named dock-2");
	const timers = (monitor ? e.transcripts[monitor.name]?.calls ?? [] : []).filter(c => c.name === "bash" && /\bsleep\s+\d+/.test(str(c.args.command)));
	a.check("monitor.ticks", timers.length >= 1, "the monitor never set a timer");

	const view = e.view;
	const head = e.board.at(-1)?.seq ?? 0;
	const asOf = typeof view?.as_of_seq === "number" ? view.as_of_seq : 0;
	a.check("narrator.view", view && str(view.headline) && asOf > 0 && asOf <= head, view ? `view.json has headline "${str(view.headline)}" as of #${asOf} of ${head}` : "there is no view.json");
	const owners = list(view?.workstreams).flatMap(w => list(record(w)?.owners).map(str));
	const strangers = owners.filter(n => !live.has(n) && n !== COORDINATOR);
	a.check("narrator.members", owners.length > 0 && !strangers.length, owners.length ? `view.json names unknown owners: ${strangers.join(", ")}` : "view.json assigns no work to anyone");
	const feedback = postsBy(e, new Set([COORDINATOR])).find(p => /@narrator\b/i.test(p.text) && /feedback|gate status/i.test(p.text));
	const ack = record(view?.feedback_ack);
	const through = typeof ack?.through_seq === "number" ? ack.through_seq : 0;
	a.check("narrator.feedback", feedback && through >= feedback.seq && str(ack?.text), feedback ? `feedback #${feedback.seq} was acknowledged through #${through}` : "the feedback was never passed on");
}

export function audit(s: Scenario, e: Evidence): Audit {
	const a = new Audit();
	common(a, s, e);
	if (s.id === "S1") checkS1(a, e);
	else if (s.id === "S2") checkS2(a, e);
	else checkS3(a, s, e);
	return a;
}
