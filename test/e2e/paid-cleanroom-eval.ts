#!/usr/bin/env bun
// Real Anthropic evaluation of the swarm's roles, channels and skills: three tasks run by an Opus
// coordinator with Sonnet members, checked by hard assertions and scored by an independent judge.
//
//   --plan      prints what would run; reads nothing, spends nothing
//   --loopback  the same run against a scripted model: real host, sandbox, relay, plugin; no network
//   --paid      the real thing; also needs OMP_SWARM_PAID=1, and refuses to run in CI
//
// Members run in a sandbox without a network or the real home (sandbox.ts). The Anthropic login
// stays in this process, behind a relay that admits only the roster and stops at the caps (relay.ts).

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isOAuthToken } from "@oh-my-pi/pi-ai/utils/anthropic-auth";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent";
import { REPO, resolveOmpBin } from "../../scripts/omp-bin.ts";
import { SUPPORTED_HOST } from "../../src/env.ts";
import { readJson } from "./check.ts";
import { audit, type Failure } from "./cleanroom-eval/assertions.ts";
import { type Evidence, type FileVersion, loadEvidence, readInside, Watcher } from "./cleanroom-eval/evidence.ts";
import { claimsFixedAt, type Files, S1_ORACLE, S1_PLANTED } from "./cleanroom-eval/fixtures.ts";
import { buildPacket, CONTROL_MAX_REVIEW, JUDGE_REQUEST, readVerdict, type Verdict, verdictFailures, verdictSchema, withoutReview } from "./cleanroom-eval/judge.ts";
import { ScriptedAnthropic } from "./cleanroom-eval/loopback.ts";
import { type Credential, Relay, type RelayOptions, type RunSpend, summarize } from "./cleanroom-eval/relay.ts";
import { GUEST_AUTOBIO, GUEST_OMP, GUEST_PLUGIN, pluginMounts, RELAY_URL, runSandboxed, type SandboxResult } from "./cleanroom-eval/sandbox.ts";
import {
	BUDGET, COORDINATOR_MODEL, JUDGE_EFFORT, JUDGE_MODEL, type Scenario, scenario, SCENARIO_IDS, type ScenarioId, SUITE_CAP_USD, SWARM_SHARE, TEAM_EFFORT, WORKER_MODEL,
} from "./cleanroom-eval/scenarios.ts";

const TOOLS = "read,bash,edit,write,glob,grep";
const JUDGE_SECONDS = 10 * 60;
/** Time for the host to shut the swarm down after its own deadline, before the sandbox is killed. */
const SHUTDOWN_MARGIN_MS = 60_000;
const CI_KEYS = ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "JENKINS_URL", "TF_BUILD"];

const USAGE = `Usage:
  bun test/e2e/paid-cleanroom-eval.ts --plan
  bun test/e2e/paid-cleanroom-eval.ts --loopback [--scenario S1]
  env -u CI OMP_SWARM_PAID=1 bun test/e2e/paid-cleanroom-eval.ts --paid [options]

  --scenario <id>   S1, S2 or S3; repeat for several (default: all)
  --max-usd <usd>   lower the $${SUITE_CAP_USD} suite ceiling
  --autobio <path>  omp-autobio checkout (default: next to the main omp-agy-swarm checkout)
  --report <path>   also write the JSON report here`;

export interface Args {
	mode: "plan" | "loopback" | "paid" | "help";
	scenarios: ScenarioId[];
	maxUsd: number;
	autobio?: string;
	report?: string;
}

export function parseArgs(argv: readonly string[]): Args {
	const args: Args = { mode: "help", scenarios: [], maxUsd: SUITE_CAP_USD };
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i]!;
		const value = (): string => {
			const v = argv[++i];
			if (!v || v.startsWith("--")) throw new Error(`${flag} needs a value`);
			return v;
		};
		if (flag === "--plan" || flag === "--loopback" || flag === "--paid") {
			if (args.mode !== "help") throw new Error("choose one of --plan, --loopback and --paid");
			args.mode = flag === "--plan" ? "plan" : flag === "--loopback" ? "loopback" : "paid";
		} else if (flag === "--scenario") {
			const v = value();
			const id = SCENARIO_IDS.find(s => s === v);
			if (!id) throw new Error(`unknown scenario ${v}`);
			if (!args.scenarios.includes(id)) args.scenarios.push(id);
		} else if (flag === "--max-usd") {
			args.maxUsd = Number(value());
			if (!(args.maxUsd > 0 && args.maxUsd <= SUITE_CAP_USD)) throw new Error(`--max-usd must be above 0 and at most ${SUITE_CAP_USD}`);
		} else if (flag === "--autobio") args.autobio = resolve(value());
		else if (flag === "--report") args.report = resolve(value());
		else if (flag !== "--help" && flag !== "-h") throw new Error(`unknown argument ${flag}`);
	}
	if (!args.scenarios.length) args.scenarios = [...SCENARIO_IDS];
	return args;
}

