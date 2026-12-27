// The catalog: every swarm the viewer found, grouped into lineages of generations. Filtering and
// sorting happen here; only a rescan or the scratch switch asks the server again. The filters live
// in the page's address, so coming back from a board, reloading and sharing keep them.

import { avatar } from "./capy.js";
import { ago, bindTheme, button, duration, h, money, num, plural, refreshAgo } from "./dom.js";

const $ = id => document.getElementById(id);

const STATUS = {
	live: { label: "Live", tone: "live", pose: "working", filter: "live" },
	complete: { label: "Complete", tone: "done", pose: "waiting", filter: "complete" },
	complete_with_abandonment: { label: "Complete, some abandoned", tone: "partial", pose: "waiting", filter: "complete" },
	incomplete: { label: "Incomplete", tone: "partial", pose: "stopped", filter: "stopped" },
	abandoned: { label: "Abandoned", tone: "partial", pose: "stopped", filter: "stopped" },
	stopped: { label: "Stopped", tone: "", pose: "stopped", filter: "stopped" },
};
const statusOf = x => STATUS[x.live ? "live" : x.status] ?? STATUS.stopped;

const FIELDS = { q: "", project: "", status: "all", sort: "newest", view: "grouped" };
const CHOICES = { status: ["all", "live", "complete", "stopped"], sort: ["newest", "posts", "spend"], view: ["grouped", "all"] };
/** Ranks a group; a lone generation is ranked as the group it would be. */
const RANK = { newest: g => g.updatedAt, posts: g => g.totalPosts, spend: g => g.totalCost };

const filters = { ...FIELDS };
/** undefined: the server's own default for this scan. */
let scratch;
let catalog;
/** What search reads, by swarm. */
let text = new Map();
/** Groups the reader opened or closed since the filters last changed. */
let toggled = new Map();
let run = 0;

// --- Address -------------------------------------------------------------------------------------

function readAddress() {
	const params = new URLSearchParams(location.search);
	for (const key of Object.keys(FIELDS)) {
		const value = params.get(key) ?? FIELDS[key];
		filters[key] = !CHOICES[key] || CHOICES[key].includes(value) ? value : FIELDS[key];
	}
	scratch = { 1: true, 0: false }[params.get("all")];
}

function writeAddress() {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(filters)) if (value !== FIELDS[key]) params.set(key, value);
	if (scratch !== undefined) params.set("all", scratch ? "1" : "0");
	history.replaceState(null, "", params.size ? `/?${params}` : "/");
}

function set(change) {
	Object.assign(filters, change);
	toggled.clear();
	writeAddress();
	draw();
}

// --- Loading -------------------------------------------------------------------------------------

async function load(refresh = false) {
	const mine = ++run;
	$("swarms").setAttribute("aria-busy", "true");
	$("refresh").disabled = true;
	const params = new URLSearchParams();
	if (refresh) params.set("refresh", "1");
	if (scratch !== undefined) params.set("all", scratch ? "1" : "0");
	let body;
	let problem = "";
	try {
		const res = await fetch(`/api/catalog?${params}`);
		if (res.ok) body = await res.json();
		else problem = `The viewer answered with an error (HTTP ${res.status}).`;
	} catch {
		problem = "The viewer isn't answering. It may have been stopped.";
	}
	if (mine !== run) return; // A later request took over.
	$("swarms").removeAttribute("aria-busy");
	$("refresh").disabled = false;
	$("problem").hidden = !problem;
	$("problem").firstElementChild.textContent = problem && catalog ? `${problem} What's below is from the last scan.` : problem;
	if (body) {
		catalog = body;
		text = new Map(body.groups.flatMap(g => g.generations).map(s => [s.id, [s.title, s.summary, s.project, s.sessionId, s.id, `g${s.generation}`, ...s.memberNames, ...s.models].join("\n").toLowerCase()]));
	}
	draw();
}

// --- Drawing -------------------------------------------------------------------------------------

const lone = s => ({ ...s, latestId: s.id, generationCount: 1, totalPosts: s.posts, totalTokens: s.tokens, totalCost: s.cost, generations: [s] });

