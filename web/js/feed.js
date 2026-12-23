// The Board. A window of posts slides over the log: it opens on the latest page, grows in either
// direction, and drops its far end past CAP. New posts are appended; nothing already on the page
// is rebuilt.

import { avatar, isWatcher } from "./capy.js";
import { add, atBottom, button, clock, dayOf, h, holdStill, num, plural } from "./dom.js";
import { markdown, memberLink, seqLink } from "./markdown.js";
import { StaleBoard } from "./store.js";

const PAGE = 100;
const CAP = 600;
const EDGE = 600;
/** Further behind than this, following jumps to the latest page instead of walking there. */
const SKIP = 2 * PAGE;
const LONG_CHARS = 1800;
const LONG_LINES = 26;
const NO_FILTERS = { channel: "", author: "", mention: "", q: "", controls: true };

const isLong = text => text.length > LONG_CHARS || text.split("\n", LONG_LINES + 1).length > LONG_LINES;

function systemText(m) {
	const c = m.control;
	const who = (c.members ?? []).join(", ");
	switch (c.op) {
		case "create":
			return `${m.agent} opened #${c.channel}${c.topic ? `: ${c.topic}` : ""}${who ? ` with ${who}` : ""}`;
		case "archive":
			return `${m.agent} archived #${c.channel}`;
		case "subscribe":
			return `${m.agent} added ${who} to #${c.channel}`;
		default:
			return `${m.agent} removed ${who} from #${c.channel}`;
	}
}

export class Feed {
	#store;
	#nav;
	#filters = { ...NO_FILTERS };
	/** seq → {el, day}, in feed order. */
	#posts = new Map();
	#seqs = [];
	#page = { moreBefore: false, moreAfter: false, nextBefore: 0, nextAfter: 0 };
	#run = 0;
	#busy = { older: false, newer: false };
	/** The window reaches the newest post, so arrivals are appended to it. */
	#live = false;
	#following = true;
	#unseen = 0;
	#leftAt = 0;
	#active = false;
	#loaded = false;
	/** The post to centre on, kept while the roster is still on its way. */
	#around;
	#scroll = 0;
	#frame = 0;
	seenHead = 0;