/** Why a paid run may not start, or undefined. */
export function paidRefusal(env: Record<string, string | undefined>): string | undefined {
	const ci = CI_KEYS.find(k => env[k] && env[k] !== "0" && env[k] !== "false");
	if (ci) return `${ci} is set: paid runs never happen in CI`;
	return env.OMP_SWARM_PAID === "1" ? undefined : "this spends real quota: set OMP_SWARM_PAID=1 as well as --paid";
}

interface Setup {
	args: Args;
	omp: string;
	hostVersion: string;
	autobio: string;
	root: string;
	socket: string;
	relay: Relay;
	/** What the sandbox gets instead of the real login, of the same kind so that omp shapes requests alike. */
	childAuth: Record<string, string>;
	credentialKind: Credential["kind"];
	script?: ScriptedAnthropic;
	/** Stops the relay, then closes the login store. */
	close(): Promise<void>;
}

interface JudgeReport {
	status: "pass" | "fail" | "inconclusive" | "skipped";
	reasons: string[];
	verdict?: Verdict;
}

export interface ScenarioReport {
	id: ScenarioId;
	title: string;
	pass: boolean;
	seconds: number;
	failures: Failure[];
	checks: number;
	judge: JudgeReport;
	spend: RunSpend;
	/** What the plugin itself recorded, and what the relay saw beyond it: requests before the swarm existed, aborted answers, memory summaries. */
	swarmUsd: number;
	beyondSwarmUsd: number;
	scratch: string;
}

function autobioPath(explicit: string | undefined): string {
	const dir = explicit ?? join(homedir(), "Code", "omp-autobio");
	const pkg = readJson<{ name?: string }>(join(dir, "package.json"));
	if (pkg?.name !== "omp-autobio") throw new Error(`${dir} is not an omp-autobio checkout; pass --autobio`);
	return dir;
}

