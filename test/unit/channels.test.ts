// Addresses in post text, each member's channels, and who is called by and sees a post.

import { describe, expect, test } from "bun:test";
import {
	type ActiveTest,
	addressWords,
	channelMentions,
	channelOf,
	controlOf,
	effectiveChannels,
	mentionsIn,
	mentionsOf,
	seesIn,
} from "../../src/board/channels.ts";
import { MEMBER_ROLES } from "../../src/board/roles.ts";
import { CHANNEL_RE, hasKey, RESERVED_CHANNELS, ROLE_WORKER_NAME_RE } from "../../src/env.ts";
import { isCalled, scanAddresses } from "../helpers/channel-model.ts";
import { rng } from "../helpers/gen-board.ts";

/** Whether `text` calls a member with no subscriptions. */
const calls = (text: string, name: string) => mentionsIn(text, name, [], null);
const open = (...channels: string[]): ActiveTest => c => channels.includes(c);

describe("addresses", () => {
	test.each([
		["@lexer"],
		["see @lexer."],
		["(@lexer)"],
		["@lexer's turn"],
		["@lexer, @docs"],
		["@@lexer"],
		["#@lexer"],
		["line\n@lexer\nline"],
		["@Lexer and @LEXER"],
		["😀@lexer"],
		["@lexer😀"],
		["\u{1F468}\u200D\u{1F4BB}@lexer"], // an emoji sequence
	])("%j calls lexer", text => {
		expect(calls(text, "lexer")).toBe(true);
	});

	test.each([
		["lexer"],
		["@ lexer"],
		["#lexer"],
		["mail@lexer"],
		["é@lexer"],
		["д@lexer"],
		["𝒜@lexer"], // a letter outside the basic plane
		["7@lexer"],
		["٣@lexer"], // an Arabic-Indic digit
		["_@lexer"],
		["-@lexer"],
		["@lexer-"],
		["@lexer_"],
		["@lexer2"],
		["@lexeré"],
		["@lexer𝒜"],
		["@lexer-1"],
		["@lex"],
		["@#lexer"],
	])("%j does not call lexer", text => {
		expect(calls(text, "lexer")).toBe(false);
	});

	test("carry their text as written and their word in lower case, in order", () => {
		expect(addressWords("@Grp then @#API_x, @Élan and @all")).toEqual([
			{ channel: false, word: "grp", token: "@Grp" },
			{ channel: true, word: "api_x", token: "@#API_x" },
			{ channel: false, word: "élan", token: "@Élan" },
			{ channel: false, word: "all", token: "@all" },
		]);
		expect(addressWords("nobody @ # @# @#! @##x")).toEqual([]);
	});

	test("alternating between texts never mixes their answers", () => {
		for (let i = 0; i < 3; i++) {
			expect(mentionsOf("@a", ["a", "b"]).mentions).toEqual(["a"]);
			expect(mentionsOf("@b", ["a", "b"]).mentions).toEqual(["b"]);
			expect(mentionsOf("", ["a", "b"]).mentions).toEqual([]);
		}
	});
});

describe("mentionsOf", () => {
	const names = ["b", "a", "a-1", "a-1-2", "a-x", "a-10", "ab-1", "b-2"];

	test.each([
		["@a", ["a", "a-1", "a-10"]],
		["@a-1", ["a-1", "a-1-2"]],
		["@a-1-2", ["a-1-2"]],
		["@a-10", ["a-10"]],
		["@a-x", ["a-x"]],
		["@a-", []],
		["@a-2", []],
		["@ab", ["ab-1"]],
		["@B-2 @a-x @b-2", ["a-x", "b-2"]],
		["@b @a-x", ["b", "a-x", "b-2"]],
	])("%j calls exactly its names and numbered groups, in the order given", (text, expected) => {
		expect(mentionsOf(text, names)).toEqual({ mentions: expected, all: false });
		expect(names.filter(n => calls(text, n))).toEqual(expected);
	});

	test("@all is reported apart from the members named beside it, and calls everyone", () => {
		expect(mentionsOf("@ALL please, @ab first", names)).toEqual({ mentions: ["ab-1"], all: true });
		expect(names.every(n => calls("@all please", n))).toBe(true);
		expect(mentionsOf("@#all @all-hands small@all", names)).toEqual({ mentions: [], all: false });
	});
});

