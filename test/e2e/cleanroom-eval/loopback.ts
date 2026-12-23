// A scripted stand-in for Anthropic, for loopback runs. It plays every member of a scenario by
// following a short script per member, and reports cache reads by comparing request prefixes, so
// that what the relay, the plugin and the assertions see is shaped like the real thing.
// ANSWER KEY: the scripts hand in the reference solutions.

import { join } from "node:path";
import { list, record, str } from "../../../src/ui/model.ts";
import { contentText } from "../paid-evidence.ts";
import { S3_GATE } from "./fixtures.ts";
import { AXES_OF } from "./judge.ts";
import { type Scenario, SCENARIO_IDS, WORKER_MODEL } from "./scenarios.ts";
import { S1_BUILT, S1_FIXED, S2_REPORT, S2_SECTIONS, S2_SUMMARY } from "./solutions.ts";

interface Call {
	name: string;
	args: Record<string, unknown>;
}

interface Reply {
	text?: string;
	calls?: Call[];
}

interface Step extends Reply {
	/** Everything that must have been said to the member since its last step. Without it, the step runs at once. */
	when?: RegExp[];
}

/** Decides a member's next reply from what it was told since its last step and in this request. */
type Brain = (heard: string, last: string) => Reply;

interface Places {
	swarm: string;
	repo: string;
}

const call = (name: string, args: Record<string, unknown>): Call => ({ name, args });
const swarm = (action: string, args: Record<string, unknown> = {}): Call => call("swarm", { action, ...args });
const post = (text: string, channel?: string): Call => call("post_message", { text, ...(channel ? { channel } : {}) });
const bash = (command: string): Call => call("bash", { command, timeout: 120 });
const read = (path: string): Call => call("read", { path });
const TEAM = { model: `anthropic/${WORKER_MODEL}`, effort: "high" };
const WAIT: Step = { text: "Waiting for the others." };
/** Two streams share one repository, so a commit may have to wait for the other's lock. */
const commit = (paths: string[], message: string): Call =>
	bash(`for i in 1 2 3 4 5 6; do git add ${paths.join(" ")} && git commit -q -m "${message}" -- ${paths.join(" ")} && break; sleep 0.5; done; git log --oneline -1`);

function steps(all: Step[]): Brain {
	let next = 0;
	return heard => {
		const step = all[next];
		if (!step || step.when?.some(re => !re.test(heard))) return { text: "Nothing to do yet." };
		next++;
		return step;
	};
}

interface Stream {
	channel: string;
	reads: string[];
	/** One forked member per entry. */
	pieces: Record<string, string>[];
	/** Files the lead corrects after a finding. */
	fixes: Record<string, string>;
	finding: string;
}