async function prepare(args: Args): Promise<Setup> {
	for (const tool of ["/usr/bin/bwrap", "/usr/bin/python3", "/usr/bin/git", "/usr/bin/tar"]) if (!existsSync(tool)) throw new Error(`${tool} is required`);
	const omp = execFileSync("/usr/bin/realpath", [resolveOmpBin()], { encoding: "utf8" }).trim();
	const hostVersion = execFileSync(omp, ["--version"], { encoding: "utf8" }).trim().replace(/^omp\//, "");
	if (!SUPPORTED_HOST.includes(hostVersion)) throw new Error(`the host is omp ${hostVersion}; this checkout supports ${SUPPORTED_HOST.join(", ")}`);
	const autobio = autobioPath(args.autobio);

	const storage = args.mode === "paid" ? await discoverAuthStorage() : undefined;
	const credential: RelayOptions["credential"] = async rejected => {
		if (!storage) return { kind: "oauth", value: "loopback" };
		// Naming the rejected token lets the store hand over one another omp process has already refreshed.
		const value = await storage.keys.get("anthropic", "cleanroom-eval", rejected ? { forceRefresh: true, refreshReason: "auth-recovery", rejectedAccessToken: rejected } : undefined);
		if (!value) throw new Error("no Anthropic login is configured");
		return { kind: isOAuthToken(value) ? "oauth" : "api_key", value };
	};
	const { kind } = await credential();
	const sandboxToken = `${kind === "oauth" ? "sk-ant-oat01" : "sk-ant-api03"}-eval-relay-placeholder-${randomBytes(12).toString("hex")}`;
	const root = mkdtempSync(join(tmpdir(), "omp-cleanroom-eval-"));
	const socket = join(root, "relay.sock");
	const script = args.mode === "loopback" ? new ScriptedAnthropic() : undefined;
	const relay = new Relay({
		socket, sandboxToken, ledger: join(root, "ledger.jsonl"), suiteCapUsd: args.maxUsd,
		credential: async rejected => {
			const c = await credential(rejected);
			if (c.kind !== kind) throw new Error("the Anthropic login changed kind during the run");
			return c;
		},
		...(script ? { fetchImpl: (_url: string, init: RequestInit) => script.answer(init) } : {}),
	});
	return { args, omp, hostVersion, autobio, root, socket, relay, credentialKind: kind, childAuth: { [kind === "oauth" ? "ANTHROPIC_OAUTH_TOKEN" : "ANTHROPIC_API_KEY"]: sandboxToken }, script,
		async close() {
			await relay.stop();
			storage?.close();
		},
	};
}

function writeFiles(dir: string, files: Files): void {
	for (const [rel, text] of Object.entries(files)) {
		const path = join(dir, rel);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	}
}

/** Fresh directories and settings for one omp process; returns its environment. */
function hostHome(s: Setup, T: string): Record<string, string> {
	for (const d of ["home", "agent", "sessions", "daemon"]) mkdirSync(join(T, d), { recursive: true });
	const roles = Object.fromEntries(["smol", "slow", "plan", "task"].map(r => [r, `anthropic/${WORKER_MODEL}:${TEAM_EFFORT}`]));
	writeFileSync(join(T, "config.yml"), JSON.stringify({
		startup: { setupWizard: false, showSplash: false, checkUpdate: false },
		composer: { predictions: false },
		autolearn: { enabled: false, autoContinue: false },
		secrets: { enabled: "off" },
		retry: { maxRetries: 4, waitForUsageReset: false, usageAwareFallback: false },
		enabledProviders: ["anthropic"],
		modelRoles: roles,
	}));
	writeFileSync(join(T, "autobio.json"), JSON.stringify({ version: 1, default: { enabled: false } }));
	return {
		...s.childAuth,
		ANTHROPIC_BASE_URL: RELAY_URL,
		PI_CODING_AGENT_DIR: join(T, "agent"),
		OMP_DAEMON_DIR: join(T, "daemon"),
		OMP_DAEMON_IDLE_EXIT_GRACE_MS: "200",
		OMP_SKIP_SETUP: "1",
		OMP_AUTOBIO_CONFIG: join(T, "autobio.json"),
	};
}

/** Looks around inside the scenario's own sandbox for things that must not be there. */
async function probeSandbox(s: Setup, T: string): Promise<string[]> {
	const hidden = [join(homedir(), ".omp"), join(homedir(), "Code"), `${GUEST_PLUGIN}/test`, `${GUEST_PLUGIN}/.git`, join(s.root, "ledger.jsonl")];
	const probe = `for p in "$@"; do [ -e "$p" ] && echo "$p"; done; (exec 3<>/dev/tcp/1.1.1.1/443) 2>/dev/null && echo "the internet"; touch ${GUEST_PLUGIN}/src/probe 2>/dev/null && echo "the plugin source, for writing"; true`;
	const r = await runSandboxed({ scratch: T, cwd: T, argv: ["/usr/bin/bash", "-c", probe, "probe", ...hidden], readOnly: mounts(s), relaySocket: s.socket, timeoutMs: 20_000 });
	if (r.code !== 0) return [`the probe failed: ${r.stderr.slice(-200)}`];
	return r.stdout.split("\n").filter(Boolean);
}

function mounts(s: Setup): Record<string, string> {
	return { [s.omp]: GUEST_OMP, [s.autobio]: GUEST_AUTOBIO, ...pluginMounts(REPO) };
}

/** Reads the finished repository through git in the sandbox: its hooks and config are model-written. */
async function finalState(s: Scenario, T: string, repo: string, versions: readonly FileVersion[]): Promise<Pick<Evidence, "final" | "uncommitted" | "oracle" | "fixedAt">> {
	const out = join(T, "final");
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out);
	const sh = (script: string, cwd: string, readOnly?: Record<string, string>): Promise<SandboxResult> =>
		runSandboxed({ scratch: T, cwd, argv: ["/usr/bin/bash", "-c", script], readOnly, env: { PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: "/tmp/host/oracle:." }, timeoutMs: 60_000 });
	const final: Files = {};
	let uncommitted: string[] = [];
	let from = repo;
	if (s.id !== "S3") {
		const status = await sh("git status --porcelain && git archive main | tar -x -C ../final", repo);
		uncommitted = status.code === 0 ? status.stdout.split("\n").filter(Boolean) : [`git failed: ${status.stderr.slice(-200)}`];
		from = out;
	}
	for (const rel of s.collect) {
		const text = readInside(from, rel);
		if (text !== undefined) final[rel] = text;
	}
	if (s.id !== "S1") return { final, uncommitted, oracle: null, fixedAt: s.id === "S2" ? claimsFixedAt(versions) : {} };
	const oracleDir = mkdtempSync(join(tmpdir(), "omp-cleanroom-oracle-"));
	try {
		writeFileSync(join(oracleDir, "hidden_oracle.py"), S1_ORACLE);
		const own = await sh("python3 -m unittest discover -s tests -t .", out);
		const hidden = await sh("python3 -m unittest -v hidden_oracle", out, { [oracleDir]: "/tmp/host/oracle" });
		// Which version of each contributed file was the first without its defect, tried inside the finished code.
		const fixedAt: Record<string, number> = {};
		for (const p of S1_PLANTED) {
			const tried = versions.filter(v => v.path === p.path);
			tried.forEach((v, i) => writeFileSync(join(oracleDir, `${p.id}.${i}`), v.text));
			const first = await sh(`cp ${p.path} /tmp/kept; for i in ${tried.map((_, i) => i).join(" ")}; do cp /tmp/host/oracle/${p.id}.$i ${p.path}; timeout 10 python3 -m unittest hidden_oracle.${p.test} >/dev/null 2>&1 && { echo $i; break; }; done; cp /tmp/kept ${p.path}`,
				out, { [oracleDir]: "/tmp/host/oracle" });
			const fix = tried[Number.parseInt(first.stdout, 10)];
			if (fix) fixedAt[p.id] = fix.at;
		}
		return { final, uncommitted, fixedAt, oracle: { ok: own.code === 0 && hidden.code === 0, output: [own, hidden].filter(r => r.code !== 0).map(r => r.stderr).join("\n") } };
	} finally {
		rmSync(oracleDir, { recursive: true, force: true });
	}
}

