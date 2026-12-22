// The Overview: what the swarm is for, what needs someone, and how each piece of work is going.

import { avatar, condition } from "./capy.js";
import { button, h, section } from "./dom.js";
import { inline, memberLink, seqLink } from "./markdown.js";
import { NarratorPage } from "./narrator.js";
import { Reel } from "./reel.js";

const KINDS = {
	decision: "Decision",
	failure: "Failure",
	review: "Review",
	stuck: "Stuck",
	quota: "Quota",
	error: "Error",
	fyi: "FYI",
	blocked: "Blocked",
	unaddressed: "Unaddressed",
	owed: "Unread",
	incomplete: "Incomplete",
	storage: "Storage",
	workspace_retained: "Workspace kept",
};
const WORK = { queued: "Queued", active: "In progress", blocked: "Blocked", review: "In review", done: "Done", failed: "Failed" };
const LINK_HOST = /(?:^|\.)(?:github\.com|docs\.google\.com)$/;

/**
 * Navigation a narrator may ask for. The server filters the ones in view.json, but view.html asks
 * the page directly, so the same rules are applied in full here.
 */
export function actionControl(a, props) {
	if (a.type === "board_post") return Number.isSafeInteger(a.target) && a.target >= 1 ? h("a", { ...props, href: `#/board/${a.target}`, "data-jump": a.target }, a.label) : null;
	if (typeof a.target !== "string") return null;
	if (a.type === "open_conv") return h("button", { ...props, type: "button", "data-member": a.target }, a.label);
	if (a.type === "file") return h("button", { ...props, type: "button", "data-file": a.target }, a.label);
	if (a.type === "url") {
		const url = URL.parse(a.target);
		if (url?.protocol === "https:" && !url.port && !url.username && !url.password && LINK_HOST.test(url.hostname)) return h("a", { ...props, href: url.href, target: "_blank", rel: "noopener noreferrer" }, a.label);
	}
	return null;
}

export class Overview {
	#store;

