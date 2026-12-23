// The roster. Only rows whose member changed are redrawn.

import { avatar, condition, isWatcher } from "./capy.js";
import { ago, h, money, num, plural, section } from "./dom.js";

// Keyed by role, except where members of several roles share a group.
const GROUPS = [
	["coordinator", "Coordinator"],
	["lead", "Leads"],
	["worker", "Workers"],
	["reviewer", "Reviewers"],
	["watcher", "Narrator and monitor"],
	["gone", "Removed"],
];

const groupOf = m => (m.killed ? "gone" : isWatcher(m.role) ? "watcher" : m.role);

function place(m) {
	const w = m.workspace;
	if (w.mode === "inherit") return "Shares the main working copy";
	const branch = w.branch ? `branch ${w.branch}` : w.mode === "branch" ? "own branch" : "own worktree";
	return w.state && w.state !== "active" ? `${branch}, ${w.state}` : branch;
}

export class Members {
	#rows = new Map();
	#groups = new Map();

	constructor(root, store) {
		this.store = store;
		this.toggle = h("input", { type: "checkbox", onchange: () => this.#sections() });
		this.toggleText = h("span");
		this.toggleLabel = h("label", { class: "check", hidden: true }, this.toggle, this.toggleText);
		this.total = h("p", { class: "total" });
		root.append(h("div", { class: "page" }, h("div", { class: "page-head" }, h("h2", null, "Members"), this.total, this.toggleLabel), GROUPS.map(([key, title]) => {
			const list = h("ul", { class: "roster" });
			const el = h("section", { class: `group ${key}`, hidden: true }, h("h3", null, title), list);
			this.#groups.set(key, { el, list });
			return el;
		})));
		store.on("state", d => this.#update(d));
		store.on("overview", () => this.#update({ changed: [...this.#rows.keys()], full: false }));
		store.on("restart", () => this.#clear());
	}

	#clear() {
		for (const { el } of this.#rows.values()) el.remove();
		this.#rows.clear();
	}

	#update({ changed, full }) {
		if (!this.store.state) return; // The overview can land before the roster.
		if (full) for (const name of this.#rows.keys()) if (!this.store.members.has(name)) this.#remove(name);
		for (const name of changed) {
			const m = this.store.members.get(name);
			if (!m) continue;
			const group = groupOf(m);
			let row = this.#rows.get(name);
			if (!row) {
				row = { el: h("li", { class: "person" }) };
				this.#rows.set(name, row);
			}
			if (row.group !== group) {
				row.group = group;
				row.order = m.briefSeq;
				const { list } = this.#groups.get(group);
				const next = [...list.children].find(li => this.#rows.get(li.dataset.name).order > row.order);
				row.el.dataset.name = name;
				list.insertBefore(row.el, next ?? null);
			}
			const blocked = this.store.blocked.has(name);
			section(row.el, [m, blocked], () => this.#person(m, blocked));
		}
		this.#sections();
		const { spend } = this.store.state;
		this.total.textContent = `${num(spend.tokens)} tokens, ${money(spend.cost)}${spend.ceiling ? ` of ${money(spend.ceiling)}` : ""}${spend.unknown ? " (some usage unknown)" : ""}`;
	}

	#remove(name) {
		this.#rows.get(name).el.remove();
		this.#rows.delete(name);
	}

	#sections() {
		for (const [key, { el, list }] of this.#groups) el.hidden = !list.firstChild || (key === "gone" && !this.toggle.checked);
		const gone = this.#groups.get("gone").list.childElementCount;
		this.toggleLabel.hidden = gone === 0;
		this.toggleText.textContent = `Show ${plural(gone, "removed member")}`;
	}

	#person(m, blocked) {
		const c = condition(m, blocked);
		const scouts = m.scoutTokens || m.scoutCost;
		const helper = m.addedBy && m.addedBy !== "coordinator" && m.role !== "coordinator";
		return [
			avatar(m.name, m.role, c.key),
			h(
				"div",
				{ class: "who" },
				h("button", { type: "button", class: "member open", "data-member": m.name, "data-focus": "open" }, m.name),
				h("p", null, h("span", { class: `state ${c.key}` }, c.text), m.activity && !m.killed && [" · ", h("span", { class: "activity" }, m.activity)]),
				(m.task || helper) && h("p", { class: "task" }, m.task, helper && ` (added by ${m.addedBy})`),
				m.failure && h("p", { class: "fault" }, m.failure.text),
			),
			h("dl", null, h("dt", null, "Model"), h("dd", null, m.model || "unknown", m.effort && h("small", null, m.effort)), h("dt", null, "Works in"), h("dd", null, place(m), m.channels.length > 0 && h("small", null, m.channels.includes("all") ? "every channel" : m.channels.map(ch => `#${ch}`).join(" ")))),
			h(
				"dl",
				{ class: "numbers" },
				h("dt", null, "Posts"),
				h("dd", null, h("button", { type: "button", class: "link", "data-author": m.name, "data-focus": "posts", "aria-label": `${plural(m.posts, "post")} by ${m.name}` }, num(m.posts)), m.unread > 0 && h("small", { class: "unread" }, `${num(m.unread)} unread`), m.lastPostTs && h("small", null, ago(m.lastPostTs))),
				h("dt", null, "Spend"),
				h("dd", null, money(m.cost + m.scoutCost), h("small", null, `${num(m.tokens + m.scoutTokens)} tokens`), scouts ? h("small", null, `scouts ${money(m.scoutCost)}`) : null),
			),
		];
	}
}