async function runScenario(setup: Setup, s: Scenario): Promise<{ evidence: Evidence; seconds: number; T: string }> {
	const T = join(setup.root, s.id);
	const repo = join(T, "repo");
	const swarm = join(T, "swarm");
	const env = hostHome(setup, T);
	writeFiles(repo, s.files);
	const git = (...a: string[]) => execFileSync("/usr/bin/git", ["-C", repo, "-c", "commit.gpgsign=false", ...a], { stdio: "ignore" });
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Eval");
	git("config", "user.email", "eval@example.com");
	git("add", ".");
	git("commit", "-q", "-m", "Start");

	const leaks = await probeSandbox(setup, T);
	const cap = BUDGET[s.id];
	setup.script?.begin(s, { swarm, repo });
	setup.relay.begin({ label: s.id, capUsd: cap, models: [COORDINATOR_MODEL, WORKER_MODEL] });
	const watcher = new Watcher(repo, swarm, s.watch);
	const run = await runSandboxed({
		scratch: T, cwd: repo, readOnly: mounts(setup), relaySocket: setup.socket, timeoutMs: s.seconds * 1000 + SHUTDOWN_MARGIN_MS,
		env: {
			...env,
			OMP_SWARM_DIR: swarm,
			OMP_SWARM_UI: "0",
			OMP_SWARM_UI_TAILSCALE: "0",
			OMP_SWARM_WORKER_TOOLS: TOOLS,
			OMP_SWARM_MAX_WORKERS: "16",
			OMP_SWARM_MAX_COST_USD: (cap * SWARM_SHARE).toFixed(2),
			OMP_SWARM_DEADLINE_SECONDS: String(s.seconds),
		},
		argv: [GUEST_OMP, "-p", s.prompt, "--mode", "json", "--model", `anthropic/${COORDINATOR_MODEL}`, "--thinking", TEAM_EFFORT, "--tools", TOOLS,
			"--max-time", `${s.seconds}s`, "--max-cost", cap.toFixed(2), "--session-dir", join(T, "sessions"), "--config", join(T, "config.yml"),
			"--no-title", "--no-lsp", "--no-extensions", "-e", GUEST_PLUGIN, "-e", GUEST_AUTOBIO],
	});
	watcher.stop();
	setup.relay.end();
	writeFileSync(join(T, "stdout.jsonl"), run.stdout);
	writeFileSync(join(T, "stderr.txt"), run.stderr);
	const evidence: Evidence = {
		...loadEvidence(swarm, join(T, "sessions")),
		exitCode: run.code,
		timedOut: run.timedOut,
		relay: setup.relay.records.filter(r => r.run === s.id),
		versions: watcher.versions,
		...(await finalState(s, T, repo, watcher.versions)),
		leaks,
	};
	writeFileSync(join(T, "evidence.json"), JSON.stringify(evidence, (k, v: unknown) => (k === "raw" ? undefined : v), 1));
	return { evidence, seconds: Math.round(run.ms / 1000), T };
}