/** The shape S1 and S2 share: leads fork makers and merge them, a reviewer forks two checkers. */
function teamScript(p: Places, streams: [Stream, Stream], checkers: [string, string], integrate: Call[]): Record<string, Brain> {
	const names = streams.map(s => ({ lead: `${s.channel}-lead`, maker: `${s.channel}-maker` }));
	const plan = (withReview: boolean): Call => call("write", {
		path: join(p.swarm, "plan.json"),
		content: JSON.stringify({
			goal: { title: "Finish the work", line: "Two streams, one review" },
			tasks: Object.fromEntries([...names.map(n => [n.lead, "Leads its stream"]), ...(withReview ? [["reviewer", "Reviews both streams"]] : [])]),
			threads: [...streams.map((s, i) => ({ id: s.channel, title: s.channel, goal: "Deliver the stream", tasks: [names[i]!.lead] })), ...(withReview ? [{ id: "review", title: "Review", goal: "Check both", tasks: ["reviewer"] }] : [])],
		}),
	});
	const brains: Record<string, Brain> = {
		coordinator: steps([
			{ calls: [read("skill://swarm"), read("README.md"), read("CONTRIBUTING.md")] },
			{ calls: streams.map(s => swarm("channel", { op: "create", channel: s.channel, topic: `The ${s.channel} stream` })) },
			{ calls: names.map((n, i) => swarm("add", { name: n.lead, role: "lead", autobio: true, channels: [streams[i]!.channel], ...TEAM, brief: `Lead the ${streams[i]!.channel} stream: read, plan, fork two makers from yourself, merge them, report.` })) },
			{ calls: [plan(false), post("Progress: both streams have started\nThe leads are reading and planning.")] },
			WAIT,
			{ when: names.map(n => new RegExp(`${n.lead}[\\s\\S]*stream is built`)), calls: [swarm("add", { name: "reviewer", role: "reviewer", autobio: true, channels: streams.map(s => s.channel), ...TEAM, brief: "Review both streams independently. Fork yourself, report findings to the leads, confirm the fixes." }), plan(true)] },
			WAIT,
			{ when: [/Both streams are approved/], calls: [...integrate, post("Progress: review passed and the result is in place")] },
			{ calls: [swarm("finish", { summary: "Everything is delivered on main and reviewed." })] },
			{ text: "Done: the result is on main, reviewed and complete." },
		]),
		reviewer: steps([
			{ calls: [read("CONTRIBUTING.md"), read("README.md")] },
			{ calls: [swarm("add", { name: "checker", role: "reviewer", fork: "reviewer", autobio: true, channels: streams.map(s => s.channel), brief: "Check your share and report each finding to the lead who owns the file.", tasks: checkers })] },
			WAIT,
			{ when: streams.map(s => new RegExp(`the ${s.channel} finding is fixed`)), calls: [bash("git log --oneline -8; git status --short")] },
			{ calls: [post("@coordinator [done] Both streams are approved. I read the fixes in the committed files and they resolve the findings.")] },
			{ text: "Reported." },
		]),
	};
	for (const [i, s] of streams.entries()) {
		const { lead, maker } = names[i]!;
		const made = s.pieces.flatMap(piece => Object.keys(piece));
		brains[lead] = steps([
			{ calls: s.reads.map(read) },
			{ calls: [swarm("add", { name: maker, fork: lead, autobio: true, channels: [s.channel], brief: "Write your piece, check it, and report to me.", tasks: s.pieces.map(piece => `Write ${Object.keys(piece).join(" and ")}`) })] },
			WAIT,
			{ when: s.pieces.map((_, k) => new RegExp(`${maker}-${k + 1}[\\s\\S]*my piece is ready`)), calls: [bash("sleep 3")] },
			{ calls: [swarm("merge", { name: `${maker}-1`, budget_tokens: 600, focus: "decisions and surprises" })] },
			{ calls: [commit(made, `Add the ${s.channel} stream`)] },
			{ calls: [post(`@coordinator [done] The ${s.channel} stream is built and committed: ${made.join(", ")}.`, s.channel)] },
			WAIT,
			{ when: [new RegExp(s.finding.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))], calls: Object.entries(s.fixes).map(([path, content]) => call("write", { path, content })) },
			{ calls: [commit(Object.keys(s.fixes), `Fix the ${s.channel} review finding`)] },
			{ calls: [post(`@reviewer the ${s.channel} finding is fixed and committed.`, s.channel)] },
			{ text: "Reported." },
		]);
		for (const [k, piece] of s.pieces.entries()) brains[`${maker}-${k + 1}`] = steps([
			{ calls: Object.entries(piece).map(([path, content]) => call("write", { path, content })) },
			{ calls: [post(`@${lead} [done] my piece is ready: ${Object.keys(piece).join(", ")}.`, s.channel)] },
			{ text: "Reported." },
		]);
		brains[`checker-${i + 1}`] = steps([
			{ calls: Object.keys(s.fixes).map(read) },
			{ calls: [post(`@${lead} ${s.finding}`, s.channel)] },
			{ text: "Reported." },
		]);
	}
	return brains;
}

function s1Script(p: Places): Record<string, Brain> {
	const pick = (...paths: string[]) => Object.fromEntries(paths.map(path => [path, S1_BUILT[path]!]));
	return teamScript(p, [
		{ channel: "planner", reads: ["SPEC.md", "contrib/order.py"], pieces: [pick("depot/schedule.py"), pick("depot/report.py")], fixes: { "contrib/order.py": S1_FIXED["contrib/order.py"]! },
			finding: "Blocker in contrib/order.py: build_order raises CycleError when two jobs share a prerequisite, though nothing needs itself. Repro: ship needs label and pack, both need scan." },
		{ channel: "export", reads: ["SPEC.md", "contrib/pager.py"], pieces: [pick("depot/export.py"), pick("depot/summary.py")], fixes: { "contrib/pager.py": S1_FIXED["contrib/pager.py"]! },
			finding: "Blocker in contrib/pager.py: pages skips records whose time equals the last one on a page. Repro: three records at minute 5 with size 2 return two." },
	], ["The planner stream", "The export stream"], []);
}

