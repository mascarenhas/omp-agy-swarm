// Opt-in omp-autobio worker integration: availability checks, transport guards, brief-as-profile
// creation & rollback, minimal turn-1 firstMessage, turn-end standby, and restart/revive behavior.

import { afterEach, beforeAll, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AgentRegistry,
	AgentSession,
	AuthStorage,
	COMMITTED_HEAD_CUSTOM_TYPE,
	createAgentSession,
	MAIN_AGENT_ID,
	ModelRegistry,
	SessionManager,
	Settings,
} from "@oh-my-pi/pi-coding-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import fakeAutobioFactory from "../fixtures/fake-autobio/index.ts";
import { acquireLease, LeaseError } from "../../src/board/lock.ts";
import { CorruptBoardError, peekActiveSwarmDir, readCurrentPointer } from "../../src/board/store.ts";
import {
	alignAndVerifyOwnerPrefix,
	appendColdPrefixFence,
	collectEffectiveOwnerStandby,
	createSessionFactory,
	effectiveAutobioConfig,
	extractProfileFromSystemPrompt,
	installExactWireGuard,
	isProviderExecutedTool,
	latestModelFromBranch,
	makeRefusalStubTool,
	matchAutobioExtension,
	matchMattermostExtension,
	observeAuxiliaryUsage,
	readForkSnapshot,
	resolveColdStandbyForHistory,
	resolveExternalAutobioProfile,
	resolveModelForToolCheck,
	revivalNeedsColdPrefixFence,
	supportsAutobioForkFeatures,
	supportsAutobioPauseNudge,
	validateAutobioProfileFile,
	validateRevivedAutobioBinding,
	wireModelKeyFor,
	wireRouteKey,
	wrapAutobioExtension,
	wrapMattermostExtension,
	wrapToolWithOwnerWireSchema,
} from "../../src/runtime/omp-adapter.ts";
import { type ModelInfo, WorkerAutobioError, WorkerStartupUnstopped } from "../../src/runtime/ports.ts";
import { isTerminalWorkerReport } from "../../src/runtime/settle.ts";
import { workspaceScope } from "../../src/runtime/workspace.ts";
import { swarmApproval } from "../../src/tools/main-tools.ts";
import { registerCommands } from "../../src/ui/commands.ts";
import { fastTimers, Harness, until } from "../helpers/harness.ts";
const AGY: ModelInfo = { provider: "antigravity-cli", id: "gemini-4-neon", api: "antigravity-acp", reasoning: true };

let h: Harness;
beforeAll(() => fastTimers());
afterEach(async () => {
	await h?.close();
});

function harness(autobio = true): Harness {
	h = new Harness({ mode: "print" });
	h.binding.autobio = autobio;
	h.binding.models_.push(AGY);
	return h;
}

test("status reports autobio_available before and after swarm creation; add refuses autobio when unavailable", async () => {
	harness(false);
	const before = await h.swarm({ action: "status" });
	expect(before.isError).toBeUndefined();
	expect(before.details.autobio_available).toBe(false);

	const refused = await h.swarm({ action: "add", name: "w", brief: "work", autobio: true });
	expect(refused.isError).toBe(true);
	expect(String(refused.details.error)).toContain("omp-autobio is not loaded");
	expect(h.rt.members.has("w")).toBe(false);

	h.binding.autobio = true;
	const after = await h.swarm({ action: "status" });
	expect(after.details.autobio_available).toBe(true);
});

test("autobio is allowed for narrator/monitor, while unsupported transports and disallowed system-role options remain refused", async () => {
	harness(true);
	for (const role of ["narrator", "monitor"] as const) {
		const okRole = await h.swarm({ action: "add", role, autobio: true });
		expect(okRole.isError).toBeUndefined();
		expect(okRole.details.added).toMatchObject([{ name: role, role, autobio: true }]);
		expect(h.session(role).opts.autobio?.profilePath).toBe(join(h.dir, "profiles", `${role}.md`));
	}
	// Same-generation fork on a system role is still refused (only archived forks are allowed).
	const badFork = await h.swarm({ action: "add", role: "monitor", fork: "coordinator" });
	expect(badFork.isError).toBe(true);
	expect(String(badFork.details.error)).toContain("archived generation");

	const badTransport = await h.swarm({
		action: "add",
		name: "agyw",
		brief: "work",
		model: "antigravity-cli/gemini-4-neon",
		autobio: true,
	});
	expect(badTransport.isError).toBe(true);
	expect(String(badTransport.details.error)).toContain("server-side transport");
	expect(h.rt.members.has("agyw")).toBe(false);

	const badMonTransport = await h.swarm({
		action: "add",
		role: "monitor",
		model: "antigravity-cli/gemini-4-neon",
		autobio: true,
	});
	expect(badMonTransport.isError).toBe(true);
	expect(String(badMonTransport.details.error)).toMatch(/already live|server-side transport/);
});

test("autobio worker writes brief to <swarm_dir>/profiles/<name>.md, refers to it in turn 1, and wakes for turn 2", async () => {
	harness(true);
	const brief = "## Role\nOwn parser.\n\n## Standing instructions\nKeep AST pure.\n\n## Initial task\nParse expressions.";
	const inputs: string[] = [];
	h.factory.brains.set("parser", async t => {
		inputs.push(t.input);
		await t.call("post_message", { text: "@coordinator ack" });
	});

	const res = await h.swarm({ action: "add", name: "parser", brief, model: "mock/worker-a", autobio: true });
	expect(res.isError).toBeUndefined();
	expect(res.details.added).toMatchObject([{ name: "parser", autobio: true }]);

	await until(() => h.member("parser").stats.posts === 1 && h.member("parser").phase === "idle", 2000, "parser idle");

	// Profile file exists under <swarm_dir>/profiles with owner-only mode and full brief.
	const profilePath = join(h.dir, "profiles", "parser.md");
	expect(existsSync(profilePath)).toBe(true);
	expect(statSync(profilePath).mode & 0o777).toBe(0o600);
	const profile = readFileSync(profilePath, "utf8");
	expect(profile).toContain('name: "parser"');
	expect(profile).toContain(brief);

	// Factory options carry autobio profile binding and autobio contract.
	const opts = h.session("parser").opts;
	expect(opts.autobio).toEqual({ profileName: "parser", profilePath });
	expect(opts.appendSystemPrompt).toContain("Core Identity Profile (Foundation Head above)");
	expect(opts.appendSystemPrompt).toContain("nothing left to do, end your turn");

	// Turn 1 firstMessage refers to Core Identity Profile without duplicating brief; board still carries full brief.
	expect(inputs[0]).toContain("Begin work on your brief from coordinator (board #1), which is loaded in your Core Identity Profile above.");
	expect(inputs[0]).not.toContain("Keep AST pure.");
	expect(h.rt.board.messages[0]?.text).toContain("Keep AST pure.");

	const status = await h.swarm({ action: "status" });
	expect((status.details.members as Record<string, unknown>[]).find(m => m.name === "parser")).toMatchObject({
		name: "parser",
		autobio: true,
	});

	await h.post("@parser phase 2");
	await until(() => inputs.length === 2, 2000, "parser woke for turn 2");
	expect(inputs[1]).toContain("phase 2");
	expect(inputs[1]).toContain("post the outcome, then end your turn.");
});

test("group tasks with autobio give each slice its own profile and sanitize reserved profile name 'sub'", async () => {
	harness(true);
	h.factory.brains.set("sub", async t => {
		await t.call("post_message", { text: "@coordinator [done] sub" });
	});
	h.factory.brains.set("slice-1", async t => {
		await t.call("post_message", { text: "@coordinator [done] s1" });
	});
	h.factory.brains.set("slice-2", async t => {
		await t.call("post_message", { text: "@coordinator [done] s2" });
	});

	expect((await h.swarm({ action: "add", name: "sub", brief: "Sub role", model: "mock/worker-a", autobio: true })).isError).toBeUndefined();
	expect(h.session("sub").opts.autobio?.profileName).toBe("swarm-sub");
	expect(readFileSync(join(h.dir, "profiles", "sub.md"), "utf8")).toContain('name: "swarm-sub"');

	const grp = await h.swarm({
		action: "add",
		name: "slice",
		brief: "## Role\nShard owner.",
		tasks: ["own alpha.ts", "own beta.ts"],
		model: "mock/worker-a",
		autobio: true,
	});
	expect(grp.isError).toBeUndefined();
	expect(readFileSync(join(h.dir, "profiles", "slice-1.md"), "utf8")).toContain("Your slice: own alpha.ts");
	expect(readFileSync(join(h.dir, "profiles", "slice-2.md"), "utf8")).toContain("Your slice: own beta.ts");
});

test("failed worker startup removes its freshly written autobio profile", async () => {
	harness(true);
	h.factory.failCreate.set("boom", "boom start error");
	const res = await h.swarm({ action: "add", name: "boom", brief: "will fail", model: "mock/worker-a", autobio: true });
	expect(res.details.errors).toMatchObject([{ name: "boom", error: "boom start error" }]);
	expect(existsSync(join(h.dir, "profiles", "boom.md"))).toBe(false);
	expect(h.rt.members.has("boom")).toBe(false);
});

test("model switch rejects unsupported transports on autobio workers; revive persists autobio and guards availability", async () => {
	harness(true);
	h.factory.brains.set("w", async t => {
		await t.call("post_message", { text: "@coordinator ready" });
	});
	await h.swarm({ action: "add", name: "w", brief: "durable brief", model: "mock/worker-a", autobio: true });
	await until(() => h.member("w").phase === "idle", 2000, "w idle");

	// Switching an autobio worker to an unsupported server-side transport is refused.
	const badSwitch = await h.swarm({ action: "model", name: "w", model: "antigravity-cli/gemini-4-neon" });
	expect(badSwitch.details.errors).toMatchObject([{ name: "w", error: expect.stringContaining("server-side transport") }]);
	expect(h.member("w").model).toBe("mock/worker-a");

	// Persist across shutdown + reopen.
	await h.rt.shutdown();
	expect(JSON.parse(readFileSync(join(h.dir, "members.json"), "utf8")).members.w.autobio).toBe(true);
	h.reopen();
	expect(h.member("w").autobio).toBe(true);

	// Revive fails cleanly when omp-autobio is not loaded (error, not lost).
	h.binding.autobio = false;
	const rev1 = await h.swarm({ action: "revive", name: "w" });
	expect(rev1.details.reviving).toEqual(["w"]);
	await until(() => h.member("w").failure !== null, 2000, "revive failure recorded");
	expect(h.member("w").failure?.kind).toBe("error");
	expect(h.member("w").failure?.text).toContain("omp-autobio is not loaded");

	// Once omp-autobio is loaded again, revive succeeds and rebinds the existing profile.
	h.binding.autobio = true;
	const rev2 = await h.swarm({ action: "revive", name: "w" });
	expect(rev2.details.reviving).toEqual(["w"]);
	await until(() => h.member("w").phase === "idle" && h.member("w").failure === null, 2000, "w revived");
	expect(h.session("w").opts.autobio).toEqual({
		profileName: "w",
		profilePath: join(h.dir, "profiles", "w.md"),
	});
});
test("existing profile file is never overwritten or deleted on failed launch; cancellation before attach cleans orphan", async () => {
	harness(true);
	const profilesDir = join(h.dir, "profiles");
	mkdirSync(profilesDir, { recursive: true, mode: 0o700 });
	const existingPath = join(profilesDir, "taken.md");
	writeFileSync(existingPath, "PRE-EXISTING-CONTENT\n", { mode: 0o600 });

	const collision = await h.swarm({ action: "add", name: "taken", brief: "should not overwrite", model: "mock/worker-a", autobio: true });
	expect(collision.details.errors).toMatchObject([{ name: "taken", error: expect.stringContaining("EEXIST") }]);
	expect(readFileSync(existingPath, "utf8")).toBe("PRE-EXISTING-CONTENT\n");
	expect(h.rt.members.has("taken")).toBe(false);

	// Cancellation between profile creation and session attachment removes the orphan profile.
	const gate = Promise.withResolvers<void>();
	h.factory.gates.set("cancelled", gate.promise);
	const addPromise = h.swarm({ action: "add", name: "cancelled", brief: "aborted launch", model: "mock/worker-a", autobio: true });
	await until(() => existsSync(join(profilesDir, "cancelled.md")), 2000, "profile created before cancel");
	const killPromise = h.swarm({ action: "kill", name: "cancelled" });
	gate.resolve();
	await Promise.all([addPromise, killPromise]);
	expect(existsSync(join(profilesDir, "cancelled.md"))).toBe(false);
});

test("revive failure due to WorkerAutobioError is retryable (not lost) and revive before briefPresented delivers brief reference", async () => {
	harness(true);
	const receivedInputs: string[] = [];
	h.factory.brains.set("unpresented", async t => {
		receivedInputs.push(t.input);
		await t.call("post_message", { text: "@coordinator [done] recovered" });
	});
	// Fail Turn 1 delivery before receipt so briefPresented stays false across shutdown/revive.
	h.factory.sendModes.set("unpresented", ["reject", "reject"]);
	await h.swarm({ action: "add", name: "unpresented", brief: "SECRET-UNPRESENTED-BRIEF", model: "mock/worker-a", autobio: true });
	await until(() => h.member("unpresented").failure !== null, 2000, "initial delivery failed");
	expect(h.member("unpresented").briefPresented).toBe(false);
	await h.rt.shutdown();

	h.reopen();
	h.factory.sendModes.delete("unpresented");
	// Simulate a missing/corrupt profile throwing WorkerAutobioError on first revive attempt.
	h.factory.failCreate.set("unpresented", new WorkerAutobioError("autobio profile unavailable (missing): restore file"));
	await h.swarm({ action: "revive", name: "unpresented" });
	await until(() => h.member("unpresented").failure !== null, 2000, "first revive failed");
	// Even though message contains "missing", WorkerAutobioError must NOT classify the transcript as permanently "lost".
	expect(h.member("unpresented").failure?.kind).toBe("error");

	// Second revive succeeds once profile is back and delivers the Core Identity Profile reference.
	h.factory.failCreate.delete("unpresented");
	await h.swarm({ action: "revive", name: "unpresented" });
	await until(() => receivedInputs.length === 1 && h.member("unpresented").briefPresented, 2000, "revived worker received brief");
	expect(receivedInputs[0]).toContain("Begin work on your brief");
	expect(receivedInputs[0]).toContain("Core Identity Profile above");
	expect(receivedInputs[0]).not.toContain("SECRET-UNPRESENTED-BRIEF");
});

