// Read-only cross-generation and cross-rollover archive discovery & fork source staging.
// PURE: node builtins + board lock/store/types only (zero host runtime dependencies).
//
// Reads only bounded 16 KB session headers along `parentSession` links (both canonical `.jsonl`
// paths written by `/autobio roll` and session-ID links written by `omp` `/fork` / `forkFrom`)
// and bounded `members.json` / `current.json` files. Never loads full session transcripts.
//
// For forks (not status), holds a fail-closed shared flock (`LOCK_SH | LOCK_NB`) across final
// containment verification, roster + transcript header ID verification, and private copying of
// both the transcript and optional Option A prefix snapshot before releasing the lease.

import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { LIMITS } from "../env.ts";
import { acquireSharedLease, isLeaseHeld, type OwnerInfo, type SharedLease } from "./lock.ts";
import { memberRole } from "./roles.ts";
import {
	hasRoster,
	parseRosterFile,
	readBounded,
	readCurrentPointer,
	resolveGenerationDirInsideBase,
} from "./store.ts";
import type { MemberRecord, Role, RosterFile } from "./types.ts";

const HEADER_READ_BYTES = 16 * 1024;
const MAX_PARENT_SESSION_DEPTH = 32;
const SESSION_ID_REF_RE = /^[\w-]+$/;
const CROSS_GEN_PREV_RE = /^prev\/([a-z][a-z0-9_-]{0,31})$/;
const CROSS_GEN_NUM_RE = /^g([1-9]\d*)\/([a-z][a-z0-9_-]{0,31})$/;
const CROSS_GEN_SID_NUM_RE = /^([\w-]+):g([1-9]\d*)\/([a-z][a-z0-9_-]{0,31})$/;
const BY_SESSION_DIR = "by-session";

export interface AncestorSessionInfo {
	sessionFile: string;
	canonicalSessionFile: string;
	sessionId: string;
	/** Verified non-symlink artifact dir inside the canonical journal directory (undefined if absent or symlinked). */
	artifactsDir?: string;
	/** Verified non-symlink swarm base dir owned by this ancestor session (undefined if absent or symlinked). */
	swarmBaseDir?: string;
}

export interface ArchivedMemberInfo {
	name: string;
	role: Role;
	addedBy: string;
	autobio: boolean;
	inheritedPrefix: boolean;
	profileName?: string;
	profilePath?: string;
	conversationId: string;
	forkPinEntryId?: string;
	sessionFile: string;
	/** True only when `sessions/<sessionFile>` is a verified regular file whose header ID matches `conversationId`. */
	hasTranscript: boolean;
}

export interface ArchivedGenerationInfo {
	generation: number;
	dir: string;
	/** Canonical swarm base dir containing `dir` (for re-verifying containment under lease at fork time). */
	baseDir: string;
	/** Relative path inside `baseDir` ("." or "swarms/<N>"). */
	rel: string;
	/** True ONLY for an archived generation 1 (`.`) inside the active session's own rotated base dir. */
	isCurrentSessionArchivedDot: boolean;
	title: string;
	head: number;
	archivedAt?: string;
	source: "current_session" | "prior_session";
	sessionId: string;
	locked: boolean;
	/** True when `<dir>/owner.lock` is missing (archive cannot take a read-only shared lease). */
	missingLock: boolean;
	owner: OwnerInfo | null;
	members: ArchivedMemberInfo[];
}

export type ParsedCrossGenForkSpec =
	| { kind: "prev"; memberName: string }
	| { kind: "gen"; generation: number; memberName: string }
	| { kind: "session_gen"; sessionPrefix: string; generation: number; memberName: string }
	| { kind: "invalid"; reason: string };

export interface ResolvedArchivedFork {
	source: string;
	file: string;
	archived: {
		generation: number;
		dir: string;
		sessionId: string;
		memberName: string;
		role: Role;
		addedBy: string;
		autobio: boolean;
		inheritedPrefix: boolean;
		profileName?: string;
		profilePath?: string;
		conversationId: string;
		forkPinEntryId?: string;
		snapshotPath?: string;
	};
}

export interface StagedArchivedFork extends ResolvedArchivedFork {
	/** Private frozen copy of the archived transcript (safe across async git/session setup). */
	stagedFile: string;
	/** Verified canonical path of the archived transcript (written to child `parentSession`). */
	canonicalFile: string;
	/** Private frozen copy of the archived Option A fork snapshot (when present). */
	stagedSnapshotPath?: string;
	/** Removes the private staging directory (idempotent). */
	cleanup(): void;
}

export type OwnSwarmBaseResolution =
	| {
			baseDir: string | undefined;
			/** True when default `<artifacts>/swarm` held a verified `/fork` parent copy and we routed to `<artifacts>/swarm/by-session/<sid>`. */
			isolatedForkBase: boolean;
	  }
	| { error: string };

/**
 * Walks one or more child path segments from an already-canonical `parentReal`, rejecting symlinks,
 * non-directories, `..`, and any path escape at EVERY intermediate component.
 */
export function resolveVerifiedChildDir(parentReal: string, ...segments: string[]): string | undefined {
	let cur = parentReal;
	for (const seg of segments) {
		if (!seg || seg !== basename(seg) || seg === "." || seg === "..") return undefined;
		const next = join(cur, seg);
		try {
			const st = lstatSync(next);
			if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
			const nextReal = realpathSync(next);
			const rel = relative(cur, nextReal);
			if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel !== seg) return undefined;
			cur = nextReal;
		} catch {
			return undefined;
		}
	}
	return cur;
}

/** Parses `prev/<name>`, `g<N>/<name>`, or `<sessionPrefix>:g<N>/<name>`; returns `null` when `raw` has no `/`. */
export function parseCrossGenForkSpec(raw: string): ParsedCrossGenForkSpec | null {
	if (!raw.includes("/")) return null;
	const prev = CROSS_GEN_PREV_RE.exec(raw);
	if (prev) return { kind: "prev", memberName: prev[1]! };
	const gen = CROSS_GEN_NUM_RE.exec(raw);
	if (gen) {
		const generation = Number(gen[1]!);
		if (!Number.isSafeInteger(generation) || generation < 1) {
			return { kind: "invalid", reason: `invalid generation in fork source ${JSON.stringify(raw)}` };
		}
		return { kind: "gen", generation, memberName: gen[2]! };
	}
	const sidGen = CROSS_GEN_SID_NUM_RE.exec(raw);
	if (sidGen) {
		const generation = Number(sidGen[2]!);
		if (!Number.isSafeInteger(generation) || generation < 1) {
			return { kind: "invalid", reason: `invalid generation in fork source ${JSON.stringify(raw)}` };
		}
		return { kind: "session_gen", sessionPrefix: sidGen[1]!, generation, memberName: sidGen[3]! };
	}
	return {
		kind: "invalid",
		reason: `invalid cross-generation fork source ${JSON.stringify(raw)}: use "prev/<name>", "g<N>/<name>", or "<session_id>:g<N>/<name>"`,
	};
}

