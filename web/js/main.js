// Starts the board and connects its parts: routes, header, drawer and the shared click handling.

import { assignTowels, forgetTowels } from "./capy.js";
import { Drawer } from "./drawer.js";
import { money, num, refreshAgo } from "./dom.js";
import { Feed } from "./feed.js";
import { Graph } from "./graph.js";
import { Members } from "./members.js";
import { attentionCount, actionControl, Overview } from "./overview.js";
import { Raw } from "./raw.js";
import { Spring } from "./spring.js";
import { Store } from "./store.js";

const $ = id => document.getElementById(id);
const store = new Store();
let toastTimer;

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
	$("link").firstElementChild.textContent = LINK_TEXT[link];
	$("link").dataset.link = link;
	$("offline").hidden = link !== "offline";
	if (link === "offline") $("offline-text").textContent = store.state ? "The board stopped or the connection dropped. What's on screen is the last state it sent." : "The board isn't answering. It may have been stopped in omp.";
}
store.on("link", showLink);
showLink(store.link);
$("retry").addEventListener("click", () => store.connect());

const themeButton = $("theme");
const showTheme = () => {
	const { choice } = window.boardTheme;
	themeButton.lastElementChild.textContent = `Theme: ${choice}`;
};
themeButton.addEventListener("click", () => {
	window.boardTheme.next();
	showTheme();
});
showTheme();

addEventListener("hashchange", route);
setInterval(refreshAgo, 30_000);
route();
store.start();
