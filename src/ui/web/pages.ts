// Pages over the message log. A page reports the seq range it scanned, not only what matched, so
// following a filtered tail never revisits a post.

import { channelOf } from "../../board/channels.ts";
import type { BoardMessage } from "../../board/types.ts";
import { LIMITS } from "../../env.ts";
import type { SwarmReadModel } from "../model.ts";

export interface PageRequest {
	limit: number;
	/** At most one of the three; none asks for the latest page. */
	before?: number;
	after?: number;
	around?: number;
	channel: string;
	author: string;
	mention: string;
	q: string;
	controls: boolean;
}

export interface SeqPage {
	/** Ascending. */
	posts: BoardMessage[];
	moreBefore: boolean;
	moreAfter: boolean;
	/** Pass as `before` for the adjacent older page. */
	nextBefore: number;
	/** Pass as `after` for the adjacent newer page, or to follow the tail. */
	nextAfter: number;
	/** The seq an `around` page is centred on, clamped to the board. */
	anchor?: number;
}

const SEQ_RE = /^\d{1,15}$/;

/** Undefined when a parameter is malformed. Unknown parameters are ignored. */
export function parsePageRequest(params: URLSearchParams): PageRequest | undefined {
	const seqs: Pick<PageRequest, "before" | "after" | "around"> = {};
	let cursors = 0;
	for (const key of ["before", "after", "around"] as const) {
		const raw = params.get(key);
		if (raw === null) continue;
		if (!SEQ_RE.test(raw) || ++cursors > 1) return undefined;
		seqs[key] = Number(raw);
	}
	const limit = params.get("limit") ?? String(LIMITS.webPage.limit);
	const controls = params.get("controls") ?? "1";
	const q = params.get("q") ?? "";
	if (!SEQ_RE.test(limit) || (controls !== "0" && controls !== "1") || q.length > LIMITS.webSearchChars) return undefined;
	return {
		...seqs,
		limit: Math.max(1, Math.min(LIMITS.webPage.maxLimit, Number(limit))),
		channel: params.get("channel") ?? "",
		author: params.get("author") ?? "",
		mention: params.get("mention") ?? "",
		q,
		controls: controls === "1",
	};
}

type Match = (m: BoardMessage) => boolean;

function matcher(r: PageRequest): Match {
	const text = r.q ? new RegExp(r.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : undefined;
	return m =>
		(r.controls || !m.control) &&
		(!r.channel || channelOf(m) === r.channel) &&
		(!r.author || m.agent === r.author) &&
		// The recipients fixed at the post: by name, group prefix, @all or @#channel.
		(!r.mention || m.ring.mentions.has(r.mention)) &&
		(!text || text.test(m.text) || text.test(m.agent));
}

/** Up to `limit` matches at or below `from`, and the lowest seq before the next match. */
function older(messages: readonly BoardMessage[], from: number, limit: number, match: Match) {
	const posts: BoardMessage[] = [];
	for (let seq = from; seq >= 1; seq--) {
		const m = messages[seq - 1]!;
		if (!match(m)) continue;
		if (posts.length === limit) return { posts: posts.reverse(), low: seq + 1 };
		posts.push(m);
	}
	return { posts: posts.reverse(), low: 1 };
}

/** Up to `limit` matches at or above `from`, and the highest seq before the next match. */
function newer(messages: readonly BoardMessage[], from: number, limit: number, match: Match) {
	const posts: BoardMessage[] = [];
	for (let seq = from; seq <= messages.length; seq++) {
		const m = messages[seq - 1]!;
		if (!match(m)) continue;
		if (posts.length === limit) return { posts, high: seq - 1 };
		posts.push(m);
	}
	return { posts, high: messages.length };
}

export function seqPage(messages: readonly BoardMessage[], r: PageRequest): SeqPage {
	const head = messages.length;
	const match = matcher(r);
	const range = (posts: BoardMessage[], low: number, high: number): SeqPage => ({
		posts,
		moreBefore: low > 1,
		moreAfter: high < head,
		nextBefore: low,
		nextAfter: high,
	});
	if (r.after !== undefined) {
		const after = Math.min(r.after, head);
		const up = newer(messages, after + 1, r.limit, match);
		return range(up.posts, after + 1, up.high);
	}
	if (r.around !== undefined) {
		const anchor = Math.min(Math.max(1, r.around), head);
		const up = newer(messages, anchor + 1, Math.floor(r.limit / 2), match);
		const down = older(messages, anchor, r.limit - up.posts.length, match);
		return { ...range([...down.posts, ...up.posts], down.low, up.high), anchor };
	}
	const high = r.before === undefined ? head : Math.min(Math.max(0, r.before - 1), head);
	const down = older(messages, high, r.limit, match);
	return range(down.posts, down.low, high);
}

/** One post as `/api/messages` sends it. */
export function messageView(model: SwarmReadModel, m: BoardMessage): Record<string, unknown> {
	const base = { seq: m.seq, agent: m.agent, ts: m.ts, text: m.text, channel: channelOf(m) };
	if (m.control) {
		const { op, channel, topic, members } = m.control;
		return { ...base, mentions: [], all: false, control: { op, channel, topic, members } };
	}
	const to = model.addressees(m);
	return {
		...base,
		mentions: to.mentions,
		all: to.all,
		...(to.channels.length ? { channelMentions: to.channels } : {}),
		...(m.finish ? { finish: m.finish } : {}),
	};
}

/** The post as its board.jsonl line. */
export function rawLine(m: BoardMessage): { seq: number; line: string } {
	return { seq: m.seq, line: JSON.stringify({ ...m, ring: undefined }) };
}
