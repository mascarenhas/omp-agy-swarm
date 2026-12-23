// Whom each post calls and who sees it, worked out the slow way: every answer replays the log up
// to the post, and addresses are found one character at a time. It shares no code with
// src/board/channels.ts or src/board/board.ts, so the tests can check them against it.

import type { BoardRecord, Role, StoredSet } from "../../src/board/types.ts";

export interface ModelMember {
	name: string;
	role: Role;
	/** Its stored set before the first record. */
	stored: StoredSet;
}

export interface ScannedAddress {
	channel: boolean;
	word: string;
	token: string;
}

function isWordCharacter(character: string | undefined): boolean {
	if (character === undefined) return false;
	return character === "_" || character === "-" || /^\p{L}$/u.test(character) || /^\p{Nd}$/u.test(character);
}

/** Every `@word` and `@#word`, in order. */
export function scanAddresses(text: string): ScannedAddress[] {
	const characters = Array.from(text); // whole code points
	const found: ScannedAddress[] = [];
	for (let at = 0; at < characters.length; at++) {
		if (characters[at] !== "@") continue;
		if (isWordCharacter(characters[at - 1])) continue;
		let end = at + 1;
		const channel = characters[end] === "#";
		if (channel) end++;
		let word = "";
		while (isWordCharacter(characters[end])) word += characters[end++];
		if (word) found.push({ channel, word: word.toLowerCase(), token: characters.slice(at, end).join("") });
	}
	return found;
}

/** `grp` for `grp-12`, or undefined for a name that is not numbered. */
function groupOf(name: string): string | undefined {
	const dash = name.lastIndexOf("-");
	const digits = Array.from(name.slice(dash + 1));
	const numbered = dash > 0 && digits.length > 0 && digits.every(d => "0123456789".includes(d));
	return numbered ? name.slice(0, dash) : undefined;
}

/** Whether `text` calls a member with these subscriptions while `open` lists the open channels. */
export function isCalled(text: string, name: string, subscriptions: readonly string[], open: readonly string[]): boolean {
	for (const address of scanAddresses(text)) {
		if (address.channel) {
			if (address.word !== "main" && open.includes(address.word) && subscriptions.includes(address.word)) return true;
		} else if (address.word === "all" || address.word === name || address.word === groupOf(name)) {
			return true;
		}
	}
	return false;
}

/** The member's channels once `records` have happened. */
function channelsAfter(member: ModelMember, records: readonly BoardRecord[]): readonly string[] {
	let stored = member.stored;
	for (const { control } of records) {
		if (control?.op !== "subscribe" && control?.op !== "unsubscribe") continue;
		if (control.members?.includes(member.name)) stored = control.next?.[member.name] ?? null;
	}
	if (stored) return stored;
	const watches =
		member.role === "coordinator" ||
		member.role === "narrator" ||
		member.role === "monitor" ||
		// Before members had roles, a watcher was a worker with a watcher's name.
		(member.role === "worker" && ["narrator", "monitor"].includes(groupOf(member.name) ?? member.name));
	return watches ? ["*"] : [];
}

/** The channels created and not archived once `records` have happened. */
function openAfter(records: readonly BoardRecord[]): string[] {
	const open = new Set<string>();
	for (const { control } of records) {
		if (control?.op === "create") open.add(control.channel);
		if (control?.op === "archive") open.delete(control.channel);
	}
	return [...open];
}

export interface ModelView {
	/** The post calls the member. A member can call itself here; rings leave that out. */
	called: boolean;
	sees: boolean;
}

/** How `member` stands to the record at `index`. */
export function viewOf(member: ModelMember, records: readonly BoardRecord[], index: number): ModelView {
	const record = records[index]!;
	const past = records.slice(0, index + 1);
	const channels = channelsAfter(member, past);
	const called = isCalled(record.text, member.name, channels, openAfter(past));
	const sees =
		record.channel === undefined ||
		record.channel === "main" ||
		record.agent === member.name ||
		channels.includes("*") ||
		channels.includes(record.channel) ||
		called;
	return { called, sees };
}

/** The members the record at `index` calls and those it can wake by being seen, sorted. */
export function ringOf(members: readonly ModelMember[], records: readonly BoardRecord[], index: number): { mentions: string[]; sees: string[] } {
	const record = records[index]!;
	if (record.control) return { mentions: [], sees: [] };
	const others = members.filter(m => m.name !== record.agent).map(m => ({ ...m, ...viewOf(m, records, index) }));
	const mentions = others.filter(m => m.called);
	let sees = others.filter(m => m.sees);
	// The coordinator's `[done]` to nobody ends the work: only a narrator still hears of it.
	if (record.agent === "coordinator" && record.text.trimStart().startsWith("[done]") && mentions.length === 0) sees = sees.filter(m => m.role === "narrator");
	return { mentions: mentions.map(m => m.name).sort(), sees: sees.map(m => m.name).sort() };
}
