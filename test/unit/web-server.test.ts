// The opt-in web board: loopback, GET-only, Host/Origin and filesystem containment, response
// headers, the paged and incremental API, the event stream, and its cost on a long board.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS, TIMING } from "../../src/env.ts";
import { RuntimeReadModel } from "../../src/runtime/read-model.ts";
import { postedFrames, project, type ReelFrame } from "../../src/ui/model.ts";
import type { Overview } from "../../src/ui/web/overview.ts";
import { isLoopbackAuthority, WebBoard } from "../../src/ui/web/server.ts";
import type { Edge, Revs } from "../../src/ui/web/state.ts";
import { fastTimers, Harness, until } from "../helpers/harness.ts";

interface Envelope {
	epoch: string;
	head: number;
	revs: Revs;
}
interface MemberRow {
	name: string;
	unread: number;
	owed: number;
	posts: number;
	[key: string]: unknown;
}
interface State extends Envelope {
	full: boolean;
	members: MemberRow[];
	channels: { name: string; topic: string; archived: boolean; posts: number; lastSeq: number }[];
	coordinatorCursor: number;
	narratorPage: string | null;
	stateLine: string;
}
interface Message {
	seq: number;
	agent: string;
	text: string;
	channel: string;
	mentions: string[];
	all: boolean;
	channelMentions?: string[];
	control?: Record<string, unknown>;
}
interface Bounds {
	epoch: string;
	head: number;
	moreBefore: boolean;
	moreAfter: boolean;
	nextBefore: number;
	nextAfter: number;
	anchor?: number;
}
type Messages = Bounds & { items: Message[] };

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
let web: string;
let outside: string;
const timing = { ...TIMING };
const hs: Harness[] = [];
const boards: WebBoard[] = [];

