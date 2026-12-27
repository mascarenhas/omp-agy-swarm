// The progress reel: screenshots and written updates in the order they were posted. The card and
// the lightbox show the same frame. A new frame takes over only when the newest one is showing.

import { button, clock, h } from "./dom.js";
import { markdown, memberLink, seqLink } from "./markdown.js";
import { BASE } from "./store.js";

const frameUrl = f => `${BASE}/api/frame?${new URLSearchParams({ path: f.path, v: f.seq })}`;

class Stage {
	#key = "";
	#id;

	constructor(reel, { expanded }) {
		this.reel = reel;
		this.expanded = expanded;
		this.pane = h("div", { class: "reel-pane", tabindex: "0" });
		this.caption = h("p", { class: "reel-caption" });
		this.meta = h("p", { class: "reel-meta" });
		this.prev = button("Previous", () => reel.step(-1), { class: "reel-prev" });
		this.next = button("Next", () => reel.step(1), { class: "reel-next" });
		this.strip = h("div", { class: "reel-strip", role: "group", "aria-label": "Updates" });
		this.position = h("span", { class: "reel-position" });
		const big = expanded ? button("Close", () => reel.close()) : button("Expand", () => reel.open(), { class: "reel-expand" });
		this.el = h("figure", { class: `reel${expanded ? " reel-big" : ""}` }, h("figcaption", null, this.caption, this.meta), this.pane, this.strip, h("div", { class: "reel-controls" }, this.prev, this.next, this.position, big));
		this.el.addEventListener("keydown", e => {
			const to = { ArrowLeft: reel.index - 1, ArrowRight: reel.index + 1, Home: 0, End: reel.frames.length - 1 }[e.key];
			if (to === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
			e.preventDefault();
			reel.go(to);
		});
		this.#swipe();
	}

	/** One finger, mostly sideways. A zoomed screenshot keeps the gesture for panning. */
	#swipe() {
		let from;
		this.pane.addEventListener("touchstart", e => {
			from = e.touches.length === 1 && !this.pane.classList.contains("actual") && !e.target.closest("pre, .table") ? e.touches[0] : undefined;
		}, { passive: true });
		this.pane.addEventListener("touchend", e => {
			const to = e.changedTouches[0];
			const dx = from ? to.clientX - from.clientX : 0;
			if (Math.abs(dx) > 48 && Math.abs(dx) > 2 * Math.abs(to.clientY - from.clientY)) this.reel.step(dx < 0 ? 1 : -1);
			from = undefined;
		}, { passive: true });
	}

	show(frames, index) {
		const f = frames[index];
		const key = JSON.stringify(f);
		if (key !== this.#key) {
			this.#key = key;
			// An edited frame keeps the reader's place; a different one starts at the top.
			const top = this.#id === f.id ? this.pane.scrollTop : 0;
			this.#id = f.id;
			this.pane.dataset.kind = f.kind;
			this.pane.replaceChildren(f.kind === "image" ? this.#image(f) : markdown(f.markdown, this.reel.context()));
			this.pane.scrollTop = top;
			this.caption.textContent = f.caption || (f.kind === "image" ? "Screenshot" : "Update");
			this.meta.replaceChildren(...[f.agent && memberLink(f.agent), f.seq > 0 && seqLink(f.seq), clock(f.ts)].filter(Boolean));
		}
		const ids = frames.map(x => `${x.id}\0${x.caption}`).join("\n");
		if (this.ids !== ids) {
			this.ids = ids;
			this.strip.replaceChildren(...frames.map((x, i) => button("", () => this.reel.go(i), { class: `tick ${x.kind}`, "aria-label": `${i + 1}. ${x.caption || "Screenshot"}`, title: x.caption })));
		}
		[...this.strip.children].forEach((t, i) => (i === index ? t.setAttribute("aria-current", "true") : t.removeAttribute("aria-current")));
		const single = frames.length < 2;
		this.prev.hidden = this.next.hidden = this.strip.hidden = this.position.hidden = single;
		this.prev.disabled = index === 0;
		this.next.disabled = index === frames.length - 1;
		this.position.textContent = `${index + 1} of ${frames.length}`;
	}

	#image(f) {
		const img = h("img", { src: frameUrl(f), alt: f.caption || `Screenshot from #${f.seq}`, decoding: "async" });
		img.addEventListener("error", () => img.replaceWith(h("p", { class: "missing" }, "This screenshot can't be shown. The file was moved, removed, or is over 8 MB.")));
		if (this.expanded) img.addEventListener("click", () => this.pane.classList.toggle("actual"));
		else img.addEventListener("click", () => this.reel.open());
		return img;
	}
}

export class Reel {
	frames = [];
	index = 0;

	constructor(context) {
		this.context = context;
		this.card = new Stage(this, { expanded: false });
		this.big = new Stage(this, { expanded: true });
		this.dialog = h("dialog", { class: "lightbox", "aria-label": "Progress" }, this.big.el);
		this.dialog.addEventListener("click", e => {
			if (e.target === this.dialog) this.close();
		});
		document.body.append(this.dialog);
	}

	get el() {
		return this.card.el;
	}

	update(frames) {
		const shown = this.frames[this.index];
		const onLatest = !shown || this.index === this.frames.length - 1;
		this.frames = frames;
		if (!frames.length) {
			this.index = 0;
			return this.close();
		}
		const same = shown ? frames.findIndex(f => f.id === shown.id) : -1;
		if (onLatest) this.index = frames.length - 1;
		else if (same >= 0) this.index = same;
		// The shown frame rolled off the reel: the nearest later one is the closest to it.
		else this.index = Math.max(0, frames.findIndex(f => f.seq >= shown.seq));
		this.#draw();
	}

	go(index) {
		this.index = Math.max(0, Math.min(this.frames.length - 1, index));
		this.big.pane.classList.remove("actual");
		this.#draw();
	}

	step(by) {
		this.go(this.index + by);
	}

	open() {
		this.dialog.showModal();
		this.big.pane.focus();
		this.#draw();
	}

	close() {
		if (this.dialog.open) this.dialog.close();
	}

	#draw() {
		this.card.show(this.frames, this.index);
		if (this.dialog.open) this.big.show(this.frames, this.index);
	}
}
