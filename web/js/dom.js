// DOM building and formatting. Everything on the page goes through text nodes and typed
// attributes: no HTML strings anywhere, and the page's Trusted Types policy enforces that.

const SVG_NS = "http://www.w3.org/2000/svg";

function fill(el, props, kids) {
	for (const [key, value] of Object.entries(props ?? {})) {
		if (value === undefined || value === null || value === false) continue;
		if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
		else if (key === "class") el.setAttribute("class", value);
		else el.setAttribute(key, value === true ? "" : String(value));
	}
	add(el, kids);
	return el;
}

/** Appends children, flattening arrays and skipping null, undefined and false. */
export function add(el, kids) {
	for (const kid of kids) {
		if (kid === undefined || kid === null || kid === false) continue;
		if (Array.isArray(kid)) add(el, kid);
		else el.append(kid);
	}
}

export const h = (tag, props, ...kids) => fill(document.createElement(tag), props, kids);
export const s = (tag, props, ...kids) => fill(document.createElementNS(SVG_NS, tag), props, kids);

export function button(label, onclick, props) {
	return h("button", { type: "button", onclick, ...props }, label);
}

/**
 * Rebuilds a section only when its data changed, keeping keyboard focus on the element with the
 * same data-focus key.
 */
export function section(slot, data, build) {
	const key = JSON.stringify(data) ?? "";
	if (slot.dataKey === key) return;
	slot.dataKey = key;
	const focused = slot.contains(document.activeElement) ? document.activeElement.closest("[data-focus]")?.dataset.focus : undefined;
	const built = build();
	slot.replaceChildren(...(Array.isArray(built) ? built : [built]).filter(Boolean));
	slot.hidden = !slot.firstChild;
	if (focused !== undefined) slot.querySelector(`[data-focus="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const clockFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });

export const num = n => (n < 10_000 ? String(n ?? 0) : compact.format(n));
export const money = n => `$${(n ?? 0).toFixed(n >= 100 ? 0 : 2)}`;
export const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
export const dayOf = ts => dayFmt.format(ts);

export function duration(ms) {
	const min = Math.floor(ms / 60_000);
	if (min < 1) return "under a minute";
	if (min < 60) return `${min} min`;
	const hours = Math.floor(min / 60);
	return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} days`;
}

const agoText = ts => {
	const ms = Date.now() - ts;
	return ms < 60_000 ? "just now" : `${duration(ms)} ago`;
};

export function clock(ts) {
	return ts ? h("time", { datetime: new Date(ts).toISOString(), title: fullFmt.format(ts) }, clockFmt.format(ts)) : null;
}

/** A relative time that main.js keeps current. */
export function ago(ts) {
	return ts ? h("time", { datetime: new Date(ts).toISOString(), title: fullFmt.format(ts), "data-ago": ts }, agoText(ts)) : null;
}

export function refreshAgo() {
	for (const el of document.querySelectorAll("time[data-ago]")) el.textContent = agoText(Number(el.dataset.ago));
}

/** Makes `el` step through the themes and name the current one. */
export function bindTheme(el) {
	const show = () => {
		el.lastElementChild.textContent = `Theme: ${window.boardTheme.choice}`;
	};
	el.addEventListener("click", () => {
		window.boardTheme.next();
		show();
	});
	show();
}

/** Runs `change`, then puts `anchor` back where it was inside its scroller. */
export function holdStill(scroller, anchor, change) {
	const before = anchor?.getBoundingClientRect().top;
	change();
	if (anchor?.isConnected) scroller.scrollTop += anchor.getBoundingClientRect().top - before;
}

export const atBottom = el => el.scrollHeight - el.scrollTop - el.clientHeight < 40;