beforeAll(() => {
	// No wake here gets a receipt; a long wait for one keeps the coordinator's state still.
	fastTimers({ webTickMs: 10, uiFilePollMs: 25, coordinatorReceiptMs: 60_000 });
	outside = mkdtempSync(join(tmpdir(), "swarm-web-"));
	web = join(outside, "web");
	mkdirSync(join(web, "assets", ".hidden"), { recursive: true });
	writeFileSync(join(web, "index.html"), "<!doctype html><title>board</title>");
	writeFileSync(join(web, "app.js"), "export {};");
	writeFileSync(join(web, "narrator-frame.js"), "window.narrator = {};");
	writeFileSync(join(web, "assets", "logo.png"), PNG);
	writeFileSync(join(web, "assets", "mark.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
	writeFileSync(join(web, "notes.md"), "not served");
	writeFileSync(join(web, "other.html"), "not served");
	writeFileSync(join(web, "catalog.html"), "not served by a session's own board");
	writeFileSync(join(outside, "secret.js"), "secret");
	symlinkSync(join(outside, "secret.js"), join(web, "linked.js"));
	symlinkSync(outside, join(web, "linked-dir"));
});
afterAll(() => {
	Object.assign(TIMING, { webTickMs: timing.webTickMs, uiFilePollMs: timing.uiFilePollMs, coordinatorReceiptMs: timing.coordinatorReceiptMs });
	rmSync(outside, { recursive: true, force: true });
});
afterEach(async () => {
	for (const b of boards.splice(0)) b.stop();
	for (const h of hs.splice(0)) await h.close();
});

function harness(): Harness {
	const h = new Harness({ mode: "tui" });
	hs.push(h);
	return h;
}

function serve(h: Harness, model = new RuntimeReadModel(h.rt)): WebBoard {
	const b = new WebBoard(model, { webDir: web, swarmDir: h.dir, extraRoots: [] });
	boards.push(b);
	b.start();
	return b;
}

/** A read model that counts who is subscribed to it. */
class WatchedModel extends RuntimeReadModel {
	listeners = 0;
	override onChange(cb: () => void): () => void {
		this.listeners++;
		const off = super.onChange(cb);
		return () => {
			this.listeners--;
			off();
		};
	}
}

/** A worker `ui` that reported one screenshot, and a view.json with one good and one bad file action. */
async function board() {
	const h = harness();
	mkdirSync(join(h.dir, "shots"), { recursive: true });
	const shot = join(h.dir, "shots", "a.png");
	const unlisted = join(h.dir, "shots", "unlisted.png");
	const notes = join(h.dir, "notes.txt");
	writeFileSync(shot, PNG);
	writeFileSync(unlisted, "not on the reel");
	writeFileSync(notes, "file body");
	let reported = false;
	h.factory.brains.set("ui", async t => {
		if (!reported) await t.call("post_message", { text: `@coordinator [done]\nScreenshot: ${shot} | first` });
		reported = true;
	});
	await h.swarm({ action: "add", name: "ui", brief: "x" });
	await until(() => h.member("ui").phase === "idle" && h.binding.wakes.length === 1, 1000, "ui idle and its report on the way");
	view(h, { attention: [{ id: "a", title: "t", actions: [{ type: "file", target: notes }, { type: "file", target: "/etc/passwd" }] }] });
	return { h, b: serve(h), shot, unlisted, notes };
}

function view(h: Harness, json: unknown): void {
	writeFileSync(join(h.dir, "view.json"), typeof json === "string" ? json : JSON.stringify(json));
	h.rt.changed();
}

function post(h: Harness, text: string, name = "coordinator", channel?: string): number {
	const r = h.rt.commitPost(h.member(name), text, { channel });
	if ("error" in r) throw new Error(r.error);
	return r.msg.seq;
}

function req(b: WebBoard, path: string, init: RequestInit & { host?: string } = {}) {
	const headers = new Headers(init.headers);
	headers.set("host", init.host ?? `127.0.0.1:${b.port}`);
	return fetch(`http://127.0.0.1:${b.port}${path}`, { ...init, headers });
}

async function get<T>(b: WebBoard, path: string): Promise<T> {
	const r = await req(b, path);
	if (r.status !== 200) throw new Error(`${path}: ${r.status}`);
	return (await r.json()) as T;
}

const query = (path: string, params: Record<string, string | number>) =>
	`${path}?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}`;

/** The status line for a request target sent byte for byte, which fetch would normalize. */
function rawStatus(b: WebBoard, target: string): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const socket = connect(b.port!, "127.0.0.1", () => socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${b.port}\r\nConnection: close\r\n\r\n`));
	socket.once("data", d => {
		resolve(Number(d.toString("latin1").split(" ")[1]));
		socket.destroy();
	});
	socket.once("error", reject);
	return promise;
}

async function stream(b: WebBoard) {
	const res = await req(b, "/api/events");
	const reader = res.body!.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	return {
		res,
		cancel: () => reader.cancel(),
		/** The next tick, or undefined once the server ended the stream. */
		async next(): Promise<Envelope | undefined> {
			for (;;) {
				const end = buffer.indexOf("\n\n");
				if (end >= 0) {
					const event = buffer.slice(0, end);
					buffer = buffer.slice(end + 2);
					const data = /^data: (.*)$/m.exec(event)?.[1];
					if (data) return JSON.parse(data) as Envelope;
					continue;
				}
				try {
					const { done, value } = await reader.read();
					if (done) return undefined;
					buffer += decoder.decode(value, { stream: true });
				} catch {
					return undefined;
				}
			}
		},
	};
}

describe("access", () => {
	test("an omitted loopback port denotes only the active scheme's default", () => {
		for (const name of ["127.0.0.1", "LOCALHOST", "[::1]"]) {
			for (const [scheme, port] of [["http", 80], ["https", 443]] as const) {
				expect(isLoopbackAuthority(name, port, scheme)).toBe(true);
				expect(isLoopbackAuthority(`${name}:${port}`, port, scheme)).toBe(true);
				expect(isLoopbackAuthority(name, 40593, scheme)).toBe(false);
				expect(isLoopbackAuthority(name, scheme === "http" ? 443 : 80, scheme)).toBe(false);
				expect(isLoopbackAuthority(`${name}:${port}`, 40593, scheme)).toBe(false);
				expect(isLoopbackAuthority(`${name}:0${port}`, port, scheme)).toBe(false);
				expect(isLoopbackAuthority(`${name}:${port}:${port}`, port, scheme)).toBe(false);
			}
		}
		expect(isLoopbackAuthority("localhost.evil.example", 80, "http")).toBe(false);
	});

	test("constructing binds nothing; start binds loopback; stop closes it", async () => {
		const h = harness();
		const b = new WebBoard(new RuntimeReadModel(h.rt), { webDir: web, swarmDir: h.dir, extraRoots: [] });
		boards.push(b);
		expect(b.running).toBe(false);
		expect(b.port).toBeUndefined();
		expect(b.link()).toBeUndefined();
		const port = b.start(0);
		expect(b.link()).toBe(`http://127.0.0.1:${port}/`);
		expect((await req(b, "/")).status).toBe(200);
		b.stop();
		expect(b.port).toBeUndefined();
		expect(b.link()).toBeUndefined();
		await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
		expect(b.start(port)).toBe(port);
		expect((await req(b, "/")).status).toBe(200);
	});

	test("direct and proxied GETs require an allowlisted Host and matching Origin when present", async () => {
		const b = serve(harness());
		const path = "/api/state";
		for (const host of [`127.0.0.1:${b.port}`, `localhost:${b.port}`, `[::1]:${b.port}`]) {
			expect((await req(b, path, { host })).status).toBe(200);
			expect((await req(b, path, { host, headers: { origin: `http://${host}` } })).status).toBe(200);
		}
		for (const [host, origin] of [
			["HOST.TAILNET.ts.net", "https://host.tailnet.ts.net"],
			["host.tailnet.ts.net", "https://host.tailnet.ts.net:443"],
			["host.tailnet.ts.net:443", "https://host.tailnet.ts.net"],
			["host.tailnet.ts.net:8443", "https://host.tailnet.ts.net:8443"],
		] as const) {
			expect((await req(b, path, { host, headers: { origin } })).status).toBe(200);
		}
		expect((await req(b, path, { headers: { origin: `https://127.0.0.1:${b.port}`, "x-forwarded-proto": "https" } })).status).toBe(200);

		for (const host of [
			"evil.example", "evil-ts.net", "ts.net", "x.ts.net.evil.com", "x..ts.net",
			"-x.ts.net", "x-.ts.net", "127.0.0.1:1", "localhost", "user@x.ts.net",
			"x.ts.net:65536", "x.ts.net:", "x.ts.net/path", "x.ts.net,localhost",
		]) {
			expect((await req(b, path, { host })).status).toBe(421);
		}
		for (const [host, origin] of [
			[`127.0.0.1:${b.port}`, "http://evil.example"],
			[`127.0.0.1:${b.port}`, `http://localhost:${b.port}`],
			[`127.0.0.1:${b.port}`, `https://127.0.0.1:${b.port}`],
			["host.ts.net", "http://host.ts.net"],
			["host.ts.net", "https://user@host.ts.net"],
			["host.ts.net", "https://host.ts.net/path"],
			["host.ts.net", "https://other.ts.net"],
			["host.ts.net:8443", "https://host.ts.net"],
			["host.ts.net:8443", "https://host.ts.net:8443:443"],
			["host.ts.net:443", "https://host.ts.net:443:443"],
			["host.ts.net", "https://host.ts.net:"],
			["host.ts.net", "https://host.ts.net:0443"],
			["host.ts.net", "https://host.ts.net/"],
			["host.ts.net", "https://host.ts.net?"],
			["host.ts.net", "https://host.ts.net#"],
			["host.ts.net", "https://host%2ets.net"],
			[`127.0.0.1:${b.port}`, `http://127.0.0.1:${b.port}:80`],
			[`[::1]:${b.port}`, `http://[::1]:${b.port}:80`],
			["host.ts.net", "null"],
		] as const) {
			expect((await req(b, path, { host, headers: { origin } })).status).toBe(403);
		}
		expect((await req(b, path, { host: "evil.example", headers: { "x-forwarded-host": "host.ts.net", "x-forwarded-proto": "https" } })).status).toBe(421);
	});

	test("every route refuses other methods, foreign hosts and origins, and public Funnel traffic", async () => {
		const { h, b } = await board();
		writeFileSync(join(h.dir, "view.html"), "<p>hi</p>");
		h.rt.changed();
		const host = "host.tailnet.ts.net";
		const headers = { origin: `https://${host}`, "x-forwarded-proto": "https" };
		for (const path of ["/", "/app.js", "/narrator-page", "/api/state", "/api/messages", "/api/raw?kind=board", "/api/events"]) {
			const ok = await req(b, path, { host, headers });
			expect([path, ok.status]).toEqual([path, 200]);
			await ok.body?.cancel();
			for (const value of ["?1", ""]) expect((await req(b, path, { host, headers: { ...headers, "Tailscale-Funnel-Request": value } })).status).toBe(403);
			expect((await req(b, path, { host: "evil.example" })).status).toBe(421);
			expect((await req(b, path, { headers: { origin: "http://evil.example" } })).status).toBe(403);
			for (const method of ["POST", "HEAD", "OPTIONS", "PUT", "DELETE"]) {
				const r = await req(b, path, { method });
				expect(r.status).toBe(405);
				expect(r.headers.get("allow")).toBe("GET");
			}
		}
	});

	test("every response is hardened; only the narrator's page may be framed, and it is sandboxed", async () => {
		const { h, b, shot, notes } = await board();
		writeFileSync(join(h.dir, "view.html"), "<p>hi</p>");
		h.rt.changed();
		const paths = [
			"/", "/app.js", "/assets/logo.png", "/narrator-page", "/api/state", "/api/graph", "/api/overview", "/api/reel", "/api/messages",
			"/api/raw?kind=members", "/api/transcript?member=ui", "/api/events", query("/api/frame", { path: shot }), query("/api/file", { path: notes }), "/missing",
		];
		for (const path of paths) {
			const r = await req(b, path);
			await r.body?.cancel();
			expect([path, r.headers.get("x-content-type-options")]).toEqual([path, "nosniff"]);
			expect(r.headers.get("referrer-policy")).toBe("no-referrer");
			expect(r.headers.get("cross-origin-resource-policy")).toBe("same-origin");
			expect(r.headers.get("access-control-allow-origin")).toBeNull();
			const fixed = path === "/" || path === "/app.js" || path === "/assets/logo.png";
			expect([path, r.headers.get("cache-control")]).toEqual([path, fixed ? "no-cache" : "no-store"]);
			const csp = r.headers.get("content-security-policy") ?? "";
			expect([path, csp.includes("frame-ancestors 'none'")]).toEqual([path, path !== "/narrator-page"]);
		}
		const main = (await req(b, "/")).headers.get("content-security-policy") ?? "";
		for (const rule of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "frame-src 'self'", "base-uri 'none'", "require-trusted-types-for 'script'"]) expect(main).toContain(rule);
		expect(main).not.toContain("unsafe");
		const narrator = (await req(b, "/narrator-page")).headers.get("content-security-policy") ?? "";
		for (const rule of ["sandbox allow-scripts;", "default-src 'none'", "frame-ancestors 'self'"]) expect(narrator).toContain(rule);
		expect(narrator).not.toMatch(/allow-same-origin|connect-src/);
	});
});

