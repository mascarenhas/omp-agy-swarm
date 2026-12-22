// Runs before first paint. The resolved mode lives on <html data-mode>; the choice is stored.
(() => {
	const KEY = "swarm-board-theme";
	const CHOICES = ["system", "light", "dark"];
	const dark = matchMedia("(prefers-color-scheme: dark)");
	let choice = "system";
	try {
		const saved = localStorage.getItem(KEY);
		if (CHOICES.includes(saved)) choice = saved;
	} catch {}

	const apply = () => {
		const mode = choice === "system" ? (dark.matches ? "dark" : "light") : choice;
		if (document.documentElement.dataset.mode === mode) return;
		document.documentElement.dataset.mode = mode;
		dispatchEvent(new CustomEvent("modechange", { detail: mode }));
	};
	dark.addEventListener("change", apply);
	apply();

	window.boardTheme = {
		get choice() {
			return choice;
		},
		next() {
			choice = CHOICES[(CHOICES.indexOf(choice) + 1) % CHOICES.length];
			try {
				localStorage.setItem(KEY, choice);
			} catch {}
			apply();
			return choice;
		},
	};
})();
