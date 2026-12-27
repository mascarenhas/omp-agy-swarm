// The read-only web board: loopback listener, with Host and Origin checks for direct access, SSH
// port forwarding, and a Tailscale Serve HTTPS reverse proxy. `WebBoard` serves a session's own
// swarm; the standalone viewer serves others through the same listener and `BoardHandler`.

import { extname } from "node:path";
import type { BoardMessage } from "../../board/types.ts";
import { LIMITS, TIMING } from "../../env.ts";
import type { BoardContext } from "../catalog.ts";
import type { SwarmReadModel } from "../model.ts";
import { canonicalRoots, safeRead } from "../view-files.ts";
import { type Asset, loadAssets } from "./assets.ts";
import { EventStreams } from "./events.ts";
import { messageView, parsePageRequest, rawLine, seqPage } from "./pages.ts";
import { WebState } from "./state.ts";

const HTML = "text/html; charset=utf-8";
const TEXT = "text/plain; charset=utf-8";
const FRAME_TYPES: Readonly<Record<string, string>> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };

export const NO_FRAMING = "frame-ancestors 'none'";
/** Trusted Types with no policy: the browser itself refuses to turn a string into markup or script. */
export const BOARD_CSP = [
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'self'",
	"img-src 'self' data: blob:",
	"connect-src 'self'",
	"frame-src 'self'",
	"base-uri 'none'",
	"form-action 'none'",
	"object-src 'none'",
	NO_FRAMING,
	"require-trusted-types-for 'script'",
	"trusted-types 'none'",
].join("; ");
export const NARRATOR_CSP = [
	"sandbox allow-scripts",
	"default-src 'none'",
	"script-src 'unsafe-inline'",
	"style-src 'unsafe-inline'",
	"img-src data: blob:",
	"base-uri 'none'",
	"form-action 'none'",
	"frame-ancestors 'self'",
].join("; ");
/** The script that gives the narrator's page its `window.narrator`; inlined ahead of view.html. */
const NARRATOR_BRIDGE = "/narrator-frame.js";