describe("static files", () => {
	test("serves web/ scripts, styles and images by exact route, never a link, another type or a path outside", async () => {
		const b = serve(harness());
		for (const [path, type] of [["/", "text/html"], ["/app.js", "text/javascript"], ["/assets/logo.png", "image/png"], ["/assets/mark.svg", "image/svg+xml"]] as const) {
			const r = await req(b, path);
			expect(r.status).toBe(200);
			expect(r.headers.get("content-type")).toStartWith(type);
			const again = await req(b, path, { headers: { "if-none-match": r.headers.get("etag") ?? "" } });
			expect(again.status).toBe(304);
		}
		for (const path of ["/index.html", "/catalog.html", "/api/catalog", "/other.html", "/notes.md", "/linked.js", "/linked-dir/secret.js", "/assets", "/assets/", "/app.js/"]) expect([path, (await req(b, path)).status]).toEqual([path, 404]);
		for (const target of ["/../secret.js", "/assets/../../secret.js", "/..%2fsecret.js", "/%2e%2e/secret.js", "//secret.js", "/assets/..%5c..%5csecret.js"]) expect([target, await rawStatus(b, target)]).toEqual([target, 404]);
	});

	test("refuses to start without its page or with a bridge that would end its own script element", () => {
		const h = harness();
		const dir = join(h.root, "web");
		mkdirSync(dir);
		const make = () => new WebBoard(new RuntimeReadModel(h.rt), { webDir: dir, swarmDir: h.dir, extraRoots: [] });
		expect(make).toThrow("index.html");
		writeFileSync(join(dir, "index.html"), "x");
		expect(make).toThrow("narrator-frame.js");
		for (const bad of ["a('</SCRIPT >')", "a('<!-- <script>')"]) {
			writeFileSync(join(dir, "narrator-frame.js"), bad);
			expect(make).toThrow("cannot be inlined");
		}
		writeFileSync(join(dir, "narrator-frame.js"), "ok()");
		expect(make).not.toThrow();
	});
});

