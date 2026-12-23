// Who a member is (towel colour, role gear) and how it is doing (posture and words).

import { duration, h, s } from "./dom.js";

const TOWELS = 12;
const QUIET_MS = 10 * 60_000;
const towels = new Map();

/** Towel colours follow the order members joined in, so neighbours rarely match. */
export function assignTowels(members) {
	const fresh = members.filter(m => m.role !== "coordinator" && !towels.has(m.name));
	fresh.sort((a, b) => a.briefSeq - b.briefSeq || a.name.localeCompare(b.name));
	for (const m of fresh) towels.set(m.name, towels.size % TOWELS);
}

export const forgetTowels = () => towels.clear();

function towelOf(name) {
	const known = towels.get(name);
	if (known !== undefined) return known;
	let sum = 0;
	for (const ch of name) sum = (sum * 31 + ch.codePointAt(0)) >>> 0;
	return sum % TOWELS;
}

/** One word for styling, a phrase for reading, and a shorter one where the phrase won't fit. */
export function condition(member, blocked = false) {
	if (!member) return { key: "gone", text: "Not in the roster" };
	if (member.killed) return { key: "gone", text: "Removed" };
	if (member.failure) return { key: "failed", text: `Failed (${String(member.failure.kind).replace(/_/g, " ")})` };
	if (blocked) return { key: "failed", text: "Blocked" };
	if (member.state === "working") {
		const quiet = member.lastEventAt ? Date.now() - member.lastEventAt : 0;
		return quiet > QUIET_MS ? { key: "working", text: `Working, quiet for ${duration(quiet)}`, short: `Quiet ${duration(quiet)}` } : { key: "working", text: "Working" };
	}
	if (member.state === "stopped") return { key: "stopped", text: "Stopped" };
	return { key: "waiting", text: "Waiting" };
}

/** Watches the swarm rather than working in it. */
export const isWatcher = role => role === "narrator" || role === "monitor";

const EYES = { working: "awake", failed: "awake", waiting: "calm", stopped: "asleep", gone: "asleep" };
const GEAR = { lead: "leaf", reviewer: "magnifier", narrator: "glasses", monitor: "binoculars" };

function parts(name, role, key) {
	const out = ["body", EYES[key] ?? "calm", role === "coordinator" ? "yuzu" : "towel"];
	if (GEAR[role]) out.push(GEAR[role]);
	return out;
}

// Sized to the parts' own grid, so an outer viewBox can crop them.
const uses = list => list.map(p => s("use", { href: `#capy-${p}`, class: `part-${p}`, width: 64, height: 48 }));

/** The whole animal, for the spring and the graph. */
export function capybara(name, role, key) {
	const list = parts(name, role, key);
	if (key === "failed") list.unshift("flag");
	if (key === "working") list.push("steam");
	if (key === "stopped") list.push("snore");
	return s("svg", { class: `capy towel-${towelOf(name)} is-${key}`, viewBox: "0 -2 64 50", "aria-hidden": "true" }, uses(list));
}

/** Head only, in a round window, for posts and lists. */
export function avatar(name, role = "worker", key = "waiting") {
	return h("span", { class: `avatar is-${key}`, "aria-hidden": "true" }, s("svg", { class: `capy towel-${towelOf(name)}`, viewBox: "1 -1 35 35" }, uses(parts(name, role, key))));
}
