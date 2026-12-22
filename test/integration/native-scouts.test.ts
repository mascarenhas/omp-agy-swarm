import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RosterFile } from "../../src/board/types.ts";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { type Ctx, readJson } from "../e2e/check.ts";
import { MockLlm, type Script } from "../e2e/mock-llm/server.ts";
import { REPO, runOmp, tool } from "../e2e/scenario.ts";
import { paddedAdd } from "../fixtures/zero-filled.ts";
import { until } from "../helpers/harness.ts";
import { isolatedDaemonEnv, shutdownIsolatedDaemon } from "../helpers/daemon.ts";

const finish = tool("swarm", { action: "finish", summary: "Scout evidence verified." });
const probe = (action: string) => tool("scouts_probe", { action });
const add = (name: string, brief: string) => tool("swarm", { action: "add", name, brief, model: "mock/worker-a" });
type TaskItem = { name: string; task: string; agent: string; solutionSpace: string };
const scout = (name: string, task: string, agent = "scout"): TaskItem => ({ name, task, agent, solutionSpace: "Report the requested marker only." });
const batch = (...tasks: TaskItem[]) => tool("task", { context: "Independent read-only investigations.", tasks });
const readRows = (log: string): Record<string, unknown>[] => existsSync(log)
	? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];

function readEntries(file: string): SessionEntry[] {
	return readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line) as SessionEntry);
}

function modelBills(entries: readonly SessionEntry[]) {
	return entries.flatMap(entry => {
		if (entry.type === "model_usage" && entry.purpose !== "discarded-turn") return [{ purpose: entry.purpose, usage: entry.usage }];
		return entry.type === "message" && entry.message.role === "assistant" ? [{ purpose: "assistant", usage: entry.message.usage }] : [];
	});
}

function directLedger(file: string) {
	return modelBills(readEntries(file)).map(bill => bill.usage);
}

async function compiled(script: Script, options: {
	config: string;
	ceiling?: string;
	prep?: (c: Ctx) => void;
	held?: { resolve(): void };
	releaseAt?: string;
	earlyBill?: boolean;
	exitCode?: number;
	captureWorkerLedger?: boolean;
	highCostModel?: boolean;
	mockPersistent?: boolean;
	wideFanout?: boolean;
	captureMainLedger?: boolean;
}) {
	const root = mkdtempSync(join(tmpdir(), "omp-native-scouts-"));
	const daemonDir = join(root, "daemon");
	const log = join(root, "scouts.log");
	const requestMark = join(root, "scout-requested");
	const mock = new MockLlm(script);
	const c: Ctx = { id: "scouts", T: root, repo: join(root, "work"), swarm: join(root, "swarm"), agent: join(root, "agent"), sessions: join(root, "sessions"), mock, runs: [] };
	try {
		const home = join(root, "home");
		for (const dir of [c.repo, c.agent, home]) mkdirSync(dir);
		writeFileSync(join(c.agent, "config.yml"), options.config);
		options.prep?.(c);
		mock.start();
		const run = runOmp(c, {
			prompt: "start-native-scouts",
			pluginArgs: ["--no-extensions", "-e", join(REPO, "test/fixtures/scouts-probe.ts"), "-e", REPO],
			args: ["--max-time", options.wideFanout ? "80" : "23", "--approval-mode", "yolo"],
			env: {
				SWARM_SCOUT_LOG: log, HOME: home, PI_CONFIG_DIR: ".omp", OMP_PROFILE: "", PI_PROFILE: "",
				OMP_SWARM_MAX_COST_USD: options.ceiling, OMP_SWARM_WORKER_TOOLS: undefined,
				SWARM_SCOUT_EARLY_BILL: options.earlyBill ? "1" : undefined,
				SWARM_SCOUT_HIGH_COST: options.highCostModel ? "1" : undefined,
				SWARM_MOCK_PERSISTENT: options.mockPersistent ? "1" : undefined,
				SWARM_SCOUT_REQUEST_MARK: requestMark,
				XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
				XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"),
				...isolatedDaemonEnv(daemonDir),
			},
		}, false);
		let barrierError: unknown;
		if (options.held) {
			try {
				let requested = false;
				await until(() => {
					if (!requested && mock.log.some(r => r.model === "worker-b" && r.rule === 0)) {
						requested = true;
						writeFileSync(requestMark, "");
					}
					return readRows(log).some(r => r.stage === (options.releaseAt ?? "held"));
				}, options.wideFanout ? 45_000 : 10_000, "compiled scout barrier");
			}
			catch (error) { barrierError = error; }
			finally { options.held.resolve(); }
		}
		const result = await run;
		const rows = readRows(log);
		const requests = mock.requests();
		const diagnostic = JSON.stringify({ result, rows, requests: requests.map(r => [r.model, r.rule, r.last]) });
		expect(barrierError, diagnostic).toBeUndefined();
		expect(result.code, diagnostic).toBe(options.exitCode ?? 0);
		const roster = readJson<RosterFile>(join(c.swarm, "members.json"));
		const file = roster?.members.worker?.session_file;
		const workerLedger = options.captureWorkerLedger && file ? directLedger(join(c.swarm, "sessions", file)) : [];
		const mainLedger = options.captureMainLedger
			? readdirSync(c.sessions).filter(name => name.endsWith(".jsonl")).flatMap(name => modelBills(readEntries(join(c.sessions, name))))
			: [];
		return { ...result, rows, requests, diagnostic, roster, workerLedger, mainLedger,
			metrics: readJson<{ spend: { cost: number; unknown?: string }; outcome: { value: string } }>(join(c.swarm, "metrics.json")),
			config: readFileSync(join(c.agent, "config.yml"), "utf8") };
	} finally {
		options.held?.resolve();
		mock.stop();
		await shutdownIsolatedDaemon(daemonDir);
		rmSync(root, { recursive: true, force: true });
	}
}

const concurrentConfig = `task:
  batch: true
  maxConcurrency: 2
  agentModelOverrides:
    scout: [mock/worker-b:low, mock/plain]
    task: mock/plain
modelRoles:
  smol: mock/plain
  judge: mock/plain
eval:
  autoProvision: false
`;
const threadedConfig = concurrentConfig.replace("  maxConcurrency: 2\n", "  maxConcurrency: 10\n  workerThreads: 1\n") + "async:\n  maxJobs: 16\n";