	constructor(root, store, nav) {
		this.#store = store;
		this.#nav = nav;
		this.list = h("div", { class: "posts" });
		this.older = button("Load older posts", () => this.#older(), { class: "edge", hidden: true });
		this.start = h("p", { class: "edge-note", hidden: true }, "This is where the board begins.");
		this.newer = button("Load newer posts", () => this.#newer(), { class: "edge", hidden: true });
		this.note = h("div", { class: "empty", hidden: true });
		this.divider = h("div", { class: "cursor-line", role: "separator" }, h("span", null, "The coordinator hasn't read past here"));
		this.scroller = h("div", { class: "feed-scroll", tabindex: "0", "aria-label": "Posts" }, h("div", { class: "feed-column" }, this.older, this.start, this.list, this.newer, this.note));
		this.pill = button("", () => this.latest(), { class: "pill", hidden: true });
		this.channels = h("div", { class: "channels", role: "group", "aria-label": "Channels" });
		root.append(this.channels, h("div", { class: "feed" }, this.#buildFilters(), h("div", { class: "feed-frame" }, this.scroller, this.pill)));
		this.scroller.addEventListener("scroll", () => {
			this.#frame ||= requestAnimationFrame(() => {
				this.#frame = 0;
				if (this.#active) this.#scrolled();
			});
		}, { passive: true });
		store.on("head", () => this.#arrivals());
		store.on("state", d => this.#roster(d));
		store.on("restart", () => {
			this.#filters = { ...NO_FILTERS };
			this.#syncFilters();
			this.#loaded = false;
			this.seenHead = 0;
			if (this.#active) this.#open();
		});
	}

	// --- Filters -----------------------------------------------------------------------------

	#buildFilters() {
		const pick = (key, label) => h("select", { "aria-label": label, onchange: e => this.filter({ [key]: e.target.value }) });
		this.author = pick("author", "Author");
		this.mention = pick("mention", "Addressed to");
		this.channelPick = pick("channel", "Channel");
		this.channelPick.classList.add("channel-pick");
		let timer;
		this.search = h("input", {
			type: "search",
			placeholder: "Search posts",
			"aria-label": "Search posts",
			maxlength: "200",
			oninput: () => {
				clearTimeout(timer);
				timer = setTimeout(() => this.filter({ q: this.search.value.trim() }), 250);
			},
		});
		this.events = h("input", { type: "checkbox", checked: true, onchange: () => this.filter({ controls: this.events.checked }) });
		this.clear = button("Clear filters", () => this.filter(NO_FILTERS), { class: "quiet", hidden: true });
		this.more = button("Filters", () => {
			const open = this.filters.classList.toggle("open");
			this.more.setAttribute("aria-expanded", String(open));
		}, { class: "more-filters", "aria-expanded": "false" });
		this.filters = h("div", { class: "filters", role: "search" }, this.search, this.more, this.channelPick, this.author, this.mention, h("label", { class: "check" }, this.events, "Channel events"), this.clear);
		return this.filters;
	}

	get filtered() {
		return Object.keys(NO_FILTERS).some(k => this.#filters[k] !== NO_FILTERS[k]);
	}

	filter(change) {
		const next = { ...this.#filters, ...change };
		if (Object.keys(next).every(k => next[k] === this.#filters[k])) return;
		this.#filters = next;
		this.#syncFilters();
		if (this.#active) this.#open();
		else this.#loaded = false;
	}

	#syncFilters() {
		const f = this.#filters;
		if (this.search.value.trim() !== f.q) this.search.value = f.q;
		this.author.value = f.author;
		this.mention.value = f.mention;
		this.channelPick.value = f.channel;
		this.events.checked = f.controls;
		this.clear.hidden = !this.filtered;
		// The search box is always in view; the button speaks for the filters a phone folds away.
		const folded = ["channel", "author", "mention", "controls"].filter(k => f[k] !== NO_FILTERS[k]).length;
		this.more.textContent = folded ? `Filters (${folded})` : "Filters";
		for (const b of this.channels.children) b.setAttribute("aria-pressed", String(b.dataset.channel === f.channel));
	}

	#roster({ full, changed }) {
		const { members, state } = this.#store;
		const names = [...members.values()].map(m => `${m.name}${m.killed ? "\0" : ""}`).join("\n");
		if (this.names !== names) {
			this.names = names;
			const options = first => {
				const all = [...members.values()];
				const group = (label, list) => list.length > 0 && h("optgroup", { label }, list.map(m => h("option", { value: m.name }, m.name)));
				return [h("option", { value: "" }, first), group("In the swarm", all.filter(m => !m.killed)), group("Removed", all.filter(m => m.killed))].filter(Boolean);
			};
			this.author.replaceChildren(...options("Any author"));
			this.mention.replaceChildren(...options("To anyone"));
		}
		const channels = state.channels;
		const key = JSON.stringify(channels);
		if (this.channelKey !== key) {
			this.channelKey = key;
			const chan = (name, label, extra, archived) =>
				button([h("span", null, label), extra], () => this.filter({ channel: name }), { "data-channel": name, class: archived ? "archived" : undefined, title: archived ? `${label} (archived)` : undefined });
			const sorted = [...channels].sort((a, b) => a.archived - b.archived);
			this.channels.replaceChildren(
				chan("", "All channels"),
				...sorted.map(c => chan(c.name, `#${c.name}`, h("small", null, c.archived ? "archived" : num(c.posts)), c.archived)),
			);
			this.channelPick.replaceChildren(h("option", { value: "" }, "All channels"), ...sorted.map(c => h("option", { value: c.name }, `#${c.name}${c.archived ? " (archived)" : ""}`)));
			this.channels.hidden = channels.length < 2;
			this.channelPick.hidden = channels.length < 2;
		}
		this.#syncFilters();
		if (this.cursor !== state.coordinatorCursor || full || changed.includes("coordinator")) {
			this.cursor = state.coordinatorCursor;
			this.#placeDivider();
		}
		if (this.#active && !this.#loaded) this.#open(this.#around);
	}

	// --- Loading -----------------------------------------------------------------------------

	show(seq) {
		this.#active = true;
		if (seq) return this.jump(seq);
		if (!this.#loaded) return this.#open();
		if (this.#following) this.scroller.scrollTop = this.scroller.scrollHeight;
		else this.scroller.scrollTop = this.#scroll;
		this.#arrivals();
	}

	hide() {
		this.#active = false;
		this.#scroll = this.scroller.scrollTop;
	}

	#fetch(params) {
		const { controls, ...rest } = this.#filters;
		return this.#store.get("/api/messages", { limit: PAGE, ...rest, controls: controls ? "1" : "0", ...params });
	}

	/** Replaces the window with the latest page, or with one centred on `around`. */
	async #open(around) {
		const run = ++this.#run;
		this.#around = around;
		// Names, roles and channels decide how a post is drawn, and a drawn post is never redrawn.
		this.#loaded = this.#store.state !== undefined;
		if (!this.#loaded) return;
		this.#busy = { older: false, newer: false };
		this.scroller.setAttribute("aria-busy", "true");
		let page;
		try {
			page = await this.#fetch(around ? { around } : {});
		} catch (err) {
			if (run !== this.#run) return;
			this.scroller.removeAttribute("aria-busy");
			if (err instanceof StaleBoard) return;
			this.#loaded = false;
			this.#say("The posts didn't load.", button("Try again", () => this.#open(around)));
			return;
		}
		if (run !== this.#run) return;
		this.scroller.removeAttribute("aria-busy");
		this.#posts.clear();
		this.#seqs = [];
		this.list.replaceChildren();
		this.#page = page;
		this.#live = !page.moreAfter;
		this.#unseen = 0;
		this.#leftAt = this.#store.head;
		this.#insert(page.items, "end");
		this.#edges();
		if (around) {
			this.#following = false;
			this.#flash(page.anchor);
			if (page.anchor !== around) this.#nav.toast(`Post #${around} doesn't exist yet. This is the newest one.`);
		} else {
			this.#following = true;
			this.scroller.scrollTop = this.scroller.scrollHeight;
		}
		this.#scrolled();
		this.#arrivals();
	}

	async #older() {
		if (this.#busy.older || !this.#page.moreBefore) return;
		const run = this.#run;
		this.#busy.older = true;
		try {
			const page = await this.#fetch({ before: this.#page.nextBefore });
			if (run !== this.#run) return;
			holdStill(this.scroller, this.#firstVisible(), () => {
				this.#insert(page.items, "start");
				this.#page.moreBefore = page.moreBefore;
				this.#page.nextBefore = page.nextBefore;
				this.#trim("end");
				this.#edges();
			});
		} catch (err) {
			if (run === this.#run && !(err instanceof StaleBoard)) this.#nav.toast("Older posts didn't load. Scroll or press the button to try again.");
			return;
		} finally {
			if (run === this.#run) this.#busy.older = false;
		}
		this.#scrolled();
	}

	/** One page after the window: how it tails, and how a detached window walks forward. */
	async #newer() {
		if (this.#busy.newer) return;
		const run = this.#run;
		this.#busy.newer = true;
		try {
			const page = await this.#fetch({ after: this.#page.nextAfter });
			if (run !== this.#run) return;
			const wasLive = this.#live;
			const follow = this.#following && wasLive;
			this.#page.moreAfter = page.moreAfter;
			this.#page.nextAfter = page.nextAfter;
			const added = this.#insert(page.items, "end");
			if (!page.moreAfter) this.#live = true;
			if (wasLive && !follow) this.#unseen += added;
			if (follow) {
				this.#trim("start");
				this.#edges();
				this.scroller.scrollTop = this.scroller.scrollHeight;
			} else {
				holdStill(this.scroller, this.#firstVisible(), () => {
					// Reading near the top: keep what is on screen and let go of the live end.
					this.#trim(this.#nearerTop() ? "end" : "start");
					this.#edges();
				});
			}
		} catch {
			return; // The next tick, or the next scroll, asks again.
		} finally {
			if (run === this.#run) this.#busy.newer = false;
		}
		this.#pill();
		this.#arrivals();
	}

	#arrivals() {
		if (!this.#active || !this.#loaded || this.scroller.hasAttribute("aria-busy")) return;
		const behind = this.#store.head - this.#page.nextAfter;
		if (this.#live && behind > 0) {
			if (behind <= SKIP) this.#newer();
			else if (this.#following) this.#open();
			else {
				this.#detach();
				this.#edges();
			}
		}
		this.#pill();
	}

	/** Lets go of the live end, remembering where the reader's unseen posts begin. */
	#detach() {
		this.#leftAt = this.#page.nextAfter - this.#unseen;
		this.#unseen = 0;
		this.#live = false;
		this.#page.moreAfter = true;
	}

	/** Drops posts past CAP from one end; that end can be loaded again. */
	#trim(end) {
		const extra = this.#seqs.length - CAP;
		if (extra <= 0) return;
		const gone = end === "start" ? this.#seqs.splice(0, extra) : this.#seqs.splice(-extra);
		for (const seq of gone) {
			this.#posts.get(seq).el.remove();
			this.#posts.delete(seq);
		}
		if (end === "start") {
			this.#page.moreBefore = true;
			this.#page.nextBefore = this.#seqs[0];
			this.#markDay(0);
		} else {
			if (this.#live) this.#detach();
			this.#page.nextAfter = this.#seqs.at(-1);
		}
		this.#placeDivider();
	}

	// --- Rendering ---------------------------------------------------------------------------

	#insert(items, end) {
		const fresh = items.filter(m => !this.#posts.has(m.seq));
		if (!fresh.length) return 0;
		const frag = new DocumentFragment();
		for (const m of fresh) {
			const el = this.#render(m);
			this.#posts.set(m.seq, { el, day: dayOf(m.ts) });
			frag.append(el);
		}
		const seqs = fresh.map(m => m.seq);
		if (end === "start") {
			this.list.prepend(frag);
			this.#seqs.unshift(...seqs);
			for (let i = 0; i <= seqs.length && i < this.#seqs.length; i++) this.#markDay(i);
		} else {
			const from = this.#seqs.length;
			this.list.append(frag);
			this.#seqs.push(...seqs);
			for (let i = from; i < this.#seqs.length; i++) this.#markDay(i);
		}
		this.#placeDivider();
		return fresh.length;
	}

	#render(m) {
		const store = this.#store;
		if (m.control) return h("article", { class: "post event", "data-seq": m.seq }, h("p", null, systemText(m), " ", clock(m.ts), " ", seqLink(m.seq)));
		// A post can arrive before the roster that lists the member or channel it introduces.
		const ctx = {
			head: Math.max(store.head, m.seq),
			isMember: n => store.members.has(n) || m.mentions.includes(n),
			isChannel: n => store.state.channels.some(c => c.name === n) || (m.channelMentions?.includes(n) ?? false),
		};
		const role = store.members.get(m.agent)?.role ?? "worker";
		const to = m.all ? ["everyone"] : [...m.mentions.map(n => memberLink(n)), ...(m.channelMentions ?? []).map(c => `#${c}`)];
		const body = markdown(m.text, ctx);
		const long = isLong(m.text);
		if (long) body.classList.add("folded");
		const toggle = long
			? button("Show the whole post", () => {
					const folded = body.classList.toggle("folded");
					toggle.textContent = folded ? "Show the whole post" : "Show less";
					toggle.setAttribute("aria-expanded", String(!folded));
					if (folded && el.getBoundingClientRect().top < this.scroller.getBoundingClientRect().top) el.scrollIntoView({ block: "start" });
				}, { class: "quiet unfold", "aria-expanded": "false" })
			: null;
		const line = h("span", { class: "to" }, to.length ? "to " : role === "coordinator" || isWatcher(role) ? "" : "to nobody");
		to.forEach((t, i) => add(line, [i > 0 && ", ", t]));
		const el = h(
			"article",
			{ class: "post", "data-seq": m.seq, "data-author": m.agent },
			avatar(m.agent, role),
			h("header", null, memberLink(m.agent), line, m.channel !== "main" && h("span", { class: "tag" }, `#${m.channel}`), m.finish && h("span", { class: "badge done" }, "swarm finished"), h("span", { class: "when" }, clock(m.ts), seqLink(m.seq))),
			body,
			toggle,
		);
		return el;
	}

	#markDay(i) {
		const { el, day } = this.#posts.get(this.#seqs[i]);
		const shown = el.firstElementChild?.classList.contains("day") ? el.firstElementChild : undefined;
		const wanted = i === 0 || this.#posts.get(this.#seqs[i - 1]).day !== day;
		if (wanted && !shown) el.prepend(h("h2", { class: "day" }, day));
		else if (!wanted) shown?.remove();
	}

	/** Index of the first loaded seq above `seq`. */
	#indexAfter(seq) {
		let lo = 0;
		let hi = this.#seqs.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (this.#seqs[mid] > seq) hi = mid;
			else lo = mid + 1;
		}
		return lo;
	}

	#placeDivider() {
		const unread = this.#store.members.get("coordinator")?.unread ?? 0;
		const at = this.#indexAfter(this.cursor ?? 0);
		const next = at > 0 && unread > 0 ? this.#posts.get(this.#seqs[at])?.el : undefined;
		if (!next) this.divider.remove();
		else if (this.divider.nextSibling !== next) next.before(this.divider);
	}

	#edges() {
		const { moreBefore, moreAfter } = this.#page;
		this.older.hidden = !moreBefore;
		this.start.hidden = moreBefore || this.#seqs.length === 0;
		this.newer.hidden = !moreAfter;
		this.note.hidden = true;
		if (this.#seqs.length || moreBefore || moreAfter) return;
		if (this.filtered) this.#say("No posts match these filters.", button("Clear filters", () => this.filter(NO_FILTERS)));
		else this.#say("The water's still. Posts will appear here as soon as someone writes one.");
	}

	#say(...content) {
		this.note.replaceChildren(h("p", null, content[0]), ...content.slice(1));
		this.note.hidden = false;
	}

	#pill() {
		const away = !this.#following || !this.#live;
		const waiting = this.#live ? this.#unseen : this.filtered ? 0 : this.#store.head - this.#leftAt;
		this.pill.hidden = !away || (this.#live && !this.#seqs.length);
		this.pill.textContent = waiting > 0 ? plural(waiting, "new post") : this.#live ? "Follow latest" : "Back to live";
		this.pill.classList.toggle("fresh", waiting > 0);
		if (this.#following && this.#live && this.#active) this.seenHead = this.#store.head;
		this.#nav.badge("board", this.#active ? 0 : this.#store.head - this.seenHead);
	}

	// --- Scrolling and jumping ---------------------------------------------------------------

	#scrolled() {
		const s = this.scroller;
		this.#following = this.#live && atBottom(s);
		if (this.#following) this.#unseen = 0;
		this.#pill();
		if (s.scrollTop < EDGE) this.#older();
		if (!this.#live && s.scrollHeight - s.scrollTop - s.clientHeight < EDGE) this.#newer();
	}

	#nearerTop() {
		const s = this.scroller;
		return s.scrollTop < s.scrollHeight - s.scrollTop - s.clientHeight;
	}

	#firstVisible() {
		const top = this.scroller.getBoundingClientRect().top;
		let lo = 0;
		let hi = this.#seqs.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (this.#posts.get(this.#seqs[mid]).el.getBoundingClientRect().bottom > top) hi = mid;
			else lo = mid + 1;
		}
		return this.#posts.get(this.#seqs[lo])?.el;
	}

	latest() {
		if (!this.#live) return this.#open();
		this.scroller.scrollTop = this.scroller.scrollHeight;
		this.#scrolled();
	}

	/** Shows post `seq`, loading its neighbourhood when it is not in the window. */
	jump(seq) {
		if (this.#posts.has(seq) && this.#loaded) {
			this.#flash(seq);
			return this.#scrolled();
		}
		this.#filters = { ...NO_FILTERS };
		this.#syncFilters();
		return this.#open(seq);
	}

	#flash(seq) {
		const el = this.#posts.get(seq)?.el;
		if (!el) return;
		el.scrollIntoView({ block: "center" });
		el.classList.remove("flash");
		void el.offsetWidth;
		el.classList.add("flash");
	}
}