describe("channelMentions", () => {
	test("lists each channel once, in order of first appearance, main included", () => {
		expect(channelMentions("@#ui @#Parser, @#ui @#main (@#a-1) @#PARSER")).toEqual(["ui", "parser", "main", "a-1"]);
		expect(channelMentions("@ui #ui x@#ui")).toEqual([]);
	});

	test("accepts exactly the names a channel can have, and main", () => {
		const r = rng(7);
		const alphabet = Array.from("abz09-_é");
		const words = ["main", "all", "here", "allx", "here-1", "constructor", "a", "a-", "-a", "1a", "a_b", "é", "a".repeat(24), "a".repeat(25)];
		for (let i = 0; i < 500; i++) words.push(Array.from({ length: 1 + Math.floor(r() * 26) }, () => alphabet[Math.floor(r() * (r() < 0.7 ? 6 : 8))]).join(""));
		let accepted = 0;
		for (const word of words) {
			const valid = word === "main" || (CHANNEL_RE.test(word) && !hasKey(RESERVED_CHANNELS, word));
			expect(channelMentions(`@#${word}`)).toEqual(valid ? [word] : []);
			if (valid) accepted++;
		}
		expect(accepted).toBeGreaterThan(50);
		expect(accepted).toBeLessThan(words.length - 50);
	});
});

describe("records", () => {
	test("a record without a usable channel is in main", () => {
		expect([{}, { channel: "" }, { channel: 7 }, { channel: null }, { channel: "ui" }].map(channelOf)).toEqual(["main", "main", "main", "main", "ui"]);
	});

	test("only an object is a control", () => {
		const control = { op: "create", channel: "ui" };
		expect(controlOf({ control })).toBe(control);
		for (const bad of [undefined, null, "create", 1, true, [control]]) expect(controlOf({ control: bad })).toBeNull();
	});
});

describe("effectiveChannels", () => {
	test("defaults: watchers and the coordinator see every channel, members that do the work only main", () => {
		const defaults = Object.fromEntries(["coordinator", ...MEMBER_ROLES].map(role => [role, effectiveChannels(role, null, "x")]));
		expect(defaults).toEqual({ coordinator: ["*"], worker: [], lead: [], reviewer: [], narrator: ["*"], monitor: ["*"] });
	});

	test("a stored set replaces the default, even an empty one", () => {
		for (const role of ["coordinator", ...MEMBER_ROLES]) {
			expect(effectiveChannels(role, [], "x")).toEqual([]);
			expect(effectiveChannels(role, ["ui"], "narrator")).toEqual(["ui"]);
		}
	});

	test("an old record without a watcher role is one by its name; a lead or reviewer never is", () => {
		for (const name of ["narrator", "monitor", "narrator-2", "monitor-10", "narrator-", "monitor-x", "my-monitor", "monitors", "Narrator", "w"]) {
			const expected = ROLE_WORKER_NAME_RE.test(name) ? ["*"] : [];
			expect([name, effectiveChannels("worker", null, name)]).toEqual([name, expected]);
			expect([name, effectiveChannels(undefined, undefined, name)]).toEqual([name, expected]);
			expect([name, effectiveChannels("lead", null, name)]).toEqual([name, []]);
			expect([name, effectiveChannels("reviewer", null, name)]).toEqual([name, []]);
		}
		expect(effectiveChannels("worker", null, "monitor-10")).toEqual(["*"]);
	});
});

