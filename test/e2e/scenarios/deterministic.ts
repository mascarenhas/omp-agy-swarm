// D0–D19 (§12.3): deterministic scenarios against the real omp binary and the scripted mock.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveOmpBin } from "../../../scripts/omp-bin.ts";
import { paddedAdd, paddedRead } from "../../fixtures/zero-filled.ts";
import { board, type Ctx, metrics, readJson, requests, roster } from "../check.ts";
import type { Rule, Script } from "../mock-llm/server.ts";
import { ompEnv, REPO, type Scenario, tool } from "../scenario.ts";
const FAKE_AUTOBIO = join(REPO, "test", "fixtures", "fake-autobio");
const FAKE_MATTERMOST = join(REPO, "test", "fixtures", "fake-mattermost");

const SWARM_TOOLS = ["swarm", "post_message", "read_board"];
const NEVER = ["swarm_wait", "wait", "manage_skill", "new_context"];

const all = (...markers: string[]) => `^${markers.map(m => `(?=.*${m})`).join("")}`;
const finish = (summary: string): Rule["reply"] => ({ tools: [tool("swarm", { action: "finish", summary })] });
const accepted: Rule = { when: '"completion":"accepted"', reply: { text: "FINAL: the swarm finished." } };
/** A tool result or a message from the board, as opposed to the run's prompt. */
const LATER = "^tool:|\\[swarm\\]";
/** A refused finish: the coordinator is woken again when the work is over. */
const REFUSED = '"error":"Cannot finish:';
/** Nothing to act on: end the turn and wait to be woken. */
const rest: Rule = { when: LATER, reply: { text: "WAITING" } };

