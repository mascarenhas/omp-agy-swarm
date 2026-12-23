// The web board in a real browser: every view, the parts that must stay O(new), and the promises
// about untrusted text. Needs playwright-core and an installed Chrome or Chromium; without one the
// suite is skipped, loudly.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";
import { LIMITS } from "../../src/env.ts";
import type { TranscriptEntry } from "../../src/runtime/ports.ts";
import { RuntimeReadModel } from "../../src/runtime/read-model.ts";
import { WebBoard } from "../../src/ui/web/server.ts";
import { fastTimers, Harness, REPO, until } from "../helpers/harness.ts";

const CHROME = [
	process.env.CHROME_PATH,
	`${process.env.HOME}/.local/bin/google-chrome`,
	"/usr/bin/google-chrome",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
].find(p => p && existsSync(p));
if (!CHROME) console.warn("\n*** web-browser tests SKIPPED: no Chrome or Chromium found (set CHROME_PATH) ***\n");

// A 1×1 PNG.
const PNG = Buffer.from(
	"89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c631060600000003400113f680e740000000049454e44ae426082",
	"hex",
);
const WAIT = { timeout: 10_000 };

/** A swarm with two workers and a killed one, and the board that serves it. */
class Fixture {
	readonly h = new Harness({ mode: "tui" });
	readonly shots = join(this.h.dir, "shots");
	board!: WebBoard;
	url = "";

	async start(): Promise<this> {
		mkdirSync(this.shots, { recursive: true });
		for (const name of ["maker", "checker", "gone"]) {
			this.h.factory.brains.set(name, async () => {});
			await this.h.swarm({ action: "add", name, brief: `${name} owns its own part of the job` });
		}
		await until(() => [...this.h.rt.members.values()].every(m => !m.op), 2000, "workers started");
		await this.h.swarm({ action: "kill", name: "gone" });
		await this.h.swarm({ action: "title", title: "Browser fixture" });
		this.serve();
		return this;
	}

	serve(port = 0): void {
		this.board = new WebBoard(new RuntimeReadModel(this.h.rt), { webDir: join(REPO, "web"), swarmDir: this.h.dir, extraRoots: [] });
		this.url = `http://127.0.0.1:${this.board.start(port)}/`;
	}

	post(text: string, author = "maker", channel?: string): number {
		const r = this.h.rt.commitPost(this.h.member(author), text, { channel });
		if ("error" in r) throw new Error(r.error);
		return r.msg.seq;
	}

	fill(n: number): void {
		for (let i = 0; i < n; i++) this.post(`filler ${i}: one line about a small step forward`, i % 2 ? "maker" : "checker");
	}

	shot(name: string): string {
		const path = join(this.shots, `${name}.png`);
		writeFileSync(path, PNG);
		return path;
	}

	file(name: string, body: string | object | undefined): string {
		const path = join(this.h.dir, name);
		if (body === undefined) rmSync(path, { force: true });
		else writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
		this.h.rt.changed();
		return path;
	}

	async close(): Promise<void> {
		this.board.stop();
		await this.h.close();
	}
}

const tab = (page: Page, name: string) => page.click(`.tabs [data-goto="${name}"]`);
const post = (page: Page, seq: number) => page.locator(`.post[data-seq="${seq}"]`);
const inView = (page: Page, seq: number) =>
	page.waitForFunction(
		n => {
			const el = document.querySelector(`.post[data-seq="${n}"]`);
			const box = document.querySelector(".feed-scroll")?.getBoundingClientRect();
			const r = el?.getBoundingClientRect();
			return !!r && !!box && r.bottom > box.top && r.top < box.bottom;
		},
		seq,
		WAIT,
	);
const scrollFeed = (page: Page, to: "top" | "bottom") =>
	page.evaluate(end => {
		const el = document.querySelector(".feed-scroll");
		if (el) el.scrollTop = end === "top" ? 0 : el.scrollHeight;
	}, to);
const seqs = (page: Page) => page.locator(".post").evaluateAll(els => els.map(el => Number(el.getAttribute("data-seq"))));

