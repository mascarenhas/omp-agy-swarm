// The hot spring under the header: every member still in the swarm, soaking in a row behind the
// coordinator. Posture and words say how each one is doing; a click opens its transcript.

import { capybara, condition } from "./capy.js";
import { h, section } from "./dom.js";

const ORDER = ["coordinator", "lead", "worker", "reviewer", "narrator", "monitor"];
export const byPlace = (a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role) || a.briefSeq - b.briefSeq || a.name.localeCompare(b.name);

export class Spring {
	#spots = new Map();

	constructor(root, store) {
		this.row = h("div", { class: "row" });
		root.append(this.row);
		const draw = () => {
			const here = [...store.members.values()].filter(m => !m.killed).sort(byPlace);
			const names = new Set(here.map(m => m.name));
			for (const [name, el] of this.#spots) {
				if (names.has(name)) continue;
				el.remove();
				this.#spots.delete(name);
			}
			let prev = null;
			for (const m of here) {
				let el = this.#spots.get(m.name);
				if (!el) {
					el = h("button", { type: "button", class: "spot", "data-member": m.name });
					this.#spots.set(m.name, el);
				}
				const next = prev ? prev.nextSibling : this.row.firstChild;
				if (next !== el) this.row.insertBefore(el, next);
				prev = el;
				const c = condition(m, store.blocked.has(m.name));
				el.title = m.activity ? `${c.text}: ${m.activity}` : c.text;
				el.dataset.state = c.key;
				section(el, [m.role, c], () => [capybara(m.name, m.role, c.key), h("span", { class: "spot-name" }, m.name), h("span", { class: "spot-state" }, c.short ?? c.text)]);
			}
			root.hidden = here.length === 0;
		};
		store.on("state", draw);
		store.on("overview", draw);
		// "Quiet for 12 min" depends on the clock, not on an event.
		setInterval(draw, 60_000);
	}
}
