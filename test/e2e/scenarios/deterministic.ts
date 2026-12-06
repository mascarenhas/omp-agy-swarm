// D0–D14 (§12.3): deterministic scenarios against the real omp binary and the scripted mock.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveOmpBin, stripNodeModulesBins } from "../../../scripts/omp-bin.ts";
import { paddedAdd, paddedWait } from "../../fixtures/zero-filled.ts";
import { board, type Ctx, metrics, requests, roster } from "../check.ts";
import type { Rule, Script } from "../mock-llm/server.ts";
import { REPO, type Scenario, tool } from "../scenario.ts";
const FAKE_AUTOBIO = join(REPO, "test", "fixtures", "fake-autobio");

const SWARM_TOOLS = ["swarm", "post_message", "read_board", "swarm_wait"];
const NEVER = ["wait", "manage_skill", "new_context"];

const all = (...markers: string[]) => `^${markers.map(m => `(?=.*${m})`).join("")}`;
const finish = (summary: string): Rule["reply"] => ({ tools: [tool("swarm", { action: "finish", summary })] });
const accepted: Rule = { when: '"completion":"accepted"', reply: { text: "FINAL: the swarm finished." } };
const waitAgain: Rule = { when: "^tool:", reply: { tools: [tool("swarm_wait", {})] } };

/** A worker that posts `text` on its brief, then waits. */
function reporter(name: string, text: string): Rule[] {
	return [
		{ when: `You are \`${name}\``, reply: { tools: [tool("post_message", { text })] } },
		{ when: `^tool: \\{"seq":`, reply: { tools: [tool("swarm_wait", {})] } },
	];
}

function gitOut(cwd: string, ...a: string[]): string {
	return execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
}

/** The coordinator's own transcript (for tool results the mock log does not keep). */
function coordinatorTranscript(c: Ctx): string {
	if (!existsSync(c.sessions)) return "";
	return readdirSync(c.sessions, { recursive: true })
		.map(String)
		.filter(f => f.endsWith(".jsonl"))
		.map(f => readFileSync(join(c.sessions, f), "utf8"))
		.join("\n");
}

function basicCoordinator(add: Record<string, unknown>, markers: string[]): Script[string] {
	return {
		rules: [accepted, { when: "^tool:", whenAny: all(...markers), reply: finish("work verified") }, waitAgain],
		default: { tools: [tool("swarm", { action: "add", ...add })] },
	};
}

const D0a: Scenario = {
	id: "D0a",
	title: "launch with --no-extensions -e <dir>: tools on turn 1, skills resolve, no web listener in print mode",
	script: () => ({
		coord: {
			rules: [
				accepted,
				{ when: "^tool:", whenAny: all("DONE-w"), reply: finish("w reported") },
				{ when: "^tool:", whenAny: all("You are the swarm coordinator", "The swarm.s Overview"), times: 1, reply: { tools: [tool("swarm", { action: "add", name: "w", brief: "report", model: "mock/worker-a" })] } },
				waitAgain,
			],
			default: { tools: [tool("read", { path: "skill://swarm" }), tool("read", { path: "skill://swarm_pane" })] },
		},
		"worker-a": { rules: reporter("w", "@coordinator [done] DONE-w") },
	}),
	runs: [{ prompt: "start", env: { OMP_SWARM_UI: "1" } }],
	check: (c, k) => {
		const first = requests(c, "coord")[0];
		for (const t of SWARM_TOOLS) k.ok(first?.tools.includes(t), `turn 1 offers ${t}`);
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		k.ok(requests(c, "coord").length >= 4, "the coordinator kept talking to the extension provider after workers existed");
	},
};

const D0b: Scenario = {
	id: "D0b",
	title: "launch via `omp plugin link`",
	setup: c => {
		execFileSync(resolveOmpBin(), ["plugin", "link", REPO], {
			env: { ...process.env, PATH: stripNodeModulesBins(process.env.PATH), PI_CODING_AGENT_DIR: c.agent },
			stdio: "ignore",
		});
	},
	script: D0a.script,
	runs: [{ prompt: "start", pluginArgs: [] }],
	check: (c, k) => {
		const first = requests(c, "coord")[0];
		for (const t of SWARM_TOOLS) k.ok(first?.tools.includes(t), `turn 1 offers ${t}`);
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
	},
};

const D0c: Scenario = {
	id: "D0c",
	title: "--no-session: private ephemeral swarm dir, no web listener in JSON mode",
	noSwarmDirEnv: true,
	script: () => ({ coord: basicCoordinator({ name: "w", brief: "report", model: "mock/worker-a" }, ["DONE-w"]), "worker-a": { rules: reporter("w", "@coordinator [done] DONE-w") } }),
	runs: [{ prompt: "start", args: ["--no-session", "--mode", "json"], env: { OMP_SWARM_UI: "1" } }],
	check: (c, k) => {
		const m = /omp-agy-swarm: swarm directory (\S+)/.exec(c.runs[0]?.stderr ?? "");
		k.ok(m, "the ephemeral swarm dir is printed once on stderr");
		if (!m?.[1]) return;
		k.ok(m[1].includes("omp-agy-swarm-"), "mkdtemp dir");
		const met = JSON.parse(readFileSync(join(m[1], "metrics.json"), "utf8"));
		k.eq(met.outcome.value, "complete", "outcome");
		rmSync(m[1], { recursive: true, force: true });
	},
};

const D1: Scenario = {
	id: "D1",
	title: "3 workers on 3 models/efforts write files and report; coordinator verifies and finishes",
	script: () => ({
		coord: {
			rules: [accepted, { when: "^tool:", whenAny: all("DONE-alpha", "DONE-beta", "DONE-gamma"), reply: finish("alpha, beta and gamma wrote their files") }, waitAgain],
			default: {
				tools: [
					tool("swarm", { action: "add", name: "alpha", brief: "write alpha.txt", model: "mock/worker-a", effort: "low" }),
					tool("swarm", { action: "add", name: "beta", brief: "write beta.txt", model: "mock/worker-b", effort: "high" }),
					tool("swarm", { action: "add", name: "gamma", brief: "write gamma.txt", model: "mock/plain" }),
				],
			},
		},
		...Object.fromEntries(
			[
				["worker-a", "alpha"],
				["worker-b", "beta"],
				["plain", "gamma"],
			].map(([model, name]) => [
				model,
				{
					rules: [
						{ when: `You are \`${name}\``, reply: { tools: [tool("task", {
							context: "Check native scaffold permissions.",
							tasks: [{ name: "denied", agent: "task", task: "D1-UNAUTHORIZED-CHILD", solutionSpace: "No execution." }],
						})] } },
						{ when: "Cannot spawn 'task'. Allowed: scout", reply: { tools: [tool("bash", { command: `printf ${name} > ${name}.txt && echo WROTE-${name}` })] } },
						{ when: `^tool: .*WROTE-${name}`, reply: { tools: [tool("post_message", { text: `@coordinator [done] DONE-${name} wrote ${name}.txt` })] } },
						{ when: '^tool: \\{"seq":', reply: { tools: [tool("swarm_wait", {})] } },
					],
				},
			]),
		),
	}),
	runs: [{ prompt: "split the work" }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		const r = roster(c);
		k.eq([r.alpha?.model, r.alpha?.effort], ["mock/worker-a", "low"], "alpha model/effort");
		k.eq([r.beta?.model, r.beta?.effort], ["mock/worker-b", "high"], "beta model/effort");
		k.eq(r.gamma?.model, "mock/plain", "gamma model");
		k.ok(requests(c, "worker-a").length > 0 && requests(c, "worker-a").every(q => q.reasoning_effort === "low"), "worker-a requests carry reasoning_effort low");
		k.ok(requests(c, "worker-b").length > 0 && requests(c, "worker-b").every(q => q.reasoning_effort === "high"), "worker-b requests carry reasoning_effort high");
		k.ok(requests(c, "plain").length > 0 && requests(c, "plain").every(q => !q.hasReasoningField), "plain sends no reasoning field");
		for (const n of ["alpha", "beta", "gamma"]) k.eq(readFileSync(join(c.repo, `${n}.txt`), "utf8"), n, `${n}.txt written`);
		const b = board(c);
		k.ok(b.filter(m => m.text.includes("[done] DONE-")).length === 3, "three worker reports on the board");
		k.ok(b.at(-1)?.agent === "coordinator" && b.at(-1)?.text.startsWith("[done]"), "the coordinator's [done] is last");
		for (const model of ["worker-a", "worker-b", "plain"]) {
			const tools = requests(c, model)[0]?.tools ?? [];
			for (const t of SWARM_TOOLS) k.ok(tools.includes(t), `${model} worker has ${t}`);
			for (const t of ["read", "bash", "edit", "write", "task"]) k.ok(tools.includes(t), `${model} worker has ${t}`);
			for (const t of NEVER) k.ok(!tools.includes(t), `${model} worker lacks ${t}`);
			k.ok(requests(c, model).some(q => q.last.includes("Cannot spawn 'task'. Allowed: scout")), `${model} worker cannot spawn a native task agent`);
		}
	},
};