/** Reads only the first 16 KB of a `.jsonl` session file to extract `{ id, parentSession }`. */
export function readBoundedSessionHeaderMeta(
	filePath: string,
): { id: string; parentSession?: string } | null {
	if (!isAbsolute(filePath) || !filePath.endsWith(".jsonl")) return null;
	let fd: number | undefined;
	try {
		const st = lstatSync(filePath);
		if (st.isSymbolicLink() || !st.isFile()) return null;
		fd = openSync(filePath, "r");
		const buf = Buffer.allocUnsafe(HEADER_READ_BYTES);
		const n = readSync(fd, buf, 0, buf.length, 0);
		const lines = buf.subarray(0, n).toString("utf8").split("\n");
		for (let i = 0; i < Math.min(lines.length, 4); i++) {
			const line = lines[i]?.trim();
			if (!line) continue;
			const parsed = JSON.parse(line) as Record<string, unknown>;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
			if (parsed.type === "title") continue;
			if (parsed.type === "session" && typeof parsed.id === "string" && parsed.id.length > 0) {
				const rawParent = typeof parsed.parentSession === "string" ? parsed.parentSession.trim() : "";
				const parentSession =
					rawParent &&
					((isAbsolute(rawParent) && rawParent.endsWith(".jsonl")) || SESSION_ID_REF_RE.test(rawParent))
						? rawParent
						: undefined;
				return { id: parsed.id, ...(parentSession ? { parentSession } : {}) };
			}
			return null;
		}
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
	return null;
}

/**
 * Resolves a bare session-ID `parentSession` (written by `omp` `/fork` and `SessionManager.forkFrom`)
 * by scanning the sibling session directory (and optional `sessionsRoot` project buckets), rejecting
 * symlinks, verifying exact header `id === parentId`, and failing closed if ambiguous.
 */
function resolveParentSessionById(
	parentId: string,
	siblingDir: string,
	sessionsRoot?: string,
): string | undefined {
	if (!SESSION_ID_REF_RE.test(parentId)) return undefined;
	const suffix = `_${parentId}.jsonl`;
	const exactName = `${parentId}.jsonl`;
	const candidates = new Set<string>();
	const scanDir = (dir: string): void => {
		try {
			for (const name of readdirSync(dir)) {
				if (name === exactName || name.endsWith(suffix)) {
					candidates.add(join(dir, name));
				}
			}
		} catch {}
	};
	scanDir(siblingDir);
	if (candidates.size === 0) {
		const root = sessionsRoot ?? dirname(siblingDir);
		if (root && root !== siblingDir) {
			try {
				for (const bucket of readdirSync(root)) {
					const bucketDir = join(root, bucket);
					if (bucketDir === siblingDir) continue;
					try {
						const st = lstatSync(bucketDir);
						if (!st.isSymbolicLink() && st.isDirectory()) scanDir(bucketDir);
					} catch {}
				}
			} catch {}
		}
	}
	const verified = new Set<string>();
	for (const candidate of candidates) {
		try {
			const st = lstatSync(candidate);
			if (st.isSymbolicLink() || !st.isFile()) continue;
			const canonical = realpathSync(candidate);
			const meta = readBoundedSessionHeaderMeta(canonical);
			if (meta && meta.id === parentId) verified.add(canonical);
		} catch {}
	}
	return verified.size === 1 ? [...verified][0] : undefined;
}

/**
 * Resolves an ancestor session's verified non-symlink swarm base dir: prefers a private forked
 * child base (`<artifacts>/swarm/by-session/<sid>`) when present, else `<artifacts>/swarm`.
 * Every intermediate directory (`<session>`, `swarm`, `by-session`, `<sid>`) is verified as a
 * non-symlink real child of the canonical journal directory.
 */
function resolveVerifiedAncestorSwarmBase(
	canonicalSessionFile: string,
	sessionId: string,
): { artifactsDir?: string; swarmBaseDir?: string } {
	const journalDirReal = dirname(canonicalSessionFile);
	const artifactName = basename(canonicalSessionFile).slice(0, -".jsonl".length);
	const artifactsDir = resolveVerifiedChildDir(journalDirReal, artifactName);
	if (!artifactsDir) return {};
	const defaultSwarm = resolveVerifiedChildDir(artifactsDir, "swarm");
	if (!defaultSwarm) return { artifactsDir };
	if (SESSION_ID_REF_RE.test(sessionId)) {
		const isolated = resolveVerifiedChildDir(defaultSwarm, BY_SESSION_DIR, sessionId);
		if (isolated) return { artifactsDir, swarmBaseDir: isolated };
	}
	return { artifactsDir, swarmBaseDir: defaultSwarm };
}

/**
 * Walks `parentSession` links starting from `liveSessionFile` (read-only, bounded 16 KB header reads,
 * symlink-safe and cycle-guarded; follows both canonical `.jsonl` paths and bare session-ID links).
 * Returns ancestor sessions ordered newest-to-oldest.
 */
export function readParentSessionLineage(
	liveSessionFile: string | undefined,
	options: { maxDepth?: number; sessionsRoot?: string } = {},
): AncestorSessionInfo[] {
	if (!liveSessionFile || !isAbsolute(liveSessionFile) || !liveSessionFile.endsWith(".jsonl")) return [];
	const maxDepth = options.maxDepth ?? MAX_PARENT_SESSION_DEPTH;
	const out: AncestorSessionInfo[] = [];
	const seen = new Set<string>();
	let currentPath: string | undefined = liveSessionFile;

	for (let depth = 0; depth <= maxDepth && currentPath; depth++) {
		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(currentPath);
		} catch {
			break;
		}
		if (st.isSymbolicLink() || !st.isFile()) break;
		let canonical: string;
		try {
			canonical = realpathSync(currentPath);
		} catch {
			break;
		}
		if (seen.has(canonical)) break;
		seen.add(canonical);

		const meta = readBoundedSessionHeaderMeta(canonical);
		if (!meta) break;
		if (depth > 0) {
			const { artifactsDir, swarmBaseDir } = resolveVerifiedAncestorSwarmBase(canonical, meta.id);
			out.push({
				sessionFile: currentPath,
				canonicalSessionFile: canonical,
				sessionId: meta.id,
				...(artifactsDir ? { artifactsDir } : {}),
				...(swarmBaseDir ? { swarmBaseDir } : {}),
			});
		}
		if (!meta.parentSession) break;
		if (isAbsolute(meta.parentSession) && meta.parentSession.endsWith(".jsonl")) {
			currentPath = meta.parentSession;
		} else if (SESSION_ID_REF_RE.test(meta.parentSession)) {
			currentPath = resolveParentSessionById(meta.parentSession, dirname(canonical), options.sessionsRoot);
		} else {
			break;
		}
	}
	return out;
}

