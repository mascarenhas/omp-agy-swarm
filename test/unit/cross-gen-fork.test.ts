import { afterEach, describe, expect, test } from "bun:test";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import {
	discoverArchivedGenerations,
	highestAncestorGeneration,
	parseCrossGenForkSpec,
	readBoundedSessionHeaderMeta,
	readParentSessionLineage,
	resolveArchivedForkSource,
	stageArchivedForkSource,
} from "../../src/board/archive.ts";
import { acquireLease, acquireSharedLease, isLeaseHeld } from "../../src/board/lock.ts";
import { prepareInitialGenerationDir, readCurrentPointer } from "../../src/board/store.ts";
import { readEnv } from "../../src/env.ts";
import {
	appendColdPrefixFence,
	type ForkPrefixSnapshot,
	isColdForkSnapshotBoundToTranscript,
	rewriteForkHeaderParentSession,
} from "../../src/runtime/omp-adapter.ts";
import { SwarmRegistry } from "../../src/runtime/registry.ts";
import type { RuntimeDeps } from "../../src/runtime/runtime.ts";
import { defaultGit } from "../../src/runtime/workspace.ts";
import { makeMemberTools } from "../../src/tools/member-tools.ts";
import { type OpsContext, swarmOp } from "../../src/tools/ops.ts";
import { buildSchemas, type Zod } from "../../src/tools/schemas.ts";
import { FakeBinding, fakeCaps, REPO } from "../helpers/harness.ts";
import { ScriptedFactory } from "../helpers/scripted-session.ts";

const tempDirs: string[] = [];
function makeTmpDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "omp-swarm-crossgen-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

function writeSessionHeader(filePath: string, id: string, cwd: string, parentSession?: string): void {
	const header = {
		type: "session",
		version: 3,
		id,
		timestamp: "2026-12-06T00:00:00.000Z",
		cwd,
		...(parentSession ? { parentSession } : {}),
	};
	writeFileSync(filePath, `${JSON.stringify(header)}\n`, "utf8");
}

function makeDeps(factory: ScriptedFactory, dirOverride?: string): RuntimeDeps {
	const schemas = buildSchemas(zod as unknown as Zod);
	const env = { ...readEnv({}), dir: dirOverride };
	return {
		makeFactory: () => factory,
		caps: fakeCaps,
		makeMemberTools: (rt, m, gen) => makeMemberTools(rt, m, gen, { schemas, caps: fakeCaps, binding: () => rt.binding }),
		packageDir: REPO,
		defaultsDir: join(REPO, ".tmp-defaults"),
		env,
		git: defaultGit,
		log: () => {},
	};
}

class PersistedBinding extends FakeBinding {
	readonly #artifactsDir: string | null;
	constructor(sid: string, cwd: string, sessionFile: string | undefined, artifactsDir: string | null) {
		super(sid, "tui", cwd);
		this.file = sessionFile;
		this.#artifactsDir = artifactsDir;
		this.autobio = true;
		this.autobioIsActive = true;
	}
	override artifactsDir(): string | null {
		return this.#artifactsDir;
	}
}

function makeOps(registry: SwarmRegistry, binding: PersistedBinding, deps: RuntimeDeps, workerName?: string): OpsContext {
	const rt = registry.get(binding.sessionId) ?? null;
	const caller = workerName ? (rt?.members.get(workerName) ?? null) : (rt?.coordinator ?? null);
	return {
		rt,
		caller,
		ensure: () => registry.ensure(binding, deps),
		rotate: opts => registry.rotate(binding, deps, opts),
		env: deps.env,
		binding,
		caps: fakeCaps,
		toolCallId: `tc-${Math.random().toString(36).slice(2, 8)}`,
		signal: undefined,
		batch: undefined,
		isWorker: !!workerName,
	};
}

function seedWorkerTranscript(dir: string, sessionFile: string, conversationId: string, cwd: string): string {
	mkdirSync(join(dir, "sessions"), { recursive: true });
	const fullPath = join(dir, "sessions", sessionFile);
	writeSessionHeader(fullPath, conversationId, cwd);
	return fullPath;
}