	constructor(root, store, nav) {
		this.#store = store;
		const ctx = () => ({ head: store.head, isMember: n => store.members.has(n), isChannel: n => store.state?.channels.some(c => c.name === n) ?? false });
		this.ctx = ctx;
		this.reel = new Reel(ctx);
		this.goal = h("div", { class: "goal" });
		this.problems = h("div", { class: "problems", hidden: true });
		this.attention = h("section", { class: "attention", "aria-labelledby": "attention-title", hidden: true });
		this.threads = h("section", { class: "threads", "aria-label": "Work", hidden: true });
		this.progress = h("section", { class: "progress", "aria-labelledby": "progress-title", hidden: true }, h("h2", { id: "progress-title" }, "Progress"), this.reel.el);
		this.notes = h("section", { class: "notes", hidden: true });
		this.empty = h("section", { class: "welcome", hidden: true });
		this.board = h("div", { class: "overview" }, this.goal, this.problems, this.attention, h("div", { class: "work-column" }, this.threads, this.notes), this.progress, this.empty);
		this.page = new NarratorPage(store, nav);
		this.pick = h("div", { class: "segmented", role: "group", "aria-label": "Overview style", hidden: true }, button("Board overview", () => this.#custom(false), { "aria-pressed": "true" }), button("Narrator's page", () => this.#custom(true), { "aria-pressed": "false" }));
		root.append(this.pick, this.board, this.page.el);
		store.on("overview", () => this.#draw());
		store.on("reel", () => {
			this.progress.hidden = !store.reel.length;
			this.reel.update(store.reel);
		});
		store.on("state", () => {
			const has = !!store.state.narratorPage;
			this.pick.hidden = !has;
			if (!has) this.#custom(false);
			this.page.refresh();
			this.#drawEmpty();
			if (this.active) this.#draw();
		});
		store.on("restart", () => {
			this.#custom(false);
			this.reel.update([]);
			for (const el of [this.goal, this.problems, this.attention, this.threads, this.notes]) section(el, null, () => null);
			this.progress.hidden = true;
		});
	}

	show() {
		this.active = true;
		this.#store.want("reel", true);
		this.#draw();
	}

	hide() {
		this.active = false;
		this.#store.want("reel", false);
	}

	#custom(on) {
		this.board.hidden = on;
		this.page.toggle(on);
		this.pick.children[0].setAttribute("aria-pressed", String(!on));
		this.pick.children[1].setAttribute("aria-pressed", String(on));
	}

	#drawEmpty() {
		const { members, head } = this.#store;
		const alone = members.size <= 1 && head === 0;
		this.board.classList.toggle("alone", alone);
		section(this.empty, alone, () => alone && [h("div", { class: "scene", "aria-hidden": "true" }), h("h2", null, "The spring is warm and empty"), h("p", null, "Ask the coordinator to add a worker. Each one gets a towel and a spot in the water, and its work shows up here.")]);
	}

	#draw() {
		const o = this.#store.overview;
		const { state, members } = this.#store;
		if (!o || !state) return;
		const ctx = this.ctx();
		section(this.goal, [o.goal, o.headline, o.summary, o.phase, state.stateLine], () => this.#goal(o, state, ctx));
		section(this.problems, o.errors, () =>
			[
				["plan", "plan.json"],
				["view", "view.json"],
				["html", "view.html"],
			]
				.filter(([k]) => o.errors[k])
				.map(([k, name]) => h("p", null, `${name} couldn't be read (${o.errors[k].replace(/_/g, " ")}). Showing the last version that worked.`)),
		);
		section(this.attention, o.attention, () => o.attention.length > 0 && [h("h2", { id: "attention-title" }, "Needs attention"), h("ul", null, o.attention.map(a => this.#ask(a, ctx)))]);
		const live = o.threads.flatMap(t => t.rows.flatMap(r => r.owners.map(n => condition(members.get(n), this.#store.blocked.has(n)))));
		section(this.threads, [o.threads, o.now, live], () => o.threads.map(t => this.#thread(t, o.now, ctx)));
		section(this.notes, [o.milestones, o.risks, o.feedbackAck], () => [
			o.milestones.length > 0 && this.#noteList("Milestones", o.milestones, ctx),
			o.risks.length > 0 && this.#noteList("Risks", o.risks, ctx),
			o.feedbackAck && h("p", { class: "ack" }, "Narrator: ", inline(o.feedbackAck.text, ctx)),
		]);
		this.#drawEmpty();
	}

	#goal(o, state, ctx) {
		return [
			h("h2", { class: "goal-title" }, o.goal.title || "No goal written yet"),
			o.goal.line && h("p", { class: "goal-line" }, inline(o.goal.line, ctx)),
			(o.headline || o.summary) && h("p", { class: "headline" }, inline([o.headline, o.summary].filter(Boolean).join(" "), ctx)),
			h(
				"p",
				{ class: "tally" },
				o.phase && h("span", { class: "phase" }, o.phase.label, o.phase.total > 0 && ` (${o.phase.index} of ${o.phase.total})`),
				h("span", null, state.stateLine),
			),
		];
	}

	#ask(a, ctx) {
		const actions = a.actions.length ? a.actions : [...(a.seq ? [{ type: "board_post", target: a.seq, label: `Post #${a.seq}` }] : []), ...(a.member && this.#store.members.has(a.member) ? [{ type: "open_conv", target: a.member, label: `Open ${a.member}` }] : [])];
		return h(
			"li",
			{ class: `ask ${a.severity}`, "data-kind": a.kind },
			h("span", { class: "kind" }, KINDS[a.kind] ?? a.kind.replace(/_/g, " ")),
			h("div", null, h("strong", null, inline(a.title, ctx)), a.seqs && h("details", null, h("summary", null, "Which ones"), h("p", { class: "seqs" }, a.seqs.map(n => [seqLink(n), " "]))), a.line && h("p", null, inline(a.line, ctx)), a.detail && h("details", null, h("summary", null, "Why"), h("p", null, inline(a.detail, ctx)))),
			h("div", { class: "actions" }, actions.map(x => actionControl(x, { "data-focus": `${a.id}:${x.type}:${x.target}` }))),
		);
	}

	#thread(t, now, ctx) {
		return h(
			"article",
			{ class: "thread" },
			h("h3", null, t.title),
			(t.goal || t.now) && h("p", { class: "thread-goal" }, inline(t.now || t.goal, ctx)),
			h("ul", null, t.rows.map(r => this.#row(t, r, now, ctx))),
		);
	}

	#row(t, r, now, ctx) {
		const { members, blocked } = this.#store;
		const lead = r.owners[0];
		const member = members.get(lead);
		const cond = lead ? condition(member, blocked.has(lead)) : { key: "gone", text: "Unassigned" };
		const progress = r.progress && h("progress", { max: r.progress.total, value: r.progress.done, "aria-label": `${r.progress.done} of ${r.progress.total} done` });
		const note = r.note || r.result;
		return h(
			"li",
			{ class: "work" },
			lead ? avatar(lead, member?.role, cond.key) : h("span", { class: "avatar vacant", "aria-hidden": "true" }),
			h(
				"div",
				{ class: "work-text" },
				h("strong", null, inline(r.title || "Untitled work", ctx)),
				h("p", { class: "work-who" }, r.owners.map((n, i) => [i > 0 && ", ", members.has(n) ? h("button", { type: "button", class: "member", "data-member": n, "data-focus": `${t.id}:${r.id}:${n}` }, n) : n]), r.owners.length > 0 && " · ", h("span", { class: `state ${cond.key}` }, now[lead] || cond.text)),
				note && h("p", { class: "work-note" }, inline(note, ctx), " ", r.resultSeq > 0 && seqLink(r.resultSeq)),
			),
			h("div", { class: "work-side" }, r.workState && h("span", { class: `badge ${r.workState}` }, WORK[r.workState]), progress, r.progress && h("small", null, `${r.progress.done}/${r.progress.total}`), r.actions.map(a => actionControl(a, { "data-focus": `${t.id}:${r.id}:${a.type}:${a.target}` }))),
		);
	}

	#noteList(title, notes, ctx) {
		return h("div", null, h("h2", null, title), h("ul", null, notes.map(n => h("li", null, inline(n.text, ctx), " ", n.seq > 0 && seqLink(n.seq), n.member && this.#store.members.has(n.member) && [" ", memberLink(n.member)]))));
	}
}

export const attentionCount = o => (o ? o.attention.filter(a => a.severity === "high" && a.kind !== "fyi").length : 0);