function readSwarmOwnerSessionId(baseReal: string): string | undefined {
	try {
		const ptr = readCurrentPointer(baseReal);
		if (ptr) return ptr.session_id;
	} catch {}
	const roster = readRosterReadOnly(baseReal);
	return roster?.id;
}

/**
 * Resolves the active session's own persisted swarm base directory.
 *
 * Explicit `OMP_SWARM_DIR` (`envDir`) is NEVER redirected (so a foreign directory fails closed).
 * For the session's own default `<artifacts>/swarm`, native `omp` `/fork` copies the parent's
 * entire artifact tree (including `swarm/`) before `session_switch`: when `<artifacts>/swarm`
 * holds a verified copy of an ancestor session's swarm (or already has `<artifacts>/swarm/by-session/<sid>`),
 * routes this child session to its private `<artifacts>/swarm/by-session/<sid>` base without
 * modifying the parent or conflicting with `omp-autobio` rollover (which skips `swarm/`).
 */
function lstatOrMissing(
	path: string,
): { stat: NonNullable<ReturnType<typeof lstatSync>> } | { missing: true } | { error: string } {
	try {
		return { stat: lstatSync(path) };
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { missing: true };
		return { error: `cannot inspect ${path}: ${(err as Error).message}` };
	}
}

export function resolveOwnSwarmBase(opts: {
	envDir: string | undefined;
	artifactsDir: string | null | undefined;
	sid: string;
	sessionFile: string | undefined;
	sessionsRoot?: string;
}): OwnSwarmBaseResolution {
	if (opts.envDir) return { baseDir: opts.envDir, isolatedForkBase: false };
	if (!opts.artifactsDir) return { baseDir: undefined, isolatedForkBase: false };

	const artCheck = lstatOrMissing(opts.artifactsDir);
	if ("error" in artCheck) return { error: `cannot use swarm directory: ${artCheck.error}` };
	if ("missing" in artCheck) {
		return { baseDir: join(opts.artifactsDir, "swarm"), isolatedForkBase: false };
	}
	if (artCheck.stat.isSymbolicLink() || !artCheck.stat.isDirectory()) {
		return {
			error: `cannot use swarm directory: session artifacts path ${opts.artifactsDir} must be a regular directory`,
		};
	}
	let artifactsReal: string;
	try {
		artifactsReal = realpathSync(opts.artifactsDir);
	} catch (err) {
		return { error: `cannot use swarm directory: ${(err as Error).message}` };
	}

	if (opts.sessionFile && isAbsolute(opts.sessionFile) && opts.sessionFile.endsWith(".jsonl")) {
		const fileCheck = lstatOrMissing(opts.sessionFile);
		if ("error" in fileCheck) return { error: `cannot use swarm directory: ${fileCheck.error}` };
		if (!("missing" in fileCheck)) {
			if (fileCheck.stat.isSymbolicLink() || !fileCheck.stat.isFile()) {
				return {
					error: `cannot use swarm directory: session file ${opts.sessionFile} must be a regular file`,
				};
			}
			let fileReal: string;
			try {
				fileReal = realpathSync(opts.sessionFile);
			} catch (err) {
				return { error: `cannot use swarm directory: ${(err as Error).message}` };
			}
			const expectedArt = resolveVerifiedChildDir(
				dirname(fileReal),
				basename(fileReal).slice(0, -".jsonl".length),
			);
			if (!expectedArt || expectedArt !== artifactsReal) {
				return {
					error: `cannot use swarm directory: artifacts directory ${opts.artifactsDir} does not match canonical session ${fileReal}`,
				};
			}
		}
	}

	const defaultBase = join(artifactsReal, "swarm");
	const swarmCheck = lstatOrMissing(defaultBase);
	if ("error" in swarmCheck) return { error: `cannot open swarm directory: ${swarmCheck.error}` };
	if ("missing" in swarmCheck) {
		return { baseDir: defaultBase, isolatedForkBase: false };
	}
	if (swarmCheck.stat.isSymbolicLink() || !swarmCheck.stat.isDirectory()) {
		return { error: `cannot open swarm directory: ${defaultBase} must be a regular directory` };
	}
	const defaultBaseReal = resolveVerifiedChildDir(artifactsReal, "swarm");
	if (!defaultBaseReal) {
		return { error: `cannot open swarm directory: ${defaultBase} escapes ${artifactsReal}` };
	}

	const copiedOwnerSid = readSwarmOwnerSessionId(defaultBaseReal);
	if (copiedOwnerSid === opts.sid) {
		return { baseDir: defaultBaseReal, isolatedForkBase: false };
	}

	// Check whether an isolated child base under `by-session/<sid>` already exists (or is symlinked/invalid).
	// Never fall back to an invalid/symlinked path on either `attach` or `ensure`.
	const bySessionPath = join(defaultBaseReal, BY_SESSION_DIR);
	const bySessionCheck = lstatOrMissing(bySessionPath);
	if ("error" in bySessionCheck) {
		return { error: `cannot open isolated child swarm directory: ${bySessionCheck.error}` };
	}
	let bySessionReal: string | undefined;
	if (!("missing" in bySessionCheck)) {
		if (bySessionCheck.stat.isSymbolicLink() || !bySessionCheck.stat.isDirectory()) {
			return {
				error: `cannot open isolated child swarm directory: ${bySessionPath} must be a regular directory`,
			};
		}
		bySessionReal = resolveVerifiedChildDir(defaultBaseReal, BY_SESSION_DIR);
		if (!bySessionReal) {
			return {
				error: `cannot open isolated child swarm directory: ${bySessionPath} escapes ${defaultBaseReal}`,
			};
		}
		if (SESSION_ID_REF_RE.test(opts.sid)) {
			const isoPath = join(bySessionReal, opts.sid);
			const isoCheck = lstatOrMissing(isoPath);
			if ("error" in isoCheck) {
				return { error: `cannot open isolated child swarm directory: ${isoCheck.error}` };
			}
			if (!("missing" in isoCheck)) {
				if (isoCheck.stat.isSymbolicLink() || !isoCheck.stat.isDirectory()) {
					return {
						error: `cannot open isolated child swarm directory: ${isoPath} must be a regular directory`,
					};
				}
				const existingIsolated = resolveVerifiedChildDir(bySessionReal, opts.sid);
				if (!existingIsolated) {
					return {
						error: `cannot open isolated child swarm directory: ${isoPath} escapes ${bySessionReal}`,
					};
				}
				const isoOwner = readSwarmOwnerSessionId(existingIsolated);
				if (isoOwner && isoOwner !== opts.sid) {
					return {
						error: `isolated child swarm directory ${existingIsolated} holds the swarm of session ${isoOwner}, not ${opts.sid}`,
					};
				}
				return { baseDir: existingIsolated, isolatedForkBase: true };
			}
		}
	}

	// Verify `<artifacts>/swarm` is a genuine `/fork` copy of an ancestor session in `parentSession` lineage.
	const ancestors = readParentSessionLineage(opts.sessionFile, { sessionsRoot: opts.sessionsRoot });
	const ancestorIds = new Set(ancestors.map(a => a.sessionId));
	let matchesAncestor = !!copiedOwnerSid && ancestorIds.has(copiedOwnerSid);
	if (!matchesAncestor && ancestorIds.size > 0 && bySessionReal) {
		for (const ancId of ancestorIds) {
			if (!SESSION_ID_REF_RE.test(ancId)) continue;
			const ancIso = resolveVerifiedChildDir(bySessionReal, ancId);
			if (ancIso && readSwarmOwnerSessionId(ancIso) === ancId) {
				matchesAncestor = true;
				break;
			}
		}
	}
	if (!matchesAncestor) {
		return { baseDir: defaultBaseReal, isolatedForkBase: false };
	}
	if (!SESSION_ID_REF_RE.test(opts.sid)) {
		return {
			error: `cannot create isolated child swarm directory: invalid session id ${JSON.stringify(opts.sid)}`,
		};
	}
	return { baseDir: join(defaultBaseReal, BY_SESSION_DIR, opts.sid), isolatedForkBase: true };
}

