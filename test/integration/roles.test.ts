// Leads and reviewers: who may add or fork them, what they may do with their helpers, and the role
// text each session gets. The role skills here are stubs, so no test depends on the shipped prose.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { TaskRole } from "../../src/board/types.ts";
import { fastTimers, Harness, until } from "../helpers/harness.ts";
import type { Brain, ToolOut } from "../helpers/scripted-session.ts";

const TASK_ROLES: readonly TaskRole[] = ["worker", "lead", "reviewer"];
const report: Brain = async t => {
	await t.call("post_message", { text: "@coordinator ok" });
};

let h: Harness;
beforeEach(() => {
	fastTimers();
	const root = mkdtempSync(join(tmpdir(), "swarm-roles-"));
	h = new Harness({ root, packageDir: join(root, "package") });
	h.binding.autobio = true;
	h.factory.defaultBrain = report;
	for (const role of ["lead", "reviewer", "narrator", "monitor"]) writeSkill(role, `${role} playbook`);
});
afterEach(() => h.close());

const skillFile = (role: string): string => join(h.deps.packageDir, "skills", `swarm_${role}`, "SKILL.md");

function writeSkill(role: string, body: string): void {
	mkdirSync(dirname(skillFile(role)), { recursive: true });
	writeFileSync(skillFile(role), `---\nname: swarm_${role}\nhide: true\n---\n\n${body}\n`);
}

const idle = (name: string): Promise<void> => until(() => h.member(name).detail === "idle", 2000, `${name} idle`);

/** Adds a member and gives it a saved transcript, so that it can be a fork source. */
async function add(name: string, role: TaskRole, params: Record<string, unknown> = {}): Promise<void> {
	const r = await h.swarm({ action: "add", name, role, brief: `${name}'s piece`, ...params });
	expect(r.details.errors ?? r.details.error).toBeUndefined();
	await idle(name);
	saveTranscript(name);
}

function saveTranscript(name: string): void {
	const m = h.member(name);
	const file = join(h.rt.dir, "sessions", basename(m.sessionFile!));
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: m.conversationId, timestamp: "2026-12-22T00:00:00.000Z", cwd: h.binding.cwd })}\n`);
}

/** Wakes `name`, which makes one swarm call in the middle of that turn and then reports. */
async function as(name: string, params: Record<string, unknown>): Promise<ToolOut> {
	const { promise, resolve } = Promise.withResolvers<ToolOut>();
	h.factory.brains.set(name, async t => {
		h.factory.brains.set(name, report);
		resolve(await t.call("swarm", params));
		await report(t);
	});
	await h.post(`@${name} go`);
	const out = await promise;
	await idle(name);
	return out;
}

function commitRepo(): void {
	const repo = h.binding.cwd;
	execFileSync("git", ["init", "-q", repo]);
	execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
}

describe("adding", () => {
	for (const adder of TASK_ROLES) {
		test(`a ${adder} adds workers and reviewers, which cannot add anyone; other roles are the coordinator's to add`, async () => {
			await add("a", adder);
			for (const role of ["lead", "narrator", "monitor"]) {
				const refused = await as("a", { action: "add", role, ...(role === "lead" ? { name: "x", brief: "x" } : {}) });
				expect(refused.details.error).toBe(`only the coordinator adds a ${role}`);
			}
			expect([...h.rt.members.keys()]).toEqual(["coordinator", "a"]);
			for (const role of [undefined, "reviewer"]) {
				const name = `a-${role ?? "helper"}`;
				const added = await as("a", { action: "add", name, role, brief: "part of it" });
				expect(added.details.added).toMatchObject([{ name, role: role ?? "worker" }]);
				expect(h.member(name).addedBy).toBe("a");
				await idle(name);
				expect((await as(name, { action: "add", name: "deeper", brief: "x" })).details.error).toBe("helpers can be nested at most 2 deep");
			}
		});
	}

	test("a lead or reviewer is named and briefed like a worker", async () => {
		for (const role of ["lead", "reviewer"]) {
			expect((await h.swarm({ action: "add", role, brief: "x" })).details.error).toBe("name is required");
			expect((await h.swarm({ action: "add", role, name: "x" })).details.error).toBe("brief is required");
			expect((await h.swarm({ action: "add", role, name: "monitor-2", brief: "x" })).details.error).toContain("may not be named monitor-2");
		}
		expect((await h.swarm({ action: "add", role: "critic", name: "x", brief: "x" })).details.error).toContain("worker, lead, reviewer, narrator, monitor");
	});

	test("leads and reviewers get a worker's tools and defaults, and a role block that adds to the contract", async () => {
		await add("w", "worker");
		const worker = h.session("w").opts;
		expect(worker.appendSystemPrompt).not.toContain("<swarm_role");
		for (const role of ["lead", "reviewer"] as const) {
			await add(role, role);
			const { opts } = h.session(role);
			expect(opts).toMatchObject({ role, toolNames: worker.toolNames, enableLsp: worker.enableLsp });
			expect([...h.session(role).tools.keys()]).toEqual([...h.session("w").tools.keys()]);
			expect(h.member(role)).toMatchObject({ role, wakeMode: "mentions" });
			expect(opts.appendSystemPrompt).toEndWith(
				`</swarm_worker>\n<swarm_role name="${role}">\nThis role adds to the rules above; all of them still apply.\n${role} playbook\n</swarm_role>`,
			);
		}
	});
});

