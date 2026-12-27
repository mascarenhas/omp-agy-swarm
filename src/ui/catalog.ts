// The archive's catalog: every swarm below a directory, described from small metadata files and at
// most the end of its board, and grouped by the conversation it belongs to. Strictly read-only.

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { coordinatorSessionFile, generationLocation, isGenerationLive, readBoundedSessionHeaderMeta, readParentSessionLineage, swarmArtifactsDir } from "../board/archive.ts";
import { isTaskRole } from "../board/roles.ts";
import { readCurrentPointer } from "../board/store.ts";
import type { BoardRecord, MemberRole } from "../board/types.ts";
import { LIMITS } from "../env.ts";
import { type Outcome, record, str } from "./model.ts";
import { sanitizeLine } from "./sanitize.ts";
import { fileKey, inferOutcome, lastPosts, readJson, readMetrics, readRoster, rosterMembers, spendOf, timeOf } from "./swarm-files.ts";

export type SwarmStatus = "live" | "complete" | "complete_with_abandonment" | "incomplete" | "abandoned" | "stopped";

/** One generation. Times are epoch milliseconds. */
export interface CatalogSwarm {
	id: string;
	projectKey: string;
	project: string;
	scratch: boolean;
	sessionId: string;
	lineageId: string;
	generation: number;
	/** The active generation of its session. */
	isCurrent: boolean;
	title: string;
	summary: string;
	status: SwarmStatus;
	live: boolean;
	outcome: Outcome | null;
	mode: "interactive" | "headless";
	startedAt: number;
	updatedAt: number;
	endedAt: number | null;
	durationMs: number;
	/** Number of its last post. */
	posts: number;
	/** `main` included. */
	channels: number;
	/** The coordinator not included. */
	members: number;
	roles: Record<MemberRole, number>;
	killed: number;
	failed: number;
	tokens: number;
	cost: number;
	/** Why the spend is only a lower bound. */
	spendUnknown?: string;
	models: string[];
	memberNames: string[];
	hasPlan: boolean;
	hasView: boolean;
	hasViewHtml: boolean;
}

export interface CatalogGroup {
	id: string;
	projectKey: string;
	project: string;
	scratch: boolean;
	latestId: string;
	title: string;
	summary: string;
	live: boolean;
	status: SwarmStatus;
	startedAt: number;
	updatedAt: number;
	generationCount: number;
	totalPosts: number;
	totalTokens: number;
	totalCost: number;
	/** Newest first. */
	generations: CatalogSwarm[];
}

export interface CatalogProject {
	key: string;
	label: string;
	swarms: number;
	groups: number;
	live: number;
	scratch: boolean;
}

export interface CatalogResponse {
	mode: "catalog";
	scannedAt: number;
	/** For display only: the home directory reads as `~`. */
	root: string;
	includeScratchDefault: boolean;
	includeScratch: boolean;
	scratchCount: number;
	projectFilter: string | null;
	projects: CatalogProject[];
	totals: { groups: number; swarms: number; live: number; posts: number; tokens: number; cost: number };
	groups: CatalogGroup[];
}

export interface BoardContext {
	catalog: boolean;
	readonly: boolean;
	live: boolean;
	id?: string;
	project?: string;
	projectKey?: string;
	sessionId?: string;
	generation?: number;
	/** The swarms of the same conversation, newest first; `current` is the active one of its session. */
	generations: { id: string; generation: number; title: string; status: SwarmStatus; posts: number; live: boolean; current: boolean }[];
}

export interface CatalogOptions {
	/** A sessions directory, or any directory inside one down to a base swarm directory. */
	root: string;
	/** Show swarms of temporary directories unless a request says otherwise. */
	includeScratch?: boolean;
	/** Keeps only projects whose key or label contains this, whatever its case. */
	projectFilter?: string;
	/** Where a parent session named only by its id is looked up. */
	sessionsRoot?: string;
}

const TAIL_BYTES = 32 * 1024;
const SUMMARY_CHARS = 280;
/** A catalog this recent answers a request that does not ask for a new scan. */
const FRESH_MS = 5_000;
const SCRATCH_RE = /^--?tmp(?:-|$)/;

// ---------------------------------------------------------------------------
// Finding swarm directories
// ---------------------------------------------------------------------------

function isDirectory(path: string): boolean {
	try {
		return lstatSync(path).isDirectory(); // False for a link.
	} catch {
		return false;
	}
}

const isFile = (path: string): boolean => fileKey(path) !== "-";
const isBase = (dir: string): boolean => isFile(join(dir, "members.json")) || isFile(join(dir, "current.json"));

