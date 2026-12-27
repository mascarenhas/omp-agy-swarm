// The standalone viewer: finished, archived and running swarms read from disk, one alone or all
// that a catalog lists. The same checks, files and board as the session's own web board.

import { type BoardContext, type CatalogSwarm, describeSwarm, type SwarmCatalog } from "../catalog.ts";
import { DiskReadModel } from "../disk-model.ts";
import { type Asset, loadPage } from "./assets.ts";
import { BOARD_CSP, BoardHandler, json, LoopbackServer, refuse, serveAsset } from "./server.ts";

/** Boards kept open; one that someone still watches is never closed for another. */
export const OPEN_BOARDS = 8;

export type ViewerServerOptions = {
	webDir: string;
	/** Directories outside the swarms' own whose files a board may show. */
	extraRoots: readonly string[];
} & ({ mode: "catalog"; catalog: SwarmCatalog } | { mode: "single"; dir: string });

interface OpenBoard {
	model: DiskReadModel;
	handler: BoardHandler;
}

const BOARD_ROUTE = /^\/s\/([0-9a-f]{12})(\/.*)?$/;

function close(board: OpenBoard): void {
	board.handler.close();
	board.model.dispose();
}

export class ViewerServer extends LoopbackServer {
	readonly #extraRoots: readonly string[];
	readonly #archive: { catalog: SwarmCatalog; page: Asset } | undefined;
	readonly #single: { swarm: CatalogSwarm; board: OpenBoard } | undefined;
	/** By swarm id, the least recently used first. */
	readonly #boards = new Map<string, OpenBoard>();

	/** Throws when `web/` is incomplete or, for a single swarm, when `dir` holds none. */
	constructor(opts: ViewerServerOptions) {
		super(opts.webDir);
		this.#extraRoots = opts.extraRoots;
		if (opts.mode === "catalog") {
			this.#archive = { catalog: opts.catalog, page: loadPage(opts.webDir, "catalog.html") };
			return;
		}
		const swarm = describeSwarm(opts.dir);
		if (!swarm) throw new Error(`${opts.dir} holds no swarm`);
		this.#single = { swarm, board: this.#open(opts.dir) };
	}

	protected override get home(): Asset {
		return this.#archive?.page ?? super.home;
	}

	/** Boards open now. */
	get openBoards(): number {
		return this.#boards.size;
	}

	protected override closeBoards(): void {
		if (this.#single) close(this.#single.board);
		for (const board of this.#boards.values()) close(board);
		this.#boards.clear();
	}

	protected override route(req: Request, server: Bun.Server<undefined>, url: URL): Response {
		const { pathname, searchParams } = url;
		if (this.#single) {
			const { swarm, board } = this.#single;
			if (pathname !== "/api/context") return board.handler.handle(req, server, pathname, searchParams);
			const { id, project, projectKey, sessionId, generation } = swarm;
			return json(JSON.stringify({ catalog: false, readonly: true, live: board.model.live, id, project, projectKey, sessionId, generation, generations: [] } satisfies BoardContext));
		}
		const { catalog } = this.#archive!; // The constructor sets one of the two.
		if (pathname === "/api/catalog") {
			const all = searchParams.get("all");
			if (all !== null && all !== "0" && all !== "1") return refuse(400);
			return json(JSON.stringify(catalog.list({ refresh: searchParams.get("refresh") === "1", includeScratch: all === null ? undefined : all === "1" })));
		}
		const [, id, path] = BOARD_ROUTE.exec(pathname) ?? [];
		const found = id === undefined ? undefined : catalog.find(id);
		if (!found) return refuse(404);
		if (path === undefined) {
			const response = refuse(308);
			response.headers.set("Location", `${pathname}/${url.search}`);
			return response;
		}
		if (path === "/") return serveAsset(req, super.home, BOARD_CSP);
		if (path === "/api/context") {
			const context = catalog.context(found.swarm.id);
			return context ? json(JSON.stringify(context)) : refuse(404);
		}
		return this.#board(found.swarm.id, found.dir)?.handler.handle(req, server, path, searchParams) ?? refuse(404);
	}

	#open(dir: string): OpenBoard {
		const model = new DiskReadModel(dir);
		return { model, handler: new BoardHandler(model, { roots: [dir, ...this.#extraRoots], narratorHead: this.narratorHead, contextKey: () => model.contextKey }) };
	}

	#board(id: string, dir: string): OpenBoard | undefined {
		let board = this.#boards.get(id);
		if (board) this.#boards.delete(id); // Back in as the most recent.
		else {
			try {
				board = this.#open(dir);
			} catch {
				return undefined; // Its directory went away since the scan.
			}
			for (const [other, idle] of this.#boards) {
				if (this.#boards.size < OPEN_BOARDS) break;
				if (idle.handler.streams) continue;
				close(idle);
				this.#boards.delete(other);
			}
		}
		this.#boards.set(id, board);
		return board;
	}
}
