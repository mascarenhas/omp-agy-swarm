// The narrator's own page: view.html in a sandboxed frame. The frame can only send messages, and
// each one is checked here before anything happens.

import { button, h } from "./dom.js";
import { BASE } from "./store.js";

const TOKENS = {
	"--background": "--page",
	"--foreground": "--ink",
	"--card": "--paper",
	"--card-foreground": "--ink",
	"--card-border": "--rule",
	"--border": "--rule",
	"--primary": "--water-ink",
	"--muted-foreground": "--faint",
	"--error": "--alarm",
	"--font-family": "--sans",
	"--editor-font-family": "--mono",
};

function theme() {
	const style = getComputedStyle(document.documentElement);
	const out = { "color-scheme": style.colorScheme };
	for (const [name, token] of Object.entries(TOKENS)) out[name] = style.getPropertyValue(token).trim();
	return out;
}

export class NarratorPage {
	#store;
	#nav;
	#frame;
	#key;
	#sent = "";
	#on = false;

	constructor(store, nav) {
		this.#store = store;
		this.#nav = nav;
		this.pick = button("Give feedback", () => this.#picking(this.pick.getAttribute("aria-pressed") !== "true"), { "aria-pressed": "false" });
		this.hint = h("span", { class: "hint", role: "status" });
		this.holder = h("div", { class: "narrator-holder" });
		this.el = h("div", { class: "narrator", hidden: true }, h("div", { class: "narrator-bar" }, this.pick, this.hint), this.holder);
		this.#buildFeedback();
		store.on("view", () => this.refresh());
		addEventListener("modechange", () => this.#send({ type: "theme", theme: theme() }));
		addEventListener("message", e => {
			if (this.#frame && e.source === this.#frame.contentWindow && e.data && typeof e.data === "object") this.#receive(e.data);
		});
	}

	toggle(on) {
		if (this.#on === on) return;
		this.#on = on;
		this.el.hidden = !on;
		this.#store.want("view", on);
		if (on) this.refresh();
		else this.#drop();
	}

	#drop() {
		this.#frame?.remove();
		this.#frame = undefined;
		this.#key = undefined;
		this.#picking(false);
	}

	refresh() {
		const { state, narrator, members, head } = this.#store;
		if (!this.#on || !narrator || !state?.narratorPage) return;
		const payload = { view: narrator, meta: { head, members: [...members.values()].map(m => ({ name: m.name, role: m.role, status: m.killed ? "killed" : m.failure ? "failed" : m.state })) } };
		const json = JSON.stringify(payload);
		if (this.#key !== state.narratorPage) {
			this.#drop();
			this.hint.textContent = "";
			this.#key = state.narratorPage;
			this.#frame = h("iframe", { title: "Narrator's page", sandbox: "allow-scripts", referrerpolicy: "no-referrer", name: JSON.stringify({ ...payload, theme: theme() }), src: `${BASE}/narrator-page?${new URLSearchParams({ key: this.#key })}` });
			// Changes that land while the page is loading are sent again once it can hear them.
			this.#frame.addEventListener("load", () => this.#send({ type: "data", ...JSON.parse(this.#sent) }));
			this.holder.replaceChildren(this.#frame);
		} else if (json !== this.#sent) {
			this.#send({ type: "data", ...payload });
		}
		this.#sent = json;
	}

	/** The frame has an opaque origin, so there is no origin to name; the window is the address. */
	#send(message) {
		this.#frame?.contentWindow?.postMessage(message, "*");
	}

	#receive(m) {
		if (m.type === "navigate") this.#navigate(m.action);
		else if (m.type === "feedback" && typeof m.id === "string") this.#feedback(m.id);
		else if (m.type === "problem") this.hint.textContent = `The page reported an error: ${String(m.text).slice(0, 200)}`;
	}

	/** Only a click inside the frame may move the reader; a page can't act on its own or on a click elsewhere. */
	#clicked() {
		return navigator.userActivation.isActive && document.activeElement === this.#frame;
	}

	#navigate(action) {
		if (!this.#clicked() || !action || typeof action !== "object") return;
		this.#nav.follow({ type: action.type, target: action.target });
	}

	#picking(on) {
		this.pick.setAttribute("aria-pressed", String(on));
		this.hint.textContent = on ? "Choose the part of the page you want to comment on." : "";
		this.#send({ type: "pick", on });
	}

	#buildFeedback() {
		this.words = h("textarea", { rows: "3", "aria-label": "Your feedback", oninput: () => this.#compose() });
		this.command = h("output", { class: "command" });
		this.copied = h("span", { role: "status" });
		this.dialog = h(
			"dialog",
			{ class: "feedback", "aria-labelledby": "feedback-title" },
			h("h2", { id: "feedback-title" }, "Feedback for the narrator"),
			h("p", null, "This board is read-only. Ask the coordinator in your omp session to post this:"),
			this.words,
			this.command,
			h("div", { class: "actions" }, button("Copy post", async () => {
				try {
					await navigator.clipboard.writeText(this.command.textContent);
					this.copied.textContent = "Copied.";
				} catch {
					getSelection().selectAllChildren(this.command);
					this.copied.textContent = "Selected. Press Ctrl+C or ⌘C to copy.";
				}
			}), button("Close", () => this.dialog.close(), { class: "quiet" }), this.copied),
		);
		document.body.append(this.dialog);
	}

	#feedback(id) {
		if (!this.#clicked() || this.dialog.open) return;
		this.#picking(false);
		this.card = /^[a-z0-9-]{1,40}$/.test(id) ? id : "";
		this.words.value = "";
		this.copied.textContent = "";
		this.#compose();
		this.dialog.showModal();
	}

	#compose() {
		// The literal words the narrator listens for, whatever its own member name is.
		this.command.textContent = `@narrator user feedback: ${this.card ? `on card ${this.card}: ` : ""}${this.words.value.trim() || "…"}`;
	}
}
