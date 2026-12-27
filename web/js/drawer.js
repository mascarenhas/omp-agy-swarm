// The side drawer: a member's transcript, or a file the narrator linked. Read-only.

import { avatar, condition } from "./capy.js";
import { atBottom, button, clock, h, holdStill, section } from "./dom.js";
import { markdown } from "./markdown.js";
import { BASE, HttpError, StaleBoard } from "./store.js";

const PAGE = 100;
const LABELS = { user: "Prompt", wake: "Board wake-up", assistant: "Reply", thinking: "Thinking", system: "System" };
const IMAGES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };

const firstLine = text => {
	const line = text.trimStart().split("\n", 1)[0];
	return line.length > 140 ? `${line.slice(0, 139)}…` : line;
};

export class Drawer {
	#store;
	#run = 0;
	#member;
	#cursor = {};
	#seenAt = 0;
	#busy = false;
	#again = false;
	#blob;

	constructor(store, context) {
		this.#store = store;
		this.context = context;
		this.head = h("div", { class: "drawer-title" });
		this.close = button("Close", () => this.dialog.close(), { class: "drawer-close" });
		this.older = button("Load older", () => this.#older(), { class: "edge", hidden: true });
		this.items = h("div", { class: "drawer-items" });
		this.body = h("div", { class: "drawer-body", tabindex: "0" }, this.older, this.items);
		this.dialog = h("dialog", { class: "drawer", "aria-label": "Details" }, h("header", null, this.head, this.close), this.body);
		this.dialog.addEventListener("click", e => {
			if (e.target === this.dialog) this.dialog.close();
		});
		this.dialog.addEventListener("close", () => this.#reset());
		document.body.append(this.dialog);
		store.on("state", ({ changed, full }) => {
			if (!this.#member || !(full || changed.includes(this.#member))) return;
			this.#title();
			const at = store.members.get(this.#member)?.lastEventAt;
			if (at !== this.#seenAt) this.#refresh();
		});
		store.on("restart", () => this.dialog.close());
	}

	#reset() {
		this.#run++;
		this.#member = undefined;
		this.#cursor = {};
		this.#busy = this.#again = false;
		this.items.replaceChildren();
		this.older.hidden = true;
		if (this.#blob) URL.revokeObjectURL(this.#blob);
		this.#blob = undefined;
	}

	#open(label) {
		this.#reset();
		this.dialog.setAttribute("aria-label", label);
		if (!this.dialog.open) this.dialog.showModal();
		this.items.replaceChildren(h("p", { class: "edge-note" }, "Loading…"));
		this.body.focus();
		return this.#run;
	}

	#say(text) {
		this.items.replaceChildren(h("p", { class: "edge-note" }, text));
	}

	// --- Transcript --------------------------------------------------------------------------

	async openMember(name) {
		this.#open(`${name}'s transcript`);
		this.#member = name;
		this.#title();
		await this.#refresh();
	}

	#title() {
		const m = this.#store.members.get(this.#member);
		const c = condition(m, this.#store.blocked.has(this.#member));
		section(this.head, [this.#member, m?.role, c, m?.model, m?.effort], () => [
			avatar(this.#member, m?.role, c.key),
			h("div", null, h("h2", null, this.#member), h("p", null, h("span", { class: `state ${c.key}` }, c.text), m?.model && ` · ${m.model}`, m?.effort && ` (${m.effort})`)),
			h("button", { type: "button", class: "quiet", "data-author": this.#member, "data-focus": "posts" }, "See posts"),
		]);
	}

	#get(params) {
		this.#seenAt = this.#store.members.get(this.#member)?.lastEventAt;
		return this.#store.get("/api/transcript", { member: this.#member, limit: PAGE, ...params });
	}

	/** First page, or the replacement when the branch the cursors belonged to is gone. */
	#replace(page) {
		this.items.replaceChildren(...page.items.map(it => this.#item(it)));
		if (!page.items.length) this.#say("Nothing has happened here yet.");
		this.#cursor = { first: page.first, last: page.last };
		this.older.hidden = !page.more_before;
		this.body.scrollTop = this.body.scrollHeight;
	}

	async #load(run) {
		try {
			const page = await this.#get({});
			if (run === this.#run) this.#replace(page);
		} catch (err) {
			if (run !== this.#run || err instanceof StaleBoard) return;
			this.#say(err instanceof HttpError && err.status === 404 ? "This member has no transcript." : "The transcript didn't load. Close this and open it again to retry.");
		}
	}

	async #older() {
		const run = this.#run;
		this.older.disabled = true;
		try {
			const { first } = this.#cursor;
			const page = await this.#get({ before: first });
			if (run !== this.#run || first !== this.#cursor.first) return; // A refresh replaced the branch meanwhile.
			if (page.cursor_reset) return this.#replace(page);
			holdStill(this.body, this.items.firstElementChild, () => {
				this.items.prepend(...page.items.map(it => this.#item(it)));
				this.#cursor.first = page.first ?? this.#cursor.first;
				this.older.hidden = !page.more_before;
			});
		} catch {
			// The button is still there to press again.
		} finally {
			this.older.disabled = false;
		}
	}

	/** Loads the first page or what followed the last one, one request at a time. */
	async #refresh() {
		if (this.#busy) {
			this.#again = true;
			return;
		}
		const run = this.#run;
		this.#busy = true;
		try {
			do {
				this.#again = false;
				if (!this.#cursor.last) {
					await this.#load(run);
					continue;
				}
				const { last } = this.#cursor;
				const page = await this.#get({ after: last });
				if (run !== this.#run) return;
				if (last !== this.#cursor.last) this.#again = true;
				else if (page.cursor_reset) this.#replace(page);
				else {
					const follow = atBottom(this.body);
					this.items.append(...page.items.map(it => this.#item(it)));
					this.#cursor.last = page.last ?? this.#cursor.last;
					if (follow) this.body.scrollTop = this.body.scrollHeight;
					if (page.more_after && page.items.length) this.#again = true;
				}
			} while (this.#again && run === this.#run);
		} catch {
			this.#seenAt = undefined; // Ask again at the member's next change.
		} finally {
			if (run === this.#run) this.#busy = false;
		}
	}

	#item(it) {
		const when = h("span", { class: "when" }, clock(it.ts));
		const props = { class: `step ${it.kind}${it.ok === false ? " bad" : ""}`, "data-id": it.id };
		if (it.kind === "assistant") return h("article", props, h("header", null, LABELS.assistant, when), markdown(it.text, this.context()));
		if (it.kind === "tool_call" || it.kind === "tool_result" || it.kind === "thinking") {
			const call = it.kind === "tool_call";
			const text = call && it.tool ? it.text.slice(it.tool.length).trimStart() : it.text;
			const label = call ? it.tool || "Tool" : it.kind === "thinking" ? LABELS.thinking : it.ok === false ? `${it.tool ?? "Tool"} failed` : `${it.tool ?? "Tool"} result`;
			return h("details", props, h("summary", null, h("b", null, label), h("span", { class: "peek" }, firstLine(text)), when), h("pre", { tabindex: "0" }, text));
		}
		return h("article", props, h("header", null, LABELS[it.kind] ?? it.kind, when), h("p", { class: "plain" }, it.text));
	}

	// --- Files -------------------------------------------------------------------------------

	async openFile(path) {
		const name = path.slice(path.lastIndexOf("/") + 1);
		const run = this.#open(name);
		section(this.head, path, () => h("div", null, h("h2", null, name), h("p", { class: "path" }, path)));
		try {
			const res = await fetch(`${BASE}/api/file?${new URLSearchParams({ path })}`);
			if (!res.ok) throw new HttpError(res.status);
			const type = IMAGES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];
			const blob = await res.blob();
			const text = type ? "" : await blob.text();
			if (run !== this.#run) return;
			if (type) {
				this.#blob = URL.createObjectURL(new Blob([blob], { type }));
				this.items.replaceChildren(h("img", { class: "file-image", src: this.#blob, alt: name }));
			} else if (/\.(?:md|markdown)$/i.test(name)) this.#document(text);
			else this.items.replaceChildren(h("pre", { class: "file" }, text));
			this.body.scrollTop = 0;
		} catch (err) {
			if (run !== this.#run) return;
			const status = err instanceof HttpError ? err.status : 0;
			this.#say(status === 413 ? "This file is too large to show here (over 512 KB)." : status === 404 ? "This file isn't available. It may have moved, or nothing on the Overview links to it any more." : "The file didn't load. Close this and open it again to retry.");
		}
	}

	#document(text) {
		const page = markdown(text, this.context());
		const source = h("pre", { class: "file", hidden: true }, text);
		const toggle = button("Show source", () => {
			page.hidden = !page.hidden;
			source.hidden = !source.hidden;
			toggle.textContent = source.hidden ? "Show source" : "Show formatted";
		}, { class: "quiet" });
		this.items.replaceChildren(toggle, page, source);
	}
}