// DNS labels only, with an optional valid TCP port. Bound the full DNS name as well.
const MAGIC_DNS = /^((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net)(?::([1-9][0-9]{0,4}))?$/i;

type Scheme = "http" | "https";
const DEFAULT_PORT = { http: 80, https: 443 } as const;

export function isLoopbackAuthority(authority: string, port: number, scheme: Scheme): boolean {
	const host = authority.toLowerCase();
	const suffix = `:${port}`;
	const name = host.endsWith(suffix) ? host.slice(0, -suffix.length) : port === DEFAULT_PORT[scheme] ? host : "";
	return name === "127.0.0.1" || name === "localhost" || name === "[::1]";
}

function isMagicDns(host: string): boolean {
	if (host.length > 259) return false; // DNS name + colon + five-digit port
	const match = MAGIC_DNS.exec(host);
	return !!match && match[1]!.length <= 253 && (match[2] === undefined || Number(match[2]) <= 65535);
}

function matchesOrigin(origin: string, scheme: Scheme, host: string): boolean {
	if (/[^\x21-\x7e]/.test(origin)) return false;
	const value = origin.toLowerCase();
	const expected = `${scheme}://${host.toLowerCase()}`;
	if (value === expected) return true;
	// Compare only against legal forms of the validated authority, never trim the input.
	const suffix = `:${DEFAULT_PORT[scheme]}`;
	if (host.endsWith(suffix)) return value === expected.slice(0, -suffix.length);
	const hasPort = host.lastIndexOf(":") > host.lastIndexOf("]");
	return !hasPort && value === `${expected}${suffix}`;
}

function headersFor(type: string, csp = NO_FRAMING): Headers {
	return new Headers({
		"Content-Type": type,
		"Cache-Control": "no-store",
		"Content-Security-Policy": csp,
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
		"Cross-Origin-Resource-Policy": "same-origin",
	});
}

export function refuse(status: number): Response {
	const headers = headersFor(TEXT);
	if (status === 405) headers.set("Allow", "GET");
	return new Response("request refused", { status, headers });
}

export function json(body: string): Response {
	return new Response(body, { headers: headersFor("application/json; charset=utf-8") });
}

/** Cached but revalidated on every use, so an upgraded plugin never runs a stale script. */
export function serveAsset(req: Request, asset: Asset, csp: string): Response {
	const headers = headersFor(asset.type, csp);
	headers.set("Cache-Control", "no-cache");
	headers.set("ETag", asset.etag);
	return req.headers.get("if-none-match") === asset.etag ? new Response(null, { status: 304, headers }) : new Response(asset.body, { headers });
}

/** Refuses what no route may answer: other methods, public Funnel traffic, foreign hosts and origins. */
export function checkRequest(req: Request, port: number | undefined): Response | undefined {
	if (req.method !== "GET") return refuse(405);
	// Tailscale's proxy sets this header for public Funnel traffic, not tailnet Serve.
	if (req.headers.has("tailscale-funnel-request")) return refuse(403);
	const authority = req.headers.get("host") ?? "";
	let scheme: Scheme = req.headers.get("x-forwarded-proto")?.toLowerCase() === "https" ? "https" : "http";
	if (port === undefined || !isLoopbackAuthority(authority, port, scheme)) {
		if (!isMagicDns(authority)) return refuse(421);
		scheme = "https";
	}
	const origin = req.headers.get("origin");
	return origin !== null && !matchesOrigin(origin, scheme, authority) ? refuse(403) : undefined;
}

/** A listener on 127.0.0.1 that serves `web/` and leaves every other request that passed the checks to `route`. */
export abstract class LoopbackServer {
	protected readonly assets: ReadonlyMap<string, Asset>;
	/** What the narrator's page starts with: its `window.narrator`. */
	protected readonly narratorHead: string;
	#server: Bun.Server<undefined> | undefined;

	constructor(webDir: string) {
		this.assets = loadAssets(webDir);
		const bridge = this.assets.get(NARRATOR_BRIDGE);
		if (!bridge) throw new Error(`${NARRATOR_BRIDGE.slice(1)} not found in ${webDir}`);
		const script = new TextDecoder().decode(bridge.body);
		if (/<\/script|<!--/i.test(script)) throw new Error(`${NARRATOR_BRIDGE.slice(1)} contains "</script" or "<!--" and cannot be inlined`);
		this.narratorHead = `<!doctype html><meta charset="utf-8"><script>${script}</script>\n`;
	}

	/** The page at `/`. */
	protected get home(): Asset {
		return this.assets.get("/")!; // loadAssets requires it.
	}

	protected abstract route(req: Request, server: Bun.Server<undefined>, url: URL): Response;
	/** Ends every open event stream and whatever feeds it. */
	protected abstract closeBoards(): void;

	get running(): boolean {
		return !!this.#server;
	}

	get port(): number | undefined {
		return this.#server?.port;
	}

	start(port = 0): number {
		this.#server ??= Bun.serve({
			hostname: "127.0.0.1",
			port,
			development: false,
			reusePort: false, // Bun turns it on outside development: two boards would share a port and its requests.
			fetch: (req, server) => {
				const refusal = checkRequest(req, this.port);
				if (refusal) return refusal;
				const url = new URL(req.url);
				if (url.pathname === "/") return serveAsset(req, this.home, BOARD_CSP);
				const asset = this.assets.get(url.pathname);
				return asset ? serveAsset(req, asset, NO_FRAMING) : this.route(req, server, url);
			},
			error: () => refuse(500),
		});
		return this.#server.port!; // An IP listener always has a bound port.
	}

	stop(): void {
		this.closeBoards();
		this.#server?.stop(true);
		this.#server = undefined;
	}

	link(): string | undefined {
		const port = this.port;
		return port === undefined ? undefined : `http://127.0.0.1:${port}/`;
	}
}

export interface BoardHandlerOptions {
	/** Directories whose files the board may show. */
	roots: readonly string[];
	narratorHead: string;
	/** Changes whenever `/api/context` would answer differently; the event stream then says so. */
	contextKey?: () => string;
}

/** The API and the narrator's page of one swarm. */
export class BoardHandler {
	readonly #model: SwarmReadModel;
	readonly #narratorHead: string;
	readonly #roots: string[];
	readonly #state: WebState;
	readonly #events: EventStreams;

	constructor(model: SwarmReadModel, opts: BoardHandlerOptions) {
		this.#model = model;
		this.#narratorHead = opts.narratorHead;
		this.#roots = canonicalRoots(opts.roots);
		this.#state = new WebState(model, this.#roots, opts.contextKey);
		this.#events = new EventStreams(model, this.#state);
	}

	/** Event streams open now. */
	get streams(): number {
		return this.#events.size;
	}

	close(): void {
		this.#events.close();
	}

