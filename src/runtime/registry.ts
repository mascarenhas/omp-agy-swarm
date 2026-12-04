// Process-global map: coordinator session id → SwarmRuntime (one runtime per sid, §3.1).

import { rmSync } from "node:fs";
import { join } from "node:path";
import { LeaseError } from "../board/lock.ts";
import { commitCurrentPointer, CorruptBoardError, hasRoster, peekActiveSwarmDir, prepareRotationDir, resolveSwarmDir } from "../board/store.ts";
import type { AbandonedItem } from "../board/types.ts";
import { completionCurrent, completionLabel, liveTaskWork, liveWorkReason, owed } from "./gate.ts";
import type { CoordinatorPort } from "./ports.ts";
import { type RuntimeDeps, SwarmRuntime } from "./runtime.ts";

export interface ArchivedSwarmView {
	generation: number;
	swarm_dir: string;
	title: string;
	head: number;
	completion: string;
}

export interface RotateOutcome {
	rt: SwarmRuntime;
	generation: number;
	swarm_dir: string;
	title: string;
	archived: ArchivedSwarmView | null;
	abandoned?: AbandonedItem[];
}

export class SwarmRegistry {
	readonly #runtimes = new Map<string, SwarmRuntime>();
	/** Why a session's swarm could not attach (lease held elsewhere, corrupt board). */
	readonly #refusals = new Map<string, string>();
	readonly #createdListeners = new Set<(rt: SwarmRuntime) => void>();
	readonly #droppedListeners = new Set<(rt: SwarmRuntime) => void>();
	readonly #rotating = new Set<string>();

	get(sid: string): SwarmRuntime | undefined {
		return this.#runtimes.get(sid);
	}