for (const selector of ["operator", "smol", "smol-unsuffixed", "operator-cap", "model-only", "shadow-level", "shadow-default", "shadow-model-only"] as const) {
	test(`compiled worker scout applies effort precedence for ${selector} model selection`, async () => {
		const shadow = selector.startsWith("shadow-");
		const modelOnly = selector.endsWith("model-only");
		const operatorCap = selector === "operator-cap";
		const testPins = selector === "smol" || operatorCap;
		const model = selector === "operator" ? "scout-luna" : modelOnly ? "worker-limited" : "scout-haiku";
		const expected = selector === "smol" ? "medium" : selector === "shadow-level" || selector === "shadow-model-only" ? "low" : "high";
		const assignments = [
			scout("DefaultEffort", "NATIVE-SCOUT-DEFAULT-EFFORT"),
			{ ...scout("CoarseHi", "NATIVE-SCOUT-COARSE-HI"), effort: "hi" },
			...(testPins ? [
				{ ...scout("LowPin", "NATIVE-SCOUT-LOW-PIN"), model: "mock/scout-luna:low" },
				{ ...scout("MaxPin", "NATIVE-SCOUT-MAX-PIN"), model: "mock/scout-luna:max" },
			] : []),
		];
		const { diagnostic, requests, rows, metrics } = await compiled({
			coord: { rules: [
				{ when: "^user:.*start-native-scouts$", reply: { tools: [modelOnly
					? tool("swarm", { action: "scout", model: `mock/${model}` })
					: add("worker", "Check scout effort.")] } },
				{ when: '"scout_default_effort":"high".*"scope":"newly added or revived workers"', reply: { tools: [add("worker", "Check scout effort.")] } },
				{ when: "SCOUT-EFFORT-DONE", reply: { tools: [probe("settled")] } },
				{ when: "^tool: SCOUTS-PROBE-settled$", reply: { tools: [finish] } },
				{ when: '"completion":"accepted"', reply: { text: "Verified scout effort." } },
				{ when: "The work that blocked finish is over", reply: { tools: [finish] } },
				{ when: "^tool:", reply: { text: "Waiting." } },
			] },
			"worker-a": { rules: [
				{ when: "You are `worker`", reply: { tools: [batch(...assignments)] } },
				...(testPins ? [{
					whenAny: "(?=.*LOW-PIN-RESULT)(?=.*MAX-PIN-RESULT)", times: 1,
					reply: { tools: [tool("eval", { language: "js", title: "Check native eval model pin",
						code: 'const handle = await agent("NATIVE-SCOUT-EVAL-PIN", { agent: "scout", label: "EvalPin", model: "mock/scout-luna:xhigh", schema: null }); console.log(await handle.wait());' })] },
				}] : []),
				{ whenAny: testPins ? "(?=.*DEFAULT-EFFORT-RESULT)(?=.*COARSE-HI-RESULT)(?=.*EVAL-PIN-RESULT)"
					: "(?=.*DEFAULT-EFFORT-RESULT)(?=.*COARSE-HI-RESULT)", times: 1,
					reply: { tools: [tool("post_message", { text: "@coordinator SCOUT-EFFORT-DONE" })] } },
			], default: { text: "Waiting for scout results." } },
			[model]: { rules: [
				{ when: "NATIVE-SCOUT-DEFAULT-EFFORT", reply: { text: "DEFAULT-EFFORT-RESULT" } },
				{ when: "NATIVE-SCOUT-COARSE-HI", reply: { text: "COARSE-HI-RESULT" } },
			] },
			...(testPins ? { "scout-luna": { rules: [
				{ when: "NATIVE-SCOUT-LOW-PIN", reply: { text: "LOW-PIN-RESULT" } },
				{ when: "NATIVE-SCOUT-MAX-PIN", reply: { text: "MAX-PIN-RESULT" } },
				{ when: "NATIVE-SCOUT-EVAL-PIN", reply: { text: "EVAL-PIN-RESULT" } },
			] } } : {}),
		}, {
			config: `defaultThinkingLevel: xhigh
task:
  batch: true
  enableEffort: true
  perCallModel: "on"
${operatorCap ? "  maxEffort: medium\n" : ""}${selector === "operator" ? "  agentModelOverrides:\n    scout: mock/scout-luna\n" : ""}modelRoles:
  smol: mock/scout-haiku${selector === "smol" ? ":medium" : operatorCap ? ":high" : ""}
  slow: mock/scout-luna
  tiny: mock/plain
`,
			prep: shadow ? c => {
				const agents = join(c.repo, ".omp", "agents");
				mkdirSync(agents, { recursive: true });
				const thinking = expected === "low" ? "thinking-level: low\n" : "";
				writeFileSync(join(agents, "scout.md"), `---\nname: scout\ndescription: Local scout profile\nmodel: mock/scout-haiku\ntools: read\n${thinking}---\nAnswer briefly.\n`);
			} : undefined,
		});
		const served = requests.filter(request => request.last.includes("NATIVE-SCOUT-") && request.rule >= 0);
		for (const marker of ["DEFAULT-EFFORT", "COARSE-HI"])
			expect(served.find(request => request.last.includes(marker)), diagnostic).toMatchObject({ model, reasoning_effort: expected });
		if (testPins) {
			const ceiling = operatorCap ? "medium" : "high";
			for (const [marker, effort] of [["LOW-PIN", "low"], ["MAX-PIN", ceiling], ["EVAL-PIN", ceiling]] as const)
				expect(served.find(request => request.last.includes(marker)), diagnostic).toMatchObject({ model: "scout-luna", reasoning_effort: effort });
		}
		expect(rows.find(row => row.stage === "settled"), diagnostic).toMatchObject({ mainTaskEffort: true, workerTaskEffort: false });
		expect(metrics?.outcome.value, diagnostic).toBe("complete");
	}, 60_000);
}