describe("state, graph and epoch", () => {
	test("the context says that this is a session's own board, not an archive", async () => {
		const b = serve(harness());
		expect(await get<unknown>(b, "/api/context")).toEqual({ catalog: false, readonly: false, live: true, generations: [] });
		expect((await get<State>(b, "/api/state")).revs).not.toHaveProperty("context");
	});

	test("state lists the roster without paths to session files, and `since` returns only changed members", async () => {
		const { h, b } = await board();
		const full = await get<State>(b, "/api/state");
		expect(full.full).toBe(true);
		expect(full.head).toBe(h.rt.board.head);
		expect(full.members.map(m => m.name)).toEqual(["coordinator", "ui"]);
		for (const m of full.members) for (const key of ["sessionFile", "conversationId", "liveAgentId"]) expect(key in m).toBe(false);
		const same = await get<State>(b, `/api/state?since=${full.revs.state}`);
		expect(same).toMatchObject({ epoch: full.epoch, revs: full.revs, full: false, members: [] });
		expect(same.stateLine).toBe(full.stateLine);

		h.member("ui").tracker.activity = "running tests";
		h.rt.changed();
		const delta = await get<State>(b, `/api/state?since=${full.revs.state}`);
		expect(delta.revs.state).toBeGreaterThan(full.revs.state);
		expect(delta.revs).toMatchObject({ graph: full.revs.graph, reel: full.revs.reel, view: full.revs.view });
		expect(delta.members.map(m => [m.name, m.activity])).toEqual([["ui", "running tests"]]);
	});

	test("a member that leaves the roster turns the next delta into a full state", async () => {
		const { h, b } = await board();
		await h.swarm({ action: "add", name: "gone", brief: "x" });
		const before = await get<State>(b, "/api/state");
		expect(before.members.map(m => m.name)).toContain("gone");
		h.rt.members.delete("gone");
		h.rt.changed();
		const after = await get<State>(b, `/api/state?since=${before.revs.state}`);
		expect(after.full).toBe(true);
		expect(after.members.map(m => m.name)).toEqual(["coordinator", "ui"]);
		expect((await get<State>(b, `/api/state?since=${after.revs.state}`)).full).toBe(false);
	});

	test("each edge counts exactly the posts that author + mention lists; since returns only changed edges", async () => {
		const { h, b } = await board();
		await h.swarm({ action: "add", name: "lib-1", brief: "x" });
		await h.swarm({ action: "add", name: "lib-2", brief: "x" });
		h.rt.createChannel(h.rt.coordinator, "docs", "");
		h.rt.subscribe(h.rt.coordinator, "subscribe", "docs", [h.member("lib-2")]);
		post(h, "@all hello");
		post(h, "@lib both, @all too");
		post(h, "@#docs readers", "coordinator", "docs");
		post(h, "@ui and @coordinator", "lib-1");
		post(h, "nobody in particular", "lib-1");
		const graph = await get<Envelope & { full: boolean; edges: Edge[] }>(b, "/api/graph");
		expect(graph.full).toBe(true);
		expect(graph.edges.length).toBeGreaterThan(4);
		for (const e of graph.edges) {
			expect(e.count).toBe(e.direct + e.viaAll);
			const { items } = await get<Messages>(b, query("/api/messages", { author: e.from, mention: e.to }));
			expect([e.from, e.to, items.length, items.at(-1)?.seq]).toEqual([e.from, e.to, e.count, e.lastSeq]);
		}
		const edge = (from: string, to: string) => graph.edges.find(e => e.from === from && e.to === to);
		// The brief, "@lib" by prefix; "@all hello" reaches lib-1 only as @all.
		expect(edge("coordinator", "lib-1")).toMatchObject({ direct: 2, viaAll: 1 });
		expect(edge("coordinator", "lib-2")).toMatchObject({ direct: 3, viaAll: 1 });
		expect(edge("coordinator", "ui")).toMatchObject({ direct: 1, viaAll: 2 });

		post(h, "@ui again", "lib-1");
		const delta = await get<Envelope & { full: boolean; edges: Edge[] }>(b, `/api/graph?since=${graph.revs.graph}`);
		expect(delta.full).toBe(false);
		expect(delta.edges).toEqual([{ from: "lib-1", to: "ui", count: 2, direct: 2, viaAll: 0, lastSeq: h.rt.board.head }]);
		const state = await get<State>(b, "/api/state");
		expect(state.channels).toMatchObject([{ name: "main" }, { name: "docs", archived: false, posts: 1 }]);
	});

	test("a second server for the same swarm has its own epoch", async () => {
		const { h, b } = await board();
		const other = serve(h);
		expect((await get<State>(b, "/api/state")).epoch).not.toBe((await get<State>(other, "/api/state")).epoch);
	});

	test("malformed parameters are refused, unknown ones ignored", async () => {
		const { b } = await board();
		for (const path of [
			"/api/state?since=x", "/api/graph?since=-1", "/api/messages?before=1&after=2", "/api/messages?around=1e3", "/api/messages?limit=ten",
			"/api/messages?controls=yes", `/api/messages?q=${"x".repeat(LIMITS.webSearchChars + 1)}`, "/api/raw", "/api/raw?kind=../x", "/api/transcript?member=ui&limit=-5",
		]) expect([path, (await req(b, path)).status]).toEqual([path, 400]);
		expect((await req(b, "/api/state?v=12")).status).toBe(200);
	});
});

describe("messages", () => {
	/** 60 posts by two authors over two channels, with controls among them. */
	async function log() {
		const h = harness();
		await h.swarm({ action: "add", name: "lib", brief: "x" });
		h.rt.createChannel(h.rt.coordinator, "docs", "manuals");
		for (let i = 0; i < 57; i++) post(h, `note ${i}${i % 9 ? "" : " (Rare.*)"}${i % 5 ? "" : " @lib"}`, i % 3 ? "coordinator" : "lib", i % 4 ? undefined : "docs");
		return { h, b: serve(h), all: h.rt.board.messages };
	}

	test("walking back from the latest page, and forward from the start, visits every match exactly once", async () => {
		const { b, all } = await log();
		const cases: [Record<string, string>, (m: (typeof all)[number]) => boolean][] = [
			[{}, () => true],
			[{ controls: "0" }, m => !m.control],
			[{ channel: "docs" }, m => m.channel === "docs"],
			[{ channel: "main" }, m => !m.channel],
			[{ author: "lib" }, m => m.agent === "lib"],
			[{ mention: "lib" }, m => m.ring.mentions.has("lib")],
			[{ q: "(rare.*)" }, m => m.text.includes("(Rare.*)")],
			[{ author: "coordinator", channel: "docs", q: "NOTE" }, m => m.agent === "coordinator" && m.channel === "docs" && !m.control],
			[{ q: "no such text" }, () => false],
		];
		for (const [filter, match] of cases) {
			const expected = all.filter(match).map(m => m.seq);
			const back: number[] = [];
			let page = await get<Messages>(b, query("/api/messages", { ...filter, limit: 7 }));
			expect(page.moreAfter).toBe(false);
			expect(page.nextAfter).toBe(all.length);
			for (;;) {
				back.unshift(...page.items.map(m => m.seq));
				if (!page.moreBefore) break;
				expect(page.items.length).toBe(7);
				page = await get<Messages>(b, query("/api/messages", { ...filter, limit: 7, before: page.nextBefore }));
				expect(page.items.length).toBeGreaterThan(0);
			}
			expect([filter, back]).toEqual([filter, expected]);
			const forward: number[] = [];
			for (let after = 0; ; ) {
				const next = await get<Messages>(b, query("/api/messages", { ...filter, limit: 7, after }));
				forward.push(...next.items.map(m => m.seq));
				after = next.nextAfter;
				if (!next.moreAfter) break;
			}
			expect([filter, forward]).toEqual([filter, expected]);
		}
	});

	test("following a filtered tail advances past posts that do not match", async () => {
		const { h, b, all } = await log();
		const first = await get<Messages>(b, "/api/messages?author=lib&limit=3");
		expect(first.nextAfter).toBe(all.length);
		post(h, "not from lib");
		const quiet = await get<Messages>(b, `/api/messages?author=lib&after=${first.nextAfter}`);
		expect(quiet).toMatchObject({ items: [], moreAfter: false, nextAfter: all.length });
		const seq = post(h, "from lib", "lib");
		const news = await get<Messages>(b, `/api/messages?author=lib&after=${quiet.nextAfter}`);
		expect(news.items.map(m => m.seq)).toEqual([seq]);
	});

	test("around centres on a post, joins its neighbours without a gap, and clamps past the end", async () => {
		const { b, all } = await log();
		const mid = await get<Messages>(b, "/api/messages?around=30&limit=10");
		expect(mid.anchor).toBe(30);
		expect(mid.items.map(m => m.seq)).toEqual([26, 27, 28, 29, 30, 31, 32, 33, 34, 35]);
		expect(mid).toMatchObject({ moreBefore: true, moreAfter: true, nextBefore: 26, nextAfter: 35 });
		expect((await get<Messages>(b, `/api/messages?before=${mid.nextBefore}&limit=1`)).items[0]?.seq).toBe(25);
		expect((await get<Messages>(b, `/api/messages?after=${mid.nextAfter}&limit=1`)).items[0]?.seq).toBe(36);
		const past = await get<Messages>(b, "/api/messages?around=99999&limit=10");
		expect(past.anchor).toBe(all.length);
		expect(past.items).toHaveLength(10);
		expect(past.items.at(-1)?.seq).toBe(all.length);
		expect((await get<Messages>(b, "/api/messages?limit=100000")).items.length).toBeLessThanOrEqual(LIMITS.webPage.maxLimit);
	});

	test("an empty board answers every kind of page", async () => {
		const b = serve(harness());
		for (const q of ["", "?before=5", "?after=5", "?after=0", "?around=1"])
			expect(await get<Messages>(b, `/api/messages${q}`)).toMatchObject({ head: 0, items: [], moreBefore: false, moreAfter: false });
	});

	test("an item carries its channel and addressees; a control never exposes stored channel sets", async () => {
		const { h, b } = await log();
		h.rt.subscribe(h.rt.coordinator, "subscribe", "docs", [h.member("lib")]);
		post(h, "@lib @all @#docs see <b>this</b>", "coordinator", "docs");
		const { items } = await get<Messages>(b, "/api/messages?limit=2");
		expect(items[0]).toMatchObject({ agent: "coordinator", channel: "main", mentions: [], control: { op: "subscribe", channel: "docs", members: ["lib"] } });
		expect(Object.keys(items[0]?.control ?? {})).not.toContain("next");
		expect(items[1]).toMatchObject({ channel: "docs", mentions: ["lib"], all: true, channelMentions: ["docs"], text: "@lib @all @#docs see <b>this</b>" });
	});

	test("raw board lines page like messages and parse back to the stored records", async () => {
		const { h, b, all } = await log();
		const page = await get<Bounds & { lines: { seq: number; line: string }[] }>(b, "/api/raw?kind=board&limit=5");
		expect(page).toMatchObject({ moreBefore: true, moreAfter: false, nextBefore: all.length - 4 });
		expect(page.lines.map(l => JSON.parse(l.line))).toEqual(all.slice(-5).map(({ ring: _ring, ...record }) => record));
		h.rt.flushStructural();
		const roster = await get<{ text: string }>(b, "/api/raw?kind=members");
		expect(Object.keys(JSON.parse(roster.text).members)).toContain("lib");
	});
});