const D2: Scenario = {
	id: "D2",
	title: "effort clamp on worker-limited; parked worker switched a→b:high; effort-only change",
	script: () => ({
		coord: {
			rules: [
				accepted,
				{ when: "^tool:", whenAny: all("SW-ON-B", "LIM-HIGH"), reply: finish("switch verified") },
				// After the switches: wake both, so each answers on its new model/effort.
				{ when: '"switched":\\[', times: 1, reply: { tools: [tool("post_message", { text: "@sw report your model now. @lim report your effort now" })] } },
				{
					when: "^tool:",
					whenAny: all("READY-sw", "READY-lim"),
					times: 1,
					reply: { tools: [tool("swarm", { action: "model", name: "lim", effort: "high" }), tool("swarm", { action: "model", name: "sw", model: "mock/worker-b", effort: "high" })] },
				},
				waitAgain,
			],
			default: {
				tools: [
					tool("swarm", { action: "add", name: "lim", brief: "get ready", model: "mock/worker-limited", effort: "medium" }),
					tool("swarm", { action: "add", name: "sw", brief: "get ready", model: "mock/worker-a", effort: "low" }),
				],
			},
		},
		"worker-limited": {
			rules: [
				// Woken after the effort-only switch: this request must carry the new effort.
				{ when: '"woke":"post".*report your effort', reply: { tools: [tool("post_message", { text: "@coordinator LIM-HIGH" })] } },
				...reporter("lim", "READY-lim"),
			],
		},
		"worker-a": { rules: reporter("sw", "READY-sw") },
		"worker-b": {
			rules: [
				{ when: "Your model is now mock/worker-b", reply: { tools: [tool("post_message", { text: "@coordinator [done] SW-ON-B" })] } },
				{ when: '^tool: \\{"seq":', reply: { tools: [tool("swarm_wait", {})] } },
			],
		},
	}),
	runs: [{ prompt: "switch test" }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		k.ok(coordinatorTranscript(c).includes("'medium' → 'low'"), "the clamp note reached the coordinator");
		const lim = requests(c, "worker-limited");
		// Rule 0 of worker-limited answers the post-switch wake (the logged `last` text is capped).
		const woke = lim.findIndex(q => q.rule === 0);
		k.ok(woke > 0, "lim was woken after the effort-only switch");
		k.ok(lim.slice(0, woke).every(q => q.reasoning_effort === "low"), "worker-limited wire effort low before the switch (clamped)");
		k.ok(woke > 0 && lim.slice(woke).every(q => q.reasoning_effort === "high"), "worker-limited wire effort high after the effort-only switch");
		const b = requests(c, "worker-b");
		k.ok(b.length > 0, "the switched worker ran on worker-b");
		k.eq(b[0]?.reasoning_effort, "high", "first worker-b request effort");
		k.ok(b[0]?.roles.includes("assistant") && b[0]?.roles.includes("tool"), "earlier tool call and result still in the history");
		const r = roster(c);
		k.eq([r.sw?.model, r.sw?.effort], ["mock/worker-b", "high"], "roster after the switch");
		k.eq([r.lim?.model, r.lim?.effort], ["mock/worker-limited", "high"], "effort-only change kept the model");
	},
};

const D3: Scenario = {
	id: "D3",
	title: "channels, @#channel and an n:2 group follow the wake matrix",
	script: () => ({
		coord: {
			rules: [
				accepted,
				{ when: "^tool:", whenAny: all("PONG-g.*PONG-g"), reply: finish("pings answered") },
				{ when: "^tool:", whenAny: all("PONG-api"), times: 1, reply: { tools: [tool("post_message", { text: "@g ping-group" })] } },
				{ when: "^tool:", whenAny: all("READY-x.*READY-x.*READY-x"), times: 1, reply: { tools: [tool("post_message", { text: "@#api ping-api" })] } },
				{
					when: '"channel":"api","seq"',
					times: 1,
					reply: {
						tools: [
							tool("swarm", { action: "add", name: "g", brief: "wait", n: 2, model: "mock/worker-a" }),
							tool("swarm", { action: "add", name: "solo", brief: "wait", channels: ["api"], model: "mock/worker-a" }),
						],
					},
				},
				waitAgain,
			],
			default: { tools: [tool("swarm", { action: "channel", op: "create", channel: "api", topic: "the api" })] },
		},
		"worker-a": {
			rules: [
				{ when: "You are `(g-1|g-2|solo)`", reply: { tools: [tool("post_message", { text: "READY-x" })] } },
				{ when: "^tool: .*ping-group", reply: { tools: [tool("post_message", { text: "@coordinator PONG-g" })] } },
				{ when: "^tool: .*ping-api", reply: { tools: [tool("post_message", { text: "@coordinator PONG-api" })] } },
				{ when: '^tool: \\{"seq":', reply: { tools: [tool("swarm_wait", {})] } },
			],
			default: { tools: [tool("swarm_wait", {})] },
		},
	}),
	runs: [{ prompt: "channels" }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		const b = board(c);
		const by = (agent: string, text: string) => b.filter(m => m.agent === agent && m.text.includes(text)).length;
		k.eq(by("solo", "PONG-api"), 1, "solo answered @#api once");
		k.eq(by("g-1", "PONG-api") + by("g-2", "PONG-api"), 0, "the group was not woken by @#api");
		k.eq([by("g-1", "PONG-g"), by("g-2", "PONG-g")], [1, 1], "@g woke both group members once");
		k.eq(by("solo", "PONG-g"), 0, "solo was not woken by @g");
	},
};