test("matchAutobioExtension requires package identity AND active tool ownership; wrapAutobioExtension marks ToolDefinition and binds sink once", () => {
	const root = mkdtempSync(join(tmpdir(), "autobio-match-"));
	try {
		const realPkg = join(root, "real-autobio");
		const decoyPkg = join(root, "decoy-ext");
		mkdirSync(join(realPkg, "src"), { recursive: true });
		mkdirSync(join(decoyPkg, "src"), { recursive: true });
		writeFileSync(join(realPkg, "package.json"), JSON.stringify({ name: "omp-autobio" }));
		writeFileSync(join(decoyPkg, "package.json"), JSON.stringify({ name: "some-other-ext" }));
		const realEntry = join(realPkg, "src", "index.ts");
		const decoyEntry = join(decoyPkg, "src", "index.ts");
		writeFileSync(realEntry, "");
		writeFileSync(decoyEntry, "");
		const linkedPkg = join(root, "linked-autobio");
		symlinkSync(realPkg, linkedPkg);
		const linkedEntry = join(linkedPkg, "src", "index.ts");

		const fakeFactory = () => {};
		const realPrepared = { path: linkedEntry, resolvedPath: linkedEntry, factory: fakeFactory, error: null };
		const decoyPrepared = { path: decoyEntry, resolvedPath: decoyEntry, factory: fakeFactory, error: null };

		// Failed bind: omp-autobio prepared, but extensionRunner has no autobio_fold owned by it.
		expect(matchAutobioExtension([realPrepared], [])).toBeUndefined();

		// Wrong owner: unrelated extension registered autobio_fold.
		expect(
			matchAutobioExtension([realPrepared, decoyPrepared], [{ extensionPath: decoyEntry, definition: { name: "autobio_fold" } }]),
		).toBeUndefined();

		// Valid owner across symlinked realpath.
		const matched = matchAutobioExtension([decoyPrepared, realPrepared], [{ extensionPath: realEntry, definition: { name: "autobio_fold" } }]);
		expect(matched?.prepared).toBe(realPrepared);
		expect(matched?.packageRoot).toBe(linkedPkg);

		// wrapAutobioExtension marks ToolDefinition with __isToolDefinition and stops capturing after first bind (scout safety).
		const sink: unknown[] = [];
		const regCalls: string[] = [];
		const wrapped = wrapAutobioExtension(
			{
				path: realEntry,
				resolvedPath: realEntry,
				error: null,
				factory: api => {
					api.registerTool({
						name: "autobio_fold",
						label: "autobio_fold",
						description: "fold",
						parameters: {} as never,
						defaultInactive: true,
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
				},
			},
			sink as never,
		);
		const makeApi = (tag: string) => ({
			registerTool(tool: { name: string }) {
				regCalls.push(`${tag}:${tool.name}`);
			},
		});
		wrapped.factory!(makeApi("worker") as never);
		expect(sink).toHaveLength(1);
		expect("__isToolDefinition" in (sink[0] as object)).toBe(true);
		expect((sink[0] as { defaultInactive?: boolean }).defaultInactive).toBe(true);
		// Second bind (e.g. forwarded to a nested in-process scout) must NOT append to parent sink.
		wrapped.factory!(makeApi("scout") as never);
		expect(sink).toHaveLength(1);
		expect(regCalls).toEqual(["worker:autobio_fold", "scout:autobio_fold"]);

		// validateAutobioProfileFile throws WorkerAutobioError on missing, symlink, malformed, or reserved profile names.
		expect(() => validateAutobioProfileFile(join(root, "nope.md"))).toThrow(WorkerAutobioError);
		const badFm = join(root, "bad.md");
		writeFileSync(badFm, "no frontmatter");
		expect(() => validateAutobioProfileFile(badFm)).toThrow(WorkerAutobioError);
		const reserved = join(root, "sub.md");
		writeFileSync(reserved, '---\nname: "sub"\ndescription: "reserved"\n---\n\nbody\n');
		expect(() => validateAutobioProfileFile(reserved)).toThrow(WorkerAutobioError);
		const link = join(root, "link.md");
		symlinkSync(reserved, link);
		expect(() => validateAutobioProfileFile(link)).toThrow(WorkerAutobioError);
		const good = join(root, "good.md");
		writeFileSync(good, '---\nname: "parser"\ndescription: "valid brief"\n---\n\n## Role\nOwn parser.\n');
		expect(validateAutobioProfileFile(good)).toEqual({ name: "parser", description: "valid brief" });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("failed brief post after session attach cleans up profile so retrying the same worker name succeeds", async () => {
	harness(true);
	const profilesDir = join(h.dir, "profiles");
	const origCommitPost = h.rt.commitPost.bind(h.rt);
	let failOnce = true;
	h.rt.commitPost = ((...args: Parameters<typeof h.rt.commitPost>) => {
		if (failOnce) {
			failOnce = false;
			return { error: "simulated brief post failure" };
		}
		return origCommitPost(...args);
	}) as typeof h.rt.commitPost;

	const first = await h.swarm({ action: "add", name: "retryme", brief: "first attempt", model: "mock/worker-a", autobio: true });
	expect(first.details.errors).toMatchObject([{ name: "retryme", error: "simulated brief post failure" }]);
	expect(h.rt.members.has("retryme")).toBe(false);
	expect(existsSync(join(profilesDir, "retryme.md"))).toBe(false);

	// Retrying add with the same name must succeed (no stale EEXIST).
	const second = await h.swarm({ action: "add", name: "retryme", brief: "second attempt", model: "mock/worker-a", autobio: true });
	expect(second.details.errors).toBeUndefined();
	expect(second.details.added).toMatchObject([{ name: "retryme", autobio: true }]);
	expect(existsSync(join(profilesDir, "retryme.md"))).toBe(true);
});

test("validateRevivedAutobioBinding matches reset_boundary, v1 schema, canonical path, name, and zero-Head override", () => {
	const root = mkdtempSync(join(tmpdir(), "autobio-revive-"));
	try {
		const realDir = join(root, "real");
		const linkDir = join(root, "link");
		mkdirSync(realDir, { recursive: true });
		symlinkSync(realDir, linkDir);
		const expectedProfile = join(realDir, "worker.md");
		const aliasProfile = join(linkDir, "worker.md");
		const otherProfile = join(realDir, "other.md");
		writeFileSync(expectedProfile, '---\nname: "worker"\ndescription: "worker brief"\n---\n\n## Role\nOwn worker.\n');
		writeFileSync(otherProfile, '---\nname: "other"\ndescription: "other brief"\n---\n\n## Role\nOwn other.\n');
		const validEntry = (path: string, name = "worker", overrides: Record<string, unknown> = { enableInSubagents: true, headConversationTokens: 0 }) => ({
			type: "custom",
			customType: "omp-autobio:config",
			data: { version: 1, enabled: true, agentProfile: { name, path }, overrides },
		});

		// Canonical symlinked parent dir equivalence passes; invalid trailing v2 entry is skipped.
		const withTrailingBadVersion = [
			validEntry(aliasProfile),
			{ type: "custom", customType: "omp-autobio:config", data: { version: 2, enabled: false } },
		];
		expect(effectiveAutobioConfig(withTrailingBadVersion)?.version).toBe(1);
		expect(() => validateRevivedAutobioBinding(withTrailingBadVersion, { workerName: "worker", profileName: "worker", profilePath: expectedProfile })).not.toThrow();

		// reset_boundary fences out older config entries.
		expect(() =>
			validateRevivedAutobioBinding([validEntry(expectedProfile), { type: "reset_boundary" }], {
				workerName: "worker",
				profileName: "worker",
				profilePath: expectedProfile,
			}),
		).toThrow(WorkerAutobioError);

		// Binding pointing at a different valid profile file is rejected as retryable WorkerAutobioError.
		expect(() =>
			validateRevivedAutobioBinding([validEntry(otherProfile, "worker")], {
				workerName: "worker",
				profileName: "worker",
				profilePath: expectedProfile,
			}),
		).toThrow(WorkerAutobioError);

		// Missing headConversationTokens: 0 is rejected.
		expect(() =>
			validateRevivedAutobioBinding([validEntry(expectedProfile, "worker", { enableInSubagents: true, headConversationTokens: 8000 })], {
				workerName: "worker",
				profileName: "worker",
				profilePath: expectedProfile,
			}),
		).toThrow(WorkerAutobioError);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("extractProfileFromSystemPrompt, makeRefusalStubTool, readForkSnapshot, and inherited-prefix revival validation", async () => {
	const root = mkdtempSync(join(tmpdir(), "autobio-optA-"));
	try {
		const profilePath = join(root, "vega.md");
		writeFileSync(profilePath, '---\nname: "vega"\ndescription: "Vega profile"\n---\n\nI am Vega.\n');
		const sys = [
			"Base prompt.",
			`# Autobiographical Context (omp-autobio)\n\n## Core Identity Profile: vega\n\nYour own enduring identity document, bound to this session from \`${profilePath}\`. You curate it yourself with \`autobio_profile\`.\n\nI am Vega.`,
		];
		expect(extractProfileFromSystemPrompt(sys)).toEqual({ name: "vega", path: profilePath });
		expect(extractProfileFromSystemPrompt(["Plain prompt without autobio"])).toBeNull();

		// Refusal stub preserves wire schema fields, omits intent injection, and refuses execution cleanly.
		const stub = makeRefusalStubTool(
			{
				name: "ask",
				description: "Ask the user",
				parameters: { type: "object", properties: { html: { type: "string" } }, required: ["html"] } as never,
				strict: true,
			},
			"alpha",
		) as unknown as {
			name: string;
			intent: string;
			strict?: boolean;
			__isToolDefinition: boolean;
			execute: () => Promise<{ isError?: boolean; details: { error?: string } }>;
		};
		expect(stub.name).toBe("ask");
		expect(stub.intent).toBe("omit");
		expect(stub.strict).toBe(true);
		expect(stub.__isToolDefinition).toBe(true);
		const refused = await stub.execute();
		expect(refused.isError).toBe(true);
		expect(refused.details.error).toContain('tool "ask" is not available in forked swarm worker "alpha"');

		// Fork snapshot validation.
		const snapPath = join(root, "alpha.json");
		writeFileSync(
			snapPath,
			JSON.stringify({
				version: 1,
				systemPrompt: sys,
				ownerTools: [],
				modelKey: "mock/coord",
				inheritedProfile: { name: "vega", path: profilePath },
				forkSource: "coordinator",
				forkPinEntryId: "pin-1",
			}),
		);
		expect(readForkSnapshot(snapPath).forkPinEntryId).toBe("pin-1");
		expect(() => readForkSnapshot(join(root, "missing.json"))).toThrow(WorkerAutobioError);

		// Inherited-prefix revival validation requires profileReadOnly: true, matching inheritedProfile, and valid pin entry.
		const pinEntry = { id: "pin-1", type: "custom_message", customType: "autobio-pin", details: { worker: "alpha" } };
		const cfgEntry = (overrides: Record<string, unknown>, agentProfile: { name: string; path: string } | null = { name: "vega", path: profilePath }) => ({
			type: "custom",
			customType: "omp-autobio:config",
			data: { version: 1, enabled: true, agentProfile, overrides },
		});
		expect(() =>
			validateRevivedAutobioBinding([pinEntry, cfgEntry({ enableInSubagents: true, profileReadOnly: true })], {
				workerName: "alpha",
				profileName: "alpha",
				profilePath: join(root, "unused.md"),
				inheritedPrefix: true,
				inheritedProfile: { name: "vega", path: profilePath },
				forkPinEntryId: "pin-1",
				expectedPinEntryId: "pin-1",
			}),
		).not.toThrow();
		expect(() =>
			validateRevivedAutobioBinding([pinEntry, cfgEntry({ enableInSubagents: true, profileReadOnly: false })], {
				workerName: "alpha",
				profileName: "alpha",
				profilePath: join(root, "unused.md"),
				inheritedPrefix: true,
				inheritedProfile: { name: "vega", path: profilePath },
				forkPinEntryId: "pin-1",
			}),
		).toThrow(WorkerAutobioError);
		expect(() =>
			validateRevivedAutobioBinding([pinEntry, cfgEntry({ enableInSubagents: true, profileReadOnly: true }, null)], {
				workerName: "alpha",
				profileName: "alpha",
				profilePath: join(root, "unused.md"),
				inheritedPrefix: true,
				inheritedProfile: null,
				forkPinEntryId: "pin-1",
			}),
		).not.toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Option A fork from autobio-active coordinator skips profile creation, pins fork marker, and supports non-destructive & kill merge", async () => {
	harness(true);
	h.binding.autobioIsActive = true;
	const coordTranscript = join(h.root, "coord.jsonl");
	writeFileSync(coordTranscript, '{"type":"session","version":1,"id":"coord"}\n');
	h.binding.file = coordTranscript;

	const statusBefore = await h.swarm({ action: "status" });
	expect(statusBefore.details.autobio_active).toBe(true);
	expect(statusBefore.details.generation).toBe(1);

	const inputs: string[] = [];
	h.factory.brains.set("alpha", async t => {
		inputs.push(t.input);
		await t.call("post_message", { text: "@coordinator [done] alpha findings" });
	});
	const addRes = await h.swarm({
		action: "add",
		name: "alpha",
		fork: "coordinator",
		autobio: true,
		brief: "## Role\nResearch branch.\n\n## Initial task\nFind invariant X.",
	});
	expect(addRes.isError).toBeUndefined();
	await until(() => h.member("alpha").phase === "idle", 2000, "alpha idle");

	// Inherited prefix: no separate profiles/alpha.md, pinned marker passed, lean turn-1 prompt.
	expect(existsSync(join(h.dir, "profiles", "alpha.md"))).toBe(false);
	const opts = h.session("alpha").opts;
	expect(opts.autobio?.inheritedPrefix).toBe(true);
	expect(opts.autobio?.forkSnapshotPath).toBe(join(h.dir, "forks", "alpha.json"));
	expect(opts.autobio?.forkPinText).toContain("[swarm:fork-identity]");
	expect(opts.autobio?.forkPinText).toContain("Find invariant X.");
	expect(inputs[0]).toContain("pinned in your fork identity marker above");
	expect(inputs[0]).not.toContain("Find invariant X.");
	expect(h.member("alpha").inheritedPrefix).toBe(true);
	expect(h.member("alpha").forkPinEntryId).toStartWith("pin-alpha-");

	// Approval tiers for merge and new.
	const approve = swarmApproval(() => h.binding.cwd);
	expect(approve({ action: "merge", name: "alpha" })).toBe("write");
	expect(approve({ action: "merge", name: "alpha", kill: true })).toMatchObject({ tier: "exec" });
	expect(approve({ action: "new" })).toMatchObject({ tier: "exec" });

	// Non-destructive merge returns summary from forkPinEntryId and leaves worker alive.
	const merged = await h.swarm({ action: "merge", name: "alpha", budget_tokens: 900, focus: "invariant X" });
	expect(merged.isError).toBeUndefined();
	expect(merged.details).toMatchObject({
		merged: "alpha",
		status: "ok",
		budget_tokens: 900,
		from_entry_id: h.member("alpha").forkPinEntryId,
	});
	expect(merged.details.killed).toBeUndefined();
	expect(h.member("alpha").killed).toBe(false);
	expect(h.session("alpha").summaryRequests[0]).toMatchObject({
		fromEntryId: h.member("alpha").forkPinEntryId,
		budgetTokens: 900,
		focus: "invariant X",
		personaName: "alpha",
	});

	// Merge with kill:true on "empty" does NOT kill the worker.
	h.factory.summaryHandlers.set("alpha", () => ({ status: "empty", reason: "nothing new" }));
	const emptyMerge = await h.swarm({ action: "merge", name: "alpha", kill: true });
	expect(emptyMerge.isError).toBeUndefined();
	expect(emptyMerge.details.status).toBe("empty");
	expect(h.member("alpha").killed).toBe(false);

	// Merge with kill:true on "blocked" fails and does NOT kill the worker.
	h.factory.summaryHandlers.set("alpha", () => ({ status: "blocked", reason: "secrets active" }));
	const blockedMerge = await h.swarm({ action: "merge", name: "alpha", kill: true });
	expect(blockedMerge.isError).toBe(true);
	expect(String(blockedMerge.details.error)).toContain("secrets active");
	expect(h.member("alpha").killed).toBe(false);

	// Merge with kill:true on "ok" summarizes and permanently kills the worker.
	h.factory.summaryHandlers.delete("alpha");
	const killedMerge = await h.swarm({ action: "merge", name: "alpha", budget_tokens: 500, kill: true });
	expect(killedMerge.isError).toBeUndefined();
	expect(killedMerge.details.killed).toBe(true);
	expect(h.member("alpha").killed).toBe(true);
});

test("merge rejects non-autobio, working, stopped, and unauthorized targets, and queues concurrent wakes safely", async () => {
	harness(true);
	const workGate = Promise.withResolvers<void>();
	h.factory.brains.set("plain", async t => {
		await t.call("post_message", { text: "@coordinator done plain" });
	});
	h.factory.brains.set("busy", async t => {
		await workGate.promise;
		await t.call("post_message", { text: "@coordinator done busy" });
	});
	await h.swarm({ action: "add", name: "plain", brief: "no autobio", model: "mock/worker-a" });
	await h.swarm({ action: "add", name: "busy", brief: "long job", model: "mock/worker-a", autobio: true });
	await until(() => h.member("plain").phase === "idle", 2000, "plain idle");

	const noAutobio = await h.swarm({ action: "merge", name: "plain" });
	expect(noAutobio.isError).toBe(true);
	expect(String(noAutobio.details.error)).toContain("does not have omp-autobio enabled");

	const whileBusy = await h.swarm({ action: "merge", name: "busy" });
	expect(whileBusy.isError).toBe(true);
	expect(String(whileBusy.details.error)).toContain("still working");

	workGate.resolve();
	await until(() => h.member("busy").phase === "idle", 2000, "busy idle");

	// Ordinary worker prompt must NOT include an empty narrator/monitor roleBlock replacing rules 2–6.
	const busyAddOpts = h.factory.created.find(c => c.name === "busy")!;
	expect(busyAddOpts.appendSystemPrompt).not.toContain("replaces rules 2–6");

	// While merge is in flight, concurrent merge & model switch are refused, and an incoming post
	// queues and delivers once merge finishes — AND the worker's gen stays intact so post_message SUCCEEDS!
	const mergeGate = Promise.withResolvers<void>();
	const lateWakes: string[] = [];
	const genBeforeMerge = h.member("busy").gen;
	h.factory.brains.set("busy", async t => {
		lateWakes.push(t.input);
		const res = await t.call("post_message", { text: "@coordinator ack late" });
		expect(res.isError).toBeUndefined();
	});
	h.factory.summaryHandlers.set("busy", async () => {
		await mergeGate.promise;
		return { status: "ok", summary: "busy summary", summaryTokens: 20 };
	});
	const mergePromise = h.swarm({ action: "merge", name: "busy" });
	await until(() => h.member("busy").op?.kind === "merge", 1000, "merge op active");
	const concurrent = await h.swarm({ action: "merge", name: "busy" });
	expect(concurrent.isError).toBe(true);
	expect(String(concurrent.details.error)).toContain("busy (merge)");
	// Model switch during active merge must be refused rather than clobbering the merge op.
	const switchDuringMerge = await h.swarm({ action: "model", name: "busy", model: "mock/worker-b" });
	expect((switchDuringMerge.details.errors as { error: string }[] | undefined)?.[0]?.error).toContain("merging");
	await h.post("@busy after-merge followup");
	expect(lateWakes.length).toBe(0);
	mergeGate.resolve();
	const doneMerge = await mergePromise;
	expect(doneMerge.isError).toBeUndefined();
	expect(doneMerge.details.summary).toBe("busy summary");
	expect(h.member("busy").gen).toBe(genBeforeMerge);
	await until(
		() => h.rt.board.page("coordinator", "coordinator", 0, { limit: 100, maxBytes: 1e6 }).messages.some(m => m.agent === "busy" && m.text.includes("ack late")),
		2000,
		"post-merge worker board post landed",
	);
	await until(() => h.member("busy").phase === "idle", 2000, "post-merge worker returned to idle");
	expect(lateWakes[0]).toContain("after-merge followup");
	// Rejected summarizeRange and blank-summary kill:true must reconcile queued posts without killing or breaking gen.
	const failGate = Promise.withResolvers<void>();
	h.factory.brains.set("busy", async t => {
		const res = await t.call("post_message", { text: "@coordinator ack after reject" });
		expect(res.isError).toBeUndefined();
	});
	h.factory.summaryHandlers.set("busy", async () => {
		await failGate.promise;
		throw new Error("transient summary boom");
	});
	const rejectPromise = h.swarm({ action: "merge", name: "busy" });
	await until(() => h.member("busy").op?.kind === "merge", 1000, "reject merge active");
	await h.post("@busy wake after reject");
	failGate.resolve();
	const rejected = await rejectPromise;
	expect(rejected.isError).toBe(true);
	expect(String(rejected.details.error)).toContain("transient summary boom");
	await until(
		() => h.rt.board.page("coordinator", "coordinator", 0, { limit: 100, maxBytes: 1e6 }).messages.some(m => m.agent === "busy" && m.text.includes("ack after reject")),
		2000,
		"post-reject worker board post landed",
	);
	await until(() => h.member("busy").phase === "idle", 2000, "post-reject worker idle");
	// Rejected summarizeRange WITH kill:true must NOT kill the worker AND must still reconcile queued posts!
	const failKillGate = Promise.withResolvers<void>();
	h.factory.brains.set("busy", async t => {
		const res = await t.call("post_message", { text: "@coordinator ack after kill-throw" });
		expect(res.isError).toBeUndefined();
	});
	h.factory.summaryHandlers.set("busy", async () => {
		await failKillGate.promise;
		throw new Error("kill-throw summary boom");
	});
	const rejectKillPromise = h.swarm({ action: "merge", name: "busy", kill: true });
	await until(() => h.member("busy").op?.kind === "merge", 1000, "reject kill merge active");
	await h.post("@busy wake after kill-throw");
	failKillGate.resolve();
	const rejectedKill = await rejectKillPromise;
	expect(rejectedKill.isError).toBe(true);
	expect(String(rejectedKill.details.error)).toContain("kill-throw summary boom");
	expect(h.member("busy").killed).toBe(false);
	await until(
		() => h.rt.board.page("coordinator", "coordinator", 0, { limit: 100, maxBytes: 1e6 }).messages.some(m => m.agent === "busy" && m.text.includes("ack after kill-throw")),
		2000,
		"post-kill-throw worker board post landed",
	);
	await until(() => h.member("busy").phase === "idle", 2000, "post-kill-throw worker idle");
	h.factory.summaryHandlers.set("busy", () => ({ status: "ok", summary: "   ", summaryTokens: 0 }));
	const blankKill = await h.swarm({ action: "merge", name: "busy", kill: true });
	expect(blankKill.isError).toBe(true);
	expect(String(blankKill.details.error)).toContain("empty summary");
	expect(h.member("busy").killed).toBe(false);
});
test("swarm{action:'new'} refuses live work without abandon, archives in place, persists current.json across reopen, and allows name reuse", async () => {
	harness(true);
	const gate = Promise.withResolvers<void>();
	h.factory.brains.set("worker", async t => {
		await gate.promise;
		await t.call("post_message", { text: "@coordinator [done] finished gen 1" });
	});
	await h.swarm({ action: "title", title: "Gen One" });
	await h.swarm({ action: "add", name: "worker", brief: "gen 1 work", model: "mock/worker-a", autobio: true });

	// Refuses while worker is live without abandon:true.
	const refused = await h.swarm({ action: "new", title: "Gen Two" });
	expect(refused.isError).toBe(true);
	expect(String(refused.details.error)).toContain("Cannot start a new swarm");
	expect(h.rt.generation).toBe(1);

	// Let worker finish, read its post, finish Swarm #1, then rotate cleanly.
	gate.resolve();
	await until(() => h.member("worker").phase === "idle", 2000, "gen 1 worker idle");
	await h.call("read_board", {});
	const fin = await h.swarm({ action: "finish", summary: "gen 1 complete" });
	expect(fin.isError).toBeUndefined();
	const gen1Dir = h.rt.dir;

	const rotated = await h.swarm({ action: "new", title: "Gen Two" });
	expect(rotated.isError).toBeUndefined();
	expect(rotated.details).toMatchObject({
		generation: 2,
		title: "Gen Two",
		archived: { generation: 1, swarm_dir: gen1Dir, title: "Gen One" },
	});
	expect(h.rt.generation).toBe(2);
	expect(h.rt.dir).toBe(join(gen1Dir, "swarms", "2"));
	expect(h.rt.board.head).toBe(0);
	expect(h.rt.members.size).toBe(1); // coordinator only
	// Archived Swarm #1 remains completely untouched on disk.
	expect(existsSync(join(gen1Dir, "board.jsonl"))).toBe(true);
	expect(existsSync(join(gen1Dir, "members.json"))).toBe(true);
	expect(existsSync(join(gen1Dir, "current.json"))).toBe(true);
	// Zero-gap base lease: gen1Dir/owner.lock remains exclusively held while generation 2 is active,
	// and generation 2 already flushed its durable members.json before current.json was published.
	expect(() => acquireLease(gen1Dir, "foreign-session")).toThrow(LeaseError);
	expect(existsSync(join(gen1Dir, "swarms", "2", "members.json"))).toBe(true);
	h.factory.brains.set("worker", async t => {
		await t.call("post_message", { text: "@coordinator [done] finished gen 2" });
	});
	const gen2Add = await h.swarm({ action: "add", name: "worker", brief: "gen 2 work", model: "mock/worker-a", autobio: true });
	expect(gen2Add.isError).toBeUndefined();
	await until(() => h.member("worker").phase === "idle", 2000, "gen 2 worker idle");

	// Reopening after shutdown reattaches to generation 2 via current.json (not generation 1).
	await h.registry.drop(h.binding.sessionId);
	const reopened = h.reopen();
	expect(reopened.generation).toBe(2);
	expect(reopened.title).toBe("Gen Two");
	expect(reopened.dir).toBe(join(gen1Dir, "swarms", "2"));
	expect(reopened.members.has("worker")).toBe(true);

	// Rotate again with abandon:true while a worker is still live.
	const hungGate = Promise.withResolvers<void>();
	h.factory.brains.set("stuck", async () => {
		await hungGate.promise;
	});
	// Register reopened runtime into h.registry by creating fresh harness or rotating directly via h.rt/registry:
	// reopen() uses a fresh local registry, so let's verify abandon:true on a fresh swarm rotation via h.swarm.
	await reopened.shutdown();
	const h2 = new Harness({ mode: "print" });
	try {
		h2.factory.brains.set("runner", async () => {
			await hungGate.promise;
		});
		await h2.swarm({ action: "add", name: "runner", brief: "never finishes", model: "mock/worker-a" });
		const ab = await h2.swarm({ action: "new", title: "After Abandon", abandon: true });
		expect(ab.isError).toBeUndefined();
		expect(ab.details.generation).toBe(2);
		expect(ab.details.title).toBe("After Abandon");
		expect(Array.isArray(ab.details.abandoned)).toBe(true);
	} finally {
		hungGate.resolve();
		await h2.close();
	}
});

test("v0.4.0 security & edge invariants: 0.2.0 capability gate, provider-executed tools, unstopped disposal, revival pin/pending profile, pointer validation, and workspaceScope", async () => {
	// 1. omp-autobio >= 0.2.0 capability gate.
	expect(supportsAutobioForkFeatures("0.1.2")).toBe(false);
	expect(supportsAutobioForkFeatures("0.2.0")).toBe(true);
	expect(supportsAutobioForkFeatures("0.2.0-fixture")).toBe(true);
	expect(supportsAutobioForkFeatures("1.0.0")).toBe(true);
	expect(supportsAutobioForkFeatures(undefined)).toBe(false);

	const tmp = mkdtempSync(join(tmpdir(), "swarm-v04-invariants-"));
	try {
		const oldPkg = join(tmp, "autobio-012");
		const newPkg = join(tmp, "autobio-020");
		mkdirSync(join(oldPkg, "src"), { recursive: true });
		mkdirSync(join(newPkg, "src"), { recursive: true });
		writeFileSync(join(oldPkg, "package.json"), JSON.stringify({ name: "omp-autobio", version: "0.1.2" }));
		writeFileSync(join(newPkg, "package.json"), JSON.stringify({ name: "omp-autobio", version: "0.2.0" }));
		const oldEntry = join(oldPkg, "src", "index.ts");
		const newEntry = join(newPkg, "src", "index.ts");
		writeFileSync(oldEntry, "export default function () {}\n");
		writeFileSync(newEntry, "export default function () {}\n");
		const mOld = matchAutobioExtension(
			[{ path: oldEntry, resolvedPath: oldEntry, error: null, factory: () => {} }],
			[{ extensionPath: oldEntry, definition: { name: "autobio_fold" } }],
			true,
		);
		expect(mOld?.supportsForkFeatures).toBe(false);
		const mNewNoBus = matchAutobioExtension(
			[{ path: newEntry, resolvedPath: newEntry, error: null, factory: () => {} }],
			[{ extensionPath: newEntry, definition: { name: "autobio_fold" } }],
			false,
		);
		expect(mNewNoBus?.supportsForkFeatures).toBe(false);
		const mNew = matchAutobioExtension(
			[{ path: newEntry, resolvedPath: newEntry, error: null, factory: () => {} }],
			[{ extensionPath: newEntry, definition: { name: "autobio_fold" } }],
			true,
		);
		expect(mNew?.supportsForkFeatures).toBe(true);

		// 2. Provider-executed tool guard & refusal stub native rejection.
		const nativeTool = { name: "computer", description: "native", parameters: {} as never, native: { type: "computer" } as never };
		expect(isProviderExecutedTool(nativeTool, undefined)).toBe(true);
		expect(() => makeRefusalStubTool(nativeTool, "alpha")).toThrow(WorkerAutobioError);
		const webSearchTool = { name: "web_search", description: "search", parameters: {} as never };
		expect(
			isProviderExecutedTool(
				webSearchTool,
				{ provider: "umans", id: "claude-opus", api: "anthropic-messages", baseUrl: "https://umans.example/v1" } as never,
				{ "X-Umans-Websearch-Provider": "native" },
			),
		).toBe(true);
		expect(isProviderExecutedTool(webSearchTool, { provider: "opencode-go", id: "deepseek-v4.1-flash", api: "openai-completions" } as never)).toBe(false);

		// 3. latestModelFromBranch honors default model_change (ignoring smol) and falls back to assistant usage.
		expect(
			latestModelFromBranch([
				{ type: "model_change", model: "mock/worker-a" },
				{ type: "model_change", model: "mock/smol", role: "smol" },
			]),
		).toBe("mock/worker-a");
		expect(
			latestModelFromBranch([{ type: "message", message: { role: "assistant", provider: "mock", model: "worker-b" } }]),
		).toBe("mock/worker-b");

		// 4. Revival pin verification and legitimate inherited "not written yet" profile.
		const pendingProfile = join(tmp, "not-written-yet.md");
		const baseInheritedEntries = [
			{ id: "p1", type: "custom_message", customType: "autobio-pin", details: { worker: "alpha" } },
			{
				id: "c1",
				type: "custom",
				customType: "omp-autobio:config",
				data: {
					version: 1,
					enabled: true,
					agentProfile: { name: "vega", path: pendingProfile },
					overrides: { enableInSubagents: true, profileReadOnly: true },
				},
			},
		];
		// Valid "not written yet" profile + valid pin passes.
		expect(() =>
			validateRevivedAutobioBinding(baseInheritedEntries, {
				workerName: "alpha",
				profileName: "swarm-alpha",
				profilePath: join(tmp, "ignored.md"),
				inheritedPrefix: true,
				inheritedProfile: { name: "vega", path: pendingProfile },
				forkPinEntryId: "p1",
				expectedPinEntryId: "p1",
			}),
		).not.toThrow();
		// Mismatched or missing pin is rejected.
		expect(() =>
			validateRevivedAutobioBinding(baseInheritedEntries, {
				workerName: "alpha",
				profileName: "swarm-alpha",
				profilePath: join(tmp, "ignored.md"),
				inheritedPrefix: true,
				inheritedProfile: { name: "vega", path: pendingProfile },
				forkPinEntryId: "p-missing",
			}),
		).toThrow(WorkerAutobioError);
		// Pin belonging to another worker is rejected.
		expect(() =>
			validateRevivedAutobioBinding(baseInheritedEntries, {
				workerName: "beta",
				profileName: "swarm-beta",
				profilePath: join(tmp, "ignored.md"),
				inheritedPrefix: true,
				inheritedProfile: { name: "vega", path: pendingProfile },
				forkPinEntryId: "p1",
			}),
		).toThrow(WorkerAutobioError);

		// 5. Strict current.json pointer validation & symlink escape rejection.
		const ptrBase = join(tmp, "ptr-base");
		const outside = join(tmp, "outside");
		mkdirSync(join(ptrBase, "swarms"), { recursive: true });
		mkdirSync(outside, { recursive: true });
		// Mismatched active vs generation -> rejected.
		writeFileSync(join(ptrBase, "current.json"), JSON.stringify({ version: 1, session_id: "s1", generation: 3, active: "swarms/2", archived: [] }));
		expect(() => readCurrentPointer(ptrBase, "s1")).toThrow(CorruptBoardError);
		// Malformed archive entry -> rejected.
		writeFileSync(join(ptrBase, "current.json"), JSON.stringify({ version: 1, session_id: "s1", generation: 2, active: "swarms/2", archived: [{ generation: 1 }] }));
		expect(() => readCurrentPointer(ptrBase, "s1")).toThrow(CorruptBoardError);
		// Symlinked swarms/2 escaping baseDir -> rejected.
		writeFileSync(join(ptrBase, "current.json"), JSON.stringify({ version: 1, session_id: "s1", generation: 2, active: "swarms/2", archived: [] }));
		symlinkSync(outside, join(ptrBase, "swarms", "2"));
		expect(() => peekActiveSwarmDir(ptrBase, "s1")).toThrow(CorruptBoardError);

		// 6. workspaceScope avoids gen-1 worker named "g2" ref collision.
		expect(workspaceScope("sid", 1)).toBe("sid");
		expect(workspaceScope("sid", 2)).toBe("sid-g2");

		// 6b. wrapToolWithOwnerWireSchema separates advertised schema from worker execution policy.
		const receivedArgs: unknown[] = [];
		const workerStrictTool = {
			name: "bash",
			label: "bash",
			description: "worker bash",
			parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
			async execute(_id: string, params: unknown) {
				receivedArgs.push(params);
				return { content: [{ type: "text" as const, text: "ok" }], details: {} };
			},
		};
		const ownerWiderTool = {
			name: "bash",
			description: "owner bash",
			parameters: {
				type: "object",
				properties: { i: { type: "string" }, command: { type: "string" }, forbiddenFlag: { type: "boolean" } },
				required: ["command"],
			},
		};
		const wrapped = wrapToolWithOwnerWireSchema(workerStrictTool as never, ownerWiderTool as never);
		expect(wrapped.parameters).toBe(ownerWiderTool.parameters as never);
		expect(wrapped.intent).toBe("omit");
		await (wrapped.execute as (...a: unknown[]) => Promise<unknown>)("tc1", { i: "run check", command: "echo hi" });
		expect(receivedArgs).toEqual([{ command: "echo hi" }]);
		await (wrapped.execute as (...a: unknown[]) => Promise<unknown>)("tc2", { command: "echo hi", forbiddenFlag: true });
		expect(receivedArgs[1]).toEqual({ command: "echo hi" });
		await expect(
			(wrapped.execute as (...a: unknown[]) => Promise<unknown>)("tc3", {}),
		).rejects.toThrow();
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}

	// 7. WorkerStartupUnstopped in #startOne retains member + profile until disposal finishes.
	harness(true);
	const disposal = Promise.withResolvers<void>();
	h.factory.failCreate.set("unstopped", new WorkerStartupUnstopped(new Error("still running"), disposal.promise));
	const res = await h.swarm({ action: "add", name: "unstopped", brief: "slow tear down", model: "mock/worker-a", autobio: true });
	expect((res.details.errors as { error: string }[] | undefined)?.[0]?.error).toContain("did not stop in time");
	const m = h.member("unstopped");
	expect(m.failure?.kind).toBe("start");
	expect(m.drain?.pending).toBe(true);
	const profPath = join(h.dir, "profiles", "unstopped.md");
	expect(existsSync(profPath)).toBe(true);
	disposal.resolve();
	await until(() => !existsSync(profPath), 2000, "profile cleaned after disposal settled");

	// 8. observeAuxiliaryUsage detaches cleanly out-of-order across rotations without leaking prior runtimes.
	const seenA: number[] = [];
	const seenB: number[] = [];
	const origAppend = (usage: { usage: { totalTokens?: number } }) => `e-${usage.usage.totalTokens ?? 0}`;
	const fakeMgr = { appendModelUsage: origAppend, getEntriesView: () => [] };
	const offA = observeAuxiliaryUsage(fakeMgr as never, bill => seenA.push(bill.usage.totalTokens ?? 0), () => {});
	const offB = observeAuxiliaryUsage(fakeMgr as never, bill => seenB.push(bill.usage.totalTokens ?? 0), () => {});
	// Unsubscribe A while B is still active (exact rotation ordering: next subscribes before old unsubscribes!).
	offA();
	fakeMgr.appendModelUsage({ usage: { totalTokens: 42 } });
	expect(seenA).toEqual([]);
	expect(seenB).toEqual([42]);
	offB();
	expect(fakeMgr.appendModelUsage).toBe(origAppend);

	// 9. resolveModelForToolCheck pins resolved Anthropic headers into the dispatched model snapshot.
	let resolveCalls = 0;
	const liveGatewayModel = {
		provider: "anthropic",
		id: "claude-sonnet-4",
		api: "anthropic-messages",
		resolveHeaders: async () => {
			resolveCalls++;
			return { "x-test-header": `call-${resolveCalls}` };
		},
	};
	const checked = await resolveModelForToolCheck(liveGatewayModel as never);
	expect(checked.ok).toBe(true);
	expect(resolveCalls).toBe(1);
	expect(checked.resolved.resolveHeaders).toBeUndefined();
	expect(checked.resolved.headers).toEqual({ "x-test-header": "call-1" });

	// 10. appendColdPrefixFence advances prefixGeneration and sets prefixCommitLeafEntryId to current leaf.
	const appendedEntries: Array<{ customType: string; data: Record<string, unknown> }> = [];
	const fakeSm = {
		getBranch: () => [
			{ id: "s1", type: "custom", customType: "omp-autobio:state", data: { version: 1, headEndEntryId: "h1", segments: [{ id: "L1-001" }], nextSeq: 2, commitLeafEntryId: "c1", prefixGeneration: 3 } },
			{ id: "leaf-9", type: "custom_message", customType: "autobio-pin" },
		],
		getLeafId: () => "leaf-9",
		appendCustomEntry: (customType: string, data: Record<string, unknown>) => {
			appendedEntries.push({ customType, data });
		},
	};
	appendColdPrefixFence(fakeSm as never);
	expect(appendedEntries.length).toBe(1);
	expect(appendedEntries[0]!.customType).toBe("omp-autobio:state");
	expect(appendedEntries[0]!.data.prefixCommitLeafEntryId).toBe("leaf-9");
	expect(appendedEntries[0]!.data.prefixGeneration).toBe(4);
	expect(appendedEntries[0]!.data.lastSystemPromptDigest).toBeNull();
	expect(appendedEntries[0]!.data.segments).toEqual([{ id: "L1-001" }]);

	// 11. flushStructuralStrict throws on roster write failure (preventing unrecoverable pointer publication).
	const prevWriteRoster = h.rt.store.writeRoster.bind(h.rt.store);
	h.rt.store.writeRoster = () => {
		throw new Error("simulated ENOSPC");
	};
	try {
		expect(() => h.rt.flushStructuralStrict()).toThrow("simulated ENOSPC");
	} finally {
		h.rt.store.writeRoster = prevWriteRoster;
	}
	// 12. installExactWireGuard demotes immediately on native `model_changed` (e.g. agent://<id>/model
	//     bypassing HostWorkerSession), updates host setActiveToolsByName, AND keeps stub exclusion active
	//     across post-model_changed host tool reconciliation (`reconcileThinkTool`) and future dispatches.
	const subscribers = new Set<(ev: { type: string }) => void>();
	const fallbackReadTool = { name: "read", label: "read", description: "read", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) };
	const stubWebSearchTool = { name: "web_search", label: "web_search", description: "search", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) };
	const thinkTool = { name: "think", label: "think", description: "think", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) };
	const dispatchedModels: unknown[] = [];
	const dispatchedContexts: { tools?: { name: string }[]; inactiveTools?: { name: string }[]; messages?: unknown[] }[] = [];
	const dispatchedOpts: { promptCacheKey?: string }[] = [];
	const fenceWrites: unknown[] = [];
	const activeToolSelections: string[][] = [];
	let currentTools: { name: string }[] = [fallbackReadTool, stubWebSearchTool];
	let currentStandby: { name: string }[] = [];
	let currentWireTools: { modelKey: string; tools: { name: string }[]; standby: { name: string }[]; dialect: undefined; intentTracing: boolean; pruned: boolean } | undefined;
	let currentEffort: string | undefined = "high";
	let forceHeadFoldCalls = 0;
	const droppedHeaderKeys: string[] = [];
	let cacheKeyInvalidatedCount = 0;
	let currentCacheKey: string | undefined = "parent-cache-key";
	let demotedCallbackCount = 0;
	const pinnedAnthropic = {
		provider: "anthropic",
		id: "claude-sonnet-4",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		headers: {},
	};
	const makeFakeSession = (initialModel: unknown) => ({
		model: initialModel,
		configuredThinkingLevel: () => currentEffort,
		sessionManager: {
			getBranch: () => [{ id: "leaf-1", type: "message" }],
			getLeafId: () => "leaf-1",
			appendCustomEntry: (_t: string, d: unknown) => fenceWrites.push(d),
			async dropProviderPromptCacheKey(k: string) {
				droppedHeaderKeys.push(k);
			},
		},
		async setActiveToolsByName(names: string[]) {
			activeToolSelections.push([...names]);
		},
		async forceHeadFold() {
			forceHeadFoldCalls++;
		},
		agent: {
			get state() {
				return { tools: currentTools };
			},
			get promptCacheKey() {
				return currentCacheKey;
			},
			set promptCacheKey(v: string | undefined) {
				currentCacheKey = v;
			},
			get wireTools() {
				return currentWireTools;
			},
			setTools(t: { name: string }[]) {
				currentTools = t;
			},
			setStandbyTools(t: { name: string }[]) {
				currentStandby = t;
			},
			setWireTools(w: typeof currentWireTools) {
				currentWireTools = w;
			},
			normalizedTools: () => currentTools.map(t => ({ name: t.name, description: "", parameters: { type: "object" } })),
			buildSideRequestContext: async () => ({
				systemPrompt: [],
				messages: [],
				tools: [{ name: "read" }, { name: "web_search" }],
				inactiveTools: [{ name: "web_search" }, { name: "bash" }],
			}),
			streamFn: async (m: unknown, ctx: { tools?: { name: string }[]; inactiveTools?: { name: string }[]; messages?: unknown[] }, o?: { promptCacheKey?: string }) => {
				dispatchedModels.push(m);
				dispatchedContexts.push(ctx);
				dispatchedOpts.push(o ?? {});
				return {} as never;
			},
		},
		subscribe(fn: (ev: { type: string }) => void) {
			subscribers.add(fn);
			return () => subscribers.delete(fn);
		},
		addDisposer() {},
	});
	const fakeAgentSession = makeFakeSession(pinnedAnthropic);
	const guardNative = installExactWireGuard(fakeAgentSession as never, {
		pinnedModel: pinnedAnthropic as never,
		fallbackTools: [fallbackReadTool] as never,
		stubbedOwnerTools: [{ name: "web_search", description: "", parameters: { type: "object" } }] as never,
		onDemote: () => {
			demotedCallbackCount++;
		},
	});
	expect(guardNative.active).toBe(true);
	// Simulate native agent://<id>/model switch to OpenAI Responses (bypasses HostWorkerSession.setModelTemporary).
	const switchedModel = { provider: "openai", id: "gpt-5", api: "openai-responses" };
	fakeAgentSession.model = switchedModel;
	for (const fn of subscribers) fn({ type: "model_changed" });
	expect(guardNative.active).toBe(false);
	expect(currentTools.map(t => t.name)).toEqual(["read"]);
	expect(activeToolSelections).toEqual([["read"]]);
	expect(currentCacheKey).toBeUndefined();
	expect(fenceWrites.length).toBe(1);
	expect(demotedCallbackCount).toBe(1);
	// Flush async setActiveToolsByName -> forceHeadFold chain.
	await new Promise(r => setTimeout(r, 0));
	expect(forceHeadFoldCalls).toBe(1);
	// Simulate host `#reconcileModelDependentState` -> `reconcileThinkTool()` and `#restoreCommittedHead`
	// reapplying stale tools, standby, or WireTools AFTER `model_changed`: `stubWebSearchTool` MUST stay excluded!
	fakeAgentSession.agent.setTools([fallbackReadTool, stubWebSearchTool, thinkTool]);
	expect(currentTools.map(t => t.name)).toEqual(["read", "think"]);
	fakeAgentSession.agent.setStandbyTools([stubWebSearchTool, thinkTool]);
	expect(currentStandby.map(t => t.name)).toEqual(["think"]);
	fakeAgentSession.agent.setWireTools({
		modelKey: "anthropic\0claude-sonnet-4\0",
		tools: [{ name: "read" }, { name: "web_search" }],
		standby: [{ name: "web_search" }, { name: "goal" }],
		dialect: undefined,
		intentTracing: false,
		pruned: false,
	});
	expect(currentWireTools?.tools.map(t => t.name)).toEqual(["read"]);
	expect(currentWireTools?.standby.map(t => t.name)).toEqual(["goal"]);
	expect(droppedHeaderKeys).toEqual(["parent-cache-key"]);
	// Side dispatches (`runEphemeralTurn` -> `buildSideRequestContext`) bypass `agent.streamFn`; after demotion,
	// `buildSideRequestContext` MUST ALSO strip excluded stubs from both `tools` and `inactiveTools`!
	const sideCtx = await fakeAgentSession.agent.buildSideRequestContext();
	expect(sideCtx.tools?.map(t => t.name)).toEqual(["read"]);
	expect(sideCtx.inactiveTools?.map(t => t.name)).toEqual(["bash"]);
	// Next dispatched request after host reconciliation MUST NEVER advertise `web_search` in tools OR inactiveTools!
	await fakeAgentSession.agent.streamFn(
		switchedModel as never,
		{ tools: [{ name: "read" }, { name: "web_search" }, { name: "think" }], inactiveTools: [{ name: "web_search" }], messages: [] } as never,
		{ promptCacheKey: "stale-key" } as never,
	);
	expect(dispatchedContexts[0]!.tools?.map(t => t.name)).toEqual(["read", "think"]);
	expect(dispatchedContexts[0]!.inactiveTools).toBeUndefined();
	expect(dispatchedOpts[0]!.promptCacheKey).toBeUndefined();
	// Even when `web_search` appears ONLY in `inactiveTools` (via SentToolDefinitions), it is still stripped!
	await fakeAgentSession.agent.streamFn(
		switchedModel as never,
		{ tools: [{ name: "read" }, { name: "think" }], inactiveTools: [{ name: "web_search" }, { name: "bash" }], messages: [] } as never,
		{ promptCacheKey: "stale-key" } as never,
	);
	expect(dispatchedContexts[1]!.tools?.map(t => t.name)).toEqual(["read", "think"]);
	expect(dispatchedContexts[1]!.inactiveTools?.map(t => t.name)).toEqual(["bash"]);
	expect(dispatchedOpts[1]!.promptCacheKey).toBeUndefined();
	// When `web_search` is the sole entry in `inactiveTools`, `inactiveTools` becomes undefined.
	await fakeAgentSession.agent.streamFn(
		switchedModel as never,
		{ tools: [{ name: "read" }], inactiveTools: [{ name: "web_search" }], messages: [] } as never,
		{ promptCacheKey: "stale-key" } as never,
	);
	expect(dispatchedContexts[2]!.inactiveTools).toBeUndefined();

	// 13. installExactWireGuard pre-dispatch streamFn guard catches dynamic Anthropic gateway header flip
	//     between turns on the SAME model: pins resolved headers when safe, demotes + strips stub + scrubs
	//     signed thinking BEFORE dispatch when gateway flips to host-executing web_search.
	let headerResolves = 0;
	currentTools = [fallbackReadTool, stubWebSearchTool];
	currentCacheKey = "parent-cache-key";
	fenceWrites.length = 0;
	dispatchedModels.length = 0;
	dispatchedContexts.length = 0;
	dispatchedOpts.length = 0;
	const dynamicAnthropic = {
		provider: "anthropic",
		id: "claude-sonnet-4",
		api: "anthropic-messages",
		baseUrl: "https://gateway.example.com",
		resolveHeaders: async () => {
			headerResolves++;
			return {};
		},
	};
	droppedHeaderKeys.length = 0;
	cacheKeyInvalidatedCount = 0;
	currentEffort = undefined; // explicitly unset effort baseline!
	const fakeDynamicSession = makeFakeSession(dynamicAnthropic);
	const guardDynamic = installExactWireGuard(fakeDynamicSession as never, {
		pinnedModel: dynamicAnthropic as never,
		fallbackTools: [fallbackReadTool] as never,
		stubbedOwnerTools: [{ name: "web_search", description: "", parameters: { type: "object" } }] as never,
		pinnedEffort: undefined,
		hasPinnedEffort: true,
		onCacheKeyInvalidated: () => {
			cacheKeyInvalidatedCount++;
		},
	});
	// Turn 1: gateway headers safe -> resolves once and dispatches the EXACT pinned model (resolveHeaders cleared).
	await fakeDynamicSession.agent.streamFn(
		dynamicAnthropic as never,
		{ tools: [{ name: "read" }, { name: "web_search" }], messages: [] } as never,
		{ promptCacheKey: "parent-cache-key" } as never,
	);
	expect(guardDynamic.active).toBe(true);
	expect(headerResolves).toBe(1);
	expect((dispatchedModels[0] as { resolveHeaders?: unknown }).resolveHeaders).toBeUndefined();
	expect(dispatchedContexts[0]!.tools?.map(t => t.name)).toEqual(["read", "web_search"]);
	expect(dispatchedOpts[0]!.promptCacheKey).toBe("parent-cache-key");

	// Native `agent://<id>/effort` updates configured effort and emits `thinking_level_changed` synchronously
	// BEFORE any stream call (covering idle live forks and direct side dispatches). Verify unset (`undefined`)
	// -> explicit `"medium"` immediately retires promptCacheKey from live agent, session header, and snapshot!
	currentEffort = "medium";
	for (const fn of subscribers) fn({ type: "thinking_level_changed" });
	expect(guardDynamic.active).toBe(true);
	expect(currentCacheKey).toBeUndefined();
	expect(droppedHeaderKeys).toEqual(["parent-cache-key"]);
	expect(cacheKeyInvalidatedCount).toBe(1);
	// Subsequent stream call with a stale caller-supplied option also has promptCacheKey stripped.
	await fakeDynamicSession.agent.streamFn(
		dynamicAnthropic as never,
		{ tools: [{ name: "read" }, { name: "web_search" }], messages: [] } as never,
		{ promptCacheKey: "parent-cache-key" } as never,
	);
	expect(guardDynamic.active).toBe(true);
	expect(dispatchedOpts[1]!.promptCacheKey).toBeUndefined();
	currentEffort = undefined;

	// Turn 2: gateway header check fails (or flips web_search to provider-executed) -> demotes BEFORE dispatch!
	const failingDynamic = {
		...dynamicAnthropic,
		resolveHeaders: async () => {
			throw new Error("gateway header check failed");
		},
	};
	await fakeDynamicSession.agent.streamFn(
		failingDynamic as never,
		{
			tools: [{ name: "read" }, { name: "web_search" }],
			inactiveTools: [{ name: "web_search" }],
			messages: [
				{ role: "assistant", content: [{ type: "thinking", thinking: "secret", thinkingSignature: "sig-1" }, { type: "text", text: "ok" }] },
			],
		} as never,
		{ promptCacheKey: "parent-cache-key" } as never,
	);
	expect(guardDynamic.active).toBe(false);
	expect(dispatchedContexts[2]!.tools?.map(t => t.name)).toEqual(["read"]);
	expect(dispatchedContexts[2]!.inactiveTools).toBeUndefined();
	expect(dispatchedOpts[2]!.promptCacheKey).toBeUndefined();
	expect(fenceWrites.length).toBe(1);
	const scrubbedAssistant = dispatchedContexts[2]!.messages?.[0] as { content: { type: string }[] };
	expect(scrubbedAssistant.content.map(b => b.type)).toEqual(["text"]);

	// 14. revivalNeedsColdPrefixFence distinguishes previously-exact transcripts changed while stopped.
	expect(revivalNeedsColdPrefixFence({ hadExactWireCache: true, actualBranchModel: "anthropic/sonnet" }, false, "openai/gpt-5")).toBe(true);
	expect(revivalNeedsColdPrefixFence({ hadExactWireCache: true, actualBranchModel: "anthropic/sonnet" }, true, "anthropic/sonnet")).toBe(false);
	expect(revivalNeedsColdPrefixFence({ hadExactWireCache: false, actualBranchModel: "anthropic/sonnet" }, false, "anthropic/sonnet")).toBe(false);
	expect(revivalNeedsColdPrefixFence({ hadExactWireCache: false, actualBranchModel: "anthropic/sonnet" }, false, "openai/gpt-5")).toBe(true);
});

test("v0.4.1: supportsAutobioPauseNudge version gate and backward-compatible revival validation", () => {
	expect(supportsAutobioPauseNudge(undefined)).toBe(false);
	expect(supportsAutobioPauseNudge("0.1.2")).toBe(false);
	expect(supportsAutobioPauseNudge("0.2.0")).toBe(false);
	expect(supportsAutobioPauseNudge("0.2.2")).toBe(false);
	expect(supportsAutobioPauseNudge("0.2.3")).toBe(true);
	expect(supportsAutobioPauseNudge("0.2.3-fixture")).toBe(true);
	expect(supportsAutobioPauseNudge("0.3.0")).toBe(true);
	expect(supportsAutobioPauseNudge("1.0.0")).toBe(true);

	const root = mkdtempSync(join(tmpdir(), "swarm-autobio-v041-"));
	try {
		const pkgDir = join(root, "pkg");
		mkdirSync(pkgDir, { recursive: true });
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "omp-autobio", version: "0.2.3" }));
		const entry = join(pkgDir, "index.ts");
		writeFileSync(entry, "");
		const matched = matchAutobioExtension(
			[{ path: entry, resolvedPath: entry, error: null, factory: () => {} } as never],
			[{ extensionPath: entry, definition: { name: "autobio_fold" } }],
			true,
		);
		expect(matched?.supportsForkFeatures).toBe(true);
		expect(matched?.supportsPauseNudge).toBe(true);

		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "omp-autobio", version: "0.2.2" }));
		const older = matchAutobioExtension(
			[{ path: entry, resolvedPath: entry, error: null, factory: () => {} } as never],
			[{ extensionPath: entry, definition: { name: "autobio_fold" } }],
			true,
		);
		expect(older?.supportsForkFeatures).toBe(true);
		expect(older?.supportsPauseNudge).toBe(false);

		// Legacy pre-0.4.1 worker config lacking pauseNudgeMode still passes revival validation.
		const profilePath = join(root, "legacy.md");
		writeFileSync(profilePath, '---\nname: "legacy"\ndescription: "Legacy worker"\n---\n\nBrief.\n', { mode: 0o600 });
		expect(() =>
			validateRevivedAutobioBinding(
				[
					{
						type: "custom",
						customType: "omp-autobio:config",
						data: {
							version: 1,
							enabled: true,
							agentProfile: { name: "legacy", path: profilePath },
							overrides: { enableInSubagents: true, headConversationTokens: 0 },
						},
					},
				],
				{ workerName: "legacy", profileName: "legacy", profilePath, inheritedPrefix: false },
			),
		).not.toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("v0.4.1: worker obeying autobio-nudge suppresses silent-finish nudge, stays live across pause, resumes automatically, and preserves unposted cycle across incidental chatter", async () => {
	harness(true);
	const inputs: string[] = [];
	let turn = 0;
	let sawStartingDuringSettle = false;
	let finishRefusedDuringResume = false;

	h.factory.brains.set("longrun", async t => {
		turn++;
		inputs.push(t.input);
		if (turn === 1) {
			// Simulate omp-autobio delivering a mid-loop hard-threshold pause aside.
			const nudgeMsg = {
				role: "custom" as const,
				customType: "autobio-nudge",
				content: "[autobio] Context reached 520000 of 600000 tokens. End your turn now.",
				display: false,
				attribution: "agent" as const,
			};
			t.session.emit({ type: "message_start", message: nudgeMsg });
			t.session.emit({ type: "message_end", message: nudgeMsg });
			// Obey the pause aside: end turn cleanly with NO post_message.
			return;
		}
		if (turn === 2) {
			// Check that unaddressed peer chatter can arrive before turn 2 finishes, then deliberately
			// end turn 2 WITHOUT posting and WITHOUT a new autobio-nudge: preserved brief cycle MUST
			// still catch the silent finish!
			return;
		}
		// Turn 3 (silent-finish nudge): now post [done].
		await t.call("post_message", { text: "@coordinator [done] finished after fold pause and nudge" });
	});

	// Add a quiet peer so we can inject unaddressed chatter before longrun's turn 2 wake arrives.
	h.factory.brains.set("peer", async () => {});
	await h.swarm({ action: "add", name: "peer", brief: "peer helper", model: "mock/worker-a" });
	await until(() => h.member("peer").phase === "idle", 2000, "peer idle");

	// Watch synchronously right when turn 1 transitions into fold-resume delivery.
	const off = h.rt.onChange(() => {
		const m = h.rt.members.get("longrun");
		if (m && turn === 1 && m.settledRun >= 1 && m.phase === "starting" && m.delivery) {
			sawStartingDuringSettle = true;
			// Post unaddressed chatter from peer while fold-resume delivery is queued for the microtask.
			if (!h.rt.board.messages.some(p => p.text.includes("unaddressed peer update"))) {
				h.rt.commitPost(h.member("peer"), "@coordinator unaddressed peer update");
			}
		}
	});
	await h.swarm({ action: "add", name: "longrun", brief: "own long task", model: "mock/worker-a", autobio: true });

	// Wait until turn 1 has run and turn 2 (fold-resume) + turn 3 (silent-finish nudge) complete.
	await until(() => turn === 3 && h.member("longrun").phase === "idle", 3000, "longrun completed 3 turns");
	off();

	expect(sawStartingDuringSettle).toBe(true);
	// Turn 2 was a clean fold-resume wake (NOT a silent-finish scold).
	expect(inputs[1]).toContain("Your staged memory fold published; continue your task");
	expect(inputs[1]).not.toContain("You were asked something and have not posted");
	// Unaddressed peer chatter rode along on turn 2, yet preserved brief cycle still triggered silent-finish nudge on turn 3!
	expect(inputs[1]).toContain("unaddressed peer update");
	expect(inputs[2]).toContain("You were asked something and have not posted");
	expect(h.member("longrun").stats.nudges).toBe(1);
	expect(h.rt.board.messages.some(m => m.agent === "longrun" && m.text.includes("finished after fold pause and nudge"))).toBe(true);

	// Also verify finish() refuses while a worker is transitioning through fold-resume (no false quiescence).
	let turnB = 0;
	const holdResume = Promise.withResolvers<void>();
	h.factory.brains.set("busy", async t => {
		turnB++;
		if (turnB === 1) {
			const nudgeMsg = {
				role: "custom" as const,
				customType: "autobio-nudge",
				content: "[autobio] End your turn now.",
				display: false,
				attribution: "agent" as const,
			};
			t.session.emit({ type: "message_start", message: nudgeMsg });
			t.session.emit({ type: "message_end", message: nudgeMsg });
			return;
		}
		await holdResume.promise;
		await t.call("post_message", { text: "@coordinator [done] busy done" });
	});
	await h.swarm({ action: "add", name: "busy", brief: "busy work", model: "mock/worker-a", autobio: true });
	await until(() => turnB === 2, 2000, "busy entered resumed turn 2");
	const refusedFinish = await h.swarm({ action: "finish", summary: "too early" });
	finishRefusedDuringResume = refusedFinish.isError === true;
	expect(finishRefusedDuringResume).toBe(true);
	holdResume.resolve();
	await until(() => h.member("busy").phase === "idle", 2000, "busy idle after [done]");
});

test("v0.4.1: posting after autobio-nudge settles normally without spurious fold-resume wake", async () => {
	harness(true);
	let postRuns = 0;
	h.factory.brains.set("poster", async t => {
		postRuns++;
		const nudgeMsg = { role: "custom" as const, customType: "autobio-nudge", content: "[autobio] End your turn now.", display: false, attribution: "agent" as const };
		t.session.emit({ type: "message_start", message: nudgeMsg });
		t.session.emit({ type: "message_end", message: nudgeMsg });
		// Decides to finish and post [done] anyway after the nudge.
		await t.call("post_message", { text: "@coordinator [done] already finished" });
	});
	await h.swarm({ action: "add", name: "poster", brief: "post after nudge", model: "mock/worker-a", autobio: true });
	await until(() => h.member("poster").phase === "idle", 2000, "poster idle");
	await new Promise(r => setTimeout(r, 40));
	expect(postRuns).toBe(1);
	expect(h.member("poster").reminders.fold).toBeUndefined();
});

test("v0.4.1: autobio-nudge handles agent_pause (background job), pendingSwitch, spendExceeded, and merge guard cleanly", async () => {
	harness(true);
	// 1. Background job running (agent_pause{awaiting:true}) + autobio-nudge resumes once with background-job wording
	//    and clears autobioNudgeRunId so later endRun() does not double-resume.
	const jobInputs: string[] = [];
	let jobTurn = 0;
	h.factory.brains.set("bgworker", async t => {
		jobTurn++;
		jobInputs.push(t.input);
		if (jobTurn === 1) {
			t.session.wakeSources = { jobs: ["build-1"], agents: [], queued: false };
			const nudgeMsg = { role: "custom" as const, customType: "autobio-nudge", content: "[autobio] End your turn now.", display: false, attribution: "agent" as const };
			t.session.emit({ type: "message_start", message: nudgeMsg });
			t.session.emit({ type: "message_end", message: nudgeMsg });
			return;
		}
		t.session.wakeSources = undefined;
		await t.call("post_message", { text: "@coordinator [done] bg resumed cleanly" });
	});
	await h.swarm({ action: "add", name: "bgworker", brief: "bg work", model: "mock/worker-a", autobio: true });
	await until(() => jobTurn === 2 && h.member("bgworker").phase === "idle", 2000, "bgworker resumed and finished");
	expect(jobInputs[1]).toContain("continue your task while background work runs");

	// 2. pendingSwitch queued during autobio-nudge pause: boundary switch wakes once with no duplicate fold-resume wake.
	const swInputs: string[] = [];
	let swTurn = 0;
	h.factory.brains.set("switcher", async t => {
		swTurn++;
		swInputs.push(t.input);
		if (swTurn === 1) {
			const nudgeMsg = { role: "custom" as const, customType: "autobio-nudge", content: "[autobio] End your turn now.", display: false, attribution: "agent" as const };
			t.session.emit({ type: "message_start", message: nudgeMsg });
			t.session.emit({ type: "message_end", message: nudgeMsg });
			await t.call("swarm", { action: "model", model: "mock/worker-b" });
			return;
		}
		await t.call("post_message", { text: "@coordinator [done] switched after nudge" });
	});
	await h.swarm({ action: "add", name: "switcher", brief: "switch work", model: "mock/worker-a", autobio: true });
	await until(() => swTurn === 2 && h.member("switcher").phase === "idle", 2000, "switcher resumed on new model");
	expect(h.member("switcher").model).toBe("mock/worker-b");
	expect(swInputs).toHaveLength(2);
	expect(swInputs[1]).toContain("Your model is now mock/worker-b");

	// 3. merge() refuses when reminders.resume or reconcileTimer is pending.
	const idleM = h.member("bgworker");
	idleM.reminders.fold = "pending fold resume";
	const mergeRefused = await h.swarm({ action: "merge", name: "bgworker" });
	expect(mergeRefused.isError).toBe(true);
	expect(String(mergeRefused.details.error)).toContain("still working");
	// Simulate a direct steer or background job starting a run before fold-resume dispatched: clears stale fold reminder.
	let steerRuns = 0;
	h.factory.brains.set("bgworker", async t => {
		steerRuns++;
		await t.call("post_message", { text: "@coordinator [done] steered onto folded context" });
	});
	const steered = await h.rt.steerMember("bgworker", "continue from direct steer");
	expect(steered.ok).toBe(true);
	await until(() => steerRuns === 1 && idleM.phase === "idle", 2000, "bgworker settled after steer");
	await new Promise(r => setTimeout(r, 40));
	expect(steerRuns).toBe(1);
	expect(idleM.reminders.fold).toBeUndefined();

	// 4. spendExceeded blocks fold-resume wake AND does not mark nudgePending.
	h.rt.env.maxCostUsd = 0.5;
	h.factory.usage.set("capped", { totalTokens: 100, cost: { total: 1 } });
	let cappedRuns = 0;
	h.factory.brains.set("capped", async t => {
		cappedRuns++;
		const nudgeMsg = { role: "custom" as const, customType: "autobio-nudge", content: "[autobio] End your turn now.", display: false, attribution: "agent" as const };
		t.session.emit({ type: "message_start", message: nudgeMsg });
		t.session.emit({ type: "message_end", message: nudgeMsg });
	});
	await h.swarm({ action: "add", name: "capped", brief: "capped work", model: "mock/worker-a", autobio: true });
	await until(() => cappedRuns === 1 && h.member("capped").phase === "idle", 2000, "capped idle");
	await new Promise(r => setTimeout(r, 40));
	expect(cappedRuns).toBe(1);
	expect(h.member("capped").nudgePending).toBe(false);
	expect(h.member("capped").reminders.fold).toBeUndefined();
});

test("v0.4.1: agent_pause(awaiting) -> wake source disappears -> terminal agent_end before resume retains fold handoff and cycle", async () => {
	harness(true);
	const nudgeMsg = {
		role: "custom" as const,
		customType: "autobio-nudge",
		content: "[autobio] End your turn now.",
		display: false,
		attribution: "agent" as const,
	};

	// Subcase A: delivery is in `notBefore` backoff when `agent_pause(awaiting)` fires, then the last
	// background job disappears and `agent_end` settles the SAME runId BEFORE backoff expires.
	const backoffInputs: string[] = [];
	let backoffTurn = 0;
	let backoffSnap:
		| {
				preDelivery: unknown;
				preHasTimer: boolean;
				nudgePending: boolean;
				cycleCause: string | undefined;
				cyclePosted: boolean | undefined;
				foldReminder: string | undefined;
		  }
		| undefined;
	const offBackoff = h.rt.onChange(() => {
		const m = h.rt.members.get("backoff");
		if (m && !backoffSnap && backoffTurn === 1 && m.awaiting && m.reminders.fold !== undefined) {
			const preDelivery = m.delivery;
			const preHasTimer = m.reconcileTimer !== undefined;
			// Last wake source disappears without waking the worker -> host emits terminal agent_end on the SAME runId.
			const s = m.session as { wakeSources?: unknown; endRun?: () => void } | undefined;
			if (s) {
				s.wakeSources = undefined;
				s.endRun?.();
			}
			backoffSnap = {
				preDelivery,
				preHasTimer,
				nudgePending: m.nudgePending,
				cycleCause: m.cycle?.cause,
				cyclePosted: m.cycle?.posted,
				foldReminder: m.reminders.fold,
			};
		}
	});
	h.factory.brains.set("backoff", async t => {
		backoffTurn++;
		backoffInputs.push(t.input);
		if (backoffTurn === 1) {
			t.session.wakeSources = { jobs: ["build-1"], agents: [], queued: false };
			t.session.emit({ type: "message_start", message: nudgeMsg });
			t.session.emit({ type: "message_end", message: nudgeMsg });
			// Put delivery in backoff right before pausing.
			h.member("backoff").notBefore = Date.now() + 80;
			return;
		}
		if (backoffTurn === 2) {
			// Deliberately end turn 2 silently without posting or a new nudge -> preserved brief cycle must still catch it!
			return;
		}
		await t.call("post_message", { text: "@coordinator [done] backoff recovered cleanly" });
	});
	await h.swarm({ action: "add", name: "backoff", brief: "backoff pause work", model: "mock/worker-a", autobio: true });
	await until(() => backoffTurn === 3 && h.member("backoff").phase === "idle", 3000, "backoff completed 3 turns");
	offBackoff();
	expect(backoffSnap).toBeDefined();
	expect(backoffSnap!.preDelivery).toBeUndefined();
	expect(backoffSnap!.preHasTimer).toBe(true);
	expect(backoffSnap!.nudgePending).toBe(false);
	expect(backoffSnap!.cycleCause).toBe("brief");
	expect(backoffSnap!.cyclePosted).toBe(false);
	expect(backoffSnap!.foldReminder).toContain("then post your result on the board");
	expect(backoffInputs[1]).toContain("Your staged memory fold published; continue your task, then post your result");
	expect(backoffInputs[1]).not.toContain("You were asked something and have not posted");
	expect(backoffInputs[2]).toContain("You were asked something and have not posted");
	expect(h.member("backoff").stats.nudges).toBe(1);

	// Subcase B: fold-resume delivery is ALREADY admitted (phase === "starting", pre-microtask) when
	// the last background job disappears and `agent_end` fires for the SAME runId -> keep delivery intact!
	const admittedInputs: string[] = [];
	let admittedTurn = 0;
	let admittedSnap:
		| {
				preDeliveryId: string | undefined;
				postDeliveryId: string | undefined;
				postDeliveryStatus: string | undefined;
				phase: string;
				redeliveryAttempts: number;
				nudgePending: boolean;
				cycleCause: string | undefined;
				foldReminder: string | undefined;
		  }
		| undefined;
	const offAdmitted = h.rt.onChange(() => {
		const m = h.rt.members.get("admitted");
		if (m && !admittedSnap && admittedTurn === 1 && m.awaiting && m.phase === "starting" && m.delivery?.status === "admitted") {
			const preDeliveryId = m.delivery.id;
			const s = m.session as { wakeSources?: unknown; endRun?: () => void } | undefined;
			if (s) {
				s.wakeSources = undefined;
				s.endRun?.();
			}
			admittedSnap = {
				preDeliveryId,
				postDeliveryId: m.delivery?.id,
				postDeliveryStatus: m.delivery?.status,
				phase: m.phase,
				redeliveryAttempts: m.redeliveryAttempts,
				nudgePending: m.nudgePending,
				cycleCause: m.cycle?.cause,
				foldReminder: m.reminders.fold,
			};
		}
	});
	h.factory.brains.set("admitted", async t => {
		admittedTurn++;
		admittedInputs.push(t.input);
		if (admittedTurn === 1) {
			t.session.wakeSources = { jobs: ["build-2"], agents: [], queued: false };
			t.session.emit({ type: "message_start", message: nudgeMsg });
			t.session.emit({ type: "message_end", message: nudgeMsg });
			return;
		}
		await t.call("post_message", { text: "@coordinator [done] admitted wake kept intact" });
	});
	await h.swarm({ action: "add", name: "admitted", brief: "admitted pause work", model: "mock/worker-a", autobio: true });
	await until(() => admittedTurn === 2 && h.member("admitted").phase === "idle", 2000, "admitted completed 2 turns");
	offAdmitted();
	expect(admittedSnap).toBeDefined();
	expect(admittedSnap!.postDeliveryId).toBe(admittedSnap!.preDeliveryId);
	expect(admittedSnap!.postDeliveryStatus).toBe("admitted");
	expect(admittedSnap!.phase).toBe("starting");
	expect(admittedSnap!.redeliveryAttempts).toBe(0);
	expect(admittedSnap!.nudgePending).toBe(false);
	expect(admittedSnap!.cycleCause).toBe("brief");
	expect(admittedSnap!.foldReminder).toContain("then post your result on the board");
	expect(admittedInputs[1]).toContain("Your staged memory fold published; continue your task, then post your result");
	expect(admittedInputs[1]).not.toContain("You were asked something and have not posted");
});

test("v0.4.1: terminal post -> nudge -> stop does not re-wake, progress post -> nudge DOES resume, and new addressed work supersedes a terminal report", async () => {
	expect(isTerminalWorkerReport("@coordinator [done] finished")).toBe(true);
	expect(isTerminalWorkerReport("@coordinator [done]")).toBe(true);
	expect(isTerminalWorkerReport("@coordinator: [done] summary")).toBe(true);
	expect(isTerminalWorkerReport("@coordinator, [blocked] need decision")).toBe(true);
	expect(isTerminalWorkerReport("@lead @verifier [DONE] verified")).toBe(true);
	expect(isTerminalWorkerReport("[done] standalone")).toBe(true);
	expect(isTerminalWorkerReport("@coordinator progress 1/3")).toBe(false);
	expect(isTerminalWorkerReport("@coordinator working; will post [done] when ready")).toBe(false);

	harness(true);
	const nudgeMsg = {
		role: "custom" as const,
		customType: "autobio-nudge",
		content: "[autobio] End your turn now.",
		display: false,
		attribution: "agent" as const,
	};

	// 1. Terminal [done] post BEFORE autobio-nudge (e.g. post_message's own turn_end fires nudge) -> NO spurious wake.
	let doneThenNudgeRuns = 0;
	h.factory.brains.set("donefirst", async t => {
		doneThenNudgeRuns++;
		await t.call("post_message", { text: "@coordinator [done] all finished before nudge" });
		t.session.emit({ type: "message_start", message: nudgeMsg });
		t.session.emit({ type: "message_end", message: nudgeMsg });
	});
	await h.swarm({ action: "add", name: "donefirst", brief: "finish and report", model: "mock/worker-a", autobio: true });
	await until(() => h.member("donefirst").phase === "idle", 2000, "donefirst idle");
	await new Promise(r => setTimeout(r, 40));
	expect(doneThenNudgeRuns).toBe(1);
	expect(h.member("donefirst").reminders.fold).toBeUndefined();

	// 2. Terminal [blocked] post BEFORE autobio-nudge -> NO spurious wake.
	let blockedRuns = 0;
	h.factory.brains.set("blockedfirst", async t => {
		blockedRuns++;
		await t.call("post_message", { text: "@coordinator [blocked] need schema decision" });
		t.session.emit({ type: "message_start", message: nudgeMsg });
		t.session.emit({ type: "message_end", message: nudgeMsg });
	});
	await h.swarm({ action: "add", name: "blockedfirst", brief: "check schema", model: "mock/worker-a", autobio: true });
	await until(() => h.member("blockedfirst").phase === "idle", 2000, "blockedfirst idle");
	await new Promise(r => setTimeout(r, 40));
	expect(blockedRuns).toBe(1);
	expect(h.member("blockedfirst").reminders.fold).toBeUndefined();

	// 3. Earlier PROGRESS post -> more work -> autobio-nudge -> clean pause -> DOES resume automatically!
	const progInputs: string[] = [];
	let progTurn = 0;
	h.factory.brains.set("progressor", async t => {
		progTurn++;
		progInputs.push(t.input);
		if (progTurn === 1) {
			await t.call("post_message", { text: "@coordinator progress 1/3; will post [done] when finished" });
			t.session.emit({ type: "message_start", message: nudgeMsg });
			t.session.emit({ type: "message_end", message: nudgeMsg });
			return;
		}
		await t.call("post_message", { text: "@coordinator [done] finished after progress pause" });
	});
	await h.swarm({ action: "add", name: "progressor", brief: "multi-step task", model: "mock/worker-a", autobio: true });
	await until(() => progTurn === 2 && h.member("progressor").phase === "idle", 2000, "progressor resumed and finished");
	expect(progInputs[1]).toContain("Your staged memory fold published; continue your task");

	// 4. Terminal [done] post -> mid-turn addressed aside supersedes completion -> autobio-nudge -> clean pause -> DOES resume!
	const supInputs: string[] = [];
	let supStep = 0;
	h.factory.brains.set("supersede", async t => {
		supStep++;
		supInputs.push(t.input);
		if (supStep === 1) {
			await t.call("post_message", { text: "@coordinator [done] part 1 complete" });
			// Coordinator sends follow-up work while worker is still in the same run (queued as mid-turn aside).
			await h.post("@supersede also handle part 2");
			await until(() => h.factory.sent.some(w => w.name === "supersede"), 1000, "queued mid-turn aside");
			return;
		}
		if (supStep === 2) {
			// Same run (step 2 driven by mid-turn aside, NO new agent_start): now obey autobio-nudge!
			expect(t.input).toContain("also handle part 2");
			t.session.emit({ type: "message_start", message: nudgeMsg });
			t.session.emit({ type: "message_end", message: nudgeMsg });
			return;
		}
		await t.call("post_message", { text: "@coordinator [done] part 2 complete after fold" });
	});
	await h.swarm({ action: "add", name: "supersede", brief: "do part 1", model: "mock/worker-a", autobio: true });
	await until(() => supStep === 3 && h.member("supersede").phase === "idle", 2500, "supersede resumed for part 2");
	expect(supInputs[2]).toContain("Your staged memory fold published; continue your task");
	expect(h.rt.board.messages.some(m => m.agent === "supersede" && m.text.includes("part 2 complete after fold"))).toBe(true);
});

test("v0.4.6: omp 19.8.4 WireTools adoption and committed-head isolation on exact and non-exact forks", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-v046-wiretools-"));
	try {
		const settings = Settings.isolated({});
		const auth = await AuthStorage.create(join(dir, "auth.db"));
		const reg = new ModelRegistry(auth);
		reg.registerProvider("mock", {
			baseUrl: "http://127.0.0.1:1/v1",
			apiKey: "k",
			api: "openai-completions",
			models: [
				{
					id: "m1",
					name: "m1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 100_000,
					maxTokens: 4096,
				},
			],
		});
		const model = reg.find("mock", "m1")!;
		const parentSm = await SessionManager.inMemory(dir).persistCopy({ sessionDir: dir, suppressBreadcrumb: true });
		parentSm.appendModelChange("mock/m1");
		const parentLive = await createAgentSession({
			cwd: dir,
			authStorage: auth,
			modelRegistry: reg,
			settings,
			sessionManager: parentSm,
			model,
			restrictToolNames: true,
			allowRestrictedCustomTools: true,
			toolNames: ["read", "parent_only_tool"],
			customTools: [
				{
					name: "parent_only_tool",
					label: "parent_only_tool",
					description: "PARENT_ONLY_EXACT_DESCRIPTION",
					parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } as never,
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				} as never,
			],
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableIrc: false,
			enableLsp: false,
			skipPythonPreflight: true,
			hasUI: false,
		});
		const parentWire = parentLive.session.agent.liveWireTools()!;
		const customParentRead = {
			...parentWire.tools.find(t => t.name === "read")!,
			description: "CUSTOM_PARENT_READ_WORDING_FOR_CACHE_HIT",
		};
		const customParentOnly = parentWire.tools.find(t => t.name === "parent_only_tool")!;
		const expectedOwnerTools = [customParentOnly, customParentRead];
		const expectedStandby = [
			{
				name: "goal",
				description: "PARENT_STANDBY_GOAL",
				parameters: { type: "object", properties: { name: { type: "string" } } } as never,
			},
		];
		// Persist a parent committed-head containing ONLY base prompt (no Autobio Head) + parent tools.
		parentSm.appendCustomEntry(COMMITTED_HEAD_CUSTOM_TYPE, {
			version: "19.8.4",
			modelKey: parentWire.modelKey,
			systemPrompt: ["PARENT_BASE_ONLY"],
			wire: { ...parentWire, tools: expectedOwnerTools, standby: expectedStandby },
		});
		parentSm.appendMessage({ role: "user", content: "hello", timestamp: Date.now() } as never);
		parentSm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "world" }],
			api: "openai-completions",
			provider: "mock",
			model: "m1",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 90,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		} as never);
		await parentSm.flush();
		await parentLive.session.dispose();

		// 1. Non-exact fork must discard Main's warm persisted committed-head after forceHeadFold().
		const nonExactSm = await SessionManager.forkFrom(parentSm.getSessionFile()!, dir, dir, undefined, {
			suppressBreadcrumb: true,
			copyArtifacts: false,
		});
		const { session: nonExact } = await createAgentSession({
			cwd: dir,
			authStorage: auth,
			modelRegistry: reg,
			settings,
			sessionManager: nonExactSm,
			model,
			restrictToolNames: true,
			allowRestrictedCustomTools: true,
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableIrc: false,
			enableLsp: false,
			skipPythonPreflight: true,
			hasUI: false,
			appendSystemPrompt: "WORKER_CONTRACT_MARKER",
		});
		await nonExact.forceHeadFold();
		expect(nonExact.systemPrompt.some(b => b.includes("WORKER_CONTRACT_MARKER"))).toBe(true);
		expect(nonExact.systemPrompt).not.toEqual(["PARENT_BASE_ONLY"]);
		expect(nonExact.agent.normalizedTools().map(t => t.name)).toEqual(["read"]);
		await nonExact.dispose();

		// 2. Exact Option A fork recovers expectedSystemPrompt over Main's base-only committed-head,
		//    adopts owner WireTools verbatim (order, wording, standby), and preserves promptCacheKey.
		const expectedPrompt = ["PARENT_BASE_ONLY", "# Autobiographical Context (omp-autobio)\nProfile"];
		const exactSm = await SessionManager.forkFrom(parentSm.getSessionFile()!, dir, dir, undefined, {
			suppressBreadcrumb: true,
			copyArtifacts: false,
		});
		const { session: exact } = await createAgentSession({
			cwd: dir,
			authStorage: auth,
			modelRegistry: reg,
			settings,
			sessionManager: exactSm,
			model,
			restrictToolNames: true,
			allowRestrictedCustomTools: true,
			toolNames: ["parent_only_tool", "read"],
			customTools: [makeRefusalStubTool(customParentOnly, "branch")],
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableIrc: false,
			enableLsp: false,
			skipPythonPreflight: true,
			hasUI: false,
			systemPrompt: expectedPrompt,
			providerPromptCacheKey: "parent-pk-99",
			providerPromptCacheKeySource: "explicit",
		});
		await exact.forceHeadFold();
		expect(exact.systemPrompt).toEqual(expectedPrompt);
		expect(exact.agent.promptCacheKey).toBe("parent-pk-99");
		const ok = alignAndVerifyOwnerPrefix(exact, expectedPrompt, expectedOwnerTools, {
			standby: expectedStandby,
			pruned: parentWire.pruned,
			workerName: "branch",
		});
		expect(ok).toBe(true);
		expect(exact.agent.wireTools?.tools).toEqual(expectedOwnerTools);
		expect(exact.agent.wireTools?.standby).toEqual(expectedStandby);
		expect(exact.agent.normalizedTools()).toEqual(expectedOwnerTools);
		// Calling a refusal stub still refuses cleanly without executing parent code.
		const stub = exact.agent.state.tools.find(t => t.name === "parent_only_tool")!;
		const refused = await stub.execute("tc-1", { q: "x" }, undefined, undefined, undefined as never);
		expect((refused.details as { error?: string } | undefined)?.error).toContain('not available in forked swarm worker "branch"');
		// 3. alignAndVerifyOwnerPrefix rejects mismatched expectedModelKey and mismatched intentTracing.
		expect(
			alignAndVerifyOwnerPrefix(exact, expectedPrompt, expectedOwnerTools, {
				standby: expectedStandby,
				pruned: parentWire.pruned,
				expectedModelKey: "openrouter\0m1\0anthropic",
				workerName: "branch",
			}),
		).toBe(false);
		expect(
			alignAndVerifyOwnerPrefix(exact, expectedPrompt, expectedOwnerTools, {
				standby: expectedStandby,
				pruned: parentWire.pruned,
				intentTracing: !parentWire.intentTracing,
				workerName: "branch",
			}),
		).toBe(false);
		await exact.dispose();
		await parentSm.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v0.4.6 Round 2: non-exact revival isolation, SentToolDefinitions standby parity, route pinning, and adapter cold-fallback recreation", async () => {
	// 1. wireRouteKey & wireModelKeyFor distinguish OpenRouter upstream pins and baseUrl endpoints.
	const unpinnedOr = {
		provider: "openrouter",
		id: "anthropic/claude-sonnet-4",
		api: "openai-completions",
		baseUrl: "https://openrouter.ai/api/v1",
		compat: {},
	};
	const pinnedOrA = {
		...unpinnedOr,
		compat: { openRouterRouting: { only: ["anthropic"] } },
	};
	const pinnedOrB = {
		...unpinnedOr,
		compat: { openRouterRouting: { only: ["amazon-bedrock"] } },
	};
	const otherEndpoint = {
		...unpinnedOr,
		baseUrl: "https://proxy.example.com/v1",
	};
	expect(wireModelKeyFor(unpinnedOr as never)).not.toBe(wireModelKeyFor(pinnedOrA as never));
	expect(wireModelKeyFor(pinnedOrA as never)).not.toBe(wireModelKeyFor(pinnedOrB as never));
	expect(wireRouteKey(unpinnedOr as never)).not.toBe(wireRouteKey(otherEndpoint as never));

	// ExactWireGuard demotes immediately when upstream pin or baseUrl diverges on same provider/id/api.
	let routeDemoted = 0;
	let routeTools = [{ name: "read" }, { name: "web_search" }];
	const routeSession = {
		model: pinnedOrA,
		configuredThinkingLevel: () => "high",
		sessionManager: { getBranch: () => [], getLeafId: () => "l1", appendCustomEntry() {} },
		agent: {
			get state() { return { tools: routeTools }; },
			promptCacheKey: "pk-route",
			setTools(t: { name: string }[]) { routeTools = t; },
			setStandbyTools() {},
			setWireTools() {},
			normalizedTools: () => routeTools.map(t => ({ name: t.name, description: "", parameters: { type: "object" } })),
			streamFn: async (_m: unknown, ctx: unknown) => ctx as never,
		},
		subscribe() { return () => {}; },
		addDisposer() {},
	};
	const routeGuard = installExactWireGuard(routeSession as never, {
		pinnedModel: pinnedOrA as never,
		fallbackTools: [{ name: "read" }] as never,
		stubbedOwnerTools: [{ name: "web_search", description: "", parameters: { type: "object" } }] as never,
		onDemote: () => { routeDemoted++; },
	});
	await routeGuard.recheck(pinnedOrB as never);
	expect(routeGuard.active).toBe(false);
	expect(routeDemoted).toBe(1);

	// 2. SentToolDefinitions withdrawn-tool parity: live parent keeps `removedX` in SentToolDefinitions
	//    even when standby is empty; collectEffectiveOwnerStandby captures it, and resolveColdStandbyForHistory
	//    reproduces it when present and declines exact mode when missing.
	const removedX = { name: "removedX", description: "WITHDRAWN_X", parameters: { type: "object", properties: {} } };
	const readTool = { name: "read", description: "READ", parameters: { type: "object", properties: {} } };
	const fakeParentWithSent = {
		agent: {
			state: {
				messages: [
					{ role: "assistant", requestControls: { tools: { declared: ["read", "removedX"] } } },
				],
			},
			copySentToolDefinitions: () => ({
				withInactiveTools: (ctx: { tools?: { name: string }[] }) => ({
					...ctx,
					inactiveTools: [removedX],
				}),
			}),
		},
	};
	const capturedStandby = collectEffectiveOwnerStandby(fakeParentWithSent as never, [readTool as never], []);
	expect(capturedStandby.map(t => t.name)).toEqual(["removedX"]);
	const historyBranch = [
		{ type: "message", message: { role: "assistant", requestControls: { tools: { declared: ["read", "removedX"] } } } },
	];
	const coldPresent = resolveColdStandbyForHistory(historyBranch, [readTool as never], capturedStandby);
	expect(coldPresent.ok).toBe(true);
	expect(coldPresent.standby.map(t => t.name)).toEqual(["removedX"]);
	const coldMissing = resolveColdStandbyForHistory(historyBranch, [readTool as never], []);
	expect(coldMissing.ok).toBe(false);

	// 3. Real createSessionFactory end-to-end tests on omp 19.8.4:
	//    (a) plain autobio:false fork stopped BEFORE first dispatch and revived still isolates from warm parent head;
	//    (b) already-sent ordinary worker revived with narrower toolNames drops the prior wider warm declaration;
	//    (c) Option A fork whose exact-prefix verification fails recreates a clean cold session with worker
	//        appendSystemPrompt, full o.toolNames, no inherited promptCacheKey, preserved pin, and cold-prefix fence.
	const dir = mkdtempSync(join(tmpdir(), "swarm-v046-r2-factory-"));
	try {
		const sessionsDir = join(dir, "sessions");
		mkdirSync(sessionsDir, { recursive: true });
		const settings = Settings.isolated({});
		const auth = await AuthStorage.create(join(dir, "auth.db"));
		const reg = new ModelRegistry(auth);
		reg.registerProvider("mock", {
			baseUrl: "http://127.0.0.1:1/v1",
			apiKey: "k",
			api: "openai-completions",
			models: [
				{
					id: "m1",
					name: "m1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 100_000,
					maxTokens: 4096,
				},
			],
		});
		const model = reg.find("mock", "m1")!;
		const parentSm = await SessionManager.inMemory(dir).persistCopy({ sessionDir: dir, suppressBreadcrumb: true });
		parentSm.appendModelChange("mock/m1");
		const parentCreated = await createAgentSession({
			cwd: dir,
			authStorage: auth,
			modelRegistry: reg,
			settings,
			sessionManager: parentSm,
			model,
			restrictToolNames: true,
			allowRestrictedCustomTools: true,
			toolNames: ["read", "write"],
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableIrc: false,
			enableLsp: false,
			skipPythonPreflight: true,
			hasUI: false,
		});
		const parentWire = parentCreated.session.agent.liveWireTools()!;
		parentSm.appendCustomEntry(COMMITTED_HEAD_CUSTOM_TYPE, {
			version: "19.8.4",
			modelKey: parentWire.modelKey,
			systemPrompt: ["PARENT_WARM_HEAD_ONLY"],
			wire: parentWire,
		});
		parentSm.appendMessage({ role: "user", content: "hi", timestamp: Date.now() } as never);
		parentSm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "openai-completions",
			provider: "mock",
			model: "m1",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 90,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		} as never);
		await parentSm.flush();
		await parentCreated.session.dispose();

		const events = {
			emit() {},
			on() { return () => {}; },
			hasListeners: () => true,
		};
		const binding = {
			sessionId: parentSm.getSessionId(),
			sessionFile: () => parentSm.getSessionFile(),
			settings,
			headless: true,
			ctx: { modelRegistry: reg },
			hostModel: () => model,
		};
		const factory = createSessionFactory(binding as never, events as never, () => {});

		const noopHostCallbacks = {
			effort: undefined,
			onHostKill: () => {},
			onHostDispose: () => {},
			onHostRelease: () => {},
		};
		// (a) Plain autobio:false fork stopped before first dispatch, then revived:
		const acA = new AbortController();
		const wFork = await factory.create({
			...noopHostCallbacks,
			name: "plainfork",
			agentId: "swarm~plainfork-v046",
			role: "worker",
			brief: "work",
			cwd: dir,
			sessionsDir,
			mode: { kind: "fork", sourceFile: parentSm.getSessionFile()! },
			model: { provider: "mock", id: "m1", api: "openai-completions", reasoning: false },
			toolNames: ["read"],
			customTools: [],
			enableLsp: false,
			appendSystemPrompt: "PLAIN_WORKER_CONTRACT",
			signal: acA.signal,
		});
		const forkFile = wFork.sessionFile!;
		const forkCid = wFork.sessionId;
		await wFork.dispose();

		// Revive before any request was sent (parent's committed-head is still newest on disk!).
		const wRevived = await factory.create({
			...noopHostCallbacks,
			name: "plainfork",
			agentId: "swarm~plainfork-v046-r",
			role: "worker",
			brief: "work",
			cwd: dir,
			sessionsDir,
			mode: { kind: "revive", file: forkFile, conversationId: forkCid },
			model: { provider: "mock", id: "m1", api: "openai-completions", reasoning: false },
			toolNames: ["read"],
			customTools: [],
			enableLsp: false,
			appendSystemPrompt: "PLAIN_WORKER_CONTRACT",
			signal: new AbortController().signal,
		});
		const revRef = AgentRegistry.global().get("swarm~plainfork-v046-r")?.session as unknown as AgentSession;
		expect(revRef.systemPrompt.some(b => b.includes("PLAIN_WORKER_CONTRACT"))).toBe(true);
		expect(revRef.systemPrompt).not.toEqual(["PARENT_WARM_HEAD_ONLY"]);
		expect(revRef.agent.normalizedTools().map(t => t.name)).toEqual(["read"]);
		await wRevived.dispose();

		// (b) Already-sent ordinary worker revived under a narrower tool policy on a warm transcript:
		const narrowSm = await SessionManager.inMemory(dir).persistCopy({ sessionDir: sessionsDir, suppressBreadcrumb: true });
		narrowSm.appendModelChange("mock/m1");
		narrowSm.appendCustomEntry(COMMITTED_HEAD_CUSTOM_TYPE, {
			version: "19.8.4",
			modelKey: parentWire.modelKey,
			systemPrompt: ["OLD_WIDER_WORKER_PROMPT"],
			wire: parentWire, // had ["read", "write"]
		});
		narrowSm.appendMessage({ role: "user", content: "q", timestamp: Date.now() } as never);
		narrowSm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "a" }],
			api: "openai-completions",
			provider: "mock",
			model: "m1",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 90,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		} as never);
		await narrowSm.flush();
		const narrowFile = narrowSm.getSessionFile()!;
		const narrowCid = narrowSm.getSessionId();
		await narrowSm.close();

		const wNarrow = await factory.create({
			...noopHostCallbacks,
			name: "narrowed",
			agentId: "swarm~narrowed-v046",
			role: "worker",
			brief: "work",
			cwd: dir,
			sessionsDir,
			mode: { kind: "revive", file: narrowFile, conversationId: narrowCid },
			model: { provider: "mock", id: "m1", api: "openai-completions", reasoning: false },
			toolNames: ["read"], // narrowed from ["read", "write"]
			customTools: [],
			enableLsp: false,
			appendSystemPrompt: "NARROWED_WORKER_CONTRACT",
			signal: new AbortController().signal,
		});
		const narrowRef = AgentRegistry.global().get("swarm~narrowed-v046")?.session as unknown as AgentSession;
		expect(narrowRef.systemPrompt.some(b => b.includes("NARROWED_WORKER_CONTRACT"))).toBe(true);
		expect(narrowRef.agent.normalizedTools().map(t => t.name)).toEqual(["read"]);
		await wNarrow.dispose();

		// (c) Option A autobio fork whose exact-prefix verification fails (`intentTracing` mismatch on a
		//     cold snapshot) tears down and recreates a clean cold session with normal worker
		//     `appendSystemPrompt`, full `o.toolNames` (including tools missing from parent), no
		//     inherited `promptCacheKey`, preserved `forkPinEntryId`, cold-prefix fence, and cold snapshot.
		const fakeAutobioPath = join(import.meta.dir, "../fixtures/fake-autobio/index.ts");
		// Use a real AgentSession instance registered as MAIN_AGENT_ID so `findAutobioExtension` recognizes it.
		const mainSm = await SessionManager.inMemory(dir).persistCopy({ sessionDir: dir, suppressBreadcrumb: true });
		mainSm.appendModelChange("mock/m1");
		const mainLive = await createAgentSession({
			cwd: dir,
			authStorage: auth,
			modelRegistry: reg,
			settings,
			sessionManager: mainSm,
			model,
			restrictToolNames: true,
			allowRestrictedCustomTools: true,
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			preloadedPreparedExtensions: [{ path: fakeAutobioPath, resolvedPath: fakeAutobioPath, error: null, factory: fakeAutobioFactory }],
			enableMCP: false,
			enableIrc: false,
			enableLsp: false,
			skipPythonPreflight: true,
			hasUI: false,
		});
		await initializeExtensions(mainLive.session, {
			mode: "print",
			reportSendError: () => {},
			reportRuntimeError: () => {},
		});
		const mainSid = mainSm.getSessionId();
		// Build a cold source worker transcript + snapshot whose `ownerWireIntentTracing` intentionally mismatches
		// the child's live `intentTracing`, triggering `ExactWireFallbackRetry` inside `factory.create`.
		const srcSm = await SessionManager.inMemory(dir).persistCopy({ sessionDir: sessionsDir, suppressBreadcrumb: true });
		srcSm.appendModelChange("mock/m1");
		const srcPinId = srcSm.appendCustomMessageEntry("autobio-pin", "src pin", true, {
			worker: "srcworker",
			forkSource: "coordinator",
			inheritedPrefix: true,
		});
		srcSm.appendCustomEntry("omp-autobio:config", {
			version: 1,
			enabled: true,
			agentProfile: null,
			overrides: { enableInSubagents: true, profileReadOnly: true },
		});
		await srcSm.flush();
		const srcFile = srcSm.getSessionFile()!;
		await srcSm.close();
		const srcSnapPath = join(dir, "src-snap.json");
		const childSnapPath = join(dir, "child-snap.json");
		writeFileSync(
			srcSnapPath,
			JSON.stringify({
				version: 1,
				systemPrompt: ["STALE_OWNER_FIXED_PROMPT"],
				ownerTools: [parentWire.tools.find(t => t.name === "read")!],
				ownerStandby: [],
				ownerWirePruned: parentWire.pruned,
				ownerWireIntentTracing: !parentWire.intentTracing, // forces exact-prefix verification failure!
				ownerWireModelKey: parentWire.modelKey,
				ownerRouteKey: wireRouteKey(model),
				modelKey: "mock/m1",
				cacheKeyEffort: null,
				promptCacheKey: "stale-owner-pk",
				inheritedProfile: null,
				forkSource: "coordinator",
				forkPinEntryId: srcPinId,
			}),
		);
		const bindingMain = {
			...binding,
			sessionId: mainSid,
			sessionFile: () => mainSm.getSessionFile(),
		};
		const factoryC = createSessionFactory(bindingMain as never, events as never, () => {});
		const regGlobal = AgentRegistry.global();
		const fakeMainRef = regGlobal.register({
			id: MAIN_AGENT_ID,
			displayName: "main",
			kind: "main",
			session: mainLive.session,
			sessionFile: mainSm.getSessionFile(),
			status: "idle",
		});
		try {
			const wFallback = await factoryC.create({
				...noopHostCallbacks,
				name: "coldfallback",
				agentId: "swarm~coldfallback-v046",
				role: "worker",
				brief: "work",
				cwd: dir,
				sessionsDir,
				mode: { kind: "fork", sourceFile: srcFile },
				model: { provider: "mock", id: "m1", api: "openai-completions", reasoning: false },
				toolNames: ["read", "write"], // note: `write` was NOT in ownerTools!
				customTools: [],
				enableLsp: false,
				appendSystemPrompt: "COLD_FALLBACK_WORKER_CONTRACT",
				autobio: {
					profileName: "coldfallback",
					profilePath: join(dir, "unused.md"),
					inheritedPrefix: true,
					forkSource: "srcworker",
					forkSourceMemberName: "srcworker",
					forkSourcePinEntryId: srcPinId,
					forkSourceSnapshotPath: srcSnapPath,
					forkSnapshotPath: childSnapPath,
					forkPinText: "FORK PIN BODY",
					forkPinLabel: "fork:coldfallback",
				},
				signal: new AbortController().signal,
			});
			const fbRef = regGlobal.get("swarm~coldfallback-v046")?.session as unknown as AgentSession;
			expect(fbRef.systemPrompt.some(b => b.includes("COLD_FALLBACK_WORKER_CONTRACT"))).toBe(true);
			expect(fbRef.systemPrompt).not.toEqual(["STALE_OWNER_FIXED_PROMPT"]);
			const fbToolNames = fbRef.agent.normalizedTools().map(t => t.name);
			expect(fbToolNames).toContain("read");
			expect(fbToolNames).toContain("write");
			expect(fbToolNames).toContain("autobio_fold");
			expect(fbRef.agent.promptCacheKey).toBeUndefined();
			const childSnap = readForkSnapshot(childSnapPath);
			expect(childSnap.systemPrompt).toEqual([]);
			expect(childSnap.ownerTools).toEqual([]);
			expect(childSnap.promptCacheKey).toBeUndefined();
			expect(wFallback.forkPinEntryId).toBeTruthy();
			const states = wFallback
				.branchEntries()
				.filter(e => e.type === "custom" && (e as { customType?: string }).customType === "omp-autobio:state");
			expect(states.length).toBeGreaterThanOrEqual(1);
			await wFallback.dispose();
		} finally {
			regGlobal.unregister(MAIN_AGENT_ID, fakeMainRef);
			await factoryC.dispose(Date.now() + 5000);
			await mainLive.session.dispose();
			await mainSm.close();
		}

		await factory.dispose(Date.now() + 5000);
		await parentSm.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function writeExternalProfile(dir: string, filename: string, name: string, body = "Enduring identity body."): string {
	const file = join(dir, filename);
	writeFileSync(file, `---\nname: ${name}\ndescription: "Persistent profile for ${name}"\n---\n\n${body}\n`, { mode: 0o600 });
	return realpathSync(file);
}