function subdirectories(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(dir, e.name));
	} catch {
		return [];
	}
}

/** Base swarm directories at or below `root`, which is at most three levels above one. */
function findBases(root: string): string[] {
	const out: string[] = [];
	const visit = (dir: string, depth: number): void => {
		const forks = join(dir, "by-session");
		if (isBase(dir) || isDirectory(forks)) {
			if (isBase(dir)) out.push(dir);
			out.push(...subdirectories(forks).filter(isBase));
		} else if (isDirectory(join(dir, "swarm"))) visit(join(dir, "swarm"), 0);
		// A session's other artifacts hold no swarm.
		else if (depth > 0 && !isFile(`${dir}.jsonl`)) for (const sub of subdirectories(dir)) visit(sub, depth - 1);
	};
	visit(root, 2);
	return out;
}

/** The generations of a base directory that hold a roster. */
function generationDirs(baseDir: string): string[] {
	return [baseDir, ...subdirectories(join(baseDir, "swarms"))].filter(dir => isFile(join(dir, "members.json")) && (dir === baseDir || generationLocation(dir).baseDir === baseDir));
}

// ---------------------------------------------------------------------------
// Describing one
// ---------------------------------------------------------------------------

/** What the files of one swarm say, whoever its neighbours are. */
interface Facts {
	key: string;
	sid: string;
	createdAt: string;
	/** Last part of the coordinator's working directory. */
	folder: string;
	/** The outcome recorded, else as its last posts tell it. */
	outcome: Outcome | null;
	recorded: boolean;
	swarm: Omit<CatalogSwarm, "id" | "projectKey" | "project" | "scratch" | "lineageId" | "generation" | "isCurrent" | "status" | "live" | "outcome" | "endedAt"> & { endedAt: number };
}

