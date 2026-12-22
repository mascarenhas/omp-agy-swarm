// Sent inline ahead of view.html inside a sandboxed frame with no network and no origin. It
// gives the page `window.narrator`; everything that leaves the frame is a message the board checks.
(() => {
	let boot = {};
	try {
		// The board names the frame with its first data, so scripts can read it while loading.
		boot = JSON.parse(window.name);
	} catch {}
	window.name = "";
	let data = boot.view ?? {};
	let meta = boot.meta ?? { head: 0, members: [] };
	let picking = false;
	const listeners = new Set();
	const send = message => parent.postMessage(message, "*");
	const tell = fn => {
		try {
			fn(data, meta);
		} catch (err) {
			console.error(err);
			send({ type: "problem", text: String(err) });
		}
	};
	const dress = theme => {
		for (const [name, value] of Object.entries(theme ?? {})) document.documentElement.style.setProperty(name, value);
	};

	dress(boot.theme);
	const base = document.createElement("style");
	base.textContent =
		"html{background:var(--background);color:var(--foreground);font:15px/1.5 var(--font-family)}" +
		"body{margin:16px}:root[data-picking] [data-narrator-id]{outline:2px dashed var(--primary);outline-offset:3px;cursor:pointer}";
	document.head.append(base);

	addEventListener("error", e => send({ type: "problem", text: String(e.message) }));
	addEventListener("message", e => {
		if (e.source !== parent || !e.data) return;
		if (e.data.type === "data") {
			data = e.data.view;
			meta = e.data.meta;
			for (const fn of listeners) tell(fn);
		} else if (e.data.type === "theme") {
			dress(e.data.theme);
		} else if (e.data.type === "pick") {
			picking = e.data.on === true;
			document.documentElement.toggleAttribute("data-picking", picking);
		}
	});
	addEventListener(
		"click",
		e => {
			const item = picking && e.target instanceof Element ? e.target.closest("[data-narrator-id]") : null;
			if (!item) return;
			e.preventDefault();
			e.stopImmediatePropagation();
			send({ type: "feedback", id: item.getAttribute("data-narrator-id") });
		},
		true,
	);

	window.narrator = Object.freeze({
		get data() {
			return data;
		},
		get meta() {
			return meta;
		},
		/** Calls `fn(view, meta)` now and after every change. Returns a function that stops it. */
		onData(fn) {
			listeners.add(fn);
			tell(fn);
			return () => listeners.delete(fn);
		},
		navigate(action) {
			send({ type: "navigate", action: { type: action?.type, target: action?.target } });
		},
		feedback(id) {
			send({ type: "feedback", id: String(id ?? "") });
		},
	});
})();