export function resolveRegularFileInside(dir: string, subDir: string, fileName: string): string | undefined {
	if (!fileName || fileName !== basename(fileName) || fileName === "." || fileName === "..") return undefined;
	try {
		const dirReal = realpathSync(dir);
		const subReal = resolveVerifiedChildDir(dirReal, subDir);
		if (!subReal) return undefined;
		const filePath = join(subReal, fileName);
		if (!existsSync(filePath)) return undefined;
		const fileSt = lstatSync(filePath);
		if (fileSt.isSymbolicLink() || !fileSt.isFile()) return undefined;
		const fileReal = realpathSync(filePath);
		const rel = relative(subReal, fileReal);
		if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel !== fileName) return undefined;
		return fileReal;
	} catch {
		return undefined;
	}
}

/** The base swarm directory a generation directory belongs to, and its path inside that base. */
export function generationLocation(dir: string): { baseDir: string; rel: string } {
	const parent = dirname(dir);
	const name = basename(dir);
	return basename(parent) === "swarms" && /^[1-9]\d*$/.test(name) ? { baseDir: dirname(parent), rel: `swarms/${name}` } : { baseDir: dir, rel: "." };
}

/**
 * Whether a running session is still writing this generation. Of a rotated base only the active
 * generation can be: the session keeps the lock of the base, and so of generation 1, for itself.
 */
export function isGenerationLive(dir: string): boolean {
	const { baseDir, rel } = generationLocation(dir);
	try {
		const pointer = readCurrentPointer(baseDir);
		if (pointer && pointer.active !== rel) return false;
		if (!lstatSync(join(dir, "owner.lock")).isFile()) return false;
	} catch {
		return false; // No lock file, or a pointer that names no active generation.
	}
	return isLeaseHeld(dir).held;
}

/** The session artifacts directory that holds a base swarm directory, unless OMP_SWARM_DIR put it elsewhere. */
export function swarmArtifactsDir(baseDir: string): string | undefined {
	const parent = dirname(baseDir);
	const swarm = basename(parent) === BY_SESSION_DIR ? dirname(parent) : baseDir;
	return basename(swarm) === "swarm" ? dirname(swarm) : undefined;
}

/** The transcript of session `sid` next to the artifacts that hold `dir`; undefined when it is another session's, or none. */
export function coordinatorSessionFile(dir: string, sid: string): string | undefined {
	const artifacts = swarmArtifactsDir(generationLocation(dir).baseDir);
	const file = `${artifacts}.jsonl`;
	return artifacts && readBoundedSessionHeaderMeta(file)?.id === sid ? file : undefined;
}

function readRosterReadOnly(dir: string): RosterFile | null {
	const rosterPath = join(dir, "members.json");
	if (!existsSync(rosterPath)) return null;
	try {
		const st = lstatSync(rosterPath);
		if (st.isSymbolicLink() || !st.isFile()) return null;
		const { buf, tooLarge } = readBounded(rosterPath, LIMITS.rosterFile);
		if (tooLarge) return null;
		return parseRosterFile(buf.toString("utf8"));
	} catch {
		return null;
	}
}

function extractArchivedMembers(dir: string, roster: RosterFile): ArchivedMemberInfo[] {
	const out: ArchivedMemberInfo[] = [];
	for (const [name, raw] of Object.entries(roster.members)) {
		const rec = raw as Partial<MemberRecord> | undefined;
		if (!rec || rec.role === "coordinator") continue;
		const role = memberRole(rec.role);
		const sessionFile = typeof rec.session_file === "string" ? basename(rec.session_file) : "";
		const conversationId = typeof rec.conversation_id === "string" ? rec.conversation_id : "";
		const forkPinEntryId =
			typeof rec.fork_pin_entry_id === "string" && rec.fork_pin_entry_id.trim().length > 0
				? rec.fork_pin_entry_id.trim()
				: undefined;
		const hasOwnedProfile =
			rec.autobio === true &&
			rec.inherited_prefix !== true &&
			typeof rec.profile_name === "string" &&
			rec.profile_name.trim().length > 0 &&
			typeof rec.profile_path === "string" &&
			rec.profile_path.trim().length > 0;
		const profileName = hasOwnedProfile ? rec.profile_name!.trim() : undefined;
		const profilePath = hasOwnedProfile ? rec.profile_path!.trim() : undefined;
		const transcriptPath = sessionFile ? resolveRegularFileInside(dir, "sessions", sessionFile) : undefined;
		const header = transcriptPath ? readBoundedSessionHeaderMeta(transcriptPath) : null;
		const hasTranscript = !!transcriptPath && !!conversationId && header?.id === conversationId;
		out.push({
			name,
			role,
			addedBy: typeof rec.added_by === "string" ? rec.added_by : "coordinator",
			autobio: rec.autobio === true,
			inheritedPrefix: rec.inherited_prefix === true,
			...(profileName && profilePath ? { profileName, profilePath } : {}),
			conversationId,
			...(forkPinEntryId ? { forkPinEntryId } : {}),
			sessionFile,
			hasTranscript,
		});
	}
	return out;
}