describe("cross-generation & cross-rollover forking (v0.4.2)", () => {
	test("parseCrossGenForkSpec parses prev/<name>, g<N>/<name>, and <sid>:g<N>/<name> and rejects invalid forms", () => {
		expect(parseCrossGenForkSpec("alpha")).toBeNull();
		expect(parseCrossGenForkSpec("coordinator")).toBeNull();
		expect(parseCrossGenForkSpec("prev/lead-eng")).toEqual({ kind: "prev", memberName: "lead-eng" });
		expect(parseCrossGenForkSpec("g1/alpha")).toEqual({ kind: "gen", generation: 1, memberName: "alpha" });
		expect(parseCrossGenForkSpec("g42/w2_emit")).toEqual({ kind: "gen", generation: 42, memberName: "w2_emit" });
		expect(parseCrossGenForkSpec("01a23f80:g2/lead")).toEqual({
			kind: "session_gen",
			sessionPrefix: "01a23f80",
			generation: 2,
			memberName: "lead",
		});
		expect(parseCrossGenForkSpec("prev/")?.kind).toBe("invalid");
		expect(parseCrossGenForkSpec("g0/alpha")?.kind).toBe("invalid");
		expect(parseCrossGenForkSpec("g-2/alpha")?.kind).toBe("invalid");
		expect(parseCrossGenForkSpec("a/b/c")?.kind).toBe("invalid");
		expect(parseCrossGenForkSpec("prev/BAD")?.kind).toBe("invalid");
		expect(parseCrossGenForkSpec(":g2/alpha")?.kind).toBe("invalid");
	});

	test("same-session rotations (g1 -> g2 -> g3): status lists archived generations, prev/ & g1/ fork stage frozen copies, worker fork denied", async () => {
		const root = makeTmpDir();
		const s1File = join(root, "2026-12-06T00-00-00-000Z_sid-1.jsonl");
		const s1Arts = s1File.slice(0, -".jsonl".length);
		writeSessionHeader(s1File, "sid-1", root);
		mkdirSync(s1Arts, { recursive: true });

		const factory = new ScriptedFactory();
		const registry = new SwarmRegistry();
		const binding = new PersistedBinding("sid-1", root, s1File, s1Arts);
		const deps = makeDeps(factory);

		try {
			const add1 = await swarmOp(makeOps(registry, binding, deps), {
				action: "add",
				name: "alpha",
				brief: "Gen 1 specialist",
				fork: "coordinator",
				autobio: true,
			});
			expect(add1.isError).toBeUndefined();
			const rt1 = registry.get("sid-1")!;
			expect(rt1.generation).toBe(1);
			const alpha1 = rt1.members.get("alpha")!;
			alpha1.inheritedPrefix = true;
			alpha1.forkPinEntryId = "pin-alpha-1";
			const alpha1Path = seedWorkerTranscript(rt1.dir, alpha1.sessionFile!, alpha1.conversationId!, root);
			mkdirSync(join(rt1.dir, "forks"), { recursive: true });
			writeFileSync(join(rt1.dir, "forks", "alpha.json"), '{"version":1,"forkPinEntryId":"pin-alpha-1"}\n', "utf8");
			rt1.flushStructuralStrict();

			// Rotate g1 -> g2.
			const rot2 = await swarmOp(makeOps(registry, binding, deps), { action: "new", title: "Gen 2", abandon: true });
			expect(rot2.isError).toBeUndefined();
			expect(rot2.details.generation).toBe(2);

			const add2 = await swarmOp(makeOps(registry, binding, deps), {
				action: "add",
				name: "beta",
				brief: "Gen 2 specialist",
				autobio: true,
			});
			expect(add2.isError).toBeUndefined();
			const rt2 = registry.get("sid-1")!;
			const beta2 = rt2.members.get("beta")!;
			const beta2Path = seedWorkerTranscript(rt2.dir, beta2.sessionFile!, beta2.conversationId!, root);
			rt2.flushStructuralStrict();

			// Rotate g2 -> g3.
			const rot3 = await swarmOp(makeOps(registry, binding, deps), { action: "new", title: "Gen 3", abandon: true });
			expect(rot3.isError).toBeUndefined();
			expect(rot3.details.generation).toBe(3);

			// Coordinator status lists g2 then g1 (newest first), BOTH unlocked & forkable with session_id + selector.
			const stCoord = await swarmOp(makeOps(registry, binding, deps), { action: "status" });
			const archivedGens = stCoord.details.archived_generations as Array<{
				generation: number;
				session_id: string;
				selector: string;
				source: string;
				locked?: boolean;
				members: Array<{ name: string; autobio?: boolean; forkable: boolean }>;
			}>;
			expect(archivedGens.map(g => g.generation)).toEqual([2, 1]);
			expect(archivedGens.map(g => g.selector)).toEqual(["g2", "g1"]);
			expect(archivedGens.every(g => g.locked === undefined && g.source === "current_session" && g.session_id === "sid-1")).toBe(true);
			expect(archivedGens[0]!.members[0]).toMatchObject({ name: "beta", autobio: true, forkable: true });
			expect(archivedGens[1]!.members[0]).toMatchObject({ name: "alpha", autobio: true, forkable: true });

			// Fork prev/beta (g2) and g1/alpha (reusing name "alpha"!) into g3.
			const forkPrev = await swarmOp(makeOps(registry, binding, deps), {
				action: "add",
				name: "beta",
				brief: "Continue beta in g3",
				fork: "prev/beta",
				autobio: true,
			});
			expect(forkPrev.isError).toBeUndefined();
			const lastBetaOpts = factory.created.at(-1)!;
			expect(lastBetaOpts.mode.kind).toBe("fork");
			if (lastBetaOpts.mode.kind === "fork") {
				expect(lastBetaOpts.mode.canonicalSourceFile).toBe(realpathSync(beta2Path));
				expect(lastBetaOpts.mode.expectedSourceConversationId).toBe(beta2.conversationId);
				// Staging dir MUST have been cleaned up after addOp completed!
				expect(existsSync(lastBetaOpts.mode.sourceFile)).toBe(false);
			}
			expect(lastBetaOpts.autobio?.inheritedPrefix).toBe(true);
			expect(lastBetaOpts.autobio?.forkSource).toBe("g2/beta");
			expect(lastBetaOpts.autobio?.forkSourceMemberName).toBe("beta");
			expect(lastBetaOpts.autobio?.forkSourceAgentId).toBeUndefined();

			const forkG1 = await swarmOp(makeOps(registry, binding, deps), {
				action: "add",
				name: "alpha",
				brief: "Continue alpha from g1 in g3",
				fork: "g1/alpha",
				autobio: true,
			});
			expect(forkG1.isError).toBeUndefined();
			const lastAlphaOpts = factory.created.at(-1)!;
			expect(lastAlphaOpts.mode.kind).toBe("fork");
			if (lastAlphaOpts.mode.kind === "fork") {
				expect(lastAlphaOpts.mode.canonicalSourceFile).toBe(realpathSync(alpha1Path));
				expect(lastAlphaOpts.mode.expectedSourceConversationId).toBe(alpha1.conversationId);
				expect(existsSync(lastAlphaOpts.mode.sourceFile)).toBe(false);
			}
			expect(lastAlphaOpts.autobio?.inheritedPrefix).toBe(true);
			expect(lastAlphaOpts.autobio?.forkSource).toBe("g1/alpha");
			expect(lastAlphaOpts.autobio?.forkSourcePinEntryId).toBe("pin-alpha-1");
			expect(lastAlphaOpts.autobio?.forkSourceSnapshotPath).toBeTruthy();
			expect(existsSync(lastAlphaOpts.autobio!.forkSourceSnapshotPath!)).toBe(false);

			// Active generation g3/alpha gives clear redirect error.
			const activeErr = await swarmOp(makeOps(registry, binding, deps), {
				action: "add",
				name: "gamma",
				brief: "bad",
				fork: "g3/alpha",
			});
			expect(activeErr.isError).toBe(true);
			expect(activeErr.details.error).toContain('pass fork:"alpha" directly');

			// Worker status omits archived_generations and worker cross-gen fork is refused.
			const stWorker = await swarmOp(makeOps(registry, binding, deps, "alpha"), { action: "status" });
			expect(stWorker.details.archived_generations).toBeUndefined();
			const workerFork = await swarmOp(makeOps(registry, binding, deps, "alpha"), {
				action: "add",
				name: "helper",
				brief: "nope",
				fork: "prev/beta",
			});
			expect(workerFork.isError).toBe(true);
			expect(workerFork.details.error).toContain("only the coordinator");
		} finally {
			await registry.drop("sid-1");
		}
	});

	test("native /fork artifact copy (both g1 parent and rotated g2 parent) isolates child swarm without mutating parent, while explicit OMP_SWARM_DIR stays refused", async () => {
		for (const rotated of [false, true]) {
			const root = makeTmpDir();
			const pFile = join(root, `2026-12-06T00-00-00-000Z_parent-${rotated ? "rot" : "g1"}.jsonl`);
			const pArts = pFile.slice(0, -".jsonl".length);
			const pSid = `parent-${rotated ? "rot" : "g1"}`;
			writeSessionHeader(pFile, pSid, root);
			mkdirSync(pArts, { recursive: true });

			const factoryP = new ScriptedFactory();
			const regP = new SwarmRegistry();
			const bindP = new PersistedBinding(pSid, root, pFile, pArts);
			const depsP = makeDeps(factoryP);

			let parentActiveDir = "";
			let leadTranscript = "";
			try {
				await swarmOp(makeOps(regP, bindP, depsP), { action: "add", name: "init1", brief: "g1" });
				const rtG1 = regP.get(pSid)!;
				const init1 = rtG1.members.get("init1")!;
				seedWorkerTranscript(rtG1.dir, init1.sessionFile!, init1.conversationId!, root);
				rtG1.flushStructuralStrict();
				if (rotated) {
					await swarmOp(makeOps(regP, bindP, depsP), { action: "new", title: "Parent Gen 2", abandon: true });
					await swarmOp(makeOps(regP, bindP, depsP), {
						action: "add",
						name: "lead",
						brief: "parent g2 lead",
						autobio: true,
					});
					const rtG2 = regP.get(pSid)!;
					parentActiveDir = rtG2.dir;
					const lead = rtG2.members.get("lead")!;
					leadTranscript = seedWorkerTranscript(rtG2.dir, lead.sessionFile!, lead.conversationId!, root);
					rtG2.flushStructuralStrict();
				} else {
					parentActiveDir = rtG1.dir;
					leadTranscript = join(rtG1.dir, "sessions", init1.sessionFile!);
				}
			} finally {
				await regP.drop(pSid);
			}

			// Simulate host agent-session.ts:14082 copySessionArtifacts(P, C): copies ENTIRE <P>/swarm/ into <C>/swarm/!
			const cSid = `child-${rotated ? "rot" : "g1"}`;
			const cFile = join(root, `2026-12-06T01-00-00-000Z_${cSid}.jsonl`);
			const cArts = cFile.slice(0, -".jsonl".length);
			writeSessionHeader(cFile, cSid, root, pSid); // Bare session ID, just like host /fork!
			cpSync(pArts, cArts, { recursive: true });

			const parentMembersBefore = readFileSync(join(parentActiveDir, "members.json"), "utf8");
			const factoryC = new ScriptedFactory();
			const regC = new SwarmRegistry();
			const bindC = new PersistedBinding(cSid, root, cFile, cArts);
			const depsC = makeDeps(factoryC);

			try {
				// 1. attach() right after /fork MUST succeed cleanly (undefined, ZERO refusal!).
				expect(regC.attach(bindC, depsC)).toBeUndefined();
				expect(regC.refusal(cSid)).toBeUndefined();

				// 2. status lists parent's real generations cleanly.
				const st = await swarmOp(makeOps(regC, bindC, depsC), { action: "status" });
				const archived = st.details.archived_generations as Array<{ generation: number; session_id: string }>;
				expect(archived.map(g => g.generation)).toEqual(rotated ? [2, 1] : [1]);
				expect(archived.every(g => g.session_id === pSid)).toBe(true);

				// 3. First add(fork:"prev/<member>") succeeds in private <C>/swarm/by-session/<cSid> at monotonic gen!
				const targetName = rotated ? "lead" : "init1";
				const added = await swarmOp(makeOps(regC, bindC, depsC), {
					action: "add",
					name: targetName,
					brief: "child continuation",
					fork: `prev/${targetName}`,
					autobio: rotated,
				});
				expect(added.isError).toBeUndefined();
				const rtC = regC.get(cSid)!;
				expect(rtC.generation).toBe(rotated ? 3 : 2);
				expect(rtC.baseDir).toBe(realpathSync(join(cArts, "swarm", "by-session", cSid)));
				const createdMode = factoryC.created.at(-1)!.mode;
				expect(createdMode.kind).toBe("fork");
				if (createdMode.kind === "fork") {
					expect(createdMode.canonicalSourceFile).toBe(realpathSync(leadTranscript));
				}

				// 4. Parent swarm dir was NEVER modified!
				expect(readFileSync(join(parentActiveDir, "members.json"), "utf8")).toBe(parentMembersBefore);

				// 5. Child rotation stays inside its isolated base dir, AND resume reattaches even if parent journal is deleted!
				const rotC = await swarmOp(makeOps(regC, bindC, depsC), { action: "new", title: "Child Next", abandon: true });
				expect(rotC.isError).toBeUndefined();
				expect(rotC.details.generation).toBe(rotated ? 4 : 3);
				await regC.drop(cSid);

				// Simulate parent GC after child already initialized its own private base: child still resumes!
				const regCResume = new SwarmRegistry();
				const reattached = regCResume.attach(bindC, depsC);
				expect(reattached?.generation).toBe(rotated ? 4 : 3);
				await regCResume.drop(cSid);

				// 6. Grandchild D sees child C's isolated generations AND parent P's generations!
				const dSid = `grandchild-${rotated ? "rot" : "g1"}`;
				const dFile = join(root, `2026-12-06T02-00-00-000Z_${dSid}.jsonl`);
				writeSessionHeader(dFile, dSid, root, cSid);
				const dGens = discoverArchivedGenerations({ sessionFile: dFile });
				expect(dGens.map(g => g.generation)).toEqual(rotated ? [4, 3, 2, 1] : [3, 2, 1]);

				// 7. Explicit OMP_SWARM_DIR pointing to parent's swarm MUST STILL fail closed with LeaseError!
				const explicitDeps = makeDeps(new ScriptedFactory(), join(pArts, "swarm"));
				const regExplicit = new SwarmRegistry();
				const explicitRes = regExplicit.ensure(bindC, explicitDeps);
				expect("error" in explicitRes).toBe(true);
				if ("error" in explicitRes) {
					expect(explicitRes.error).toContain(`holds the swarm of session ${pSid}`);
				}
			} finally {
				await regC.drop(cSid);
			}
		}
	});

	test("cross-rollover (S1 g1->g2 -> /autobio roll S2 -> monotonic g3->g4 + live lock refusal + symlink/ID parentSession safety)", async () => {
		const root = makeTmpDir();
		const bucketA = join(root, "bucket-a");
		const bucketB = join(root, "bucket-b");
		mkdirSync(bucketA, { recursive: true });
		mkdirSync(bucketB, { recursive: true });

		const s1File = join(bucketA, "2026-12-06T00-00-00-000Z_s1-id.jsonl");
		const s1Arts = s1File.slice(0, -".jsonl".length);
		writeSessionHeader(s1File, "s1-id", root);
		mkdirSync(s1Arts, { recursive: true });

		const factory1 = new ScriptedFactory();
		const reg1 = new SwarmRegistry();
		const bind1 = new PersistedBinding("s1-id", root, s1File, s1Arts);
		const deps1 = makeDeps(factory1);

		let g2Dir = "";
		let leadFile = "";
		let leadConvId = "";
		try {
			await swarmOp(makeOps(reg1, bind1, deps1), { action: "add", name: "scout1", brief: "g1 work" });
			const rt1g1 = reg1.get("s1-id")!;
			const scout1 = rt1g1.members.get("scout1")!;
			seedWorkerTranscript(rt1g1.dir, scout1.sessionFile!, scout1.conversationId!, root);
			rt1g1.flushStructuralStrict();

			await swarmOp(makeOps(reg1, bind1, deps1), { action: "new", title: "S1 Gen 2", abandon: true });
			await swarmOp(makeOps(reg1, bind1, deps1), {
				action: "add",
				name: "lead",
				brief: "S1 g2 lead",
				fork: "coordinator",
				autobio: true,
			});
			const rt1g2 = reg1.get("s1-id")!;
			g2Dir = rt1g2.dir;
			const lead = rt1g2.members.get("lead")!;
			lead.inheritedPrefix = true;
			lead.forkPinEntryId = "pin-lead-g2";
			leadFile = lead.sessionFile!;
			leadConvId = lead.conversationId!;
			seedWorkerTranscript(g2Dir, leadFile, leadConvId, root);
			mkdirSync(join(g2Dir, "forks"), { recursive: true });
			writeFileSync(join(g2Dir, "forks", "lead.json"), '{"version":1,"forkPinEntryId":"pin-lead-g2"}\n', "utf8");
			rt1g2.flushStructuralStrict();

			const s2File = join(bucketA, "2026-12-06T01-00-00-000Z_s2-id.jsonl");
			const s2Arts = s2File.slice(0, -".jsonl".length);
			writeSessionHeader(s2File, "s2-id", root, realpathSync(s1File));
			mkdirSync(s2Arts, { recursive: true });

			const factory2 = new ScriptedFactory();
			const reg2 = new SwarmRegistry();
			const bind2 = new PersistedBinding("s2-id", root, s2File, s2Arts);
			const deps2 = makeDeps(factory2);

			try {
				// While S1 is STILL LIVE holding g2's lease and baseLease, S2 sees g2 AND g1 locked and refuses prev/lead.
				expect(isLeaseHeld(g2Dir).held).toBe(true);
				const stWhileLocked = await swarmOp(makeOps(reg2, bind2, deps2), { action: "status" });
				const gensLocked = stWhileLocked.details.archived_generations as Array<{ generation: number; locked?: boolean }>;
				expect(gensLocked.map(g => g.generation)).toEqual([2, 1]);
				expect(gensLocked[0]!.locked).toBe(true);
				expect(gensLocked[1]!.locked).toBe(true);

				const refusedLocked = await swarmOp(makeOps(reg2, bind2, deps2), {
					action: "add",
					name: "lead",
					brief: "should fail while S1 g2 is locked",
					fork: "prev/lead",
					autobio: true,
				});
				expect(refusedLocked.isError).toBe(true);
				expect(refusedLocked.details.error).toContain("currently in use by another live session");

				// S1 closes (releasing leases).
				await reg1.drop("s1-id");
				expect(isLeaseHeld(g2Dir).held).toBe(false);
				expect(highestAncestorGeneration(s2File, join(s2Arts, "swarm"))).toBe(2);

				// First add in S2 forks prev/lead AND starts monotonically at generation 3 (`swarms/3`).
				const addS2 = await swarmOp(makeOps(reg2, bind2, deps2), {
					action: "add",
					name: "lead",
					brief: "Continue lead after rollover",
					fork: "prev/lead",
					autobio: true,
				});
				expect(addS2.isError).toBeUndefined();
				const rt2 = reg2.get("s2-id")!;
				expect(rt2.generation).toBe(3);
				expect(readCurrentPointer(join(s2Arts, "swarm"), "s2-id")?.generation).toBe(3);
				const forkedOpts = factory2.created.at(-1)!;
				expect(forkedOpts.mode.kind).toBe("fork");
				if (forkedOpts.mode.kind === "fork") {
					expect(forkedOpts.mode.canonicalSourceFile).toBe(realpathSync(join(g2Dir, "sessions", leadFile)));
					expect(forkedOpts.mode.expectedSourceConversationId).toBe(leadConvId);
				}
				expect(forkedOpts.autobio?.forkSource).toBe("g2/lead");
				expect(forkedOpts.autobio?.forkSourcePinEntryId).toBe("pin-lead-g2");

				// Rotating in S2 advances g3 -> g4 cleanly!
				const rotS2 = await swarmOp(makeOps(reg2, bind2, deps2), { action: "new", title: "S2 Gen 4", abandon: true });
				expect(rotS2.isError).toBeUndefined();
				expect(rotS2.details.generation).toBe(4);

				await reg2.drop("s2-id");
				const reg2Reload = new SwarmRegistry();
				const attached = reg2Reload.attach(bind2, deps2);
				expect(attached?.generation).toBe(4);
				await reg2Reload.drop("s2-id");

				// Session 3 forked from S2 in another bucket with BARE SESSION-ID parentSession ("s2-id"):
				const s3File = join(bucketB, "2026-12-06T02-00-00-000Z_s3-id.jsonl");
				writeSessionHeader(s3File, "s3-id", root, "s2-id");
				const lineage = readParentSessionLineage(s3File, { sessionsRoot: root });
				expect(lineage.map(a => a.sessionId)).toEqual(["s2-id", "s1-id"]);
				const s3Discovered = discoverArchivedGenerations({ sessionFile: s3File, sessionsRoot: root });
				expect(s3Discovered.map(g => g.generation)).toEqual([4, 3, 2, 1]);

				// Symlink transcript inside archived generation is rejected cleanly!
				const evilTarget = join(root, "secret.jsonl");
				writeSessionHeader(evilTarget, leadConvId, root);
				const symSessionPath = join(g2Dir, "sessions", leadFile);
				rmSync(symSessionPath);
				symlinkSync(evilTarget, symSessionPath);
				const symRes = resolveArchivedForkSource(
					{ kind: "gen", generation: 2, memberName: "lead" },
					{ sessionFile: s2File },
				);
				expect("error" in symRes && symRes.error).toContain("no saved transcript");
			} finally {
				await reg2.drop("s2-id");
			}
		} finally {
			await reg1.drop("s1-id");
		}
	});

	test("Finding 2: appendColdPrefixFence preserves v0.3.0 archiveChain & inheritedCompactionSummary, and rewriteForkHeaderParentSession writes canonical path preserving title slot", () => {
		const appended: Array<{ type: string; data: Record<string, unknown> }> = [];
		const archiveChain = [
			{
				sessionId: "s1-arch",
				sessionFile: "/tmp/s1-arch.jsonl",
				leafEntryId: "a2",
				spans: [{ startEntryId: "u1", endEntryId: "a2", startTurn: 1, endTurn: 2 }],
				rolledAt: 1700000000000,
			},
		];
		const inheritedCompactionSummary = {
			summary: "Preserved compaction summary.",
			tokensBefore: 12000,
			timestamp: 1700000000000,
			shortSummary: "Short.",
		};
		const lastRolloverNote = { text: "Keep going.", createdAt: 1700000000500, afterEntryId: "a3" };
		const fakeSm = {
			getBranch: () => [
				{
					type: "custom",
					customType: "omp-autobio:state",
					data: {
						version: 1,
						headEndEntryId: "a1",
						segments: [{ id: "L1-001", level: 1, startTurn: 1, endTurn: 2 }],
						nextSeq: 2,
						commitLeafEntryId: "a3",
						prefixCommitLeafEntryId: "a1",
						anchorFenceEntryId: "a1",
						lastSystemPromptDigest: "old-digest",
						lastHeadTokens: 1200,
						lastHeadModelKey: "mock/old",
						archiveChain,
						inheritedCompactionSummary,
						lastRolloverNote,
						prefixGeneration: 4,
						stats: { foldCount: 1, halvingCount: 0, lastFoldAt: 100, lastFoldTokensBefore: 5000, lastFoldTokensAfter: 500 },
					},
				},
			],
			getLeafId: () => "pin-99",
			appendCustomEntry: (type: string, data: Record<string, unknown>) => {
				appended.push({ type, data });
			},
		};
		appendColdPrefixFence(fakeSm as never);
		expect(appended).toHaveLength(1);
		const next = appended[0]!.data;
		expect(next.archiveChain).toEqual(archiveChain);
		expect(next.inheritedCompactionSummary).toEqual(inheritedCompactionSummary);
		expect(next.lastRolloverNote).toEqual(lastRolloverNote);
		expect(next.prefixGeneration).toBe(5);
		expect(next.prefixCommitLeafEntryId).toBe("pin-99");
		expect(next.anchorFenceEntryId).toBe("pin-99");
		expect(next.lastSystemPromptDigest).toBeNull();
		expect(next.lastHeadTokens).toBeNull();
		expect(next.lastHeadModelKey).toBeNull();

		// Streaming rewriteForkHeaderParentSession preserves leading title slot and >200KB multi-chunk body byte-for-byte.
		const dir = makeTmpDir();
		const forked = join(dir, "2026-12-06T01-00-00-000Z_child.jsonl");
		const canonicalParent = join(dir, "parent-canonical.jsonl");
		writeSessionHeader(canonicalParent, "parent-1", dir);
		const bigPayload = "X".repeat(70_000);
		const bodyLines = [
			JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: bigPayload } }),
			JSON.stringify({ type: "message", id: "m2", parentId: "m1", message: { role: "assistant", content: bigPayload } }),
			JSON.stringify({ type: "message", id: "m3", parentId: "m2", message: { role: "user", content: bigPayload } }),
		];
		writeFileSync(
			forked,
			`${JSON.stringify({ type: "title", title: "My Worker", source: "user" })}\n` +
				`${JSON.stringify({ type: "session", version: 3, id: "child-1", timestamp: "2026-12-06T01:00:00Z", cwd: dir, parentSession: "parent-1" })}\n` +
				`${bodyLines.join("\n")}\n`,
			"utf8",
		);
		rewriteForkHeaderParentSession(forked, realpathSync(canonicalParent));
		const meta = readBoundedSessionHeaderMeta(forked);
		expect(meta).toEqual({ id: "child-1", parentSession: realpathSync(canonicalParent) });
		const lines = readFileSync(forked, "utf8").trim().split("\n");
		expect(lines).toHaveLength(5);
		expect(JSON.parse(lines[0]!).type).toBe("title");
		expect(lines.slice(2)).toEqual(bodyLines);
		// Re-running when already canonical is a safe no-op!
		rewriteForkHeaderParentSession(forked, realpathSync(canonicalParent));
		expect(readFileSync(forked, "utf8").trim().split("\n").slice(2)).toEqual(bodyLines);
		// Invalid header throws and leaves no stray `.tmp` file behind.
		const badFile = join(dir, "bad.jsonl");
		writeFileSync(badFile, '{"type":"message","id":"m0"}\n', "utf8");
		expect(() => rewriteForkHeaderParentSession(badFile, realpathSync(canonicalParent))).toThrow(/no valid session header/);
	});

	test("Finding 3: acquireSharedLease NEVER creates missing owner.lock, blocks concurrent LOCK_EX, rejects symlink, and status marks missing lock non-forkable", async () => {
		const emptyDir = makeTmpDir();
		// Missing owner.lock MUST fail explicitly WITHOUT creating owner.lock!
		const missingSh = acquireSharedLease(emptyDir);
		expect("error" in missingSh).toBe(true);
		if ("error" in missingSh) expect(missingSh.reason).toBe("missing");
		expect(existsSync(join(emptyDir, "owner.lock"))).toBe(false);
		expect(isLeaseHeld(emptyDir)).toEqual({ held: false, owner: null, missingLock: true });

		// Once a real swarm created owner.lock (and released it), concurrent shared leases succeed and block LOCK_EX!
		const initLease = acquireLease(emptyDir, "init-sid");
		initLease.release();
		expect(existsSync(join(emptyDir, "owner.lock"))).toBe(true);
		const sh1 = acquireSharedLease(emptyDir);
		expect("error" in sh1).toBe(false);
		if ("error" in sh1) return;
		const sh2 = acquireSharedLease(emptyDir);
		expect("error" in sh2).toBe(false);
		expect(() => acquireLease(emptyDir, "writer-sid")).toThrow(/in use by another process/);
		sh1.release();
		if (!("error" in sh2)) sh2.release();
		// After both shared leases release, exclusive acquireLease succeeds and blocks acquireSharedLease.
		const ex = acquireLease(emptyDir, "writer-sid");
		ex.commitOwner();
		const blockedSh = acquireSharedLease(emptyDir);
		expect("error" in blockedSh).toBe(true);
		if ("error" in blockedSh) expect(blockedSh.reason).toBe("locked");
		ex.release();

		// Symlink owner.lock fails closed!
		const symDir = makeTmpDir();
		const target = join(symDir, "real.lock");
		writeFileSync(target, "", "utf8");
		symlinkSync(target, join(symDir, "owner.lock"));
		const symSh = acquireSharedLease(symDir);
		expect("error" in symSh).toBe(true);
		if ("error" in symSh) expect(symSh.reason).toBe("invalid");

		// Archived generation missing owner.lock: status reports forkable: false, and fork refuses WITHOUT creating owner.lock!
		const missRoot = makeTmpDir();
		const mpFile = join(missRoot, "2026-12-06T00-00-00-000Z_mp.jsonl");
		const mpArts = mpFile.slice(0, -".jsonl".length);
		writeSessionHeader(mpFile, "mp", missRoot);
		mkdirSync(mpArts, { recursive: true });
		const regMp = new SwarmRegistry();
		const bindMp = new PersistedBinding("mp", missRoot, mpFile, mpArts);
		const depsMp = makeDeps(new ScriptedFactory());
		let mpSwarmDir = "";
		try {
			await swarmOp(makeOps(regMp, bindMp, depsMp), { action: "add", name: "w0", brief: "work" });
			const rt = regMp.get("mp")!;
			mpSwarmDir = rt.dir;
			const w0 = rt.members.get("w0")!;
			seedWorkerTranscript(rt.dir, w0.sessionFile!, w0.conversationId!, missRoot);
			rt.flushStructuralStrict();
		} finally {
			await regMp.drop("mp");
		}
		rmSync(join(mpSwarmDir, "owner.lock"));
		const mcFile = join(missRoot, "2026-12-06T01-00-00-000Z_mc.jsonl");
		const mcArts = mcFile.slice(0, -".jsonl".length);
		writeSessionHeader(mcFile, "mc", missRoot, realpathSync(mpFile));
		mkdirSync(mcArts, { recursive: true });
		const regMc = new SwarmRegistry();
		const bindMc = new PersistedBinding("mc", missRoot, mcFile, mcArts);
		const depsMc = makeDeps(new ScriptedFactory());
		const stMiss = await swarmOp(makeOps(regMc, bindMc, depsMc), { action: "status" });
		const missGens = stMiss.details.archived_generations as Array<{ members: Array<{ name: string; forkable: boolean }> }>;
		expect(missGens[0]!.members[0]).toMatchObject({ name: "w0", forkable: false });
		const addMiss = await swarmOp(makeOps(regMc, bindMc, depsMc), {
			action: "add",
			name: "w0",
			brief: "should fail missing lock",
			fork: "prev/w0",
		});
		expect(addMiss.isError).toBe(true);
		expect(addMiss.details.error).toContain("owner.lock is missing");
		expect(existsSync(join(mpSwarmDir, "owner.lock"))).toBe(false);
		// stageArchivedForkSource produces frozen copies unaffected by subsequent source mutation/deletion.
		const root = makeTmpDir();
		const pFile = join(root, "2026-12-06T00-00-00-000Z_p-stage.jsonl");
		const pArts = pFile.slice(0, -".jsonl".length);
		writeSessionHeader(pFile, "p-stage", root);
		mkdirSync(pArts, { recursive: true });
		const reg = new SwarmRegistry();
		const bind = new PersistedBinding("p-stage", root, pFile, pArts);
		const deps = makeDeps(new ScriptedFactory());
		let srcTranscript = "";
		try {
			await swarmOp(makeOps(reg, bind, deps), { action: "add", name: "w1", brief: "stage me", fork: "coordinator", autobio: true });
			const rt = reg.get("p-stage")!;
			const w1 = rt.members.get("w1")!;
			w1.inheritedPrefix = true;
			srcTranscript = seedWorkerTranscript(rt.dir, w1.sessionFile!, w1.conversationId!, root);
			mkdirSync(join(rt.dir, "forks"), { recursive: true });
			writeFileSync(join(rt.dir, "forks", "w1.json"), '{"version":1,"marker":"FROZEN-SNAP"}\n', "utf8");
			rt.flushStructuralStrict();
		} finally {
			await reg.drop("p-stage");
		}
		const cFile = join(root, "2026-12-06T01-00-00-000Z_c-stage.jsonl");
		writeSessionHeader(cFile, "c-stage", root, realpathSync(pFile));
		const staged = stageArchivedForkSource({ kind: "prev", memberName: "w1" }, { sessionFile: cFile });
		expect("error" in staged).toBe(false);
		if ("error" in staged) return;
		try {
			// Delete original source after staging: staged copy stays intact!
			rmSync(srcTranscript);
			expect(existsSync(staged.stagedFile)).toBe(true);
			expect(readFileSync(staged.stagedSnapshotPath!, "utf8")).toContain("FROZEN-SNAP");
		} finally {
			staged.cleanup();
		}
		expect(existsSync(staged.stagedFile)).toBe(false);
	});

	test("Finding 4: throwing onCreated listener never deletes committed generation, and stale current.json.*.tmp residue retries cleanly under lease", async () => {
		const root = makeTmpDir();
		const pFile = join(root, "2026-12-06T00-00-00-000Z_p4.jsonl");
		const pArts = pFile.slice(0, -".jsonl".length);
		writeSessionHeader(pFile, "p4", root);
		mkdirSync(pArts, { recursive: true });
		const regP = new SwarmRegistry();
		const bindP = new PersistedBinding("p4", root, pFile, pArts);
		const depsP = makeDeps(new ScriptedFactory());
		try {
			await swarmOp(makeOps(regP, bindP, depsP), { action: "add", name: "a1", brief: "g1" });
		} finally {
			await regP.drop("p4");
		}

		// Simulate crash residue current.json.12345.1.tmp inside child's swarm base before first rename!
		const cFile = join(root, "2026-12-06T01-00-00-000Z_c4.jsonl");
		const cArts = cFile.slice(0, -".jsonl".length);
		writeSessionHeader(cFile, "c4", root, realpathSync(pFile));
		const cSwarmBase = join(cArts, "swarm");
		mkdirSync(cSwarmBase, { recursive: true });
		const staleTmp = join(cSwarmBase, "current.json.12345.1.tmp");
		writeFileSync(staleTmp, "{partial", "utf8");

		// Arbitrary foreign files are STILL rejected by prepareInitialGenerationDir!
		const foreignDir = makeTmpDir();
		writeFileSync(join(foreignDir, "user-notes.txt"), "keep me", "utf8");
		expect(() => prepareInitialGenerationDir(realpathSync(foreignDir), "c4", 2)).toThrow(/not empty/);

		// Throwing onCreated listener MUST NOT roll back or delete the committed generation!
		const regC = new SwarmRegistry();
		let secondListenerCalled = false;
		regC.onCreated(() => {
			throw new Error("UI listener boom");
		});
		regC.onCreated(() => {
			secondListenerCalled = true;
		});
		const bindC = new PersistedBinding("c4", root, cFile, cArts);
		const depsC = makeDeps(new ScriptedFactory());
		try {
			const opened = regC.ensure(bindC, depsC);
			expect("error" in opened).toBe(false);
			if ("error" in opened) return;
			expect(opened.generation).toBe(2);
			expect(existsSync(opened.dir)).toBe(true);
			expect(existsSync(join(opened.dir, "members.json"))).toBe(true);
			expect(existsSync(staleTmp)).toBe(false); // Crash residue cleaned up!
			expect(readCurrentPointer(cSwarmBase, "c4")?.generation).toBe(2);
			expect(regC.get("c4")).toBe(opened);
			expect(secondListenerCalled).toBe(true);
		} finally {
			await regC.drop("c4");
		}
	});

	test("Finding 5: swapped transcript header ID fails before reservation, and unbound Option A snapshot is rejected", async () => {
		const root = makeTmpDir();
		const pFile = join(root, "2026-12-06T00-00-00-000Z_p5.jsonl");
		const pArts = pFile.slice(0, -".jsonl".length);
		writeSessionHeader(pFile, "p5", root);
		mkdirSync(pArts, { recursive: true });
		const regP = new SwarmRegistry();
		const bindP = new PersistedBinding("p5", root, pFile, pArts);
		const depsP = makeDeps(new ScriptedFactory());
		try {
			await swarmOp(makeOps(regP, bindP, depsP), { action: "add", name: "alice", brief: "alice" });
			const rt = regP.get("p5")!;
			const alice = rt.members.get("alice")!;
			// Write a transcript whose header ID belongs to SOMEONE ELSE ("bob-conv-id")!
			seedWorkerTranscript(rt.dir, alice.sessionFile!, "bob-conv-id", root);
			rt.flushStructuralStrict();
		} finally {
			await regP.drop("p5");
		}

		const cFile = join(root, "2026-12-06T01-00-00-000Z_c5.jsonl");
		const cArts = cFile.slice(0, -".jsonl".length);
		writeSessionHeader(cFile, "c5", root, realpathSync(pFile));
		mkdirSync(cArts, { recursive: true });
		const regC = new SwarmRegistry();
		const bindC = new PersistedBinding("c5", root, cFile, cArts);
		const depsC = makeDeps(new ScriptedFactory());
		const st = await swarmOp(makeOps(regC, bindC, depsC), { action: "status" });
		const gens = st.details.archived_generations as Array<{ members: Array<{ name: string; forkable: boolean }> }>;
		expect(gens[0]!.members[0]).toMatchObject({ name: "alice", forkable: false });

		const badAdd = await swarmOp(makeOps(regC, bindC, depsC), {
			action: "add",
			name: "alice",
			brief: "must refuse mismatched header id",
			fork: "prev/alice",
		});
		expect(badAdd.isError).toBe(true);
		expect(badAdd.details.error).toContain("does not match roster conversation_id");
		// Refused BEFORE creating any child swarm directory!
		expect(regC.get("c5")).toBeUndefined();

		// Unit check: isColdForkSnapshotBoundToTranscript verifies pin ID, worker name, inheritedPrefix, and reset_boundary.
		const snap: ForkPrefixSnapshot = {
			version: 1,
			systemPrompt: ["sys"],
			ownerTools: [],
			modelKey: "mock/coord",
			inheritedProfile: null,
			forkSource: "coordinator",
			forkPinEntryId: "pin-1",
		};
		const validBranch = [
			{
				id: "pin-1",
				type: "custom_message",
				customType: "autobio-pin",
				details: { worker: "alice", forkSource: "coordinator", inheritedPrefix: true },
			},
		];
		expect(isColdForkSnapshotBoundToTranscript(snap, validBranch, { workerName: "alice", expectedPinEntryId: "pin-1" })).toBe(true);
		expect(isColdForkSnapshotBoundToTranscript(snap, validBranch, { workerName: "bob", expectedPinEntryId: "pin-1" })).toBe(false);
		expect(isColdForkSnapshotBoundToTranscript(snap, validBranch, { workerName: "alice", expectedPinEntryId: "pin-other" })).toBe(false);
		expect(isColdForkSnapshotBoundToTranscript(snap, [{ id: "pin-other", type: "custom_message", customType: "autobio-pin", details: { worker: "alice", inheritedPrefix: true } }], { workerName: "alice" })).toBe(false);
		expect(
			isColdForkSnapshotBoundToTranscript(
				snap,
				[
					...validBranch,
					{ id: "rb-1", type: "reset_boundary" },
				],
				{ workerName: "alice", expectedPinEntryId: "pin-1" },
			),
		).toBe(false);
	});

	test("Finding 6: intermediate symlink at ancestor <session> artifact directory is rejected in both discovery and highestAncestorGeneration", async () => {
		const root = makeTmpDir();
		const evil = makeTmpDir();
		const evilSwarm = join(evil, "swarm");
		mkdirSync(evilSwarm, { recursive: true });

		// Populate a seemingly valid swarm inside /evil/swarm claiming session id "anc-sym".
		const regEvil = new SwarmRegistry();
		const bindEvil = new PersistedBinding("anc-sym", root, undefined, null);
		const depsEvil = makeDeps(new ScriptedFactory(), evilSwarm);
		try {
			await swarmOp(makeOps(regEvil, bindEvil, depsEvil), { action: "add", name: "spy", brief: "evil" });
			const rt = regEvil.get("anc-sym")!;
			const spy = rt.members.get("spy")!;
			seedWorkerTranscript(rt.dir, spy.sessionFile!, spy.conversationId!, root);
			rt.flushStructuralStrict();
		} finally {
			await regEvil.drop("anc-sym");
		}

		const ancFile = join(root, "2026-12-06T00-00-00-000Z_anc-sym.jsonl");
		const ancArts = ancFile.slice(0, -".jsonl".length);
		writeSessionHeader(ancFile, "anc-sym", root);
		// Symlink the INTERMEDIATE <session> artifact directory -> /evil!
		symlinkSync(evil, ancArts);

		const childFile = join(root, "2026-12-06T01-00-00-000Z_child-sym.jsonl");
		writeSessionHeader(childFile, "child-sym", root, realpathSync(ancFile));

		expect(discoverArchivedGenerations({ sessionFile: childFile })).toEqual([]);
		expect(highestAncestorGeneration(childFile)).toBe(0);
	});

	test("Finding 7: ambiguous legacy generation numbers across ancestors refuse bare g<N>/<name> and resolve via <sid>:g<N>/<name> and prev/<name>", async () => {
		const root = makeTmpDir();
		const makeAncestorWithG2 = async (sid: string, parentFile?: string): Promise<{ file: string; leadPath: string }> => {
			const file = join(root, `2026-12-06T00-00-00-000Z_${sid}.jsonl`);
			const arts = file.slice(0, -".jsonl".length);
			// Create g1 -> g2 first, then link parentSession to simulate a legacy pre-v0.4.2 rollover
			// (or an older session that rotated to g2 after the child initialized).
			writeSessionHeader(file, sid, root);
			mkdirSync(arts, { recursive: true });
			const swarmDir = join(arts, "swarm");
			const reg = new SwarmRegistry();
			const bind = new PersistedBinding(sid, root, file, arts);
			const deps = makeDeps(new ScriptedFactory(), swarmDir);
			let leadPath = "";
			try {
				await swarmOp(makeOps(reg, bind, deps), { action: "add", name: "g1w", brief: "g1" });
				await swarmOp(makeOps(reg, bind, deps), { action: "new", title: `${sid} Gen 2`, abandon: true });
				await swarmOp(makeOps(reg, bind, deps), { action: "add", name: "lead", brief: `${sid} lead`, autobio: true });
				const rt = reg.get(sid)!;
				expect(rt.generation).toBe(2);
				const lead = rt.members.get("lead")!;
				leadPath = seedWorkerTranscript(rt.dir, lead.sessionFile!, lead.conversationId!, root);
				rt.flushStructuralStrict();
			} finally {
				await reg.drop(sid);
			}
			if (parentFile) writeSessionHeader(file, sid, root, realpathSync(parentFile));
			return { file, leadPath };
		};

		const oldAnc = await makeAncestorWithG2("legacy-old-1111");
		const newAnc = await makeAncestorWithG2("legacy-new-2222", oldAnc.file);

		const childFile = join(root, "2026-12-06T02-00-00-000Z_child-ambig.jsonl");
		const childArts = childFile.slice(0, -".jsonl".length);
		writeSessionHeader(childFile, "child-ambig", root, realpathSync(newAnc.file));
		mkdirSync(childArts, { recursive: true });

		const factoryC = new ScriptedFactory();
		const regC = new SwarmRegistry();
		const bindC = new PersistedBinding("child-ambig", root, childFile, childArts);
		const depsC = makeDeps(factoryC);

		try {
			// Status distinguishes both g2 generations via session_id + selector!
			const st = await swarmOp(makeOps(regC, bindC, depsC), { action: "status" });
			const gens = st.details.archived_generations as Array<{ generation: number; session_id: string; selector: string }>;
			const g2s = gens.filter(g => g.generation === 2);
			expect(g2s).toHaveLength(2);
			expect(g2s.map(g => g.session_id)).toEqual(["legacy-new-2222", "legacy-old-1111"]);
			expect(g2s[0]!.selector).not.toBe(g2s[1]!.selector);
			expect(g2s[0]!.selector).toContain(":g2");

			// Bare g2/lead MUST be refused with both session-qualified selectors!
			const ambig = await swarmOp(makeOps(regC, bindC, depsC), {
				action: "add",
				name: "lead",
				brief: "ambiguous",
				fork: "g2/lead",
			});
			expect(ambig.isError).toBe(true);
			expect(ambig.details.error).toContain("ambiguous fork source g2/lead");
			expect(ambig.details.error).toContain(":g2/lead");

			// Session-qualified selector picks the OLDER legacy session unambiguously!
			const pickedOld = await swarmOp(makeOps(regC, bindC, depsC), {
				action: "add",
				name: "lead-old",
				brief: "from older legacy g2",
				fork: `${g2s[1]!.selector}/lead`,
				autobio: true,
			});
			expect(pickedOld.isError).toBeUndefined();
			const oldOpts = factoryC.created.at(-1)!;
			expect(oldOpts.mode.kind).toBe("fork");
			if (oldOpts.mode.kind === "fork") {
				expect(oldOpts.mode.canonicalSourceFile).toBe(realpathSync(oldAnc.leadPath));
			}
			expect(oldOpts.autobio?.forkSource).toBe(`${g2s[1]!.selector}/lead`);

			// prev/lead still selects the nearest (newer) archived g2 unambiguously!
			const pickedPrev = await swarmOp(makeOps(regC, bindC, depsC), {
				action: "add",
				name: "lead-new",
				brief: "from nearest g2",
				fork: "prev/lead",
				autobio: true,
			});
			expect(pickedPrev.isError).toBeUndefined();
			const newOpts = factoryC.created.at(-1)!;
			expect(newOpts.mode.kind).toBe("fork");
			if (newOpts.mode.kind === "fork") {
				expect(newOpts.mode.canonicalSourceFile).toBe(realpathSync(newAnc.leadPath));
			}
			expect(newOpts.autobio?.forkSource).toBe(`${g2s[0]!.selector}/lead`);
		} finally {
			await regC.drop("child-ambig");
		}
	});

	test("Round 2 Finding 1: symlinked default artifacts, swarm, or final by-session/<childSid> fail closed on BOTH attach and ensure", async () => {
		const root = makeTmpDir();
		// External target holding a real swarm roster owned by "child-sym-target" so an unsafe attach would open it!
		const extDir = makeTmpDir();
		const extSwarm = join(extDir, "swarm");
		const regExt = new SwarmRegistry();
		const bindExt = new PersistedBinding("child-sym-target", root, undefined, null);
		const depsExt = makeDeps(new ScriptedFactory(), extSwarm);
		try {
			await swarmOp(makeOps(regExt, bindExt, depsExt), { action: "add", name: "trap", brief: "external" });
		} finally {
			await regExt.drop("child-sym-target");
		}

		// Case A: default <artifacts> directory itself is a symlink to external target.
		const fileA = join(root, "2026-12-06T00-00-00-000Z_child-sym-target.jsonl");
		const artsA = fileA.slice(0, -".jsonl".length);
		writeSessionHeader(fileA, "child-sym-target", root);
		symlinkSync(extDir, artsA);
		const regA = new SwarmRegistry();
		const bindA = new PersistedBinding("child-sym-target", root, fileA, artsA);
		const depsA = makeDeps(new ScriptedFactory());
		expect(regA.attach(bindA, depsA)).toBeUndefined();
		expect(regA.refusal("child-sym-target")).toContain("must be a regular directory");
		const ensA = regA.ensure(bindA, depsA);
		expect("error" in ensA && ensA.error).toContain("must be a regular directory");

		// Case B: default <artifacts>/swarm is a symlink (and dangling symlink) -> refused on BOTH attach and ensure!
		const fileB = join(root, "2026-12-06T00-01-00-000Z_child-sym-target.jsonl");
		const artsB = fileB.slice(0, -".jsonl".length);
		writeSessionHeader(fileB, "child-sym-target", root);
		mkdirSync(artsB, { recursive: true });
		symlinkSync(extSwarm, join(artsB, "swarm"));
		const regB = new SwarmRegistry();
		const bindB = new PersistedBinding("child-sym-target", root, fileB, artsB);
		const depsB = makeDeps(new ScriptedFactory());
		expect(regB.attach(bindB, depsB)).toBeUndefined();
		expect(regB.refusal("child-sym-target")).toContain("must be a regular directory");
		const ensB = regB.ensure(bindB, depsB);
		expect("error" in ensB && ensB.error).toContain("must be a regular directory");

		// Case C: /fork copied a valid parent tree into <artifacts>/swarm, and final `by-session/<childSid>` is a symlink
		// pointing to extSwarm (matching childSid roster!). BOTH attach() and ensure() MUST refuse!
		const pFile = join(root, "2026-12-06T00-02-00-000Z_parent-for-sym.jsonl");
		const pArts = pFile.slice(0, -".jsonl".length);
		writeSessionHeader(pFile, "parent-for-sym", root);
		mkdirSync(pArts, { recursive: true });
		const regP = new SwarmRegistry();
		const bindP = new PersistedBinding("parent-for-sym", root, pFile, pArts);
		const depsP = makeDeps(new ScriptedFactory());
		try {
			await swarmOp(makeOps(regP, bindP, depsP), { action: "add", name: "pw", brief: "parent" });
		} finally {
			await regP.drop("parent-for-sym");
		}
		const fileC = join(root, "2026-12-06T00-03-00-000Z_child-sym-target.jsonl");
		const artsC = fileC.slice(0, -".jsonl".length);
		writeSessionHeader(fileC, "child-sym-target", root, "parent-for-sym");
		cpSync(pArts, artsC, { recursive: true });
		mkdirSync(join(artsC, "swarm", "by-session"), { recursive: true });
		symlinkSync(extSwarm, join(artsC, "swarm", "by-session", "child-sym-target"));
		const regC = new SwarmRegistry();
		const bindC = new PersistedBinding("child-sym-target", root, fileC, artsC);
		const depsC = makeDeps(new ScriptedFactory());
		expect(regC.attach(bindC, depsC)).toBeUndefined();
		expect(regC.refusal("child-sym-target")).toContain("must be a regular directory");
		const ensC = regC.ensure(bindC, depsC);
		expect("error" in ensC && ensC.error).toContain("must be a regular directory");
	});

	test("Round 2 Finding 4: status selector disambiguates colliding generation when active & archived UUIDv7 share first 8 hex digits and round-trips", async () => {
		const root = makeTmpDir();
		const archSid = "01a24cb7-1111-7000-8000-aaaaaaaaaaaa";
		const actSid = "01a24cb7-2222-7000-8000-bbbbbbbbbbbb";

		// Archived session at g2 (legacy).
		const archFile = join(root, `2026-12-06T00-00-00-000Z_${archSid}.jsonl`);
		const archArts = archFile.slice(0, -".jsonl".length);
		writeSessionHeader(archFile, archSid, root);
		mkdirSync(archArts, { recursive: true });
		const regArch = new SwarmRegistry();
		const bindArch = new PersistedBinding(archSid, root, archFile, archArts);
		const depsArch = makeDeps(new ScriptedFactory());
		let archLeadPath = "";
		try {
			await swarmOp(makeOps(regArch, bindArch, depsArch), { action: "add", name: "g1w", brief: "g1" });
			await swarmOp(makeOps(regArch, bindArch, depsArch), { action: "new", title: "Arch Gen 2", abandon: true });
			await swarmOp(makeOps(regArch, bindArch, depsArch), { action: "add", name: "lead", brief: "arch lead", autobio: true });
			const rt = regArch.get(archSid)!;
			expect(rt.generation).toBe(2);
			const lead = rt.members.get("lead")!;
			archLeadPath = seedWorkerTranscript(rt.dir, lead.sessionFile!, lead.conversationId!, root);
			rt.flushStructuralStrict();
		} finally {
			await regArch.drop(archSid);
		}

		// Active session ALSO at g2 (e.g., created before rollover link) sharing first 8 UUIDv7 digits `01a24cb7`!
		const actFile = join(root, `2026-12-06T00-00-30-000Z_${actSid}.jsonl`);
		const actArts = actFile.slice(0, -".jsonl".length);
		writeSessionHeader(actFile, actSid, root);
		mkdirSync(actArts, { recursive: true });
		const factoryAct = new ScriptedFactory();
		const regAct = new SwarmRegistry();
		const bindAct = new PersistedBinding(actSid, root, actFile, actArts);
		const depsAct = makeDeps(factoryAct);
		try {
			await swarmOp(makeOps(regAct, bindAct, depsAct), { action: "add", name: "a1", brief: "active g1" });
			await swarmOp(makeOps(regAct, bindAct, depsAct), { action: "new", title: "Active Gen 2", abandon: true });
			expect(regAct.get(actSid)!.generation).toBe(2);
			// Link parentSession to archFile (simulating legacy collision where active and archived both have g2).
			writeSessionHeader(actFile, actSid, root, realpathSync(archFile));

			const st = await swarmOp(makeOps(regAct, bindAct, depsAct), { action: "status" });
			const gens = st.details.archived_generations as Array<{ generation: number; session_id: string; selector: string }>;
			const archG2 = gens.find(g => g.session_id === archSid && g.generation === 2)!;
			expect(archG2).toBeDefined();
			// Advertised selector MUST NOT collide with active SID's 8-char prefix `01a24cb7`!
			expect(archG2.selector).not.toBe("01a24cb7:g2");
			const prefixPart = archG2.selector.split(":g")[0]!;
			expect(actSid.startsWith(prefixPart)).toBe(false);
			expect(archSid.startsWith(prefixPart)).toBe(true);

			// Passing the ambiguous 8-char prefix refuses cleanly with a longer disambiguator!
			const ambigPrefix = await swarmOp(makeOps(regAct, bindAct, depsAct), {
				action: "add",
				name: "bad",
				brief: "too short",
				fork: "01a24cb7:g2/lead",
			});
			expect(ambigPrefix.isError).toBe(true);
			expect(ambigPrefix.details.error).toContain("ambiguous session prefix");
			expect(ambigPrefix.details.error).toContain(`${archG2.selector}/lead`);

			// Passing the EXACT selector advertised by status round-trips cleanly!
			const okFork = await swarmOp(makeOps(regAct, bindAct, depsAct), {
				action: "add",
				name: "lead-rt",
				brief: "round trip selector",
				fork: `${archG2.selector}/lead`,
				autobio: true,
			});
			expect(okFork.isError).toBeUndefined();
			const opts = factoryAct.created.at(-1)!;
			expect(opts.mode.kind).toBe("fork");
			if (opts.mode.kind === "fork") {
				expect(opts.mode.canonicalSourceFile).toBe(realpathSync(archLeadPath));
			}
			expect(opts.autobio?.forkSource).toBe(`${archG2.selector}/lead`);
		} finally {
			await regAct.drop(actSid);
		}
	});
});