describe("overview", () => {
	test("without a narrator, plan.json groups the work and the runtime supplies the attention", async () => {
		const { h, b } = await board();
		unlinkSync(join(h.dir, "view.json"));
		writeFileSync(join(h.dir, "plan.json"), JSON.stringify({
			goal: { title: "Ship it", line: "In two steps." },
			tasks: { ui: "Draw the page" },
			threads: [{ id: "t-page", title: "Page", goal: "It renders.", tasks: ["ui"] }],
		}));
		const seq = post(h, "@coordinator [blocked] need a decision", "ui");
		const o = await get<Overview>(b, "/api/overview");
		expect(o.goal).toEqual({ title: "Ship it", line: "In two steps." });
		expect(o.threads).toMatchObject([{ id: "t-page", title: "Page", goal: "It renders.", rows: [{ owners: ["ui"], title: "Draw the page", resultSeq: seq }] }]);
		expect(o.attention.find(a => a.kind === "blocked")).toMatchObject({
			severity: "high", member: "ui", seq,
			actions: [{ type: "board_post", target: seq }, { type: "open_conv", target: "ui" }],
		});
		expect(o.asOfSeq).toBe(0);
	});

	test("a narrator's view keeps every workstream, orders attention, and passes only allowed actions", async () => {
		const { h, b, notes } = await board();
		const actions = [
			{ type: "open_conv", target: "ui", label: "Open" }, { type: "open_conv", target: "stranger" },
			{ type: "board_post", target: 1 }, { type: "board_post", target: 9999 }, { type: "board_post", target: "1" },
			{ type: "url", target: "https://github.com/x/y" }, { type: "url", target: "https://gist.github.com/x" }, { type: "url", target: "http://github.com/x" },
			{ type: "url", target: "https://evilgithub.com/" }, { type: "url", target: "https://github.com.evil.example/" }, { type: "url", target: "https://a:b@github.com/" },
			{ type: "url", target: "javascript:alert(1)//github.com" },
			{ type: "file", target: notes }, { type: "file", target: "/etc/passwd" }, { type: "file", target: join(h.dir, "missing.txt") },
			{ type: "run", target: "rm" }, null, "x",
		];
		view(h, {
			version: 1, as_of_seq: 2, headline: "Nearly there", running_summary: "One left.", phase: { label: "Review", index: 3, total: 4 },
			goal: { title: "Goal", line: "Line" }, now: { ui: "Drawing", stranger: "?" }, feedback_ack: { through_seq: 2, text: "ok" },
			threads: [{ id: "t", title: "T", goal: "g", now: "n", workstreams: ["w1", "nope"] }],
			workstreams: [
				{ id: "w1", title: "Long title", owners: ["ui"], state: "active", note: "note", progress: { done: 9, total: 4 }, short: { title: "Short", line: "Brief" }, refs: [{ seq: 1 }] },
				{ id: "w2", title: "Unassigned", owners: [], state: "queued" },
			],
			attention: [{ id: "low", kind: "fyi", severity: "low", title: "fyi" }, { id: "top", kind: "decision", severity: "high", title: "Pick one", why: "blocks", actions }],
			milestones: [{ id: "m", text: "Posted", refs: [{ seq: 1 }] }],
		});
		const o = await get<Overview>(b, "/api/overview");
		expect(o).toMatchObject({ headline: "Nearly there", phase: { label: "Review", index: 3, total: 4 }, now: { ui: "Drawing" }, feedbackAck: { throughSeq: 2, text: "ok" }, asOfSeq: 2 });
		expect(o.now).not.toHaveProperty("stranger");
		expect(o.threads.map(t => [t.title, t.rows.map(r => r.id)])).toEqual([["T", ["w1"]], ["Other work", ["w2"]]]);
		expect(o.threads[0]?.rows[0]).toMatchObject({ title: "Short", note: "Brief", workState: "active", progress: { done: 4, total: 4 }, seq: 1 });
		expect(o.threads[1]?.rows[0]).toMatchObject({ owners: [], state: "", title: "Unassigned" });
		const ids = o.attention.map(a => a.id);
		expect(ids[0]).toBe("top");
		expect(ids.at(-1)).toBe("low");
		expect(o.attention[0]?.detail).toBe("blocks");
		expect(o.attention[0]?.actions.map(a => [a.type, a.target])).toEqual([
			["open_conv", "ui"], ["board_post", 1], ["url", "https://github.com/x/y"], ["url", "https://gist.github.com/x"], ["file", notes],
		]);
	});

	test("wrongly typed or invalid view and plan files never fail a request; the last good view stays", async () => {
		const { h, b } = await board();
		const junk = [null, 1, "x", [], {}, [null], [1, "x", []], [{ actions: 1, refs: {}, owners: [1, null], short: [], progress: "x", id: 3, title: {} }], { frames: [null, 1, { path: 1 }, { markdown: 2 }] }];
		const keys = ["goal", "threads", "workstreams", "attention", "milestones", "risks", "now", "phase", "feedback_ack", "reel", "headline", "as_of_seq", "tasks"];
		for (const value of junk) {
			const doc = Object.fromEntries(keys.map(k => [k, value]));
			writeFileSync(join(h.dir, "plan.json"), JSON.stringify(doc));
			view(h, doc);
			for (const path of ["/api/state", "/api/overview", "/api/reel"]) expect([value, path, (await req(b, path)).status]).toEqual([value, path, 200]);
		}
		view(h, { headline: "good" });
		const before = await get<State>(b, "/api/state");
		view(h, "{ torn");
		const o = await get<Envelope & Overview>(b, "/api/overview");
		expect(o.headline).toBe("good");
		expect(o.errors.view).toBe("invalid");
		expect(o.revs.view).toBeGreaterThan(before.revs.view);
		expect(await get(b, "/api/raw?kind=view")).toMatchObject({ text: "{ torn", error: "invalid", view: { headline: "good" } });
	});
});