const D4: Scenario = {
	id: "D4",
	title: "a worker on always-429 fails once, the coordinator is notified and switches it; it resumes",
	script: () => ({
		coord: {
			rules: [
				accepted,
				{ when: "^tool:", whenAny: all("RECOVERED"), reply: finish("q recovered") },
				{ when: '"woke":"notice"', times: 1, reply: { tools: [tool("swarm", { action: "model", name: "q", model: "mock/worker-a" })] } },
				waitAgain,
			],
			default: { tools: [tool("swarm", { action: "add", name: "q", brief: "do it", model: "mock/always-429", effort: "low" })] },
		},
		"always-429": { rules: [], default: { status: 429, text: "rate limit exceeded (429): RESOURCE_EXHAUSTED" } },
		"worker-a": {
			rules: [
				{ when: "Your model is now mock/worker-a", reply: { tools: [tool("post_message", { text: "@coordinator [done] RECOVERED" })] } },
				{ when: '^tool: \\{"seq":', reply: { tools: [tool("swarm_wait", {})] } },
			],
		},
	}),
	runs: [{ prompt: "quota" }],
	check: (c, k) => {
		const m = metrics(c);
		k.eq(m?.outcome?.value, "complete", "outcome");
		k.eq(m?.members.q?.failures, 1, "one failure");
		k.eq(m?.members.q?.killed, false, "not killed");
		k.eq(roster(c).q?.model, "mock/worker-a", "switched model");
		k.ok(coordinatorTranscript(c).includes("turn failed (quota)"), "the failure notice reached the coordinator");
	},
};

const D5: Scenario = {
	id: "D5",
	title: "share ×3 on a dirty repo, then kills: clean removed, dirty preserved as WIP, ignored retained",
	setup: c => {
		writeFileSync(join(c.repo, "app.txt"), "v2-dirty\n");
		writeFileSync(join(c.repo, "untracked.txt"), "u\n");
		writeFileSync(join(c.repo, "noise.log"), "ignored\n");
		(c as Ctx & { statusBefore?: string }).statusBefore = gitOut(c.repo, "status", "--porcelain=v1");
	},
	script: () => ({
		coord: {
			rules: [
				accepted,
				// The retained kill raises a workspace_retained notice (§9.4) that must be read before finish.
				{ when: '"woke":"notice".*s3.s workspace .* was kept', reply: finish("workspaces handled") },
				{
					when: "^tool:",
					whenAny: all("READY-s1", "READY-s2", "READY-s3"),
					times: 1,
					reply: { tools: [tool("swarm", { action: "kill", name: "s1" }), tool("swarm", { action: "kill", name: "s2" }), tool("swarm", { action: "kill", name: "s3" })] },
				},
				waitAgain,
			],
			default: {
				tools: ["s1", "s2", "s3"].map(n => tool("swarm", { action: "add", name: n, brief: "work in your worktree", workspace: "share", model: "mock/worker-a" })),
			},
		},
		"worker-a": {
			rules: [
				{ when: "You are `s1`", reply: { tools: [tool("post_message", { text: "READY-s1" })] } },
				{ when: "You are `s2`", reply: { tools: [tool("bash", { command: "echo wip > wip.txt && echo DID-s2" })] } },
				{ when: "You are `s3`", reply: { tools: [tool("bash", { command: "echo x > build.log && echo DID-s3" })] } },
				{ when: "^tool: .*DID-s2", reply: { tools: [tool("post_message", { text: "READY-s2" })] } },
				{ when: "^tool: .*DID-s3", reply: { tools: [tool("post_message", { text: "READY-s3" })] } },
				{ when: '^tool: \\{"seq":', reply: { tools: [tool("swarm_wait", {})] } },
			],
		},
	}),
	runs: [{ prompt: "worktrees" }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		k.eq(gitOut(c.repo, "status", "--porcelain=v1"), (c as Ctx & { statusBefore?: string }).statusBefore, "the source repo status is unchanged");
		const r = roster(c);
		const sid = JSON.parse(readFileSync(join(c.swarm, "members.json"), "utf8")).id as string;
		k.eq(r.s1?.workspace.state, "removed", "clean worktree removed");
		k.eq(r.s2?.workspace.state, "removed", "dirty worktree removed after WIP");
		k.eq(r.s3?.workspace.state, "retained", "ignored files keep the worktree");
		k.ok(r.s3?.workspace.retained_reason?.includes("ignored entries"), "retained reason names the ignored files");
		const wip = gitOut(c.repo, "rev-parse", `refs/swarm/${sid}/s2/wip`).trim();
		k.eq(gitOut(c.repo, "show", `${wip}:wip.txt`), "wip\n", "WIP commit holds the uncommitted file");
		k.eq(gitOut(c.repo, "show", `${wip}:app.txt`), "v2-dirty\n", "the snapshot carried the coordinator's dirty work");
		k.ok(gitOut(c.repo, "branch", "--list", `swarm/${sid}/*`).split("\n").filter(Boolean).length === 3, "branches are never deleted");
	},
};

const D6: Scenario = {
	id: "D6",
	title: "the coordinator stops right after add: the gate holds the run until the worker reports",
	script: () => ({
		coord: {
			rules: [accepted, { when: "DONE-w", reply: finish("w reported") }, { when: "headless run", reply: { tools: [tool("swarm_wait", {})] } }, { when: '"added"', reply: { text: "I started the worker." } }],
			default: { tools: [tool("swarm", { action: "add", name: "w", brief: "report", model: "mock/worker-a" })] },
		},
		"worker-a": {
			rules: [
				{ when: "You are `w`", reply: { delay: 500, tools: [tool("post_message", { text: "@coordinator [done] DONE-w" })] } },
				{ when: '^tool: \\{"seq":', reply: { tools: [tool("swarm_wait", {})] } },
			],
		},
	}),
	runs: [{ prompt: "kick off and summarize" }],
	check: (c, k) => {
		const m = metrics(c);
		k.eq(m?.outcome?.value, "complete", "outcome");
		k.ok((m?.coordinator?.gate_refusals ?? 0) >= 1, "the gate refused at least one stop");
		const b = board(c);
		const w = b.findIndex(x => x.text.includes("DONE-w"));
		const d = b.findIndex(x => x.agent === "coordinator" && x.text.startsWith("[done]"));
		k.ok(w >= 0 && d > w, "the coordinator finished only after the worker's report");
	},
};

const D7: Scenario = {
	id: "D7",
	title: "an early [done] is not a completion until the later result is read and [done] is posted again",
	script: () => ({
		coord: {
			rules: [
				accepted,
				{ when: "^tool:.*DONE-w", reply: { tools: [tool("post_message", { text: "[done] verified after reading the result" })] } },
				{ when: '"completion":"pending', reply: { tools: [tool("swarm_wait", {})] } },
				{ when: '"added"', reply: { tools: [tool("post_message", { text: "[done] premature" })] } },
				waitAgain,
			],
			default: { tools: [tool("swarm", { action: "add", name: "w", brief: "report", model: "mock/worker-a" })] },
		},
		"worker-a": {
			rules: [
				{ when: "You are `w`", reply: { delay: 300, tools: [tool("post_message", { text: "@coordinator [done] DONE-w" })] } },
				{ when: '^tool: \\{"seq":', reply: { tools: [tool("swarm_wait", {})] } },
			],
		},
	}),
	runs: [{ prompt: "early done" }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		const b = board(c);
		const pre = b.findIndex(x => x.text === "[done] premature");
		const w = b.findIndex(x => x.text.includes("DONE-w"));
		const fin = b.findIndex(x => x.text.startsWith("[done] verified"));
		k.ok(pre >= 0 && w > pre && fin > w, "premature [done] < worker result < final [done]");
	},
};