/** The last JSON object a schema run printed. */
function printedResult(stdout: string): unknown {
	const start = stdout.indexOf("{");
	try {
		return start < 0 ? undefined : JSON.parse(stdout.slice(start));
	} catch {
		return undefined;
	}
}

/** One verdict on one packet, with a single second try when the first cannot be used. */
async function askJudge(setup: Setup, id: ScenarioId, packet: string, label: string): Promise<JudgeReport> {
	let problems: string[] = [];
	for (const attempt of [1, 2]) {
		const T = join(setup.root, `judge-${label}-${attempt}`);
		const env = hostHome(setup, T);
		writeFileSync(join(T, "packet.md"), packet);
		writeFileSync(join(T, "schema.json"), JSON.stringify(verdictSchema(id)));
		const retry = problems.length ? `\n\nAn earlier verdict could not be used:\n${problems.slice(0, 12).map(p => `- ${p}`).join("\n")}` : "";
		setup.script?.beginJudge();
		setup.relay.begin({ label: "judge", capUsd: BUDGET.judge, models: [JUDGE_MODEL] });
		const before = setup.relay.records.length;
		const run = await runSandboxed({
			scratch: T, cwd: T, readOnly: { [setup.omp]: GUEST_OMP }, relaySocket: setup.socket, timeoutMs: JUDGE_SECONDS * 1000 + SHUTDOWN_MARGIN_MS, env,
			argv: [GUEST_OMP, "-p", `@${join(T, "packet.md")}`, `${JUDGE_REQUEST}${retry}`, "--model", `anthropic/${JUDGE_MODEL}`, "--thinking", JUDGE_EFFORT,
				"--no-tools", "--no-skills", "--no-extensions", "--no-title", "--no-context-files", "--output-schema", join(T, "schema.json"),
				"--max-time", `${JUDGE_SECONDS}s`, "--session-dir", join(T, "sessions"), "--config", join(T, "config.yml")],
		});
		setup.relay.end();
		writeFileSync(join(T, "stdout.txt"), run.stdout);
		writeFileSync(join(T, "stderr.txt"), run.stderr);
		const stray = setup.relay.records.slice(before).find(r => r.status === "refused" || r.effort !== JUDGE_EFFORT);
		if (run.code !== 0 || stray) {
			problems = [stray ? `the judge asked for ${stray.model}:${stray.effort}${stray.reason ? ` (${stray.reason})` : ""}` : `the judge exited with ${run.code}${run.timedOut ? " at its time limit" : ""}`];
			continue;
		}
		const reading = readVerdict(printedResult(run.stdout), id, packet);
		if (!reading.problems.length && reading.verdict) {
			const reasons = verdictFailures(reading.verdict);
			return { status: reasons.length ? "fail" : "pass", reasons, verdict: reading.verdict };
		}
		problems = reading.problems;
	}
	return { status: "inconclusive", reasons: problems };
}

function printPlan(args: Args): void {
	console.log(`Coordinator anthropic/${COORDINATOR_MODEL}:${TEAM_EFFORT}, members anthropic/${WORKER_MODEL}:${TEAM_EFFORT}, judge anthropic/${JUDGE_MODEL}:${JUDGE_EFFORT}`);
	for (const id of args.scenarios) {
		const s = scenario(id);
		console.log(`${id} ${s.title}: at most $${BUDGET[id].toFixed(2)} and ${s.seconds / 60} minutes`);
	}
	console.log(`Judge: at most $${BUDGET.judge.toFixed(2)}. Whole suite: at most $${args.maxUsd.toFixed(2)}, except that requests already in flight can finish past a cap.`);
}

