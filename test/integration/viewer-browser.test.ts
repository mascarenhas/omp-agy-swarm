// The standalone viewer in a real browser: the catalog page, and the board pages it opens for
// swarms that exist only on disk. Needs playwright-core and an installed Chrome or Chromium;
// without one the suite is skipped, loudly. SAVE_SHOTS=1 also saves screenshots, to SHOTS_DIR or
// else omp-swarm-ui-shots in the temp folder.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";
import { acquireLease, type Lease } from "../../src/board/lock.ts";
import type { BoardRecord, MemberRecord, RosterFile, TaskRole } from "../../src/board/types.ts";
import { type CatalogResponse, SwarmCatalog } from "../../src/ui/catalog.ts";
import { ViewerServer } from "../../src/ui/web/viewer-server.ts";
import { REPO } from "../helpers/harness.ts";

const CHROME = [
	process.env.CHROME_PATH,
	`${process.env.HOME}/.local/bin/google-chrome`,
	"/usr/bin/google-chrome",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
].find(p => p && existsSync(p));
if (!CHROME) console.warn("\n*** viewer-browser tests SKIPPED: no Chrome or Chromium found (set CHROME_PATH) ***\n");

const SHOTS_DIR = process.env.SAVE_SHOTS === "1" ? process.env.SHOTS_DIR || join(tmpdir(), "omp-swarm-ui-shots") : undefined;

// A 1×1 PNG.
const PNG = Buffer.from(
	"89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c631060600000003400113f680e740000000049454e44ae426082",
	"hex",
);
const WAIT = { timeout: 10_000 };
const WEB = join(REPO, "web");
const HOUR = 3_600_000;
const XSS = '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>';

interface FakeMember {
	name: string;
	role?: TaskRole;
	model?: string;
	/** Steps of its saved transcript. */
	steps?: string[];
}

interface FakeSwarm {
	sid: string;
	title: string;
	/** `[author, text]`, an hour apart at most and ending at `endedAt`. */
	posts: [string, string][];
	members: FakeMember[];
	endedAt: number;
	cost: number;
	outcome?: string;
	/** Where its coordinator worked; the last folder names the project. */
	cwd?: string;
}

const iso = (ts: number) => new Date(ts).toISOString();

function transcript(path: string, id: string, steps: readonly string[], at: number): void {
	const lines: object[] = [{ type: "session", version: 3, id, timestamp: iso(at), cwd: "/work" }];
	steps.forEach((text, i) => lines.push({ type: "message", id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp: iso(at + i * 1000), message: { role: "assistant", content: [{ type: "text", text }] } }));
	writeFileSync(path, `${lines.map(l => JSON.stringify(l)).join("\n")}\n`);
}

/** Writes what a swarm leaves behind in its directory. */
function writeSwarm(dir: string, s: FakeSwarm): void {
	mkdirSync(join(dir, "sessions"), { recursive: true });
	const startedAt = s.endedAt - HOUR;
	const members: Record<string, MemberRecord> = {};
	const add = (name: string, role: MemberRecord["role"], model: string, session: string | null, seq: number) => {
		members[name] = {
			role,
			conversation_id: role === "coordinator" ? s.sid : `conv-${name}`,
			model,
			effort: "high",
			added_by: role === "coordinator" ? "" : "coordinator",
			channels: null,
			session_file: session,
			workspace: { mode: "inherit", path: s.cwd ?? "/home/me/Code/titan" },
			wake_mode: "mentions",
			last_read_seq: s.posts.length,
			last_nudged_seq: 0,
			pending_delivery: null,
			killed: false,
			brief_seq: seq,
			stats: { steps: 3, tokens: 1000, cost: 0 },
		};
	};
	add("coordinator", "coordinator", "google/gemini-4-neon", null, 0);
	for (const m of s.members) {
		add(m.name, m.role ?? "worker", m.model ?? "anthropic/claude-opus-5-5", `${m.name}.jsonl`, 1);
		transcript(join(dir, "sessions", `${m.name}.jsonl`), `conv-${m.name}`, m.steps ?? [`${m.name} worked`], startedAt);
	}
	const step = HOUR / s.posts.length;
	const records: BoardRecord[] = s.posts.map(([agent, text], i) => {
		const ts = Math.round(startedAt + (i + 1) * step);
		return { seq: i + 1, agent, text, time: iso(ts).slice(0, 19).replace("T", " "), ts };
	});
	writeFileSync(join(dir, "board.jsonl"), records.map(r => `${JSON.stringify(r)}\n`).join(""));
	utimesSync(join(dir, "board.jsonl"), s.endedAt / 1000, s.endedAt / 1000); // When a board last moved is its file's time.
	const roster: RosterFile = { version: 1, id: s.sid, title: s.title, created_at: iso(startedAt), board_head: records.length, channels: [], members };
	writeFileSync(join(dir, "members.json"), JSON.stringify(roster));
	const stats = Object.fromEntries(s.members.map(m => [m.name, { role: m.role ?? "worker", model: m.model ?? "anthropic/claude-opus-5-5", effort: "high", state: s.outcome ? "waiting" : "stopped", steps: 3, tokens: 1000, cost: 0, posts: 1, failures: 0, killed: false }]));
	writeFileSync(
		join(dir, "metrics.json"),
		JSON.stringify({ sid: s.sid, title: s.title, mode: "interactive", started_at: iso(startedAt), ended_at: iso(s.endedAt), outcome: s.outcome ? { value: s.outcome, reason: "completion accepted", at: iso(s.endedAt) } : null, head: records.length, spend: { tokens: s.cost * 100_000, cost: s.cost, ceiling: null }, members: stats }),
	);
	writeFileSync(join(dir, "owner.lock"), "");
}