const D8: Scenario = {
	id: "D8",
	title: "a silent worker is nudged once; an unaddressed result reaches the parked coordinator",
	script: () => ({
		coord: {
			rules: [accepted, { when: "^tool:", whenAny: all("RESULT-B"), reply: finish("b's result read") }, waitAgain],
			default: {
				tools: [
					tool("swarm", { action: "add", name: "a", brief: "answer quietly", model: "mock/worker-a" }),
					tool("swarm", { action: "add", name: "b", brief: "post a result", model: "mock/worker-b" }),
				],
			},
		},
		"worker-a": { rules: [{ when: "You are `a`", reply: { text: "I am done." } }], default: { text: "still nothing to post" } },
		"worker-b": { rules: reporter("b", "RESULT-B with no mention") },
	}),
	runs: [{ prompt: "nudges" }],
	check: (c, k) => {
		const m = metrics(c);
		k.eq(m?.outcome?.value, "complete", "outcome");
		k.eq(m?.members.a?.nudges, 1, "one nudge for the silent worker");
		k.ok(requests(c, "worker-a").some(q => q.last.includes("You were asked something and have not posted")), "the nudge reached the worker");
	},
};

const D9: Scenario = {
	id: "D9",
	title: "a coordinator that never waits ends incomplete after the refusal budget",
	script: () => ({
		coord: {
			rules: [
				{ when: '"added"', reply: { text: "Started; not waiting." } },
				// Every gate refusal is answered by stopping again, never by waiting.
				{ when: "The swarm still has outstanding work", reply: { text: "Still not waiting." } },
			],
			default: { tools: [tool("swarm", { action: "add", name: "w", brief: "wait a while", model: "mock/worker-a" })] },
		},
		"worker-a": {
			rules: [
				{ when: "You are `w`", reply: { tools: [tool("swarm_wait", { timeout_seconds: 600 })] } },
				{ when: '"woke":"nudge"', reply: { tools: [tool("swarm_wait", { timeout_seconds: 600 })] } },
			],
		},
	}),
	runs: [{ prompt: "no waiting", env: { OMP_SWARM_GATE_MAX_REFUSALS: "2", OMP_SWARM_GATE_WAIT_SECONDS: "1" } }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "incomplete", "outcome");
		k.ok(c.runs[0]?.stderr.includes("omp-agy-swarm: outcome=incomplete"), "one stderr outcome line");
	},
};

const D10: Scenario = {
	id: "D10",
	title: "SIGKILL between a post and its delivery; the resumed run revives and delivers it once",
	script: () => ({
		coord: {
			rules: [
				{ when: '"seq":\\d+,"channel":"main","mentions":\\["w"\\]', reply: { delay: 5000, text: "waiting for the crash" } },
				{ when: "^tool:", whenAny: all("READY-w"), times: 1, reply: { tools: [tool("post_message", { text: "@w here is NEXT-STEP" })] } },
				waitAgain,
			],
			default: { tools: [tool("swarm", { action: "add", name: "w", brief: "get ready", model: "mock/worker-a" })] },
		},
		"worker-a": {
			rules: [
				{ when: "You are `w`", reply: { tools: [tool("post_message", { text: "READY-w" })] } },
				{ when: "NEXT-STEP", reply: { delay: 3000, tools: [tool("post_message", { text: "@coordinator late" })] } },
				{ when: '^tool: \\{"seq":', reply: { tools: [tool("swarm_wait", {})] } },
			],
		},
	}),
	runs: [
		{
			prompt: "first run",
			killWhen: c => board(c).some(m => m.text.includes("NEXT-STEP")),
		},
		{
			prompt: "resume the swarm",
			args: ["--continue"],
			script: () => ({
				coord: {
					rules: [accepted, { when: "^tool:", whenAny: all("GOT-NEXT"), reply: finish("w got the step after the restart") }, waitAgain],
					default: { tools: [tool("swarm", { action: "revive" })] },
				},
				"worker-a": {
					rules: [
						{ when: "Background jobs from the previous session are not resumed", reply: { tools: [tool("post_message", { text: "@coordinator [done] GOT-NEXT" })] } },
						{ when: '^tool: \\{"seq":', reply: { tools: [tool("swarm_wait", {})] } },
					],
				},
			}),
		},
	],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome of the resumed run");
		const r = roster(c);
		k.ok(r.w?.conversation_id, "same member");
		const wakes = requests(c, "worker-a").filter(q => q.last.includes("Background jobs from the previous session are not resumed"));
		k.eq(wakes.length, 1, "one revival wake");
		k.ok(wakes[0]?.last.includes("NEXT-STEP"), "the owed post was delivered by the revival");
		const files = readdirSync(join(c.swarm, "sessions")).filter(f => f.endsWith(".jsonl"));
		k.eq(files.length, 1, "the worker's conversation was reused, not recreated");
	},
	maxMs: 120_000,
};

const D11: Scenario = {
	id: "D11",
	title: "a deleted transcript makes the member lost; it is never recreated",
	script: () => ({
		coord: basicCoordinator({ name: "w", brief: "report", model: "mock/worker-a" }, ["DONE-w"]),
		"worker-a": { rules: reporter("w", "@coordinator [done] DONE-w") },
	}),
	runs: [
		{ prompt: "first" },
		{
			prompt: "again",
			args: ["--continue"],
			before: c => {
				for (const f of readdirSync(join(c.swarm, "sessions"))) rmSync(join(c.swarm, "sessions", f), { recursive: true, force: true });
			},
			script: () => ({
				coord: {
					rules: [
						{ when: '"woke":"notice"', reply: { tools: [tool("swarm", { action: "status" })] } },
						{ when: '"reviving"', reply: { tools: [tool("swarm_wait", {})] } },
						{ when: '"members"', reply: { text: "FINAL: w is lost" } },
					],
					default: { tools: [tool("swarm", { action: "revive", name: "w" })] },
				},
			}),
		},
	],
	check: (c, k) => {
		const r = roster(c);
		k.eq(r.w?.failure?.kind, "lost", "member lost");
		k.ok(coordinatorTranscript(c).includes("could not be revived (lost)"), "the coordinator was notified");
		k.eq(readdirSync(join(c.swarm, "sessions")).filter(f => f.endsWith(".jsonl")).length, 0, "never recreated");
	},
};

const D12: Scenario = {
	id: "D12",
	title: "approval modes: always-ask refuses add headless; write allows posts but not exec",
	script: () => ({
		coord: {
			rules: [{ when: "^tool:", times: 1, reply: { text: "FINAL: refused" } }],
			default: { tools: [tool("swarm", { action: "add", name: "w", brief: "x", model: "mock/worker-a" })] },
		},
	}),
	runs: [
		{ prompt: "always ask", args: ["--approval-mode", "always-ask"] },
		{
			prompt: "write mode",
			args: ["--approval-mode", "write"],
			script: () => ({
				coord: {
					rules: [
						{ when: '"title"', reply: { tools: [tool("post_message", { text: "POSTED-IN-WRITE-MODE" })] } },
						{ when: '"seq"', reply: { tools: [tool("swarm", { action: "add", name: "w2", brief: "x", model: "mock/worker-a" })] } },
						{ when: "^tool:", reply: { text: "FINAL: done" } },
					],
					default: { tools: [tool("swarm", { action: "title", title: "write mode" })] },
				},
			}),
		},
	],
	check: (c, k) => {
		const r = roster(c);
		k.ok(!r.w && !r.w2, "nothing was spawned");
		k.ok(board(c).some(m => m.text === "POSTED-IN-WRITE-MODE"), "a write-tier post works in write mode");
		k.ok(!requests(c, "worker-a").length, "no worker request was made");
	},
};