describe("reel, frames and files", () => {
	type Reel = Envelope & { frames: (ReelFrame & { ts?: number })[] };

	test("only the reel's images and the narrator's declared files are readable, and never through a later symlink", async () => {
		const { h, b, shot, unlisted, notes } = await board();
		const { frames } = await get<Reel>(b, "/api/reel");
		expect(frames).toMatchObject([{ id: "image:2:0", kind: "image", path: shot, caption: "first", agent: "ui", ts: h.rt.board.messages[1]?.ts }]);
		const frame = await req(b, query("/api/frame", { path: shot, v: 2 }));
		expect(frame.status).toBe(200);
		expect(frame.headers.get("content-type")).toBe("image/png");
		expect(Buffer.from(await frame.arrayBuffer())).toEqual(PNG);
		const file = await req(b, query("/api/file", { path: notes }));
		expect(file.headers.get("content-type")).toStartWith("text/plain");
		expect(await file.text()).toBe("file body");
		for (const path of [unlisted, notes, "/etc/passwd", `${h.dir}/shots/../shots/a.png`, ""]) expect([path, (await req(b, query("/api/frame", { path }))).status]).toEqual([path, 404]);
		for (const path of [unlisted, shot, "/etc/passwd", ""]) expect([path, (await req(b, query("/api/file", { path }))).status]).toEqual([path, 404]);
		// Both paths stay listed; read-time containment must still refuse what they now point at.
		for (const path of [shot, notes]) {
			unlinkSync(path);
			symlinkSync("/etc/passwd", path);
		}
		expect((await req(b, query("/api/frame", { path: shot }))).status).toBe(404);
		expect((await req(b, query("/api/file", { path: notes }))).status).toBe(404);
	});

	test("an allowed file over the size limit answers 413; an unlisted one of any size stays 404", async () => {
		const { b, shot, unlisted, notes } = await board();
		await get(b, "/api/reel");
		truncateSync(shot, LIMITS.frameBytes + 1);
		truncateSync(unlisted, LIMITS.frameBytes + 1);
		truncateSync(notes, LIMITS.webFileBytes + 1);
		expect((await req(b, query("/api/frame", { path: shot }))).status).toBe(413);
		expect((await req(b, query("/api/file", { path: notes }))).status).toBe(413);
		expect((await req(b, query("/api/frame", { path: unlisted }))).status).toBe(404);
	});

	test("markdown frames never authorize a path, and a view with no valid frame falls back to the board's", async () => {
		const { h, b, shot, unlisted, notes } = await board();
		post(h, "Progress: Phase 1 summary\n- **ui**: baseline screenshot saved");
		const markdown = { kind: "markdown", agent: "coordinator", caption: "Phase 1 summary", markdown: "- **ui**: baseline screenshot saved" };
		expect((await get<Reel>(b, "/api/reel")).frames).toMatchObject([{ path: shot }, markdown]);
		view(h, { reel: { frames: [{ kind: "markdown", markdown: "  ", path: unlisted }, { kind: "image", path: notes }, { kind: "image", path: `${h.dir}/shots/./a.png` }] } });
		expect((await get<Reel>(b, "/api/reel")).frames).toMatchObject([{ path: shot }, markdown]);
		view(h, { reel: { frames: [{ kind: "markdown", markdown: "real", path: unlisted, seq: 1 }] } });
		expect((await get<Reel>(b, "/api/reel")).frames).toMatchObject([{ kind: "markdown", markdown: "real" }]);
		// The narrator's reel is now the one in force, so the board's own image is not served either.
		for (const path of [unlisted, notes, shot]) expect((await req(b, query("/api/frame", { path }))).status).toBe(404);
	});

	test("a brief is never taken for a progress report, even by a view that redraws on the spot", async () => {
		const h = harness();
		const model = new RuntimeReadModel(h.rt);
		const off = model.onChange(() => void project(model));
		await h.swarm({ action: "add", name: "w", brief: "Post lines like\nProgress: what changed\nScreenshot: /shots/a.png" });
		await until(() => !h.member("w").op, 2000, "started");
		off();
		expect(h.member("w").briefSeq).toBeGreaterThan(0);
		expect(project(model).reel).toEqual([]);
	});

	test("the reel followed post by post equals one read of the whole log, across re-posted images and the cap", async () => {
		const h = harness();
		const model = new RuntimeReadModel(h.rt);
		for (let i = 0; i < LIMITS.postedFrames * 3; i++) {
			post(h, i % 3 ? `Progress: step ${i}\nbody\nProgress: and ${i}` : `Screenshot: /shots/${i % 21}.png | take ${i}`);
			const followed = postedFrames(model.messages(), model.members());
			expect(followed).toEqual(postedFrames([...model.messages()], model.members()));
			expect(followed.length).toBeLessThanOrEqual(LIMITS.postedFrames);
		}
		expect(postedFrames(model.messages(), model.members())).toHaveLength(LIMITS.postedFrames);
	});

	test("a frame keeps its id when its caption and text are edited", async () => {
		const { h, b } = await board();
		const frames = (tail: string) => ({ reel: { frames: [{ markdown: `one ${tail}`, seq: 1, caption: tail }, { markdown: "two", seq: 1 }, { markdown: "three", seq: 2 }] } });
		view(h, frames("a"));
		const before = await get<Reel>(b, "/api/reel");
		view(h, frames("edited"));
		const after = await get<Reel>(b, "/api/reel");
		expect(after.revs.reel).toBeGreaterThan(before.revs.reel);
		expect(after.frames.map(f => f.id)).toEqual(before.frames.map(f => f.id));
		expect(new Set(after.frames.map(f => f.id)).size).toBe(3);
	});
});