/** Made-up session IDs. */
const sid = (n: number) => `00000000-0000-7000-8000-00000000000${n}`;
const SID = { meta: sid(1), ship: sid(2), hostile: sid(3), scratch: sid(4) };

/** Writes a session's journal and makes its swarm folder. */
function sessionDir(root: string, bucket: string, id: string): string {
	const stem = join(root, bucket, `2026-12-01T00-00-00-000Z_${id}`);
	const dir = join(stem, "swarm");
	mkdirSync(dir, { recursive: true });
	transcript(`${stem}.jsonl`, id, ["the coordinator planned it"], Date.now() - 50 * HOUR);
	return dir;
}

function writePointer(base: string, id: string, active: number, archived: readonly string[]): void {
	const gens = archived.map((title, i) => ({ generation: i + 1, rel: i ? `swarms/${i + 1}` : ".", title, head: 3, archived_at: iso(Date.now()) }));
	writeFileSync(join(base, "current.json"), JSON.stringify({ version: 1, session_id: id, generation: active, active: `swarms/${active}`, archived: gens }));
}

/**
 * A sessions folder with a lineage of three generations (the last one live), a finished swarm with
 * everything a board can show, an interrupted one whose every text is hostile, and a scratch one.
 */
class Tree {
	readonly root = mkdtempSync(join(tmpdir(), "swarm-viewer-"));
	readonly #leases: Lease[] = [];
	readonly ship: string;