const D13: Scenario = {
	id: "D13",
	title: "zero-filled add, member post and member wait behave like omitted arguments",
	script: () => ({
		coord: {
			rules: [
				accepted,
				{ when: "^tool:.*DONE-PADDING", reply: finish("padding verified") },
				{
					when: "^tool:.*READY-PADDING",
					times: 1,
					reply: { tools: [tool("post_message", { text: "@probe CHALLENGE-PADDING", channel: "" })] },
				},
				{ when: "^tool:", reply: { tools: [tool("swarm_wait", paddedWait)] } },
			],
			default: { tools: [tool("swarm", { ...paddedAdd, model: "mock/worker-a" })] },
		},
		"worker-a": {
			rules: [
				{ when: "You are `probe`", reply: { tools: [tool("post_message", { text: "@coordinator READY-PADDING", channel: "" })] } },
				{
					when: '^tool:.*"woke":"post".*CHALLENGE-PADDING',
					reply: { tools: [tool("post_message", { text: "@coordinator [done] DONE-PADDING", channel: "" })] },
				},
				{ when: '^tool: \\{"seq":', reply: { tools: [tool("swarm_wait", paddedWait)] } },
			],
		},
	}),
	runs: [{ prompt: "run padding probe" }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		const r = roster(c);
		k.eq(Object.keys(r).filter(name => name !== "coordinator"), ["probe"], "one worker, not a group");
		k.eq(r.probe?.effort, "high", "worker inherits coordinator effort");
		k.ok(board(c).some(m => m.text === "@coordinator [done] DONE-PADDING"), "padded worker wait delivered the challenge");
	},
};