describe.skipIf(!CHROME)("web board in a browser", () => {
	let browser: Browser;
	let fx: Fixture;
	let page: Page;
	let requests: URL[];
	let problems: string[];

	beforeAll(async () => {
		fastTimers();
		try {
			browser = await chromium.launch({ executablePath: CHROME, headless: true, chromiumSandbox: process.env.CHROME_CI_SANDBOX === "1", timeout: 30_000 });
		} catch (error) {
			throw new Error(`Headless Chrome failed to launch (${CHROME}): ${error}`, { cause: error });
		}
	}, 45_000);
	afterAll(async () => {
		await browser?.close();
	});

	beforeEach(async () => {
		fx = await new Fixture().start();
		page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
		requests = [];
		problems = [];
		page.on("request", r => requests.push(new URL(r.url())));
		page.on("pageerror", e => problems.push(e.message));
		page.on("console", m => {
			if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) problems.push(m.text());
		});
	}, 20_000);
	afterEach(async () => {
		await page.close();
		await fx.close();
		// Script errors and content-policy violations fail the test they happen in.
		expect(problems).toEqual([]);
	});

	const open = async (hash = "") => {
		await page.goto(`${fx.url}${hash}`);
		await page.waitForSelector('#link[data-link="live"]', WAIT);
		await page.waitForSelector('.spot[data-member="maker"]', WAIT);
	};
	const calls = (path: string) => requests.filter(u => u.pathname === path);

	test("every tab renders, and raw files are requested only once Raw is open", async () => {
		fx.post("@coordinator [done] first part");
		await open();
		expect(await page.title()).toContain("Browser fixture");
		expect(await page.locator(".spot").count()).toBe(3); // The killed member has left the spring.
		for (const name of ["overview", "board", "members", "graph"]) {
			await tab(page, name);
			await page.waitForSelector(`#view-${name}:not([hidden])`, WAIT);
			expect(await page.locator(".view:not([hidden])").count()).toBe(1);
		}
		expect(calls("/api/raw")).toEqual([]);
		await tab(page, "raw");
		await page.locator(".raw-line", { hasText: "first part" }).waitFor(WAIT);
		await page.click('.raw [data-kind="members"]');
		await page.locator(".raw-text pre", { hasText: '"maker"' }).waitFor(WAIT);
		expect(requests.every(u => u.origin === new URL(fx.url).origin)).toBe(true);
	});

	test("the overview shows the plan, live state and what needs attention, and leads to both", async () => {
		const blocked = fx.post("@coordinator [blocked] waiting for a decision", "checker");
		fx.file("plan.json", { goal: { title: "Ship the board", line: "Fast and readable." }, tasks: { maker: "Build it", checker: "Check it" }, threads: [{ id: "t-1", title: "The new board", goal: "One page", tasks: ["maker", "checker"] }] });
		await open();
		await page.locator(".goal-title", { hasText: "Ship the board" }).waitFor(WAIT);
		expect(await page.locator(".thread h3").textContent()).toBe("The new board");
		expect(await page.locator(".work strong").allTextContents()).toEqual(["Build it", "Check it"]);
		await page.waitForSelector('.spot[data-member="checker"][data-state="failed"]', WAIT);
		const loose = [fx.post("told nobody"), fx.post("nobody again"), fx.post("and again")];
		const ask = page.locator('.ask[data-kind="unaddressed"]');
		await ask.filter({ hasText: "3 results" }).waitFor(WAIT);
		expect(await ask.count()).toBe(1);
		expect(await ask.locator("[data-jump]").allTextContents()).toEqual(loose.map(n => `#${n}`));
		await page.locator('.ask[data-kind="blocked"] a').first().click();
		await inView(page, blocked);
		expect(new URL(page.url()).hash).toBe(`#/board/${blocked}`);
		await tab(page, "overview");
		await page.locator('.ask[data-kind="blocked"] [data-member="checker"]').click();
		await page.locator(".drawer[open] h2", { hasText: "checker" }).waitFor(WAIT);
	});

	test("the reel mixes screenshots and updates, and the lightbox walks them by keyboard", async () => {
		fx.post(`@coordinator started\nScreenshot: ${fx.shot("one")} | before`);
		fx.post(`@coordinator [done] fixed\nScreenshot: ${fx.shot("two")} | after`);
		fx.post("Progress: **Phase 1** done\n- **maker**: landed `<script>`\n- <img src=x onerror=\"window.pwned=1\">", "coordinator");
		await open();
		const card = page.locator(".progress .reel");
		await card.locator(".reel-caption", { hasText: "Phase 1 done" }).waitFor(WAIT);
		expect(await card.locator(".md strong").textContent()).toBe("maker");
		expect(await card.locator(".md img, .md script").count()).toBe(0);
		expect(await card.locator(".reel-meta").textContent()).toContain("coordinator");
		await card.locator(".reel-prev").click();
		const decoded = (root: string) =>
			page.waitForFunction(sel => (document.querySelector<HTMLImageElement>(`${sel} .reel-pane img`)?.naturalWidth ?? 0) > 0, root, WAIT);
		await decoded(".progress");
		expect(await card.locator(".reel-caption").textContent()).toBe("after");
		await card.locator(".reel-expand").click();
		const caption = page.locator(".lightbox[open] .reel-caption");
		await page.keyboard.press("Home");
		expect(await caption.textContent()).toBe("before");
		await decoded(".lightbox");
		await page.keyboard.press("End");
		expect(await caption.textContent()).toBe("Phase 1 done");
		await page.keyboard.press("ArrowLeft");
		await page.keyboard.press("Escape");
		await page.waitForSelector(".lightbox:not([open])", { ...WAIT, state: "attached" });
		// The card stays on the frame the reader left the lightbox at.
		expect(await card.locator(".reel-caption").textContent()).toBe("after");
	});

	test("the reel keeps an older frame and its scroll through updates, and follows only from the newest", async () => {
		const lines = Array.from({ length: 40 }, (_, i) => `- item ${i}`).join("\n");
		fx.post(`Progress: Long one\n${lines}`, "coordinator");
		fx.post("Progress: Second", "coordinator");
		await open();
		const caption = page.locator(".progress .reel-caption");
		const position = page.locator(".progress .reel-position");
		await page.waitForFunction(() => document.querySelector(".progress .reel-position")?.textContent === "2 of 2", undefined, WAIT);
		// On the newest frame: a new one takes over.
		fx.post("Progress: Third", "coordinator");
		await page.waitForFunction(() => document.querySelector(".progress .reel-caption")?.textContent === "Third", undefined, WAIT);
		// On an older frame: it stays, scrolled where it was.
		await page.locator(".progress .tick").first().click();
		const pane = page.locator(".progress .reel-pane");
		await pane.evaluate(el => {
			el.scrollTop = 120;
		});
		fx.post("Progress: Fourth", "coordinator");
		await page.waitForFunction(() => document.querySelector(".progress .reel-position")?.textContent === "1 of 4", undefined, WAIT);
		expect(await caption.textContent()).toBe("Long one");
		expect(await pane.evaluate(el => el.scrollTop)).toBe(120);
		expect(await position.textContent()).toBe("1 of 4");
		// The narrator takes over the reel, then corrects a caption: the same frame stays selected.
		const reel = (text: string) => fx.file("view.json", { version: 1, reel: { frames: [{ markdown: "one", seq: 1, caption: text }, { markdown: "two", seq: 2, caption: "Two" }] } });
		reel("Draft");
		await page.waitForFunction(() => document.querySelector(".progress .reel-position")?.textContent?.endsWith("of 2"), undefined, WAIT);
		await page.locator(".progress .tick").first().click();
		reel("Corrected");
		await page.waitForFunction(() => document.querySelector(".progress .reel-caption")?.textContent === "Corrected", undefined, WAIT);
		expect(await position.textContent()).toBe("1 of 2");
	}, 20_000);

	test("the board opens on one page and loads older posts without moving the reader", async () => {
		fx.fill(330);
		const head = fx.h.rt.board.head;
		await open("#/board");
		await inView(page, head);
		expect(calls("/api/messages").length).toBe(1);
		expect(await page.locator(".post").count()).toBe(100);
		const first = (await seqs(page))[0]!;
		await scrollFeed(page, "top");
		const top = await post(page, first).evaluate(el => el.getBoundingClientRect().top);
		await post(page, first - 1).waitFor({ ...WAIT, state: "attached" });
		const moved = await post(page, first).evaluate(el => el.getBoundingClientRect().top);
		// The day heading moves from this post to the new first one, so allow for its height only.
		expect(Math.abs(moved - top)).toBeLessThan(60);
		for (;;) {
			await scrollFeed(page, "top");
			if (await page.locator(".edge-note", { hasText: "where the board begins" }).isVisible()) break;
			await page.waitForTimeout(50);
		}
		const all = await seqs(page);
		expect(all).toEqual(Array.from({ length: head }, (_, i) => i + 1));
	}, 20_000);

	test("a new post adds one node, moves nothing already there, and asks only for what is new", async () => {
		fx.fill(300);
		await open("#/board");
		const head = fx.h.rt.board.head;
		await inView(page, head);
		await page.evaluate(() => {
			const log = { added: 0, removed: 0 };
			Reflect.set(window, "changes", log);
			new MutationObserver(list => {
				for (const m of list) {
					log.added += m.addedNodes.length;
					log.removed += m.removedNodes.length;
				}
			}).observe(document.querySelector(".posts")!, { childList: true });
		});
		requests.length = 0;
		for (let i = 1; i <= 3; i++) {
			const seq = fx.post(`@coordinator live ${i}`);
			await inView(page, seq); // Following: the feed scrolls to it.
		}
		expect(await page.evaluate(() => Reflect.get(window, "changes"))).toEqual({ added: 3, removed: 0 });
		const asked = calls("/api/messages").map(u => Number(u.searchParams.get("after")));
		expect(Math.min(...asked)).toBe(head);
		// Reading further up: the post is added below, the view stays, and the button counts it.
		await page.evaluate(() => {
			document.querySelector(".feed-scroll")!.scrollTop -= 900;
		});
		await page.locator(".pill", { hasText: "Follow latest" }).waitFor(WAIT);
		const before = await page.locator(".feed-scroll").evaluate(el => el.scrollTop);
		const late = fx.post("while you were reading");
		await page.locator(".pill", { hasText: "1 new post" }).waitFor(WAIT);
		expect(await page.locator(".feed-scroll").evaluate(el => el.scrollTop)).toBe(before);
		await page.click(".pill");
		await inView(page, late);
		await page.waitForSelector(".pill", { ...WAIT, state: "hidden" });
	}, 20_000);

	test("unseen posts stay counted when a full page lets go of the live end", async () => {
		fx.fill(720);
		await open("#/board");
		await inView(page, fx.h.rt.board.head);
		// Up through history until the page is full but still reaches the newest post.
		while ((await page.locator(".post").count()) < 600) {
			const first = (await seqs(page))[0]!;
			await scrollFeed(page, "top");
			await post(page, first - 1).waitFor({ ...WAIT, state: "attached" });
		}
		await page.evaluate(() => {
			document.querySelector(".feed-scroll")!.scrollTop = 1500; // Near the top, clear of the edge that loads more.
		});
		const pill = page.locator(".pill");
		await pill.filter({ hasText: "Follow latest" }).waitFor(WAIT);
		for (let i = 1; i <= 3; i++) {
			fx.post(`unseen ${i}`);
			await pill.filter({ hasText: i === 1 ? "1 new post" : `${i} new posts` }).waitFor(WAIT);
		}
		expect(await page.locator(".post").count()).toBe(600);
		await pill.click();
		await inView(page, fx.h.rt.board.head);
	}, 20_000);

	test("posts render as safe Markdown with working references", async () => {
		const target = fx.post("the target");
		const seq = fx.post(
			[
				`@coordinator [done] see #${target} and #99999 with **bold**, \`code\` and snake_case_name`,
				"",
				"<script>window.pwned=1</script><img src=x onerror=\"window.pwned=1\">",
				"[bad](javascript:window.pwned=1) [good](https://example.com/a_b) ![pic](https://example.com/x.png)",
				"",
				"| a | b |",
				"|---|---|",
				"| 1 | `x|y` |",
				"",
				"- one",
				"  - nested",
				"- [x] finished",
				"",
				"```html",
				"<b>kept</b> #1 @maker",
				"```",
			].join("\n"),
		);
		const long = fx.post(`@coordinator the log\n${Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n")}`);
		await open("#/board");
		const body = post(page, seq).locator(".md");
		await body.waitFor(WAIT);
		expect(await body.locator("script, img, iframe").count()).toBe(0);
		expect(await body.locator("a[target]").evaluateAll(els => els.map(a => a.getAttribute("href")))).toEqual(["https://example.com/a_b", "https://example.com/x.png"]);
		expect(await body.locator("a[data-jump]").allTextContents()).toEqual([`#${target}`]);
		expect(await body.locator(".badge").textContent()).toBe("done");
		expect(await body.locator("strong").textContent()).toBe("bold");
		expect(await body.locator("td").allTextContents()).toEqual(["1", "x|y"]);
		expect(await body.locator("ul ul li").textContent()).toBe("nested");
		expect(await body.locator("pre code").textContent()).toBe("<b>kept</b> #1 @maker");
		expect(await body.textContent()).toContain("snake_case_name");
		expect(await body.textContent()).toContain("<script>window.pwned=1</script>");
		const folded = post(page, long).locator(".md");
		const short = (await folded.boundingBox())!.height;
		await post(page, long).locator("button", { hasText: "Show the whole post" }).click();
		expect((await folded.boundingBox())!.height).toBeGreaterThan(short * 2);
		await body.locator(`a[data-jump="${target}"]`).click();
		await inView(page, target);
		expect(await page.evaluate(() => Reflect.get(window, "pwned"))).toBeUndefined();
	});

	test("filters are answered by the server and a filtered feed still follows", async () => {
		await fx.h.swarm({ action: "channel", op: "create", channel: "ops", topic: "Operations" });
		await fx.h.swarm({ action: "channel", op: "create", channel: "old", topic: "Finished" });
		await fx.h.swarm({ action: "channel", op: "archive", channel: "old" });
		const needle = fx.post("@checker the needle is here");
		const ops = fx.post("only for operations", "coordinator", "ops");
		fx.fill(150);
		await open("#/board");
		await inView(page, fx.h.rt.board.head);
		await page.fill('.filters input[type="search"]', "NEEDLE");
		await page.waitForFunction(() => document.querySelectorAll(".post").length === 1, undefined, WAIT);
		expect(await seqs(page)).toEqual([needle]);
		fx.post("another filler");
		const second = fx.post("a second needle");
		await post(page, second).waitFor(WAIT);
		expect(await seqs(page)).toEqual([needle, second]);
		await page.click('.filters button:has-text("Clear filters")');
		await page.selectOption('.filters select[aria-label="Author"]', "maker");
		await page.selectOption('.filters select[aria-label="Addressed to"]', "checker");
		await page.waitForFunction(() => document.querySelectorAll(".post").length === 1, undefined, WAIT);
		expect(await seqs(page)).toEqual([needle]);
		await page.click('.filters button:has-text("Clear filters")');
		await page.click('.channels [data-channel="ops"]');
		await post(page, ops).waitFor(WAIT);
		expect(await page.locator(".post:not(.event)").count()).toBe(1);
		expect(await page.locator('.channels [data-channel="old"]').textContent()).toContain("archived");
		// Jumping to a post the filters hide clears them.
		await page.evaluate(seq => {
			location.hash = `#/board/${seq}`;
		}, needle);
		await inView(page, needle);
		expect(await page.locator('.channels [data-channel=""]').getAttribute("aria-pressed")).toBe("true");
	}, 20_000);

	test("the unread line sits after the coordinator's cursor and moves with it", async () => {
		fx.fill(20);
		const cursor = fx.h.rt.board.head - 5;
		fx.h.rt.coordinator.lastReadSeq = cursor;
		fx.h.rt.changed();
		await open("#/board");
		const after = () => page.evaluate(() => Number(document.querySelector(".cursor-line")?.nextElementSibling?.getAttribute("data-seq") ?? 0));
		await page.waitForSelector(".cursor-line", WAIT);
		expect(await after()).toBe(cursor + 1);
		fx.h.rt.coordinator.lastReadSeq = cursor + 3;
		fx.h.rt.changed();
		await page.waitForFunction(n => document.querySelector(".cursor-line")?.nextElementSibling?.getAttribute("data-seq") === String(n), cursor + 4, WAIT);
		fx.h.rt.coordinator.lastReadSeq = fx.h.rt.board.head;
		fx.h.rt.changed();
		await page.waitForSelector(".cursor-line", { ...WAIT, state: "detached" });
	});

	test("the roster groups members, hides removed ones until asked, and links to their posts", async () => {
		fx.post("one from maker");
		fx.post("one from checker", "checker");
		await open("#/members");
		await page.locator(".group.worker .person").first().waitFor(WAIT);
		expect(await page.locator(".group.coordinator .open").allTextContents()).toEqual(["coordinator"]);
		expect(await page.locator(".group.worker .open").allTextContents()).toEqual(["maker", "checker"]);
		expect(await page.locator(".group.gone").isVisible()).toBe(false);
		await page.check('label:has-text("Show 1 removed member") input');
		expect(await page.locator(".group.gone .open").textContent()).toBe("gone");
		await page.locator('.person[data-name="maker"] [data-author]').click();
		await page.waitForSelector("#view-board:not([hidden]) .post", WAIT);
		await page.waitForFunction(() => Array.from(document.querySelectorAll(".post")).every(el => el.getAttribute("data-author") === "maker"), undefined, WAIT);
	});

	test("each role has its place in the spring, its gear, its group and its part in the graph", async () => {
		await open();
		// Added in another order than they are shown, to a board that is already open.
		for (const m of [{ name: "monitor", role: "monitor" }, { name: "critic", role: "reviewer" }, { name: "narrator", role: "narrator" }, { name: "boss", role: "lead" }]) {
			fx.h.factory.brains.set(m.name, async () => {});
			await fx.h.swarm({ action: "add", role: m.role, brief: "your part", ...(m.role === "lead" || m.role === "reviewer" ? { name: m.name } : {}) });
		}
		await until(() => [...fx.h.rt.members.values()].every(m => !m.op), 2000, "members started");
		await page.waitForFunction(() => document.querySelectorAll(".spot").length === 7, undefined, WAIT);
		const spring = await page.locator(".spot").evaluateAll(els =>
			els.map(el => {
				const parts = Array.from(el.querySelectorAll("use"), u => u.getAttribute("href") ?? "");
				return { name: el.getAttribute("data-member"), parts: parts.map(p => p.replace("#capy-", "")), drawn: parts.every(p => document.querySelector(p)) };
			}),
		);
		expect(spring.map(s => s.name)).toEqual(["coordinator", "boss", "maker", "checker", "critic", "narrator", "monitor"]);
		expect(spring.every(s => s.drawn)).toBe(true);
		const gear = spring.map(s => s.parts.filter(p => ["yuzu", "towel", "leaf", "magnifier", "glasses", "binoculars"].includes(p)));
		expect(gear).toEqual([["yuzu"], ["towel", "leaf"], ["towel"], ["towel"], ["towel", "magnifier"], ["towel", "glasses"], ["towel", "binoculars"]]);

		await tab(page, "members");
		await page.locator(".group.lead .person").waitFor(WAIT);
		const groups = await page.locator(".group:not([hidden])").evaluateAll(els => els.map(el => [el.querySelector("h3")?.textContent, ...Array.from(el.querySelectorAll(".open"), b => b.textContent)]));
		expect(groups).toEqual([["Coordinator", "coordinator"], ["Leads", "boss"], ["Workers", "maker", "checker"], ["Reviewers", "critic"], ["Narrator and monitor", "monitor", "narrator"]]);

		await tab(page, "graph");
		await page.locator('.node[aria-label="boss"]').waitFor(WAIT);
		const nodes = () => page.locator(".node").evaluateAll(els => els.map(el => el.getAttribute("aria-label")).sort());
		expect(await nodes()).toEqual(["boss", "checker", "coordinator", "critic", "maker"]);
		await page.check('label:has-text("Show narrator and monitor") input');
		expect(await nodes()).toEqual(["boss", "checker", "coordinator", "critic", "maker", "monitor", "narrator"]);

		// Someone who does the work should have told somebody; the others need not.
		const said = [...["boss", "critic", "maker"].map(n => [fx.post("told nobody", n), "to nobody"] as const), ...["coordinator", "monitor"].map(n => [fx.post("told nobody", n), ""] as const)];
		await tab(page, "board");
		for (const [seq, to] of said) expect(await post(page, seq).locator(".to").textContent()).toBe(to);
	});

	test("the transcript drawer pages back, follows live, and replaces a branch that is gone", async () => {
		const worker = fx.h.session("maker");
		const entry = (id: string, text: string): TranscriptEntry => ({ type: "custom_message", id, parentId: null, customType: "probe", content: text, timestamp: new Date().toISOString() });
		const root = entry("root", "the first step");
		let entries = [root, ...Array.from({ length: 150 }, (_, i) => entry(`e${i}`, `step ${i}`))];
		worker.branchEntries = () => entries;
		const touch = () => {
			fx.h.member("maker").tracker.lastEventAt = Date.now() + entries.length;
			fx.h.rt.changed();
		};
		await open();
		await page.click('.spot[data-member="maker"]');
		const drawer = page.locator(".drawer[open]");
		const items = drawer.locator(".step .plain");
		await drawer.getByText("step 149", { exact: true }).waitFor(WAIT);
		expect(await items.count()).toBe(100);
		await drawer.getByRole("button", { name: "Load older" }).click();
		await drawer.getByText("the first step", { exact: true }).waitFor(WAIT);
		expect(await items.count()).toBe(151);
		entries = [...entries, entry("new", "a live step")];
		touch();
		await drawer.getByText("a live step", { exact: true }).waitFor(WAIT);
		expect(await items.count()).toBe(152);
		// Same transcript, another branch: the old steps must not stay on screen.
		entries = [root, entry("other", "the other branch")];
		touch();
		await drawer.getByText("the other branch", { exact: true }).waitFor(WAIT);
		expect(await items.allTextContents()).toEqual(["the first step", "the other branch"]);
		await page.keyboard.press("Escape");
		await page.waitForSelector(".drawer:not([open])", { ...WAIT, state: "attached" });
	});

	test("the file drawer opens what the narrator linked, and says when it cannot", async () => {
		const notes = fx.file("notes.md", "# Notes\n\n- <b>plain</b> text");
		const huge = fx.file("huge.txt", "x".repeat(LIMITS.webFileBytes + 1));
		const action = (target: string, label: string) => ({ type: "file", target, label });
		fx.file("view.json", { version: 1, attention: [{ id: "a", kind: "review", severity: "high", title: "Read these", actions: [action(notes, "The notes"), action(huge, "The log"), { type: "url", target: "https://example.com/", label: "Elsewhere" }, { type: "url", target: "https://github.com/a/b", label: "The PR" }] }] });
		await open();
		const ask = page.locator(".ask", { hasText: "Read these" });
		await ask.waitFor(WAIT);
		expect(await ask.locator(".actions a").allTextContents()).toEqual(["The PR"]); // Only allowlisted hosts.
		await ask.getByRole("button", { name: "The notes" }).click();
		const drawer = page.locator(".drawer[open]");
		await drawer.locator(".md h3", { hasText: "Notes" }).waitFor(WAIT);
		expect(await drawer.locator(".md b").count()).toBe(0);
		await page.keyboard.press("Escape");
		await ask.getByRole("button", { name: "The log" }).click();
		await drawer.getByText("too large to show").waitFor(WAIT);
	});

	test("the narrator's page is offered only with view.html, and is alive but boxed in", async () => {
		fx.file("view.json", { version: 1, headline: "First headline" });
		await open();
		const choice = page.getByRole("button", { name: "Narrator's page" });
		await page.locator(".headline", { hasText: "First headline" }).waitFor(WAIT);
		expect(await choice.isVisible()).toBe(false);
		fx.file(
			"view.html",
			`<h1 id="h"></h1><p id="net">pending</p><p id="who"></p>
			<button onclick="narrator.navigate({type:'open_conv',target:'maker'})">Open maker</button>
			<button onclick="for (const target of ['https://user:pass@github.com/a', 'https://github.com:8443/a', 'https://github.com.evil.example/a', 'http://github.com/a', 'javascript:alert(1)']) narrator.navigate({type:'url',target}); for (const target of [0, -1, 1.5, '1']) narrator.navigate({type:'board_post',target}); narrator.navigate({type:'open_conv',target:['maker']}); narrator.navigate({type:'file',target:{}})">Try bad targets</button>
			<button onclick="narrator.navigate({type:'url',target:'https://github.com/a/b/pull/1'})">Open the PR</button>
			<div data-narrator-id="card-7">A card</div>
			<script>
				document.getElementById("who").textContent = narrator.data.headline;
				narrator.onData((view, meta) => { document.getElementById("h").textContent = view.headline + " / " + meta.members.length; });
				narrator.navigate({ type: "open_conv", target: "checker" });
				fetch("/api/state").then(() => "reached", () => "refused").then(r => { document.getElementById("net").textContent = r; });
			</script>`,
		);
		await choice.click(WAIT);
		const frame = page.frameLocator(".narrator iframe");
		await frame.locator("#h", { hasText: "First headline / 4" }).waitFor(WAIT);
		expect(await frame.locator("#who").textContent()).toBe("First headline"); // Data is there while the page loads.
		await frame.locator("#net", { hasText: "refused" }).waitFor(WAIT);
		expect(await page.locator(".narrator iframe").getAttribute("sandbox")).toBe("allow-scripts");
		problems = problems.filter(p => !p.includes("Content Security Policy") && !p.includes("Fetch API")); // The refusal itself.
		expect(await page.locator(".drawer[open]").count()).toBe(0); // It cannot navigate without a click.
		fx.file("view.json", { version: 1, headline: "Second headline" });
		await frame.locator("#h", { hasText: "Second headline" }).waitFor(WAIT);
		// Counts what the board follows for the frame, and stops it from leaving the test.
		await page.evaluate(() => {
			Reflect.set(window, "followed", []);
			document.addEventListener("click", e => {
				if (!(e.target instanceof HTMLElement) || !e.target.hidden) return;
				Reflect.get(window, "followed").push(e.target.outerHTML);
				if (e.target.matches("a[target]")) e.preventDefault();
			}, true);
		});
		await frame.getByRole("button", { name: "Try bad targets" }).click();
		await frame.getByRole("button", { name: "Open the PR" }).click();
		await page.waitForFunction(() => Reflect.get(window, "followed").length > 0, undefined, WAIT);
		const followed: string[] = await page.evaluate(() => Reflect.get(window, "followed"));
		expect(followed.map(html => /href="([^"]+)"/.exec(html)?.[1])).toEqual(["https://github.com/a/b/pull/1"]);
		await frame.getByRole("button", { name: "Open maker" }).click();
		await page.locator(".drawer[open] h2", { hasText: "maker" }).waitFor(WAIT);
		await page.keyboard.press("Escape");
		await page.getByRole("button", { name: "Give feedback" }).click();
		await frame.locator('[data-narrator-id="card-7"]').click();
		await page.fill(".feedback textarea", "make it bigger");
		expect(await page.locator(".feedback .command").textContent()).toBe("@narrator user feedback: on card card-7: make it bigger");
		await page.keyboard.press("Escape");
		fx.file("view.html", undefined);
		await page.locator(".overview .headline", { hasText: "Second headline" }).waitFor(WAIT);
		expect(await choice.isVisible()).toBe(false);
	}, 25_000);

	test("the graph draws who calls on whom, and a line opens exactly those posts", async () => {
		const direct = [fx.post("@checker one"), fx.post("@checker two")];
		const broad = fx.post("@all three");
		await open("#/graph");
		const line = page.locator('.edge-line[data-from="maker"][data-to="checker"]');
		await line.waitFor(WAIT);
		expect(await line.locator("title").textContent()).toBe("maker to checker: 2 posts");
		await page.check('label:has-text("Count posts to everyone") input');
		await page.locator('.edge-line[data-from="maker"][data-to="checker"] title', { hasText: "3 posts" }).waitFor({ ...WAIT, state: "attached" });
		await line.locator(".hit").dispatchEvent("click");
		await page.locator(".graph-panel h3", { hasText: "maker → checker" }).waitFor(WAIT);
		await page.getByRole("button", { name: "Read these posts" }).click();
		await post(page, broad).waitFor(WAIT);
		expect(await seqs(page)).toEqual([...direct, broad]);
		await tab(page, "graph");
		await page.locator('.node[aria-label="maker"]').waitFor(WAIT);
		await page.locator('.node[aria-label="maker"]').focus();
		await page.keyboard.press("Enter");
		expect(await page.locator('.node[aria-label="maker"]').getAttribute("aria-pressed")).toBe("true");
	});

	test("the theme follows the system until chosen, and the choice survives a reload", async () => {
		await open();
		const mode = () => page.evaluate(() => document.documentElement.dataset.mode);
		const paper = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
		expect(await mode()).toBe("light");
		const light = await paper();
		await page.emulateMedia({ colorScheme: "dark" });
		await page.waitForSelector(':root[data-mode="dark"]', { ...WAIT, state: "attached" });
		expect(await paper()).not.toBe(light);
		await page.click("#theme"); // system → light
		expect(await mode()).toBe("light");
		await page.reload();
		expect(await mode()).toBe("light");
		expect(await page.locator("#theme").textContent()).toContain("light");
	});

	for (const viewport of [{ width: 390, height: 844 }, { width: 375, height: 812 }]) {
		test(`on a ${viewport.width}×${viewport.height} phone every view fits, and everything tappable is big enough`, async () => {
			fx.post(`Progress: First step\nA line with a_very_long_identifier_${"x".repeat(120)}`, "coordinator");
			fx.post("Progress: Second step", "coordinator");
			fx.post(`@coordinator [blocked] https://example.com/${"long/".repeat(40)}\n\n| ${"wide column | ".repeat(12)}\n|${"---|".repeat(12)}\n| ${"value | ".repeat(12)}\n\n\`\`\`\n${"code ".repeat(80)}\n\`\`\``, "checker");
			fx.fill(130);
			await page.close();
			const phone = await browser.newContext({ viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
			page = await phone.newPage();
			page.on("pageerror", e => problems.push(e.message));
			await open();
			const fits = async (where: string) => {
				const out = await page.evaluate(() => {
					const scrollers = ".row, .md pre, .md .table, .step pre";
					const seen = Array.from(document.querySelectorAll<HTMLElement>("body *")).filter(el => el.checkVisibility() && !el.closest("svg"));
					const wide = seen.filter(el => el.getBoundingClientRect().right > innerWidth + 1 && !el.parentElement?.closest(scrollers));
					// References inside running text are exempt; every other control needs a finger's height.
					const small = seen.filter(el => el.matches("button, select, input[type=search], .tabs a, .actions a, label.check") && !el.closest(".md, .to, p") && el.getBoundingClientRect().height < 40);
					const name = (el: Element) => `${el.tagName}.${el.className} ${el.textContent?.slice(0, 30)}`;
					return { page: document.documentElement.scrollWidth - innerWidth, wide: wide.map(name), small: small.map(name) };
				});
				expect({ where, ...out }).toEqual({ where, page: 0, wide: [], small: [] });
			};
			const reel = page.locator(".progress .reel-position");
			await page.locator(".progress .reel-caption", { hasText: "Second step" }).waitFor(WAIT);
			await fits("overview");
			await page.locator(".progress .reel-pane").evaluate(el => {
				const touch = (x: number) => new Touch({ identifier: 1, target: el, clientX: x, clientY: 300 });
				el.dispatchEvent(new TouchEvent("touchstart", { touches: [touch(80)], bubbles: true }));
				el.dispatchEvent(new TouchEvent("touchend", { changedTouches: [touch(240)], bubbles: true }));
			});
			expect(await reel.textContent()).toBe("1 of 2");
			await page.locator(".progress .reel-expand").tap();
			await page.waitForSelector(".lightbox[open]", WAIT);
			await fits("lightbox");
			await page.locator(".lightbox").getByRole("button", { name: "Close" }).tap();

			await page.locator('.tabs [data-goto="board"]').tap();
			await inView(page, fx.h.rt.board.head);
			await fits("board");
			await page.getByRole("button", { name: "Filters" }).tap();
			await page.selectOption('.filters select[aria-label="Author"]', "checker");
			await page.getByRole("button", { name: "Filters (1)" }).waitFor(WAIT);
			await page.waitForFunction(() => Array.from(document.querySelectorAll(".post")).every(el => el.getAttribute("data-author") === "checker"), undefined, WAIT);
			await scrollFeed(page, "top"); // The wide post.
			await fits("board, filters open");

			await page.locator('.tabs [data-goto="members"]').tap();
			await page.locator('.person[data-name="maker"]').waitFor(WAIT);
			await fits("members");
			await page.locator('.person[data-name="maker"] .open').tap();
			await page.waitForSelector(".drawer[open] .step", WAIT);
			await fits("transcript");
			expect(await page.locator(".drawer").evaluate(el => el.getBoundingClientRect().width)).toBe(viewport.width);
			await page.locator(".drawer-close").tap();
			await page.waitForSelector(".drawer:not([open])", { ...WAIT, state: "attached" });

			await page.locator('.tabs [data-goto="graph"]').tap();
			await page.locator('.node[aria-label="maker"]').tap();
			await page.locator(".graph-panel h3", { hasText: "maker" }).waitFor(WAIT);
			await fits("graph");
			await page.locator('.tabs [data-goto="raw"]').tap();
			await page.locator(".raw-line").first().waitFor(WAIT);
			await fits("raw");
			await phone.close();
		}, 25_000);
	}

	/** Holds every answer from `path` that arrives while the gate is closed. */
	const hold = async (path: string) => {
		const gate = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		await page.route(u => u.pathname === path, async route => {
			const response = await route.fetch();
			held.resolve();
			await gate.promise;
			await route.fulfill({ response });
		});
		return { held: held.promise, open: gate.resolve };
	};

	test("a direct link to any tab waits for the roster it needs, whichever answer comes first", async () => {
		await fx.h.swarm({ action: "channel", op: "create", channel: "ops", topic: "Operations" });
		const first = fx.post("the first");
		const seq = fx.post(`@checker @#ops see #${first}`);
		const lost = fx.post("told nobody");
		for (const name of ["board", "members", "graph", "overview"]) {
			await page.goto("about:blank"); // Another hash alone would not reload the page.
			const state = await hold("/api/state");
			const overview = page.waitForResponse(r => new URL(r.url()).pathname === "/api/overview", WAIT);
			await page.goto(`${fx.url}#/${name}`);
			await Promise.all([state.held, overview]);
			await page.waitForTimeout(200); // Room for a view to draw too early.
			state.open();
			await page.waitForSelector('.spot[data-member="maker"]', WAIT);
			await page.unrouteAll({ behavior: "wait" });
			if (name !== "board") continue;
			const body = post(page, seq).locator(".md");
			await body.waitFor(WAIT);
			expect(await body.locator('[data-member="checker"]').count()).toBe(1);
			expect(await body.locator(".mention").textContent()).toBe("@#ops");
			expect(await body.locator(`[data-jump="${first}"]`).count()).toBe(1);
			expect(await post(page, lost).locator(".to").textContent()).toBe("to nobody");
		}
		await page.goto("about:blank");
		await page.goto(`${fx.url}#/board/${first}`); // A deep link survives the wait.
		await post(page, first).waitFor(WAIT);
		await page.waitForSelector(`.post.flash[data-seq="${first}"]`, WAIT);
	}, 25_000);

	test("an answer older than the latest announcement does not hide the update it missed", async () => {
		await open();
		// The page's own store, with the server's side of the conversation played by hand.
		const seen = await page.evaluate(async path => {
			const { Store } = await import(path);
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
				asked.push(url.pathname + url.search);
				return new Promise(resolve => answers.push(body => resolve(new Response(JSON.stringify(body)))));
			});
			const at = (n: number) => ({ epoch: "e", head: n, revs: { state: n } });
			const announce = (n: number) => stream?.dispatchEvent(new MessageEvent("tick", { data: JSON.stringify(at(n)) }));
			const settle = () => new Promise(resolve => setTimeout(resolve, 20));
			const store = new Store();
			store.connect();
			announce(1);
			announce(2);
			answers[0]?.({ ...at(1), full: true, members: [{ name: "a", posts: 1 }] });
			await settle();
			const head = store.head;
			answers[1]?.({ ...at(2), full: false, members: [{ name: "a", posts: 2 }] });
			await settle();
			return { asked, head, posts: store.members.get("a")?.posts };
		}, "/js/store.js");
		expect(seen).toEqual({ asked: ["/api/state", "/api/state?since=1"], head: 2, posts: 2 });
	});

	test("without an event stream the board polls", async () => {
		await page.route("**/api/events", r => r.abort());
		await page.goto(`${fx.url}#/board`);
		await page.waitForSelector('#link[data-link="polling"]', WAIT);
		const seq = fx.post("arrived by polling");
		await post(page, seq).waitFor(WAIT);
	});

	test("a stopped board keeps the page readable, and a replaced one starts it over", async () => {
		const seq = fx.post("still readable");
		await open("#/board");
		await post(page, seq).waitFor(WAIT);
		const { port } = new URL(fx.url);
		fx.board.stop();
		await page.locator("#offline").waitFor(WAIT);
		expect(await post(page, seq).isVisible()).toBe(true);
		const old = fx;
		fx = await new Fixture().start();
		try {
			fx.board.stop();
			const fresh = fx.post("from another swarm", "checker");
			fx.serve(Number(port));
			await page.click("#retry");
			await page.locator(".post", { hasText: "from another swarm" }).waitFor(WAIT);
			expect(await page.locator(".post", { hasText: "still readable" }).count()).toBe(0);
			expect((await seqs(page)).at(-1)).toBe(fresh);
			await page.waitForSelector("#offline", { ...WAIT, state: "hidden" });
		} finally {
			await old.close();
		}
	}, 25_000);

	test("5 000 posts: small first load, jumps across the board, a bounded page and quick arrivals", async () => {
		const body = "what changed and why it matters\n".repeat(8);
		for (let i = 0; i < 5000; i++) fx.post(`${i % 3 ? "" : "@coordinator "}note ${i}\n${body}`, i % 2 ? "maker" : "checker");
		fx.h.rt.coordinator.lastReadSeq = fx.h.rt.board.head;
		let bytes = 0;
		page.on("response", async r => {
			if (new URL(r.url()).pathname.startsWith("/api/") && !r.url().endsWith("/events")) bytes += (await r.body().catch(() => "")).length;
		});
		const t0 = performance.now();
		await open("#/board");
		const head = fx.h.rt.board.head;
		await inView(page, head);
		expect(performance.now() - t0).toBeLessThan(4000);
		await page.waitForLoadState("load");
		expect(bytes).toBeLessThan(250_000); // The posts alone are over 1.3 MB.

		// 3 000 posts back, in one request.
		requests.length = 0;
		await page.evaluate(seq => {
			location.hash = `#/board/${seq}`;
		}, head - 3000);
		await inView(page, head - 3000);
		expect(calls("/api/messages")[0]!.searchParams.get("around")).toBe(String(head - 3000));
		expect(await page.locator(".post").count()).toBeLessThanOrEqual(200);
		expect(await page.locator(".pill").textContent()).toBe("Back to live");

		// Walking on through history keeps the page bounded and the posts contiguous.
		for (let i = 0; i < 12; i++) {
			const last = (await seqs(page)).at(-1)!;
			await scrollFeed(page, "bottom");
			await post(page, last + 1).waitFor({ ...WAIT, state: "attached" });
		}
		const shown = await seqs(page);
		expect(shown.length).toBeLessThanOrEqual(600);
		expect(shown).toEqual(shown.map((_, i) => shown[0]! + i));

		// A post that arrives meanwhile is counted, not loaded; going back to live finds it.
		const live = fx.post("back at the live end");
		await page.locator(".pill", { hasText: "1 new post" }).waitFor(WAIT);
		expect(await post(page, live).count()).toBe(0);
		await page.click(".pill");
		await inView(page, live);

		const times: number[] = [];
		for (let i = 0; i < 5; i++) {
			const sent = performance.now();
			const seq = fx.post(`quick ${i}`);
			await post(page, seq).waitFor(WAIT);
			times.push(performance.now() - sent);
		}
		// Announcements are at most 250 ms apart; the rest is fetching and drawing one post.
		expect(times.sort((a, b) => a - b)[2]).toBeLessThan(1000);
	}, 60_000);
});