/** A bundled skill's first heading, as a pattern: the skill was read, whatever its text says. */
function skillHeading(name: string): string {
	const heading = /^# .+$/m.exec(readFileSync(join(REPO, "skills", name, "SKILL.md"), "utf8"))?.[0];
	if (!heading) throw new Error(`skills/${name}/SKILL.md has no heading`);
	return heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A worker that posts `text` on its brief, then ends its turn (the mock's fallback reply). */
function reporter(name: string, text: string): Rule[] {
	return [
		{ when: `You are \`${name}\``, reply: { tools: [tool("post_message", { text })] } },
	];
}

/** Whether a process with exactly this command line is alive. */
function running(command: string): boolean {
	return readdirSync("/proc").some(pid => {
		if (!/^\d+$/.test(pid)) return false;
		try {
			return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim().endsWith(command);
		} catch {
			return false; // it exited while we looked
		}
	});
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
		rules: [accepted, { when: LATER, whenAny: all(...markers), whenNot: REFUSED, reply: finish("work verified") }, rest],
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
				{ when: LATER, whenAny: all("DONE-w"), whenNot: REFUSED, reply: finish("w reported") },
				{ when: LATER, whenAny: all(skillHeading("swarm"), skillHeading("swarm_pane")), times: 1, reply: { tools: [tool("swarm", { action: "add", name: "w", brief: "report", model: "mock/worker-a" })] } },
				rest,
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
		execFileSync(resolveOmpBin(), ["plugin", "link", REPO], { cwd: c.repo, env: ompEnv(c), stdio: "ignore" });
		// Not in the user's own `~/.omp/plugins`, which their running sessions load.
		const link = join(c.T, "home", ".omp", "plugins", "node_modules", "omp-agy-swarm");
		if (realpathSync(link) !== realpathSync(REPO)) throw new Error(`${link} is not a link to ${REPO}`);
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
			rules: [accepted, { when: LATER, whenAny: all("DONE-alpha", "DONE-beta", "DONE-gamma"), whenNot: REFUSED, reply: finish("alpha, beta and gamma wrote their files") }, rest],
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
	title: "effort clamp on worker-limited; idle worker switched a→b:high; effort-only change",
	script: () => ({
		coord: {
			rules: [
				accepted,
				{ when: LATER, whenAny: all("SW-ON-B", "LIM-HIGH"), whenNot: REFUSED, reply: finish("switch verified") },
				// After the switches: wake both, so each answers on its new model/effort.
				{ when: '"switched":\\[', times: 1, reply: { tools: [tool("post_message", { text: "@sw report your model now. @lim report your effort now" })] } },
				{
					when: LATER,
					whenAny: all("READY-sw", "READY-lim"),
					times: 1,
					reply: { tools: [tool("swarm", { action: "model", name: "lim", effort: "high" }), tool("swarm", { action: "model", name: "sw", model: "mock/worker-b", effort: "high" })] },
				},
				rest,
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
				{ when: "\\[swarm\\].*report your effort", reply: { tools: [tool("post_message", { text: "@coordinator LIM-HIGH" })] } },
				...reporter("lim", "READY-lim"),
			],
		},
		"worker-a": { rules: reporter("sw", "READY-sw") },
		"worker-b": {
			rules: [
				{ when: "report your model now", reply: { tools: [tool("post_message", { text: "@coordinator [done] SW-ON-B" })] } },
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
				{ when: LATER, whenAny: all("PONG-g.*PONG-g"), whenNot: REFUSED, reply: finish("pings answered") },
				{ when: LATER, whenAny: all("PONG-api"), times: 1, reply: { tools: [tool("post_message", { text: "@g ping-group" })] } },
				{ when: LATER, whenAny: all("READY-x.*READY-x.*READY-x"), times: 1, reply: { tools: [tool("post_message", { text: "@#api ping-api" })] } },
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
				rest,
			],
			default: { tools: [tool("swarm", { action: "channel", op: "create", channel: "api", topic: "the api" })] },
		},
		"worker-a": {
			rules: [
				{ when: "You are `(g-1|g-2|solo)`", reply: { tools: [tool("post_message", { text: "READY-x" })] } },
				{ when: "\\[swarm\\].*ping-group", reply: { tools: [tool("post_message", { text: "@coordinator PONG-g" })] } },
				{ when: "\\[swarm\\].*ping-api", reply: { tools: [tool("post_message", { text: "@coordinator PONG-api" })] } },
			],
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
				{ when: LATER, whenAny: all("RECOVERED"), whenNot: REFUSED, reply: finish("q recovered") },
				{ when: "\\[swarm\\].*turn failed \\(quota\\)", times: 1, reply: { tools: [tool("swarm", { action: "model", name: "q", model: "mock/worker-a" })] } },
				rest,
			],
			default: { tools: [tool("swarm", { action: "add", name: "q", brief: "do it", model: "mock/always-429", effort: "low" })] },
		},
		"always-429": { rules: [], default: { status: 429, text: "rate limit exceeded (429): RESOURCE_EXHAUSTED" } },
		"worker-a": {
			rules: [
				{ when: "Your model is now mock/worker-a", reply: { tools: [tool("post_message", { text: "@coordinator [done] RECOVERED" })] } },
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
				{ when: "\\[swarm\\].*s3.s workspace .* was kept", reply: finish("workspaces handled") },
				{
					when: LATER,
					whenAny: all("READY-s1", "READY-s2", "READY-s3"),
					times: 1,
					reply: { tools: [tool("swarm", { action: "kill", name: "s1" }), tool("swarm", { action: "kill", name: "s2" }), tool("swarm", { action: "kill", name: "s3" })] },
				},
				rest,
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
	title: "the coordinator stops right after add: the run stays open until the worker reports",
	script: () => ({
		coord: {
			rules: [accepted, { when: "DONE-w", reply: finish("w reported") }, { when: '"added"', reply: { text: "I started the worker." } }],
			default: { tools: [tool("swarm", { action: "add", name: "w", brief: "report", model: "mock/worker-a" })] },
		},
		"worker-a": {
			rules: [
				{ when: "You are `w`", reply: { delay: 500, tools: [tool("post_message", { text: "@coordinator [done] DONE-w" })] } },
			],
		},
	}),
	runs: [{ prompt: "kick off and summarize" }],
	check: (c, k) => {
		const m = metrics(c);
		k.eq(m?.outcome?.value, "complete", "outcome");
		k.eq(m?.coordinator?.gate_refusals ?? 0, 0, "ending the turn is waiting, not a refused stop");
		k.eq(requests(c, "coord").filter(q => q.rule !== -3).length, 4, "add, wait, woken to finish, final answer: waiting made no request");
		k.ok(c.runs[0]?.stdout.includes("FINAL: the swarm finished."), "the final answer follows the finish");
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
				{ when: "\\[swarm\\].*DONE-w", reply: { tools: [tool("post_message", { text: "[done] verified after reading the result" })] } },
				{ when: '"completion":"pending', reply: { text: "WAITING" } },
				{ when: '"added"', reply: { tools: [tool("post_message", { text: "[done] premature" })] } },
				rest,
			],
			default: { tools: [tool("swarm", { action: "add", name: "w", brief: "report", model: "mock/worker-a" })] },
		},
		"worker-a": {
			rules: [
				{ when: "You are `w`", reply: { delay: 300, tools: [tool("post_message", { text: "@coordinator [done] DONE-w" })] } },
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
	title: "a silent worker is nudged once; an unaddressed result reaches the idle coordinator",
	script: () => ({
		coord: {
			rules: [accepted, { when: LATER, whenAny: all("RESULT-B"), whenNot: REFUSED, reply: finish("b's result read") }, rest],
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
	title: "a worker stuck on a background job: the no-progress budget wakes the coordinator for a last answer and ends incomplete",
	script: () => ({
		coord: {
			rules: [
				{ when: "The run is ending as incomplete", reply: { text: "FINAL: w never finished." } },
				rest,
			],
			default: { tools: [tool("swarm", { action: "add", name: "w", brief: "build", model: "mock/worker-a" })] },
		},
		"worker-a": { rules: [{ when: "You are `w`", reply: { tools: [tool("bash", { command: "sleep 291 &", timeout: 300 })] } }] },
	}),
	runs: [{ prompt: "no progress", env: { OMP_SWARM_NO_PROGRESS_SECONDS: "3" } }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "incomplete", "outcome");
		k.ok(c.runs[0]?.stderr.includes("omp-agy-swarm: outcome=incomplete"), "one stderr outcome line");
		k.ok(c.runs[0]?.stdout.includes("FINAL: w never finished."), "the coordinator gave a last answer");
		k.ok(!running("sleep 291"), "the worker's job ended with the run");
	},
};

const D10: Scenario = {
	id: "D10",
	title: "SIGKILL between a post and its delivery; the resumed run revives and delivers it once",
	script: () => ({
		coord: {
			rules: [
				{ when: '"seq":\\d+,"channel":"main","mentions":\\["w"\\]', reply: { delay: 5000, text: "waiting for the crash" } },
				{ when: LATER, whenAny: all("READY-w"), times: 1, reply: { tools: [tool("post_message", { text: "@w here is NEXT-STEP" })] } },
				rest,
			],
			default: { tools: [tool("swarm", { action: "add", name: "w", brief: "get ready", model: "mock/worker-a" })] },
		},
		"worker-a": {
			rules: [
				{ when: "You are `w`", reply: { tools: [tool("post_message", { text: "READY-w" })] } },
				{ when: "NEXT-STEP", reply: { delay: 3000, tools: [tool("post_message", { text: "@coordinator late" })] } },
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
					rules: [accepted, { when: LATER, whenAny: all("GOT-NEXT"), whenNot: REFUSED, reply: finish("w got the step after the restart") }, rest],
					default: { tools: [tool("swarm", { action: "revive" })] },
				},
				"worker-a": {
					rules: [
						{ when: "Background jobs from the previous session are not resumed", reply: { tools: [tool("post_message", { text: "@coordinator [done] GOT-NEXT" })] } },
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
						{ when: "\\[swarm\\].*could not be revived", reply: { tools: [tool("swarm", { action: "status" })] } },
						{ when: '"reviving"', reply: { text: "WAITING" } },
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
	title: "zero-filled add, posts and cursor reads behave like omitted arguments",
	script: () => ({
		coord: {
			rules: [
				accepted,
				{ when: "(?:^tool:|\\[swarm\\]).*DONE-PADDING", whenNot: REFUSED, reply: finish("padding verified") },
				{
					when: "(?:^tool:|\\[swarm\\]).*READY-PADDING", // its own read or the wake, whichever is first
					times: 1,
					reply: { tools: [tool("post_message", { text: "@probe CHALLENGE-PADDING", channel: "" })] },
				},
				{ when: '"added"', reply: { tools: [tool("read_board", paddedRead)] } },
				rest,
			],
			default: { tools: [tool("swarm", { ...paddedAdd, model: "mock/worker-a" })] },
		},
		"worker-a": {
			rules: [
				{ when: "You are `probe`", reply: { tools: [tool("post_message", { text: "@coordinator READY-PADDING", channel: "" })] } },
				{
					when: "\\[swarm\\].*CHALLENGE-PADDING",
					reply: { tools: [tool("post_message", { text: "@coordinator [done] DONE-PADDING", channel: "" })] },
				},
				{ when: '^tool: \\{"seq":', times: 1, reply: { tools: [tool("read_board", paddedRead)] } },
			],
		},
	}),
	runs: [{ prompt: "run padding probe" }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		const r = roster(c);
		k.eq(Object.keys(r).filter(name => name !== "coordinator"), ["probe"], "one worker, not a group");
		k.eq(r.probe?.effort, "high", "worker inherits coordinator effort");
		k.ok(board(c).some(m => m.text === "@coordinator [done] DONE-PADDING"), "the challenge woke the worker after its padded read");
	},
};

const D14: Scenario = {
	id: "D14",
	title: "autobio: true binds real ToolDefinition context, pins brief in Head, wakes for turn 2 after ending turn 1, and inherits parent memories on cross-model autobio fork",
	script: () => ({
		coord: {
			rules: [
				accepted,
				{ when: REFUSED, reply: { text: "WAITING" } },
				{ when: LATER, whenAny: all("\\[done\\] DONE-AUTOBIO", "\\[done\\] DONE-FORK"), whenNot: REFUSED, reply: finish("autobio worker and fork verified") },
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
					when: '(?:^tool:|\\[swarm\\]).*(?:DONE-AUTOBIO|"name":"longrun"[^}]*"state":"working")',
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
					when: '(?:^tool:|\\[swarm\\]).*(?:READY-AUTOBIO|"name":"longrun"[^}]*"state":"working")',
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
				rest,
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
					when: LATER,
					whenAny: all("FAKE-AUTOBIO-SKILL-OK", "FAKE-FOLD-OK", "hasBrief=true"),
					whenNot: "FOLLOWUP-TURN-2",
					times: 1,
					reply: { tools: [tool("post_message", { text: "@coordinator READY-AUTOBIO" })] },
				},
				{
					when: '^tool: \\{"seq":',
					whenNot: "FOLLOWUP-TURN-2",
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

			// Prove turn 1 ended before FOLLOWUP-TURN-2 arrived as a separate idle wake.
			const entryText = (e: (typeof entries)[number]): string => {
				const raw = e.message?.content ?? e.content;
				if (typeof raw === "string") return raw;
				if (Array.isArray(raw)) return raw.map(b => (b && typeof b === "object" && "text" in b ? String((b as { text?: unknown }).text ?? "") : "")).join("\n");
				return "";
			};
			const standbyTextIdx = entries.findIndex(e => e.type === "message" && e.message?.role === "assistant" && entryText(e).includes("Standing by for turn 2."));
			const turn2WakeIdx = entries.findIndex(
				(e, idx) => idx > standbyTextIdx && (e.type === "custom_message" || e.message?.role === "custom") && entryText(e).includes("FOLLOWUP-TURN-2") && entryText(e).includes("then end your turn."),
			);
			k.ok(standbyTextIdx >= 0 && turn2WakeIdx > standbyTextIdx, "turn 1 ended before the turn 2 wake arrived");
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
		k.ok(board(c).some(m => m.agent === "longrun" && m.text.includes("DONE-AUTOBIO")), "worker completed turn 2");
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
					when: LATER,
					whenAny: "GEN2-DONE-55",
					whenNot: REFUSED,
					reply: finish("swarm 2 verified"),
				},
				{
					when: REFUSED,
					reply: { text: "WAITING" },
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
					when: '(?:^tool:|\\[swarm\\]).*(?:BRANCH-RESULT-77|"name":"branch"[^}]*"state":"working")',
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
				rest,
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
				{ when: REFUSED, reply: { text: "WAITING" } },
				{ when: LATER, whenAny: "\\[done\\] RESUMED-AFTER-FOLD-OK", whenNot: REFUSED, reply: finish("worker fold-pause and auto-resume verified") },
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
				rest,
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

/**
 * D17 — Cross-generation Option A forking (`swarm{action:"new"}` + `fork: "prev/specialist"` + `autobio: true`).
 * Proves on compiled omp/19.4.6 that after archiving Swarm #1, Swarm #2 discovers `archived_generations`
 * via `status`, forks `prev/specialist` with the same member name, inherits Swarm #1's transcript + Option A
 * wire prefix byte-for-byte, and records a fresh `autobio-pin` with `forkSource: "g1/specialist"`.
 */
const D17: Scenario = {
	id: "D17",
	title: "cross-generation Option A fork (prev/<name>) preserves transcript, wire prefix, and pin across swarm new",
	setup: c => {
		writeFileSync(
			join(c.T, "main-persona.md"),
			"---\nname: orion\ndescription: Primary coordinator persona for D17.\n---\nI am Orion. D17-CROSSGEN-PERSONA.\n",
		);
	},
	script: () => ({
		coord: {
			rules: [
				// Gen 2 forked specialist: verify inherited Gen 1 history is present and post GEN2-CARRIED-99.
				{
					when: "pinned in your fork identity marker",
					whenAny: "GEN1-DISCOVERY-88[\\s\\S]*GEN2-FORK-TASK-99",
					times: 1,
					reply: { tools: [tool("post_message", { text: "@coordinator [done] GEN2-CARRIED-99" })] },
				},
				{
					when: '"channel":"main"',
					whenAny: "GEN2-FORK-TASK-99",
					reply: { text: "Standing by in gen 2." },
				},
				// Gen 1 specialist: post GEN1-DISCOVERY-88 and stand by.
				{
					when: "pinned in your fork identity marker",
					whenAny: "GEN1-TASK-88",
					whenNot: "GEN2-FORK-TASK-99",
					times: 1,
					reply: { tools: [tool("post_message", { text: "@coordinator [done] GEN1-DISCOVERY-88" })] },
				},
				{
					when: '"channel":"main"',
					whenAny: "GEN1-TASK-88",
					whenNot: "GEN2-FORK-TASK-99",
					reply: { text: "Standing by in gen 1." },
				},
				// Coordinator: after Swarm #1 finishes, rotate to Gen 2.
				{
					when: '"completion":"accepted"',
					whenNot: '"generation":2',
					times: 1,
					reply: { tools: [tool("swarm", { action: "new", title: "Gen 2 Cross-Fork" })] },
				},
				// Coordinator: after Gen 2 opens, call status to verify archived_generations discovery.
				{
					when: '"generation":2',
					whenNot: '"archived_generations"',
					times: 1,
					reply: { tools: [tool("swarm", { action: "status" })] },
				},
				// Coordinator: status returned archived_generations -> fork prev/specialist with autobio:true!
				{
					when: '"archived_generations"',
					times: 1,
					reply: {
						tools: [
							tool("swarm", {
								action: "add",
								name: "specialist",
								fork: "prev/specialist",
								autobio: true,
								brief: "## Role\nGen 2 continuation.\n\n## Initial task\nGEN2-FORK-TASK-99: verify Gen 1 finding and post GEN2-CARRIED-99.",
							}),
						],
					},
				},
				// Coordinator: Gen 2 specialist done -> finish Swarm #2.
				{
					when: '"completion":"accepted"',
					whenAny: '"generation":2',
					reply: { text: "Swarm 2 complete." },
				},
				{
					when: REFUSED,
					reply: { text: "WAITING" },
				},
				{
					when: LATER,
					whenAny: "specialist → @you[^#]*GEN2-CARRIED-99",
					whenNot: '"added":|"error":"Cannot finish:',
					reply: finish("gen 2 cross-fork verified"),
				},
				// Coordinator: Gen 1 specialist done -> finish Swarm #1.
				{
					when: LATER,
					whenAny: "specialist → @you[^#]*GEN1-DISCOVERY-88",
					whenNot: '"added":|"generation":2|"error":"Cannot finish:',
					reply: finish("gen 1 specialist complete"),
				},
				// Coordinator: initial status -> fork Gen 1 specialist from coordinator (Option A).
				{
					when: '^tool:.*"autobio_active":true',
					times: 1,
					reply: {
						tools: [
							tool("swarm", {
								action: "add",
								name: "specialist",
								fork: "coordinator",
								autobio: true,
								brief: "## Role\nGen 1 specialist.\n\n## Initial task\nGEN1-TASK-88: post GEN1-DISCOVERY-88.",
							}),
						],
					},
				},
				rest,
			],
			default: { tools: [tool("swarm", { action: "status" })] },
		},
	}),
	runs: [
		{
			prompt: "verify cross-generation Option A forking",
			pluginArgs: ["--no-extensions", "-e", REPO, "-e", FAKE_AUTOBIO],
			env: c => ({ FAKE_AUTOBIO_MAIN_PROFILE: join(c.T, "main-persona.md") }),
		},
	],
	check: (c, k) => {
		const gen2Dir = join(c.swarm, "swarms", "2");
		k.ok(existsSync(gen2Dir), "swarms/2 exists");
		const gen2Metrics = JSON.parse(readFileSync(join(gen2Dir, "metrics.json"), "utf8")) as { outcome?: { value?: string } };
		k.eq(gen2Metrics.outcome?.value, "complete", "swarm 2 outcome complete");
		const gen2Board = readFileSync(join(gen2Dir, "board.jsonl"), "utf8");
		k.ok(gen2Board.includes("GEN2-CARRIED-99"), "gen 2 specialist verified GEN1-DISCOVERY-88 and posted GEN2-CARRIED-99");

		const gen2Roster = (JSON.parse(readFileSync(join(gen2Dir, "members.json"), "utf8")) as { members: Record<string, Record<string, unknown>> }).members;
		k.eq(gen2Roster.specialist?.autobio, true, "gen 2 specialist.autobio === true");
		k.eq(gen2Roster.specialist?.inherited_prefix, true, "gen 2 specialist.inherited_prefix === true");
		k.ok(existsSync(join(gen2Dir, "forks", "specialist.json")), "gen 2 specialist saved forks/specialist.json");

		// Verify Gen 2 specialist transcript contains Gen 1 pin + fresh g1/specialist pin and byte-identical Option A wire prefix!
		const gen2SessionFile = join(
			gen2Dir,
			"sessions",
			readdirSync(join(gen2Dir, "sessions")).find(f => f.endsWith(".jsonl") && f.includes(String(gen2Roster.specialist?.conversation_id ?? "missing")))!,
		);
		const gen2Raw = readFileSync(gen2SessionFile, "utf8");
		k.ok(gen2Raw.includes("GEN1-DISCOVERY-88"), "gen 2 specialist transcript inherited GEN1-DISCOVERY-88");
		k.ok(gen2Raw.includes('"forkSource":"g1/specialist"'), "gen 2 specialist stamped fresh autobio-pin with forkSource g1/specialist");

		const coordReqs = requests(c, "coord");
		const g1CoordReq = coordReqs.find(r => r.last.includes('"autobio_active":true'));
		const forkTurn1Reqs = coordReqs.filter(r => r.last.includes("pinned in your fork identity marker"));
		const g2ForkTurn1Req = forkTurn1Reqs.length >= 2 ? forkTurn1Reqs[forkTurn1Reqs.length - 1] : undefined;
		k.ok(!!g1CoordReq && !!g2ForkTurn1Req, `captured coordinator request and Gen 2 cross-fork turn-1 request (saw ${forkTurn1Reqs.length} fork turn-1 requests)`);
		if (g1CoordReq && g2ForkTurn1Req) {
			k.eq(g2ForkTurn1Req.systemDigest, g1CoordReq.systemDigest, "Gen 2 cross-generation Option A fork preserves byte-identical wire systemPrompt");
			k.eq(g2ForkTurn1Req.toolsDigest, g1CoordReq.toolsDigest, "Gen 2 cross-generation Option A fork preserves byte-identical wire tools");
		}
	},
};


/**
 * D18 — Rolled coordinator -> Gen 1 forked worker -> Gen 2 exact & cold cross-gen forks calling raw `autobio_read`.
 * Proves on compiled omp/19.4.6 that:
 * - Nested swarm worker transcripts write canonical `.jsonl` `parentSession` links (`gen2 -> gen1 -> S2 -> S1`)
 *   so `autobio_read` authorizes `S1` without recursive bucket scanning.
 * - Cold/cross-model cross-gen forks preserve `archiveChain` AND `inheritedCompactionSummary` across `appendColdPrefixFence`.
 * - Exact same-model cross-gen forks preserve byte-identical wire `systemPrompt` and `tools[]` AND read `S1` archives.
 */
const D18: Scenario = {
	id: "D18",
	title: "exact & cold cross-gen forks preserve v0.3.0 archiveChain, inheritedCompactionSummary, and raw autobio_read lineage",
	noSwarmDirEnv: true,
	setup: c => {
		mkdirSync(c.sessions, { recursive: true });
		const profilePath = join(c.T, "main-persona.md");
		writeFileSync(
			profilePath,
			"---\nname: orion\ndescription: Rolled coordinator persona for D18.\n---\nI am Orion. D18-ROLLED-PERSONA.\n",
		);
		// 1. Write archived S1 session containing Turn 1 with secret needle.
		const s1File = join(c.sessions, "2026-12-06T00-00-00-000Z_d18-s1-archive.jsonl");
		writeFileSync(
			s1File,
			[
				JSON.stringify({ type: "session", version: 3, id: "d18-s1-archive", timestamp: "2026-12-06T00:00:00.000Z", cwd: c.repo }),
				JSON.stringify({
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-12-06T00:00:01.000Z",
					message: { role: "user", content: "Archive Turn 1 secret: ARCHIVED-ROLLOVER-NEEDLE-777", timestamp: 1700000001000 },
				}),
				JSON.stringify({
					type: "message",
					id: "a1",
					parentId: "u1",
					timestamp: "2026-12-06T00:00:02.000Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Recorded ARCHIVED-ROLLOVER-NEEDLE-777 in S1." }],
						api: "openai-completions",
						provider: "mock",
						model: "coord",
						stopReason: "stop",
						usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						timestamp: 1700000002000,
					},
				}),
			].join("\n") + "\n",
			"utf8",
		);
		const s1Canonical = realpathSync(s1File);
		// 2. Write rolled coordinator S2 linked to S1 via canonical parentSession + v0.3.0 state!
		const s2File = join(c.sessions, "2026-12-06T00-05-00-000Z_d18-s2-coord.jsonl");
		writeFileSync(
			s2File,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "d18-s2-coord",
					timestamp: "2026-12-06T00:05:00.000Z",
					cwd: c.repo,
					parentSession: s1Canonical,
				}),
				JSON.stringify({
					type: "model_change",
					id: "mc1",
					parentId: null,
					timestamp: "2026-12-06T00:05:01.000Z",
					model: "mock/coord",
					role: "default",
				}),
				JSON.stringify({
					type: "custom",
					id: "cfg1",
					parentId: "mc1",
					timestamp: "2026-12-06T00:05:02.000Z",
					customType: "omp-autobio:config",
					data: { version: 1, enabled: true, agentProfile: { name: "orion", path: profilePath }, overrides: {} },
				}),
				JSON.stringify({
					type: "custom",
					id: "arch1",
					parentId: "cfg1",
					timestamp: "2026-12-06T00:05:03.000Z",
					customType: "omp-autobio:archive-anchor",
					data: { version: 1, skippedTurns: 1, startTurn: 1, endTurn: 1 },
				}),
				JSON.stringify({
					type: "message",
					id: "u2",
					parentId: "arch1",
					timestamp: "2026-12-06T00:05:04.000Z",
					message: { role: "user", content: "Tail turn 2 in S2.", timestamp: 1700000304000 },
				}),
				JSON.stringify({
					type: "message",
					id: "a2",
					parentId: "u2",
					timestamp: "2026-12-06T00:05:05.000Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Tail reply 2 in S2." }],
						api: "openai-completions",
						provider: "mock",
						model: "coord",
						stopReason: "stop",
						usage: { input: 200, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 220, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						timestamp: 1700000305000,
					},
				}),
				JSON.stringify({
					type: "custom",
					id: "st1",
					parentId: "a2",
					timestamp: "2026-12-06T00:05:06.000Z",
					customType: "omp-autobio:state",
					data: {
						version: 1,
						headEndEntryId: null,
						segments: [
							{
								id: "L1-001",
								level: 1,
								startEntryId: "u1",
								endEntryId: "a1",
								archived: true,
								anchorEntryId: "arch1",
								startTurn: 1,
								endTurn: 1,
								startTimestamp: 1700000001000,
								endTimestamp: 1700000002000,
								rawTokens: 200,
								summaryTokens: 40,
								toolsUsed: [],
								authoredByModel: "mock/coord",
								summary: "Archived S1 turn 1.",
								createdAt: 1700000306000,
							},
						],
						nextSeq: 2,
						commitLeafEntryId: "a2",
						prefixCommitLeafEntryId: "a2",
						anchorFenceEntryId: "a2",
						lastSystemPromptDigest: "s2-digest",
						prefixGeneration: 1,
						archiveChain: [
							{
								sessionId: "d18-s1-archive",
								sessionFile: s1Canonical,
								leafEntryId: "a1",
								spans: [{ startEntryId: "u1", endEntryId: "a1", startTurn: 1, endTurn: 1 }],
								rolledAt: 1700000306000,
							},
						],
						inheritedCompactionSummary: {
							summary: "NATIVE-COMPACT-SUMMARY-888",
							tokensBefore: 9000,
							timestamp: 1700000000000,
						},
						stats: { foldCount: 1, halvingCount: 0, lastFoldAt: 1700000306000, lastFoldTokensBefore: 200, lastFoldTokensAfter: 40 },
					},
				}),
			].join("\n") + "\n",
			"utf8",
		);
		// Guarantee deterministic --continue ordering (S2 strictly newer than S1).
		const t1 = new Date("2026-12-06T00:00:10.000Z");
		const t2 = new Date("2026-12-06T00:05:10.000Z");
		utimesSync(s1File, t1, t1);
		utimesSync(s2File, t2, t2);
	},
	script: () => ({
		coord: {
			rules: [
				// Gen 2 exact cross-gen fork: call raw autobio_read, verify needle + compaction summary, post done.
				{
					when: "pinned in your fork identity marker",
					whenAny: "D18-EXACT-READ",
					times: 1,
					reply: { tools: [tool("autobio_read", { fromTurn: 1, toTurn: 1 })] },
				},
				{
					when: "ARCHIVED-ROLLOVER-NEEDLE-777",
					whenAny: "D18-EXACT-READ[\\s\\S]*NATIVE-COMPACT-SUMMARY-888",
					times: 1,
					reply: { tools: [tool("post_message", { text: "@coordinator [done] EXACT-ARCHIVE-READ-OK" })] },
				},
				{
					when: '"channel":"main"',
					whenAny: "D18-EXACT-READ",
					reply: { text: "Exact cross-gen fork standing by." },
				},
				// Gen 1 specialist: post done and stand by.
				{
					when: "pinned in your fork identity marker",
					whenAny: "D18-GEN1-TASK",
					whenNot: "D18-EXACT-READ",
					times: 1,
					reply: { tools: [tool("post_message", { text: "@coordinator [done] D18-GEN1-DONE" })] },
				},
				{
					when: '"channel":"main"',
					whenAny: "D18-GEN1-TASK",
					whenNot: "D18-EXACT-READ",
					reply: { text: "Gen 1 specialist standing by." },
				},
				// Coordinator: after Swarm #1 finishes, rotate to Gen 2.
				{
					when: '"completion":"accepted"',
					whenNot: '"generation":2',
					times: 1,
					reply: { tools: [tool("swarm", { action: "new", title: "D18 Gen 2" })] },
				},
				// Coordinator: after Gen 2 opens, add BOTH exact (mock/coord) and cold (mock/worker-a) cross-gen forks!
				{
					when: '"generation":2',
					whenNot: '"added":',
					times: 1,
					reply: {
						tools: [
							tool("swarm", {
								action: "add",
								name: "exact-spec",
								fork: "prev/specialist",
								autobio: true,
								brief: "## Initial task\nD18-EXACT-READ: call autobio_read and verify archived S1 needle.",
							}),
							tool("swarm", {
								action: "add",
								name: "cold-spec",
								fork: "prev/specialist",
								model: "mock/worker-a",
								autobio: true,
								brief: "## Initial task\nD18-COLD-READ: call autobio_read on cold cross-model fork.",
							}),
						],
					},
				},
				// Coordinator: finish Swarm #2 once BOTH exact and cold workers posted done!
				{
					when: '"completion":"accepted"',
					whenAny: '"generation":2',
					reply: { text: "D18 complete." },
				},
				{
					when: REFUSED,
					reply: { text: "WAITING" },
				},
				{
					when: LATER,
					whenAny: "EXACT-ARCHIVE-READ-OK[\\s\\S]*COLD-ARCHIVE-READ-OK|COLD-ARCHIVE-READ-OK[\\s\\S]*EXACT-ARCHIVE-READ-OK",
					whenNot: '"added":|"error":"Cannot finish:',
					reply: finish("d18 archive lineage verified"),
				},
				// Coordinator: Gen 1 done -> finish Swarm #1.
				{
					when: LATER,
					whenAny: "specialist → @you[^#]*D18-GEN1-DONE",
					whenNot: '"added":|"generation":2|"error":"Cannot finish:',
					reply: finish("d18 gen 1 complete"),
				},
				// Coordinator: initial status -> fork Gen 1 specialist from rolled coordinator.
				{
					when: '^tool:.*"autobio_active":true',
					times: 1,
					reply: {
						tools: [
							tool("swarm", {
								action: "add",
								name: "specialist",
								fork: "coordinator",
								autobio: true,
								brief: "## Initial task\nD18-GEN1-TASK: post D18-GEN1-DONE.",
							}),
						],
					},
				},
				rest,
			],
			default: { tools: [tool("swarm", { action: "status" })] },
		},
		"worker-a": {
			rules: [
				{
					when: "pinned in your fork identity marker",
					whenAny: "D18-COLD-READ",
					times: 1,
					reply: { tools: [tool("autobio_read", { fromTurn: 1, toTurn: 1 })] },
				},
				{
					when: "ARCHIVED-ROLLOVER-NEEDLE-777",
					whenAny: "D18-COLD-READ[\\s\\S]*NATIVE-COMPACT-SUMMARY-888",
					times: 1,
					reply: { tools: [tool("post_message", { text: "@coordinator [done] COLD-ARCHIVE-READ-OK" })] },
				},
				{
					when: '"channel":"main"',
					whenAny: "D18-COLD-READ",
					reply: { text: "Cold cross-gen fork standing by." },
				},
			],
			default: { text: "Cold worker fallback." },
		},
	}),
	runs: [
		{
			prompt: "verify cross-gen exact and cold archive lineage",
			pluginArgs: ["--no-extensions", "-e", REPO, "-e", FAKE_AUTOBIO],
			args: ["--continue"],
		},
	],
	check: (c, k) => {
		const s2Base = join(c.sessions, "2026-12-06T00-05-00-000Z_d18-s2-coord", "swarm");
		const gen2Dir = join(s2Base, "swarms", "2");
		k.ok(existsSync(gen2Dir), "swarms/2 exists under S2 artifacts");
		const board2 = readFileSync(join(gen2Dir, "board.jsonl"), "utf8");
		k.ok(board2.includes("EXACT-ARCHIVE-READ-OK"), "exact cross-gen fork read S1 archive needle + compaction summary");
		k.ok(board2.includes("COLD-ARCHIVE-READ-OK"), "cold cross-gen fork read S1 archive needle + compaction summary");

		const g1Roster = (JSON.parse(readFileSync(join(s2Base, "members.json"), "utf8")) as { members: Record<string, Record<string, unknown>> }).members;
		const g2Roster = (JSON.parse(readFileSync(join(gen2Dir, "members.json"), "utf8")) as { members: Record<string, Record<string, unknown>> }).members;
		const g1File = join(
			s2Base,
			"sessions",
			readdirSync(join(s2Base, "sessions")).find(f => f.endsWith(".jsonl") && f.includes(String(g1Roster.specialist?.conversation_id ?? "missing")))!,
		);
		const exactFile = join(
			gen2Dir,
			"sessions",
			readdirSync(join(gen2Dir, "sessions")).find(f => f.endsWith(".jsonl") && f.includes(String(g2Roster["exact-spec"]?.conversation_id ?? "missing")))!,
		);
		const coldFile = join(
			gen2Dir,
			"sessions",
			readdirSync(join(gen2Dir, "sessions")).find(f => f.endsWith(".jsonl") && f.includes(String(g2Roster["cold-spec"]?.conversation_id ?? "missing")))!,
		);
		const s2Canonical = realpathSync(join(c.sessions, "2026-12-06T00-05-00-000Z_d18-s2-coord.jsonl"));
		const g1Canonical = realpathSync(g1File);
		const readParent = (f: string): string | undefined => {
			for (const l of readFileSync(f, "utf8").split("\n").slice(0, 4)) {
				const j = JSON.parse(l) as Record<string, unknown>;
				if (j.type === "session") return typeof j.parentSession === "string" ? j.parentSession : undefined;
			}
			return undefined;
		};
		k.eq(readParent(g1File), s2Canonical, "gen 1 specialist parentSession is canonical S2 path");
		k.eq(readParent(exactFile), g1Canonical, "gen 2 exact-spec parentSession is canonical gen 1 specialist path");
		k.eq(readParent(coldFile), g1Canonical, "gen 2 cold-spec parentSession is canonical gen 1 specialist path");

		const coldLines = readFileSync(coldFile, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>);
		const coldStates = coldLines.filter(e => e.type === "custom" && e.customType === "omp-autobio:state");
		k.ok(coldStates.length >= 2, `cold-spec appended cold-prefix-fence state (count=${coldStates.length})`);
		const lastColdState = coldStates.at(-1)?.data as Record<string, unknown> | undefined;
		k.ok(Array.isArray(lastColdState?.archiveChain) && lastColdState.archiveChain.length === 1, "cold-spec state preserved archiveChain");
		k.eq(
			(lastColdState?.inheritedCompactionSummary as { summary?: string } | undefined)?.summary,
			"NATIVE-COMPACT-SUMMARY-888",
			"cold-spec state preserved inheritedCompactionSummary",
		);
		k.eq(lastColdState?.prefixGeneration, 2, "cold-spec advanced prefixGeneration");

		const coordReqs = requests(c, "coord");
		const g1CoordReq = coordReqs.find(r => r.last.includes('"autobio_active":true'));
		const forkTurn1Reqs = coordReqs.filter(r => r.last.includes("pinned in your fork identity marker"));
		const exactTurn1 = forkTurn1Reqs.length >= 2 ? forkTurn1Reqs[forkTurn1Reqs.length - 1] : undefined;
		k.ok(!!g1CoordReq && !!exactTurn1, "captured rolled coordinator and exact-spec turn-1 wire requests");
		if (g1CoordReq && exactTurn1) {
			k.eq(exactTurn1.systemDigest, g1CoordReq.systemDigest, "exact-spec preserved byte-identical wire systemPrompt");
			k.eq(exactTurn1.toolsDigest, g1CoordReq.toolsDigest, "exact-spec preserved byte-identical wire tools");
		}
	},
};

const D19: Scenario = {
	id: "D19",
	title: "a monitor ticks on its own background sleep; finish ends the next one instead of waiting for it",
	script: () => ({
		coord: {
			rules: [accepted, { when: "\\[swarm\\].*DONE-w", reply: finish("w reported") }, rest],
			default: {
				tools: [
					tool("swarm", { action: "add", name: "w", brief: "take a while", model: "mock/worker-a" }),
					tool("swarm", { action: "add", role: "monitor", model: "mock/worker-b" }),
				],
			},
		},
		"worker-a": {
			rules: [
				{ when: "You are `w`", reply: { tools: [tool("bash", { command: "sleep 5 && echo SLEPT" })] } },
				{ when: "^tool: .*SLEPT", reply: { tools: [tool("post_message", { text: "@coordinator [done] DONE-w" })] } },
			],
		},
		"worker-b": {
			rules: [
				// Over 1 s: omp reports no background success quicker than that.
				{ when: "You are `monitor`", reply: { tools: [tool("bash", { command: "sleep 2 &" })] } },
				{ when: "^(user|developer):", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator [stall] TICK" })] } },
				{ when: '^tool: \\{"seq":', reply: { tools: [tool("bash", { command: "sleep 293 &", timeout: 300 })] } },
			],
		},
	}),
	runs: [{ prompt: "watch the swarm" }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		const b = board(c);
		const tick = b.findIndex(m => m.agent === "monitor" && m.text.includes("TICK"));
		k.ok(tick >= 0 && tick < b.findIndex(m => m.text.includes("DONE-w")), "the finished sleep woke the monitor while w worked");
		k.eq(b.filter(m => m.agent === "monitor").length, 1, "nothing woke the monitor after [done]");
		k.ok(requests(c, "worker-b").some(q => q.rule === 2), "the monitor started its next timer");
		k.ok(!coordinatorTranscript(c).includes("Cannot finish"), "the timer did not block finish");
		k.ok(!running("sleep 293"), "finish ended the timer");
	},
};

/**
 * D20: the lead workflow. A lead that has read its sources forks itself, in the middle of its turn,
 * into two workers. They start from its cached prefix as workers, not leads; it merges what each
 * did after the fork.
 */
const FORKS = ["core-impl-1", "core-impl-2"] as const;
const D20: Scenario = {
	id: "D20",
	title: "a lead forks itself mid-turn into two workers that reuse its cached prefix, then merges both",
	script: () => ({
		coord: {
			rules: [accepted, { when: LATER, whenAny: "DONE-core", whenNot: REFUSED, reply: finish("core reported") }, rest],
			default: { tools: [tool("swarm", { action: "add", role: "lead", name: "core", autobio: true, model: "mock/worker-a", brief: "Own the core stream." })] },
		},
		// The lead and its forks share this model and the lead's history; the last message tells them apart.
		"worker-a": {
			rules: [
				...FORKS.map(n => ({ when: `^user: .*You are \`${n}\`\\. Begin work`, reply: { tools: [tool("post_message", { text: `@core [done] RESULT-${n}` })] } })),
				{ when: '^tool: \\{"seq":', reply: { text: "Standing by." } },
				{ when: "You are `core`\\. Begin work", reply: { tools: [tool("read", { path: "app.txt" })] } },
				{
					when: "^tool: .*v1",
					times: 1,
					reply: { tools: [tool("swarm", { action: "add", name: "core-impl", fork: "core", autobio: true, brief: "Do your slice.", tasks: ["the first half", "the second half"] })] },
				},
				{ when: `"merged":"${FORKS[1]}"`, reply: { tools: [tool("post_message", { text: "@coordinator [done] DONE-core" })] } },
				{ when: `"merged":"${FORKS[0]}"`, reply: { tools: [tool("swarm", { action: "merge", name: FORKS[1] })] } },
				{ when: `^tool:${FORKS.map(n => `.*"name":"${n}"[^}]*"state":"waiting"`).join("")}`, reply: { tools: [tool("swarm", { action: "merge", name: FORKS[0] })] } },
				{ when: LATER, whenAny: all(...FORKS.map(n => `RESULT-${n}`)), reply: { tools: [tool("swarm", { action: "status" })] } },
				rest,
			],
		},
	}),
	runs: [{ prompt: "run the core stream", pluginArgs: ["--no-extensions", "-e", REPO, "-e", FAKE_AUTOBIO] }],
	check: (c, k) => {
		k.eq(metrics(c)?.outcome?.value, "complete", "outcome");
		const r = roster(c);
		k.eq([r.core?.role, r.core?.added_by, r.core?.fork || null, !!r.core?.inherited_prefix], ["lead", "coordinator", null, false], "core in the roster");
		k.eq(readdirSync(join(c.swarm, "profiles")), ["core.md"], "only the lead has a profile of its own");

		type Entry = { id?: string; customType?: string; content?: unknown; message?: { role?: string; toolName?: string; content?: { text?: string }[] } };
		const transcript = (name: string) =>
			readFileSync(join(c.swarm, "sessions", r[name]?.session_file ?? ""), "utf8")
				.split("\n")
				.filter(Boolean)
				.map(l => JSON.parse(l) as Entry);
		const merges = transcript("core")
			.filter(e => e.message?.role === "toolResult" && e.message.toolName === "swarm")
			.map(e => JSON.parse(e.message?.content?.[0]?.text ?? "{}") as { merged?: string; from_entry_id?: string; summary?: string });
		const sent = requests(c, "worker-a");
		const atFork = sent.find(q => /^tool: .*v1/s.test(q.last));
		for (const name of FORKS) {
			const m = r[name];
			k.eq([m?.role, m?.added_by, m?.fork, m?.inherited_prefix], ["worker", "core", "core", true], `${name} in the roster`);

			const first = sent.find(q => q.last.includes(`You are \`${name}\``));
			k.eq([first?.systemDigest, first?.toolsDigest], [atFork?.systemDigest, atFork?.toolsDigest], `${name} starts with the lead's system prompt and tools`);
			const shared = atFork?.messageDigests ?? [];
			k.eq(first?.messageDigests?.slice(0, shared.length), shared, `${name} starts with the lead's messages up to the fork`);
			const saved = readJson<{ systemPrompt: string[]; ownerTools: unknown[] }>(join(c.swarm, "forks", `${name}.json`));
			k.ok(saved?.systemPrompt.some(b => b.includes('<swarm_role name="lead">')), `${name}: the saved prefix is the lead's system prompt`);
			k.ok(saved?.ownerTools.length, `${name}: the saved prefix has the lead's tools`);

			const pin = transcript(name).find(e => e.id === m?.fork_pin_entry_id);
			k.eq(pin?.customType, "autobio-pin", `${name} has a fork marker`);
			k.ok(String(pin?.content).includes("Your role is `worker`"), `${name}: the marker says it is a worker`);
			k.ok(!String(pin?.content).includes("<swarm_role name="), `${name}: the marker gives it no lead contract`);

			const merged = merges.find(x => x.merged === name);
			k.eq(merged?.from_entry_id, m?.fork_pin_entry_id, `${name}: merge starts at its fork marker`);
			k.ok(merged?.summary?.includes(`RESULT-${name}`) && !merged.summary.includes("app.txt"), `${name}: merge covers its own work, not the lead's`);
		}
	},
};

// D21 — v0.8.0: in-place `swarm{action:"profile"}` on an existing forked reviewer and a plain
// non-autobio `monitor`, followed by `swarm{action:"new"}` + clean continuation (`fork:"prev/..."`,
// `profile:"keep"`) with zero new `autobio-pin`, writable `readOnly=false`, brief as Turn-1, and
// `merge` scoped to the new generation via `merge_from_entry_id`.
const D21: Scenario = {
	id: "D21",
	title: "in-place profile attach on forked reviewer & monitor + clean cross-gen continuation (profile:keep)",
	setup: c => {
		const mainProfile = join(c.T, "main-whoami.md");
		const asterProfile = join(c.T, "aster-whoami.md");
		const watchdogProfile = join(c.T, "watchdog-whoami.md");
		writeFileSync(mainProfile, '---\nname: cassini\ndescription: "Coordinator Cassini"\n---\n\nI am Cassini.\n', { mode: 0o600 });
		writeFileSync(asterProfile, '---\nname: aster\ndescription: "Persistent reviewer Aster"\n---\n\nI am Aster. CORE-BRIEF-MARKER-42\n', { mode: 0o600 });
		writeFileSync(watchdogProfile, '---\nname: watchdog\ndescription: "Persistent monitor Watchdog"\n---\n\nI am Watchdog. CORE-BRIEF-MARKER-42\n', { mode: 0o600 });
	},
	script: c => {
		const asterProfile = join(c.T, "aster-whoami.md");
		const watchdogProfile = join(c.T, "watchdog-whoami.md");
		const NOT_WORKER = "You are `(rev-astra|monitor|aster)`";
		return {
			coord: {
				rules: [
					// Gen 2 aster: call autobio_fold, then post done.
					{
						when: "Continuing your conversation from `g1/rev-astra`",
						whenAny: "You are `aster`",
						times: 1,
						reply: { tools: [tool("autobio_fold", { force: true })] },
					},
					{
						when: "FAKE-FOLD-OK.*readOnly=false.*profile=aster",
						whenAny: "You are `aster`",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator [done] D21-GEN2-ASTER-OK" })] },
					},
					{
						when: '"channel":"main"',
						whenAny: "You are `aster`",
						reply: { text: "Gen 2 aster standing by." },
					},
					// Gen 1 rev-astra: turn 1 post initial ready; turn 2 (after in-place profile attach) call autobio_fold and report!
					{
						when: "pinned in your fork identity marker",
						whenAny: "You are `rev-astra`",
						whenNot: "You are `aster`",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator D21-GEN1-READY" })] },
					},
					{
						when: "New on the board for you \\(rev-astra\\)[\\s\\S]*D21-CHECK-PROFILE",
						whenAny: "You are `rev-astra`",
						whenNot: "You are `aster`",
						times: 1,
						reply: { tools: [tool("autobio_fold", { force: true })] },
					},
					{
						when: "FAKE-FOLD-OK.*readOnly=false.*profile=aster",
						whenAny: "You are `rev-astra`",
						whenNot: "You are `aster`",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator [done] D21-GEN1-ASTER-ATTACHED" })] },
					},
					{
						when: '"channel":"main"',
						whenAny: "You are `rev-astra`",
						whenNot: "You are `aster`",
						reply: { text: "Gen 1 rev-astra standing by." },
					},
					// Gen 2 monitor: call autobio_fold and post confirmation.
					{
						when: "Continuing your conversation from `g1/monitor`",
						whenAny: "You are `monitor`",
						times: 1,
						reply: { tools: [tool("autobio_fold", { force: true })] },
					},
					{
						when: "FAKE-FOLD-OK.*readOnly=false.*profile=watchdog",
						whenAny: "D21-GEN2-MON-BRIEF[\\s\\S]*You are `monitor`|You are `monitor`[\\s\\S]*D21-GEN2-MON-BRIEF",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator D21-GEN2-MON-OK" })] },
					},
					{
						when: '"channel":"main"',
						whenAny: "You are `monitor`[\\s\\S]*D21-GEN2-MON-BRIEF",
						reply: { text: "Gen 2 monitor standing by." },
					},
					// Gen 1 monitor: turn 1 idle silently; after profile attach + mention, call autobio_fold and post!
					{
						when: "New on the board for you \\(monitor\\)[\\s\\S]*D21-MON-CHECK",
						whenAny: "You are `monitor`",
						whenNot: "D21-GEN2-MON-BRIEF",
						times: 1,
						reply: { tools: [tool("autobio_fold", { force: true })] },
					},
					{
						when: "FAKE-FOLD-OK.*readOnly=false.*profile=watchdog",
						whenAny: "You are `monitor`",
						whenNot: "D21-GEN2-MON-BRIEF",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator D21-GEN1-MON-ATTACHED" })] },
					},
					{
						when: "You are `monitor`",
						whenNot: "D21-GEN2-MON-BRIEF",
						reply: { text: "Gen 1 monitor dormant." },
					},
					{
						when: '"channel":"main"',
						whenAny: "You are `monitor`",
						reply: { text: "Monitor standing by." },
					},
					{
						when: "New on the board for you \\(monitor\\)",
						reply: { text: "Monitor idle." },
					},
					// Coordinator rules (strictly guarded against matching worker turns):
					{
						when: '^tool: \\{"completion":"accepted"',
						whenAny: '"merged":"aster"',
						reply: { text: "D21 complete." },
					},
					{
						when: '^tool: \\{"merged":"aster"',
						whenAny: '"generation":2',
						times: 1,
						reply: finish("d21 gen 2 complete"),
					},
					// Retry merge if aster was still settling when Gen 2 posts arrived.
					{
						when: '"error":"aster is still working',
						whenNot: NOT_WORKER,
						reply: { text: "WAITING" },
					},
					{
						when: LATER,
						whenAny: "D21-GEN2-ASTER-OK[\\s\\S]*D21-GEN2-MON-OK|D21-GEN2-MON-OK[\\s\\S]*D21-GEN2-ASTER-OK",
						whenNot: `"merged":"aster"|"error":"Cannot finish:|${NOT_WORKER}`,
						reply: { tools: [tool("swarm", { action: "merge", name: "aster", budget_tokens: 1500 })] },
					},
					{
						when: '^tool: \\{"generation":2',
						whenNot: `D21-GEN2-ASTER-BRIEF|${NOT_WORKER}`,
						times: 1,
						reply: {
							tools: [
								tool("swarm", {
									action: "add",
									role: "reviewer",
									name: "aster",
									fork: "prev/rev-astra",
									profile: "keep",
									brief: "D21-GEN2-ASTER-BRIEF: verify clean continuation.",
								}),
								tool("swarm", {
									action: "add",
									role: "monitor",
									fork: "prev/monitor",
									profile: "keep",
									brief: "D21-GEN2-MON-BRIEF: verify monitor continuation.",
								}),
							],
						},
					},
					{
						when: '^tool: \\{"completion":"accepted"',
						whenNot: `"generation":2|${NOT_WORKER}`,
						times: 1,
						reply: { tools: [tool("swarm", { action: "new", title: "D21 Gen 2" })] },
					},
					{
						when: "New on the board for you \\(coordinator\\)",
						whenAny: "D21-GEN1-ASTER-ATTACHED[\\s\\S]*D21-GEN1-MON-ATTACHED|D21-GEN1-MON-ATTACHED[\\s\\S]*D21-GEN1-ASTER-ATTACHED",
						whenNot: `"generation":2|D21-GEN2-ASTER-BRIEF|"error":"Cannot finish:|${NOT_WORKER}`,
						reply: finish("d21 gen 1 attached"),
					},
					// Step 3 (Gen 1): once both profiles attached, wake rev-astra and monitor to verify autobio_fold.
					{
						when: '"profile_name":"watchdog"',
						whenAny: '"profile_name":"aster"',
						whenNot: `D21-CHECK-PROFILE|${NOT_WORKER}`,
						times: 1,
						reply: {
							tools: [
								tool("post_message", { text: "@rev-astra D21-CHECK-PROFILE call autobio_fold" }),
								tool("post_message", { text: "@monitor D21-MON-CHECK call autobio_fold" }),
							],
						},
					},
					// Retry monitor profile attach if monitor was still finishing its wake on #3.
					{
						when: '"error":"monitor is working; attach the profile',
						whenNot: NOT_WORKER,
						reply: { tools: [tool("swarm", { action: "profile", name: "monitor", profile: watchdogProfile })] },
					},
					// Step 2 (Gen 1): after rev-astra profile attached (and reloaded), attach monitor profile in place.
					{
						when: '"profile_name":"aster"',
						whenNot: `"profile_name":"watchdog"|"generation":2|${NOT_WORKER}`,
						times: 1,
						reply: {
							tools: [tool("swarm", { action: "profile", name: "monitor", profile: watchdogProfile })],
						},
					},
					// Retry rev-astra profile attach if rev-astra was still closing its turn.
					{
						when: '"error":"rev-astra is working; attach the profile',
						whenNot: NOT_WORKER,
						reply: { tools: [tool("swarm", { action: "profile", name: "rev-astra", profile: asterProfile })] },
					},
					// Step 1 (Gen 1): once rev-astra posts D21-GEN1-READY, attach aster's profile in place.
					{
						when: LATER,
						whenAny: "D21-GEN1-READY",
						whenNot: `"profile_name":"aster"|"generation":2|${NOT_WORKER}`,
						times: 1,
						reply: {
							tools: [tool("swarm", { action: "profile", name: "rev-astra", profile: asterProfile })],
						},
					},
					{
						when: REFUSED,
						whenNot: NOT_WORKER,
						reply: { text: "WAITING" },
					},
					{
						when: '^tool:.*"autobio_active":true',
						whenNot: NOT_WORKER,
						times: 1,
						reply: {
							tools: [
								tool("swarm", {
									action: "add",
									role: "reviewer",
									name: "rev-astra",
									fork: "coordinator",
									autobio: true,
									brief: "D21-GEN1-ASTER-TASK: report initial readiness.",
								}),
								tool("swarm", {
									action: "add",
									role: "monitor",
									brief: "D21-GEN1-MON-TASK: stay dormant until pinged.",
								}),
							],
						},
					},
					rest,
				],
				default: { tools: [tool("swarm", { action: "status" })] },
			},
		};
	},
	runs: [
		{
			prompt: "attach persistent profiles in place and continue cleanly into generation 2",
			pluginArgs: ["--no-extensions", "-e", REPO, "-e", FAKE_AUTOBIO],
			env: c => ({ FAKE_AUTOBIO_MAIN_PROFILE: join(c.T, "main-whoami.md") }),
		},
	],
	check: (c, k) => {
		const asterProfile = realpathSync(join(c.T, "aster-whoami.md"));
		const watchdogProfile = realpathSync(join(c.T, "watchdog-whoami.md"));
		k.ok(existsSync(asterProfile), "external aster WHOAMI.md preserved on disk");
		k.ok(existsSync(watchdogProfile), "external watchdog WHOAMI.md preserved on disk");

		const g1Roster = roster(c);
		k.eq(g1Roster["rev-astra"]?.profile_name, "aster", "Gen 1 rev-astra bound to aster profile");
		k.eq(g1Roster["rev-astra"]?.profile_path, asterProfile, "Gen 1 rev-astra profile_path persisted");
		k.eq(g1Roster["rev-astra"]?.inherited_prefix, undefined, "Gen 1 rev-astra cleared inherited_prefix");
		k.eq(g1Roster.monitor?.autobio, true, "Gen 1 monitor enabled autobio in place");
		k.eq(g1Roster.monitor?.profile_name, "watchdog", "Gen 1 monitor bound to watchdog profile");
		k.ok(!existsSync(join(c.swarm, "forks", "rev-astra.json")), "stale Gen 1 fork snapshot removed after in-place profile attach");

		const gen2Dir = join(c.swarm, "swarms", "2");
		k.ok(existsSync(gen2Dir), "Gen 2 directory exists");
		const board2 = readFileSync(join(gen2Dir, "board.jsonl"), "utf8");
		k.ok(board2.includes("D21-GEN2-ASTER-OK"), "Gen 2 aster verified readOnly=false and profile=aster");
		k.ok(board2.includes("D21-GEN2-MON-OK"), "Gen 2 monitor verified readOnly=false and profile=watchdog");

		const g2Roster = (JSON.parse(readFileSync(join(gen2Dir, "members.json"), "utf8")) as { members: Record<string, Record<string, unknown>> }).members;
		k.eq(g2Roster.aster?.profile_name, "aster", "Gen 2 aster kept profile_name");
		k.eq(g2Roster.aster?.profile_path, asterProfile, "Gen 2 aster kept profile_path");
		k.eq(g2Roster.aster?.inherited_prefix, undefined, "Gen 2 aster is not an inherited-prefix fork");
		k.eq(g2Roster.aster?.fork_pin_entry_id, undefined, "Gen 2 aster has no new fork_pin_entry_id");
		k.ok(typeof g2Roster.aster?.merge_from_entry_id === "string" && g2Roster.aster.merge_from_entry_id.length > 0, "Gen 2 aster recorded merge_from_entry_id");
		k.eq(g2Roster.monitor?.profile_name, "watchdog", "Gen 2 monitor kept watchdog profile");

		// Verify zero new `autobio-pin` appended after `merge_from_entry_id` on Gen 2 aster's transcript!
		const g2AsterFile = join(gen2Dir, "sessions", String(g2Roster.aster?.session_file ?? ""));
		const entries = readFileSync(g2AsterFile, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as { id?: string; type?: string; customType?: string });
		const mergeIdx = entries.findIndex(e => e.id === g2Roster.aster?.merge_from_entry_id);
		k.ok(mergeIdx > 0, "merge_from_entry_id present in Gen 2 aster transcript");
		const pinsAfterCont = entries.slice(mergeIdx + 1).filter(e => e.type === "custom_message" && e.customType === "autobio-pin");
		k.eq(pinsAfterCont.length, 0, "zero autobio-pin barriers added on clean continuation");

		// Verify Gen 2 finished cleanly and merge summary was bounded to Gen 2 via merge_from_entry_id.
		const gen2Metrics = readJson<{ outcome?: { value?: string } }>(join(gen2Dir, "metrics.json"));
		k.eq(gen2Metrics?.outcome?.value, "complete", "Gen 2 completed cleanly");
		const coordFile = readdirSync(c.sessions).find(f => f.endsWith(".jsonl"));
		k.ok(!!coordFile, "coordinator session transcript exists");
		type Entry = { message?: { role?: string; toolName?: string; content?: { text?: string }[] } };
		const mergeResult = coordFile
			? readFileSync(join(c.sessions, coordFile), "utf8")
					.split("\n")
					.filter(Boolean)
					.map(l => JSON.parse(l) as Entry)
					.filter(e => e.message?.role === "toolResult" && e.message.toolName === "swarm")
					.map(e => JSON.parse(e.message?.content?.[0]?.text ?? "{}") as { merged?: string; from_entry_id?: string; summary?: string })
					.find(x => x.merged === "aster")
			: undefined;
		k.ok(!!mergeResult, "coordinator received merge result for Gen 2 aster");
		k.eq(mergeResult?.from_entry_id, g2Roster.aster?.merge_from_entry_id, "Gen 2 merge starts at merge_from_entry_id");
		k.ok(mergeResult?.summary?.includes("D21-GEN2-ASTER-BRIEF") ?? false, "Gen 2 merge includes Gen 2 brief");
		k.ok(mergeResult?.summary?.includes("D21-GEN2-ASTER-OK") ?? false, "Gen 2 merge includes Gen 2 work");
		k.ok(!(mergeResult?.summary?.includes("D21-GEN1-READY") ?? true), "Gen 2 merge excludes Gen 1 pre-continuation turns");
	},
};

const D22: Scenario = {
	id: "D22",
	title: "omp-mattermost forwards ONLY to writable external-profile members (worker, monitor, in-place attach), never to plain or forked helpers",
	setup: c => {
		writeFileSync(
			join(c.T, "main-whoami.md"),
			"---\nname: main-persona\ndescription: Coordinator identity\n---\n\nI am the coordinator.\n",
		);
		const mkProfile = (dirName: string, profileName: string, mmAgent: string): void => {
			const d = join(c.T, dirName);
			mkdirSync(d, { recursive: true, mode: 0o700 });
			writeFileSync(
				join(d, "WHOAMI.md"),
				`---\nname: ${profileName}\ndescription: Persistent identity ${profileName}\n---\n\nI am ${profileName}.\n`,
				{ mode: 0o600 },
			);
			writeFileSync(
				join(d, "mattermost.json"),
				JSON.stringify({ agentId: mmAgent, profile: "WHOAMI.md" }) + "\n",
				{ mode: 0o600 },
			);
		};
		mkProfile("aster-dir", "aster", "aster");
		mkProfile("watchdog-dir", "watchdog", "watchdog");
		mkProfile("rhea-dir", "rhea", "rhea");
	},
	script: c => {
		const asterProfile = join(c.T, "aster-dir", "WHOAMI.md");
		const watchdogProfile = join(c.T, "watchdog-dir", "WHOAMI.md");
		const rheaProfile = join(c.T, "rhea-dir", "WHOAMI.md");
		const NOT_WORKER = "You are `(aster|monitor|plain|aster-helper)`|for you \\((aster|monitor|plain|aster-helper)\\)";
		return {
			coord: {
				rules: [
					// --- Persistent worker `aster` (Gen 1 + Gen 2 continuation): handle real session_start backlog aside + verify tools ---
					{
						when: "STARTUP-BACKLOG-ASIDE-42",
						whenNot: "D22-HELPER-TASK|D22-ASTER-MM-OK|D22-GEN2-ASTER-TASK",
						times: 1,
						reply: { tools: [tool("mattermost_post", { message: "ASTER-STARTUP-ASIDE-ACK" })] },
					},
					{
						when: "Posted as aster: ASTER-STARTUP-ASIDE-ACK",
						whenAny: '"mmAgent":"aster"[\\s\\S]*FAKE-MATTERMOST-SKILL-LOADED[\\s\\S]*Posted as aster: ASTER-MM-HELLO',
						whenNot: "D22-HELPER-TASK|D22-GEN2-ASTER-TASK",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator [done] D22-ASTER-MM-OK" })] },
					},
					{
						when: "Posted as aster: ASTER-STARTUP-ASIDE-ACK",
						whenAny: "D22-ASTER-TASK",
						whenNot: "D22-HELPER-TASK|D22-GEN2-ASTER-TASK|Posted as aster: ASTER-MM-HELLO",
						times: 1,
						reply: {
							tools: [
								tool("mattermost_status", {}),
								tool("read", { path: "skill://mattermost" }),
								tool("mattermost_post", { message: "ASTER-MM-HELLO" }),
							],
						},
					},
					{
						when: "Posted as aster: ASTER-STARTUP-ASIDE-ACK",
						whenNot: "D22-ASTER-TASK|D22-HELPER-TASK|D22-GEN2-ASTER-TASK",
						times: 1,
						reply: { text: "Handled Gen 1 startup backlog aside." },
					},
					{
						when: "D22-ASTER-TASK",
						whenAny: "You are `aster`",
						whenNot: "D22-HELPER-TASK|D22-GEN2-ASTER-TASK",
						times: 1,
						reply: {
							tools: [
								tool("mattermost_status", {}),
								tool("read", { path: "skill://mattermost" }),
								tool("mattermost_post", { message: "ASTER-MM-HELLO" }),
							],
						},
					},
					{
						when: "Posted as aster: ASTER-MM-HELLO",
						whenAny: '"mmAgent":"aster"[\\s\\S]*FAKE-MATTERMOST-SKILL-LOADED',
						whenNot: "D22-HELPER-TASK|D22-GEN2-ASTER-TASK",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator [done] D22-ASTER-MM-OK" })] },
					},
					// Gen 2 clean continuation `aster` (fork: prev/aster, profile: keep)
					{
						when: "STARTUP-BACKLOG-ASIDE-42",
						whenAny: "D22-GEN2-ASTER-TASK[\\s\\S]*Posted as aster: ASTER-GEN2-MM-PING",
						whenNot: "D22-HELPER-TASK",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator [done] D22-GEN2-ASTER-MM-OK" })] },
					},
					{
						when: "STARTUP-BACKLOG-ASIDE-42",
						whenAny: "D22-GEN2-ASTER-TASK",
						whenNot: "D22-HELPER-TASK",
						times: 1,
						reply: {
							tools: [
								tool("mattermost_status", {}),
								tool("mattermost_post", { message: "ASTER-GEN2-MM-PING" }),
							],
						},
					},
					{
						when: "STARTUP-BACKLOG-ASIDE-42",
						whenAny: "D22-ASTER-MM-OK",
						whenNot: "D22-HELPER-TASK|D22-GEN2-ASTER-TASK",
						times: 1,
						reply: { text: "Handled Gen 2 startup backlog aside." },
					},
					{
						when: "D22-GEN2-ASTER-TASK",
						whenAny: "You are `aster`",
						whenNot: "D22-HELPER-TASK",
						times: 1,
						reply: {
							tools: [
								tool("mattermost_status", {}),
								tool("mattermost_post", { message: "ASTER-GEN2-MM-PING" }),
							],
						},
					},
					{
						when: "Posted as aster: ASTER-GEN2-MM-PING",
						whenAny: 'D22-GEN2-ASTER-TASK[\\s\\S]*"mmAgent":"aster"',
						whenNot: "D22-HELPER-TASK",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator [done] D22-GEN2-ASTER-MM-OK" })] },
					},
					{
						when: '"channel":"main"',
						whenAny: "You are `aster`",
						whenNot: "D22-HELPER-TASK",
						reply: { text: "Aster standing by." },
					},
					// --- Persistent monitor `watchdog`: verify mattermost_status ---
					{
						when: "D22-MON-TASK",
						whenAny: "You are `monitor`",
						times: 1,
						reply: { tools: [tool("mattermost_status", {})] },
					},
					{
						when: '"mmAgent":"watchdog"',
						whenAny: "You are `monitor`",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator [done] D22-MON-MM-OK" })] },
					},
					{
						when: '"channel":"main"',
						whenAny: "You are `monitor`",
						reply: { text: "Watchdog standing by." },
					},
					// --- Plain worker `plain`: initially NO Mattermost, then gets Rhea profile in-place ---
					{
						when: "D22-PLAIN-INIT-TASK",
						whenAny: "You are `plain`",
						whenNot: "D22-PLAIN-AFTER-ATTACH",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator [done] D22-PLAIN-INIT-OK" })] },
					},
					{
						when: "D22-PLAIN-AFTER-ATTACH",
						whenAny: "You are `plain`",
						times: 1,
						reply: { tools: [tool("mattermost_status", {})] },
					},
					{
						when: '"mmAgent":"rhea"',
						whenAny: "You are `plain`",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator [done] D22-RHEA-MM-OK" })] },
					},
					{
						when: '"channel":"main"',
						whenAny: "You are `plain`",
						reply: { text: "Plain/Rhea standing by." },
					},
					// --- Temporary helper forked from `aster` (NO profile): MUST NOT run omp-mattermost ---
					{
						when: "You are `aster-helper`",
						whenAny: "D22-HELPER-TASK",
						times: 1,
						reply: { tools: [tool("mattermost_status", {})] },
					},
					{
						when: "is not available in forked swarm worker",
						whenAny: "D22-HELPER-TASK",
						times: 1,
						reply: { tools: [tool("post_message", { text: "@coordinator [done] D22-HELPER-REFUSED-OK" })] },
					},
					{
						when: '"channel":"main"',
						whenAny: "D22-HELPER-TASK",
						reply: { text: "Helper standing by." },
					},
					// --- Monitor stays quiet on unaddressed board chatter ---
					{
						when: "for you \\(monitor\\)",
						reply: { text: "Monitor staying quiet." },
					},
					// --- Coordinator flow ---
					{
						when: '^tool: \\{"completion":"accepted"',
						whenAny: '"generation":2',
						whenNot: NOT_WORKER,
						reply: { text: "D22 complete." },
					},
					{
						when: "D22-GEN2-ASTER-MM-OK",
						whenNot: NOT_WORKER,
						times: 1,
						reply: finish("d22 gen2 continuation mattermost verified"),
					},
					{
						when: '^tool: \\{"generation":2',
						whenNot: NOT_WORKER,
						times: 1,
						reply: {
							tools: [
								tool("swarm", {
									action: "add",
									name: "aster",
									fork: "prev/aster",
									profile: "keep",
									brief: "D22-GEN2-ASTER-TASK: verify mattermost_status survives clean cross-gen continuation.",
								}),
							],
						},
					},
					{
						when: '^tool: \\{"completion":"accepted"',
						whenNot: NOT_WORKER,
						times: 1,
						reply: { tools: [tool("swarm", { action: "new", title: "D22 Gen 2" })] },
					},
					{
						when: "D22-RHEA-MM-OK",
						whenAny: "D22-HELPER-REFUSED-OK",
						whenNot: NOT_WORKER,
						times: 1,
						reply: finish("d22 gen1 mattermost forwarding verified"),
					},
					{
						when: "D22-HELPER-REFUSED-OK",
						whenAny: "D22-RHEA-MM-OK",
						whenNot: NOT_WORKER,
						times: 1,
						reply: finish("d22 gen1 mattermost forwarding verified"),
					},
					{
						when: '^tool: \\{"member":"plain","profile_name":"rhea"',
						whenNot: NOT_WORKER,
						times: 1,
						reply: {
							tools: [
								tool("post_message", { text: "@plain D22-PLAIN-AFTER-ATTACH: check mattermost_status now." }),
							],
						},
					},
					{
						when: "plain is working; attach the profile when it is waiting",
						whenNot: NOT_WORKER,
						reply: {
							tools: [tool("swarm", { action: "profile", name: "plain", profile: rheaProfile })],
						},
					},
					{
						when: "D22-PLAIN-INIT-OK",
						whenAny: "D22-ASTER-MM-OK[\\s\\S]*D22-MON-MM-OK|D22-MON-MM-OK[\\s\\S]*D22-ASTER-MM-OK",
						whenNot: NOT_WORKER,
						times: 1,
						reply: {
							tools: [
								tool("swarm", {
									action: "add",
									name: "aster-helper",
									fork: "aster",
									autobio: true,
									brief: "D22-HELPER-TASK: attempt mattermost_status to prove stub refusal.",
								}),
								tool("swarm", { action: "profile", name: "plain", profile: rheaProfile }),
							],
						},
					},
					{
						when: "D22-ASTER-MM-OK",
						whenAny: "D22-PLAIN-INIT-OK[\\s\\S]*D22-MON-MM-OK|D22-MON-MM-OK[\\s\\S]*D22-PLAIN-INIT-OK",
						whenNot: NOT_WORKER,
						times: 1,
						reply: {
							tools: [
								tool("swarm", {
									action: "add",
									name: "aster-helper",
									fork: "aster",
									autobio: true,
									brief: "D22-HELPER-TASK: attempt mattermost_status to prove stub refusal.",
								}),
								tool("swarm", { action: "profile", name: "plain", profile: rheaProfile }),
							],
						},
					},
					{
						when: "D22-MON-MM-OK",
						whenAny: "D22-PLAIN-INIT-OK[\\s\\S]*D22-ASTER-MM-OK|D22-ASTER-MM-OK[\\s\\S]*D22-PLAIN-INIT-OK",
						whenNot: NOT_WORKER,
						times: 1,
						reply: {
							tools: [
								tool("swarm", {
									action: "add",
									name: "aster-helper",
									fork: "aster",
									autobio: true,
									brief: "D22-HELPER-TASK: attempt mattermost_status to prove stub refusal.",
								}),
								tool("swarm", { action: "profile", name: "plain", profile: rheaProfile }),
							],
						},
					},
					{
						when: REFUSED,
						whenNot: NOT_WORKER,
						reply: { text: "WAITING" },
					},
					{
						when: '^tool:.*"autobio_active":true',
						whenNot: NOT_WORKER,
						times: 1,
						reply: {
							tools: [
								tool("swarm", {
									action: "add",
									name: "aster",
									profile: asterProfile,
									brief: "D22-ASTER-TASK: verify mattermost_status, skill://mattermost, and mattermost_post.",
								}),
								tool("swarm", {
									action: "add",
									role: "monitor",
									profile: watchdogProfile,
									brief: "D22-MON-TASK: verify mattermost_status as persistent monitor.",
								}),
								tool("swarm", {
									action: "add",
									name: "plain",
									brief: "D22-PLAIN-INIT-TASK: confirm no Mattermost before attach.",
								}),
							],
						},
					},
					rest,
				],
				default: { tools: [tool("swarm", { action: "status" })] },
			},
		};
	},
	runs: [
		{
			prompt: "verify omp-mattermost forwarding to writable external-profile swarm members",
			pluginArgs: ["--no-extensions", "-e", REPO, "-e", FAKE_AUTOBIO, "-e", FAKE_MATTERMOST],
			env: c => ({
				FAKE_AUTOBIO_MAIN_PROFILE: join(c.T, "main-whoami.md"),
				FAKE_MATTERMOST_LOG: join(c.T, "mm-events.jsonl"),
				FAKE_MATTERMOST_STARTUP_ASIDE_AGENT: "aster",
			}),
		},
	],
	check: (c, k) => {
		const b = board(c).map(p => p.text).join("\n");
		k.ok(b.includes("D22-ASTER-MM-OK"), "persistent worker aster got mattermost_status, skill://mattermost, and mattermost_post");
		k.ok(b.includes("D22-MON-MM-OK"), "persistent monitor watchdog got mattermost_status");
		k.ok(b.includes("D22-PLAIN-INIT-OK"), "plain worker completed initial turn");
		k.ok(b.includes("D22-RHEA-MM-OK"), "plain worker gained omp-mattermost after in-place swarm{action:profile}");
		k.ok(b.includes("D22-HELPER-REFUSED-OK"), "forked temporary helper hit refusal stub instead of real omp-mattermost");

		const m = metrics(c);
		k.eq(m?.outcome?.value, "complete", "D22 finished cleanly");

		const logFile = join(c.T, "mm-events.jsonl");
		k.ok(existsSync(logFile), "fake-mattermost event log exists");
		const events = readFileSync(logFile, "utf8")
			.split("\n")
			.filter(Boolean)
			.map(l => JSON.parse(l) as Record<string, unknown>);

		const boundAgents = new Set(events.filter(e => e.event === "identity" && e.bound === true).map(e => String(e.mmAgent)));
		k.ok(boundAgents.has("aster"), "aster bound in fake-mattermost");
		k.ok(boundAgents.has("watchdog"), "watchdog bound in fake-mattermost");
		k.ok(boundAgents.has("rhea"), "rhea bound in fake-mattermost after in-place profile attach");

		// Temporary forked helper MUST have zero events in fake-mattermost (extension never forwarded to it!).
		const helperEvents = events.filter(e => String(e.agentId ?? "").includes("aster-helper"));
		k.eq(helperEvents.length, 0, "forked helper never loaded omp-mattermost");

		// Plain worker's pre-attach request MUST have zero mattermost_* tools advertised on wire!
		const reqs = requests(c, "coord");
		const plainInitReq = reqs.find(r => r.last.includes("D22-PLAIN-INIT-TASK"));
		k.ok(!!plainInitReq, "recorded plain worker initial request");
		k.ok(
			!(plainInitReq?.tools ?? []).some(t => t.startsWith("mattermost_")),
			"plain worker had zero mattermost_* tools before profile attach",
		);

		// Forked temporary helper MUST preserve byte-identical Option A prefix digests with aster
		// while refusing mattermost_* tool calls via refusal stubs (zero fake-mattermost load!).
		const asterReq = reqs.find(r => r.last.includes("You are `aster`") && r.last.includes("D22-ASTER-TASK"));
		const helperReq = reqs.find(r => r.last.includes("You are `aster-helper`"));
		k.ok(!!asterReq && !!helperReq, "recorded both aster and aster-helper requests");
		k.eq(helperReq?.systemDigest, asterReq?.systemDigest, "aster-helper preserved byte-identical systemDigest with aster");
		k.eq(helperReq?.toolsDigest, asterReq?.toolsDigest, "aster-helper preserved byte-identical toolsDigest (stubbed mattermost_*) with aster");

		// Startup aside fired inside session_start for aster AND did not strand brief delivery.
		const startupAsides = events.filter(e => e.event === "startup_aside" && e.mmAgent === "aster");
		k.ok(startupAsides.length >= 2, "startup aside fired in both Gen 1 and Gen 2 aster");

		// Gen 2 clean continuation (fork: prev/aster, profile: keep) also inherited omp-mattermost!
		const gen2Dir = join(c.swarm, "swarms", "2");
		k.ok(existsSync(gen2Dir), "Gen 2 directory exists");
		const board2 = readFileSync(join(gen2Dir, "board.jsonl"), "utf8");
		k.ok(board2.includes("D22-GEN2-ASTER-MM-OK"), "Gen 2 clean continuation aster verified mattermost_status");
		const gen2Metrics = readJson<{ outcome?: { value?: string } }>(join(gen2Dir, "metrics.json"));
		k.eq(gen2Metrics?.outcome?.value, "complete", "Gen 2 completed cleanly");

		// Post events recorded ONLY for aster, proving startup aside, Gen 1 brief, AND Gen 2 continuation.
		const posts = events.filter(e => e.event === "post");
		k.ok(posts.length >= 3 && posts.every(p => p.mmAgent === "aster"), "Mattermost posts sent only by aster");
		k.ok(posts.some(p => p.message === "ASTER-STARTUP-ASIDE-ACK"), "aster handled Gen 1 session_start backlog aside");
		k.ok(posts.some(p => p.message === "ASTER-MM-HELLO"), "aster completed Gen 1 mattermost_status + skill + mattermost_post");
		k.ok(posts.some(p => p.message === "ASTER-GEN2-MM-PING"), "aster verified mattermost_status + mattermost_post in Gen 2 continuation");
	},
};

export const DETERMINISTIC: Scenario[] = [D0a, D0b, D0c, D1, D2, D3, D4, D5, D6, D7, D8, D9, D10, D11, D12, D13, D14, D15, D16, D17, D18, D19, D20, D21, D22];
