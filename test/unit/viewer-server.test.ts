// The standalone viewer's server: its routes in both modes, the checks and headers it shares with
// the session's own board, what one swarm's board may read, and which boards it keeps open.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLease } from "../../src/board/lock.ts";
import { TIMING } from "../../src/env.ts";
import { type BoardContext, type CatalogResponse, describeSwarm, SwarmCatalog } from "../../src/ui/catalog.ts";
import type { Revs } from "../../src/ui/web/state.ts";
import { OPEN_BOARDS, ViewerServer } from "../../src/ui/web/viewer-server.ts";
import { fastTimers } from "../helpers/harness.ts";
import { addPost, postLine, replaceFile, Sessions, snapshot, type SwarmSpec, writePointer, writeSwarm, writeTranscript } from "../helpers/swarm-dir.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const timing = { ...TIMING };
let web: string;
const cleanups: (() => void)[] = [];

beforeAll(() => {
	fastTimers({ uiFilePollMs: 15, webTickMs: 5 });
	web = mkdtempSync(join(tmpdir(), "swarm-viewer-web-"));
	writeFileSync(join(web, "index.html"), "<title>board</title>");
	writeFileSync(join(web, "catalog.html"), "<title>catalog</title>");
	writeFileSync(join(web, "narrator-frame.js"), "window.narrator = {};");
	writeFileSync(join(web, "app.js"), "export {};");
});
afterAll(() => {
	Object.assign(TIMING, timing);
	rmSync(web, { recursive: true, force: true });
});
afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

function sessions(): Sessions {
	const s = new Sessions();
	cleanups.push(() => s.close());
	return s;
}

function start(viewer: ViewerServer): ViewerServer {
	cleanups.push(() => viewer.stop());
	viewer.start();
	return viewer;
}

const serveAll = (s: Sessions, extraRoots: string[] = []) => start(new ViewerServer({ mode: "catalog", webDir: web, catalog: new SwarmCatalog({ root: s.root }), extraRoots }));
const idOf = (dir: string) => describeSwarm(dir)!.id;

function req(v: ViewerServer, path: string, init: RequestInit & { host?: string } = {}) {
	const headers = new Headers(init.headers);
	headers.set("host", init.host ?? `127.0.0.1:${v.port}`);
	return fetch(`http://127.0.0.1:${v.port}${path}`, { redirect: "manual", ...init, headers });
}
async function get<T>(v: ViewerServer, path: string): Promise<T> {
	const r = await req(v, path);
	if (r.status !== 200) throw new Error(`${path}: ${r.status}`);
	return (await r.json()) as T;
}
const status = async (v: ViewerServer, path: string) => {
	const r = await req(v, path);
	await r.body?.cancel();
	return r.status;
};

interface Tick {
	epoch: string;
	head: number;
	revs: Revs;
}

/** An open event stream; `next` is the data of its next tick, or undefined once it ended. */
async function stream(v: ViewerServer, path: string) {
	const reader = (await req(v, path)).body!.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	return {
		cancel: () => reader.cancel(),
		async next(): Promise<Tick | undefined> {
			for (;;) {
				const data = /^data: (.*)\n\n/m.exec(buffer);
				if (data) {
					buffer = buffer.slice(data.index + data[0].length);
					return JSON.parse(data[1]!) as Tick;
				}
				const { done, value } = await reader.read().catch(() => ({ done: true as const, value: undefined }));
				if (done) return undefined;
				buffer += decoder.decode(value, { stream: true });
			}
		},
	};
}

const BOARD_PATHS = ["/api/state", "/api/graph", "/api/overview", "/api/reel", "/api/messages", "/api/raw?kind=board", "/api/raw?kind=members", "/api/raw?kind=view", "/api/transcript?member=coordinator", "/api/events", "/api/context", "/narrator-page"];

/** Two generations of one session, the second with everything a board can show. */
function pair(s: Sessions) {
	const spec: SwarmSpec = { sid: "s1", posts: [["coordinator", "@w go"], ["w", "@coordinator [done]"], ["coordinator", "[done] ok"]], members: { w: { session_file: "w.jsonl" } } };
	const first = writeSwarm(s.session("-Code-x", "s1"), { ...spec, title: "first", startedAt: 1000 });
	const second = join(first, "swarms", "2");
	const shot = join(second, "shot.png");
	writeSwarm(second, { ...spec, title: "second", startedAt: 2000, posts: [...spec.posts!, ["w", `Screenshot: ${shot}`]] });
	writePointer(first, "s1", 2);
	writeFileSync(shot, PNG);
	writeFileSync(join(second, "view.html"), "<p>hi</p>");
	writeTranscript(join(second, "sessions", "w.jsonl"), "w", ["a step"]);
	return { first, second, shot, ids: [idOf(first), idOf(second)] as const };
}