	/** Answers `path`, which starts at this board (`/api/state`), whatever the request's own URL. */
	handle(req: Request, server: Bun.Server<undefined>, path: string, params: URLSearchParams): Response {
		if (path === "/api/events") {
			const stream = this.#events.open();
			if (!stream) return refuse(503);
			server.timeout(req, (4 * TIMING.webHeartbeatMs) / 1000); // The default closes a quiet stream after 10 s.
			return new Response(stream, { headers: headersFor("text/event-stream; charset=utf-8") });
		}
		this.#state.sync();
		switch (path) {
			case "/narrator-page":
				return this.#narratorPage();
			case "/api/state":
			case "/api/graph": {
				const since = params.get("since");
				if (since !== null && !/^\d{1,15}$/.test(since)) return refuse(400);
				const rev = since === null ? undefined : Number(since);
				return json(path === "/api/state" ? this.#state.stateJson(rev) : this.#state.graphJson(rev));
			}
			case "/api/overview":
				return json(this.#state.overviewJson());
			case "/api/reel":
				return json(this.#state.reelJson());
			case "/api/messages":
				return this.#page(params, "items", m => messageView(this.#model, m));
			case "/api/raw":
				return this.#raw(params);
			case "/api/transcript":
				return this.#transcript(params);
			case "/api/frame": {
				const target = params.get("path") ?? "";
				return this.#file(target, this.#state.frames, LIMITS.frameBytes, FRAME_TYPES[extname(target).toLowerCase()]);
			}
			case "/api/file":
				return this.#file(params.get("path") ?? "", this.#state.files, LIMITS.webFileBytes, TEXT);
			default:
				return refuse(404);
		}
	}

	/** The narrator's own page, in an origin of its own: the policy sandboxes it even when opened directly. */
	#narratorPage(): Response {
		const html = this.#state.narratorHtml;
		return html === undefined ? refuse(404) : new Response(this.#narratorHead + html, { headers: headersFor(HTML, NARRATOR_CSP) });
	}

	#page(params: URLSearchParams, key: "items" | "lines", view: (m: BoardMessage) => unknown): Response {
		const request = parsePageRequest(params);
		if (!request) return refuse(400);
		const { posts, ...bounds } = seqPage(this.#model.messages(), request);
		return json(JSON.stringify({ epoch: this.#state.epoch, head: this.#model.head, ...bounds, [key]: posts.map(view) }));
	}

	#raw(params: URLSearchParams): Response {
		const epoch = this.#state.epoch;
		switch (params.get("kind")) {
			case "board":
				return this.#page(params, "lines", rawLine);
			case "members":
				return json(JSON.stringify({ epoch, text: this.#model.rawRoster() }));
			case "view": {
				const files = this.#model.files();
				return json(JSON.stringify({ epoch, text: files.viewRaw, error: files.viewError, view: files.view }));
			}
			default:
				return refuse(400);
		}
	}

	#transcript(params: URLSearchParams): Response {
		const name = params.get("member") ?? "";
		const limit = params.get("limit") ?? String(LIMITS.transcriptPage);
		if (!/^\d{1,15}$/.test(limit)) return refuse(400);
		const m = this.#model.members().find(x => x.name === name);
		const source = m && this.#model.transcript(name);
		if (!source) return refuse(404);
		const { epoch: transcriptEpoch, ...page } = source.page({
			before: params.get("before") ?? undefined,
			after: params.get("after") ?? undefined,
			limit: Number(limit),
		});
		const { model, effort, state, role } = m;
		return json(JSON.stringify({ epoch: this.#state.epoch, member: name, model, effort, state, role, transcriptEpoch, ...page }));
	}

	#file(path: string, allowed: ReadonlySet<string>, maxBytes: number, type: string | undefined): Response {
		if (!type || !allowed.has(path)) return refuse(404);
		const r = safeRead(path, this.#roots, maxBytes);
		if (!r.ok) return refuse(r.reason === "too_large" ? 413 : 404);
		return new Response(new Uint8Array(r.buf), { headers: headersFor(type) });
	}
}

export interface WebBoardOptions {
	webDir: string;
	swarmDir: string;
	extraRoots: readonly string[];
}

/** The board of the session's own swarm. */
export class WebBoard extends LoopbackServer {
	static readonly #context: BoardContext = { catalog: false, readonly: false, live: true, generations: [] };
	readonly #board: BoardHandler;

	constructor(model: SwarmReadModel, opts: WebBoardOptions) {
		super(opts.webDir);
		this.#board = new BoardHandler(model, { roots: [opts.swarmDir, ...opts.extraRoots], narratorHead: this.narratorHead });
	}

	protected override route(req: Request, server: Bun.Server<undefined>, url: URL): Response {
		if (url.pathname === "/api/context") return json(JSON.stringify(WebBoard.#context));
		return this.#board.handle(req, server, url.pathname, url.searchParams);
	}

	protected override closeBoards(): void {
		this.#board.close();
	}
}