const D14: Scenario = {
	id: "D14",
	title: "autobio: true binds real ToolDefinition context, pins brief in Head, proves idle turn-end standby, and inherits parent memories on cross-model autobio fork",
	script: () => ({
		coord: {
			rules: [
				accepted,
				{ when: '"error":"Cannot finish:', reply: { tools: [tool("swarm_wait", {})] } },
				{ when: "^tool:", whenAny: all("\\[done\\] DONE-AUTOBIO", "\\[done\\] DONE-FORK"), reply: finish("autobio worker and fork verified") },
				{
					when: '^tool:.*"name":"longrun"[^}]*"state":"waiting"',
					whenAny: "DONE-AUTOBIO",
					whenNot: "FORK-BRIEF-MARKER-99",
					times: 1,
					reply: {
						tools: [
							tool("swarm", {
								action: "add",
								name: "forked",
								fork: "longrun",
								model: "mock/worker-b",
								autobio: true,
								brief: "## Role\nForked child with FORK-BRIEF-MARKER-99.\n\n## Standing instructions\nVerify fresh state.\n\n## Initial task\nReport DONE-FORK.",
							}),
						],
					},
				},
				{
					when: '^tool:.*(?:DONE-AUTOBIO|"name":"longrun"[^}]*"state":"working")',
					whenAny: "FOLLOWUP-TURN-2",
					whenNot: "FORK-BRIEF-MARKER-99",
					reply: { tools: [tool("swarm", { action: "status" })] },
				},
				{
					when: '^tool:.*"name":"longrun"[^}]*"state":"waiting"',
					whenNot: "FOLLOWUP-TURN-2",
					times: 1,
					reply: {
						tools: [tool("post_message", { text: "@longrun FOLLOWUP-TURN-2" })],
					},
				},
				{
					when: '^tool:.*(?:READY-AUTOBIO|"name":"longrun"[^}]*"state":"working")',
					whenNot: "FOLLOWUP-TURN-2",
					reply: { tools: [tool("swarm", { action: "status" })] },
				},
				{
					when: '^tool:.*"autobio_available":true',
					times: 1,
					reply: {
						tools: [
							tool("swarm", {
								action: "add",
								name: "longrun",
								model: "mock/worker-a",
								autobio: true,
								brief: "## Role\nOwn CORE-BRIEF-MARKER-42.\n\n## Standing instructions\nVerify autobio tools.\n\n## Initial task\nRead skill://autobio, fold, and report.",
							}),
						],
					},
				},
				waitAgain,
			],
			default: { tools: [tool("swarm", { action: "status" })] },
		},
		"worker-a": {
			rules: [
				{
					when: "Begin work on your brief.*Core Identity Profile",
					whenAny: "CORE-BRIEF-MARKER-42",
					whenNot: "CORE-BRIEF-MARKER-42",
					times: 1,
					reply: { tools: [tool("read", { path: "skill://autobio" }), tool("autobio_fold", { force: true })] },
				},
				{
					when: "^tool:",
					whenAny: all("FAKE-AUTOBIO-SKILL-OK", "FAKE-FOLD-OK", "hasBrief=true"),
					whenNot: "FOLLOWUP-TURN-2",
					times: 1,
					reply: { tools: [tool("post_message", { text: "@coordinator READY-AUTOBIO" })] },
				},
				{
					when: '^tool: \\{"seq":',
					whenNot: "FOLLOWUP-TURN-2",
					times: 1,
					reply: { tools: [tool("swarm_wait", {})] },
				},
				{
					when: '^tool:.*"woke":"end_turn"',
					times: 1,
					reply: { text: "Standing by for turn 2." },
				},
				{
					when: "FOLLOWUP-TURN-2.*then end your turn\\.",
					whenAny: "CORE-BRIEF-MARKER-42",
					times: 1,
					reply: { tools: [tool("post_message", { text: "@coordinator [done] DONE-AUTOBIO" })] },
				},
				{
					when: '^tool: \\{"seq":',
					whenAny: "FOLLOWUP-TURN-2",
					reply: { text: "Done." },
				},
			],
		},
		"worker-b": {
			rules: [
				{
					when: "Begin work on your brief.*pinned in your fork identity marker",
					whenAny: all("FORK-BRIEF-MARKER-99", "\\[swarm:fork-identity\\]"),
					whenNot: "FORK-BRIEF-MARKER-99",
					times: 1,
					reply: { tools: [tool("post_message", { text: "@coordinator [done] DONE-FORK" })] },
				},
				{
					when: '^tool: \\{"seq":',
					reply: { text: "Fork done." },
				},
			],
		},
	}),
	runs: [{ prompt: "verify autobio worker", pluginArgs: ["--no-extensions", "-e", REPO, "-e", FAKE_AUTOBIO] }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		const r = roster(c);
		k.eq(r.longrun?.autobio, true, "roster records longrun.autobio === true");
		k.eq(r.forked?.autobio, true, "roster records forked.autobio === true");
		const profilePath = join(c.swarm, "profiles", "longrun.md");
		k.ok(existsSync(profilePath), "worker profile written under <swarm_dir>/profiles/");
		if (existsSync(profilePath)) {
			k.eq(statSync(profilePath).mode & 0o777, 0o600, "worker profile is 0600");
			const profile = readFileSync(profilePath, "utf8");
			k.ok(profile.includes('name: "longrun"'), "profile frontmatter names worker");
			k.ok(profile.includes("CORE-BRIEF-MARKER-42"), "profile body holds coordinator brief");
		}
		const sessionFile = r.longrun?.session_file ? join(c.swarm, "sessions", r.longrun.session_file) : "";
		k.ok(sessionFile && existsSync(sessionFile), "worker session JSONL exists");
		if (sessionFile && existsSync(sessionFile)) {
			const entries = readFileSync(sessionFile, "utf8")
				.trim()
				.split("\n")
				.map(
					line =>
						JSON.parse(line) as {
							type?: string;
							customType?: string;
							content?: unknown;
							data?: Record<string, unknown>;
							message?: { role?: string; toolName?: string; isError?: boolean; content?: unknown; details?: Record<string, unknown> };
						},
				);
			const cfg = entries.find(e => e.type === "custom" && e.customType === "omp-autobio:config")?.data as
				| { enabled?: boolean; agentProfile?: { name?: string; path?: string }; overrides?: Record<string, unknown> }
				| undefined;
			k.ok(!!cfg, "omp-autobio:config custom entry seeded in worker transcript");
			k.eq(cfg?.enabled, true, "autobio config enabled");
			k.eq(cfg?.agentProfile?.name, "longrun", "autobio agentProfile name");
			k.eq(cfg?.agentProfile?.path, profilePath, "autobio agentProfile path");
			k.eq(cfg?.overrides?.enableInSubagents, true, "autobio enableInSubagents override");
			k.eq(cfg?.overrides?.headConversationTokens, 0, "autobio headConversationTokens locked to 0");
			k.ok(entries.some(e => e.type === "model_change"), "new autobio worker preserved native model_change journaling");
			k.ok(entries.some(e => e.type === "thinking_level_change"), "new autobio worker preserved native thinking_level_change journaling");
			// Prove autobio_fold ran with real ExtensionContext (exact worker session id + system prompt + models).
			const foldResult = entries.find(
				e => e.type === "message" && e.message?.role === "toolResult" && e.message?.toolName === "autobio_fold" && !e.message?.isError,
			);
			const foldText = JSON.stringify(foldResult?.message?.content ?? "");
			k.ok(foldText.includes(`sid=${r.longrun?.conversation_id}`), "autobio_fold received worker's real ExtensionContext sessionManager");
			k.ok(foldText.includes("hasBrief=true"), "autobio_fold ctx.getSystemPrompt() included Core Identity Profile");
			k.ok(foldText.includes("model=mock/worker-a"), "autobio_fold ctx.model matched worker model");

			// Prove turn 1 actually ended after woke:"end_turn" BEFORE FOLLOWUP-TURN-2 arrived as a separate idle wake.
			const entryText = (e: (typeof entries)[number]): string => {
				const raw = e.message?.content ?? e.content;
				if (typeof raw === "string") return raw;
				if (Array.isArray(raw)) return raw.map(b => (b && typeof b === "object" && "text" in b ? String((b as { text?: unknown }).text ?? "") : "")).join("\n");
				return "";
			};
			const endTurnIdx = entries.findIndex(
				e =>
					e.type === "message" &&
					e.message?.role === "toolResult" &&
					e.message?.toolName === "swarm_wait" &&
					(e.message?.details?.woke === "end_turn" || entryText(e).includes('"woke":"end_turn"')),
			);
			const standbyTextIdx = entries.findIndex(
				(e, idx) => idx > endTurnIdx && e.type === "message" && e.message?.role === "assistant" && entryText(e).includes("Standing by for turn 2."),
			);
			const turn2WakeIdx = entries.findIndex(
				(e, idx) => idx > standbyTextIdx && (e.type === "custom_message" || e.message?.role === "custom") && entryText(e).includes("FOLLOWUP-TURN-2") && entryText(e).includes("then end your turn."),
			);
			k.ok(endTurnIdx >= 0 && standbyTextIdx > endTurnIdx && turn2WakeIdx > standbyTextIdx, "turn 1 ended after end_turn standby before turn 2 wake arrived");
		}

		// Forked autobio worker from an autobio parent (cross-model worker-a -> worker-b) inherits
		// parent's profile read-only and compiled segment while advancing prefixGeneration/fence and
		// pinning its fork identity + brief in an `autobio-pin` marker.
		k.eq(r.forked?.inherited_prefix, true, "roster records forked.inherited_prefix === true");
		k.ok(typeof r.forked?.fork_pin_entry_id === "string" && r.forked.fork_pin_entry_id.length > 0, "roster records forked.fork_pin_entry_id");
		k.ok(!existsSync(join(c.swarm, "profiles", "forked.md")), "inherited-prefix fork does not create a separate profiles/forked.md");
		const forkFile = r.forked?.session_file ? join(c.swarm, "sessions", r.forked.session_file) : "";
		k.ok(forkFile && existsSync(forkFile), "forked worker session JSONL exists");
		if (forkFile && existsSync(forkFile)) {
			const fEntries = readFileSync(forkFile, "utf8")
				.trim()
				.split("\n")
				.map(line => JSON.parse(line) as { type?: string; id?: string; customType?: string; content?: unknown; data?: Record<string, unknown> });
			const fIds = new Set(fEntries.map(e => e.id).filter((x): x is string => typeof x === "string"));
			const fStates = fEntries.filter(e => e.type === "custom" && e.customType === "omp-autobio:state");
			const parentState = fStates[0]?.data as
				| {
						headEndEntryId?: unknown;
						segments?: Array<{ id?: unknown; startEntryId?: unknown; endEntryId?: unknown; authoredByModel?: unknown; toolsUsed?: unknown }>;
				  }
				| undefined;
			const lastState = fStates.at(-1)?.data as { headEndEntryId?: unknown; segments?: Array<{ id?: unknown }>; prefixGeneration?: number } | undefined;
			k.ok(fStates.length >= 2, `cross-model fork holds inherited parent state + prefix-fenced state (got ${fStates.length})`);
			k.ok(typeof parentState?.headEndEntryId === "string" && fIds.has(parentState.headEndEntryId), "parent state had a valid on-branch headEndEntryId before fork");
			const seg0 = parentState?.segments?.[0];
			k.ok(
				!!seg0 &&
					typeof seg0.startEntryId === "string" &&
					fIds.has(seg0.startEntryId) &&
					typeof seg0.endEntryId === "string" &&
					fIds.has(seg0.endEntryId) &&
					typeof seg0.authoredByModel === "string" &&
					Array.isArray(seg0.toolsUsed),
				"parent state had an upstream-valid segment with real branch entry IDs before fork",
			);
			k.eq(lastState?.headEndEntryId, parentState?.headEndEntryId, "inherited autobio fork preserves parent headEndEntryId");
			k.eq(lastState?.segments?.map(s => s.id), ["L1-001"], "inherited autobio fork preserves parent compiled segments");
			k.ok((lastState?.prefixGeneration ?? 0) >= 2, "cross-model fork bumps prefixGeneration to scrub prior-model signed reasoning");
			const fCfgs = fEntries.filter(e => e.type === "custom" && e.customType === "omp-autobio:config");
			const lastCfg = fCfgs.at(-1)?.data as { agentProfile?: { name?: string; path?: string }; overrides?: Record<string, unknown> } | undefined;
			k.eq(lastCfg?.overrides?.profileReadOnly, true, "inherited autobio fork binds parent profile read-only");
			k.eq(lastCfg?.agentProfile?.name, "longrun", "inherited autobio fork keeps parent profile name");
			const pinEntry = fEntries.find(e => e.type === "custom_message" && e.customType === "autobio-pin");
			k.ok(!!pinEntry && pinEntry.id === r.forked?.fork_pin_entry_id, "fork transcript contains matching autobio-pin entry");
			k.ok(String(pinEntry?.content ?? "").includes("FORK-BRIEF-MARKER-99"), "autobio-pin carries fork brief");
		}

		const workerReqs = requests(c, "worker-a");
		k.ok(workerReqs.length >= 2, `worker made ${workerReqs.length} requests across two turns`);
		k.ok(workerReqs[0]?.tools.includes("autobio_fold"), "restricted worker exposes autobio_fold");
		k.ok(!workerReqs[0]?.last.includes("CORE-BRIEF-MARKER-42"), "turn 1 user prompt does not duplicate brief");
		k.ok(board(c).some(m => m.agent === "longrun" && m.text.includes("DONE-AUTOBIO")), "worker completed turn 2 after end_turn standby");
		k.ok(board(c).some(m => m.agent === "forked" && m.text.includes("DONE-FORK")), "forked autobio worker completed with its own brief");
	},
};