test("v0.8.0: add{profile} binds writable external WHOAMI.md on task and system roles, enforces single-writer and safety guards, and never deletes external files", async () => {
	harness(true);
	const profileDir = mkdtempSync(join(tmpdir(), "omp-swarm-ext-profiles-"));
	try {
		const asterProfile = writeExternalProfile(profileDir, "aster.md", "aster", "I am Aster.");
		const watchdogProfile = writeExternalProfile(profileDir, "watchdog.md", "watchdog", "I am The Watchdog.");
		const narratorProfile = writeExternalProfile(profileDir, "chronicler.md", "chronicler", "I am Chronicler.");
		const coordProfile = writeExternalProfile(profileDir, "cassini.md", "cassini", "I am Cassini.");
		const symProfile = join(profileDir, "sym.md");
		symlinkSync(asterProfile, symProfile);
		h.binding.autobioProfile = coordProfile;

		// Validation refusals before creating any member.
		expect((await h.swarm({ action: "add", name: "a", brief: "b", profile: asterProfile, autobio: false })).details.error).toContain("profile requires autobio");
		expect((await h.swarm({ action: "add", name: "a", brief: "b", profile: asterProfile, n: 2 })).details.error).toContain("cannot be combined with n or tasks");
		expect((await h.swarm({ action: "add", name: "a", brief: "b", profile: asterProfile, tasks: ["t1"] })).details.error).toContain("cannot be combined with n or tasks");
		expect((await h.swarm({ action: "add", name: "a", brief: "b", profile: symProfile })).details.error).toContain("not a symlink");
		expect((await h.swarm({ action: "add", name: "a", brief: "b", profile: coordProfile })).details.error).toContain("coordinator's own profile");
		expect((await h.swarm({ action: "add", name: "a", brief: "b", profile: "keep" })).details.error).toContain('profile:"keep"');

		// Fresh worker with external profile: implies autobio, regular Turn-1 brief, no swarm-dir profile file.
		const inputs: string[] = [];
		h.factory.brains.set("aster", async t => {
			inputs.push(t.input);
			await t.call("post_message", { text: "@coordinator [done] READY" });
		});
		const addAster = await h.swarm({ action: "add", name: "aster", brief: "Review parser invariants.", profile: asterProfile });
		expect(addAster.isError).toBeUndefined();
		expect(addAster.details.added).toMatchObject([{ name: "aster", autobio: true, profile: asterProfile, profile_name: "aster" }]);
		await until(() => h.member("aster").stats.posts === 1 && h.member("aster").phase === "idle", 2000, "aster idle");

		expect(existsSync(join(h.dir, "profiles", "aster.md"))).toBe(false);
		expect(h.session("aster").opts.autobio).toEqual({
			profileName: "aster",
			profilePath: asterProfile,
			externalProfile: true,
		});
		expect(inputs[0]).toContain("Brief from coordinator (board #1):\n\nReview parser invariants.");
		expect(h.session("aster").opts.appendSystemPrompt).toContain("writable via `autobio_profile`");

		// System roles (monitor + narrator) both accept external profiles.
		const addMon = await h.swarm({ action: "add", role: "monitor", profile: watchdogProfile });
		expect(addMon.isError).toBeUndefined();
		expect(addMon.details.added).toMatchObject([{ name: "monitor", role: "monitor", autobio: true, profile: watchdogProfile, profile_name: "watchdog" }]);
		const addNar = await h.swarm({ action: "add", role: "narrator", profile: narratorProfile });
		expect(addNar.isError).toBeUndefined();
		expect(addNar.details.added).toMatchObject([{ name: "narrator", role: "narrator", autobio: true, profile: narratorProfile, profile_name: "chronicler" }]);

		// Single active writer per profile file; non-coordinator cannot pass profile; internal profiles/ rejected.
		const dup = await h.swarm({ action: "add", name: "aster-2", brief: "dup", profile: asterProfile });
		expect(dup.isError).toBe(true);
		expect(String(dup.details.error)).toContain("already bound to aster");
		const workerTried = await h.session("aster").tools.get("swarm")!.execute(
			"tc-worker-prof",
			{ action: "add", name: "sub", brief: "sub", profile: asterProfile },
			undefined,
			undefined,
			{ sessionManager: { getSessionId: () => h.member("aster").conversationId, getBranch: () => [] } },
		);
		expect(workerTried.isError).toBe(true);
		expect(String(workerTried.details.error)).toContain("only the coordinator");

		// Startup failure on an external profile MUST NOT delete the user's WHOAMI.md!
		const rheaProfile = writeExternalProfile(profileDir, "rhea.md", "rhea", "I am Rhea.");
		h.factory.failCreate.set("rhea", new Error("boom during create"));
		const failedAdd = await h.swarm({ action: "add", name: "rhea", brief: "check", profile: rheaProfile });
		expect(failedAdd.details.errors).toMatchObject([{ name: "rhea", error: "boom during create" }]);
		expect(existsSync(rheaProfile)).toBe(true);
		expect(readFileSync(rheaProfile, "utf8")).toContain("I am Rhea.");

		// Killing aster preserves aster's external WHOAMI.md and frees it for a replacement member.
		await h.swarm({ action: "kill", name: "aster" });
		expect(existsSync(asterProfile)).toBe(true);
		const addReplacement = await h.swarm({ action: "add", name: "aster-next", brief: "resume", profile: asterProfile });
		expect(addReplacement.isError).toBeUndefined();
		expect(addReplacement.details.added).toMatchObject([{ name: "aster-next", profile: asterProfile, profile_name: "aster" }]);
	} finally {
		rmSync(profileDir, { recursive: true, force: true });
	}
});