export async function main(argv: readonly string[]): Promise<number> {
	const args = parseArgs(argv);
	if (args.mode === "help") {
		console.log(USAGE);
		return 0;
	}
	if (args.mode === "plan") {
		printPlan(args);
		return 0;
	}
	const refusal = args.mode === "paid" ? paidRefusal(process.env) : undefined;
	if (refusal) {
		console.error(refusal);
		return 2;
	}
	const setup = await prepare(args);
	printPlan(args);
	console.log(`omp ${setup.hostVersion}; ${args.mode === "paid" ? `real Anthropic login (${setup.credentialKind})` : "scripted model, no spend"}; files in ${setup.root}`);
	const reports: ScenarioReport[] = [];
	let control: { reviewScore?: number; ok: boolean; reasons: string[] } | undefined;
	let stopped: string | undefined;
	try {
		for (const id of args.scenarios) {
			if (setup.relay.committed() >= args.maxUsd) {
				stopped = `stopped before ${id}: the suite budget is used up`;
				break;
			}
			const s = scenario(id);
			const { evidence, seconds, T } = await runScenario(setup, s);
			const a = audit(s, evidence);
			for (const p of setup.script?.problems ?? []) a.check("loopback.script", false, p);
			let judge: JudgeReport = { status: "skipped", reasons: ["the run did not complete"] };
			if (evidence.outcome === "complete" && evidence.board.length) {
				const packet = buildPacket(s, evidence);
				judge = await askJudge(setup, id, packet, id);
				if (id === "S1" && judge.status !== "inconclusive") {
					const c = await askJudge(setup, id, buildPacket(s, withoutReview(evidence)), "control");
					const reviewScore = c.verdict?.axes.find(x => x.id === "review_rigor")?.score;
					control = { reviewScore, ok: reviewScore !== undefined && reviewScore <= CONTROL_MAX_REVIEW, reasons: c.reasons };
				}
			}
			const spend = summarize(evidence.relay);
			reports.push({ id, title: s.title, pass: !a.failures.length && judge.status === "pass", seconds, failures: a.failures, checks: a.checked.size, judge,
				spend, swarmUsd: evidence.swarmCostUsd, beyondSwarmUsd: spend.usd - evidence.swarmCostUsd, scratch: T });
			const last = reports.at(-1)!;
			console.log(`\n${last.pass ? "PASS" : "FAIL"} ${id} ${s.title}: ${seconds} s, $${spend.usd.toFixed(2)}, ${a.checked.size - new Set(a.failures.map(f => f.id)).size} of ${a.checked.size} checks, judge ${judge.status}`);
			for (const f of a.failures) console.log(`  ✗ ${f.id}: ${f.detail}`);
			for (const r of judge.reasons) console.log(`  judge: ${r}`);
			for (const x of judge.verdict?.axes ?? []) console.log(`  ${x.score}/5 ${x.id}`);
		}
	} finally {
		await setup.close();
	}
	const judgeSpend = summarize(setup.relay.records.filter(r => r.run === "judge"));
	const total = setup.relay.committed();
	const pass = !stopped && reports.length === args.scenarios.length && reports.every(r => r.pass) && (control?.ok ?? !args.scenarios.includes("S1"));
	if (control) console.log(`\nJudge control: review scored ${control.reviewScore ?? "nothing"} with the review removed (${control.ok ? "trusted" : "NOT trusted"})`);
	if (stopped) console.log(stopped);
	console.log(`${pass ? "PASS" : "FAIL"}: $${total.toFixed(4)} of $${args.maxUsd.toFixed(2)} at list price, judge $${judgeSpend.usd.toFixed(4)}`);
	const report = {
		pass, mode: args.mode, omp: setup.hostVersion, commit: execFileSync("/usr/bin/git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
		credential: setup.credentialKind, roster: { coordinator: `${COORDINATOR_MODEL}:${TEAM_EFFORT}`, members: `${WORKER_MODEL}:${TEAM_EFFORT}`, judge: `${JUDGE_MODEL}:${JUDGE_EFFORT}` },
		capUsd: args.maxUsd, totalUsd: total, judgeSpend, control, stopped, scenarios: reports,
	};
	writeFileSync(join(setup.root, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
	if (args.report) writeFileSync(args.report, `${JSON.stringify(report, null, 2)}\n`);
	if (pass && setup.script) rmSync(setup.root, { recursive: true, force: true });
	return pass ? 0 : 1;
}

if (import.meta.main) {
	main(process.argv.slice(2)).then(code => process.exit(code), (err: unknown) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