describe("catalog mode", () => {
	test("serves the catalog at /, each board below /s/<id>/, and the same files for both", async () => {
		const s = sessions();
		const { ids } = pair(s);
		const v = serveAll(s);
		const page = await req(v, "/");
		expect([page.status, await page.text()]).toEqual([200, "<title>catalog</title>"]);
		expect(await status(v, "/app.js")).toBe(200);
		for (const id of ids) {
			for (const query of ["", "?x=1"]) {
				const r = await req(v, `/s/${id}${query}`);
				expect([r.status, r.headers.get("location")]).toEqual([308, `/s/${id}/${query}`]);
			}
			const board = await req(v, `/s/${id}/`);
			expect([board.status, await board.text()]).toEqual([200, "<title>board</title>"]);
		}
		for (const path of BOARD_PATHS) expect([path, await status(v, `/s/${ids[1]}${path}`)]).toEqual([path, 200]);
		const missing = ["/catalog.html", "/index.html", "/s", "/s/", "/s/000000000000", "/s/000000000000/", "/s/000000000000/api/state", `/s/${ids[0].toUpperCase()}x/`, `/s/${ids[0]}0/`, `/s/${ids[0]}/app.js`, `/s/${ids[0]}/s/${ids[0]}/`, "/s/../api/state", "/api/state", "/api/context", "/narrator-page", `/s/${ids[0]}/narrator-page`];
		for (const path of missing) expect([path, await status(v, path)]).toEqual([path, 404]);
	});

	test("the catalog is scanned again on request, and `all` shows or hides temporary projects", async () => {
		const s = sessions();
		pair(s);
		writeSwarm(s.session("-tmp-x", "t"), { sid: "t" });
		const v = serveAll(s);
		const swarms = async (query: string) => (await get<CatalogResponse>(v, `/api/catalog${query}`)).totals.swarms;
		expect([await swarms(""), await swarms("?all=1"), await swarms("?all=0")]).toEqual([2, 3, 2]);
		const added = writeSwarm(s.session("-Code-x", "s2"), { sid: "s2" });
		expect(await swarms("")).toBe(2);
		expect(await swarms("?refresh=1")).toBe(3);
		expect(await status(v, "/api/catalog?all=yes")).toBe(400);
		// A link to a swarm newer than the last scan works at once; so does one to a hidden swarm.
		expect(await status(v, `/s/${idOf(writeSwarm(join(added, "by-session", "s3"), { sid: "s3" }))}/`)).toBe(200);
		expect(await status(v, `/s/${idOf(s.session("-tmp-x", "t"))}/api/state`)).toBe(200);
	});

	test("a board knows its place among the generations of its session, and whether it is running now", async () => {
		const s = sessions();
		const { ids, first, second } = pair(s);
		const v = serveAll(s);
		const context = (id: string) => get<BoardContext>(v, `/s/${id}/api/context`);
		const old = await context(ids[0]);
		expect(old).toMatchObject({ catalog: true, readonly: true, live: false, id: ids[0], projectKey: "-Code-x", sessionId: "s1", generation: 1 });
		expect(old.generations).toEqual([
			{ id: ids[1], generation: 2, title: "second", status: "stopped", posts: 4, live: false, current: true },
			{ id: ids[0], generation: 1, title: "first", status: "complete", posts: 3, live: false, current: false },
		]);
		const leases = [first, second].map(dir => acquireLease(dir, "s1"));
		await Bun.sleep(20);
		expect((await context(ids[1])).live).toBe(true);
		expect((await context(ids[0])).live).toBe(false);
		for (const lease of leases) lease.release();
	});

	test("an open page of a rotated generation is told to ask for its context again", async () => {
		const s = sessions();
		const base = writeSwarm(s.session("-Code-x", "s1"), { sid: "s1", title: "one", startedAt: 1000 });
		const leases = [acquireLease(base, "s1")];
		cleanups.push(() => leases.forEach(l => l.release()));
		const v = serveAll(s);
		const at = `/s/${idOf(base)}`;
		const open = await stream(v, `${at}/api/events`);
		const first = (await open.next())!;
		expect(first.revs.context).toBeNumber();
		expect(await get<BoardContext>(v, `${at}/api/context`)).toMatchObject({ live: true, generations: [{ generation: 1, live: true }] });
		const next = writeSwarm(join(base, "swarms", "2"), { sid: "s1", title: "two", startedAt: 2000 });
		leases.push(acquireLease(next, "s1"));
		writePointer(base, "s1", 2);
		const told = (await open.next())!;
		expect(told).toMatchObject({ epoch: first.epoch, head: first.head });
		expect(told.revs.context).toBeGreaterThan(first.revs.context!);
		expect(await get<BoardContext>(v, `${at}/api/context`)).toMatchObject({ live: false, generations: [{ generation: 2, live: true, current: true }, { generation: 1, live: false, current: false, status: "stopped" }] });
		expect((await get<{ revs: Revs }>(v, `${at}/api/state`)).revs.context).toBe(told.revs.context);
	});

	test("every route passes the web board's checks, and every response is hardened", async () => {
		const s = sessions();
		const { ids } = pair(s);
		const v = serveAll(s);
		const paths = ["/", "/app.js", "/api/catalog", `/s/${ids[1]}`, `/s/${ids[1]}/`, ...BOARD_PATHS.map(p => `/s/${ids[1]}${p}`), "/missing"];
		for (const path of paths) {
			const code = async (init: Parameters<typeof req>[2]) => {
				const r = await req(v, path, init);
				await r.body?.cancel();
				return r.status;
			};
			const normal = path === "/missing" ? 404 : path === `/s/${ids[1]}` ? 308 : 200;
			expect([path, await code({})]).toEqual([path, normal]);
			expect([path, await code({ host: "box.tail1.ts.net", headers: { origin: "https://box.tail1.ts.net" } })]).toEqual([path, normal]);
			expect([path, await code({ headers: { "tailscale-funnel-request": "?1" } })]).toEqual([path, 403]);
			expect([path, await code({ headers: { origin: "http://evil.example" } })]).toEqual([path, 403]);
			expect([path, await code({ host: "evil.example" })]).toEqual([path, 421]);
			for (const method of ["POST", "HEAD", "DELETE"]) expect([path, await code({ method })]).toEqual([path, 405]);
			const r = await req(v, path);
			await r.body?.cancel();
			const csp = r.headers.get("content-security-policy") ?? "";
			expect([path, r.headers.get("x-content-type-options"), r.headers.get("access-control-allow-origin")]).toEqual([path, "nosniff", null]);
			expect([path, r.headers.get("cache-control")]).toEqual([path, path === "/" || path === "/app.js" || path === `/s/${ids[1]}/` ? "no-cache" : "no-store"]);
			if (path === "/" || path === `/s/${ids[1]}/`) for (const rule of ["default-src 'none'", "script-src 'self'", "require-trusted-types-for 'script'", "trusted-types 'none'"]) expect(csp).toContain(rule);
			if (path.endsWith("/narrator-page")) expect(csp).toStartWith("sandbox allow-scripts;");
			else expect(csp).toContain("frame-ancestors 'none'");
		}
	});

	test("a board reads only its own swarm's files and the extra roots", async () => {
		const s = sessions();
		const { shot, ids } = pair(s);
		const extra = join(s.root, "extra");
		mkdirSync(extra);
		writeFileSync(join(extra, "ok.png"), PNG);
		const thief = writeSwarm(s.session("-Code-x", "s2"), { sid: "s2", members: { w: {} }, posts: [["w", `Screenshot: ${shot}`], ["w", `Screenshot: ${join(extra, "ok.png")}`]] });
		writeFileSync(join(thief, "view.json"), JSON.stringify({ attention: [{ title: "t", actions: [{ type: "file", target: join(thief, "..", "..", "x.jsonl") }] }] }));
		const frame = (path: string) => `/api/frame?${new URLSearchParams({ path })}`;
		const v = serveAll(s, [extra]);
		expect(await status(v, `/s/${ids[1]}${frame(shot)}`)).toBe(200);
		expect(await status(v, `/s/${idOf(thief)}${frame(shot)}`)).toBe(404);
		expect(await status(v, `/s/${idOf(thief)}${frame(join(extra, "ok.png"))}`)).toBe(200);
		expect(await status(v, `/s/${ids[0]}${frame(shot)}`)).toBe(404); // Not on that board's reel.
	});

	test("keeps a bounded number of boards open, never closing one that is watched", async () => {
		const s = sessions();
		const dirs = Array.from({ length: OPEN_BOARDS + 3 }, (_, i) => writeSwarm(s.session("-Code-x", `s${i}`), { sid: `s${i}`, posts: [["coordinator", "go"]] }));
		const ids = dirs.map(idOf);
		const v = serveAll(s);
		const watched = await stream(v, `/s/${ids[0]}/api/events`);
		const { epoch } = (await watched.next())!;
		const epochOf = async (i: number) => (await get<{ epoch: string }>(v, `/s/${ids[i]}/api/state`)).epoch;
		const second = await epochOf(1);
		for (let i = 2; i < OPEN_BOARDS; i++) await epochOf(i);
		expect(await epochOf(1)).toBe(second); // Used again, so the third is now the oldest idle one.
		const third = await epochOf(2);
		await epochOf(1);
		for (let i = 3; i < ids.length; i++) await epochOf(i);
		expect(v.openBoards).toBe(OPEN_BOARDS);
		expect(await epochOf(0)).toBe(epoch);
		expect(await epochOf(2)).not.toBe(third);
		addPost(dirs[0]!, 2, ["coordinator", "still followed"]);
		expect((await watched.next())?.head).toBe(2);
		await watched.cancel();

		// With all of them watched, one more still opens, and goes again when it is no longer looked at.
		const streams = await Promise.all(ids.slice(0, OPEN_BOARDS).map(id => stream(v, `/s/${id}/api/events`)));
		await epochOf(OPEN_BOARDS);
		await epochOf(OPEN_BOARDS + 1);
		expect(v.openBoards).toBe(OPEN_BOARDS + 1);
		for (const open of streams) await open.cancel();
		for (const deadline = Date.now() + 2000; v.openBoards > OPEN_BOARDS && Date.now() < deadline; await Bun.sleep(5)) {
			await epochOf(OPEN_BOARDS + 1);
			await epochOf(OPEN_BOARDS + 2);
		}
		expect(v.openBoards).toBe(OPEN_BOARDS);
	});

	test("a running swarm's posts reach an open page; a replaced board starts a new epoch", async () => {
		const s = sessions();
		const dir = writeSwarm(s.session("-Code-x", "s1"), { sid: "s1", members: { w: {} }, posts: [["w", "@coordinator one"], ["w", "two"]] });
		const v = serveAll(s);
		const at = `/s/${idOf(dir)}`;
		const open = await stream(v, `${at}/api/events`);
		const first = (await open.next())!;
		addPost(dir, 3, ["w", "three"]);
		expect(await open.next()).toMatchObject({ epoch: first.epoch, head: 3 });
		replaceFile(join(dir, "board.jsonl"), postLine(1, ["w", "@coordinator anew"]));
		const anew = (await open.next())!;
		expect(anew.head).toBe(1);
		expect(anew.epoch).not.toBe(first.epoch);
		const graph = await get<{ epoch: string; edges: { count: number }[] }>(v, `${at}/api/graph`);
		expect(graph).toMatchObject({ epoch: anew.epoch, edges: [{ from: "w", to: "coordinator", count: 1 }] });
		v.stop();
		expect(await open.next()).toBeUndefined();
	});

	test("viewing leaves the archive untouched", async () => {
		const s = sessions();
		const { ids } = pair(s);
		const before = snapshot(s.root);
		const v = serveAll(s);
		await status(v, "/api/catalog?refresh=1");
		for (const id of ids) for (const path of BOARD_PATHS) await status(v, `/s/${id}${path}`);
		expect(snapshot(s.root)).toEqual(before);
	});
});