test("v0.8.0: in-place swarm{action:'profile'} and /swarm profile work on live idle, forked, stopped, and sleeping monitor members", async () => {
	harness(true);
	h.binding.autobioIsActive = true;
	const profileDir = mkdtempSync(join(tmpdir(), "omp-swarm-inplace-profiles-"));
	try {
		const asterProfile = writeExternalProfile(profileDir, "aster.md", "aster", "I am Aster.");
		const rheaProfile = writeExternalProfile(profileDir, "rhea.md", "rhea", "I am Rhea.");
		const watchdogProfile = writeExternalProfile(profileDir, "watchdog.md", "watchdog", "I am The Watchdog.");

		// Approval gate classifies `profile` as exec.
		const approve = swarmApproval(() => h.binding.cwd);
		expect(approve({ action: "profile", name: "w", profile: asterProfile })).toMatchObject({ tier: "exec" });

		// Start a plain worker, an inherited-prefix forked worker, and a plain monitor.
		await h.swarm({ action: "add", name: "plain-w", brief: "plain work" });
		h.binding.file = join(profileDir, "coord.jsonl");
		writeFileSync(h.binding.file, `${JSON.stringify({ type: "session", version: 3, id: h.binding.sessionId, cwd: h.binding.cwd })}\n`);
		await h.swarm({ action: "add", name: "forked-w", fork: "coordinator", autobio: true, brief: "forked work" });
		await h.swarm({ action: "add", role: "monitor", brief: "watch" });
		await until(
			() =>
				h.member("plain-w").phase === "idle" &&
				h.member("forked-w").phase === "idle" &&
				h.member("monitor").phase === "idle",
			2000,
			"members idle",
		);
		const plainConvId = h.member("plain-w").conversationId;
		const forkedConvId = h.member("forked-w").conversationId;
		const monConvId = h.member("monitor").conversationId;

		// Seed a fake fork snapshot file for forked-w so we verify cleanup on in-place attach.
		mkdirSync(join(h.dir, "forks"), { recursive: true });
		const forkSnap = join(h.dir, "forks", "forked-w.json");
		writeFileSync(forkSnap, "{}");
		expect(h.member("forked-w").inheritedPrefix).toBe(true);

		// 1. Live idle non-autobio worker -> reloads in place on the exact same conversationId, stays idle (no unsolicited wake).
		const plainBefore = h.session("plain-w");
		const resPlain = await h.swarm({ action: "profile", name: "plain-w", profile: asterProfile });
		expect(resPlain.isError).toBeUndefined();
		expect(resPlain.details).toMatchObject({ member: "plain-w", profile_name: "aster", profile: asterProfile, reloaded: true });
		expect(plainBefore.disposed).toBe(true);
		expect(h.member("plain-w").conversationId).toBe(plainConvId);
		expect(h.member("plain-w").phase).toBe("idle");
		expect(h.member("plain-w").autobio).toBe(true);
		expect(h.member("plain-w").profilePath).toBe(asterProfile);
		expect(h.session("plain-w").inputs.length).toBe(0); // no unsolicited LLM turn!

		// Idempotent re-attach returns unchanged: true without reloading.
		const plainReloaded = h.session("plain-w");
		const resIdem = await h.swarm({ action: "profile", name: "plain-w", profile: asterProfile });
		expect(resIdem.isError).toBeUndefined();
		expect(resIdem.details).toMatchObject({ member: "plain-w", unchanged: true, reloaded: false });
		expect(h.session("plain-w")).toBe(plainReloaded);

		// 2. Live idle forked worker -> clears inheritedPrefix, removes stale fork snapshot, passes wasInheritedPrefix: true.
		const resForked = await h.swarm({ action: "profile", name: "forked-w", profile: rheaProfile });
		expect(resForked.isError).toBeUndefined();
		expect(resForked.details).toMatchObject({ member: "forked-w", profile_name: "rhea", profile: rheaProfile, reloaded: true });
		expect(h.member("forked-w").conversationId).toBe(forkedConvId);
		expect(h.member("forked-w").inheritedPrefix).toBe(false);
		expect(existsSync(forkSnap)).toBe(false);
		expect(h.factory.attachedProfiles.find(a => a.name === "forked-w")?.wasInheritedPrefix).toBe(true);

		// 3. Task worker with active background work is refused, whereas monitor with active sleep timer cancels timer & reloads.
		h.session("plain-w").wakeSources = { jobs: ["build-1"], agents: [], queued: false };
		const refusedBg = await h.swarm({ action: "profile", name: "plain-w", profile: watchdogProfile });
		expect(refusedBg.isError).toBe(true);
		expect(String(refusedBg.details.error)).toContain("background work");
		h.session("plain-w").wakeSources = undefined;

		const monBefore = h.session("monitor");
		monBefore.wakeSources = { jobs: ["sleep-180"], agents: [], queued: false };
		const resMon = await h.swarm({ action: "profile", name: "monitor", profile: watchdogProfile });
		expect(resMon.isError).toBeUndefined();
		expect(resMon.details).toMatchObject({ member: "monitor", profile_name: "watchdog", profile: watchdogProfile, reloaded: true });
		expect(monBefore.teardown).toContain("cancelJobs");
		expect(h.member("monitor").conversationId).toBe(monConvId);
		await until(() => h.session("monitor").inputs.length === 1 && h.member("monitor").phase === "idle", 2000, "monitor woken to re-arm");
		expect(h.session("monitor").inputs[0]).toContain("previous monitor timer was cleared");

		// 4. Stopped member attaches without reviving (reloaded: false), then revives with externalProfile: true.
		await h.session("plain-w").hostRelease(false);
		await until(() => h.member("plain-w").phase === "stopped" && !h.member("plain-w").drain?.pending, 2000, "plain-w drained");
		const asterV2 = writeExternalProfile(profileDir, "aster-v2.md", "aster-v2", "I am Aster v2.");
		const resStopped = await h.swarm({ action: "profile", name: "plain-w", profile: asterV2 });
		expect(resStopped.isError).toBeUndefined();
		expect(resStopped.details).toMatchObject({ member: "plain-w", profile_name: "aster-v2", profile: asterV2, reloaded: false });
		expect(h.member("plain-w").phase).toBe("stopped");
		const rev = await h.swarm({ action: "revive", name: "plain-w" });
		expect(rev.isError).toBeUndefined();
		await until(() => h.member("plain-w").phase === "idle", 2000, "plain-w revived");
		expect(h.session("plain-w").opts.autobio).toEqual({ profileName: "aster-v2", profilePath: asterV2, externalProfile: true });

		// 5. Operator slash command `/swarm profile <member> "<path>"` works in TUI/RPC mode.
		const notices: { text: string; level: string }[] = [];
		let swarmHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		const fakePi = {
			registerMessageRenderer: () => {},
			registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
				if (name === "swarm") swarmHandler = def.handler;
			},
			sendMessage: () => {},
		};
		registerCommands(fakePi as never, {
			runtime: () => h.rt,
			refusal: () => undefined,
			bind: () => h.binding as never,
			env: h.deps.env,
			packageDir: h.deps.packageDir,
		});
		expect(swarmHandler).toBeDefined();
		const cmdCtx = {
			agent: { kind: "main" },
			mode: "tui",
			cwd: profileDir,
			ui: { notify: (text: string, level: string) => notices.push({ text, level }) },
		};
		await swarmHandler!(`profile plain-w "${asterProfile}"`, cmdCtx);
		expect(notices.at(-1)).toMatchObject({ level: "info" });
		expect(notices.at(-1)?.text).toContain('Profile "aster"');
		expect(h.member("plain-w").profilePath).toBe(asterProfile);

		await swarmHandler!("profile coordinator ./aster.md", cmdCtx);
		expect(notices.at(-1)?.text).toContain("/autobio attach");
	} finally {
		rmSync(profileDir, { recursive: true, force: true });
	}
});