describe("forking", () => {
	const REFUSED = "a reviewer can fork only a reviewer or the coordinator";

	test("a reviewer starts fresh or forks a reviewer or the coordinator, never an author", async () => {
		await add("w", "worker");
		await add("l", "lead");
		await add("r", "reviewer");
		h.binding.file = join(h.root, "main.jsonl");
		writeFileSync(h.binding.file, "{}\n");
		for (const fork of ["w", "l"]) {
			const r = await h.swarm({ action: "add", name: "x", role: "reviewer", brief: "check", fork });
			expect(r.details.error).toContain(REFUSED);
		}
		// Not even its own adder.
		expect((await as("l", { action: "add", name: "x", role: "reviewer", brief: "check", fork: "l" })).details.error).toContain(REFUSED);
		expect(h.rt.members.has("x")).toBe(false);

		for (const [name, fork] of [["r1", undefined], ["r2", "r"], ["r3", "coordinator"]] as const) {
			const r = await h.swarm({ action: "add", name, role: "reviewer", brief: "check", fork });
			expect(r.details.added).toMatchObject([{ name, role: "reviewer" }]);
			expect(h.member(name).fork).toBe(fork ?? "");
		}
		const split = await as("r", { action: "add", name: "r-axis", role: "reviewer", brief: "check", tasks: ["one", "two"], fork: "r" });
		expect(split.details.added).toMatchObject([{ name: "r-axis-1", role: "reviewer" }, { name: "r-axis-2", role: "reviewer" }]);
		// Only reviewers are restricted: an author may continue a reviewer's or a lead's conversation.
		expect((await h.swarm({ action: "add", name: "fixer", brief: "fix", fork: "r" })).isError).toBeUndefined();
	});

	test("the rule holds for archived sources, and a refusal leaves no staged copy behind", async () => {
		await add("w", "worker");
		await add("l", "lead");
		await add("r", "reviewer");
		expect((await h.swarm({ action: "new", title: "next", abandon: true })).isError).toBeUndefined();

		const tmp = process.env.TMPDIR;
		const staging = join(h.root, "staging");
		mkdirSync(staging);
		process.env.TMPDIR = staging;
		try {
			for (const fork of ["g1/w", "g1/l", "prev/l"]) {
				const r = await h.swarm({ action: "add", name: "x", role: "reviewer", brief: "check", fork });
				expect(r.details.error).toContain(REFUSED);
			}
			expect(h.rt.members.has("x")).toBe(false);
			const r = await h.swarm({ action: "add", name: "x", role: "reviewer", brief: "check", fork: "prev/r" });
			expect(r.details.added).toMatchObject([{ name: "x", role: "reviewer" }]);
			const { mode } = h.session("x").opts;
			expect(mode.kind === "fork" && mode.sourceFile).toStartWith(staging);
			expect(readdirSync(staging)).toEqual([]);
		} finally {
			if (tmp === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = tmp;
		}
	});

	test("a lead forks itself mid-turn: each child is told its own role and, in a worktree, which paths are its own", async () => {
		commitRepo();
		await add("l", "lead", { autobio: true });
		const work = h.binding.cwd;
		const add2 = (name: string, params: Record<string, unknown>) =>
			as("l", { action: "add", name, brief: "build it", fork: "l", autobio: true, ...params });

		expect((await add2("l-impl", { tasks: ["left", "right"], workspace: "branch" })).details.added).toHaveLength(2);
		for (const name of ["l-impl-1", "l-impl-2"]) {
			const m = h.member(name);
			const { opts } = h.session(name);
			expect(m).toMatchObject({ role: "worker", addedBy: "l", fork: "l", inheritedPrefix: true });
			expect(m.forkPinEntryId).toStartWith("pin-");
			expect(opts.appendSystemPrompt).not.toContain("<swarm_role");
			const pin = opts.autobio?.forkPinText ?? "";
			const own = m.workspace.path;
			expect(own).not.toBe(work);
			expect(pin).toContain("Your role is `worker`.");
			expect(pin).toContain(`written in \`${work}\`, but you work in \`${own}\`.`);
			// The role statement precedes the contract it points to.
			expect(pin.indexOf("Your role is")).toBeLessThan(pin.indexOf(`You are \`${name}\``));
		}

		await add2("l-here", {});
		const here = h.session("l-here").opts.autobio?.forkPinText;
		expect(here).toContain("Your role is `worker`.");
		expect(here).not.toContain("you work in");
	});

	test("a reviewer's fork of itself gets its own role block in its marker", async () => {
		await add("r", "reviewer", { autobio: true });
		await as("r", { action: "add", name: "r-half", role: "reviewer", brief: "one half", fork: "r", autobio: true });
		const pin = h.session("r-half").opts.autobio?.forkPinText;
		expect(pin).toContain("Your role is `reviewer`.");
		expect(pin).toContain('<swarm_role name="reviewer">\nThis role adds to the rules above; all of them still apply.\nreviewer playbook\n</swarm_role>');
	});

	test("a plain fork learns from its first message which directories its history belongs to", async () => {
		commitRepo();
		await add("w", "worker");
		await add("copy", "worker", { fork: "w", workspace: "branch" });
		await add("copy-of-copy", "worker", { fork: "copy", workspace: "branch" });
		await add("back", "worker", { fork: "copy" });
		await add("beside", "worker", { fork: "w" });
		const work = h.binding.cwd;
		const path = (name: string) => h.member(name).workspace.path;
		const first = (name: string) => h.session(name).inputs[0];
		expect(first("copy")).toContain(`written in \`${work}\`, but you work in \`${path("copy")}\`.`);
		expect(first("copy-of-copy")).toContain(`written in \`${path("copy")}\` and \`${work}\`, but you work in \`${path("copy-of-copy")}\`.`);
		expect(first("back")).toContain(`written in \`${path("copy")}\`, but you work in \`${work}\`.`);
		expect(first("beside")).not.toContain("you work in");
	});
});

test("a lead manages its own helpers of every role, and nobody else's", async () => {
	await h.swarm({ action: "channel", op: "create", channel: "core" });
	await add("l", "lead");
	await add("other", "worker", { autobio: true });
	for (const role of ["worker", "reviewer"]) {
		const name = `l-${role}`;
		await as("l", { action: "add", name, role, brief: "x", autobio: true });
		await idle(name);
		expect((await as("l", { action: "merge", name })).details).toMatchObject({ merged: name, status: "ok" });
		expect((await as("l", { action: "model", name, model: "mock/worker-b", effort: "low" })).isError).toBeUndefined();
		expect((await as("l", { action: "channel", op: "subscribe", name, channel: "core", wake_mode: "anything" })).isError).toBeUndefined();
		expect(h.member(name)).toMatchObject({ model: "mock/worker-b", wakeMode: "anything", channels: ["core"] });
		expect((await as("l", { action: "kill", name })).isError).toBeUndefined();
		expect(h.member(name).killed).toBe(true);
	}
	for (const params of [{ action: "merge" }, { action: "kill" }, { action: "model", model: "mock/worker-b" }, { action: "channel", op: "subscribe", channel: "core" }])
		expect(JSON.stringify((await as("l", { ...params, name: "other" })).details)).toMatch(/"error":"[^"]*\bonly\b/);
	expect(h.member("other")).toMatchObject({ killed: false, channels: null });
});