function inspectGenerationDir(
	dir: string,
	meta: {
		baseDir: string;
		rel: string;
		generation: number;
		title?: string;
		head?: number;
		archivedAt?: string;
		source: "current_session" | "prior_session";
		expectedSessionId: string;
		/**
		 * True ONLY for generation 1 (`.`) inside the ACTIVE session's own rotated baseDir:
		 * the active session itself holds `baseDir/owner.lock` as its base pointer lease, and its
		 * own `rotate()` already awaited `existing.shutdown()` on generation 1.
		 * For `prior_session` generations (including `.`), we ALWAYS probe/acquire `owner.lock` so a
		 * still-live prior session holding its base lease blocks forking cleanly.
		 */
		isCurrentSessionArchivedDot: boolean;
	},
): ArchivedGenerationInfo | null {
	const roster = readRosterReadOnly(dir);
	if (!roster) return null;
	if (roster.id !== meta.expectedSessionId) return null;
	const lock = meta.isCurrentSessionArchivedDot
		? { held: false, owner: null, missingLock: false }
		: isLeaseHeld(dir);
	return {
		generation: meta.generation,
		dir,
		baseDir: meta.baseDir,
		rel: meta.rel,
		isCurrentSessionArchivedDot: meta.isCurrentSessionArchivedDot,
		title: meta.title || roster.title || "",
		head: meta.head ?? roster.board_head ?? 0,
		...(meta.archivedAt ? { archivedAt: meta.archivedAt } : {}),
		source: meta.source,
		sessionId: roster.id,
		locked: lock.held,
		missingLock: lock.missingLock,
		owner: lock.owner,
		members: extractArchivedMembers(dir, roster),
	};
}

/**
 * Computes a short prefix of `sessionId` that uniquely distinguishes it among `generations` AND any
 * `extraSessionIds` (such as the active session's ID), so advertised `<shortSid>:g<N>` selectors
 * never collide with the active session even when UUIDv7 prefixes match.
 */
export function shortSessionId(
	sessionId: string,
	generations: readonly { sessionId: string }[],
	extraSessionIds: readonly (string | undefined)[] = [],
): string {
	const others = new Set<string>();
	for (const g of generations) {
		if (g.sessionId && g.sessionId !== sessionId) others.add(g.sessionId);
	}
	for (const id of extraSessionIds) {
		if (id && id !== sessionId) others.add(id);
	}
	if (sessionId.length <= 12) return sessionId;
	for (let len = 8; len < sessionId.length; len += 4) {
		const prefix = sessionId.slice(0, len);
		let collides = false;
		for (const other of others) {
			if (other.startsWith(prefix)) {
				collides = true;
				break;
			}
		}
		if (!collides) return prefix;
	}
	return sessionId;
}

export interface DiscoverArchivedOptions {
	/** Root swarm directory of the active session (`rt.baseDir`, or `resolveOwnSwarmBase(...).baseDir`). */
	currentBaseDir?: string;
	/** Active session ID (validates `current.json` and `members.json` ownership). */
	currentSid?: string;
	/** Active session's `.jsonl` file (used to walk `parentSession` rollover/fork lineage). */
	sessionFile?: string;
	/** Optional sessions root override for cross-bucket session-ID `parentSession` discovery. */
	sessionsRoot?: string;
	/** True when the active swarm is ephemeral (no persisted `baseDir`). */
	ephemeral?: boolean;
}

/**
 * Discovers all archived/prior swarm generations accessible for cross-generation forking,
 * ordered newest-to-oldest (in-session archived generations first, then pre-rollover/pre-fork
 * ancestor generations walking `parentSession` links with full intermediate symlink checks).
 */
export function discoverArchivedGenerations(opts: DiscoverArchivedOptions): ArchivedGenerationInfo[] {
	const results: ArchivedGenerationInfo[] = [];
	const seenDirs = new Set<string>();
	let currentBaseReal: string | undefined;

	if (!opts.ephemeral && opts.currentBaseDir && existsSync(opts.currentBaseDir)) {
		try {
			const baseSt = lstatSync(opts.currentBaseDir);
			if (!baseSt.isSymbolicLink() && baseSt.isDirectory()) {
				currentBaseReal = realpathSync(opts.currentBaseDir);
				const ptr = readCurrentPointer(currentBaseReal, opts.currentSid);
				if (ptr && ptr.archived.length > 0) {
					for (let i = ptr.archived.length - 1; i >= 0; i--) {
						const rec = ptr.archived[i]!;
						try {
							const genDir = resolveGenerationDirInsideBase(currentBaseReal, rec.rel);
							if (seenDirs.has(genDir)) continue;
							seenDirs.add(genDir);
							const info = inspectGenerationDir(genDir, {
								baseDir: currentBaseReal,
								rel: rec.rel,
								generation: rec.generation,
								title: rec.title,
								head: rec.head,
								archivedAt: rec.archived_at,
								source: "current_session",
								expectedSessionId: ptr.session_id,
								isCurrentSessionArchivedDot: rec.rel === ".",
							});
							if (info) results.push(info);
						} catch {}
					}
				}
			}
		} catch {}
	}

	const ancestors = readParentSessionLineage(opts.sessionFile, { sessionsRoot: opts.sessionsRoot });
	for (const anc of ancestors) {
		const ancBaseReal = anc.swarmBaseDir;
		if (!ancBaseReal) continue;
		if (currentBaseReal && ancBaseReal === currentBaseReal) continue;

		try {
			const ptr = readCurrentPointer(ancBaseReal, anc.sessionId);
			if (ptr) {
				// Ancestor's newest generation (its active dir before rollover/fork) comes first.
				try {
					const activeDir = resolveGenerationDirInsideBase(ancBaseReal, ptr.active);
					if (!seenDirs.has(activeDir) && hasRoster(activeDir)) {
						seenDirs.add(activeDir);
						const info = inspectGenerationDir(activeDir, {
							baseDir: ancBaseReal,
							rel: ptr.active,
							generation: ptr.generation,
							source: "prior_session",
							expectedSessionId: anc.sessionId,
							isCurrentSessionArchivedDot: false,
						});
						if (info) results.push(info);
					}
				} catch {}
				for (let i = ptr.archived.length - 1; i >= 0; i--) {
					const rec = ptr.archived[i]!;
					try {
						const genDir = resolveGenerationDirInsideBase(ancBaseReal, rec.rel);
						if (seenDirs.has(genDir)) continue;
						seenDirs.add(genDir);
						const info = inspectGenerationDir(genDir, {
							baseDir: ancBaseReal,
							rel: rec.rel,
							generation: rec.generation,
							title: rec.title,
							head: rec.head,
							archivedAt: rec.archived_at,
							source: "prior_session",
							expectedSessionId: anc.sessionId,
							isCurrentSessionArchivedDot: false,
						});
						if (info) results.push(info);
					} catch {}
				}
			} else if (hasRoster(ancBaseReal) && !seenDirs.has(ancBaseReal)) {
				seenDirs.add(ancBaseReal);
				const info = inspectGenerationDir(ancBaseReal, {
					baseDir: ancBaseReal,
					rel: ".",
					generation: 1,
					source: "prior_session",
					expectedSessionId: anc.sessionId,
					isCurrentSessionArchivedDot: false,
				});
				if (info) results.push(info);
			}
		} catch {
			// Skip corrupt/foreign ancestor swarm dirs without breaking the active session.
		}
	}

	return results;
}

