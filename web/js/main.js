// Starts the board and connects its parts: routes, header, drawer and the shared click handling.

import { assignTowels, forgetTowels } from "./capy.js";
import { Drawer } from "./drawer.js";
import { bindTheme, h, money, num, refreshAgo, section } from "./dom.js";
import { Feed } from "./feed.js";
import { Graph } from "./graph.js";
import { Members } from "./members.js";
import { attentionCount, actionControl, Overview } from "./overview.js";
import { Raw } from "./raw.js";
import { Spring } from "./spring.js";
import { BASE, Store } from "./store.js";

const $ = id => document.getElementById(id);
const store = new Store();
let toastTimer;
/** What the standalone viewer says about this board; undefined on the live board. */
let viewer;
let viewerRun = 0;

const nav = {
	go(tab, arg) {
		const hash = `#/${tab}${arg ? `/${arg}` : ""}`;
		if (location.hash === hash) route();
		else location.hash = hash;
	},
	jump(seq) {
		drawer.dialog.close();
		reel.close();
		this.go("board", seq);
	},
	member(name) {
		if (store.members.has(name)) drawer.openMember(name);
	},
	posts(filter) {
		drawer.dialog.close();
		feed.filter({ channel: "", author: "", mention: "", q: "", controls: true, ...filter });
		this.go("board");
	},
	/** Follows a narrator action exactly as a click on the Overview's own control would. */
	follow(action) {
		const el = actionControl({ ...action, label: "" });
		if (!el) return;
		el.hidden = true;
		document.body.append(el);
		el.click();
		el.remove();
	},
	badge(tab, n) {
		const el = document.querySelector(`.tabs [data-goto="${tab}"] .count`);
		el.hidden = n <= 0;
		el.textContent = n > 99 ? "99+" : String(n);
	},
	toast(text) {
		const el = $("toast");
		el.textContent = text;
		el.hidden = false;
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => {
			el.hidden = true;
		}, 5000);
	},
};

// Towels are handed out before any view draws a member.
store.on("state", () => assignTowels([...store.members.values()]));
store.on("restart", forgetTowels);

new Spring($("spring"), store);
const overview = new Overview($("view-overview"), store, nav);
const feed = new Feed($("view-board"), store, nav);
const drawer = new Drawer(store, overview.ctx);
const { reel } = overview;
const views = {
	overview,
	board: feed,
	members: new Members($("view-members"), store),
	graph: new Graph($("view-graph"), store, nav),
	raw: new Raw($("view-raw"), store),
};
let current;

function route() {
	const [, name = "", arg = ""] = location.hash.split("/");
	const tab = Object.hasOwn(views, name) ? name : "overview";
	if (tab !== current) {
		if (current) {
			views[current].hide?.();
			$(`view-${current}`).hidden = true;
		}
		current = tab;
		$(`view-${tab}`).hidden = false;
		for (const a of document.querySelectorAll(".tabs a")) {
			if (a.dataset.goto === tab) a.setAttribute("aria-current", "page");
			else a.removeAttribute("aria-current");
		}
		views[tab].show?.(Number(arg) || undefined);
	} else if (tab === "board" && arg) feed.jump(Number(arg));
}

document.addEventListener("click", e => {
	if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
	const el = e.target.closest?.("[data-jump], [data-member], [data-file], button[data-author]");
	if (!el) return;
	const { jump, member, file, author } = el.dataset;
	if (jump) {
		e.preventDefault();
		nav.jump(Number(jump));
	} else if (member) nav.member(member);
	else if (file) drawer.openFile(file);
	else nav.posts({ author });
});

store.on("state", () => {
	const { title, counts, outcome, spend } = store.state;
	const tally = ["working", "waiting", "stopped", "failed"].filter(k => counts[k]).map(k => `${counts[k]} ${k}`).join(", ");
	const doing = outcome ? outcome.value.replace(/_/g, " ") : tally || "No workers yet";
	$("title").textContent = title || "Untitled swarm";
	document.title = title ? `${title} · swarm` : "Swarm board";
	$("status-line").textContent = `${doing} · ${money(spend.cost)}${spend.ceiling ? ` of ${money(spend.ceiling)}` : ""} · ${num(spend.tokens)} tokens`;
});
store.on("overview", () => nav.badge("overview", attentionCount(store.overview)));

const LINK_TEXT = { connecting: "Connecting", live: "Live", polling: "Live (polling)", offline: "Offline" };
function showLink(link) {
	const connected = link === "live" || link === "polling";
	$("link").firstElementChild.textContent = viewer && connected ? (viewer.live ? "Live (read-only)" : "Archive") : LINK_TEXT[link];
	$("link").dataset.link = link;
	$("offline").hidden = link !== "offline";
	if (link === "offline") $("offline-text").textContent = store.state ? "The board stopped or the connection dropped. What's on screen is the last state it sent." : `The board isn't answering. It may have been stopped${viewer ? "" : " in omp"}.`;
}
store.on("link", link => {
	const back = $("link").dataset.link === "offline";
	showLink(link);
	if (back) refreshViewer();
});
showLink(store.link);
$("retry").addEventListener("click", () => store.connect());

/** The other generations of this swarm; choosing one opens it on the same tab. */
function generationPicker({ id, generations }) {
	const pick = h("select", { "aria-label": "Generation", "data-focus": "generation" }, generations.map(g => h("option", { value: g.id, selected: g.id === id }, `g${g.generation} · ${g.title || "Untitled swarm"}${g.live ? " (live)" : ""}`)));
	pick.addEventListener("change", () => {
		const to = pick.value;
		pick.value = id; // Coming back to this page must not show the other one's name.
		location.href = `/s/${encodeURIComponent(to)}/#/${location.hash.split("/")[1] ?? ""}`;
	});
	return pick;
}

/**
 * In the standalone viewer: where this board came from, whether it still runs, and the way to the
 * others. Asked again whenever that may have changed; only the latest question's answer counts.
 */
async function refreshViewer() {
	const run = ++viewerRun;
	let body;
	try {
		const res = await fetch(`${BASE}/api/context`);
		if (!res.ok) return;
		body = await res.json();
	} catch {
		return; // The store reports a dead server.
	}
	if (run !== viewerRun || !body.readonly) return;
	viewer = body;
	section($("archive-bar"), body, () => [
		body.catalog && h("a", { class: "archive-home", href: "/", "data-focus": "home" }, "← All swarms"),
		body.project && h("span", { class: "archive-project" }, body.project),
		body.generations.length > 1 && generationPicker(body),
		h("span", { class: `badge archive-badge${body.live ? " done" : ""}` }, body.live ? "Live" : "Archive"),
	]);
	$("link").toggleAttribute("data-archive", !body.live);
	showLink(store.link);
}
store.on("context", refreshViewer);
store.on("restart", refreshViewer);

bindTheme($("theme"));

addEventListener("hashchange", route);
setInterval(refreshAgo, 30_000);
route();
store.start();
refreshViewer();
