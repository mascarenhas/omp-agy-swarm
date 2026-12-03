// Opt-in omp-autobio worker integration: availability checks, transport guards, brief-as-profile
// creation & rollback, minimal turn-1 firstMessage, turn-end standby, and restart/revive behavior.

import { afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	effectiveAutobioConfig,
	matchAutobioExtension,
	validateAutobioProfileFile,
	validateRevivedAutobioBinding,
	wrapAutobioExtension,
} from "../../src/runtime/omp-adapter.ts";
import { type ModelInfo, WorkerAutobioError } from "../../src/runtime/ports.ts";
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

test("autobio is refused for narrator/monitor and unsupported transports, while autobio:false stays allowed", async () => {
	harness(true);
	for (const role of ["narrator", "monitor"] as const) {
		const denied = await h.swarm({ action: "add", role, autobio: true });
		expect(denied.isError).toBe(true);
		expect(String(denied.details.error)).toContain("autobio");
	}
	// False-padded autobio does not break role workers.
	const okMon = await h.swarm({ action: "add", role: "monitor", autobio: false });
	expect(okMon.isError).toBeUndefined();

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
});

test("autobio worker writes brief to <swarm_dir>/profiles/<name>.md, refers to it in turn 1, and ends turn on standby", async () => {
	harness(true);
	const brief = "## Role\nOwn parser.\n\n## Standing instructions\nKeep AST pure.\n\n## Initial task\nParse expressions.";
	const inputs: string[] = [];
	const waitResults: Record<string, unknown>[] = [];
	h.factory.brains.set("parser", async t => {
		inputs.push(t.input);
		await t.call("post_message", { text: "@coordinator ack" });
		const w = await t.call("swarm_wait", {});
		waitResults.push(w.details);
	});

	const res = await h.swarm({ action: "add", name: "parser", brief, model: "mock/worker-a", autobio: true });
	expect(res.isError).toBeUndefined();
	expect(res.details.added).toMatchObject([{ name: "parser", autobio: true }]);

	await until(() => waitResults.length === 1 && h.member("parser").phase === "idle", 2000, "parser idle after end_turn");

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
	expect(opts.appendSystemPrompt).toContain("For standby after posting, end your turn");

	// Turn 1 firstMessage refers to Core Identity Profile without duplicating brief; board still carries full brief.
	expect(inputs[0]).toContain("Begin work on your brief from coordinator (board #1), which is loaded in your Core Identity Profile above.");
	expect(inputs[0]).not.toContain("Keep AST pure.");
	expect(h.rt.board.messages[0]?.text).toContain("Keep AST pure.");

	// Untimed swarm_wait ends the turn so completed turns can fold; follow-up post opens turn 2.
	expect(waitResults[0]).toMatchObject({ woke: "end_turn" });
	expect(h.member("parser").waiter).toBeUndefined();

	const status = await h.swarm({ action: "status" });
	expect((status.details.members as Record<string, unknown>[]).find(m => m.name === "parser")).toMatchObject({
		name: "parser",
		autobio: true,
	});

	await h.post("@parser phase 2");
	await until(() => inputs.length === 2 && waitResults.length === 2, 2000, "parser woke for turn 2");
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