/**
 * Highest generation number found in verified `parentSession` ancestor swarm directories (0 when none).
 * Used when opening a brand-new swarm after `/autobio roll` or `/fork` so generation numbering stays
 * globally monotonic (`g4 -> g5`) across session boundaries.
 */
export function highestAncestorGeneration(
	sessionFile: string | undefined,
	excludeBaseDir?: string,
	sessionsRoot?: string,
): number {
	let excludeReal: string | undefined;
	if (excludeBaseDir && existsSync(excludeBaseDir)) {
		try {
			excludeReal = realpathSync(excludeBaseDir);
		} catch {}
	}
	let maxGen = 0;
	for (const anc of readParentSessionLineage(sessionFile, { sessionsRoot })) {
		const ancBaseReal = anc.swarmBaseDir;
		if (!ancBaseReal) continue;
		if (excludeReal && ancBaseReal === excludeReal) continue;
		try {
			const ptr = readCurrentPointer(ancBaseReal, anc.sessionId);
			if (ptr) {
				maxGen = Math.max(maxGen, ptr.generation);
				for (const rec of ptr.archived) maxGen = Math.max(maxGen, rec.generation);
			} else if (hasRoster(ancBaseReal)) {
				const roster = readRosterReadOnly(ancBaseReal);
				if (roster && roster.id === anc.sessionId) maxGen = Math.max(maxGen, 1);
			}
		} catch {}
	}
	return maxGen;
}

function selectTargetGeneration(
	spec: Exclude<ParsedCrossGenForkSpec, { kind: "invalid" }>,
	generations: readonly ArchivedGenerationInfo[],
	opts: { currentGeneration?: number; currentSid?: string },
): { targetGen: ArchivedGenerationInfo; sourceLabel: string } | { error: string } {
	const extraSids = opts.currentSid ? [opts.currentSid] : [];
	const formatSelectors = (gens: readonly ArchivedGenerationInfo[]): string => {
		const counts = new Map<number, number>();
		for (const g of gens) counts.set(g.generation, (counts.get(g.generation) ?? 0) + 1);
		if (opts.currentGeneration !== undefined) {
			counts.set(opts.currentGeneration, (counts.get(opts.currentGeneration) ?? 0) + 1);
		}
		return gens
			.map(g =>
				(counts.get(g.generation) ?? 0) > 1
					? `${shortSessionId(g.sessionId, gens, extraSids)}:g${g.generation}`
					: `g${g.generation}`,
			)
			.join(", ");
	};

	const labelFor = (targetGen: ArchivedGenerationInfo, forceSessionPrefix: boolean): string => {
		const sameGenCount =
			generations.filter(g => g.generation === targetGen.generation).length +
			(opts.currentGeneration === targetGen.generation ? 1 : 0);
		return forceSessionPrefix || sameGenCount > 1
			? `${shortSessionId(targetGen.sessionId, generations, extraSids)}:g${targetGen.generation}/${spec.memberName}`
			: `g${targetGen.generation}/${spec.memberName}`;
	};

	if (spec.kind === "session_gen") {
		const activeSameGen = opts.currentGeneration !== undefined && spec.generation === opts.currentGeneration && !!opts.currentSid;
		const activeExact = activeSameGen && opts.currentSid === spec.sessionPrefix;
		if (activeExact) {
			return {
				error: `${spec.sessionPrefix}:g${spec.generation} is the active swarm generation; pass fork:"${spec.memberName}" directly`,
			};
		}
		const exactArchived = generations.filter(
			g => g.generation === spec.generation && g.sessionId === spec.sessionPrefix,
		);
		if (exactArchived.length === 1) {
			return { targetGen: exactArchived[0]!, sourceLabel: labelFor(exactArchived[0]!, true) };
		}
		const activePrefix = activeSameGen && opts.currentSid!.startsWith(spec.sessionPrefix);
		const prefixArchived = generations.filter(
			g => g.generation === spec.generation && g.sessionId.startsWith(spec.sessionPrefix),
		);
		if (activePrefix) {
			if (prefixArchived.length > 0) {
				const choices = prefixArchived
					.map(g => `${shortSessionId(g.sessionId, generations, extraSids)}:g${g.generation}/${spec.memberName}`)
					.join(", ");
				return {
					error: `ambiguous session prefix "${spec.sessionPrefix}" for g${spec.generation}: matches both the active generation (pass fork:"${spec.memberName}") and archived session(s) (${choices}); pass a longer session ID prefix`,
				};
			}
			return {
				error: `${spec.sessionPrefix}:g${spec.generation} is the active swarm generation; pass fork:"${spec.memberName}" directly`,
			};
		}
		if (generations.length === 0) {
			return { error: "no archived swarm generations are available to fork from" };
		}
		if (prefixArchived.length === 0) {
			return {
				error: `unknown archived swarm generation ${spec.sessionPrefix}:g${spec.generation} (available: ${formatSelectors(generations)})`,
			};
		}
		if (prefixArchived.length > 1) {
			const choices = prefixArchived.map(g => `${g.sessionId}:g${g.generation}/${spec.memberName}`).join(", ");
			return {
				error: `ambiguous session prefix "${spec.sessionPrefix}" for g${spec.generation}: matches ${choices}; pass a longer session ID prefix`,
			};
		}
		return { targetGen: prefixArchived[0]!, sourceLabel: labelFor(prefixArchived[0]!, true) };
	}

	if (spec.kind === "gen") {
		const matching = generations.filter(g => g.generation === spec.generation);
		if (opts.currentGeneration !== undefined && spec.generation === opts.currentGeneration) {
			if (matching.length === 0) {
				return {
					error: `g${spec.generation} is the active swarm generation; pass fork:"${spec.memberName}" directly`,
				};
			}
			const choices = matching
				.map(g => `${shortSessionId(g.sessionId, generations, extraSids)}:g${g.generation}/${spec.memberName}`)
				.join(", ");
			return {
				error: `g${spec.generation} is ambiguous between the active generation (pass fork:"${spec.memberName}") and archived session(s) (${choices})`,
			};
		}
		if (generations.length === 0) {
			return { error: "no archived swarm generations are available to fork from" };
		}
		if (matching.length === 0) {
			return {
				error: `unknown archived swarm generation g${spec.generation} (available: ${formatSelectors(generations)})`,
			};
		}
		if (matching.length === 1) {
			return { targetGen: matching[0]!, sourceLabel: labelFor(matching[0]!, false) };
		}
		const withMember = matching.filter(g => g.members.some(m => m.name === spec.memberName));
		if (withMember.length > 1) {
			const choices = withMember
				.map(g => `${shortSessionId(g.sessionId, generations, extraSids)}:g${g.generation}/${spec.memberName}`)
				.join(", ");
			return {
				error: `ambiguous fork source g${spec.generation}/${spec.memberName}: matches multiple archived sessions (${choices}); specify <session_id>:g${spec.generation}/${spec.memberName} or prev/${spec.memberName}`,
			};
		}
		if (withMember.length === 1) {
			const otherLocked = matching.filter(g => g !== withMember[0] && g.locked);
			if (otherLocked.length > 0) {
				const choices = matching
					.map(g => `${shortSessionId(g.sessionId, generations, extraSids)}:g${g.generation}/${spec.memberName}`)
					.join(", ");
				return {
					error: `ambiguous fork source g${spec.generation}/${spec.memberName}: another matching generation g${spec.generation} is currently live (${choices}); specify <session_id>:g${spec.generation}/${spec.memberName}`,
				};
			}
			return { targetGen: withMember[0]!, sourceLabel: labelFor(withMember[0]!, false) };
		}
		const summary = matching
			.map(
				g =>
					`${shortSessionId(g.sessionId, generations, extraSids)}: [${g.members.map(m => m.name).join(", ") || "none"}]`,
			)
			.join("; ");
		return {
			error: `unknown member ${spec.memberName} in any archived generation g${spec.generation} (${summary})`,
		};
	}

	// spec.kind === "prev"
	if (generations.length === 0) {
		return { error: "no archived swarm generations are available to fork from" };
	}
	return { targetGen: generations[0]!, sourceLabel: labelFor(generations[0]!, false) };
}

