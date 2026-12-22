// The files behind the board. Nothing here is requested until this tab is opened.

import { button, h, holdStill, num, plural } from "./dom.js";
import { StaleBoard } from "./store.js";

const PAGE = 100;
const KINDS = [
	["board", "board.jsonl"],
	["members", "members.json"],
	["view", "view.json"],
];

export class Raw {
	#store;
	#kind = "board";
	#run = 0;
	#first = 0;
	#last = 0;
	#loaded = false;

	constructor(root, store) {
		this.#store = store;
		this.picks = h("div", { class: "segmented", role: "group", "aria-label": "File" }, KINDS.map(([kind, name]) => button(name, () => this.#open(kind), { "data-kind": kind })));
		this.older = button("Load older lines", () => this.#older(), { class: "edge", hidden: true });
		this.newer = button("", () => this.#newer(), { class: "edge", hidden: true });
		this.text = h("div", { class: "raw-text" });
		this.scroller = h("div", { class: "raw-scroll", tabindex: "0", "aria-label": "File contents" }, this.older, this.text, this.newer);
		root.append(h("div", { class: "page raw" }, h("div", { class: "page-head" }, this.picks, button("Reload", () => this.#open(this.#kind), { class: "quiet" })), this.scroller));
		store.on("head", () => this.#behind());
		store.on("restart", () => {
			this.#loaded = false;
			if (this.active) this.#open(this.#kind);
		});
	}

	show() {
		this.active = true;
		if (!this.#loaded) this.#open(this.#kind);
		this.#behind();
	}

	hide() {
		this.active = false;
	}

	async #open(kind) {
		const run = ++this.#run;
		this.#kind = kind;
		this.#loaded = true;
		for (const b of this.picks.children) b.setAttribute("aria-pressed", String(b.dataset.kind === kind));
		this.older.hidden = this.newer.hidden = true;
		try {
			const body = await this.#store.get("/api/raw", kind === "board" ? { kind, limit: PAGE } : { kind });
			if (run !== this.#run) return;
			if (kind === "board") {
				this.#first = body.lines[0]?.seq ?? 1;
				this.#last = body.lines.at(-1)?.seq ?? 0;
				this.text.replaceChildren(...body.lines.map(l => this.#line(l)));
				this.older.hidden = !body.moreBefore;
				this.scroller.scrollTop = this.scroller.scrollHeight;
				this.#behind();
			} else {
				this.text.replaceChildren(body.error ? h("p", { class: "fault" }, `This file has a problem: ${body.error.replace(/_/g, " ")}.`) : "", body.text ? h("pre", null, body.text) : h("p", { class: "edge-note" }, "This file doesn't exist yet."));
				this.scroller.scrollTop = 0;
			}
		} catch (err) {
			if (run !== this.#run || err instanceof StaleBoard) return;
			this.text.replaceChildren(h("p", { class: "edge-note" }, "This didn't load. Press Reload to try again."));
		}
	}

	#line({ seq, line }) {
		return h("div", { class: "raw-line", "data-seq": seq }, h("a", { href: `#/board/${seq}`, "data-jump": seq }, String(seq)), h("code", null, line));
	}

	async #older() {
		const run = this.#run;
		const body = await this.#store.get("/api/raw", { kind: "board", limit: PAGE, before: this.#first }).catch(() => undefined);
		if (!body || run !== this.#run || body.lines.length === 0) return;
		holdStill(this.scroller, this.text.firstElementChild, () => {
			this.text.prepend(...body.lines.map(l => this.#line(l)));
			this.#first = body.lines[0].seq;
			this.older.hidden = !body.moreBefore;
		});
	}

	async #newer() {
		const run = this.#run;
		const body = await this.#store.get("/api/raw", { kind: "board", limit: PAGE, after: this.#last }).catch(() => undefined);
		if (!body || run !== this.#run) return;
		this.text.append(...body.lines.map(l => this.#line(l)));
		this.#last = body.lines.at(-1)?.seq ?? this.#last;
		this.#behind();
	}

	#behind() {
		if (!this.active || this.#kind !== "board") return;
		const n = this.#store.head - this.#last;
		this.newer.hidden = n <= 0;
		this.newer.textContent = `Load ${plural(Math.min(n, PAGE), "newer line")}${n > PAGE ? ` of ${num(n)}` : ""}`;
	}
}