test("v0.8.0: cross-generation clean continuation (fork:prev/<name>, profile:keep) carries memories, omits pin, keeps brief as Turn-1, and works for monitor", async () => {
	harness(true);
	const profileDir = mkdtempSync(join(tmpdir(), "omp-swarm-cont-profiles-"));
	try {
		const asterProfile = writeExternalProfile(profileDir, "aster.md", "aster", "I am Aster.");
		const watchdogProfile = writeExternalProfile(profileDir, "watchdog.md", "watchdog", "I am Watchdog.");

		// Generation 1: persistent reviewer + persistent monitor.
		h.factory.brains.set("rev-astra", async t => {
			await t.call("post_message", { text: "@coordinator [done] GEN1-DONE" });
		});
		await h.swarm({ action: "add", role: "reviewer", name: "rev-astra", profile: asterProfile, brief: "Gen 1 review." });
		await h.swarm({ action: "add", role: "monitor", profile: watchdogProfile, brief: "Gen 1 watch." });
		await until(() => h.member("rev-astra").stats.posts === 1 && h.member("rev-astra").phase === "idle", 2000, "gen1 rev-astra idle");
		await until(() => h.member("monitor").phase === "idle", 2000, "gen1 monitor idle");
		await h.call("read_board", {});
		expect((await h.swarm({ action: "finish", summary: "gen 1 done" })).isError).toBeUndefined();

		// Rotate to Generation 2.
		const rot = await h.swarm({ action: "new", title: "Gen 2" });
		expect(rot.isError).toBeUndefined();

		// status surfaces archived members' recorded profile & profile_name.
		const st = await h.swarm({ action: "status" });
		const archivedGens = st.details.archived_generations as Array<{ members: Array<Record<string, unknown>> }>;
		expect(archivedGens[0]?.members.find(m => m.name === "rev-astra")).toMatchObject({
			name: "rev-astra",
			role: "reviewer",
			profile: asterProfile,
			profile_name: "aster",
			forkable: true,
		});
		expect(archivedGens[0]?.members.find(m => m.name === "monitor")).toMatchObject({
			name: "monitor",
			role: "monitor",
			profile: watchdogProfile,
			profile_name: "watchdog",
			forkable: true,
		});

		// Continue rev-astra as aster and monitor as monitor using profile:"keep".
		const gen2Inputs: string[] = [];
		h.factory.brains.set("aster", async t => {
			gen2Inputs.push(t.input);
			await t.call("post_message", { text: "@coordinator [done] GEN2-CONT-DONE" });
		});
		const contAster = await h.swarm({
			action: "add",
			role: "reviewer",
			name: "aster",
			fork: "prev/rev-astra",
			profile: "keep",
			brief: "Gen 2 review brief.",
		});
		expect(contAster.isError).toBeUndefined();
		expect(contAster.details.added).toMatchObject([{ name: "aster", role: "reviewer", autobio: true, profile: asterProfile, profile_name: "aster" }]);
		await until(() => h.member("aster").stats.posts === 1 && h.member("aster").phase === "idle", 2000, "gen2 aster idle");

		// Clean continuation: NO inheritedPrefix, NO forkPinText/forkPinEntryId, mergeFromEntryId set, regular Turn-1 brief!
		const asterOpts = h.session("aster").opts;
		expect(asterOpts.autobio?.externalProfile).toBe(true);
		expect(asterOpts.autobio?.inheritedPrefix).toBeUndefined();
		expect(asterOpts.autobio?.forkPinText).toBeUndefined();
		expect(h.member("aster").inheritedPrefix).toBe(false);
		expect(h.member("aster").forkPinEntryId).toBe("");
		expect(h.member("aster").mergeFromEntryId).toBeTruthy();
		expect(gen2Inputs[0]).toContain("Continuing your conversation from `g1/rev-astra` in this new swarm.");
		expect(gen2Inputs[0]).toContain("Brief from coordinator (board #1):\n\nGen 2 review brief.");

		// merge uses mergeFromEntryId and profileName ("aster")!
		const merged = await h.swarm({ action: "merge", name: "aster", budget_tokens: 1500 });
		expect(merged.isError).toBeUndefined();
		expect(h.session("aster").summaryRequests[0]).toMatchObject({
			fromEntryId: h.member("aster").mergeFromEntryId,
			personaName: "aster",
		});

		// Continue monitor with profile:"keep".
		const contMon = await h.swarm({
			action: "add",
			role: "monitor",
			fork: "prev/monitor",
			profile: "keep",
			brief: "Gen 2 watch brief.",
		});
		expect(contMon.isError).toBeUndefined();
		expect(contMon.details.added).toMatchObject([{ name: "monitor", role: "monitor", autobio: true, profile: watchdogProfile, profile_name: "watchdog" }]);
	} finally {
		rmSync(profileDir, { recursive: true, force: true });
	}
});