describe("calling a channel", () => {
	test("reaches members subscribed by name, not those that see every channel", () => {
		const active = open("ui", "api");
		expect(mentionsIn("@#UI please", "w", ["api", "ui"], active)).toBe(true);
		expect(mentionsIn("@#ui please", "w", ["api"], active)).toBe(false);
		expect(mentionsIn("@#ui please", "w", [], active)).toBe(false);
		expect(mentionsIn("@#ui please", "coordinator", ["*"], active)).toBe(false);
		expect(mentionsIn("@#ui please", "monitor", ["*", "ui"], active)).toBe(true);
	});

	test("reaches nobody through a closed or unknown channel, or main, or on a board without channels", () => {
		expect(mentionsIn("@#ui please", "w", ["ui"], open("api"))).toBe(false);
		expect(mentionsIn("@#ui please", "w", ["ui"], null)).toBe(false);
		expect(mentionsIn("@#main please", "w", ["main", "*"], open("main"))).toBe(false);
		// A name beside it still calls.
		expect(mentionsIn("@#main @#ui @w", "w", [], null)).toBe(true);
	});
});

describe("seesIn", () => {
	const post = (channel: string | undefined, text = "hello", agent = "other") => ({ agent, text, channel });

	test("main and a member's own posts are visible whatever its channels", () => {
		expect(seesIn("w", [], post(undefined), null)).toBe(true);
		expect(seesIn("w", ["ui"], post("main"), open("ui"))).toBe(true);
		expect(seesIn("w", [], post("ui", "hello", "w"), open("ui"))).toBe(true);
	});

	test("another channel is visible to its subscribers, to those that see all, and to whom it calls", () => {
		const active = open("ui", "api");
		expect(seesIn("w", ["ui"], post("ui"), active)).toBe(true);
		expect(seesIn("w", ["*"], post("ui"), active)).toBe(true);
		expect(seesIn("w", ["api"], post("ui"), active)).toBe(false);
		for (const text of ["@w look", "@all look", "@#api look"]) expect([text, seesIn("w", ["api"], post("ui", text), active)]).toEqual([text, true]);
		expect(seesIn("w-1", [], post("ui", "@w look"), active)).toBe(true);
	});
});

describe("random text", () => {
	const PIECES = ["@", "#", "-", "_", " ", " ", ".", "\n", "a", "A", "b", "1", "2", "-1", "a-1", "all", "ALL", "main", "ui", "UI", "é", "É", "д", "𝒜", "٣", "𝟗", "²", "\u0301", "\u200D", "😀", "\ud83d"];
	const NAMES = ["a", "b", "a-1", "a-1-2", "ab", "ui", "main-1", "all-1"];
	const CHANNELS = ["ui", "a", "a-1", "b"];

	test("addresses and calls agree with a character scanner, and whoever is called sees the post", () => {
		const r = rng(2026);
		const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
		const some = (xs: readonly string[]) => xs.filter(() => r() < 0.5);
		let called = 0;
		let addressed = 0;
		let unseen = 0;
		for (let i = 0; i < 5000; i++) {
			const text = Array.from({ length: 1 + Math.floor(r() * 12) }, () => (r() < 0.35 ? pick([" @", "@", " @#", "@#"]) : "") + pick(PIECES)).join("");
			const scanned = scanAddresses(text);
			expect([text, addressWords(text)]).toEqual([text, scanned]);
			addressed += scanned.length;
			const opened = some(CHANNELS);
			const active: ActiveTest = opened.length ? c => opened.includes(c) : null;
			const channel = pick([undefined, "main", ...CHANNELS]);
			for (const name of NAMES) {
				const set = [...some(CHANNELS), ...(r() < 0.2 ? ["*"] : [])];
				const is = mentionsIn(text, name, set, active);
				expect([text, name, set, opened, is]).toEqual([text, name, set, opened, isCalled(text, name, set, opened)]);
				const sees = seesIn(name, set, { agent: "other", text, channel }, active);
				if (is) {
					called++;
					expect([text, name, set, channel, sees]).toEqual([text, name, set, channel, true]);
				} else if (!sees) unseen++;
			}
		}
		// The text must be dense enough for the comparison to mean something.
		expect(addressed).toBeGreaterThan(5000);
		expect(called).toBeGreaterThan(2000);
		expect(unseen).toBeGreaterThan(2000);
	});
});