const D15: Scenario = {
	id: "D15",
	title: "Option A cache-preserving autobio fork (byte-identical wire tools & systemPrompt), refusal stub, merge, and fresh swarm rotation",
	setup: c => {
		const mainProfile = join(c.T, "main-persona.md");
		writeFileSync(
			mainProfile,
			'---\nname: "main-persona"\ndescription: "Main test persona"\n---\n\nI am MAIN-PERSONA-IDENTITY-88.\n',
			{ mode: 0o600 },
		);
	},
	script: () => ({
		coord: {
			rules: [
				// ── Forked worker `branch` rules (same model `mock/coord`, matched by fork identity marker in conversation) ──
				{
					when: "Begin work on your brief.*pinned in your fork identity marker",
					whenAny: all("BRANCH-WORK-99", "\\[swarm:fork-identity\\]"),
					times: 1,
					reply: {
						tools: [
							// Probe refusal stub for a disallowed coordinator tool present in Main's wire schema.
							tool("wait", {}),
						],
					},
				},
				{
					when: "^tool:.*not available in forked swarm worker",
					whenAny: "BRANCH-WORK-99",
					times: 1,
					reply: {
						tools: [tool("post_message", { text: "@coordinator [done] BRANCH-RESULT-77" })],
					},
				},
				{
					when: '^tool: \\{"seq":',
					whenAny: all("BRANCH-WORK-99", "BRANCH-RESULT-77"),
					times: 1,
					reply: { text: "Branch work complete; standing by." },
				},
				// ── Generation-2 worker `branch` rules (fresh non-forked worker reusing name `branch` in swarm #2) ──
				{
					when: "Begin work on your brief.*Core Identity Profile",
					whenAny: "GEN2-BRIEF-55",
					times: 1,
					reply: {
						tools: [tool("post_message", { text: "@coordinator [done] GEN2-DONE-55" })],
					},
				},
				{
					when: '^tool: \\{"seq":',
					whenAny: all("GEN2-BRIEF-55", "GEN2-DONE-55"),
					times: 1,
					reply: { text: "Gen 2 done." },
				},
				// ── Coordinator rules ──
				{
					when: '"completion":"accepted"',
					whenAny: "GEN2-DONE-55",
					reply: { text: "FINAL: both swarms completed." },
				},
				{
					when: '"completion":"accepted"',
					whenNot: "GEN2-DONE-55",
					times: 1,
					reply: { tools: [tool("swarm", { action: "new", title: "Swarm Two" })] },
				},
				{
					when: '"generation":2',
					times: 1,
					reply: {
						tools: [
							tool("swarm", {
								action: "add",
								name: "branch",
								workspace: "branch",
								autobio: true,
								brief: "## Role\nGen 2 worker GEN2-BRIEF-55.\n\n## Initial task\nPost GEN2-DONE-55.",
							}),
						],
					},
				},
				{
					when: "^tool:",
					whenAny: "GEN2-DONE-55",
					reply: finish("swarm 2 verified"),
				},
				{
					when: '"error":"Cannot finish:',
					reply: { tools: [tool("swarm_wait", {})] },
				},
				{
					when: '"merged":"branch"',
					times: 1,
					reply: finish("swarm 1 merged and verified"),
				},
				{
					when: '^tool:.*"name":"branch"[^}]*"state":"waiting"',
					whenAny: "BRANCH-RESULT-77",
					whenNot: '"merged":"branch"',
					times: 1,
					reply: {
						tools: [
							tool("swarm", {
								action: "merge",
								name: "branch",
								budget_tokens: 600,
								focus: "key findings",
							}),
						],
					},
				},
				{
					when: '^tool:.*(?:BRANCH-RESULT-77|"name":"branch"[^}]*"state":"working")',
					whenNot: '"merged":"branch"',
					reply: { tools: [tool("swarm", { action: "status" })] },
				},
				{
					when: '^tool:.*"autobio_active":true',
					times: 1,
					reply: {
						tools: [
							tool("swarm", {
								action: "add",
								name: "branch",
								fork: "coordinator",
								autobio: true,
								brief: "## Role\nInvestigate BRANCH-WORK-99.\n\n## Initial task\nProbe wait stub and post BRANCH-RESULT-77.",
							}),
						],
					},
				},
				waitAgain,
			],
			default: { tools: [tool("swarm", { action: "status" })] },
		},
	}),
	runs: [
		{
			prompt: "verify option A fork, merge, and fresh swarm",
			pluginArgs: ["--no-extensions", "-e", REPO, "-e", FAKE_AUTOBIO],
			env: c => ({ FAKE_AUTOBIO_MAIN_PROFILE: join(c.T, "main-persona.md") }),
		},
	],
	check: (c, k) => {
		// Swarm #1 archived in place at c.swarm, Swarm #2 active at c.swarm/swarms/2.
		const ptrPath = join(c.swarm, "current.json");
		k.ok(existsSync(ptrPath), "current.json pointer written after swarm new");
		const ptr = existsSync(ptrPath) ? (JSON.parse(readFileSync(ptrPath, "utf8")) as { generation?: number; active?: string; archived?: unknown[] }) : undefined;
		k.eq(ptr?.generation, 2, "current.json records generation 2");
		k.eq(ptr?.active, "swarms/2", "current.json points to swarms/2");
		k.eq(ptr?.archived?.length, 1, "current.json records archived swarm 1");

		const gen1Metrics = metrics(c);
		k.eq(gen1Metrics?.outcome?.value, "complete", "swarm 1 outcome complete");
		const r1 = roster(c);
		k.eq(r1.branch?.autobio, true, "swarm 1 branch.autobio === true");
		k.eq(r1.branch?.inherited_prefix, true, "swarm 1 branch.inherited_prefix === true");
		k.ok(typeof r1.branch?.fork_pin_entry_id === "string" && r1.branch.fork_pin_entry_id.length > 0, "swarm 1 branch.fork_pin_entry_id recorded");
		k.eq(r1.branch?.killed, false, "non-destructive merge left branch alive");
		k.ok(!existsSync(join(c.swarm, "profiles", "branch.md")), "Option A fork created no profiles/branch.md");
		k.ok(existsSync(join(c.swarm, "forks", "branch.json")), "Option A fork persisted forks/branch.json snapshot");
		k.ok((gen1Metrics?.members?.branch?.tokens ?? 0) >= 400, "merge usage metered into swarm 1 branch spend");

		// Verify byte-for-byte wire tools & systemPrompt match between coordinator and Option A forked worker!
		const coordReqs = requests(c, "coord");
		const addReq = coordReqs.find(r => r.last.includes('"autobio_active":true'));
		const forkTurn1Req = coordReqs.find(r => r.last.includes("pinned in your fork identity marker"));
		k.ok(!!addReq && !!forkTurn1Req, "captured both coordinator add request and Option A fork turn-1 request");
		if (addReq && forkTurn1Req) {
			k.eq(forkTurn1Req.systemDigest, addReq.systemDigest, "Option A fork wire systemPrompt matches coordinator byte-for-byte");
			k.eq(forkTurn1Req.toolsDigest, addReq.toolsDigest, "Option A fork wire tools match coordinator byte-for-byte");
			k.eq(forkTurn1Req.tools, addReq.tools, "Option A fork wire tool ordering matches coordinator exactly");
		}

		// Verify the SPECIFIC decoded swarm{action:"merge"} toolResult (not an arbitrary transcript substring).
		const coordEntries = readFileSync(join(c.sessions, readdirSync(c.sessions).find(f => f.endsWith(".jsonl"))!), "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map(l => JSON.parse(l) as { type?: string; message?: { role?: string; toolCallId?: string; toolName?: string; content?: unknown } });
		let mergeCallId: string | undefined;
		for (const e of coordEntries) {
			if (e.type === "message" && e.message?.role === "assistant" && Array.isArray(e.message.content)) {
				for (const b of e.message.content as { type?: string; id?: string; name?: string; arguments?: Record<string, unknown> }[]) {
					if (b.type === "toolCall" && b.name === "swarm" && b.arguments?.action === "merge" && b.arguments?.name === "branch") {
						mergeCallId = b.id;
					}
				}
			}
		}
		k.ok(!!mergeCallId, "coordinator issued swarm{action:'merge', name:'branch'} tool call");
		const mergeResultEntry = coordEntries.find(
			e => e.type === "message" && e.message?.role === "toolResult" && e.message?.toolCallId === mergeCallId,
		);
		const mergeResultText = Array.isArray(mergeResultEntry?.message?.content)
			? (mergeResultEntry!.message!.content as { type?: string; text?: string }[])
					.filter(b => b.type === "text" && typeof b.text === "string")
					.map(b => b.text)
					.join("\n")
			: "";
		let mergePayload: Record<string, unknown> | undefined;
		try {
			mergePayload = JSON.parse(mergeResultText) as Record<string, unknown>;
		} catch {}
		k.eq(mergePayload?.merged, "branch", "decoded merge toolResult merged === 'branch'");
		k.eq(mergePayload?.status, "ok", "decoded merge toolResult status === 'ok'");
		k.eq(mergePayload?.from_entry_id, r1.branch?.fork_pin_entry_id, "decoded merge toolResult started from fork_pin_entry_id");
		k.eq(mergePayload?.killed, undefined, "decoded merge toolResult did not kill worker");
		const mergeSummary = String(mergePayload?.summary ?? "");
		k.ok(mergeSummary.includes("FAKE-MERGE-SUMMARY"), "decoded merge summary contains FAKE-MERGE-SUMMARY");
		k.ok(mergeSummary.includes(`from=${r1.branch?.fork_pin_entry_id}`), "decoded merge summary anchored at fork_pin_entry_id");
		k.ok(mergeSummary.includes("BRANCH-RESULT-77"), "decoded merge summary covered post-fork BRANCH-RESULT-77");

		// Verify Swarm #2 reused name `branch` cleanly with -g2 git worktree branch and completed.
		const gen2Dir = join(c.swarm, "swarms", "2");
		const gen2Metrics = metrics({ swarm: gen2Dir });
		k.eq(gen2Metrics?.outcome?.value, "complete", "swarm 2 outcome complete");
		const r2 = roster({ swarm: gen2Dir });
		k.eq(r2.branch?.autobio, true, "swarm 2 reused name branch cleanly");
		k.ok(r2.branch?.workspace.branch?.includes("-g2/branch"), `swarm 2 worktree branch scoped to -g2/branch (got ${r2.branch?.workspace.branch})`);
		k.ok(board({ swarm: gen2Dir }).some(m => m.agent === "branch" && m.text.includes("GEN2-DONE-55")), "swarm 2 board recorded GEN2-DONE-55");
	},
};

const D16: Scenario = {
	id: "D16",
	title: "autobio worker seeds pauseNudgeMode: nudge-only, obeys mid-loop autobio-nudge, publishes fold before swarm-wake, and resumes without silent-finish nudge",
	script: () => ({
		coord: {
			rules: [
				accepted,
				{ when: '"error":"Cannot finish:', reply: { tools: [tool("swarm_wait", {})] } },
				{ when: "^tool:", whenAny: "\\[done\\] RESUMED-AFTER-FOLD-OK", reply: finish("worker fold-pause and auto-resume verified") },
				{
					when: '^tool:.*"autobio_available":true',
					times: 1,
					reply: {
						tools: [
							tool("swarm", {
								action: "add",
								name: "longtask",
								model: "mock/worker-a",
								autobio: true,
								brief: "## Role\nRun long task.\n\n## Standing instructions\nObey autobio-nudge pauses.\n\n## Initial task\nRead skill://autobio, pause if nudged for fold, then post RESUMED-AFTER-FOLD-OK.",
							}),
						],
					},
				},
				waitAgain,
			],
			default: { tools: [tool("swarm", { action: "status" })] },
		},
		"worker-a": {
			rules: [
				{
					when: "Begin work on your brief.*Core Identity Profile",
					times: 1,
					reply: { tools: [tool("read", { path: "skill://autobio" })] },
				},
				{
					when: "hard threshold.*End your turn now",
					times: 1,
					reply: { text: "Pausing briefly for staged fold." },
				},
				{
					when: "Your staged memory fold published; continue your task",
					times: 1,
					reply: { tools: [tool("post_message", { text: "@coordinator [done] RESUMED-AFTER-FOLD-OK" })] },
				},
				{
					when: '^tool: \\{"seq":',
					whenAny: "RESUMED-AFTER-FOLD-OK",
					reply: { text: "All done after fold resume." },
				},
			],
		},
	}),
	runs: [
		{
			prompt: "verify worker autobio-nudge pause and resume",
			pluginArgs: ["--no-extensions", "-e", REPO, "-e", FAKE_AUTOBIO],
			env: { FAKE_AUTOBIO_NUDGE_ON_TOOL: "1" },
		},
	],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		k.ok(board(c).some(m => m.agent === "longtask" && m.text.includes("RESUMED-AFTER-FOLD-OK")), "worker resumed after fold and posted [done]");
		const r = roster(c);
		const workerSessionFile = join(c.swarm, "sessions", readdirSync(join(c.swarm, "sessions")).find(f => f.endsWith(".jsonl") && f.includes(r.longtask?.conversation_id ?? "missing"))!);
		const rawText = readFileSync(workerSessionFile, "utf8");
		const entries = rawText
			.trim()
			.split("\n")
			.filter(Boolean)
			.map(l => JSON.parse(l) as { type?: string; customType?: string; content?: unknown; data?: Record<string, unknown>; message?: { role?: string; content?: unknown } });
		const cfgEntry = entries.find(e => e.type === "custom" && e.customType === "omp-autobio:config");
		k.eq((cfgEntry?.data?.overrides as Record<string, unknown> | undefined)?.pauseNudgeMode, "nudge-only", "worker seeded pauseNudgeMode === nudge-only");
		const nudgeIdx = entries.findIndex(e => e.type === "custom_message" && e.customType === "autobio-nudge");
		const pauseReplyIdx = entries.findIndex(
			(e, idx) => idx > nudgeIdx && e.type === "message" && e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("Pausing briefly for staged fold."),
		);
		const foldStateIdx = entries.findIndex(
			(e, idx) => idx > pauseReplyIdx && e.type === "custom" && e.customType === "omp-autobio:state",
		);
		const resumeWakeIdx = entries.findIndex(
			(e, idx) =>
				idx > nudgeIdx &&
				e.type === "custom_message" &&
				e.customType === "swarm-wake" &&
				String(e.content ?? "").includes("Your staged memory fold published"),
		);
		k.ok(nudgeIdx >= 0, "worker received autobio-nudge aside");
		k.ok(pauseReplyIdx > nudgeIdx, "worker obeyed autobio-nudge and closed turn");
		k.ok(foldStateIdx > pauseReplyIdx, "omp-autobio published staged fold at agent_end");
		k.ok(resumeWakeIdx > foldStateIdx, `swarm-wake fold resume (${resumeWakeIdx}) landed AFTER omp-autobio:state (${foldStateIdx})`);
		k.ok(!rawText.includes("You were asked something and have not posted"), "no silent-finish scolding nudge was delivered");
	},
};

export const DETERMINISTIC: Scenario[] = [D0a, D0b, D0c, D1, D2, D3, D4, D5, D6, D7, D8, D9, D10, D11, D12, D13, D14, D15, D16];