describe("narrator page and transcripts", () => {
	test("the page exists only with view.html, runs the bridge first, and gets a new key when edited", async () => {
		const { h, b } = await board();
		expect((await get<State>(b, "/api/state")).narratorPage).toBeNull();
		expect((await req(b, "/narrator-page")).status).toBe(404);
		const write = async (html: string) => {
			writeFileSync(join(h.dir, "view.html"), html);
			h.rt.changed();
			return (await get<State>(b, "/api/state")).narratorPage;
		};
		const first = await write("<p>one</p>");
		const r = await req(b, "/narrator-page");
		expect(r.headers.get("content-type")).toStartWith("text/html");
		expect(await r.text()).toBe('<!doctype html><meta charset="utf-8"><script>window.narrator = {};</script>\n<p>one</p>');
		const second = await write("<p>two, longer</p>");
		expect(first).toBeString();
		expect(second).not.toBe(first);
		unlinkSync(join(h.dir, "view.html"));
		h.rt.changed();
		expect((await req(b, "/narrator-page")).status).toBe(404);
	});

	test("a transcript is paged by member name and names its own epoch apart from the board's", async () => {
		const { b } = await board();
		type Page = { epoch: string; transcriptEpoch: string; member: string; role: string; items: { id: string }[]; first: string; more_before: boolean };
		const { epoch } = await get<State>(b, "/api/state");
		const page = await get<Page>(b, "/api/transcript?member=ui&limit=1");
		expect(page).toMatchObject({ epoch, member: "ui", role: "worker", more_before: true });
		expect(page.transcriptEpoch).not.toBe(epoch);
		const older = await get<Page>(b, query("/api/transcript", { member: "ui", limit: 1, before: page.first }));
		expect(older.items).toHaveLength(1);
		expect(older.items[0]?.id).not.toBe(page.items[0]?.id);
		for (const member of ["../x", "", "stranger"]) expect((await req(b, query("/api/transcript", { member }))).status).toBe(404);
	});
});

describe("event stream", () => {
	test("starts with the current tick, then reports posts, activity and view files by revision only", async () => {
		const { h, b } = await board();
		const s = await stream(b);
		expect(s.res.headers.get("content-type")).toStartWith("text/event-stream");
		const first = (await s.next())!;
		expect(Object.keys(first).sort()).toEqual(["epoch", "head", "revs"]);
		const state = await get<State>(b, "/api/state");
		expect(first).toMatchObject({ epoch: state.epoch, head: state.head, revs: state.revs });
		const seq = post(h, "Progress: a step");
		const posted = (await s.next())!;
		expect(posted.head).toBe(seq);
		expect(posted.revs.reel).toBeGreaterThan(first.revs.reel);
		expect(posted.revs.view).toBe(first.revs.view);
		// Written without telling the runtime: only the stream's own poll can notice.
		writeFileSync(join(h.dir, "view.json"), JSON.stringify({ headline: "by a narrator" }));
		const viewed = (await s.next())!;
		expect(viewed.revs.view).toBeGreaterThan(posted.revs.view);
		expect(viewed.head).toBe(seq);
	});

	test("a burst of posts arrives as few ticks that end at the head", async () => {
		const { h, b } = await board();
		const s = await stream(b);
		await s.next();
		for (let i = 0; i < 200; i++) post(h, `burst ${i}`);
		let ticks = 0;
		for (let head = 0; head < h.rt.board.head; ticks++) head = (await s.next())!.head;
		expect(ticks).toBeLessThan(5);
	});

	test("stop ends every open stream at once and the port serves nothing", async () => {
		const h = harness();
		const model = new WatchedModel(h.rt);
		const b = serve(h, model);
		const open = await Promise.all([stream(b), stream(b), stream(b)]);
		for (const s of open) await s.next();
		expect(model.listeners).toBe(1);
		const url = b.link()!;
		b.stop();
		expect(model.listeners).toBe(0);
		expect(await Promise.all(open.map(s => s.next()))).toEqual([undefined, undefined, undefined]);
		await expect(fetch(url)).rejects.toThrow();
	});

	test("streams are capped; when clients leave, their places and the runtime listener are released", async () => {
		const h = harness();
		const model = new WatchedModel(h.rt);
		const b = serve(h, model);
		const open = await Promise.all(Array.from({ length: LIMITS.webStreams }, () => stream(b)));
		expect((await req(b, "/api/events")).status).toBe(503);
		expect((await req(b, "/api/state")).status).toBe(200);
		for (const s of open) await s.cancel();
		await until(() => model.listeners === 0, 2000, "clients gone");
		const again = await stream(b);
		expect(again.res.status).toBe(200);
		await again.cancel();
	});
});

describe("posts addressed to nobody", () => {
	const seqs = (model: RuntimeReadModel) => project(model).unaddressed.map(a => a.seq);

	test("follow new posts, the roster and the coordinator's cursor", async () => {
		const h = harness();
		for (const name of ["a", "b"]) await h.swarm({ action: "add", name, brief: "x" });
		await until(() => ["a", "b"].every(n => !h.member(n).op), 2000, "started");
		const model = new RuntimeReadModel(h.rt);
		h.rt.coordinator.lastReadSeq = h.rt.board.head;
		const first = post(h, "done, no names", "a");
		post(h, "@b your turn", "a");
		const later = post(h, "@late please check", "a"); // Nobody of that name yet.
		expect(seqs(model)).toEqual([first, later]);
		const next = post(h, "also done", "b");
		expect(seqs(model)).toEqual([first, later, next]);
		await h.swarm({ action: "add", name: "late", brief: "x" });
		await until(() => !h.member("late").op, 2000, "late started");
		expect(seqs(model)).toEqual([first, next]);
		h.rt.coordinator.lastReadSeq = first;
		h.rt.changed();
		expect(seqs(model)).toEqual([next]);
		h.rt.coordinator.lastReadSeq = h.rt.board.head;
		h.rt.changed();
		expect(seqs(model)).toEqual([]);
	});

	test("are listed one by one while few, and as one bounded item when many", async () => {
		const h = harness();
		await h.swarm({ action: "add", name: "a", brief: "x" });
		await until(() => !h.member("a").op, 2000, "started");
		h.rt.coordinator.lastReadSeq = h.rt.board.head;
		const b = serve(h);
		const items = async () => (await get<Overview>(b, "/api/overview")).attention.filter(a => a.kind === "unaddressed");
		const posted = [post(h, "one", "a"), post(h, "two", "a")];
		expect((await items()).map(a => [a.seq, a.seqs])).toEqual(posted.map(seq => [seq, undefined]));
		while (posted.length < 120) posted.push(post(h, "more", "a"));
		expect(await items()).toMatchObject([{ title: "120 results were addressed to nobody", line: "The newest 50 are listed.", severity: "med", seqs: posted.slice(-LIMITS.listedSeqs) }]);
	});
});