	constructor() {
		const now = Date.now();
		const meta = sessionDir(this.root, "-Code-meta", SID.meta);
		const gen = (n: number, over: Partial<FakeSwarm>): FakeSwarm => ({ sid: SID.meta, title: `Profiles, part ${n}`, posts: [["coordinator", `@writer part ${n}`], ["writer", `@coordinator [done] part ${n} landed`], ["coordinator", `[done] Part ${n} shipped`]], members: [{ name: "writer" }], endedAt: now - (4 - n) * 10 * HOUR, cost: n, outcome: "complete", cwd: "/home/me/Code/meta", ...over });
		writeSwarm(meta, gen(1, { members: [{ name: "zebra", steps: ["the zebra step"] }], posts: [["coordinator", "@zebra begin"], ["zebra", "@coordinator found the zebra crossing"]] }));
		writeSwarm(join(meta, "swarms/2"), gen(2, { outcome: "aborted" }));
		writeSwarm(join(meta, "swarms/3"), gen(3, { title: "Swarm viewer", outcome: undefined, posts: [["coordinator", "@writer build the catalog"], ["writer", "@coordinator the catalog is up"]], endedAt: now - 60_000 }));
		writePointer(meta, SID.meta, 3, ["Profiles, part 1", "Profiles, part 2"]);
		// A running session holds its base folder as well as the generation in use.
		for (const dir of [meta, join(meta, "swarms/3")]) this.#leases.push(acquireLease(dir, SID.meta));

		this.ship = sessionDir(this.root, "-Code-titan", SID.ship);
		const shot = join(this.ship, "shots/after.png");
		mkdirSync(join(this.ship, "shots"));
		writeFileSync(shot, PNG);
		writeFileSync(join(this.ship, "notes.md"), "# Release notes\n\nAll good.");
		writeSwarm(this.ship, {
			sid: SID.ship,
			title: "Ship the parser",
			posts: [
				["coordinator", "@lexer @checker split the parser work"],
				...Array.from({ length: 120 }, (_, i): [string, string] => [i % 2 ? "lexer" : "checker", `@${i % 2 ? "checker" : "lexer"} note ${i}`]),
				["lexer", `@coordinator [done] tokens are in\nScreenshot: ${shot} | after`],
				["coordinator", "Progress: **Phase 1** done\n- lexer landed"],
				["coordinator", "[done] The parser shipped with full coverage."],
			],
			members: [{ name: "lexer", steps: Array.from({ length: 130 }, (_, i) => `lexer step ${i}`) }, { name: "checker", role: "reviewer", model: "openai/gpt-6-luna" }],
			endedAt: now - 30 * HOUR,
			cost: 12.5,
			outcome: "complete",
		});
		writeFileSync(join(this.ship, "view.json"), JSON.stringify({ version: 1, headline: "The parser is out", attention: [{ id: "a", kind: "review", severity: "high", title: "Read the notes", actions: [{ type: "file", target: join(this.ship, "notes.md"), label: "The notes" }] }] }));
		writeFileSync(join(this.ship, "view.html"), `<h1 id="h"></h1><p id="origin"></p><script>narrator.onData((view, meta) => { document.getElementById("h").textContent = view.headline + " / " + meta.members.length; }); document.getElementById("origin").textContent = self.origin;</script>`);

		const hostile = sessionDir(this.root, "-Code-titan", SID.hostile);
		writeSwarm(hostile, { sid: SID.hostile, title: `${XSS} ${"unbroken_".repeat(20)}`, posts: [["coordinator", "@worker-x begin"], ["worker-x", `${XSS} ${"y".repeat(300)}`]], members: [{ name: "worker-x", model: `evil/${XSS}` }], endedAt: now - 20 * HOUR, cost: 99 });

		writeSwarm(sessionDir(this.root, "-tmp-smoke-x1", SID.scratch), { sid: SID.scratch, title: "Smoke test", cwd: "/tmp/smoke-x1", posts: [["coordinator", "[done] ok"]], members: [], endedAt: now - 40 * HOUR, cost: 0, outcome: "complete" });
	}

