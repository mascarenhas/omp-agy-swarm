// Live state. The server only announces what changed; every resource is then fetched on its own,
// so streaming, polling and reconnecting share this one path. All revs belong to one epoch: a
// response from another epoch means the board was replaced, and everything starts over. Whatever
// was asked before that is dropped when it lands, even if its epoch was the right one then.

const POLL_MS = 2000;
const STREAM_RETRY_MS = 60_000;
const HIDE_GRACE_MS = 10_000;
const OFFLINE_AFTER = 2;

/** Where this board's API lives: the standalone viewer serves many boards, each under /s/<id>. */
export const BASE = /^\/s\/[0-9a-f]{12}(?=\/|$)/.exec(location.pathname)?.[0] ?? "";

export class HttpError extends Error {
	constructor(status) {
		super(`HTTP ${status}`);
		this.status = status;
	}
}

/** Thrown to callers whose answer belongs to a board that no longer exists. */
export class StaleBoard extends Error {}

export class Store extends EventTarget {
	epoch;
	head = 0;
	revs = {};
	state;
	members = new Map();
	overview;
	reel = [];
	edges = new Map();
	narrator;
	blocked = new Set();
	link = "connecting";
	#resources = new Map();
	#stream;
	/** undefined: not polling; a symbol: a request is out; a number: the next one is scheduled. */
	#poll;
	#retryStream = 0;
	#hide;
	#misses = 0;
	/** How often everything started over. */
	#restarts = 0;

	constructor() {
		super();
		const members = body => {
			if (body.full) this.members.clear();
			for (const m of body.members) this.members.set(m.name, m);
		};
		this.#define("state", "/api/state", true, body => {
			members(body);
			this.state = body;
			this.#tick(body);
			return { changed: body.members.map(m => m.name), full: body.full };
		});
		this.#define("overview", "/api/overview", false, body => {
			this.overview = body;
			this.blocked = new Set(body.attention.filter(a => a.kind === "blocked" && a.member).map(a => a.member));
		});
		this.#define("reel", "/api/reel", false, body => {
			this.reel = body.frames;
		});
		this.#define("graph", "/api/graph", true, body => {
			if (body.full) this.edges.clear();
			for (const e of body.edges) this.edges.set(`${e.from}\n${e.to}`, e);
		});
		this.#define("view", "/api/raw?kind=view", false, body => {
			this.narrator = body.view ?? {};
		});
		this.want("state", true);
		this.want("overview", true);
	}

	#define(name, path, delta, apply) {
		this.#resources.set(name, { name, path, delta, apply, wanted: false, busy: false, have: undefined });
	}

	on(name, fn) {
		this.addEventListener(name, e => fn(e.detail));
	}

	#emit(name, detail) {
		this.dispatchEvent(new CustomEvent(name, { detail }));
	}

	/** A view turns a resource on while it needs it. */
	want(name, wanted) {
		const r = this.#resources.get(name);
		r.wanted = wanted;
		if (wanted) this.#pump(r);
	}

	/** GET that rejects answers from another board. Throws HttpError, StaleBoard or TypeError. */
	async get(path, params = {}) {
		const url = new URL(BASE + path, location.origin);
		for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && v !== false) url.searchParams.set(k, v === true ? "1" : String(v));
		const run = this.#restarts;
		const res = await fetch(url);
		if (run !== this.#restarts) throw new StaleBoard();
		if (!res.ok) throw new HttpError(res.status);
		const body = await res.json();
		if (run !== this.#restarts) throw new StaleBoard();
		if (this.epoch !== undefined && body.epoch !== this.epoch) {
			this.#restart();
			throw new StaleBoard();
		}
		this.epoch ??= body.epoch;
		return body;
	}

	start() {
		document.addEventListener("visibilitychange", () => {
			clearTimeout(this.#hide);
			// Browsers allow about six connections per host, so a hidden tab gives its stream back.
			if (document.hidden) this.#hide = setTimeout(() => this.#pause(), HIDE_GRACE_MS);
			else if (!this.#stream && this.#poll === undefined) this.connect();
		});
		this.connect();
	}

	#pause() {
		this.#stream?.close();
		this.#stream = undefined;
		clearTimeout(this.#poll);
		this.#poll = undefined;
	}

	connect() {
		this.#pause();
		const stream = new EventSource(`${BASE}/api/events`);
		this.#stream = stream;
		stream.addEventListener("tick", e => {
			this.#setLink("live");
			this.#tick(JSON.parse(e.data));
		});
		stream.addEventListener("error", () => {
			if (this.#stream !== stream) return;
			this.#pause();
			this.#retryStream = Date.now() + STREAM_RETRY_MS;
			this.#pollNow();
		});
	}

	async #pollNow() {
		const run = Symbol();
		this.#poll = run;
		const r = this.#resources.get("state");
		try {
			// A request already on its way is this poll.
			if (!r.busy) {
				await this.#load(r);
				if (this.#poll !== run) return;
				if (this.link === "offline" || Date.now() > this.#retryStream) return this.connect();
				this.#setLink("polling");
			}
		} catch (err) {
			if (!(err instanceof StaleBoard)) this.#miss();
		}
		if (this.#poll === run) this.#poll = setTimeout(() => this.#pollNow(), POLL_MS);
	}

	#miss() {
		if (++this.#misses >= OFFLINE_AFTER) this.#setLink("offline");
	}

	#setLink(link) {
		if (link !== "offline") this.#misses = 0;
		if (this.link === link) return;
		this.link = link;
		this.#emit("link", link);
	}

	#restart() {
		this.#restarts++;
		this.epoch = undefined;
		this.head = 0;
		this.revs = {};
		this.state = this.overview = this.narrator = undefined;
		this.reel = [];
		this.members.clear();
		this.edges.clear();
		this.blocked.clear();
		for (const r of this.#resources.values()) r.have = undefined;
		this.#emit("restart");
		this.#pump(this.#resources.get("state"));
	}

	#tick(t) {
		if (this.epoch !== undefined && t.epoch !== this.epoch) return this.#restart();
		this.epoch = t.epoch;
		// Answers and announcements travel separately, so an older one can land last.
		const { context } = this.revs;
		for (const [name, rev] of Object.entries(t.revs)) this.revs[name] = Math.max(rev, this.revs[name] ?? 0);
		// Only the standalone viewer has one: whether the swarm runs, and its other generations.
		if (this.revs.context !== context) this.#emit("context");
		if (t.head > this.head) {
			this.head = t.head;
			this.#emit("head", t.head);
		}
		for (const r of this.#resources.values()) this.#pump(r);
	}

	async #load(r) {
		r.busy = true;
		const asked = this.revs[r.name];
		const run = this.#restarts;
		try {
			const body = await this.get(r.path, r.delta ? { since: r.have } : {});
			if (run !== this.#restarts) throw new StaleBoard(); // Another answer started over in between.
			// Without a rev of its own, an answer is at least as new as what was asked for.
			r.have = body.revs?.[r.name] ?? asked;
			this.#emit(r.name, r.apply(body));
		} finally {
			r.busy = false;
		}
	}

	/** One request at a time per resource, repeated while the server is ahead of what we have. */
	async #pump(r) {
		if (!r.wanted || r.busy) return;
		if (r.have !== undefined && r.have >= this.revs[r.name]) return;
		if (r.name !== "state" && this.revs[r.name] === undefined) return;
		try {
			await this.#load(r);
		} catch (err) {
			// The poll loop owns reporting a dead server; a stale answer already restarted us.
			if (!(err instanceof StaleBoard)) return;
		}
		this.#pump(r);
	}
}