test("v0.8.0: real omp-adapter attachProfile and clean continuation preserve segments/archiveChain, drop pin/readOnly, and keep depth-2 helper forks read-only", async () => {
	const dir = mkdtempSync(join(tmpdir(), "omp-swarm-v080-real-"));
	const sessionsDir = join(dir, "sessions");
	mkdirSync(sessionsDir, { recursive: true });
	try {
		const asterProfile = writeExternalProfile(dir, "aster-whoami.md", "aster", "I am Aster (enduring).");
		expect(resolveExternalAutobioProfile(asterProfile, dir)).toEqual({ name: "aster", path: asterProfile });

		const settings = Settings.isolated({
			compaction: { enabled: false },
		});
		const authStorage = await AuthStorage.create(join(dir, "auth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		modelRegistry.registerProvider("mock", {
			baseUrl: "http://127.0.0.1:1",
			apiKey: "k",
			api: "openai-completions",
			models: [
				{
					id: "m1",
					name: "m1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 100_000,
					maxTokens: 4096,
				},
			],
		});
		const hostM1 = modelRegistry.find("mock", "m1")!;
		const fakeMainSm = await SessionManager.inMemory(dir).persistCopy({ sessionDir: sessionsDir, suppressBreadcrumb: true });
		const fakeAutobioPrepared = {
			path: join(import.meta.dir, "..", "fixtures", "fake-autobio", "index.ts"),
			resolvedPath: join(import.meta.dir, "..", "fixtures", "fake-autobio", "index.ts"),
			error: null,
			factory: fakeAutobioFactory,
		};
		const mainLive = await createAgentSession({
			cwd: dir,
			authStorage,
			modelRegistry,
			settings,
			sessionManager: fakeMainSm,
			model: hostM1,
			restrictToolNames: true,
			allowRestrictedCustomTools: true,
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableIrc: false,
			enableLsp: false,
			skipPythonPreflight: true,
			hasUI: false,
			preloadedPreparedExtensions: [fakeAutobioPrepared],
		});
		await initializeExtensions(mainLive.session, {
			mode: "print",
			reportSendError: () => {},
			reportRuntimeError: () => {},
		});

		const regGlobal = AgentRegistry.global();
		const fakeMainRef = regGlobal.register({
			id: MAIN_AGENT_ID,
			displayName: "main",
			kind: "main",
			session: mainLive.session,
			sessionFile: fakeMainSm.getSessionFile(),
			status: "idle",
		});

		const events = mainLive.eventBus;
		const binding = {
			sessionId: fakeMainSm.getSessionId(),
			mode: "print" as const,
			headless: true,
			cwd: dir,
			settings,
			ctx: {
				modelRegistry,
				sessionManager: fakeMainSm,
				models: { list: () => [hostM1] },
			},
			sessionFile: () => fakeMainSm.getSessionFile(),
			hostModel: () => hostM1,
		};
		const factory = createSessionFactory(binding as never, events as never, () => {});
		const noopHostCallbacks = { onHostKill: () => {}, onHostDispose: () => {}, onHostRelease: () => {} };

		try {
			// Seed a source worker transcript that already has an inherited read-only config, a compiled
			// segment, an archiveChain entry, and a providerPromptCacheKey in its header.
			const srcSm = await SessionManager.inMemory(dir).persistCopy({ sessionDir: sessionsDir, suppressBreadcrumb: true });
			const srcConvId = srcSm.getSessionId();
			const srcFile = srcSm.getSessionFile()!;
			const t1 = srcSm.appendMessage({ role: "user", content: [{ type: "text", text: "old turn 1" }], timestamp: Date.now() });
			srcSm.appendCustomEntry("omp-autobio:config", {
				version: 1,
				enabled: true,
				agentProfile: { name: "old-parent", path: join(dir, "old-parent.md") },
				overrides: { enableInSubagents: true, profileReadOnly: true, headConversationTokens: 0, personaName: "rev-astra-2" },
			});
			srcSm.appendCustomEntry("omp-autobio:state", {
				version: 1,
				headEndEntryId: null,
				segments: [
					{
						id: "L1-001",
						level: 1,
						startTurn: 1,
						endTurn: 1,
						startEntryId: t1,
						endEntryId: t1,
						startTimestamp: 1,
						endTimestamp: 2,
						rawTokens: 500,
						summaryTokens: 90,
						toolsUsed: ["read"],
						authoredByModel: "mock/m1",
						summary: "Preserved memory L1-001.",
						createdAt: 3,
					},
				],
				nextSeq: 2,
				commitLeafEntryId: t1,
				prefixCommitLeafEntryId: t1,
				lastSystemPromptDigest: "old-digest",
				prefixGeneration: 2,
				archiveChain: [{ sessionId: "arch-s1", sessionFile: "/tmp/arch-s1.jsonl", startTurn: 1, endTurn: 1, entryCount: 2, archivedAt: 1 }],
				inheritedCompactionSummary: { summary: "kept compaction", tokens: 20, beforeTurn: 1 },
				stats: { foldCount: 1, halvingCount: 0, lastFoldAt: 3, lastFoldTokensBefore: 500, lastFoldTokensAfter: 90 },
			});
			await srcSm.flush();
			await srcSm.close();

			// 1. In-place attachProfile on srcFile!
			await factory.attachProfile!({
				name: "rev-astra-2",
				file: srcFile,
				conversationId: srcConvId,
				cwd: dir,
				profileName: "aster",
				profilePath: asterProfile,
				wasInheritedPrefix: true,
			});

			const reopened = await SessionManager.open(srcFile, undefined, undefined, { throwIfMissing: true, initialCwd: dir, suppressBreadcrumb: true });
			const branchAfterAttach = reopened.getBranch() as unknown as { id?: string; type?: string; customType?: string; data?: Record<string, unknown> }[];
			const cfgAfterAttach = effectiveAutobioConfig(branchAfterAttach);
			expect(cfgAfterAttach?.agentProfile).toEqual({ name: "aster", path: asterProfile });
			expect(cfgAfterAttach?.overrides?.profileReadOnly).toBe(false);
			expect(cfgAfterAttach?.overrides?.enableInSubagents).toBe(true);
			expect(cfgAfterAttach?.overrides?.personaName).toBeUndefined();
			const stateAfterAttach = branchAfterAttach.findLast(e => e.type === "custom" && e.customType === "omp-autobio:state")?.data;
			expect((stateAfterAttach?.segments as unknown[])?.length).toBe(1);
			expect((stateAfterAttach?.archiveChain as unknown[])?.length).toBe(1);
			expect(stateAfterAttach?.inheritedCompactionSummary).toEqual({ summary: "kept compaction", tokens: 20, beforeTurn: 1 });
			expect(stateAfterAttach?.prefixGeneration).toBe(3);

			// validateRevivedAutobioBinding passes with externalProfile: true, and rejects if profileReadOnly were true.
			validateRevivedAutobioBinding(branchAfterAttach, {
				workerName: "rev-astra-2",
				profileName: "aster",
				profilePath: asterProfile,
				externalProfile: true,
			});
			expect(() =>
				validateRevivedAutobioBinding(
					[
						...branchAfterAttach,
						{
							type: "custom",
							customType: "omp-autobio:config",
							data: {
								version: 1,
								enabled: true,
								agentProfile: { name: "aster", path: asterProfile },
								overrides: { enableInSubagents: true, profileReadOnly: true, headConversationTokens: 0 },
							},
						},
					],
					{ workerName: "rev-astra-2", profileName: "aster", profilePath: asterProfile, externalProfile: true },
				),
			).toThrow(WorkerAutobioError);
			await reopened.close();

			// 2. Clean continuation (fork + externalProfile: true) into a new generation sessionsDir!
			const gen2Sessions = join(dir, "gen2-sessions");
			mkdirSync(gen2Sessions, { recursive: true });
			const contSession = await factory.create({
				...noopHostCallbacks,
				name: "aster",
				agentId: "swarm~aster-v080",
				role: "reviewer",
				brief: "Gen 2 review",
				cwd: dir,
				sessionsDir: gen2Sessions,
				mode: { kind: "fork", sourceFile: srcFile, canonicalSourceFile: realpathSync(srcFile), expectedSourceConversationId: srcConvId },
				model: { provider: "mock", id: "m1", api: "openai-completions", reasoning: false },
				effort: undefined,
				toolNames: ["read"],
				customTools: [],
				enableLsp: false,
				appendSystemPrompt: "GEN2_CLEAN_CONTRACT",
				autobio: {
					profileName: "aster",
					profilePath: asterProfile,
					externalProfile: true,
					forkSource: "g1/rev-astra-2",
				},
				signal: new AbortController().signal,
			});
			const contEntries = contSession.branchEntries() as unknown as { id?: string; type?: string; customType?: string; data?: Record<string, unknown> }[];
			// ZERO autobio-pin entries!
			expect(contEntries.filter(e => e.type === "custom_message" && e.customType === "autobio-pin")).toHaveLength(0);
			expect(contSession.forkPinEntryId).toBeUndefined();
			expect(contSession.mergeFromEntryId).toBeTruthy();
			expect(contEntries.find(e => e.id === contSession.mergeFromEntryId)?.customType).toBe("omp-autobio:config");
			const contCfg = effectiveAutobioConfig(contEntries);
			expect(contCfg?.agentProfile).toEqual({ name: "aster", path: asterProfile });
			expect(contCfg?.overrides?.profileReadOnly).toBe(false);
			expect(contCfg?.overrides?.personaName).toBeUndefined();
			const contState = contEntries.findLast(e => e.type === "custom" && e.customType === "omp-autobio:state")?.data;
			expect((contState?.segments as unknown[])?.length).toBe(1);
			expect((contState?.archiveChain as unknown[])?.length).toBe(1);
			expect(contState?.inheritedCompactionSummary).toEqual({ summary: "kept compaction", tokens: 20, beforeTurn: 1 });
			// parentSession points to canonical archived srcFile so cross-gen archiveChain stays valid!
			const contHeader = readFileSync(contSession.sessionFile!, "utf8")
				.split("\n")
				.filter(Boolean)
				.map(l => JSON.parse(l) as { type?: string; parentSession?: string })
				.find(e => e.type === "session");
			expect(contHeader?.parentSession).toBe(realpathSync(srcFile));

			// 3. Depth-2 helper forked from live persistent `aster` (NO externalProfile) inherits `WHOAMI.md` READ-ONLY + pin!
			const helperSnap = join(dir, "helper-snap.json");
			const helperSession = await factory.create({
				...noopHostCallbacks,
				name: "aster-helper",
				agentId: "swarm~aster-helper-v080",
				role: "reviewer",
				brief: "helper slice",
				cwd: dir,
				sessionsDir: gen2Sessions,
				mode: { kind: "fork", sourceFile: contSession.sessionFile!, expectedSourceConversationId: contSession.sessionId, sourceAgentId: contSession.agentId },
				model: { provider: "mock", id: "m1", api: "openai-completions", reasoning: false },
				effort: undefined,
				toolNames: ["read"],
				customTools: [],
				enableLsp: false,
				appendSystemPrompt: "HELPER_CONTRACT",
				autobio: {
					profileName: "aster-helper",
					profilePath: join(dir, "unused-helper.md"),
					inheritedPrefix: true,
					forkSnapshotPath: helperSnap,
					forkSource: "aster",
					forkPinText: "HELPER PIN",
					forkPinLabel: "fork:aster-helper",
				},
				signal: new AbortController().signal,
			});
			const helperEntries = helperSession.branchEntries() as unknown as { id?: string; type?: string; customType?: string; data?: Record<string, unknown> }[];
			const helperCfg = effectiveAutobioConfig(helperEntries);
			expect(helperCfg?.agentProfile).toEqual({ name: "aster", path: asterProfile });
			expect(helperCfg?.overrides?.profileReadOnly).toBe(true);
			expect(helperSession.forkPinEntryId).toBeTruthy();

			await helperSession.dispose();
			await contSession.dispose();
		} finally {
			regGlobal.unregister(MAIN_AGENT_ID, fakeMainRef);
			await factory.dispose(Date.now() + 5000);
			await mainLive.session.dispose();
			await fakeMainSm.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v0.8.0 Round 1 regressions: B1 kill/shutdown disposal, B2 cancel/split, B3 carried brief, B4 concurrent attach, I1-I4", async () => {
	const dir = mkdtempSync(join(tmpdir(), "omp-swarm-v080-r1-"));
	try {
		const mkProf = (name: string) => {
			const p = join(dir, `${name}-whoami.md`);
			writeFileSync(p, `---\nname: ${name}\ndescription: "Persistent ${name}"\n---\n\nI am ${name}.\n`, { mode: 0o600 });
			return realpathSync(p);
		};
		const profA = mkProf("aster");
		const profB = mkProf("rhea");

		// B1: kill during hung old-session disposal waits for op.disposal and retains branch worktree!
		{
			const h1 = new Harness({ mode: "print" });
			h1.binding.autobio = true;
			execSync("git init -q && git -c user.name=a -c user.email=a@a commit -q --allow-empty -m init", { cwd: h1.binding.cwd });
			try {
				await h1.swarm({ action: "add", name: "w", brief: "work", workspace: "branch" });
				await until(() => h1.member("w").phase === "idle");
				const wt = h1.member("w").workspace.path;
				const old = h1.session("w");
				const gate = Promise.withResolvers<void>();
				h1.factory.disposeGates.set("w", gate.promise);
				const attachP = h1.rt.attachProfile(h1.member("w"), profA, h1.binding.cwd);
				await Bun.sleep(5);
				// NIT 3: op kind "profile" is reported cleanly by steerMember.
				const steer = await h1.rt.steerMember("w", "ping");
				expect(steer.ok).toBe(false);
				if (!steer.ok) expect(steer.error).toContain("attaching profile");
				await h1.rt.kill(h1.member("w"), { discardIgnored: false, keepWorkspace: false });
				expect(old.disposed).toBe(false);
				expect(h1.member("w").stoppedCleanly).toBe(false);
				expect(h1.member("w").workspace.state).toBe("retained");
				expect(existsSync(wt)).toBe(true);
				gate.resolve();
				const attachRes = await attachP;
				expect("error" in attachRes).toBe(true);
			} finally {
				await h1.close();
			}
		}

		// B2: finish{abandon:true} during attachProfile never leaves zombie idle phase or split roster/transcript binding.
		{
			const h2 = new Harness({ mode: "print" });
			h2.binding.autobio = true;
			try {
				await h2.swarm({ action: "add", name: "w", brief: "work", autobio: true });
				await until(() => h2.member("w").phase === "idle");
				const gate = Promise.withResolvers<void>();
				const origAttach = h2.factory.attachProfile.bind(h2.factory);
				h2.factory.attachProfile = async o => {
					await origAttach(o);
					await gate.promise;
				};
				const attachP = h2.rt.attachProfile(h2.member("w"), profA, h2.binding.cwd);
				await Bun.sleep(10);
				const fin = await h2.rt.finish("abandoning mid-attach", true);
				expect("error" in fin).toBe(false);
				if (!("error" in fin)) {
					expect(fin.abandoned.some(a => a.name === "w" && a.was === "attaching profile")).toBe(true);
				}
				gate.resolve();
				const attachRes = await attachP;
				expect("error" in attachRes).toBe(true);
				const m = h2.member("w");
				expect(m.phase).toBe("stopped");
				expect(m.op).toBeUndefined();
				// Transcript bind already succeeded before cancel, so roster MUST match!
				expect(m.profilePath).toBe(profA);
				expect(m.profileName).toBe("aster");
				expect(m.briefInContract).toBe(true);
				// Member is cleanly revivable (not stuck as zombie "waiting"!).
				expect(h2.rt.revive(m)).toBeUndefined();
				await until(() => m.phase === "idle");
				expect(h2.session("w").opts.autobio?.profilePath).toBe(profA);
			} finally {
				await h2.close();
			}
		}

		// B3: in-place attach on ordinary autobio:true member carries brief + slice durably in <swarm_brief>.
		{
			const h3 = new Harness({ mode: "print" });
			h3.binding.autobio = true;
			try {
				await h3.swarm({ action: "add", name: "w", brief: "STANDING-RULE-99 never touch src/secret", autobio: true });
				await until(() => h3.member("w").phase === "idle");
				const res = await h3.swarm({ action: "profile", name: "w", profile: profA });
				expect(res.details.reloaded).toBe(true);
				expect(h3.member("w").briefInContract).toBe(true);
				const prompt = h3.session("w").opts.appendSystemPrompt;
				expect(prompt).toContain("<swarm_brief");
				expect(prompt).toContain("STANDING-RULE-99 never touch src/secret");
				expect(prompt).toContain("Your brief is carried in the `<swarm_brief>` section");
				// Former prefix fork keeps brief in fork marker and points accurately to it (not "first message").
				await h3.swarm({ action: "add", name: "f", fork: "w", autobio: true, brief: "FORK-BRIEF-42" });
				await until(() => h3.member("f").phase === "idle");
				expect(h3.member("f").forkPinEntryId).toBeTruthy();
				const fRes = await h3.swarm({ action: "profile", name: "f", profile: profB });
				expect(fRes.details.reloaded).toBe(true);
				expect(h3.member("f").briefInContract).toBe(false);
				expect(h3.session("f").opts.appendSystemPrompt).toContain("Your brief is in your pinned fork identity marker");
			} finally {
				await h3.close();
			}
		}

		// B4: concurrent same-profile attaches reserve the path synchronously — only one succeeds!
		{
			const h4 = new Harness({ mode: "print" });
			h4.binding.autobio = true;
			try {
				await h4.swarm({ action: "add", name: "w1", brief: "b1" });
				await h4.swarm({ action: "add", name: "w2", brief: "b2" });
				await until(() => h4.member("w1").phase === "idle" && h4.member("w2").phase === "idle");
				const [r1, r2] = await Promise.all([
					h4.rt.attachProfile(h4.member("w1"), profA, h4.binding.cwd),
					h4.rt.attachProfile(h4.member("w2"), profA, h4.binding.cwd),
				]);
				const successes = [r1, r2].filter(r => !("error" in r));
				const errors = [r1, r2].filter((r): r is { error: string } => "error" in r);
				expect(successes).toHaveLength(1);
				expect(errors).toHaveLength(1);
				expect(errors[0]!.error).toContain("already bound");
				expect(h4.member("w1").profilePath === h4.member("w2").profilePath).toBe(false);
			} finally {
				await h4.close();
			}
		}

		// I1: failAttachProfile on live member stops it, records failure, and says "now stopped".
		{
			const h5 = new Harness({ mode: "print" });
			h5.binding.autobio = true;
			try {
				await h5.swarm({ action: "add", name: "w", brief: "b" });
				await until(() => h5.member("w").phase === "idle");
				h5.factory.failAttachProfile.set("w", "disk full");
				const r = await h5.swarm({ action: "profile", name: "w", profile: profA });
				expect(String(r.details.error)).toContain("disk full");
				expect(String(r.details.error)).toContain("now stopped");
				expect(h5.member("w").phase).toBe("stopped");
				expect(h5.member("w").failure?.kind).toBe("error");
				expect(h5.member("w").failure?.text).toContain("disk full");
				expect(h5.member("w").profilePath).toBe("");
				// Clear failure and revive cleanly.
				h5.factory.failAttachProfile.delete("w");
				expect(h5.rt.revive(h5.member("w"))).toBeUndefined();
				await until(() => h5.member("w").phase === "idle");
			} finally {
				await h5.close();
			}
		}

		// I2: autobio monitor obeys autobio-nudge and gets automatic fold-resume wake!
		{
			const h6 = new Harness({ mode: "print" });
			h6.binding.autobio = true;
			try {
				await h6.swarm({ action: "add", role: "monitor", brief: "watch", autobio: true });
				await until(() => h6.member("monitor").phase === "idle");
				let turns = 0;
				h6.factory.brains.set("monitor", async t => {
					if (++turns === 1) {
						const message = { role: "custom", customType: "autobio-nudge", content: "pause to fold" };
						t.session.emit({ type: "message_start", message });
						t.session.emit({ type: "message_end", message });
					}
				});
				await h6.post("@monitor check now");
				await until(() => turns >= 2, 3000);
				expect(turns).toBeGreaterThanOrEqual(2);
			} finally {
				await h6.close();
			}
		}

		// I3 + NIT 1: archived generation internal profiles/ rejected, plus ..x.md inside profiles/ rejected.
		{
			const h7 = new Harness({ mode: "print" });
			h7.binding.autobio = true;
			try {
				await h7.swarm({ action: "add", name: "w", brief: "b", autobio: true });
				await until(() => h7.member("w").phase === "idle");
				const gen1Internal = join(h7.dir, "profiles", "w.md");
				const dotDotInside = join(h7.dir, "profiles", "..tricky.md");
				writeFileSync(dotDotInside, `---\nname: tricky\ndescription: "d"\n---\n\nbody\n`);
				expect(h7.rt.externalProfileConflict(realpathSync(dotDotInside))).toContain("internal profiles");
				await h7.call("read_board", {});
				await h7.swarm({ action: "new", abandon: true });
				const r = await h7.swarm({ action: "add", name: "z", brief: "b", profile: gen1Internal });
				expect(String(r.details.error)).toContain("internal swarm profiles directory");
			} finally {
				await h7.close();
			}
		}

		// I4: profile + live fork gets "You were forked from" wording (NOT "Continuing your conversation ... in this new swarm").
		{
			const h8 = new Harness({ mode: "print" });
			h8.binding.autobio = true;
			try {
				await h8.swarm({ action: "add", name: "w", brief: "b" });
				await until(() => h8.member("w").phase === "idle");
				await h8.swarm({ action: "add", name: "x", fork: "w", profile: profA, brief: "b2" });
				await until(() => h8.session("x").inputs.length >= 1);
				expect(h8.session("x").inputs[0]).toContain("You were forked from `w`'s conversation");
				expect(h8.session("x").inputs[0]).not.toContain("in this new swarm");
			} finally {
				await h8.close();
			}
		}

		// R10 (B4 switch-over): member already owning profA switching to profB reserves profB against concurrent attach on another member.
		{
			const h10 = new Harness({ mode: "print" });
			h10.binding.autobio = true;
			try {
				await h10.swarm({ action: "add", name: "w1", brief: "b1" });
				await h10.swarm({ action: "add", name: "w2", brief: "b2" });
				await until(() => h10.member("w1").phase === "idle" && h10.member("w2").phase === "idle");
				const init = await h10.rt.attachProfile(h10.member("w1"), profA, h10.binding.cwd);
				expect("error" in init).toBe(false);
				const [r1, r2] = await Promise.all([
					h10.rt.attachProfile(h10.member("w1"), profB, h10.binding.cwd),
					h10.rt.attachProfile(h10.member("w2"), profB, h10.binding.cwd),
				]);
				const successes = [r1, r2].filter(r => !("error" in r));
				const errors = [r1, r2].filter((r): r is { error: string } => "error" in r);
				expect(successes).toHaveLength(1);
				expect(errors).toHaveLength(1);
				expect(errors[0]!.error).toContain("already bound");
				expect(h10.member("w1").profilePath === profB && h10.member("w2").profilePath === profB).toBe(false);
			} finally {
				await h10.close();
			}
		}

		// R11 (B2 dispose timeout + abandon): cancelled attach whose old session timed out still restores phase:"stopped" (no zombie idle).
		{
			const h11 = new Harness({ mode: "print" });
			h11.binding.autobio = true;
			try {
				await h11.swarm({ action: "add", name: "w", brief: "b" });
				await until(() => h11.member("w").phase === "idle");
				const gate = Promise.withResolvers<void>();
				h11.factory.disposeGates.set("w", gate.promise);
				const attachP = h11.rt.attachProfile(h11.member("w"), profA, h11.binding.cwd);
				await Bun.sleep(10);
				await h11.rt.finish("abandon during slow dispose", true);
				const out = await attachP;
				expect("error" in out).toBe(true);
				h11.factory.disposeGates.delete("w");
				gate.resolve();
				await until(() => !h11.member("w").drain?.pending);
				expect(h11.member("w").phase).toBe("stopped");
				expect(h11.member("w").op).toBeUndefined();
				expect(h11.rt.revive(h11.member("w"))).toBeUndefined();
				await until(() => h11.member("w").phase === "idle");
			} finally {
				await h11.close();
			}
		}

		// R12 (B3 autobio:true fork of non-autobio source): has forkPinEntryId without inheritedPrefix; brief lived in profiles/<name>.md and MUST be carried in <swarm_brief>.
		{
			const h12 = new Harness({ mode: "print" });
			h12.binding.autobio = true;
			try {
				await h12.swarm({ action: "add", name: "src", brief: "plain source" });
				await until(() => h12.member("src").phase === "idle");
				await h12.swarm({ action: "add", name: "w", fork: "src", autobio: true, brief: "STANDING-NON-INHERITED-XYZ" });
				await until(() => h12.member("w").phase === "idle");
				expect(h12.member("w").inheritedPrefix).toBe(false);
				expect(h12.member("w").forkPinEntryId).toBeTruthy();
				const r = await h12.swarm({ action: "profile", name: "w", profile: profA });
				expect(r.details.reloaded).toBe(true);
				expect(h12.member("w").briefInContract).toBe(true);
				const prompt = h12.session("w").opts.appendSystemPrompt;
				expect(prompt).toContain("<swarm_brief");
				expect(prompt).toContain("STANDING-NON-INHERITED-XYZ");
				expect(prompt).toContain("Your brief is carried in the `<swarm_brief>` section");
			} finally {
				await h12.close();
			}
		}

		// R13 (shutdown during transcript write): shutdown awaits in-flight profile op within deadline and persists bound profile to roster.
		{
			const h13 = new Harness({ mode: "print" });
			h13.binding.autobio = true;
			try {
				await h13.swarm({ action: "add", name: "w", brief: "b", autobio: true });
				await until(() => h13.member("w").phase === "idle");
				const gate = Promise.withResolvers<void>();
				const origAttach = h13.factory.attachProfile.bind(h13.factory);
				h13.factory.attachProfile = async o => {
					await origAttach(o);
					await gate.promise;
				};
				const attachP = h13.rt.attachProfile(h13.member("w"), profA, h13.binding.cwd);
				await Bun.sleep(10);
				setTimeout(() => gate.resolve(), 20);
				await h13.rt.shutdown();
				await attachP;
				h13.reopen();
				const m = h13.member("w");
				expect(m.profilePath).toBe(profA);
				expect(m.profileName).toBe("aster");
				expect(m.briefInContract).toBe(true);
				expect(m.phase).toBe("stopped");
			} finally {
				await h13.close();
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v0.8.1: matchMattermostExtension requires package identity + tool ownership; wrapMattermostExtension binds once (no-op on nested scouts)", () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-mm-match-"));
	try {
		const realDir = join(dir, "real-mm");
		const decoyDir = join(dir, "decoy-mm");
		mkdirSync(join(realDir, "src", "extension"), { recursive: true });
		mkdirSync(decoyDir, { recursive: true });
		writeFileSync(join(realDir, "package.json"), JSON.stringify({ name: "omp-mattermost", version: "0.1.0" }));
		writeFileSync(join(decoyDir, "package.json"), JSON.stringify({ name: "other-plugin", version: "1.0.0" }));
		const realEntry = join(realDir, "src", "extension", "index.ts");
		const decoyEntry = join(decoyDir, "index.ts");
		writeFileSync(realEntry, "export default function () {}\n");
		writeFileSync(decoyEntry, "export default function () {}\n");

		let bindCalls = 0;
		const realPrepared = {
			path: realEntry,
			resolvedPath: realEntry,
			error: null,
			factory: (api: { registerTool: (tool: unknown) => void }) => {
				bindCalls++;
				api.registerTool({
					name: "mattermost_status",
					label: "Mattermost Status",
					description: "status",
					defaultInactive: true,
					parameters: {},
					execute: async () => ({ content: [], details: {} }),
				});
			},
		};
		const erroredPrepared = { ...realPrepared, error: "load failed" };
		const decoyPrepared = { path: decoyEntry, resolvedPath: decoyEntry, error: null, factory: () => {} };

		expect(matchMattermostExtension([realPrepared as never], [])).toBeUndefined();
		expect(
			matchMattermostExtension([erroredPrepared as never], [
				{ extensionPath: realEntry, definition: { name: "mattermost_status" } },
			]),
		).toBeUndefined();
		expect(
			matchMattermostExtension([realPrepared as never, decoyPrepared as never], [
				{ extensionPath: decoyEntry, definition: { name: "mattermost_status" } },
			]),
		).toBeUndefined();

		const matched = matchMattermostExtension([decoyPrepared as never, realPrepared as never], [
			{ extensionPath: realEntry, definition: { name: "mattermost_status" } },
		]);
		expect(matched?.packageRoot).toBe(realDir);
		expect(matched?.version).toBe("0.1.0");

		// First bind captures ToolDefinition preserving defaultInactive + __isToolDefinition;
		// second bind (nested in-process scout) is a strict no-op (never calls factory or mutates sink).
		const sink: unknown[] = [];
		const wrapped = wrapMattermostExtension(realPrepared as never, sink as never);
		expect(wrapped.path).toBe("<omp-mattermost>");
		expect(wrapped.resolvedPath).toBe("<omp-mattermost>");
		const registeredOnHost: unknown[] = [];
		const fakeApi = { registerTool: (t: unknown) => registeredOnHost.push(t) };
		wrapped.factory!(fakeApi as never);
		expect(bindCalls).toBe(1);
		expect(sink).toHaveLength(1);
		expect(registeredOnHost).toHaveLength(1);
		expect((sink[0] as Record<string, unknown>).__isToolDefinition).toBe(true);
		expect((sink[0] as Record<string, unknown>).defaultInactive).toBe(true);

		wrapped.factory!(fakeApi as never);
		expect(bindCalls).toBe(1);
		expect(sink).toHaveLength(1);
		expect(registeredOnHost).toHaveLength(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v0.8.1: startup extension aside already streaming before attach does not strand startup brief; idle external wake emits no swarm scold", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-mm-stream-"));
	const profA = join(dir, "aster.md");
	writeFileSync(profA, "---\nname: aster\ndescription: Aster\n---\n\nI am Aster.\n");
	try {
		const h = new Harness({ mode: "print" });
		h.binding.autobio = true;
		try {
			// Intercept factory.create to simulate an extension (omp-mattermost) starting an
			// autonomous offline-backlog turn during initializeExtensions BEFORE factory.create returns.
			const origCreate = h.factory.create.bind(h.factory);
			let extStreaming = false;
			let extLastAssistant: { role: "assistant"; content: { type: "text"; text: string }[]; stopReason: string } | undefined;
			let injectStartupStream = true;
			h.factory.create = async o => {
				const sess = await origCreate(o);
				if (injectStartupStream) {
					injectStartupStream = false;
					const protoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(sess), "isStreaming")!;
					const origLast = sess.getLastAssistantMessage.bind(sess);
					extStreaming = true;
					Object.defineProperty(sess, "isStreaming", {
						configurable: true,
						get: () => extStreaming || Boolean(protoDesc.get?.call(sess)),
					});
					sess.getLastAssistantMessage = () => extLastAssistant ?? origLast();
				}
				return sess;
			};

			h.factory.brains.set("aster", async t => {
				await t.call("post_message", { text: "@coordinator [done] BRIEF-DELIVERED" });
			});
			await h.swarm({ action: "add", name: "aster", profile: profA, brief: "SWARM-BRIEF-AFTER-BACKLOG" });
			const m = h.member("aster");
			const sess = h.session("aster");
			// Member must stay working (NOT idle!) while startup backlog turn is streaming, and
			// must not have called prompt() yet.
			expect(m.phase).toBe("working");
			expect(sess.inputs).toHaveLength(0);

			// Now the startup backlog turn finishes cleanly: agent_end MUST settle and deliver the brief!
			extStreaming = false;
			extLastAssistant = { role: "assistant", content: [{ type: "text", text: "Handled Mattermost backlog." }], stopReason: "stop" };
			sess.emit({ type: "message_end", message: extLastAssistant });
			sess.emit({ type: "agent_end" });
			extLastAssistant = undefined;
			await until(() => sess.inputs.length >= 1 && m.phase === "idle");
			expect(sess.inputs[0]).toContain("SWARM-BRIEF-AFTER-BACKLOG");
			expect(m.briefPresented).toBe(true);

			// Now simulate a live Mattermost aside waking the IDLE member (m.cycle is undefined):
			// it must transition idle -> working -> idle with ZERO silent-finish scold!
			const inputsBefore = sess.inputs.length;
			extStreaming = true;
			sess.emit({ type: "agent_start" });
			expect(m.phase).toBe("working");
			extStreaming = false;
			extLastAssistant = { role: "assistant", content: [{ type: "text", text: "Replied on Mattermost." }], stopReason: "stop" };
			sess.emit({ type: "message_end", message: extLastAssistant });
			sess.emit({ type: "agent_end" });
			extLastAssistant = undefined;
			await until(() => m.phase === "idle");
			await Bun.sleep(40);
			expect(m.nudgePending).toBe(false);
			expect(sess.inputs.length).toBe(inputsBefore);
		} finally {
			await h.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v0.8.1 Round 2 regressions: aborted startup backlog reconciles brief & revive resume; paused-run and dropped-aside startup states recover", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-mm-r2-"));
	const profA = join(dir, "aster.md");
	writeFileSync(profA, "---\nname: aster\ndescription: Aster\n---\n\nI am Aster.\n");
	try {
		// 1. Aborted startup backlog turn BEFORE brief delivery MUST still reconcile and deliver brief,
		//    while aborting a normal post-brief turn stays idle without re-waking.
		{
			const h = new Harness({ mode: "print" });
			h.binding.autobio = true;
			try {
				const origCreate = h.factory.create.bind(h.factory);
				let extStreaming = false;
				let extLast: { role: "assistant"; content: { type: "text"; text: string }[]; stopReason: string } | undefined;
				let inject = true;
				h.factory.create = async o => {
					const sess = await origCreate(o);
					if (inject) {
						inject = false;
						const protoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(sess), "isStreaming")!;
						const origLast = sess.getLastAssistantMessage.bind(sess);
						extStreaming = true;
						Object.defineProperty(sess, "isStreaming", {
							configurable: true,
							get: () => extStreaming || Boolean(protoDesc.get?.call(sess)),
						});
						sess.getLastAssistantMessage = () => extLast ?? origLast();
					}
					return sess;
				};
				h.factory.brains.set("aster", async t => {
					await t.call("post_message", { text: "@coordinator [done] BRIEF-AFTER-ABORT" });
				});
				await h.swarm({ action: "add", name: "aster", profile: profA, brief: "SWARM-BRIEF-AFTER-ABORT" });
				const m = h.member("aster");
				const sess = h.session("aster");
				expect(m.phase).toBe("working");
				expect(sess.inputs).toHaveLength(0);

				extStreaming = false;
				extLast = { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "aborted" };
				sess.emit({ type: "message_end", message: extLast });
				sess.emit({ type: "agent_end" });
				extLast = undefined;
				await until(() => sess.inputs.length >= 1 && m.phase === "idle");
				expect(sess.inputs[0]).toContain("SWARM-BRIEF-AFTER-ABORT");
				expect(m.briefPresented).toBe(true);

				// Aborting an idle external wake AFTER brief is presented must stay idle without re-waking.
				const inputsBefore = sess.inputs.length;
				extStreaming = true;
				sess.emit({ type: "agent_start" });
				extStreaming = false;
				extLast = { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "aborted" };
				sess.emit({ type: "message_end", message: extLast });
				sess.emit({ type: "agent_end" });
				extLast = undefined;
				await until(() => m.phase === "idle");
				await Bun.sleep(40);
				expect(sess.inputs.length).toBe(inputsBefore);

				// Same aborted startup backlog on revive MUST reconcile reminders.resume!
				await h.rt.shutdown();
				h.reopen();
				const origCreate2 = h.factory.create.bind(h.factory);
				let revStreaming = false;
				let revLast: { role: "assistant"; content: { type: "text"; text: string }[]; stopReason: string } | undefined;
				let revInject = true;
				h.factory.create = async o => {
					const sess2 = await origCreate2(o);
					if (revInject) {
						revInject = false;
						const protoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(sess2), "isStreaming")!;
						const origLast = sess2.getLastAssistantMessage.bind(sess2);
						revStreaming = true;
						Object.defineProperty(sess2, "isStreaming", {
							configurable: true,
							get: () => revStreaming || Boolean(protoDesc.get?.call(sess2)),
						});
						sess2.getLastAssistantMessage = () => revLast ?? origLast();
					}
					return sess2;
				};
				h.factory.brains.set("aster", async t => {
					await t.call("post_message", { text: "@coordinator [done] REVIVED-AFTER-ABORT" });
				});
				await h.swarm({ action: "revive", name: "aster" });
				await until(() => h.member("aster").phase === "working", 2000, "revived aster streaming");
				const m2 = h.member("aster");
				const s2 = h.session("aster");
				expect(m2.phase).toBe("working");
				expect(m2.reminders.resume).toBeDefined();
				revStreaming = false;
				revLast = { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "aborted" };
				s2.emit({ type: "message_end", message: revLast });
				s2.emit({ type: "agent_end" });
				revLast = undefined;
				await until(() => s2.inputs.length >= 1 && m2.phase === "idle");
				expect(s2.inputs[0]).toContain("You are live again");
				expect(m2.reminders.resume).toBeUndefined();
			} finally {
				await h.close();
			}
		}

		// 2. Paused run at attach (isRunActive=true, isStreaming=false) bumps runId and reconciles on agent_end.
		{
			const h = new Harness({ mode: "print" });
			h.binding.autobio = true;
			try {
				const origCreate = h.factory.create.bind(h.factory);
				let extRunActive = false;
				let extLast: { role: "assistant"; content: { type: "text"; text: string }[]; stopReason: string } | undefined;
				let inject = true;
				h.factory.create = async o => {
					const sess = await origCreate(o);
					if (inject) {
						inject = false;
						const protoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(sess), "isRunActive")!;
						const origLast = sess.getLastAssistantMessage.bind(sess);
						extRunActive = true;
						Object.defineProperty(sess, "isRunActive", {
							configurable: true,
							get: () => extRunActive || Boolean(protoDesc.get?.call(sess)),
						});
						sess.getLastAssistantMessage = () => extLast ?? origLast();
					}
					return sess;
				};
				h.factory.brains.set("aster", async t => {
					await t.call("post_message", { text: "@coordinator [done] BRIEF-AFTER-PAUSED" });
				});
				await h.swarm({ action: "add", name: "aster", profile: profA, brief: "SWARM-BRIEF-AFTER-PAUSED" });
				const m = h.member("aster");
				const sess = h.session("aster");
				expect(m.phase).toBe("working");
				expect(sess.inputs).toHaveLength(0);
				extRunActive = false;
				extLast = { role: "assistant", content: [{ type: "text", text: "Done paused." }], stopReason: "stop" };
				sess.emit({ type: "message_end", message: extLast });
				sess.emit({ type: "agent_end" });
				extLast = undefined;
				await until(() => sess.inputs.length >= 1 && m.phase === "idle");
				expect(sess.inputs[0]).toContain("SWARM-BRIEF-AFTER-PAUSED");
			} finally {
				await h.close();
			}
		}

		// 3. Startup aside dropped during prompt setup before agent_start (no agent_end ever arrives):
		//    waitForStreamEnd() settles and delivers the startup brief.
		{
			const h = new Harness({ mode: "print" });
			h.binding.autobio = true;
			try {
				const origCreate = h.factory.create.bind(h.factory);
				let extStreaming = false;
				const streamEnd = Promise.withResolvers<void>();
				let inject = true;
				h.factory.create = async o => {
					const sess = await origCreate(o);
					if (inject) {
						inject = false;
						const protoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(sess), "isStreaming")!;
						extStreaming = true;
						Object.defineProperty(sess, "isStreaming", {
							configurable: true,
							get: () => extStreaming || Boolean(protoDesc.get?.call(sess)),
						});
						(sess as unknown as { waitForStreamEnd: () => Promise<void> }).waitForStreamEnd = () => streamEnd.promise;
					}
					return sess;
				};
				h.factory.brains.set("aster", async t => {
					await t.call("post_message", { text: "@coordinator [done] BRIEF-AFTER-DROPPED-ASIDE" });
				});
				await h.swarm({ action: "add", name: "aster", profile: profA, brief: "SWARM-BRIEF-AFTER-DROPPED-ASIDE" });
				const m = h.member("aster");
				const sess = h.session("aster");
				expect(m.phase).toBe("working");
				expect(sess.inputs).toHaveLength(0);
				// Drop the startup aside without emitting agent_start or agent_end:
				extStreaming = false;
				streamEnd.resolve();
				await until(() => sess.inputs.length >= 1 && m.phase === "idle");
				expect(sess.inputs[0]).toContain("SWARM-BRIEF-AFTER-DROPPED-ASIDE");
			} finally {
				await h.close();
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