test("a helper's failure is reported to its lead as well as the coordinator", async () => {
	await add("l", "lead");
	h.factory.brains.set("l-impl", async t => t.fail("out of quota"));
	await as("l", { action: "add", name: "l-impl", brief: "x" });
	await until(() => h.session("l").inputs.some(i => /! .*l-impl.*out of quota/.test(i)), 2000, "the lead is told");
	expect(h.rt.coordinator.notices.some(n => n.text.includes("l-impl") && n.text.includes("out of quota"))).toBe(true);
});

for (const role of ["lead", "reviewer"] as const) {
	test(`finish waits for a working ${role}`, async () => {
		const done = Promise.withResolvers<void>();
		h.factory.brains.set("m", async t => {
			await done.promise;
			await t.call("post_message", { text: "@coordinator [done]" });
		});
		await h.swarm({ action: "add", name: "m", role, brief: "x" });
		await until(() => h.member("m").phase === "working", 1000, "working");
		expect((await h.swarm({ action: "finish", summary: "early" })).details.error).toContain("m is working");
		done.resolve();
		await idle("m");
		await h.call("read_board", {});
		expect((await h.swarm({ action: "finish", summary: "all verified" })).details.completion).toBe("accepted");
	});
}

describe("role instructions", () => {
	for (const [problem, breakIt, error] of [
		["missing", () => rmSync(skillFile("lead")), "the lead instructions cannot be read"],
		["empty", () => writeSkill("lead", ""), "the lead instructions are empty"],
	] as const) {
		test(`${problem} ones fail the add and leave nothing behind`, async () => {
			commitRepo();
			breakIt();
			const params = { action: "add", name: "l", role: "lead", brief: "x", workspace: "branch", autobio: true };
			const r = await h.swarm(params);
			expect(r.details.added).toEqual([]);
			expect(r.details.errors).toEqual([{ name: "l", error: expect.stringContaining(error) }]);
			expect(h.rt.members.has("l")).toBe(false);
			expect(JSON.parse(readFileSync(join(h.dir, "members.json"), "utf8")).members).not.toHaveProperty("l");
			expect(existsSync(join(h.dir, "profiles", "l.md"))).toBe(false);
			expect(execFileSync("git", ["-C", h.binding.cwd, "branch", "--list", "swarm/*"], { encoding: "utf8" })).toBe("");
			expect(h.factory.created).toEqual([]);
			writeSkill("lead", "lead playbook");
			expect((await h.swarm(params)).details.added).toMatchObject([{ name: "l", role: "lead" }]);
		});

		test(`${problem} ones fail a revive that can be retried`, async () => {
			await add("l", "lead");
			await h.rt.shutdown();
			breakIt();
			h.reopen();
			await h.swarm({ action: "revive", name: "l" });
			await until(() => !!h.member("l").failure, 1000, "failure recorded");
			expect(h.member("l").failure).toMatchObject({ kind: "error", text: expect.stringContaining(error) });
			writeSkill("lead", "a newer playbook");
			await h.swarm({ action: "revive", name: "l" });
			await until(() => h.member("l").phase === "idle", 1000, "revived");
			expect(h.session("l").opts.appendSystemPrompt).toContain("a newer playbook");
		});
	}
});

