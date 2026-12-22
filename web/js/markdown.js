// Markdown to DOM nodes. Raw HTML stays text, images become links, and only http, https and
// mailto links are live. Anyone on the board can write anything, so no pattern here may backtrack
// over the same text twice, and each unmatched marker is looked for once.

import { h } from "./dom.js";

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*)$/;
const RULE = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_RULE = /^[\s|:-]*-[\s|:-]*$/;
const DASHES = /^:?-+:?$/;
const URL_START = /https?:\/\/[^\s<>"'`]+/y;
const MENTION = /@(#?[\w][\w-]*)/y;
const SEQ = /#(\d{1,7})(?![\w-])/y;
const BADGE = /\[(done|blocked)\]/iy;
const ESCAPABLE = /[\\`*_~[\]()#@>|!-]/;
const URL_TAIL = ".,;:!?]*_";
const MAX_DEPTH = 8;

/** ctx: {head, isMember(name), isChannel(name)} decides which references become controls. */
export function markdown(text, ctx) {
	const root = h("div", { class: "md" });
	root.append(...blocks(text.replace(/\r\n?/g, "\n").split("\n"), ctx, 0));
	return root;
}

function safeLink(target) {
	try {
		const url = new URL(target);
		return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : undefined;
	} catch {
		return undefined;
	}
}

const link = (href, kids) => h("a", { href, target: "_blank", rel: "noopener noreferrer" }, kids);

export const seqLink = seq => h("a", { class: "seq", href: `#/board/${seq}`, "data-jump": seq }, `#${seq}`);
export const memberLink = (name, label = name) => h("button", { type: "button", class: "member", "data-member": name }, label);

const indentOf = line => line.length - line.trimStart().length;

/** A fence's marker and language. Backticks after the marker make it inline code instead. */
function fenceAt(line) {
	const mark = FENCE.exec(line)?.[1];
	if (!mark) return undefined;
	const info = line.slice(line.indexOf(mark) + mark.length);
	return info.includes("`") ? undefined : { mark, lang: info.trim().split(/\s/, 1)[0] };
}

/** Heading text without its optional closing #s. */
function headingText(rest) {
	const text = rest.trim();
	let end = text.length;
	while (text[end - 1] === "#") end--;
	return end === 0 || text[end - 1] === " " ? text.slice(0, end).trimEnd() : text;
}

function isTableRule(line = "") {
	return TABLE_RULE.test(line) && cells(line).every(c => DASHES.test(c));
}

function blocks(lines, ctx, depth) {
	const out = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (!line.trim()) {
			i++;
			continue;
		}
		const fence = fenceAt(line);
		if (fence) {
			const { mark, lang } = fence;
			const body = [];
			for (i++; i < lines.length; i++) {
				const end = lines[i].trim();
				if (end.length >= mark.length && end === mark[0].repeat(end.length)) break;
				body.push(lines[i]);
			}
			i++;
			out.push(h("pre", { tabindex: "0" }, h("code", lang ? { "data-lang": lang } : null, body.join("\n"))));
			continue;
		}
		const heading = HEADING.exec(line);
		if (heading) {
			// Posts sit below the page's own h1 and h2.
			out.push(h(`h${Math.min(6, heading[1].length + 2)}`, null, inline(headingText(heading[2]), ctx)));
			i++;
			continue;
		}
		if (RULE.test(line)) {
			out.push(h("hr"));
			i++;
			continue;
		}
		if (QUOTE.test(line)) {
			const body = [];
			for (let m; i < lines.length && (m = QUOTE.exec(lines[i])); i++) body.push(m[1]);
			out.push(h("blockquote", null, depth < MAX_DEPTH ? blocks(body, ctx, depth + 1) : body.join("\n")));
			continue;
		}
		if (line.includes("|") && isTableRule(lines[i + 1])) {
			const head = cells(line);
			const rows = [];
			for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes("|"); i++) rows.push(cells(lines[i]));
			out.push(
				h(
					"div",
					{ class: "table", tabindex: "0" },
					h(
						"table",
						null,
						h("thead", null, h("tr", null, head.map(c => h("th", null, inline(c, ctx))))),
						h("tbody", null, rows.map(r => h("tr", null, head.map((_, k) => h("td", null, inline(r[k] ?? "", ctx)))))),
					),
				),
			);
			continue;
		}
		if (ITEM.test(line)) {
			const [list, next] = listAt(lines, i, ctx, depth);
			out.push(list);
			i = next;
			continue;
		}
		const para = [];
		do para.push(lines[i++].trim());
		while (i < lines.length && lines[i].trim() && !startsBlock(lines[i]));
		out.push(h("p", null, inline(para.join("\n"), ctx)));
	}
	return out;
}

const startsBlock = line => fenceAt(line) !== undefined || HEADING.test(line) || QUOTE.test(line) || ITEM.test(line) || RULE.test(line);

function listAt(lines, start, ctx, depth) {
	const first = ITEM.exec(lines[start]);
	const base = first[1].length;
	const ordered = /\d/.test(first[2]);
	const list = h(ordered ? "ol" : "ul", ordered && Number.parseInt(first[2], 10) !== 1 ? { start: Number.parseInt(first[2], 10) } : null);
	let i = start;
	while (i < lines.length) {
		const m = ITEM.exec(lines[i]);
		if (!m || m[1].length !== base || /\d/.test(m[2]) !== ordered) break;
		const body = [m[3]];
		let gap = false;
		for (i++; i < lines.length; i++) {
			const line = lines[i];
			if (!line.trim()) {
				gap = true;
				body.push("");
				continue;
			}
			if (indentOf(line) > base) body.push(line);
			else if (gap || startsBlock(line)) break;
			else body.push(line.trim());
			gap = false;
		}
		const rest = body.slice(1).filter(l => l.trim());
		const shift = rest.length ? Math.min(...rest.map(indentOf)) : 0;
		const inner = body.map((l, k) => (k === 0 ? l : l.slice(Math.min(shift, indentOf(l)))));
		const task = /^\[([ xX])\]\s+/.exec(inner[0]);
		if (task) inner[0] = inner[0].slice(task[0].length);
		const kids = depth < MAX_DEPTH ? blocks(inner, ctx, depth + 1) : [inner.join("\n")];
		// A plain item reads as text, not as a paragraph with margins.
		if (kids[0] instanceof HTMLParagraphElement) kids.splice(0, 1, ...kids[0].childNodes);
		const done = task && task[1] !== " ";
		list.append(h("li", task ? { class: "task" } : null, task && h("input", { type: "checkbox", disabled: true, checked: done, "aria-label": done ? "Done" : "Not done" }), kids));
	}
	return [list, i];
}

function cells(line) {
	const out = [];
	let cell = "";
	let code = false;
	const row = line.trim().replace(/^\|/, "");
	for (let i = 0; i < row.length; i++) {
		const ch = row[i];
		if (ch === "\\" && row[i + 1] === "|") {
			cell += "|";
			i++;
		} else if (ch === "|" && !code) {
			out.push(cell.trim());
			cell = "";
		} else {
			if (ch === "`") code = !code;
			cell += ch;
		}
	}
	if (cell.trim()) out.push(cell.trim());
	return out;
}

const wordAt = (text, i) => i >= 0 && i < text.length && /[\p{L}\p{N}_]/u.test(text[i]);

export function inline(text, ctx, depth = 0) {
	const out = [];
	const dead = new Set();
	let plain = "";
	let i = 0;
	const flush = () => {
		if (plain) out.push(plain);
		plain = "";
	};
	const put = (node, next) => {
		flush();
		out.push(node);
		i = next;
	};
	/** Closing position of `mark`, remembering markers that never close. */
	const close = (mark, from) => {
		if (dead.has(mark)) return -1;
		const at = text.indexOf(mark, from);
		if (at < 0) dead.add(mark);
		return at;
	};
	const sticky = re => {
		re.lastIndex = i;
		return re.exec(text);
	};
	while (i < text.length) {
		const ch = text[i];
		if (ch === "\\" && ESCAPABLE.test(text[i + 1] ?? "")) {
			plain += text[i + 1];
			i += 2;
			continue;
		}
		if (ch === "\n") {
			put(h("br"), i + 1);
			continue;
		}
		if (ch === "`") {
			let n = 1;
			while (text[i + n] === "`") n++;
			const mark = "`".repeat(n);
			const end = close(mark, i + n);
			if (end > 0) {
				put(h("code", null, text.slice(i + n, end).replace(/^ (.*[^ ].*) $/s, "$1")), end + n);
			} else {
				plain += mark;
				i += n;
			}
			continue;
		}
		if (depth < MAX_DEPTH && (ch === "*" || ch === "_" || ch === "~")) {
			const double = text[i + 1] === ch;
			const mark = double ? ch + ch : ch;
			const from = i + mark.length;
			const opens = !/\s/.test(text[from] ?? " ") && (ch === "*" || !wordAt(text, i - 1)) && (ch !== "~" || double);
			let end = opens ? close(mark, from + 1) : -1;
			// "**a *b***": let the outer pair take the last two marks.
			if (end > 0 && double && text[end + 2] === ch) end++;
			const closes = end > 0 && !/\s/.test(text[end - 1]) && (ch === "*" || !wordAt(text, end + mark.length));
			if (closes) {
				put(h(ch === "~" ? "s" : double ? "strong" : "em", null, inline(text.slice(from, end), ctx, depth + 1)), end + mark.length);
				continue;
			}
			plain += mark;
			i = from;
			continue;
		}
		if (ch === "[") {
			const badge = sticky(BADGE);
			if (badge) {
				const word = badge[1].toLowerCase();
				put(h("span", { class: `badge ${word}` }, word), i + badge[0].length);
				continue;
			}
		}
		if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
			const from = i + (ch === "!" ? 2 : 1);
			const mid = close("](", from);
			const end = mid > 0 ? text.indexOf(")", mid) : -1;
			const label = end > 0 ? text.slice(from, mid) : "";
			const href = end > 0 && !label.includes("\n") ? safeLink(text.slice(mid + 2, end).trim().split(/\s/)[0]) : undefined;
			if (href && depth < MAX_DEPTH) {
				put(link(href, label ? inline(label, { ...ctx, plain: true }, depth + 1) : href), end + 1);
				continue;
			}
		}
		if (!ctx.plain && !wordAt(text, i - 1)) {
			if (ch === "h") {
				const m = sticky(URL_START);
				let end = m ? m[0].length : 0;
				// Punctuation after a link belongs to the sentence; so does ")" unless the link opened it.
				while (end && (URL_TAIL.includes(m[0][end - 1]) || (m[0][end - 1] === ")" && !m[0].includes("(")))) end--;
				const raw = m?.[0].slice(0, end);
				const href = raw && safeLink(raw);
				if (href) {
					put(link(href, raw), i + raw.length);
					continue;
				}
			}
			if (ch === "@") {
				const m = sticky(MENTION);
				const name = m?.[1];
				if (name && (name === "all" || (name[0] === "#" && ctx.isChannel(name.slice(1))))) {
					put(h("span", { class: "mention" }, m[0]), i + m[0].length);
					continue;
				}
				if (name && ctx.isMember(name)) {
					put(memberLink(name, m[0]), i + m[0].length);
					continue;
				}
			}
			if (ch === "#" && text[i - 1] !== "&" && text[i - 1] !== "/") {
				const m = sticky(SEQ);
				const seq = Number(m?.[1]);
				if (seq > 0 && seq <= ctx.head) {
					put(seqLink(seq), i + m[0].length);
					continue;
				}
			}
		}
		plain += ch;
		i++;
	}
	flush();
	return out;
}