function clip(text: string): string {
	return text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS - 1)}…` : text;
}

/** A post's text as one line, without whom it addresses and its `[done]`. */
function snippet(post: BoardRecord | undefined): string {
	return sanitizeLine((post?.text ?? "").replace(/^\s*(?:@[\w#-]+[\s,:]*)*(?:\[done\][\s:—-]*)?/, "").replace(/^#{1,6}\s+/gm, ""));
}

function readFacts(dir: string, key: string): Facts | undefined {
	const roster = readRoster(dir)?.roster;
	if (!roster) return undefined;
	const metrics = readMetrics(dir);
	const plan = readJson(join(dir, "plan.json"), LIMITS.viewFileBytes);
	const view = readJson(join(dir, "view.json"), LIMITS.viewFileBytes);
	const members = rosterMembers(roster);
	const others = members.filter(([, role]) => role !== "coordinator");

	const goals = [view?.goal, plan?.goal];
	const goal = (field: string): string => goals.map(g => sanitizeLine(record(g)?.[field])).find(Boolean) ?? "";
	const title = sanitizeLine(roster.title || metrics?.title) || goal("title") || goals.map(g => sanitizeLine(str(g))).find(Boolean) || "Untitled swarm";
	let summary = sanitizeLine(str(view?.headline)) || sanitizeLine(str(view?.running_summary)) || goal("line");
	let outcome = metrics?.outcome ?? null;
	const recorded = outcome !== null;
	if (!summary || !outcome) {
		const posts = lastPosts(dir, TAIL_BYTES).filter(p => !p.control);
		outcome ??= inferOutcome(posts, new Map(members.map(([name, role]) => [name, role])));
		summary ||= snippet(posts.findLast(p => p.agent === "coordinator" && p.text.trimStart().startsWith("[done]"))) || snippet(posts[0]?.seq === 1 ? posts[0] : posts.at(-1)); // What it set out to do, or where it is.
	}

	const roles: Record<MemberRole, number> = { lead: 0, worker: 0, reviewer: 0, narrator: 0, monitor: 0 };
	for (const [, role] of others) if (role !== "coordinator") roles[role]++;
	const startedAt = timeOf(roster.created_at) || metrics?.startedAt || 0;
	// Only a post moves the board's own time; a session also rewrites the roster when it ends.
	const board = lstatOf(join(dir, "board.jsonl"));
	const updatedAt = Math.max(startedAt, (board?.size ? board : lstatOf(join(dir, "members.json")))?.mtimeMs ?? 0);
	const spend = spendOf(roster, metrics);
	return {
		key,
		sid: roster.id,
		createdAt: roster.created_at,
		folder: basename(str(members.find(([, role]) => role === "coordinator")?.[2].workspace?.path)),
		outcome,
		recorded,
		swarm: {
			sessionId: roster.id,
			title: clip(title),
			summary: clip(summary),
			mode: metrics?.mode ?? "interactive",
			startedAt,
			updatedAt,
			endedAt: metrics?.endedAt ?? 0,
			durationMs: updatedAt - startedAt,
			posts: roster.board_head,
			channels: roster.channels.length + 1,
			members: others.length,
			roles,
			killed: others.filter(([, , rec]) => rec.killed === true).length,
			failed: others.filter(([, role, rec]) => isTaskRole(role) && rec.killed !== true && rec.failure).length,
			tokens: spend.tokens,
			cost: spend.cost,
			...(spend.unknown ? { spendUnknown: spend.unknown } : {}),
			models: [...new Set(members.map(([, , rec]) => str(rec.model)).filter(Boolean))],
			memberNames: others.map(([name]) => name),
			hasPlan: plan !== undefined,
			hasView: view !== undefined,
			hasViewHtml: isFile(join(dir, "view.html")),
		},
	};
}

function lstatOf(path: string): { size: number; mtimeMs: number } | undefined {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
}

function statusOf(live: boolean, outcome: Outcome | null): SwarmStatus {
	if (live) return "live";
	switch (outcome?.value) {
		case "complete":
		case "complete_with_abandonment":
		case "incomplete":
			return outcome.value;
		case "coordinator_failed":
			return "incomplete";
		case "aborted":
			return "abandoned";
		default:
			return "stopped";
	}
}

function shortId(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** The session bucket a base directory lies in (`-Code-titan`), or its own name outside of one. */
function projectKeyOf(baseDir: string): string {
	const artifacts = swarmArtifactsDir(baseDir);
	return basename(artifacts ? dirname(artifacts) : baseDir);
}

/** `titan` for `-Code-titan`, when the coordinator worked in a directory of that name. */
function labelOf(projectKey: string, folder: string): string {
	return folder && projectKey.endsWith(folder.replace(/[/\\:]/g, "-")) ? sanitizeLine(folder) : bucketLabel(projectKey);
}

function bucketLabel(projectKey: string): string {
	return sanitizeLine(projectKey.replace(/^-+/, "")) || "~";
}

const FACT_FILES = ["members.json", "metrics.json", "plan.json", "view.json", "view.html", "board.jsonl"];

/** The active generation's path in a base directory; the first, when no valid pointer names another. */
function activeRel(baseDir: string): string {
	try {
		return readCurrentPointer(baseDir)?.active ?? ".";
	} catch {
		return ".";
	}
}

function describe(dir: string, cached?: Facts): { facts: Facts; swarm: CatalogSwarm } | undefined {
	const key = FACT_FILES.map(name => fileKey(join(dir, name))).join("|");
	const facts = cached?.key === key ? cached : readFacts(dir, key);
	if (!facts) return undefined;
	const { baseDir, rel } = generationLocation(dir);
	const projectKey = projectKeyOf(baseDir);
	const live = isGenerationLive(dir);
	// A running session has only the outcome it recorded itself.
	const outcome = live && !facts.recorded ? null : facts.outcome;
	const swarm: CatalogSwarm = {
		id: shortId(dir),
		projectKey,
		project: labelOf(projectKey, facts.folder),
		scratch: SCRATCH_RE.test(projectKey),
		lineageId: "",
		generation: rel === "." ? 1 : Number(basename(dir)),
		isCurrent: rel === activeRel(baseDir),
		status: statusOf(live, outcome),
		live,
		outcome,
		...facts.swarm,
		endedAt: (!live && facts.swarm.endedAt) || null,
	};
	return { facts, swarm };
}

/** One swarm on its own, or undefined when `dir` holds none. */
export function describeSwarm(dir: string): CatalogSwarm | undefined {
	const swarm = describe(dir)?.swarm;
	if (swarm) swarm.lineageId = shortId(swarm.sessionId);
	return swarm;
}

// ---------------------------------------------------------------------------
// The catalog
// ---------------------------------------------------------------------------

interface Entry {
	dir: string;
	facts: Facts;
	swarm: CatalogSwarm;
	/** The coordinator's own transcript; a copy of another session's swarm has none. */
	sessionFile: string | undefined;
	/** Of the pointer that made this generation the active one, or not. */
	pointerKey: string;
}

function pointerKeyOf(dir: string): string {
	return fileKey(join(generationLocation(dir).baseDir, "current.json"));
}

const newestFirst = (a: CatalogSwarm, b: CatalogSwarm): number => b.startedAt - a.startedAt || b.generation - a.generation;

function groupBy(swarms: readonly CatalogSwarm[], key: "lineageId" | "projectKey"): Map<string, CatalogSwarm[]> {
	const out = new Map<string, CatalogSwarm[]>();
	for (const s of swarms) {
		const own = out.get(s[key]);
		if (own) own.push(s);
		else out.set(s[key], [s]);
	}
	return out;
}

const sum = <T>(items: readonly T[], of: (item: T) => number): number => items.reduce((n, item) => n + of(item), 0);

export class SwarmCatalog {
	readonly includeScratch: boolean;
	readonly #opts: CatalogOptions;
	#entries = new Map<string, Entry>();
	#scannedAt = 0;
	readonly #facts = new Map<string, Facts>();
	/** Ancestor session ids per transcript, once all are known; a header never changes its parent. */
	readonly #ancestors = new Map<string, string[]>();

	constructor(opts: CatalogOptions) {
		this.#opts = opts;
		// Someone who points at a temporary project wants to see it.
		this.includeScratch = opts.includeScratch === true || opts.root.split("/").some(part => SCRATCH_RE.test(part));
	}

	/** Reads the directory again; only swarms whose files changed cost more than a few stats. */
	scan(): void {
		const entries = new Map<string, Entry>();
		const seen = new Set<string>();
		let root: string;
		try {
			root = realpathSync(this.#opts.root);
		} catch {
			root = "";
		}
		/** Forking a session copies its artifacts, its swarms with them: only the original is listed. */
		const originals = new Map<string, Entry>();
		for (const baseDir of root ? findBases(root) : []) {
			for (const dir of generationDirs(baseDir)) {
				seen.add(dir);
				const pointerKey = pointerKeyOf(dir); // Before it is read: a later rotation then shows.
				const described = describe(dir, this.#facts.get(dir));
				if (!described) continue;
				const { facts, swarm } = described;
				this.#facts.set(dir, facts);
				const entry: Entry = { dir, facts, swarm, sessionFile: coordinatorSessionFile(dir, facts.sid), pointerKey };
				const identity = `${facts.sid}\0${swarm.generation}\0${facts.createdAt}`;
				const other = originals.get(identity);
				if (other && (other.sessionFile || !entry.sessionFile)) continue;
				if (other) entries.delete(other.swarm.id);
				originals.set(identity, entry);
				entries.set(swarm.id, entry);
			}
		}
		this.#label(entries);
		this.#link(entries);
		const filter = this.#opts.projectFilter?.toLowerCase();
		if (filter) for (const [id, { swarm }] of entries) if (!swarm.projectKey.toLowerCase().includes(filter) && !swarm.project.toLowerCase().includes(filter)) entries.delete(id);
		for (const dir of this.#facts.keys()) if (!seen.has(dir)) this.#facts.delete(dir);
		this.#entries = entries;
		this.#scannedAt = Date.now();
	}

	/** One label per project, and no label for two. */
	#label(entries: ReadonlyMap<string, Entry>): void {
		const labels = new Map<string, string>();
		for (const { swarm } of entries.values()) {
			const known = labels.get(swarm.projectKey);
			if (known === undefined || known === bucketLabel(swarm.projectKey)) labels.set(swarm.projectKey, swarm.project);
		}
		const uses = new Map<string, number>();
		for (const label of labels.values()) uses.set(label, (uses.get(label) ?? 0) + 1);
		for (const { swarm } of entries.values()) {
			const label = labels.get(swarm.projectKey)!;
			swarm.project = uses.get(label) === 1 ? label : bucketLabel(swarm.projectKey);
		}
	}

	/** Swarms of one session belong together, and so do those of the sessions it continues or was forked from. */
	#link(entries: ReadonlyMap<string, Entry>): void {
		const parent = new Map<string, string>();
		const find = (sid: string): string => {
			let root = sid;
			while (parent.get(root) !== root) root = parent.get(root)!;
			return root;
		};
		const oldest = [...entries.values()].sort((a, b) => newestFirst(b.swarm, a.swarm));
		for (const { facts } of oldest) parent.set(facts.sid, facts.sid);
		const rank = new Map([...parent.keys()].map((sid, i) => [sid, i]));
		const files = new Set(oldest.map(e => e.sessionFile));
		for (const file of this.#ancestors.keys()) if (!files.has(file)) this.#ancestors.delete(file);
		for (const file of files) {
			if (!file) continue;
			const sid = oldest.find(e => e.sessionFile === file)!.facts.sid;
			for (const ancestor of this.#ancestorsOf(file)) {
				if (!parent.has(ancestor)) continue;
				const [a, b] = [find(sid), find(ancestor)];
				if (rank.get(a)! < rank.get(b)!) parent.set(b, a);
				else parent.set(a, b);
			}
		}
		for (const { facts, swarm } of oldest) swarm.lineageId = shortId(find(facts.sid));
	}

	#ancestorsOf(file: string): string[] {
		const known = this.#ancestors.get(file);
		if (known) return known;
		const lineage = readParentSessionLineage(file, { sessionsRoot: this.#opts.sessionsRoot });
		const ids = lineage.map(a => a.sessionId);
		// A parent that is named but not there may still turn up.
		if (!readBoundedSessionHeaderMeta(lineage.at(-1)?.canonicalSessionFile ?? file)?.parentSession) this.#ancestors.set(file, ids);
		return ids;
	}

	/** The swarm `id` and its directory, looked for again when the last scan did not see it. */
	find(id: string): { swarm: CatalogSwarm; dir: string } | undefined {
		if (!this.#entries.has(id)) this.scan();
		return this.#entries.get(id);
	}

	/** What the board of swarm `id` needs to know about its place here, as of now. */
	context(id: string): BoardContext | undefined {
		const known = this.#entries.get(id);
		if (!known || Date.now() - this.#scannedAt > FRESH_MS || known.pointerKey !== pointerKeyOf(known.dir) || known.swarm.live !== isGenerationLive(known.dir)) this.scan();
		const swarm = this.#entries.get(id)?.swarm;
		if (!swarm) return undefined;
		const generations = [...this.#entries.values()].map(e => e.swarm).filter(s => s.lineageId === swarm.lineageId).sort(newestFirst);
		return {
			catalog: true,
			readonly: true,
			live: swarm.live,
			id: swarm.id,
			project: swarm.project,
			projectKey: swarm.projectKey,
			sessionId: swarm.sessionId,
			generation: swarm.generation,
			generations: generations.map(s => ({ id: s.id, generation: s.generation, title: s.title, status: s.status, posts: s.posts, live: s.live, current: s.isCurrent })),
		};
	}

	list(opts: { refresh?: boolean; includeScratch?: boolean } = {}): CatalogResponse {
		if (opts.refresh || Date.now() - this.#scannedAt > FRESH_MS) this.scan();
		const includeScratch = opts.includeScratch ?? this.includeScratch;
		const all = [...this.#entries.values()].map(e => e.swarm);
		const swarms = all.filter(s => includeScratch || !s.scratch).sort(newestFirst);
		const groups = [...groupBy(swarms, "lineageId").values()].map(groupOf).sort((a, b) => b.updatedAt - a.updatedAt);
		const projects = [...groupBy(swarms, "projectKey")].map(([key, own]): CatalogProject => ({
			key,
			label: own[0]!.project,
			swarms: own.length,
			groups: new Set(own.map(s => s.lineageId)).size,
			live: own.filter(s => s.live).length,
			scratch: own[0]!.scratch,
		}));
		return {
			mode: "catalog",
			scannedAt: this.#scannedAt,
			root: tildePath(this.#opts.root),
			includeScratchDefault: this.includeScratch,
			includeScratch,
			scratchCount: all.filter(s => s.scratch).length,
			projectFilter: this.#opts.projectFilter || null,
			projects: projects.sort((a, b) => Number(a.scratch) - Number(b.scratch) || a.label.localeCompare(b.label)),
			totals: {
				groups: groups.length,
				swarms: swarms.length,
				live: swarms.filter(s => s.live).length,
				posts: sum(swarms, s => s.posts),
				tokens: sum(swarms, s => s.tokens),
				cost: sum(swarms, s => s.cost),
			},
			groups,
		};
	}
}

/** `path` for display, with the home directory, or what that is a link to, as `~`. */
function tildePath(path: string): string {
	const homes = [homedir()];
	try {
		homes.push(realpathSync(homes[0]!));
	} catch {} // No home directory: nothing lies in it.
	const home = homes.find(h => path === h || path.startsWith(`${h}/`));
	return home === undefined ? path : `~${path.slice(home.length)}`;
}

/** `generations` is never empty and newest first. */
function groupOf(generations: CatalogSwarm[]): CatalogGroup {
	const latest = generations[0]!;
	const live = generations.some(s => s.live);
	return {
		id: latest.lineageId,
		projectKey: latest.projectKey,
		project: latest.project,
		scratch: latest.scratch,
		latestId: latest.id,
		title: latest.title,
		summary: latest.summary,
		live,
		status: live ? "live" : latest.status,
		startedAt: Math.min(...generations.map(s => s.startedAt)),
		updatedAt: Math.max(...generations.map(s => s.updatedAt)),
		generationCount: generations.length,
		totalPosts: sum(generations, s => s.posts),
		totalTokens: sum(generations, s => s.tokens),
		totalCost: sum(generations, s => s.cost),
		generations,
	};
}