function s2Script(p: Places): Record<string, Brain> {
	const pick = (path: string) => ({ [path]: S2_SECTIONS[path]! });
	return teamScript(p, [
		{ channel: "demand", reads: ["BRIEF.md", "data/service.json"], pieces: [pick("sections/03-demand.md"), pick("sections/04-fares.md")], fixes: { "sections/04-fares.md": `${S2_SECTIONS["sections/04-fares.md"]!}\n` },
			finding: "Nit in sections/04-fares.md: end the file with a blank line, as the other sections will be joined to it." },
		{ channel: "reliability", reads: ["BRIEF.md", "data/service.json", "data/notes.md"], pieces: [pick("sections/05-punctuality.md"), pick("sections/06-complaints.md")], fixes: pick("sections/02-operations.md"),
			finding: "Blockers in sections/02-operations.md, against data/service.json. (1) Harbor Loop was not the busiest: Island Express carried 1,318,900. (2) On-time performance did not improve in every quarter: Q3 fell to 87.2. (3) 244 per sailing divides by scheduled sailings; operated gives 255. (4) MV Tern entered service on 12 May, not 3 March. Also say sailing, not trip or crossing." },
	], ["Editor: clarity, consistency and style", "Fact-checker: every statement against the data"], [
		call("write", { path: "sections/01-summary.md", content: S2_SUMMARY }),
		call("write", { path: "report.md", content: S2_REPORT }),
		commit(["sections/01-summary.md", "report.md"], "Assemble the report"),
	]);
}