	close(): void {
		for (const l of this.#leases) l.release();
		rmSync(this.root, { recursive: true, force: true });
	}
}

/** What leaves the window sideways, and what a finger would miss. */
async function fits(page: Page, where: string, touch = true): Promise<void> {
	const out = await page.evaluate(touch => {
		const scrollers = ".row, .md pre, .md .table, .step pre";
		const seen = Array.from(document.querySelectorAll<HTMLElement>("body *")).filter(el => el.checkVisibility() && !el.closest("svg"));
		const wide = seen.filter(el => el.getBoundingClientRect().right > innerWidth + 1 && !el.parentElement?.closest(scrollers));
		const small = seen.filter(el => touch && el.matches("button, select, input[type=search], .tabs a, .actions a, label.check, .gen, .archive-home") && !el.closest(".md, .to, p") && el.getBoundingClientRect().height < 40);
		const name = (el: Element) => `${el.tagName}.${el.className} ${el.textContent?.slice(0, 30)}`;
		return { page: document.documentElement.scrollWidth - innerWidth, wide: wide.map(name), small: small.map(name) };
	}, touch);
	expect({ where, ...out }).toEqual({ where, page: 0, wide: [], small: [] });
}

const titles = (page: Page) => page.locator(".swarm-link").allTextContents();
const card = (page: Page, title: string) => page.locator(".swarm", { has: page.locator(".swarm-link", { hasText: title }) });

describe.skipIf(!CHROME)("standalone viewer in a browser", () => {
	let browser: Browser;
	let tree: Tree;
	let server: ViewerServer;
	let url: string;
	let page: Page;
	let problems: string[];

	const watch = (p: Page) => {
		p.on("pageerror", e => problems.push(e.message));
		p.on("console", m => {
			if (m.type() === "error") problems.push(m.text());
		});
		return p;
	};
	const catalog = async (query = "") => {
		await page.goto(`${url}${query}`);
		await page.locator("#showing", { hasText: "Scanned" }).waitFor(WAIT);
	};
	const board = async (hash = "") => {
		await page.waitForSelector('#link[data-link="live"]', WAIT);
		await page.waitForSelector("#archive-bar:not([hidden])", WAIT);
		if (hash) await page.click(`.tabs [data-goto="${hash}"]`);
	};
	const idOf = async (title: string, all = "") => {
		const body = (await (await fetch(`${url}api/catalog${all}`)).json()) as CatalogResponse;
		const found = body.groups.flatMap(g => g.generations).find(s => s.title.includes(title));
		if (!found) throw new Error(`no swarm titled ${title}`);
		return found.id;
	};
	const shoot = async (name: string) => {
		if (SHOTS_DIR) await page.screenshot({ path: join(SHOTS_DIR, `${name}.png`) });
	};

	beforeAll(async () => {
		browser = await chromium.launch({ executablePath: CHROME, headless: true, chromiumSandbox: process.env.CHROME_CI_SANDBOX === "1", timeout: 30_000 });
		tree = new Tree();
		server = new ViewerServer({ mode: "catalog", webDir: WEB, catalog: new SwarmCatalog({ root: tree.root }), extraRoots: [] });
		url = `http://127.0.0.1:${server.start(0)}/`;
	}, 45_000);
	afterAll(async () => {
		await browser?.close();
		server?.stop();
		tree?.close();
	});
	beforeEach(async () => {
		problems = [];
		page = watch(await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" }));
	});
	afterEach(async () => {
		await page.context().close();
		// Script errors, failed requests and content-policy violations fail the test they happen in.
		expect(problems).toEqual([]);
	});

	test("the catalog lists every swarm once, newest first, with its state and totals", async () => {
		await catalog();
		const shown = await titles(page);
		expect(shown.length).toBe(3);
		expect([shown[0], shown[2]]).toEqual(["Swarm viewer", "Ship the parser"]);
		expect(await page.locator("#totals").textContent()).toMatch(/^5 swarms · 1 live · \d+ posts · \$\d/);
		expect(await page.locator(".swarm > .swarm-body .badge").allTextContents()).toEqual(["Live", "Stopped", "Complete"]);
		const ship = card(page, "Ship the parser");
		expect(await ship.locator(".swarm-summary").textContent()).toBe("The parser is out");
		expect(await ship.locator(".swarm-project").textContent()).toBe("titan");
		expect(await ship.locator(".figures dd").allTextContents()).toEqual(["124", "1.3M", "$12.50"]);
		expect(await ship.locator(".swarm-facts").textContent()).toContain("2 members");
		expect(await ship.locator(".gens-toggle").count()).toBe(0);
		await fits(page, "desktop catalog", false);
	});

	test("search, status, project and sort narrow the list, and the address keeps them", async () => {
		await catalog();
		await page.fill("#q", "GPT-6 parser");
		expect(await titles(page)).toEqual(["Ship the parser"]); // Every word, over model names and titles alike.
		await page.fill("#q", "nothing like this");
		expect(await titles(page)).toEqual([]);
		await page.locator("#empty h2", { hasText: "No swarm matches" }).waitFor(WAIT);
		await page.getByRole("button", { name: "Clear filters" }).click();
		expect((await titles(page)).length).toBe(3);

		const status = async (name: string) => {
			await page.locator("#status").getByRole("button", { name, exact: true }).click();
			return (await titles(page)).map(t => t.slice(0, 12));
		};
		expect(await status("Live")).toEqual(["Swarm viewer"]);
		expect(await status("Stopped")).toEqual(["Swarm viewer", "<img src=x o"]); // The lineage has an abandoned generation.
		expect(await status("Complete")).toEqual(["Swarm viewer", "Ship the par"]);
		await status("All");

		await page.selectOption("#sort", "posts");
		expect((await titles(page))[0]).toBe("Ship the parser");
		await page.selectOption("#sort", "spend");
		expect((await titles(page))[0]).toContain("<img");
		await page.selectOption("#project", { label: "titan" });
		expect((await titles(page)).length).toBe(2);
		await page.reload();
		await page.locator("#showing", { hasText: "2 of 3" }).waitFor(WAIT);
		expect(await page.locator("#sort").inputValue()).toBe("spend");
		expect((await titles(page))[0]).toContain("<img");
		await catalog("?project=gone&sort=spend"); // A project this scan doesn't have.
		expect((await titles(page)).length).toBe(3);
		expect(new URL(page.url()).search).toBe("?sort=spend");
	});

	test("a lineage unfolds its generations, by itself when only an older one matches", async () => {
		await catalog();
		const lineage = card(page, "Swarm viewer");
		const gens = lineage.locator(".gen");
		expect(await gens.first().isVisible()).toBe(false);
		await lineage.locator(".gens-toggle").click();
		expect(await gens.locator("b").allTextContents()).toEqual(["g3", "g2", "g1"]);
		expect(await gens.locator(".badge").allTextContents()).toEqual(["Live", "Abandoned", "Complete"]);
		await lineage.locator(".gens-toggle").click();
		expect(await gens.first().isVisible()).toBe(false);

		await page.fill("#q", "zebra"); // Only a member of the first generation.
		expect(await titles(page)).toEqual(["Swarm viewer"]);
		expect(await lineage.locator(".gen[data-hit] b").allTextContents()).toEqual(["g1"]);
		await lineage.locator(".gen[data-hit]").click();
		await board("board");
		await page.locator(".post", { hasText: "zebra crossing" }).waitFor(WAIT);
		await page.goBack();
		await page.goBack();
		await lineage.locator(".gen[data-hit]").waitFor(WAIT);
		expect(await page.locator("#q").inputValue()).toBe("zebra");

		await page.fill("#q", "");
		await page.getByRole("button", { name: "All generations" }).click();
		expect(await titles(page)).toHaveLength(5);
		expect(await page.locator(".gens-toggle").count()).toBe(0);
	});

	test("scratch swarms stay out until asked for, and a refresh finds new ones", async () => {
		await catalog();
		expect(await card(page, "Smoke test").count()).toBe(0);
		await page.check('label:has-text("Show scratch (1)") input');
		await card(page, "Smoke test").waitFor(WAIT);
		await page.reload();
		await card(page, "Smoke test").waitFor(WAIT);
		// Hiding the chosen project takes it out of the address as well, or a reload would ask for it.
		await page.selectOption("#project", { label: "smoke-x1" });
		expect(new URL(page.url()).searchParams.get("project")).toBe("-tmp-smoke-x1");
		await page.uncheck("#scratch input");
		await card(page, "Smoke test").waitFor({ ...WAIT, state: "detached" });
		await card(page, "Ship the parser").waitFor(WAIT);
		expect(new URL(page.url()).search).toBe("?all=0");

		const late = join(tree.root, "-Code-late");
		writeSwarm(sessionDir(tree.root, "-Code-late", sid(5)), { sid: sid(5), title: "Arrived late", posts: [["coordinator", "[done] here"]], members: [], endedAt: Date.now() - HOUR, cost: 1, outcome: "complete" });
		try {
			await page.click("#refresh");
			await card(page, "Arrived late").waitFor(WAIT);
		} finally {
			rmSync(late, { recursive: true });
		}
		await page.click("#refresh");
		await card(page, "Arrived late").waitFor({ ...WAIT, state: "detached" });
	});

	test("an answer that fails says so, keeps the list, and can be asked for again", async () => {
		await catalog();
		await page.route(u => u.pathname === "/api/catalog", r => r.fulfill({ status: 500, body: "" }));
		await page.click("#refresh");
		await page.locator("#problem", { hasText: "HTTP 500" }).waitFor(WAIT);
		expect((await titles(page)).length).toBe(3);
		await page.unrouteAll({ behavior: "wait" });
		await page.click("#retry");
		await page.locator("#problem").waitFor({ ...WAIT, state: "hidden" });
		problems = problems.filter(p => !p.startsWith("Failed to load resource")); // The refusal itself.
	});

	test("an archived board opens from its card with every tab, transcript, frame, file and page", async () => {
		await catalog();
		await card(page, "Ship the parser").locator(".swarm-link").click();
		await board();
		expect(new URL(page.url()).pathname).toMatch(/^\/s\/[0-9a-f]{12}\/$/);
		expect(await page.locator("#title").textContent()).toBe("Ship the parser");
		expect(await page.locator("#link").textContent()).toBe("Archive");
		expect(await page.locator("#archive-bar select").count()).toBe(0); // A single generation has nothing to switch to.
		await page.locator(".headline", { hasText: "The parser is out" }).waitFor(WAIT);
		await shoot("board-archive-desktop");

		// The reel: a written update, and the screenshot posted before it.
		await page.locator(".progress .reel-caption", { hasText: "Phase 1 done" }).waitFor(WAIT);
		await page.locator(".progress .reel-prev").click();
		await page.waitForFunction(() => (document.querySelector<HTMLImageElement>(".progress .reel-pane img")?.naturalWidth ?? 0) > 0, undefined, WAIT);
		const drawer = page.locator(".drawer[open]");
		await page.getByRole("button", { name: "The notes" }).click();
		await drawer.locator(".md h3", { hasText: "Release notes" }).waitFor(WAIT);
		await page.keyboard.press("Escape");

		await page.getByRole("button", { name: "Narrator's page" }).click();
		const frame = page.frameLocator(".narrator iframe");
		await frame.locator("#h", { hasText: "The parser is out / 3" }).waitFor(WAIT);
		expect(await frame.locator("#origin").textContent()).toBe("null");
		expect(await page.locator(".narrator iframe").getAttribute("sandbox")).toBe("allow-scripts");
		await page.getByRole("button", { name: "Board overview" }).click();

		await page.click('.spot[data-member="lexer"]');
		await drawer.getByText("lexer step 129", { exact: true }).waitFor(WAIT);
		await drawer.getByRole("button", { name: "Load older" }).click();
		await drawer.getByText("lexer step 0", { exact: true }).waitFor(WAIT);
		await page.keyboard.press("Escape");
		await page.click('.spot[data-member="coordinator"]');
		await drawer.getByText("the coordinator planned it").waitFor(WAIT);
		await page.keyboard.press("Escape");

		await board("board");
		const last = page.locator(".post", { hasText: "shipped with full coverage" });
		await last.waitFor(WAIT);
		// The bar above the header takes its room from the feed, not from the feed's last lines.
		const bottom = await last.evaluate(el => el.getBoundingClientRect().bottom);
		expect(bottom).toBeLessThanOrEqual(900);
		expect(await page.locator(".feed-scroll").evaluate(el => el.getBoundingClientRect().bottom)).toBe(900);
		await board("members");
		expect(await page.locator(".group.reviewer .open").allTextContents()).toEqual(["checker"]);
		await board("graph");
		await page.locator('.edge-line[data-from="lexer"][data-to="checker"]').waitFor(WAIT);
		await board("raw");
		await page.locator(".raw-line", { hasText: "Phase 1" }).waitFor(WAIT);
		await page.click('.raw [data-kind="members"]');
		await page.locator(".raw-text pre", { hasText: SID.ship }).waitFor(WAIT);

		await page.click(".archive-home");
		await page.locator("#showing", { hasText: "Scanned" }).waitFor(WAIT);
	}, 25_000);

	test("the generation picker opens a sibling on the same tab and tells live from archived", async () => {
		await page.goto(`${url}s/${await idOf("Swarm viewer")}/`);
		await board("members");
		expect(await page.locator("#link").textContent()).toBe("Live (read-only)");
		const pick = page.locator("#archive-bar select");
		expect(await pick.locator("option").allTextContents()).toEqual(["g3 · Swarm viewer (live)", "g2 · Profiles, part 2", "g1 · Profiles, part 1"]);
		await pick.selectOption({ index: 2 });
		await page.locator("#title", { hasText: "Profiles, part 1" }).waitFor(WAIT);
		await board();
		expect(new URL(page.url()).hash).toBe("#/members");
		expect(await page.locator("#link").textContent()).toBe("Archive");
		expect(await pick.inputValue()).toBe(await idOf("Profiles, part 1"));
		await page.locator('.person[data-name="zebra"]').waitFor(WAIT);
	});

	test("an open board turns into an archive, with a way to its successor, when the swarm moves on", async () => {
		const root = mkdtempSync(join(tmpdir(), "swarm-viewer-rotate-"));
		const base = sessionDir(root, "-Code-meta", sid(6));
		const gen = (n: number): FakeSwarm => ({ sid: sid(6), title: `Round ${n}`, posts: [["coordinator", "@writer begin"]], members: [{ name: "writer" }], endedAt: Date.now() - 60_000, cost: 1, cwd: "/home/me/Code/meta" });
		writeSwarm(base, gen(1));
		const leases = [acquireLease(base, sid(6))];
		const rotating = new ViewerServer({ mode: "catalog", webDir: WEB, catalog: new SwarmCatalog({ root }), extraRoots: [] });
		try {
			await page.goto(`http://127.0.0.1:${rotating.start(0)}/`);
			await card(page, "Round 1").locator(".swarm-link").click();
			await board("board");
			await page.locator("#link", { hasText: "Live (read-only)" }).waitFor(WAIT);
			expect(await page.locator("#archive-bar select").count()).toBe(0);
			await page.evaluate(() => Reflect.set(window, "sameLoad", true));

			// As `swarm new` does it: the session keeps the base folder's lease, and nothing is posted here.
			const next = join(base, "swarms/2");
			writeSwarm(next, gen(2));
			leases.push(acquireLease(next, sid(6)));
			writePointer(base, sid(6), 2, ["Round 1"]);

			const pick = page.locator("#archive-bar select");
			await pick.waitFor(WAIT);
			await page.locator("#link", { hasText: /^Archive$/ }).waitFor(WAIT);
			expect(await pick.locator("option").allTextContents()).toEqual(["g2 · Round 2 (live)", "g1 · Round 1"]);
			expect(await pick.locator("option:checked").textContent()).toBe("g1 · Round 1");
			expect(await page.evaluate(() => Reflect.get(window, "sameLoad"))).toBe(true);
			await pick.selectOption({ index: 0 });
			await page.locator("#title", { hasText: "Round 2" }).waitFor(WAIT);
			await page.locator("#link", { hasText: "Live (read-only)" }).waitFor(WAIT);
			await page.goto("about:blank");
		} finally {
			rotating.stop();
			for (const l of leases) l.release();
			rmSync(root, { recursive: true, force: true });
		}
	}, 25_000);

	test("an answer asked for before a restart is dropped, however new it looks", async () => {
		await catalog();
		// The page's own store, with the server's side of the conversation played by hand.
		const seen = await page.evaluate(async path => {
			const { Store, StaleBoard } = await import(path);
			const asked: string[] = [];
			const answers: ((body: object) => void)[] = [];
			let stream: EventTarget | undefined;
			Reflect.set(window, "EventSource", class extends EventTarget {
				constructor() {
					super();
					stream = this;
				}
				close() {}
			});
			Reflect.set(window, "fetch", (url: URL) => {
				asked.push(url.pathname);
				return new Promise(resolve => answers.push(body => resolve(new Response(JSON.stringify(body)))));
			});
			const settle = () => new Promise(resolve => setTimeout(resolve, 20));
			const at = (epoch: string, rev: number) => ({ epoch, head: 1, revs: { state: rev, overview: rev } });
			const tick = (epoch: string, rev: number) => {
				stream?.dispatchEvent(new MessageEvent("tick", { data: JSON.stringify(at(epoch, rev)) }));
				return settle();
			};
			/** Answers the first request still waiting for `name`. */
			const answer = (name: string, body: object) => {
				const i = asked.indexOf(`/api/${name}`);
				asked[i] = "";
				answers[i]?.(body);
				return settle();
			};
			const state = (epoch: string, rev: number) => ({ ...at(epoch, rev), full: true, members: [] });
			const overview = (epoch: string, goal: string) => ({ epoch, goal, attention: [] });

			const store = new Store();
			const drawn: string[] = [];
			store.on("overview", () => drawn.push(store.overview.goal));
			store.connect();
			const early = store.get("/api/messages").then(() => "accepted", (err: unknown) => (err instanceof StaleBoard ? "dropped" : String(err))); // No epoch is known yet.
			await tick("a", 3);
			await answer("state", state("a", 3));
			await tick("b", 1); // The overview of "a" is still on its way.
			await answer("state", state("b", 1));
			await answer("overview", overview("a", "old"));
			await answer("overview", overview("b", "new"));
			await answer("messages", { epoch: "a", items: [] });
			await tick("b", 2);
			await answer("overview", overview("b", "newer"));
			return { epoch: store.epoch, drawn, early: await early };
		}, "/js/store.js");
		expect(seen).toEqual({ epoch: "b", drawn: ["new", "newer"], early: "dropped" });
	});

	test("hostile titles, posts and model names are only ever text", async () => {
		await catalog();
		const hostile = card(page, "<img");
		expect(await hostile.locator(".swarm-link").textContent()).toContain(XSS);
		expect(await hostile.locator("img, script").count()).toBe(0);
		await hostile.locator(".swarm-link").click();
		await board("board");
		await page.locator(".post", { hasText: "<script>" }).waitFor(WAIT);
		expect(await page.locator("#title").textContent()).toContain(XSS);
		expect(await page.locator("#archive-bar img, .post img, .post script").count()).toBe(0);
		await fits(page, "hostile board", false);
		expect(await page.evaluate(() => Reflect.get(window, "pwned"))).toBeUndefined();
	});

	test("one swarm on its own opens at the root, without a way to a catalog it lacks", async () => {
		const single = new ViewerServer({ mode: "single", webDir: WEB, dir: tree.ship, extraRoots: [] });
		try {
			await page.goto(`http://127.0.0.1:${single.start(0)}/`);
			await board("board");
			await page.locator(".post", { hasText: "shipped with full coverage" }).waitFor(WAIT);
			expect(await page.locator("#link").textContent()).toBe("Archive");
			expect(await page.locator(".archive-home, #archive-bar select").count()).toBe(0);
			await page.goto("about:blank"); // Lets go of the event stream before the server stops.
		} finally {
			single.stop();
		}
	});

	test("the theme is shared by the catalog and the boards", async () => {
		await catalog();
		await shoot("catalog-desktop-light");
		await page.emulateMedia({ colorScheme: "dark" });
		await page.waitForSelector(':root[data-mode="dark"]', { ...WAIT, state: "attached" });
		await fits(page, "dark catalog", false);
		await shoot("catalog-desktop-dark");
		await page.click("#theme"); // system → light
		expect(await page.locator("#theme").textContent()).toContain("Theme: light");
		await card(page, "Ship the parser").locator(".swarm-link").click();
		await board();
		expect(await page.evaluate(() => document.documentElement.dataset.mode)).toBe("light");
	});

	for (const viewport of [{ width: 390, height: 844 }, { width: 375, height: 812 }]) {
		test(`on a ${viewport.width}×${viewport.height} phone the catalog and an archived board fit, with room for a finger`, async () => {
			await page.context().close();
			const phone = await browser.newContext({ viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: "light" });
			page = watch(await phone.newPage());
			await catalog("?all=1");
			await fits(page, "catalog");
			if (viewport.width === 390) await shoot("catalog-mobile-light");
			const lineage = card(page, "Swarm viewer");
			await lineage.locator(".gens-toggle").tap();
			await fits(page, "catalog, generations open");
			await lineage.locator(".gen").nth(1).tap();
			await board();
			await page.locator(".archive-badge", { hasText: "Archive" }).waitFor(WAIT);
			for (const tab of ["overview", "board", "members", "graph", "raw"]) {
				await page.locator(`.tabs [data-goto="${tab}"]`).tap();
				await page.waitForSelector(`#view-${tab}:not([hidden]) > :not([hidden])`, WAIT);
				await fits(page, tab);
				// Between the header and the tab bar, with neither covering it.
				const gap = await page.evaluate(id => {
					const view = document.getElementById(id)!.getBoundingClientRect();
					return [view.top - document.querySelector(".spring")!.getBoundingClientRect().bottom, document.querySelector(".tabs")!.getBoundingClientRect().top - view.bottom].map(Math.round);
				}, `view-${tab}`);
				expect([tab, gap]).toEqual([tab, [1, 0]]); // 1: main's own top rule.
			}
			// On its side the phone has no room for the spring; the view still scrolls to its end.
			await page.setViewportSize({ width: viewport.height, height: viewport.width });
			await page.locator('.tabs [data-goto="members"]').tap();
			await page.waitForSelector("#view-members:not([hidden]) .person", WAIT);
			expect(await page.locator("#view-members").evaluate(el => Math.round(el.getBoundingClientRect().bottom - document.querySelector(".tabs")!.getBoundingClientRect().top))).toBe(0);
		}, 25_000);
	}
});
