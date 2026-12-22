// Who calls on whom. The coordinator soaks in the middle; lines get thicker with every post.

import { capybara, condition } from "./capy.js";
import { button, h, num, plural, s, section } from "./dom.js";
import { byPlace } from "./spring.js";

/** Drawing size: wide beside its panel, upright on a phone so names stay readable. */
const WIDE = [960, 640];
const TALL = [560, 680];
const narrow = matchMedia("(max-width: 860px)");
const ONE_RING = 14;

export class Graph {
	#store;
	#nav;
	#picked; // {node} or {from, to}

	constructor(root, store, nav) {
		this.#store = store;
		this.#nav = nav;
		const check = (label, on) => {
			const input = h("input", { type: "checkbox", checked: on, onchange: () => this.#draw() });
			return { input, el: h("label", { class: "check" }, input, label) };
		};
		this.broad = check("Count posts to everyone", false);
		this.watchers = check("Show narrator and monitor", false);
		this.gone = check("Show removed members", false);
		this.pond = h("div", { class: "pond" });
		this.panel = h("aside", { class: "graph-panel", "aria-live": "polite" });
		root.append(h("div", { class: "page graph" }, h("div", { class: "page-head" }, h("h2", null, "Who talks to whom"), this.broad.el, this.watchers.el, this.gone.el), h("div", { class: "graph-split" }, this.pond, this.panel)));
		for (const name of ["graph", "state", "overview"]) store.on(name, () => this.active && this.#draw());
		narrow.addEventListener("change", () => this.active && this.#draw());
		store.on("restart", () => {
			this.#picked = undefined;
		});
	}

	show() {
		this.active = true;
		this.#store.want("graph", true);
		this.#draw();
	}

	hide() {
		this.active = false;
		this.#store.want("graph", false);
	}

	#pick(picked) {
		this.#picked = picked;
		this.#draw();
	}

	#draw() {
		const all = [...this.#store.members.values()];
		this.watchers.el.hidden = !all.some(m => m.role === "narrator" || m.role === "monitor");
		this.gone.el.hidden = !all.some(m => m.killed);
		const shown = all.filter(m => (this.gone.input.checked || !m.killed) && (this.watchers.input.checked || m.role === "coordinator" || m.role === "worker")).sort(byPlace);
		const names = new Set(shown.map(m => m.name));
		const broad = this.broad.input.checked;
		const edges = [...this.#store.edges.values()]
			.filter(e => names.has(e.from) && names.has(e.to))
			.map(e => ({ ...e, weight: broad ? e.count : e.direct }))
			.filter(e => e.weight > 0)
			.sort((a, b) => b.weight - a.weight);
		if (this.#picked?.node && !names.has(this.#picked.node)) this.#picked = undefined;
		const nodes = shown.map(m => ({ name: m.name, role: m.role, state: condition(m, this.#store.blocked.has(m.name)).key }));
		section(this.pond, [nodes, edges, this.#picked, narrow.matches], () => this.#picture(nodes, edges));
		section(this.panel, [nodes, edges, this.#picked], () => this.#details(edges));
	}

	#layout(nodes, [W, H]) {
		const at = new Map();
		const rest = nodes.filter(n => n.role !== "coordinator");
		for (const n of nodes) if (n.role === "coordinator") at.set(n.name, [W / 2, H / 2]);
		const inner = rest.length > ONE_RING ? rest.filter((_, i) => i % 3 === 0) : [];
		const outer = rest.length > ONE_RING ? rest.filter((_, i) => i % 3 !== 0) : rest;
		const ring = (list, rx, ry, turn) =>
			list.forEach((n, i) => {
				const a = -Math.PI / 2 + turn + (i / list.length) * 2 * Math.PI;
				at.set(n.name, [W / 2 + rx * Math.cos(a), H / 2 + ry * Math.sin(a)]);
			});
		ring(outer, W * 0.4, H * 0.37, 0);
		ring(inner, W * 0.22, H * 0.2, Math.PI / Math.max(1, inner.length));
		return at;
	}

	#picture(nodes, edges) {
		if (nodes.length < 2) return h("p", { class: "empty" }, "Lines appear once there are at least two members.");
		const size = narrow.matches ? TALL : WIDE;
		const at = this.#layout(nodes, size);
		const most = Math.max(1, ...edges.map(e => e.weight));
		const p = this.#picked;
		const near = e => !p || (p.node ? e.from === p.node || e.to === p.node : e.from === p.from && e.to === p.to);
		const lines = [...edges].reverse().map(e => {
			const [x1, y1] = at.get(e.from);
			const [x2, y2] = at.get(e.to);
			const len = Math.hypot(x2 - x1, y2 - y1) || 1;
			const ux = (x2 - x1) / len;
			const uy = (y2 - y1) / len;
			// Stop short of both animals, and bow to one side so replies get their own line.
			const pad = 44;
			const bow = 16 + len * 0.06;
			const a = [x1 + ux * pad - uy * 7, y1 + uy * pad + ux * 7];
			const b = [x2 - ux * pad - uy * 7, y2 - uy * pad + ux * 7];
			const c = [(x1 + x2) / 2 - uy * bow, (y1 + y2) / 2 + ux * bow];
			const d = `M${a.map(n => n.toFixed(1))}Q${c.map(n => n.toFixed(1))} ${b.map(n => n.toFixed(1))}`;
			const width = 1.5 + 4 * Math.sqrt(e.weight / most);
			const label = `${e.from} to ${e.to}: ${plural(e.weight, "post")}`;
			const choose = () => this.#pick({ from: e.from, to: e.to });
			return s(
				"g",
				{ class: `edge-line${near(e) ? "" : " dim"}${p?.from === e.from && p?.to === e.to ? " picked" : ""}${e.direct ? "" : " broad"}`, "data-from": e.from, "data-to": e.to, onclick: choose },
				s("title", null, label),
				s("path", { class: "hit", d }),
				s("path", { class: "stroke", d, "stroke-width": width.toFixed(1), "marker-end": "url(#arrow)" }),
			);
		});
		const linked = new Set(p?.node ? edges.filter(near).flatMap(e => [e.from, e.to]) : p ? [p.from, p.to] : []);
		const animals = nodes.map(n => {
			const [x, y] = at.get(n.name);
			const choose = () => this.#pick(p?.node === n.name ? undefined : { node: n.name });
			const art = capybara(n.name, n.role, n.state);
			for (const [k, v] of Object.entries({ x: -36, y: -34, width: 72, height: 56 })) art.setAttribute(k, v);
			return s(
				"g",
				{
					class: `node${p && !linked.has(n.name) && p.node !== n.name ? " dim" : ""}`,
					transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})`,
					tabindex: "0",
					role: "button",
					"aria-label": n.name,
					"aria-pressed": String(p?.node === n.name),
					"data-focus": n.name,
					onclick: choose,
					onkeydown: e => {
						if (e.key !== "Enter" && e.key !== " ") return;
						e.preventDefault();
						choose();
					},
				},
				s("ellipse", { class: "puddle", cy: 17, rx: 48, ry: 13 }),
				art,
				s("path", { class: "puddle front", d: "M-48 17c8-3 16 3 24 0s16 3 24 0 16 3 24 0 16 3 24 0a48 13 0 0 1-96 0z" }),
				s("text", { y: 46, "text-anchor": "middle" }, n.name.length > 18 ? `${n.name.slice(0, 17)}…` : n.name),
			);
		});
		return s(
			"svg",
			{ viewBox: `0 0 ${size.join(" ")}`, role: "group", "aria-label": "Members and the posts between them" },
			s("defs", null, s("marker", { id: "arrow", viewBox: "0 0 8 8", refX: 5, refY: 4, markerWidth: 17, markerHeight: 17, markerUnits: "userSpaceOnUse", orient: "auto" }, s("path", { class: "arrow", d: "M0 .5 7.500 4 0 7.500z" }))),
			lines,
			animals,
		);
	}

	#details(edges) {
		const p = this.#picked;
		const row = e => h("li", null, button([h("span", null, `${e.from} → ${e.to}`), h("b", null, num(e.weight))], () => this.#pick({ from: e.from, to: e.to }), { "data-focus": `${e.from}>${e.to}` }));
		const back = () => button("Show everyone", () => this.#pick(undefined), { class: "quiet", "data-focus": "all" });
		if (p?.from) {
			const e = this.#store.edges.get(`${p.from}\n${p.to}`);
			return [
				h("h3", null, `${p.from} → ${p.to}`),
				e && h("p", null, `${plural(e.count, "post")}: ${num(e.direct)} addressed directly, ${num(e.viaAll)} to everyone.`),
				h("div", { class: "actions" }, button("Read these posts", () => this.#nav.posts({ author: p.from, mention: p.to }), { "data-focus": "read" }), e?.lastSeq && h("a", { href: `#/board/${e.lastSeq}`, "data-jump": e.lastSeq }, "Latest one"), back()),
			];
		}
		if (p?.node) {
			const mine = edges.filter(e => e.from === p.node || e.to === p.node);
			const sum = key => mine.reduce((n, e) => n + (e[key] === p.node ? e.weight : 0), 0);
			return [
				h("h3", null, p.node),
				h("p", null, `Called on others ${plural(sum("from"), "time")}, was called on ${plural(sum("to"), "time")}.`),
				h("div", { class: "actions" }, h("button", { type: "button", "data-member": p.node }, "Open transcript"), h("button", { type: "button", "data-author": p.node }, "See posts"), back()),
				mine.length > 0 && h("ul", null, mine.map(row)),
			];
		}
		return [h("h3", null, "Busiest lines"), edges.length ? h("ul", null, edges.slice(0, 20).map(row)) : h("p", null, "No one has called on anyone yet.")];
	}
}