/**
 * Pure read-only resolver for `prev/<name>`, `g<N>/<name>`, or `<sessionPrefix>:g<N>/<name>`
 * (used by read-only callers/tests; live `addOp` MUST use `stageArchivedForkSource` to hold a
 * shared OS lease across verification and private input staging).
 */
export function resolveArchivedForkSource(
	spec: Exclude<ParsedCrossGenForkSpec, { kind: "invalid" }>,
	opts: DiscoverArchivedOptions & { currentGeneration?: number },
): ResolvedArchivedFork | { error: string } {
	const generations = discoverArchivedGenerations(opts);
	const picked = selectTargetGeneration(spec, generations, opts);
	if ("error" in picked) return picked;
	const { targetGen, sourceLabel } = picked;
	if (targetGen.locked) {
		const who = targetGen.owner
			? ` (pid ${targetGen.owner.pid}, session ${targetGen.owner.session_id})`
			: "";
		return {
			error: `generation g${targetGen.generation} is currently in use by another live session${who}; finish or close it before forking from it`,
		};
	}
	if (targetGen.missingLock) {
		return {
			error: `generation g${targetGen.generation} cannot be forked safely: owner.lock is missing`,
		};
	}
	const member = targetGen.members.find(m => m.name === spec.memberName);
	if (!member) {
		const names = targetGen.members.map(m => m.name).join(", ") || "none";
		return { error: `unknown member ${spec.memberName} in generation g${targetGen.generation} (members: ${names})` };
	}
	const transcriptFile = member.sessionFile
		? resolveRegularFileInside(targetGen.dir, "sessions", member.sessionFile)
		: undefined;
	if (!transcriptFile) {
		return { error: `${sourceLabel} has no saved transcript` };
	}
	if (!member.conversationId) {
		return { error: `${sourceLabel} has no recorded conversation_id in members.json` };
	}
	const header = readBoundedSessionHeaderMeta(transcriptFile);
	if (!header || header.id !== member.conversationId) {
		return {
			error: `${sourceLabel} transcript header id "${header?.id ?? "invalid"}" does not match roster conversation_id "${member.conversationId}"`,
		};
	}
	const snapshotPath = member.inheritedPrefix
		? resolveRegularFileInside(targetGen.dir, "forks", `${member.name}.json`)
		: undefined;

	return {
		source: sourceLabel,
		file: transcriptFile,
		archived: {
			generation: targetGen.generation,
			dir: targetGen.dir,
			sessionId: targetGen.sessionId,
			memberName: member.name,
			role: member.role,
			addedBy: member.addedBy,
			autobio: member.autobio,
			inheritedPrefix: member.inheritedPrefix,
			...(member.profileName && member.profilePath
				? { profileName: member.profileName, profilePath: member.profilePath }
				: {}),
			conversationId: member.conversationId,
			...(member.forkPinEntryId ? { forkPinEntryId: member.forkPinEntryId } : {}),
			...(snapshotPath ? { snapshotPath } : {}),
		},
	};
}

/**
 * Resolves a cross-generation/cross-rollover fork source, acquires a fail-closed shared OS lease
 * (`LOCK_SH | LOCK_NB`) on the target generation directory (except the active session's own
 * already-archived `.` generation protected by the active session's held exclusive base lease),
 * re-verifies containment + roster ownership + transcript header ID under the lease, copies both
 * transcript and optional Option A prefix snapshot into a private `0o700` staging directory, and
 * releases the shared lease in `finally`.
 *
 * Callers MUST invoke `result.cleanup()` in a `finally` block once fork creation completes/fails.
 */