describe("restart", () => {
	test("a lead and a reviewer keep their role, helpers and role text", async () => {
		await add("l", "lead");
		await add("r", "reviewer");
		await as("l", { action: "add", name: "l-impl", brief: "x" });
		await idle("l-impl");
		await h.rt.shutdown();
		h.reopen();
		for (const role of ["lead", "reviewer"] as const) {
			const name = role[0]!;
			expect(h.member(name)).toMatchObject({ role, wakeMode: "mentions", phase: "stopped" });
			await h.swarm({ action: "revive", name });
			await until(() => h.member(name).phase === "idle", 1000, `${name} revived`);
			expect(h.session(name).opts).toMatchObject({ role, enableLsp: true });
			expect(h.session(name).opts.appendSystemPrompt).toContain(`<swarm_role name="${role}">`);
		}
		expect((await as("l", { action: "kill", name: "l-impl" })).isError).toBeUndefined();
		expect(h.member("l-impl").killed).toBe(true);
	});

	test("a role this version does not know loads as worker", async () => {
		await add("w", "worker");
		await h.rt.shutdown();
		const file = join(h.dir, "members.json");
		const roster = JSON.parse(readFileSync(file, "utf8"));
		roster.members.w.role = "critic";
		writeFileSync(file, JSON.stringify(roster));
		h.reopen();
		expect(h.member("w").role).toBe("worker");
		await h.swarm({ action: "revive", name: "w" });
		await until(() => h.member("w").phase === "idle", 1000, "revived");
		expect(h.session("w").opts.role).toBe("worker");
	});
});
