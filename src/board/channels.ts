// Whom a post calls and who can see it: the addresses in its text and each member's channels.
// PURE: no imports.
//
// An address is `@word` or `@#word`. The word is the longest run of letters, decimal digits, `_`
// and `-` (in any script, by code point), and the `@` must not follow one of those characters:
// `mail@lexer` and `@lexer-` do not address `lexer`. Case is ignored.

/** The channel everyone sees. */
export const MAIN = "main";

/** The part of a post that decides who sees it. */
export interface ChannelMsg {
	agent: string;
	text: string;
	channel?: string;
}

/** Whether a channel was open when a post was made; null when the swarm has no channels. */
export type ActiveTest = ((channel: string) => boolean) | null;

export interface AddressWord {
	/** `@#word` rather than `@word`. */
	channel: boolean;
	/** Lowercased. */
	word: string;
	/** As written, with its `@` or `@#`. */
	token: string;
}

const ADDRESS_RE = /(?<![\p{L}\p{Nd}_-])@(#?)([\p{L}\p{Nd}_-]+)/gu;
const CHANNEL_NAME_RE = /^(?!(?:all|here)$)[a-z][a-z0-9-]{0,23}$/;
const WATCHER_NAME_RE = /^(?:narrator|monitor)(?:-\d+)?$/;
const EVERY_CHANNEL: readonly string[] = ["*"];
const ONLY_MAIN: readonly string[] = [];

let latest: { text: string; words: readonly AddressWord[] } = { text: "", words: [] };

/** The addresses in `text`, in order. A post is asked about once per member, so the latest answer is kept. */
export function addressWords(text: string): readonly AddressWord[] {
	if (text !== latest.text) {
		const words: AddressWord[] = [];
		if (text.includes("@")) {
			for (const [token, hash, word] of text.matchAll(ADDRESS_RE)) words.push({ channel: hash === "#", word: word!.toLowerCase(), token });
		}
		latest = { text, words };
	}
	return latest.words;
}

/** Whether `@word` addresses `name` itself or the numbered group it belongs to (`<word>-<digits>`). */
export function answersTo(name: string, word: string): boolean {
	return name === word || (name.startsWith(word) && /^-\d+$/.test(name.slice(word.length)));
}

/** The `names` that `text` calls by name or group prefix, in their given order; `@all` only sets `all`. */
export function mentionsOf(text: string, names: readonly string[]): { mentions: string[]; all: boolean } {
	const words = addressWords(text).filter(a => !a.channel);
	return { mentions: names.filter(n => words.some(a => answersTo(n, a.word))), all: words.some(a => a.word === "all") };
}

/** The channels `text` addresses, `main` included, each once and in order of first appearance. */
export function channelMentions(text: string): string[] {
	const out = new Set<string>();
	for (const a of addressWords(text)) if (a.channel && CHANNEL_NAME_RE.test(a.word)) out.add(a.word);
	return [...out];
}

/** Whether `text` calls none of `names`, nor everyone, nor a channel. A `[done]` that does ends the work. */
export function mentionsNobody(text: string, names: readonly string[]): boolean {
	const m = mentionsOf(text, names);
	return m.mentions.length === 0 && !m.all && channelMentions(text).length === 0;
}

export function channelOf(m: { channel?: unknown }): string {
	return typeof m.channel === "string" && m.channel ? m.channel : MAIN;
}

/** The control a record carries, or null for a post. */
export function controlOf<C>(m: { control?: C }): NonNullable<C> | null {
	const c = m.control;
	return c && typeof c === "object" && !Array.isArray(c) ? c : null;
}

/**
 * The channels a member sees besides `main`: its stored set, else its role's default. Rosters
 * written before members had roles call a narrator or monitor `worker`, so its name decides.
 */
export function effectiveChannels(role: string | undefined, stored: readonly string[] | null | undefined, name: string): readonly string[] {
	if (Array.isArray(stored)) return stored;
	const watcher = role === undefined || role === "worker" ? WATCHER_NAME_RE.test(name) : role === "coordinator" || role === "narrator" || role === "monitor";
	return watcher ? EVERY_CHANNEL : ONLY_MAIN;
}

/**
 * Whether `text` calls `name`, whose channels are `set`: by name, group prefix or `@all`, or through
 * an open channel it subscribes to by name. Seeing every channel (`*`) is not a subscription to each.
 */
export function mentionsIn(text: string, name: string, set: readonly string[], active: ActiveTest): boolean {
	return addressWords(text).some(a =>
		a.channel ? a.word !== MAIN && set.includes(a.word) && active?.(a.word) === true : a.word === "all" || answersTo(name, a.word),
	);
}

/** Whether `name` can see the post. A post always reaches the members it calls, whatever its channel. */
export function seesIn(name: string, set: readonly string[], msg: ChannelMsg, active: ActiveTest): boolean {
	const channel = channelOf(msg);
	return channel === MAIN || msg.agent === name || set.includes("*") || set.includes(channel) || mentionsIn(msg.text, name, set, active);
}