function draw() {
	drawControls();
	if (!catalog) {
		$("showing").textContent = $("problem").hidden ? "Looking for swarms…" : "";
		return;
	}
	const { totals } = catalog;
	$("totals").replaceChildren(`${plural(totals.swarms, "swarm")} · ${num(totals.live)} live · ${plural(totals.posts, "post")} · ${money(totals.cost)}`);

	const words = filters.q.toLowerCase().split(/\s+/).filter(Boolean);
	const matches = s =>
		(!filters.project || s.projectKey === filters.project) &&
		(filters.status === "all" || statusOf(s).filter === filters.status) &&
		words.every(w => text.get(s.id).includes(w));
	const all = filters.view === "all" ? catalog.groups.flatMap(g => g.generations.map(lone)) : catalog.groups;
	const shown = all.map(group => ({ group, hits: new Set(group.generations.filter(matches).map(s => s.id)) })).filter(x => x.hits.size);
	const rank = RANK[filters.sort];
	shown.sort((a, b) => rank(b.group) - rank(a.group) || b.group.updatedAt - a.group.updatedAt);

	$("swarms").replaceChildren(...shown.map(({ group, hits }) => card(group, hits)));
	const grouped = filters.view === "grouped" && totals.swarms > catalog.groups.length;
	const unit = grouped ? "group" : "swarm";
	const found = shown.length < all.length ? `${num(shown.length)} of ${plural(all.length, unit)}` : grouped ? `${plural(totals.swarms, "swarm")} in ${plural(all.length, unit)}` : plural(all.length, unit);
	$("showing").replaceChildren(...(all.length ? [`Showing ${found}. Scanned `, ago(catalog.scannedAt), "."] : []));
	drawEmpty(all.length > 0, shown.length > 0);
}

function drawControls() {
	if ($("q").value !== filters.q) $("q").value = filters.q;
	$("sort").value = filters.sort;
	for (const id of ["status", "view"]) for (const b of $(id).children) b.setAttribute("aria-pressed", String(b.dataset.value === filters[id]));
	if (!catalog) return;
	// A project from the address that this scan doesn't have would hide everything without saying why.
	const present = new Set(catalog.groups.flatMap(g => g.generations.map(s => s.projectKey)));
	const projects = catalog.projects.filter(p => present.has(p.key));
	if (filters.project && !present.has(filters.project)) {
		filters.project = "";
		writeAddress();
	}
	$("project").replaceChildren(h("option", { value: "" }, "All projects"), ...projects.map(p => h("option", { value: p.key }, p.label)));
	$("project").value = filters.project;
	const box = $("scratch");
	box.hidden = !catalog.scratchCount;
	box.firstElementChild.checked = catalog.includeScratch;
	box.lastElementChild.textContent = `Show scratch (${num(catalog.scratchCount)})`;
}

function drawEmpty(any, some) {
	const slot = $("empty");
	slot.hidden = some;
	if (some) return;
	const art = h("img", { src: "/assets/adrift.webp", width: 640, height: 480, alt: "" });
	if (any) slot.replaceChildren(art, h("h2", null, "No swarm matches"), h("p", null, "Try fewer words, or another status or project."), button("Clear filters", () => set({ q: "", project: "", status: "all" })));
	else slot.replaceChildren(art, h("h2", null, "No swarms here yet"), h("p", null, "Nothing was found under ", h("code", null, catalog.root), catalog.projectFilter && ` for project “${catalog.projectFilter}”`, "."), catalog.scratchCount && !catalog.includeScratch ? h("p", null, `${plural(catalog.scratchCount, "scratch swarm")} hidden.`) : null);
}