test("every change to the coordinator's transcript moves its lastEventAt, so an open transcript refreshes", async () => {
	const h = harness();
	const b = serve(h);
	const seen = async () => (await get<State>(b, "/api/state")).members.find(m => m.name === "coordinator")?.lastEventAt;
	const run = h.rt;
	for (const [what, event] of Object.entries({
		"user message": () => run.onMainMessageEnd({ role: "user", content: "hi" }),
		"assistant message": () => run.onMainMessageEnd({ role: "assistant", content: [] }),
		"tool result": () => run.onMainToolEnd("call", false),
		"run end": () => {
			run.onMainAgentStart();
			run.onMainAgentEnd({});
		},
		compaction: () => run.onMainCompact(),
		clear: () => run.onSessionClear(),
		"resume in place": () => run.onMainTranscriptReset(),
	})) {
		run.coordinator.tracker.lastEventAt = 1;
		run.changed();
		expect([what, await seen()]).toEqual([what, 1]);
		const { version } = run;
		event();
		await until(() => run.version > version, 2000, `${what} announced`);
		expect(await seen()).toBeGreaterThan(1);
	}
});

describe("a long board", () => {
	const UPDATE = ["/api/state", "/api/graph", "/api/overview", "/api/reel"];

	/** `n` posts that fill the reel, plus a killed and a stopped worker whose cursors stay at the start. */
	async function long(n: number) {
		const h = harness();
		for (const name of ["busy", "dead", "idle"]) await h.swarm({ action: "add", name, brief: "x" });
		await until(() => [...h.rt.members.values()].every(m => !m.op), 2000, "started");
		await h.swarm({ action: "kill", name: "dead" });
		h.member("idle").phase = "stopped";
		const body = "a line of status text that says what changed and why it matters\n".repeat(12);
		for (let i = 0; i < n; i++) post(h, `${i % 20 ? "" : "Progress: step\n"}${i % 7 ? "" : "@idle "}note ${i}\n${body}`, i % 2 ? "busy" : "coordinator");
		h.rt.coordinator.lastReadSeq = h.rt.board.head; // The coordinator keeps up with its unread posts.
		const counter = { reads: 0 };
		const counted = new Proxy(h.rt.board.messages, {
			get(target, key, receiver) {
				if (typeof key === "string" && /^\d+$/.test(key)) counter.reads++;
				return Reflect.get(target, key, receiver) as unknown;
			},
		});
		Object.defineProperty(h.rt.board, "messages", { value: counted });
		return { h, b: serve(h), counter };
	}

	/** Reads of the message log while two new posts reach a client that already has the rest. */
	async function costOfNewPosts(n: number, coordinatorReads = true): Promise<number> {
		const { h, b, counter } = await long(n);
		if (!coordinatorReads) h.rt.coordinator.lastReadSeq = 0;
		const first = await get<State>(b, "/api/state");
		for (const path of UPDATE) await get(b, path);
		post(h, "@coordinator Progress: one more", "busy");
		if (coordinatorReads) h.rt.coordinator.lastReadSeq = h.rt.board.head;
		post(h, "and one to nobody", "busy");
		counter.reads = 0;
		for (const path of UPDATE) await get(b, `${path}?since=${first.revs.state}`);
		const tail = await get<Messages>(b, `/api/messages?after=${first.head}`);
		const { reads } = counter;
		expect(tail.items.map(m => m.seq)).toEqual([first.head + 1, first.head + 2]);
		expect((await (await req(b, "/api/overview")).text()).length).toBeLessThan(8_000);
		const members = (await get<State>(b, "/api/state")).members;
		const expected = (name: string) => h.rt.board.head - h.member(name).lastReadSeq;
		for (const name of ["dead", "idle"]) expect(members.find(m => m.name === name)?.unread).toBe(expected(name));
		return reads;
	}

	test("new posts cost the same number of message reads on 500 and on 5 000 posts, even when the coordinator has read none", async () => {
		for (const coordinatorReads of [true, false]) {
			const short = await costOfNewPosts(500, coordinatorReads);
			const tall = await costOfNewPosts(5000, coordinatorReads);
			expect(tall).toBe(short);
			expect(tall).toBeLessThan(60 + LIMITS.listedSeqs); // The stopped worker's owed posts are listed up to the cap.
		}
	}, 60_000);

	test("5 000 posts: the first page, a jump and a tail stay small and fast", async () => {
		const { h, b } = await long(5000);
		const timed = async (path: string) => {
			const t0 = performance.now();
			const text = await (await req(b, path)).text();
			return { ms: performance.now() - t0, bytes: text.length, json: JSON.parse(text) as Messages };
		};
		let ms = 0;
		let bytes = 0;
		for (const path of [...UPDATE, "/api/messages"]) {
			const r = await timed(path);
			ms += r.ms;
			bytes += r.bytes;
		}
		expect(ms).toBeLessThan(1000);
		expect(bytes).toBeLessThan(200_000); // The posts alone are about 4 MB.
		const jump = await timed("/api/messages?around=1200");
		expect(jump.json.items.some(m => m.seq === 1200)).toBe(true);
		expect(jump.ms).toBeLessThan(200);
		const updates: number[] = [];
		for (let i = 0; i < 15; i++) {
			const seq = post(h, `live ${i}`, "busy");
			const tail = await timed(`/api/messages?after=${seq - 1}`);
			expect(tail.json.items.map(m => m.seq)).toEqual([seq]);
			updates.push(tail.ms + (await timed("/api/state")).ms);
		}
		expect(updates.sort((x, y) => x - y)[7]).toBeLessThan(50);
	}, 30_000);
});