export function stageArchivedForkSource(
	spec: Exclude<ParsedCrossGenForkSpec, { kind: "invalid" }>,
	opts: DiscoverArchivedOptions & { currentGeneration?: number },
): StagedArchivedFork | { error: string } {
	const generations = discoverArchivedGenerations(opts);
	const picked = selectTargetGeneration(spec, generations, opts);
	if ("error" in picked) return picked;
	const { targetGen, sourceLabel } = picked;

	// Re-verify generation containment inside its verified base directory BEFORE taking the lease.
	let verifiedGenDir: string;
	try {
		const baseSt = lstatSync(targetGen.baseDir);
		if (baseSt.isSymbolicLink() || !baseSt.isDirectory()) {
			return { error: `${sourceLabel} archive base directory is unavailable or symlinked` };
		}
		const baseReal = realpathSync(targetGen.baseDir);
		verifiedGenDir = resolveGenerationDirInsideBase(baseReal, targetGen.rel);
		if (verifiedGenDir !== targetGen.dir) {
			return { error: `${sourceLabel} generation directory moved or was replaced` };
		}
	} catch (err) {
		return { error: `${sourceLabel} archive directory is invalid: ${(err as Error).message}` };
	}

	let sharedLease: SharedLease | undefined;
	if (targetGen.isCurrentSessionArchivedDot) {
		// Active session's own archived g1 (`.`): verify `current.json` still marks `.` archived
		// (active session already holds exclusive `baseLease` on `baseDir/owner.lock` and finished
		// `existing.shutdown()` on g1 before `rotate()` returned).
		try {
			const ptr = readCurrentPointer(targetGen.baseDir, opts.currentSid);
			if (!ptr || ptr.active === "." || !ptr.archived.some(r => r.rel === ".")) {
				return { error: `${sourceLabel} is no longer an archived generation` };
			}
		} catch (err) {
			return { error: `cannot verify archived generation ${sourceLabel}: ${(err as Error).message}` };
		}
	} else {
		const leased = acquireSharedLease(verifiedGenDir);
		if ("error" in leased) {
			if (leased.reason === "locked") {
				const who = leased.owner
					? ` (pid ${leased.owner.pid}, session ${leased.owner.session_id})`
					: "";
				return {
					error: `generation g${targetGen.generation} is currently in use by another live session${who}; finish or close it before forking from it`,
				};
			}
			if (leased.reason === "missing") {
				return {
					error: `generation g${targetGen.generation} cannot be forked safely: owner.lock is missing`,
				};
			}
			return { error: `generation g${targetGen.generation} cannot be forked safely: ${leased.error}` };
		}
		sharedLease = leased;
	}

	let stageDir: string | undefined;
	const removeStageDir = (): void => {
		if (!stageDir) return;
		const d = stageDir;
		stageDir = undefined;
		try {
			rmSync(d, { recursive: true, force: true });
		} catch {}
	};

	try {
		// Under the held shared lease, re-read members.json and re-verify every identity & containment invariant.
		const roster = readRosterReadOnly(verifiedGenDir);
		if (!roster || roster.id !== targetGen.sessionId) {
			return { error: `${sourceLabel} roster is missing or no longer belongs to session ${targetGen.sessionId}` };
		}
		const rawRec = roster.members[spec.memberName] as Partial<MemberRecord> | undefined;
		if (!rawRec || rawRec.role === "coordinator") {
			const names = Object.entries(roster.members)
				.filter(([, r]) => (r as Partial<MemberRecord> | undefined)?.role !== "coordinator")
				.map(([n]) => n)
				.join(", ") || "none";
			return { error: `unknown member ${spec.memberName} in generation g${targetGen.generation} (members: ${names})` };
		}
		const role = memberRole(rawRec.role);
		const addedBy = typeof rawRec.added_by === "string" ? rawRec.added_by : "coordinator";
		const autobio = rawRec.autobio === true;
		const inheritedPrefix = rawRec.inherited_prefix === true;
		const hasOwnedProfile =
			autobio &&
			!inheritedPrefix &&
			typeof rawRec.profile_name === "string" &&
			rawRec.profile_name.trim().length > 0 &&
			typeof rawRec.profile_path === "string" &&
			rawRec.profile_path.trim().length > 0;
		const profileName = hasOwnedProfile ? rawRec.profile_name!.trim() : undefined;
		const profilePath = hasOwnedProfile ? rawRec.profile_path!.trim() : undefined;
		const conversationId = typeof rawRec.conversation_id === "string" ? rawRec.conversation_id : "";
		const forkPinEntryId =
			typeof rawRec.fork_pin_entry_id === "string" && rawRec.fork_pin_entry_id.trim().length > 0
				? rawRec.fork_pin_entry_id.trim()
				: undefined;
		const sessionFileName = typeof rawRec.session_file === "string" ? basename(rawRec.session_file) : "";
		const canonicalTranscript = sessionFileName
			? resolveRegularFileInside(verifiedGenDir, "sessions", sessionFileName)
			: undefined;
		if (!canonicalTranscript) {
			return { error: `${sourceLabel} has no saved transcript` };
		}
		if (!conversationId) {
			return { error: `${sourceLabel} has no recorded conversation_id in members.json` };
		}
		const srcHeader = readBoundedSessionHeaderMeta(canonicalTranscript);
		if (!srcHeader || srcHeader.id !== conversationId) {
			return {
				error: `${sourceLabel} transcript header id "${srcHeader?.id ?? "invalid"}" does not match roster conversation_id "${conversationId}"`,
			};
		}

		const canonicalSnapshot = inheritedPrefix
			? resolveRegularFileInside(verifiedGenDir, "forks", `${spec.memberName}.json`)
			: undefined;

		// Atomically capture both transcript and optional snapshot while holding the shared lease.
		stageDir = mkdtempSync(join(tmpdir(), "omp-swarm-fork-stage-"));
		chmodSync(stageDir, 0o700);
		const stagedFile = join(stageDir, sessionFileName);
		copyFileSync(canonicalTranscript, stagedFile);
		chmodSync(stagedFile, 0o600);
		const stagedHeader = readBoundedSessionHeaderMeta(stagedFile);
		if (!stagedHeader || stagedHeader.id !== conversationId) {
			removeStageDir();
			return { error: `${sourceLabel} staged transcript verification failed` };
		}

		let stagedSnapshotPath: string | undefined;
		if (canonicalSnapshot) {
			stagedSnapshotPath = join(stageDir, `${spec.memberName}.json`);
			copyFileSync(canonicalSnapshot, stagedSnapshotPath);
			chmodSync(stagedSnapshotPath, 0o600);
		}

		return {
			source: sourceLabel,
			file: stagedFile,
			stagedFile,
			canonicalFile: canonicalTranscript,
			...(stagedSnapshotPath ? { stagedSnapshotPath } : {}),
			cleanup: removeStageDir,
			archived: {
				generation: targetGen.generation,
				dir: verifiedGenDir,
				sessionId: targetGen.sessionId,
				memberName: spec.memberName,
				role,
				addedBy,
				autobio,
				inheritedPrefix,
				...(profileName && profilePath ? { profileName, profilePath } : {}),
				conversationId,
				...(forkPinEntryId ? { forkPinEntryId } : {}),
				...(stagedSnapshotPath ? { snapshotPath: stagedSnapshotPath } : {}),
			},
		};
	} catch (err) {
		removeStageDir();
		return { error: `cannot stage archived fork ${sourceLabel}: ${(err as Error).message}` };
	} finally {
		sharedLease?.release();
	}
}