const dayFmt = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
const day = ts => (ts ? h("time", { datetime: new Date(ts).toISOString() }, dayFmt.format(ts)) : h("span"));
const link = id => `/s/${encodeURIComponent(id)}/`;
/** Summaries are often posts: their emphasis and code marks would only be noise here. */
const plain = text => text.replace(/\*\*|`/g, "");
const badge = x => h("span", { class: `badge ${statusOf(x).tone}` }, statusOf(x).label);

/** Model names without their providers, the first few. */
function modelNames(models) {
	const names = [...new Set(models.map(m => m.slice(m.lastIndexOf("/") + 1)))];
	return names.length > 3 ? `${names.slice(0, 3).join(", ")} +${names.length - 3}` : names.join(", ");
}

function card(group, hits) {
	const latest = group.generations.find(s => s.id === group.latestId) ?? group.generations[0];
	const many = group.generations.length > 1;
	const roles = Object.entries(latest.roles).filter(([, n]) => n).map(([role, n]) => plural(n, role));
	const unknown = group.generations.find(s => s.spendUnknown)?.spendUnknown;
	const figure = (name, value, title) => h("div", { title }, h("dt", null, name), h("dd", null, value));
	return h(
		"article",
		{ class: "swarm", "data-id": group.id, "data-status": group.live ? "live" : group.status },
		avatar(latest.id, "worker", statusOf(group).pose),
		h(
			"div",
			{ class: "swarm-body" },
			h("div", { class: "swarm-title" }, h("h2", null, h("a", { class: "swarm-link", href: link(latest.id) }, group.title || "Untitled swarm")), badge(group), group.scratch && h("span", { class: "badge" }, "Scratch")),
			group.summary && h("p", { class: "swarm-summary" }, plain(group.summary)),
			h(
				"p",
				{ class: "swarm-facts" },
				h("span", { class: "swarm-project" }, group.project),
				filters.view === "all" && h("span", null, `g${latest.generation}`),
				h("span", null, group.live ? "Active " : "Ended ", ago(group.updatedAt)),
				latest.durationMs > 0 && h("span", null, `Ran ${duration(latest.durationMs)}`),
				latest.members > 0 && h("span", { title: roles.join(", ") }, plural(latest.members, "member")),
				latest.failed > 0 && h("span", { class: "fault" }, `${num(latest.failed)} failed`),
				latest.models.length > 0 && h("span", { title: latest.models.join(", ") }, modelNames(latest.models)),
			),
		),
		h("dl", { class: "figures" }, figure("Posts", num(group.totalPosts)), figure("Tokens", num(group.totalTokens)), figure("Spend", `${money(group.totalCost)}${unknown ? "+" : ""}`, unknown)),
		many && generations(group, hits, hits.has(latest.id)),
	);
}

/** The older generations, folded unless one of them is the reason the group is listed. */
function generations(group, hits, latestHit) {
	const sessions = new Set(group.generations.map(s => s.sessionId)).size > 1;
	const id = `gens-${group.id}`;
	const list = h(
		"ol",
		{ class: "gens", id },
		group.generations.map(s =>
			h(
				"li",
				null,
				h(
					"a",
					{ class: "gen", href: link(s.id), "data-hit": !latestHit && hits.has(s.id) },
					h("b", null, `g${s.generation}`),
					badge(s),
					h("span", { class: "gen-title", title: s.title }, s.title || "Untitled swarm", sessions && h("small", null, `session ${s.sessionId.slice(0, 13)}`)),
					h("span", { class: "gen-posts" }, plural(s.posts, "post")),
					day(s.updatedAt),
				),
			),
		),
	);
	const slot = h("div", { class: "swarm-gens" });
	const toggle = button(plural(group.generations.length, "generation"), () => {
		toggled.set(group.id, list.hidden);
		show(list.hidden);
	}, { class: "quiet gens-toggle", "aria-controls": id });
	const show = open => {
		list.hidden = !open;
		slot.toggleAttribute("data-open", open);
		toggle.setAttribute("aria-expanded", String(open));
	};
	slot.append(toggle, list);
	show(toggled.get(group.id) ?? !latestHit);
	return slot;
}

// --- Wiring --------------------------------------------------------------------------------------

$("filters").addEventListener("submit", e => e.preventDefault());
$("q").addEventListener("input", e => set({ q: e.target.value }));
for (const id of ["project", "sort"]) $(id).addEventListener("change", e => set({ [id]: e.target.value }));
for (const id of ["status", "view"]) {
	$(id).addEventListener("click", e => {
		const value = e.target.closest("button")?.dataset.value;
		if (value) set({ [id]: value });
	});
}
$("scratch").firstElementChild.addEventListener("change", e => {
	scratch = e.target.checked;
	writeAddress();
	load();
});
$("refresh").addEventListener("click", () => load(true));
$("retry").addEventListener("click", () => load());
bindTheme($("theme"));
setInterval(refreshAgo, 30_000);
readAddress();
draw();
load();