	/** Every live runtime (session switch and shutdown stop the ones that are not current). */
	all(): SwarmRuntime[] {
		return [...this.#runtimes.values()];
	}

	refusal(sid: string): string | undefined {
		return this.#refusals.get(sid);
	}

	onCreated(cb: (rt: SwarmRuntime) => void): () => void {
		this.#createdListeners.add(cb);
		return () => this.#createdListeners.delete(cb);
	}

	onDropped(cb: (rt: SwarmRuntime) => void): () => void {
		this.#droppedListeners.add(cb);
		return () => this.#droppedListeners.delete(cb);
	}

	#open(
		binding: CoordinatorPort,
		deps: RuntimeDeps,
		dir: string,
		ephemeral: boolean,
		generation: number,
		baseDir: string,
		openOpts?: { skipBaseLease?: boolean; register?: boolean },
	): SwarmRuntime | { error: string } {
		try {
			const rt = SwarmRuntime.open(binding, deps, dir, ephemeral, generation, baseDir, openOpts);
			if (openOpts?.register !== false) {
				this.#runtimes.set(binding.sessionId, rt);
				this.#refusals.delete(binding.sessionId);
				if (ephemeral) deps.log(`omp-agy-swarm: swarm directory ${dir}`);
				for (const cb of this.#createdListeners) cb(rt);
			}
			return rt;
		} catch (err) {
			const msg = err instanceof LeaseError || err instanceof CorruptBoardError ? err.message : `cannot open the swarm: ${(err as Error).message}`;
			this.#refusals.set(binding.sessionId, msg);
			return { error: msg };
		}
	}

	/** At session_start: attach only when the session's active swarm directory already holds a roster. */
	attach(binding: CoordinatorPort, deps: RuntimeDeps): SwarmRuntime | undefined {
		const sid = binding.sessionId;
		const existing = this.#runtimes.get(sid);
		if (existing) {
			existing.rebind(binding);
			return existing;
		}
		const envDir = deps.env.dir;
		const artifacts = binding.artifactsDir();
		const baseCandidate = envDir ?? (artifacts ? join(artifacts, "swarm") : undefined);
		if (!baseCandidate) return undefined;
		let active: { dir: string; generation: number };
		try {
			active = peekActiveSwarmDir(baseCandidate, sid);
		} catch (err) {
			const msg = err instanceof LeaseError || err instanceof CorruptBoardError ? err.message : `cannot open the swarm: ${(err as Error).message}`;
			this.#refusals.set(sid, msg);
			return undefined;
		}
		if (!hasRoster(active.dir)) return undefined;
		let choice: ReturnType<typeof resolveSwarmDir>;
		try {
			choice = resolveSwarmDir(envDir, artifacts, sid);
		} catch (err) {
			const msg = err instanceof LeaseError || err instanceof CorruptBoardError ? err.message : `cannot open the swarm: ${(err as Error).message}`;
			this.#refusals.set(sid, msg);
			return undefined;
		}
		const r = this.#open(binding, deps, choice.dir, false, choice.generation, choice.baseDir ?? choice.dir);
		return "error" in r ? undefined : r;
	}
	/** Lazily creates the session's swarm (first add, title, channel create). */
	ensure(binding: CoordinatorPort, deps: RuntimeDeps): SwarmRuntime | { error: string } {
		const existing = this.#runtimes.get(binding.sessionId);
		if (existing) return existing;
		let choice: ReturnType<typeof resolveSwarmDir>;
		try {
			choice = resolveSwarmDir(deps.env.dir, binding.artifactsDir(), binding.sessionId);
		} catch (err) {
			const msg = err instanceof LeaseError || err instanceof CorruptBoardError ? err.message : `cannot create the swarm directory: ${(err as Error).message}`;
			this.#refusals.set(binding.sessionId, msg);
			return { error: msg };
		}
		return this.#open(binding, deps, choice.dir, choice.ephemeral, choice.generation, choice.baseDir ?? choice.dir);
	}
	/** Archives the current swarm in place (leaving logs, transcripts, and worktrees untouched) and opens a fresh one. */
	async rotate(
		binding: CoordinatorPort,
		deps: RuntimeDeps,
		opts: { title?: string; abandon: boolean },
	): Promise<RotateOutcome | { error: string }> {
		const sid = binding.sessionId;
		if (this.#rotating.has(sid)) return { error: "a new swarm is already being started" };
		this.#rotating.add(sid);
		try {
			const existing = this.#runtimes.get(sid);
			if (!existing) {
				const created = this.ensure(binding, deps);
				if ("error" in created) return created;
				if (opts.title) created.setTitle(opts.title);
				return {
					rt: created,
					generation: created.generation,
					swarm_dir: created.dir,
					title: created.title,
					archived: null,
				};
			}
			if (existing.finishing) return { error: "finish is in progress" };
			if (existing.closing) return { error: "the swarm is shutting down" };
			const live = liveTaskWork(existing);
			const busyOps = [...existing.members.values()].filter(m => m.role !== "coordinator" && !m.killed && !!m.op && !live.includes(m));
			const o = owed(existing);
			if (!opts.abandon && (live.length || busyOps.length || o.posts.length || o.notices)) {
				const parts: string[] = [];
				if (live.length) parts.push(live.map(m => liveWorkReason(m, true)).join(" "));
				if (busyOps.length) parts.push(busyOps.map(m => `${m.name} is ${m.op?.kind ?? "busy"}.`).join(" "));
				if (o.posts.length || o.notices) {
					const unread = [o.posts.length ? `posts ${o.posts.map(s => `#${s}`).join(", ")}` : "", o.notices ? `${o.notices} notices` : ""].filter(Boolean);
					parts.push(`Read unread ${unread.join(" and ")} first.`);
				}
				parts.push("Finish or resolve active work first, or pass abandon:true to stop running workers and archive this swarm.");
				return { error: `Cannot start a new swarm: ${parts.join(" ")}` };
			}
			let abandoned: AbandonedItem[] | undefined;
			if (opts.abandon && (live.length || busyOps.length || o.posts.length || o.notices || !completionCurrent(existing))) {
				const fin = await existing.finish("archived to start a new swarm", true);
				if ("error" in fin) return fin;
				if (fin.abandoned.length) abandoned = fin.abandoned;
			}
			const archived: ArchivedSwarmView = {
				generation: existing.generation,
				swarm_dir: existing.dir,
				title: existing.title,
				head: existing.board.head,
				completion: completionLabel(existing),
			};
			const carriedSwitch = existing.coordinatorSwitch;
			const prevGen = existing.generation;
			const wasEphemeral = existing.ephemeral;
			const envDir = deps.env.dir;
			const artifacts = binding.artifactsDir();
			const baseDir = wasEphemeral ? undefined : (envDir ?? (artifacts ? join(artifacts, "swarm") : undefined));
			if (!baseDir) {
				// Ephemeral swarm: shut down old ephemeral runtime and open a fresh mkdtemp directory.
				await this.drop(sid);
				if (carriedSwitch && !binding.pendingSelfSwitch) binding.pendingSelfSwitch = carriedSwitch;
				const choice = resolveSwarmDir(undefined, null, sid);
				const opened = this.#open(binding, deps, choice.dir, true, prevGen + 1, choice.dir);
				if ("error" in opened) return opened;
				if (opts.title) opened.setTitle(opts.title);
				return { rt: opened, generation: opened.generation, swarm_dir: opened.dir, title: opened.title, archived, abandoned };
			}
			// Persisted swarm: hold existing base lease across initialization of the next generation,
			// flush initial members.json so the new generation is immediately recoverable, atomically
			// publish current.json, transfer the base lease with zero gap, and only then shut down old.
			let prepared: ReturnType<typeof prepareRotationDir>;
			try {
				prepared = prepareRotationDir(baseDir, sid, {
					generation: prevGen,
					title: archived.title,
					head: archived.head,
				});
			} catch (err) {
				const msg = err instanceof LeaseError || err instanceof CorruptBoardError ? err.message : `cannot rotate swarm directory: ${(err as Error).message}`;
				this.#refusals.set(sid, msg);
				return { error: msg };
			}
			const next = this.#open(binding, deps, prepared.dir, false, prepared.generation, prepared.baseReal, {
				skipBaseLease: true,
				register: false,
			});
			if ("error" in next) {
				try {
					rmSync(prepared.dir, { recursive: true, force: true });
				} catch {}
				return next;
			}
			try {
				if (opts.title) next.setTitle(opts.title);
				next.flushStructuralStrict();
				commitCurrentPointer(prepared);
			} catch (err) {
				await next.shutdown().catch(() => {});
				try {
					rmSync(prepared.dir, { recursive: true, force: true });
				} catch {}
				const msg = err instanceof LeaseError || err instanceof CorruptBoardError ? err.message : `cannot publish rotated swarm: ${(err as Error).message}`;
				this.#refusals.set(sid, msg);
				return { error: msg };
			}
			// Zero-gap base lease transfer: baseDir/owner.lock stays locked continuously through old shutdown.
			next.store.adoptBaseLease(existing.store.detachBaseLease());
			if (carriedSwitch && !next.coordinatorSwitch) next.coordinatorSwitch = carriedSwitch;
			this.#runtimes.set(sid, next);
			this.#refusals.delete(sid);
			for (const cb of this.#droppedListeners) cb(existing);
			await existing.shutdown();
			for (const cb of this.#createdListeners) cb(next);
			return {
				rt: next,
				generation: next.generation,
				swarm_dir: next.dir,
				title: next.title,
				archived,
				abandoned,
			};
		} finally {
			this.#rotating.delete(sid);
		}
	}

	async drop(sid: string): Promise<void> {
		const rt = this.#runtimes.get(sid);
		if (!rt) return;
		this.#runtimes.delete(sid);
		for (const cb of this.#droppedListeners) cb(rt);
		await rt.shutdown();
	}
}

export const registry = new SwarmRegistry();
