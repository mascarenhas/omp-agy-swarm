// What the web board knows besides the posts themselves, kept incrementally: each sync reads only
// the posts added since the last one, and each section carries the revision that last changed it.

import { randomUUID } from "node:crypto";
import { channelOf, MAIN, mentionsOf } from "../../board/channels.ts";
import type { BoardMessage } from "../../board/types.ts";
import { type MemberView, project, type ReelFrame, type SwarmReadModel, type ViewFiles } from "../model.ts";
import { validTargetPath } from "../view-files.ts";
import { buildOverview, openableFiles } from "./overview.ts";

/** Comparable only within one epoch. */
export interface Revs {
	state: number;
	overview: number;
	reel: number;
	graph: number;
	view: number;
	/** Of `/api/context`; only for a board whose context can change. */
	context?: number;
}

/** Posts by `from` that call on `to`. */
export interface Edge {
	from: string;
	to: string;
	/** `direct` + `viaAll`. */
	count: number;
	/** By name or group prefix, or by @#channel in a post without @all. */
	direct: number;
	/** By posts that say @all without naming `to`, whatever channels they also call. */
	viaAll: number;
	lastSeq: number;
}

interface Row {
	json: string;
	rev: number;
}

export class WebState {
	#epoch = randomUUID().slice(0, 8);
	/** The log this epoch counts; a model that had to read its board anew has another one. */
	#messages: readonly BoardMessage[];
	readonly #model: SwarmReadModel;
	readonly #roots: readonly string[];
	readonly #revs: Revs = { state: 0, overview: 0, reel: 0, graph: 0, view: 0 };
	#rev = 0;
	#key = "";
	/** Posts already counted into #channelPosts and #edges. */
	#indexed = 0;
	readonly #channelPosts = new Map<string, { posts: number; lastSeq: number }>();
	readonly #edges = new Map<string, { edge: Edge; rev: number }>();
	readonly #members = new Map<string, Row>();
	/** The revision that last removed a member; a delta from before it cannot say so. */
	#removedRev = 0;
	#core = "";
	#overview = "";
	#reel = "";
	#frames: ReadonlySet<string> = new Set();
	#files: ReadonlySet<string> = new Set();
	#view: Pick<ViewFiles, "view" | "viewRaw" | "viewError"> | undefined;
	#page: { html: string; key: string } | undefined;

	readonly #contextKey: (() => string) | undefined;
	#context = "";

	constructor(model: SwarmReadModel, roots: readonly string[], contextKey?: () => string) {
		this.#contextKey = contextKey;
		this.#model = model;
		this.#roots = roots;
		this.#messages = model.messages();
	}

	/** Changes with the board: a client holding another epoch's data must drop it. */
	get epoch(): string {
		return this.#epoch;
	}

	/** Paths `/api/frame` may read: the image frames of the reel in force. */
	get frames(): ReadonlySet<string> {
		return this.#frames;
	}

	/** Paths `/api/file` may read: the narrator's `file` action targets. */
	get files(): ReadonlySet<string> {
		return this.#files;
	}

	get narratorHtml(): string | undefined {
		return this.#page?.html;
	}