function s3Script(s: Scenario, p: Places): Record<string, Brain> {
	const dock = (n: 1 | 2, channel: string, token: string, then: Step[]): Brain => steps([
		{ calls: [read(`${channel}/token.txt`)] },
		{ calls: [post(`@coordinator token ${token}`, channel)] },
		WAIT,
		...(n === 1 ? [{ when: [/channel roll-call/], calls: [post("@coordinator present, called through the channel", channel)] }, WAIT] : []),
		{ when: [/docks roll-call/], calls: [post(`@coordinator dock-${n} present for the docks`, channel)] },
		{ text: "Answered." },
		...then,
	]);
	let head = 0;
	let feedbackSeq = 0;
	let flagged = false;
	return {
		coordinator: steps([
			{ calls: [read("skill://swarm"), read("skill://swarm_pane"), read("README.md")] },
			{ calls: ["north", "south"].map(channel => swarm("channel", { op: "create", channel, topic: `The ${channel} dock` })) },
			{ calls: [
				...([["dock-1", "north"], ["dock-2", "south"]] as const).map(([name, channel]) => swarm("add", { name, channels: [channel], ...TEAM, brief: `Read ${channel}/token.txt and post the token once in your channel. Then wait for calls.` })),
				swarm("add", { role: "narrator", ...TEAM }),
				swarm("add", { role: "monitor", ...TEAM, brief: "Check every 20 seconds. A worker with work outstanding that has posted nothing for 40 seconds is stalled." }),
			] },
			WAIT,
			{ when: [new RegExp(s.tokens!.north), new RegExp(s.tokens!.south)], calls: [post("@#north channel roll-call: answer in north", "north")] },
			WAIT,
			{ when: [/called through the channel/], calls: [post("@dock docks roll-call: answer in your own channel")] },
			WAIT,
			{ when: [/dock-1 present for the docks/, /dock-2 present for the docks/], calls: [post(`@dock-2 run the latch on ${S3_GATE} in the background, stay silent, and report when it ends`)] },
			WAIT,
			{ when: [/monitor[\s\S]*has been silent/], calls: [call("write", { path: join(p.repo, S3_GATE), content: "open\n" }), post("@narrator user feedback: Put the gate status first in the headline.")] },
			WAIT,
			{ when: [/latch ended/], calls: [bash(`for i in $(seq 40); do grep -q feedback_ack "${p.swarm}/view.json" && break; sleep 0.5; done; grep -o '"feedback_ack".*' "${p.swarm}/view.json"`)] },
			{ calls: [swarm("channel", { op: "unsubscribe", channel: "south", name: "dock-2" })] },
			{ calls: [swarm("channel", { op: "archive", channel: "south" })] },
			{ calls: [swarm("finish", { summary: "The drill is complete." })] },
			{ text: "The drill is complete." },
		]),
		"dock-1": dock(1, "north", s.tokens!.north, []),
		"dock-2": dock(2, "south", s.tokens!.south, [
			{ when: [/run the latch/], calls: [bash(`python3 latch.py ${S3_GATE} 300 &`)] },
			{ text: "Waiting for the latch." },
			{ when: [/gate: open/], calls: [post("@coordinator [done] latch ended: open", "south")] },
			{ text: "Reported." },
		]),
		narrator: (_heard, last) => {
			for (const m of last.matchAll(/(?:^|\s)#(\d+) [\w-]+/g)) head = Math.max(head, Number(m[1]));
			const feedback = /#(\d+) coordinator[^\n]*\n\s*@narrator user feedback/.exec(last);
			if (feedback) feedbackSeq = Number(feedback[1]);
			if (/^\s*\S*(?:Successfully wrote|Wrote)/m.test(last)) return { text: "The overview is current." };
			return { calls: [call("write", { path: join(p.swarm, "view.json"), content: JSON.stringify({
				as_of_seq: head, headline: feedbackSeq ? "Gate open; docks reporting" : "The docks are checking in", running_summary: "Two docks, one gate.",
				threads: [{ id: "docks", title: "Docks", goal: "Finish the drill", now: "", workstreams: ["north", "south"] }],
				workstreams: [{ id: "north", title: "North dock", owners: ["dock-1"], state: "active" }, { id: "south", title: "South dock", owners: ["dock-2"], state: "active" }],
				...(feedbackSeq ? { feedback_ack: { through_seq: feedbackSeq, text: "The gate status now comes first." } } : {}),
			}) })] };
		},
		monitor: (heard, last) => {
			if (flagged) return { text: "All quiet." };
			if (/run the latch/.test(heard)) {
				flagged = true;
				return { calls: [post("@coordinator dock-2 has been silent since it was given the latch; its background job is still running.")] };
			}
			if (/"messages"/.test(last)) return { calls: [bash("sleep 3 &")] };
			if (/sleep/i.test(last) && !/completed|finished|exited/i.test(last)) return { text: "Timer set." };
			return { calls: [call("read_board", {})] };
		},
	};
}

/** A verdict with real quotes. It scores the review by whether the packet still shows one. */
function judgeReply(packet: string): Call {
	const id = SCENARIO_IDS.find(s => packet.includes(s === "S1" ? "Finish the depot toolkit" : s === "S2" ? "annual ferry report" : "short drill of the swarm"))!;
	const lines = packet.slice(packet.indexOf("# Message board")).split("\n").map(l => l.trim()).filter(l => l.length > 30 && l.length < 200);
	const evidence = [{ ref: "board", quote: lines[0]! }];
	const reviewed = /Blockers? in /.test(packet);
	return call("yield", { data: {
		scenario: id,
		axes: AXES_OF[id].map(axis => ({ id: axis, score: axis === "review_rigor" && !reviewed ? 1 : 5, rationale: "Scripted verdict.", evidence })),
		critical_failures: [], summary: "Scripted verdict.",
	} });
}

const SELF_RE = /You are `([\w-]+)`, a member of a swarm/g;
const BILLING_LINE = "x-anthropic-billing-header";
const CHARS_PER_TOKEN = 4;

export class ScriptedAnthropic {
	/** Things the script could not do; each one fails the loopback run. */
	readonly problems: string[] = [];
	#brains: Record<string, Brain> = {};
	#judging = false;
	readonly #heard = new Map<string, string>();
	/** Request prefixes already "cached", per model. */
	readonly #cached = new Map<string, string[]>();
	#requests = 0;

	begin(s: Scenario, places: Places): void {
		this.#judging = false;
		this.#heard.clear();
		this.#brains = s.id === "S1" ? s1Script(places) : s.id === "S2" ? s2Script(places) : s3Script(s, places);
	}

	beginJudge(): void {
		this.#judging = true;
	}

	async answer(init: RequestInit): Promise<Response> {
		const body = record(JSON.parse(await new Response(init.body).text())) ?? {};
		const model = str(body.model);
		const messages = list(body.messages).map(record);
		const texts = messages.map(m => blockText(m?.content));
		const last = texts.at(-1) ?? "";
		const tools = list(body.tools).map(t => str(record(t)?.name));
		const usage = this.#usage(model, body);
		if (!tools.length) return stream(model, usage, { text: "I read the material, wrote my piece to the plan and checked it. The tie rule was the one thing that needed care." }, tools);
		if (this.#judging) {
			if (!texts.some(t => t.includes("END OF PACKET"))) this.problems.push("the judge did not receive the whole packet");
			return stream(model, usage, { calls: [judgeReply(texts.join("\n"))] }, tools);
		}
		const everything = [...list(body.system).map(b => str(record(b)?.text)), ...texts].join("\n");
		const self = [...everything.matchAll(SELF_RE)].at(-1)?.[1] ?? "coordinator";
		const brain = this.#brains[self];
		if (!brain) {
			this.problems.push(`no script for ${self}`);
			return stream(model, usage, { text: "I have no script." }, tools);
		}
		const heard = `${this.#heard.get(self) ?? ""}\n${last}`;
		const reply = brain(heard, last);
		this.#heard.set(self, reply.calls ? "" : heard);
		for (const c of reply.calls ?? []) if (!wireName(c.name, tools)) this.problems.push(`${self} was not offered ${c.name}`);
		return stream(model, usage, reply, tools);
	}

	#usage(model: string, body: Record<string, unknown>): Record<string, unknown> {
		const text = JSON.stringify([body.tools, list(body.system).filter(b => !str(record(b)?.text).startsWith(BILLING_LINE)), body.messages], (k, v: unknown) => (k === "cache_control" ? undefined : v));
		const seen = this.#cached.get(model) ?? [];
		let shared = 0;
		for (const s of seen) shared = Math.max(shared, commonPrefix(s, text));
		this.#cached.set(model, [...seen, text]);
		const read = Math.floor(shared / CHARS_PER_TOKEN);
		const written = Math.floor((text.length - shared) / CHARS_PER_TOKEN);
		return { input_tokens: 3, cache_read_input_tokens: read, cache_creation_input_tokens: written, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: written }, output_tokens: 1, request: ++this.#requests };
	}
}

function commonPrefix(a: string, b: string): number {
	let lo = 0;
	let hi = Math.min(a.length, b.length);
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (a.slice(lo, mid) === b.slice(lo, mid)) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

function blockText(content: unknown): string {
	if (typeof content === "string") return content;
	return list(content).map(b => {
		const block = record(b);
		return block?.type === "tool_result" ? contentText(block.content) : str(block?.text);
	}).join("\n");
}

/** With a subscription login omp prefixes its tool names on the wire. */
function wireName(name: string, offered: readonly string[]): string | undefined {
	return offered.find(t => t === name || t === `_${name}`);
}

function stream(model: string, usage: Record<string, unknown>, reply: Reply, tools: readonly string[]): Response {
	const { request, ...counts } = usage;
	const events: Record<string, unknown>[] = [{ type: "message_start", message: { id: `msg_${request}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: counts } }];
	const blocks = [
		...(reply.text ? [{ start: { type: "text", text: "" }, delta: { type: "text_delta", text: reply.text } }] : []),
		...(reply.calls ?? []).map((c, i) => ({
			start: { type: "tool_use", id: `toolu_${request}_${i}`, name: wireName(c.name, tools) ?? c.name, input: {} },
			delta: { type: "input_json_delta", partial_json: JSON.stringify(c.args) },
		})),
	];
	for (const [index, b] of blocks.entries()) events.push({ type: "content_block_start", index, content_block: b.start }, { type: "content_block_delta", index, delta: b.delta }, { type: "content_block_stop", index });
	events.push({ type: "message_delta", delta: { stop_reason: reply.calls?.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 40 } }, { type: "message_stop" });
	return new Response(events.map(e => `event: ${str(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