test("compiled worker scout effort off refuses native per-call model pins", async () => {
	const { diagnostic, requests, rows, metrics } = await compiled({
		coord: { rules: [
			{ when: "^user:.*start-native-scouts$", reply: { tools: [tool("swarm", { action: "scout", effort: "off" })] } },
			{ when: '"scout":\\{"effort":"off"\\}', reply: { tools: [add("worker", "Check disabled scout effort.")] } },
			{ when: "SCOUT-OFF-DONE", reply: { tools: [probe("settled")] } },
			{ when: "^tool: SCOUTS-PROBE-settled$", reply: { tools: [finish] } },
			{ when: '"completion":"accepted"', reply: { text: "Verified scout effort off." } },
			{ when: "The work that blocked finish is over", reply: { tools: [finish] } },
			{ when: "^tool:", reply: { text: "Waiting." } },
		] },
		"worker-a": { rules: [
			{ when: "You are `worker`", reply: { tools: [tool("eval", { language: "js", title: "Try a pinned scout with effort off",
				code: 'try { await agent("OFF-PIN-FORBIDDEN", { agent: "scout", model: "mock/scout-haiku:max" }); } catch (error) { console.log(String(error)); }' })] } },
			{ when: "Per-call model is disabled", times: 1, reply: { tools: [batch(scout("Off", "SCOUT-OFF-REQUEST"))] } },
			{ when: "SCOUT-OFF-RESULT", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator SCOUT-OFF-DONE" })] } },
		], default: { text: "Awaiting scout results." } },
		"scout-haiku": { rules: [{ when: "SCOUT-OFF-REQUEST", reply: { text: "SCOUT-OFF-RESULT" } }] },
	}, { config: 'task:\n  batch: true\n  perCallModel: "on"\nmodelRoles:\n  smol: mock/scout-haiku:high\n  tiny: mock/plain\neval:\n  autoProvision: false\n' });
	expect(requests.some(request => request.model === "scout-haiku" && request.last.includes("OFF-PIN-FORBIDDEN")), diagnostic).toBe(false);
	expect(rows.find(row => row.stage === "settled"), diagnostic)
		.toMatchObject({ childMetrics: [{ model: "mock/scout-haiku:off" }] });
	expect(metrics?.outcome.value, diagnostic).toBe("complete");
}, 60_000);

test("compiled worker batches native scouts, wakes from its own results, and bills direct and child requests once", async () => {
	const held = Promise.withResolvers<void>();
	const refused = `
for (const profile of ["task", "extra"]) {
  try { await agent("REFUSED-EVAL-SCOUT", { agent: profile, label: "blocked" }); }
  catch (err) { console.log(String(err)); }
}
try { await workpool("extra", { name: "blocked-pool" }); }
catch (err) { console.log(String(err)); }
const completed = await completion("EVAL-AUX-SCOUT-BILL", { model: "smol" });
console.log(await completed.wait());
const judgement = await judge("EVAL-JUDGE-SCOUT-BILL", { ok: { type: "bool", instructions: "Is the marker present?" } });
console.log("JUDGE-AUX-RESULT", judgement.ok.bool);
`;
	const { diagnostic, rows, requests, roster, metrics } = await compiled({
		coord: { rules: [
			{ when: "^user:.*start-native-scouts$", reply: { tools: [add("worker", "Run the scout batch.")] } },
			{ when: '"added"', reply: { tools: [probe("held")] } },
			{ when: "SCOUT-BATCH-DONE", whenNot: "SCOUTS-PROBE-settled|Cannot finish", times: 1, reply: { tools: [probe("settled")] } },
			{ when: "SCOUTS-PROBE-settled", reply: { tools: [tool("swarm", { action: "kill", name: "worker" })] } },
			{ when: '"killed":\\["worker"\\]', reply: { tools: [probe("retired")] } },
			{ when: "SCOUTS-PROBE-retired", reply: { tools: [finish] } },
			{ when: '"completion":"accepted"', reply: { text: "FINISHED-SCOUTS" } },
			{ when: "The work that blocked finish is over", reply: { tools: [finish] } },
			{ when: "^tool:", reply: { text: "Waiting." } },
		] },
		"worker-a": { rules: [
			{ when: "You are `worker`", reply: { tools: [batch(scout("block-task", "REFUSED-NATIVE-SCOUT", "task"))] } },
			{ when: "Cannot spawn 'task'", whenNot: "Cannot spawn 'extra'", times: 1, reply: { tools: [batch(scout("block-extra", "REFUSED-NATIVE-SCOUT", "extra"))] } },
			{ when: "Cannot spawn 'extra'", whenNot: "EVAL-AUX-RESULT", times: 1, reply: { tools: [tool("eval", { language: "js", title: "Check scout policy and completion bill", code: refused })] } },
			{ when: "EVAL-AUX-RESULT", times: 1, reply: { tools: [batch(scout("Alpha", "SCOUT-ALPHA"), scout("Beta", "SCOUT-BETA"), scout("Gamma", "SCOUT-GAMMA"))] } },
			{ when: "RESULT-GAMMA", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator SCOUT-BATCH-DONE" })] } },
		], default: { text: "Waiting for native results." } },
		"worker-b": { rules: [
			{ when: "SCOUT-ALPHA", reply: { text: "RESULT-ALPHA", wait: held.promise } },
			{ when: "SCOUT-BETA", reply: { text: "RESULT-BETA", wait: held.promise } },
			{ when: "SCOUT-GAMMA", reply: { text: "RESULT-GAMMA" } },
		] },
		plain: { rules: [
			{ when: "EVAL-AUX-SCOUT-BILL", reply: { text: "EVAL-AUX-RESULT" } },
			{ when: "EVAL-JUDGE-SCOUT-BILL", reply: { text: "yes" } },
		] },
	}, {
		config: concurrentConfig, held, ceiling: "1", earlyBill: true,
		wideFanout: true,
		prep: c => {
			mkdirSync(join(c.repo, ".omp", "agents"), { recursive: true });
			writeFileSync(join(c.repo, ".omp", "agents", "extra.md"), "---\nname: extra\ndescription: A valid non-scout project profile\nmodel: mock/plain\n---\nExtra project profile.\n");
		},
	});
	const paused = rows.find(r => r.stage === "held");
	expect(paused, diagnostic).toMatchObject({ workerId: "swarm~worker", children: ["swarm~worker.Alpha", "swarm~worker.Beta"] });
	expect(paused?.jobs, diagnostic).toEqual([false, false, true].map(queued => ({ ownerId: "swarm~worker", status: "running", queued })));
	const regs = rows.filter(r => r.stage === "registered");
	expect(regs.map(r => [r.id, r.parentId]), diagnostic).toEqual(["Alpha", "Beta", "Gamma"].map(n => [`swarm~worker.${n}`, "swarm~worker"]));
	expect(rows.findIndex(r => r.id === "swarm~worker.Gamma" && r.stage === "registered"), diagnostic)
		.toBeGreaterThan(rows.findIndex(r => r.stage === "status_changed" && r.status === "idle"));
	expect(rows.some(r => r.stage === "worker-result" && JSON.stringify(r.content).includes("RESULT-GAMMA")), diagnostic).toBe(true);
	const last = rows.find(r => r.stage === "settled") as { directCost: number; requests: { purpose: string; tokens: number; cost: number }[]; jobs: string[]; childMetrics: { parentId: string; model: string; status: string; metrics: { cost: number; requests: number } }[] } | undefined;
	const child = rows.filter(r => r.stage === "scout-bill");
	expect(child, diagnostic).toHaveLength(3);
	expect(last?.requests.filter(r => r.purpose === "completion"), diagnostic).toHaveLength(1);
	expect(last?.jobs, diagnostic).toEqual(["completed", "completed", "completed"]);
	expect(last?.childMetrics.map(r => [r.parentId, r.status, r.metrics.requests]), diagnostic).toEqual(Array(3).fill(["swarm~worker", "completed", 1]));
	const rawChildPrice = child.reduce((sum, row) => sum + Number(row.price), 0);
	expect(last?.childMetrics.reduce((sum, row) => sum + row.metrics.cost, 0), diagnostic).toBeCloseTo(rawChildPrice, 10);
	const early = rows.filter(r => r.stage === "early-bill");
	expect(early, diagnostic).toHaveLength(3);
	const earlyPrice = early.reduce((sum, row) => sum + Number(row.price), 0);
	const earlyTokens = early.reduce((sum, row) => sum + Number(row.tokens), 0);
	expect(roster?.members.worker?.stats?.cost, diagnostic).toBeCloseTo(last?.directCost ?? 0, 10);
	expect(roster?.members.worker?.stats?.scout_cost, diagnostic).toBeCloseTo(rawChildPrice + earlyPrice, 10);
	expect(roster?.members.worker?.stats?.tokens, diagnostic)
		.toBe(last?.requests.reduce((sum, request) => sum + request.tokens, 0) ?? 0);
	expect(roster?.members.worker?.stats?.scout_tokens, diagnostic)
		.toBe(child.reduce((sum, row) => sum + Number(row.tokens), 0) + earlyTokens);
	expect(requests.filter(r => r.model === "worker-b" && r.rule >= 0).map(r => r.reasoning_effort), diagnostic).toEqual(["low", "low", "low"]);
	expect(requests.some(r => /REFUSED-(NATIVE|EVAL)-SCOUT/.test(r.last) && r.roles.at(-1) === "user"), diagnostic).toBe(false);
	expect(requests.some(r => /Cannot spawn 'task'.*Cannot spawn 'extra'/s.test(r.last) && r.last.includes("EVAL-AUX-RESULT")), diagnostic).toBe(true);
	expect(requests.some(r => r.last.includes("JUDGE-AUX-RESULT 1")), diagnostic).toBe(true);
	expect(rows.find(r => r.stage === "retired"), diagnostic).toMatchObject({ remainingRefs: [] });
	expect(metrics?.spend.unknown, diagnostic).toBeUndefined();
	expect(metrics?.outcome.value, diagnostic).toBe("complete");
}, 60_000);

test("compiled scout billing follows exact nested parents, deduplicates old generations and fails closed", async () => {
	const { diagnostic, metrics, roster, rows, stdout, requests } = await compiled({
		coord: { rules: [
			{ when: "^user:.*start-native-scouts$", reply: { tools: [add("worker", "Stand by.")] } },
			{ when: '"added"', reply: { tools: [probe("settled")] } },
			{ when: "SCOUTS-PROBE-settled", reply: { tools: [probe("inject")] } },
			{ when: "SCOUTS-PROBE-inject", reply: { tools: [probe("denied")] } },
			{ when: "SCOUTS-PROBE-denied", reply: { tools: [add("denied", "This must not start.")] } },
		] },
		"worker-a": { rules: [{ when: "You are `worker`", reply: { tools: [tool("post_message", { text: "Standing by." })] } }] },
	}, { config: concurrentConfig, ceiling: "1" });
	const before = rows.find(r => r.stage === "settled");
	expect(rows.find(r => r.stage === "injected"), diagnostic).toMatchObject({ workerId: "swarm~worker" });
	expect(roster?.members.worker?.stats?.cost, diagnostic).toBeCloseTo(Number(before?.directCost), 10);
	expect(roster?.members.worker?.stats?.scout_cost, diagnostic).toBeCloseTo(0.005, 10);
	expect(roster?.members.denied, diagnostic).toBeUndefined();
	expect(metrics?.outcome.value, diagnostic).toBe("incomplete");
	expect(metrics?.spend.unknown, diagnostic).toMatch(/worker.*mock\/synthetic.*4 tokens without a price/);
	expect(rows.find(row => row.stage === "denied"), diagnostic).toMatchObject({
		message: expect.stringMatching(/Cannot spawn 'scout'/), eval: expect.stringContaining("unknown spend"),
	});
	expect(requests.some(r => r.last.includes("CAP-REFUSED-EVAL")), diagnostic).toBe(false);
	expect(stdout, diagnostic).not.toContain("This must not start");
}, 60_000);

test("compiled scoped scout overrides preserve native profile discovery, settings snapshots, and non-spawning roles", async () => {
	const { diagnostic, rows, requests, config, roster, stdout, mainLedger } = await compiled({
		coord: { rules: [
			{ when: "^user:.*start-native-scouts$", reply: { tools: [tool("swarm", { ...paddedAdd, action: "scout", model: "mock/worker-b:low" })] } },
			{ when: '"scout":\\{"model":"mock/worker-b","effort":"low"', reply: { tools: [probe("main-bill-start")] } },
			{ when: "^tool: SCOUTS-PROBE-main-bill-start$", reply: { tools: [add("worker", "Wait for the existing-worker assignment.")] } },
			{ when: '"added":\\[\\{"name":"worker"', reply: { tools: [tool("swarm", { action: "scout", effort: "high" })] } },
			{ when: '"scout":\\{"effort":"high"', reply: { tools: [add("fresh", "Run a new-worker scout."),
				tool("swarm", { action: "add", role: "narrator", model: "mock/worker-a" }), tool("swarm", { action: "add", role: "monitor", model: "mock/worker-a" })] } },
			{ when: '"added"', whenAny: '"effort":"high"', times: 1, reply: { tools: [tool("post_message", { text: "@worker Run the old-worker scout OLD-REQUEST." }), probe("settings")] } },
			{ when: "SCOUTS-PROBE-settings", reply: { tools: [tool("eval", { language: "js", title: "Measure a coordinator completion",
				code: 'const response = await completion("MAIN-AUX-REQUEST", { model: "smol" }); console.log(await response.wait());' })] } },
			{ when: "MAIN-AUX-REPLY", reply: { tools: [batch(scout("MainScout", "COORD-SCOUT"), scout("Other", "COORD-OTHER", "extra"))] } },
			{ when: "PROJECT-OLD|PROJECT-NEW|PROJECT-MAIN", whenAny: "(?=.*PROJECT-OLD)(?=.*PROJECT-NEW)(?=.*PROJECT-MAIN)", times: 1, reply: { tools: [probe("park")] } },
			{ when: "SCOUTS-PROBE-park", reply: { tools: [tool("swarm", { action: "revive", name: "worker" })] } },
			{ when: '"reviving":\\["worker"\\]', reply: { tools: [tool("post_message", { text: "@worker Run the revived scout REVIVED-REQUEST." })] } },
			{ when: "PROJECT-REVIVED", whenNot: "Cannot finish", reply: { tools: [finish] } },
			{ when: '"completion":"accepted"', reply: { text: "ROUTING-FINISHED" } },
			{ when: "The work that blocked finish is over", reply: { tools: [finish] } },
			{ when: "^tool:|^user:", reply: { text: "Waiting." } },
		] },
		"worker-a": { rules: [
			{ when: "You are `fresh`", reply: { tools: [batch(scout("New", "NEW-SCOUT"))] } },
			{ when: "OLD-REQUEST", reply: { tools: [batch(scout("Old", "OLD-SCOUT"))] } },
			{ when: "REVIVED-REQUEST", times: 1, reply: { tools: [batch(scout("Revived", "REVIVED-SCOUT"))] } },
			{ when: "PROJECT-OLD", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator PROJECT-OLD" })] } },
			{ when: "PROJECT-NEW", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator PROJECT-NEW" })] } },
			{ when: "PROJECT-REVIVED", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator PROJECT-REVIVED" })] } },
		], default: { text: "Waiting." } },
		"worker-b": { rules: [
			{ when: "OLD-SCOUT", reply: { text: "PROJECT-OLD" } },
			{ when: "NEW-SCOUT", reply: { text: "PROJECT-NEW" } },
			{ when: "COORD-SCOUT", reply: { text: "PROJECT-MAIN" } },
			{ when: "REVIVED-SCOUT", reply: { text: "PROJECT-REVIVED" } },
		] },
		plain: { rules: [
			{ when: "COORD-OTHER", reply: { text: "UNROUTED-OTHER" } },
			{ when: "MAIN-AUX-REQUEST", reply: { text: "MAIN-AUX-REPLY" } },
		] },
	}, {
		config: concurrentConfig,
		captureMainLedger: true,
		prep: c => {
			for (const [root, tools] of [[join(c.repo, ".omp"), "read"], [c.agent, "grep"]] as const) {
				mkdirSync(join(root, "agents"), { recursive: true });
				writeFileSync(join(root, "agents", "scout.md"), `---\nname: scout\ndescription: Native shadow scout\ntools: ${tools}\nmodel: mock/plain\n---\nReport the requested marker.\n`);
			}
			writeFileSync(join(c.repo, ".omp", "agents", "extra.md"), "---\nname: extra\ndescription: Native unmodified sibling\ntools: read\nmodel: mock/plain\n---\nReport the requested marker.\n");
		},
	});
	const settings = rows.find(r => r.stage === "settings")?.roles as { name: string; tools: string[]; models: Record<string, unknown> }[] | undefined;
	expect(settings?.map(r => [r.name, r.tools?.includes("task"), r.tools?.includes("wait")]), diagnostic)
		.toEqual([["worker", true, false], ["fresh", true, false], ["narrator", false, false], ["monitor", false, false]]);
	expect(settings?.[0]?.models, diagnostic).toMatchObject({ scout: "mock/worker-b:low", task: "mock/plain" });
	expect(settings?.[1]?.models, diagnostic).toMatchObject({ scout: ["mock/worker-b:low", "mock/plain"], task: "mock/plain" });
	const served = requests.filter(r => r.model === "worker-b" && r.rule >= 0);
	expect(rows.find(r => r.stage === "park"), diagnostic).toMatchObject({ disposed: true, missing: true });
	expect(served.map(r => [r.rule, r.reasoning_effort]).sort(), diagnostic)
		.toEqual([[0, "low"], [1, "high"], [2, "low"], [3, "high"]]);
	expect(requests.some(r => r.model === "plain" && r.rule === 0), diagnostic).toBe(true);
	expect(served.every(r => r.tools.includes("read") && !r.tools.includes("grep")), diagnostic).toBe(true);
	expect(roster?.scout, diagnostic).toEqual({ effort: "high" });
	const mainScouts = rows.filter(r => r.stage === "main-scout-bill");
	expect(mainScouts, diagnostic).toHaveLength(1);
	expect(mainLedger.filter(row => row.purpose === "completion"), diagnostic).toHaveLength(1);
	const prior = rows.find(row => row.stage === "main-untracked");
	expect(Number.isFinite(prior?.cost) && Number.isFinite(prior?.tokens), diagnostic).toBe(true);
	const mainCost = mainLedger.reduce((sum, bill) => sum + (bill.usage.cost.total ?? 0), -Number(prior?.cost));
	const mainTokens = mainLedger.reduce((sum, bill) => sum + (bill.usage.totalTokens ?? 0), -Number(prior?.tokens));
	expect(roster?.members.coordinator?.stats?.cost, diagnostic).toBeCloseTo(mainCost, 10);
	expect(roster?.members.coordinator?.stats?.scout_cost, diagnostic)
		.toBeCloseTo(mainScouts.reduce((sum, bill) => sum + Number(bill.price), 0), 10);
	expect(roster?.members.coordinator?.stats?.tokens, diagnostic).toBe(mainTokens);
	expect(roster?.members.coordinator?.stats?.scout_tokens, diagnostic)
		.toBe(mainScouts.reduce((sum, bill) => sum + Number(bill.tokens), 0));
	expect(config, diagnostic).toBe(concurrentConfig);
	expect(stdout, diagnostic).toContain("ROUTING-FINISHED");
}, 60_000);

test("compiled effort-only scout follows a worker model switch and preserves approved eval model pins", async () => {
	const { diagnostic, rows, requests, roster } = await compiled({
		coord: { rules: [
			{ when: "^user:.*start-native-scouts$", reply: { tools: [tool("swarm", { action: "scout", effort: "high" })] } },
			{ when: '"scope":"newly added or revived workers"', reply: { tools: [add("worker", "Wait for a model switch.")] } },
			{ when: "READY-FOR-SWITCH", times: 1, reply: { tools: [tool("swarm", { action: "model", name: "worker", model: "mock/worker-b", effort: "low" })] } },
			{ when: '"model":"mock/worker-b"', whenNot: '"added"', times: 1, reply: { tools: [tool("post_message", { text: "@worker RUN-EVAL-SCOUT" })] } },
			{ when: "EVAL-SCOUT-DONE", times: 1, reply: { tools: [probe("settled")] } },
			{ when: "SCOUTS-PROBE-settled", reply: { tools: [finish] } },
			{ when: '"completion":"accepted"', reply: { text: "Switched scout verified." } },
			{ when: "The work that blocked finish is over", reply: { tools: [finish] } },
			{ when: "^tool:", reply: { text: "Waiting." } },
		] },
		"worker-a": { rules: [
			{ when: "You are `worker`", reply: { tools: [tool("post_message", { text: "@coordinator READY-FOR-SWITCH" })] } },
		], default: { text: "Waiting." } },
		"worker-b": { rules: [
			{ when: "SWITCHED-EVAL-CHILD", reply: { text: "EVAL-CHILD-RESULT" } },
			{ when: "RUN-EVAL-SCOUT", reply: { tools: [tool("eval", { language: "js", title: "Use a native scout",
				code: `const child = await agent("SWITCHED-EVAL-CHILD", { agent: "scout", label: "Eval" });
console.log(await child.wait());
const pinned = await agent("PINNED-EVAL-CHILD", { agent: "scout", label: "Pinned", model: "mock/worker-limited:low" });
console.log(await pinned.wait());` })] } },
			{ when: "PINNED-CHILD-RESULT", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator EVAL-SCOUT-DONE" })] } },
			{ when: '^tool: \\{"seq":', reply: { text: "Waiting after reporting." } },
		], default: { text: "Waiting." } },
		"worker-limited": { rules: [{ when: "PINNED-EVAL-CHILD", reply: { text: "PINNED-CHILD-RESULT" } }] },
	}, {
		config: concurrentConfig.replace("    scout: [mock/worker-b:low, mock/plain]\n", "")
			.replace("  maxConcurrency: 2\n", '  maxConcurrency: 2\n  perCallModel: "eval"\n')
			.replace("modelRoles:\n", "modelRoles:\n  slow: mock/worker-limited\n"),
		prep: c => {
			mkdirSync(join(c.repo, ".omp", "agents"), { recursive: true });
			writeFileSync(join(c.repo, ".omp", "agents", "scout.md"), "---\nname: scout\ndescription: Inherit caller model\ntools: read\n---\nReturn only a short text result.\n");
		},
	});
	const children = rows.filter(r => r.stage === "scout-bill");
	expect(children, diagnostic).toHaveLength(2);
	expect(rows.find(r => r.stage === "registered"), diagnostic).toMatchObject({ parentId: "swarm~worker" });
	const child = requests.find(r => r.rule === 0 && r.last.includes("SWITCHED-EVAL-CHILD") && r.roles.at(-1) === "user");
	expect(child, diagnostic).toMatchObject({ model: "worker-b", reasoning_effort: "high" });
	expect(requests.find(r => r.last.includes("PINNED-EVAL-CHILD") && r.roles.at(-1) === "user"), diagnostic)
		.toMatchObject({ model: "worker-limited", reasoning_effort: "high" });
	expect(roster?.members.worker?.stats?.cost, diagnostic).toBeCloseTo(Number(rows.find(r => r.stage === "settled")?.directCost), 10);
	expect(roster?.members.worker?.stats?.scout_cost, diagnostic).toBeCloseTo(children.reduce((sum, row) => sum + Number(row.price), 0), 10);
}, 60_000);

test("compiled operator revive bills only new scout journal entries from the reopened transcript", async () => {
	const { diagnostic, rows, roster, workerLedger, metrics } = await compiled({
		coord: { rules: [
			{ when: "^user:.*start-native-scouts$", reply: { tools: [add("worker", "Run a native scout.")] } },
			{ when: "WARM-SCOUT-DONE", times: 1, reply: { tools: [probe("revive-child")] } },
			{ when: "SCOUTS-PROBE-revive-child", reply: { tools: [probe("settled")] } },
			{ when: "SCOUTS-PROBE-settled", reply: { tools: [finish] } },
			{ when: '"completion":"accepted"', reply: { text: "Revived scout verified." } },
			{ when: "The work that blocked finish is over", reply: { tools: [finish] } },
			{ when: "^tool:", reply: { text: "Waiting." } },
		] },
		"worker-a": { rules: [
			{ when: "You are `worker`", reply: { tools: [batch(scout("Warm", "SCOUT-WARM-FIRST"))] } },
			{ when: "WARM-SCOUT-RESULT", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator WARM-SCOUT-DONE" })] } },
		], default: { text: "Standing by." } },
		"worker-b": { rules: [
			{ when: "SCOUT-WARM-FIRST", reply: { text: "WARM-SCOUT-RESULT" } },
			{ when: "SCOUT-WARM-SECOND", reply: { text: "WARM-SCOUT-REVIVED" } },
		] },
	}, { config: concurrentConfig, earlyBill: true, ceiling: "1", captureWorkerLedger: true });
	expect(rows.find(row => row.stage === "revived-child"), diagnostic).toMatchObject({
		parked: true, freshSession: true, sameRef: true, sameTranscript: true,
	});
	const early = rows.filter(row => row.stage === "early-bill");
	const chat = rows.filter(row => row.stage === "scout-bill");
	expect(early, diagnostic).toHaveLength(2);
	expect(chat, diagnostic).toHaveLength(2);
	const scoutBills = [...early, ...chat];
	const finalDirectCost = workerLedger.reduce((sum, usage) => sum + usage.cost.total, 0);
	const finalDirectTokens = workerLedger.reduce((sum, usage) => sum + usage.totalTokens, 0);
	const stats = roster?.members.worker?.stats;
	expect(stats?.cost, diagnostic).toBeCloseTo(finalDirectCost, 10);
	expect(stats?.scout_cost, diagnostic).toBeCloseTo(scoutBills.reduce((sum, bill) => sum + Number(bill.price), 0), 10);
	expect(stats?.tokens, diagnostic).toBe(finalDirectTokens);
	expect(stats?.scout_tokens, diagnostic).toBe(scoutBills.reduce((sum, bill) => sum + Number(bill.tokens), 0));
	expect(metrics?.outcome.value, diagnostic).toBe("complete");
}, 60_000);

test("compiled worker scout cold revival cannot bypass a spent swarm cap", async () => {
	const { diagnostic, rows, requests, metrics } = await compiled({
		coord: { rules: [
			{ when: "^user:.*start-native-scouts$", reply: { tools: [add("worker", "Run the cold-revival scout.")] } },
			{ when: "COLD-SCOUT-DONE", times: 1, reply: { tools: [probe("cold-child")] } },
			{ when: "SCOUTS-PROBE-cold-child", reply: { text: "Cold revival checked." } },
			{ when: "The work that blocked finish is over", reply: { tools: [finish] } },
			{ when: "^tool:", reply: { text: "Waiting." } },
		] },
		"worker-a": { rules: [
			{ when: "You are `worker`", reply: { tools: [batch(scout("Cold", "COLD-SCOUT-FIRST"), scout("Parked", "COLD-SCOUT-FIRST"))] } },
			{ when: "COLD-SCOUT-RESULT", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator COLD-SCOUT-DONE" })] } },
		], default: { text: "Standing by." } },
		"worker-b": { rules: [{ when: "COLD-SCOUT-FIRST", reply: { text: "COLD-SCOUT-RESULT" } }] },
	}, { config: concurrentConfig, ceiling: "1" });
	expect(rows.find(row => row.stage === "cold-child"), diagnostic).toMatchObject({
		transcript: true, removed: true, refusal: expect.stringContaining('Unknown agent "swarm~worker.Cold"'),
		parkedRemoved: true, parkedRefusal: expect.stringContaining("replaced or became terminal"),
	});
	expect(requests.some(r => /(?:COLD|PARKED)-SCOUT-AFTER-CAP/.test(r.last)), diagnostic).toBe(false);
	expect(metrics?.outcome.value, diagnostic).toBe("incomplete");
}, 60_000);

for (const parent of ["worker", "main"] as const) {
	test(`compiled ${parent} scout bills remote journal deltas once${parent === "main" ? " and fails closed" : " without a ceiling"}`, async () => {
		const held = Promise.withResolvers<void>();
		const count = parent === "main" ? 10 : 9;
		const fanout = batch(...Array.from({ length: count }, (_, i) => scout(`Thread${i}`, `REMOTE-HELD-${i}`)));
		const collect = probe(`remote-${parent}`);
		const { diagnostic, rows, roster, workerLedger, metrics, config } = await compiled({
			coord: { rules: [
				{ when: "^user:.*start-native-scouts$", reply: { tools: [parent === "main"
					? tool("swarm", { action: "title", title: "Remote Main scouts" }) : add("worker", "Run the threaded fanout.")] } },
				{ when: '^tool: \\{"title":"Remote Main scouts"\\}$', reply: { tools: [fanout] } },
				{ when: "Spawned 10 background agents|\"added\"", reply: { tools: [collect] } },
				{ when: "^tool: SCOUTS-PROBE-remote-(worker|main)$", reply: { tools: [tool("swarm", { action: "status" })] } },
				{ when: "Every worker is idle", times: 1, reply: { tools: [probe("remote-drain")] } },
				{ whenAny: '"unknown":"coordinator.s mock-remote/worker-b', times: 1, reply: { tools: [probe("remote-drain")] } },
			], default: { text: "Threaded billing checked." } },
			"worker-a": { rules: [{ when: "You are `worker`", reply: { tools: [fanout] } }], default: { text: "Waiting for scouts." } },
			"worker-b": { rules: [{ when: "REMOTE-HELD-", reply: { text: "THREADED-SCOUT-RESULT", wait: held.promise } }] },
		}, {
			config: threadedConfig, held,
			wideFanout: true,
			releaseAt: parent === "main" ? "remote-status" : "remote-main-waiting",
			ceiling: parent === "main" ? "1" : undefined, captureWorkerLedger: parent === "worker",
		});
		const bill = rows.find(row => row.stage === "remote-billed");
		expect(bill, diagnostic).toMatchObject({
			parentId: parent === "main" ? "Main" : "swarm~worker",
			home: expect.stringMatching(/^w\d+$/), populated: 2, live: true, chargedTokens: 14,
		});
		expect(Number(bill?.chargedCost), diagnostic).toBeCloseTo(0.1, 10);
		if (parent === "worker") expect(bill?.local, diagnostic).toBe(8);
		expect(rows.find(row => row.stage === "remote-drained"), diagnostic).toMatchObject({
			parentId: parent === "main" ? "Main" : "swarm~worker", completed: count, remaining: [],
		});
		const raw = rows.filter(row => row.stage === (parent === "main" ? "main-scout-bill" : "scout-bill"));
		expect(raw, diagnostic).toHaveLength(count);
		if (parent === "main") {
			expect(rows.findLast(row => row.stage === "remote-main-receipts"), diagnostic).toMatchObject({ received: count });
			expect(rows.find(row => row.stage === "remote-status"), diagnostic).toMatchObject({
				unknown: expect.stringContaining("mock-remote/worker-b"),
			});
			expect(Number(rows.find(row => row.stage === "remote-status")?.cost), diagnostic).toBeGreaterThanOrEqual(0.1);
			expect(metrics?.outcome.value, diagnostic).toBe("incomplete");
			expect(metrics?.spend.unknown, diagnostic).toMatch(/mock-remote\/worker-b reported 7 tokens without a price/);
		} else {
			const stats = roster?.members.worker?.stats;
			expect(stats?.cost, diagnostic).toBeCloseTo(workerLedger.reduce((sum, usage) => sum + usage.cost.total, 0), 10);
			expect(stats?.scout_cost, diagnostic).toBeCloseTo(raw.reduce((sum, row) => sum + Number(row.price), 0.1), 10);
			expect(stats?.tokens, diagnostic).toBe(workerLedger.reduce((sum, usage) => sum + usage.totalTokens, 0));
			expect(stats?.scout_tokens, diagnostic).toBe(raw.reduce((sum, row) => sum + Number(row.tokens), 14));
			expect(rows.find(row => row.stage === "remote-drained")?.received, diagnostic).toBe(count);
			expect(rows.filter(row => row.stage === "remote-main-waiting"), diagnostic).toHaveLength(1);
			expect(metrics?.outcome.value, diagnostic).toBe("quiescent_no_done");
			expect(metrics?.spend.unknown, diagnostic).toBeUndefined();
		}
		expect(config, diagnostic).toContain("workerThreads: 1");
	}, 100_000);
}

test("compiled capped worker scouts deny the second paid completion inside one eval cell", async () => {
	const held = Promise.withResolvers<void>();
	const fanout = batch(
		...Array.from({ length: 8 }, (_, i) => scout(`Hold${i}`, `CHAIN-HOLD-${i}`)),
		scout("Chain", "RUN-CAPPED-CHAIN"),
	);
	const code = `
const first = await completion("FIRST-CAPPED-AUX", { model: "slow" });
console.log("FIRST-OK", await first.wait());
try {
  const second = await completion("SECOND-CAPPED-AUX", { model: "slow" });
  console.log("UNEXPECTED", await second.wait());
} catch (error) {
  console.log("CHAIN-DENIED", String(error));
}
`;
	const { diagnostic, rows, requests, roster, metrics } = await compiled({
		coord: { rules: [
			{ when: "^user:.*start-native-scouts$", reply: { tools: [add("worker", "Run the capped scout batch.")] } },
			{ when: '"added"', reply: { tools: [probe("chain-placement")] } },
			{ when: "SCOUTS-PROBE-chain-placement", reply: { tools: [probe("chain-result")] } },
			{ when: "SCOUTS-PROBE-chain-result", reply: { text: "Cap checked." } },
		] },
		"worker-a": { rules: [{ when: "You are `worker`", reply: { tools: [fanout] } }], default: { text: "Awaiting scout results." } },
		"worker-b": { rules: [
			{ when: "CHAIN-HOLD-", reply: { text: "Scout done.", wait: held.promise } },
			{ when: "RUN-CAPPED-CHAIN", reply: { tools: [tool("eval", { language: "js", title: "Run two completions in sequence", code })], wait: held.promise } },
		] },
		expensive: { rules: [
			{ when: "FIRST-CAPPED-AUX", reply: { text: "First paid result." } },
			{ when: "SECOND-CAPPED-AUX", reply: { text: "Second paid result." } },
		] },
	}, {
		config: threadedConfig.replace("modelRoles:\n", "modelRoles:\n  slow: mock/expensive\n"),
		ceiling: "1", highCostModel: true, held, releaseAt: "chain-placed",
		wideFanout: true,
		prep: c => {
			mkdirSync(join(c.repo, ".omp", "agents"), { recursive: true });
			writeFileSync(join(c.repo, ".omp", "agents", "scout.md"), "---\nname: scout\ndescription: Loopback accounting profile\ntools: eval\n---\nRun the assigned check.\n");
		},
	});
	expect(rows.find(row => row.stage === "chain-placed"), diagnostic).toMatchObject({
		local: 9, mainThreads: 1, workerThreads: 0, maxConcurrency: 10,
	});
	expect(rows.find(row => row.stage === "chain-result")?.result, diagnostic)
		.toMatch(/FIRST-OK.*First paid result.*CHAIN-DENIED.*Swarm spend ceiling/s);
	expect(requests.filter(r => r.model === "expensive").map(r => r.last), diagnostic).toEqual(["user: FIRST-CAPPED-AUX"]);
	expect(metrics?.outcome.value, diagnostic).toBe("incomplete");
	expect(roster?.members.worker?.stats?.scout_cost, diagnostic).toBeGreaterThanOrEqual(15);
	expect(roster?.members.worker?.stats?.scout_cost, diagnostic).toBeLessThan(16);
}, 100_000);

test("compiled cap blocks further worker spawns and native scout-result model turns", async () => {
	const held = Promise.withResolvers<void>();
	const { diagnostic, metrics, rows, requests } = await compiled({
		coord: { rules: [
			{ when: "^user:.*start-native-scouts$", reply: { tools: [add("worker", "Run a scout and wait for its results.")] } },
			{ when: '"added"', reply: { tools: [probe("one")] } },
			{ when: "SCOUTS-PROBE-one", reply: { tools: [probe("burn")] } },
			{ when: "SCOUTS-PROBE-burn", reply: { tools: [probe("denied")] } },
			{ when: "SCOUTS-PROBE-denied", reply: { tools: [batch(scout("MainDenied", "CAP-REFUSED-MAIN"))] } },
			{ when: "Swarm spend ceiling", reply: { tools: [probe("settled")] } },
			{ when: "SCOUTS-PROBE-settled", reply: { text: "Cap verified." } },
		] },
		"worker-a": { rules: [
			{ when: "You are `worker`", reply: { tools: [batch(scout("Held", "CAP-HELD-SCOUT"))] } },
			{ when: "CAP-RESULT", reply: { tools: [batch(scout("After", "CAP-REFUSED-SCOUT"))] } },
		] },
		"worker-b": { rules: [{ when: "CAP-HELD-SCOUT", reply: { text: "CAP-RESULT", wait: held.promise } }] },
	}, { config: concurrentConfig, ceiling: "0.005", held, releaseAt: "burn" });
	expect(metrics?.outcome.value, diagnostic).toBe("incomplete");
	expect(rows.find(row => row.stage === "denied"), diagnostic).toMatchObject({
		message: expect.stringMatching(/Cannot spawn 'scout'/), eval: expect.stringContaining("Swarm spend ceiling"),
	});
	expect(requests.some(r => r.last.includes("CAP-REFUSED-EVAL")), diagnostic).toBe(false);
	expect(rows.filter(row => row.stage === "registered"), diagnostic).toHaveLength(1);
	expect(rows.filter(row => row.stage === "main-scout-bill"), diagnostic).toHaveLength(0);
	expect(requests.some(r => r.model === "worker-a" && r.rule === 1), diagnostic).toBe(false);
	expect(requests.find(r => r.model === "coord" && r.rule === 5)?.last, diagnostic)
		.toContain("restart without OMP_SWARM_MAX_COST_USD or switch to a session without this swarm");
}, 60_000);

for (const how of ["kill", "abandon", "shutdown"] as const) {
	test(`compiled ${how} drains a worker's in-flight scout without a late post or live ref`, async () => {
		const held = Promise.withResolvers<void>();
		const stop = how === "kill" ? tool("swarm", { action: "kill", name: "worker" })
			: how === "abandon" ? tool("swarm", { action: "finish", abandon: true, summary: "Cancel held scout." })
				: probe("user-stop");
		const { diagnostic, metrics, rows, requests, roster } = await compiled({
			coord: { rules: [
				{ when: "^user:.*start-native-scouts$", reply: { tools: [add("worker", "Start a held native scout.")] } },
				{ when: '"added"', reply: { tools: [probe("one")] } },
				{ when: "SCOUTS-PROBE-one", reply: { tools: [stop] } },
				{ when: '"killed"|"completion":"accepted"', times: 1, reply: { tools: [probe("retired")] } },
				{ when: "SCOUTS-PROBE-retired", reply: how === "kill" ? { tools: [finish] } : { text: "Abandoned." } },
				{ when: '"completion":"accepted"', reply: { text: "Killed." } },
			] },
			"worker-a": { rules: [
				{ when: "You are `worker`", reply: { tools: [batch(scout("Held", "IN-FLIGHT-HELD-SCOUT"))] } },
				{ when: "IN-FLIGHT-TURN", reply: { tools: [tool("post_message", { text: "@coordinator FORBIDDEN-AFTER-STOP" })] } },
			] },
			"worker-b": { rules: [{ when: "IN-FLIGHT-HELD-SCOUT", reply: { text: "IN-FLIGHT-TURN", wait: held.promise } }] },
		}, { config: concurrentConfig, held, releaseAt: "shutdown", exitCode: how === "shutdown" ? 143 : 0 });
		expect(requests.some(r => r.model === "worker-b" && r.rule === 0), diagnostic).toBe(true);
		expect(requests.some(r => r.model === "worker-a" && r.rule === 1), diagnostic).toBe(false);
		expect(rows.find(r => r.stage === "shutdown"), diagnostic).toMatchObject({ refs: [], disposed: true });
		if (how !== "shutdown") expect(rows.find(r => r.stage === "retired"), diagnostic).toMatchObject({ remainingRefs: [] });
		expect(roster?.members.worker?.killed, diagnostic).toBe(how === "kill");
		expect(metrics?.outcome.value, diagnostic).toBe(how === "kill" ? "complete" : how === "abandon" ? "complete_with_abandonment" : "aborted");
	}, 60_000);
}

for (const mode of ["role-persistent", "shadow-persistent", "literal-persistent"] as const) {
	test(`compiled worker scout excludes persistent for ${mode} without per-call pins`, async () => {
		const targetModel = mode === "literal-persistent" ? "literal:persistent" : "scout-persistent";
		const smolSelector = mode === "role-persistent" ? "mock/scout-persistent:persistent" : `mock/${targetModel}`;
		const { diagnostic, requests, metrics } = await compiled({
			coord: { rules: [
				{ when: "^user:.*start-native-scouts$", reply: { tools: [add("worker", "Run persistent scout guard check.")] } },
				{ when: "SCOUT-PERS-DONE", reply: { tools: [finish] } },
				{ when: '"completion":"accepted"', reply: { text: "Verified persistent exclusion." } },
				{ when: "The work that blocked finish is over", reply: { tools: [finish] } },
				{ when: "^tool:", reply: { text: "Waiting." } },
			] },
			"worker-a": { rules: [
				{ when: "You are `worker`", reply: { tools: [batch(scout("Check", "NATIVE-SCOUT-PERS-GUARD"))] } },
				{ when: "PERS-GUARD-OK", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator SCOUT-PERS-DONE" })] } },
			], default: { text: "Waiting for scout." } },
			[targetModel]: { rules: [
				{ when: "NATIVE-SCOUT-PERS-GUARD", reply: { text: "PERS-GUARD-OK" } },
			] },
		}, {
			mockPersistent: true,
			config: `defaultThinkingLevel: high
task:
  batch: true
  enableEffort: true
  perCallModel: "off"
modelRoles:
  smol: ${smolSelector}
  tiny: mock/plain
eval:
  autoProvision: false
`,
			prep: mode === "shadow-persistent" ? c => {
				const agents = join(c.repo, ".omp", "agents");
				mkdirSync(agents, { recursive: true });
				writeFileSync(join(agents, "scout.md"), "---\nname: scout\ndescription: Local persistent scout\nmodel: mock/scout-persistent\ntools: read\nthinking-level: persistent\n---\nAnswer briefly.\n");
			} : undefined,
		});
		const served = requests.find(r => r.last.includes("NATIVE-SCOUT-PERS-GUARD") && r.rule >= 0);
		expect(served, diagnostic).toMatchObject({ model: targetModel, reasoning_effort: "high" });
		expect(metrics?.outcome.value, diagnostic).toBe("complete");
	}, 60_000);
}

test("compiled unset caller effort stays unset across fresh add, second-generation add, and fork under global defaultThinkingLevel: auto", async () => {
	const { diagnostic, requests, roster, metrics } = await compiled({
		coord: { rules: [
			// Clear coordinator effort to unset via unsupported persistent on mock/coord.
			{ when: "^user:.*start-native-scouts$", reply: { tools: [tool("swarm", { action: "model", effort: "persistent" })] } },
			{ when: "'persistent' → default", times: 1, reply: { tools: [
				tool("swarm", { action: "add", name: "hi", brief: "Stay high.", model: "mock/worker-a", effort: "high" }),
				tool("swarm", { action: "add", name: "w1", brief: "Add second-generation worker w2.", model: "mock/worker-a" }),
			] } },
			{ when: "HI-READY", times: 1, reply: { tools: [
				tool("swarm", { action: "add", name: "forked", brief: "Report forked effort.", fork: "hi", model: "mock/worker-b" }),
			] } },
			{ whenAny: "(?=.*W2-READY)(?=.*FORK-READY)", times: 1, reply: { tools: [finish] } },
			{ when: '"completion":"accepted"', reply: { text: "Verified unset effort inheritance." } },
			{ when: "The work that blocked finish is over|Every worker is idle, and the posts below were not addressed to you", reply: { tools: [finish] } },
			{ when: "^tool:", reply: { text: "Waiting." } },
		] },
		"worker-a": { rules: [
			{ when: "You are `hi`", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator HI-READY" })] } },
			{ when: "You are `w1`", times: 1, reply: { tools: [tool("swarm", { action: "add", name: "w2", brief: "Report gen2 effort.", model: "mock/worker-b" })] } },
			{ when: '"added"', times: 1, reply: { tools: [tool("post_message", { text: "@coordinator W1-DONE" })] } },
		], default: { text: "Standing by." } },
		"worker-b": { rules: [
			{ when: "You are `w2`", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator W2-READY" })] } },
			{ when: "You are `forked`", times: 1, reply: { tools: [tool("post_message", { text: "@coordinator FORK-READY" })] } },
		], default: { text: "Standing by." } },
	}, {
		config: `defaultThinkingLevel: auto
task:
  batch: true
modelRoles:
  smol: mock/plain
  tiny: mock/plain
  judge: mock/plain
eval:
  autoProvision: false
`,
	});
	expect(metrics?.outcome.value, diagnostic).toBe("complete");
	expect(roster?.members.hi?.effort, diagnostic).toBe("high");
	expect(roster?.members.w1?.effort, diagnostic).toBe("");
	expect(roster?.members.w2?.effort, diagnostic).toBe("");
	expect(roster?.members.forked?.effort, diagnostic).toBe("");
	expect(requests.find(r => r.model === "worker-a" && r.last.includes("You are `hi`")), diagnostic).toMatchObject({ reasoning_effort: "high" });
	for (const [model, marker] of [["worker-a", "You are `w1`"], ["worker-b", "You are `w2`"], ["worker-b", "You are `forked`"]] as const) {
		const req = requests.find(r => r.model === model && r.last.includes(marker));
		expect(req, diagnostic).toBeDefined();
		expect(req?.reasoning_effort, diagnostic).toBeUndefined();
	}
}, 60_000);