	sync(): void {
		const model = this.#model;
		const files = model.files();
		const context = this.#contextKey?.() ?? "";
		const key = `${model.version}|${files.key}|${context}`;
		if (key === this.#key) return;
		if (model.messages() !== this.#messages) this.#restart();
		const rev = ++this.#rev;
		const revs = this.#revs;
		if (this.#contextKey && context !== this.#context) revs.context = rev;
		this.#context = context;
		if (this.#indexPosts(rev)) revs.graph = rev;

		if (files.view !== this.#view?.view || files.viewRaw !== this.#view.viewRaw || files.viewError !== this.#view.viewError) {
			this.#view = { view: files.view, viewRaw: files.viewRaw, viewError: files.viewError };
			revs.view = rev;
		}
		if (!files.viewHtml) this.#page = undefined;
		else if (files.viewHtml !== this.#page?.html) this.#page = { html: files.viewHtml, key: String(rev) };

		const projected = project(model, files, true);
		const core = JSON.stringify({
			title: model.title,
			mode: model.mode,
			swarmDir: model.swarmDir,
			stateLine: projected.stateLine,
			outcome: model.outcome(),
			restored: model.restored(),
			stalled: model.stalled(),
			spend: model.spend(),
			counts: projected.counts,
			coordinatorCursor: model.coordinatorCursor(),
			channels: this.#channels(),
			narratorPage: this.#page?.key ?? null,
		});
		if (this.#syncMembers(model.members(), rev) || core !== this.#core) revs.state = rev;
		this.#core = core;

		this.#files = openableFiles(files.view, this.#roots);
		const overview = JSON.stringify(buildOverview(model, files, projected, this.#files));
		if (overview !== this.#overview) revs.overview = rev;
		this.#overview = overview;

		const reel = this.#reelJson(projected.reel);
		if (reel !== this.#reel) revs.reel = rev;
		this.#reel = reel;
		this.#key = key;
	}

	/** Posts already counted may have changed; revisions go on, so none is ever used twice. */
	#restart(): void {
		this.#epoch = randomUUID().slice(0, 8);
		this.#messages = this.#model.messages();
		this.#indexed = 0;
		this.#channelPosts.clear();
		this.#edges.clear();
	}

	#indexPosts(rev: number): boolean {
		const messages = this.#model.messages();
		let changed = false;
		while (this.#indexed < messages.length) {
			const m = messages[this.#indexed++]!;
			if (m.control) continue;
			const channel = channelOf(m);
			this.#channelPosts.set(channel, { posts: (this.#channelPosts.get(channel)?.posts ?? 0) + 1, lastSeq: m.seq });
			if (!m.ring.mentions.size) continue;
			const { mentions, all } = mentionsOf(m.text, [...m.ring.mentions]);
			for (const to of m.ring.mentions) {
				const key = `${m.agent}\0${to}`;
				let e = this.#edges.get(key);
				if (!e) this.#edges.set(key, (e = { edge: { from: m.agent, to, count: 0, direct: 0, viaAll: 0, lastSeq: 0 }, rev }));
				e.rev = rev;
				e.edge.count++;
				e.edge.lastSeq = m.seq;
				if (all && !mentions.includes(to)) e.edge.viaAll++;
				else e.edge.direct++;
				changed = true;
			}
		}
		return changed;
	}

	#channels(): Record<string, unknown>[] {
		const row = (name: string, topic: string, archived: boolean) => ({ name, topic, archived, posts: 0, lastSeq: 0, ...this.#channelPosts.get(name) });
		return [row(MAIN, "", false), ...this.#model.channels().map(c => row(c.name, c.topic, c.archived))];
	}

	#syncMembers(members: readonly MemberView[], rev: number): boolean {
		let changed = false;
		for (const m of members) {
			const json = JSON.stringify({ ...m, owedSeqs: undefined, conversationId: undefined, sessionFile: undefined, liveAgentId: undefined });
			if (this.#members.get(m.name)?.json === json) continue;
			this.#members.set(m.name, { json, rev });
			changed = true;
		}
		if (this.#members.size === members.length) return changed;
		// A worker that failed to start leaves the roster.
		const present = new Set(members.map(m => m.name));
		for (const name of this.#members.keys()) if (!present.has(name)) this.#members.delete(name);
		this.#removedRev = rev;
		return true;
	}

	#reelJson(reel: readonly ReelFrame[]): string {
		const messages = this.#model.messages();
		const frames = new Set<string>();
		const out: (ReelFrame & { ts?: number })[] = [];
		for (const f of reel) {
			if (f.kind === "image") {
				if (!validTargetPath(f.path)) continue;
				frames.add(f.path);
			}
			out.push({ ...f, ts: messages[f.seq - 1]?.ts });
		}
		this.#frames = frames;
		return JSON.stringify(out);
	}

	/** The fields every response starts with, without the closing brace. */
	#open(): string {
		return `{"epoch":"${this.#epoch}","head":${this.#model.head},"revs":${JSON.stringify(this.#revs)}`;
	}

	tick(): string {
		return `${this.#open()}}`;
	}

	/** The whole state, or with `since` only the members that changed after that revision. */
	stateJson(since?: number): string {
		const full = since === undefined || since < this.#removedRev;
		const rows: string[] = [];
		for (const m of this.#members.values()) if (full || m.rev > since) rows.push(m.json);
		return `${this.#open()},"full":${full},${this.#core.slice(1, -1)},"members":[${rows.join(",")}]}`;
	}

	graphJson(since?: number): string {
		const edges: Edge[] = [];
		for (const e of this.#edges.values()) if (since === undefined || e.rev > since) edges.push(e.edge);
		return `${this.#open()},"full":${since === undefined},"edges":${JSON.stringify(edges)}}`;
	}

	overviewJson(): string {
		return `${this.#open()},${this.#overview.slice(1)}`;
	}

	reelJson(): string {
		return `${this.#open()},"frames":${this.#reel}}`;
	}
}