describe("single mode", () => {
	test("serves one swarm's board at / and no catalog", async () => {
		const s = sessions();
		const { second, ids } = pair(s);
		const v = start(new ViewerServer({ mode: "single", webDir: web, dir: second, extraRoots: [] }));
		expect(await (await req(v, "/")).text()).toBe("<title>board</title>");
		for (const path of BOARD_PATHS) expect([path, await status(v, path)]).toEqual([path, 200]);
		expect(await get<BoardContext>(v, "/api/context")).toEqual({ catalog: false, readonly: true, live: false, id: ids[1], project: "Code-x", projectKey: "-Code-x", sessionId: "s1", generation: 2, generations: [] });
		for (const path of ["/api/catalog", `/s/${ids[1]}`, `/s/${ids[1]}/`, "/catalog.html"]) expect([path, await status(v, path)]).toEqual([path, 404]);
	});

	test("refuses a directory without a swarm, and a catalog without its page", () => {
		const s = sessions();
		expect(() => new ViewerServer({ mode: "single", webDir: web, dir: s.root, extraRoots: [] })).toThrow("holds no swarm");
		const bare = join(s.root, "web");
		mkdirSync(bare);
		for (const name of ["index.html", "narrator-frame.js"]) writeFileSync(join(bare, name), "");
		expect(() => new ViewerServer({ mode: "catalog", webDir: bare, catalog: new SwarmCatalog({ root: s.root }), extraRoots: [] })).toThrow("catalog.html");
	});
});
