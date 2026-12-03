#!/usr/bin/env bun
// Opt-in PAID real-agent evaluation of omp-agy-swarm + omp-autobio worker context folding on the
// compiled host `omp` binary (never runs in CI).
//
//   OMP_SWARM_PAID=1 bun test/e2e/paid-autobio.ts --paid [--model opencode-go/deepseek-v4.1-flash]
//       [--effort high] [--budget 48000] [--max-usd 1.5] [--max-seconds 420]
//       [--autobio /path/to/omp-autobio] [--keep-tmp] [--report report.json]
//
// Topology (all on the same real provider/model):
//   - Coordinator (Main): plain session (OMP_AUTOBIO_CONFIG sets default.enabled=false). Reads
//     skill://swarm, checks autobio_available, spawns two workers, enforces idle barriers between
//     phases, and finishes.
//   - `archivist` (`autobio: true`): structured Role / Standing instructions / Initial task brief
//     pinned as its Core Identity Profile (<swarm_dir>/profiles/archivist.md), zero turn-1 Head
//     lock (headConversationTokens: 0), turn-end standby across 3 distinct turns, explicitly folds
//     Turn 1 during Turn 2 (`autobio_fold(force:true, tailTokens:0)`), then in Turn 3 recovers 3
//     freshly generated needles buried in 50-row tables from folded Turn-1 raw history via
//     `autobio_search` / `autobio_read` after `phase1/` (never committed to git) is deleted.
//   - `verifier` (plain control worker, `autobio` omitted): verifies `phase1-summary.txt` and
//     deletes `phase1/` on disk; proves opt-in isolation via live `streamFn` wire snapshots + JSONL.
//
// Spend accounting note: `--max-usd` caps reconciled HOST-METERED spend (Main including pre-swarm
// requests + all swarm workers), enforced via `--max-cost`, `OMP_SWARM_MAX_COST_USD`, and a live
// fail-closed reconciliation watchdog. Direct `omp-autobio` fold/scout side calls bypass host
// metering, so total end-to-end provider spend is reported as unknown alongside exact reconciled
// host spend and a committed-segment lower-bound floor.
//
// Verdict is a deterministic audit of members.json, metrics.json, board.jsonl, profiles/, wire
// `streamFn` request captures, and JSONL transcripts. No needles are ever passed into child env.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { resolveOmpBin, stripNodeModulesBins } from "../../scripts/omp-bin.ts";
import { EFFORTS, SUPPORTED_HOST } from "../../src/env.ts";
import { isolatedDaemonEnv, shutdownIsolatedDaemon } from "../helpers/daemon.ts";
import { board, Checks, metrics, roster, treeHash } from "./check.ts";
import { OBSERVER, W } from "./paid-contract.ts";
import { contentText, directBill, type Entry, evidence, type Frame, jsonl, type PaidCtx, type Trace } from "./paid-evidence.ts";
import { REPO } from "./scenario.ts";

// ───────────────────────────────────────── CLI and gate ─────────────────────────────────────────

const PAID_ENV = "OMP_SWARM_PAID";
const HOSTED_CI_ENV = ["GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "JENKINS_URL", "TF_BUILD"];
const AUTOBIO_OBSERVER = new URL("./paid-autobio-observer.ts", import.meta.url).pathname;
const AUTOBIO_OWNED_TOOLS = [
	"autobio_profile",
	"autobio_timeline",
	"autobio_search",
	"autobio_read",
	"autobio_scout",
	"autobio_fold",
] as const;
const RETRIEVAL_TOOLS: Readonly<Record<string, true>> = { autobio_search: true, autobio_read: true, autobio_scout: true };
const ALLOWED_PHASE3_TOOLS: Readonly<Record<string, true>> = {
	autobio_timeline: true,
	autobio_search: true,
	autobio_read: true,
	autobio_scout: true,
	autobio_profile: true,
	autobio_fold: true,
	post_message: true,
	read_board: true,
	swarm_wait: true,
	swarm: true,
};
const RAW_PHASE1_MARKERS = [
	"Begin work on your brief from coordinator",
	"| Row Key | Assigned Token | Checksum |",
	"During milestone P1-S1-A-1,",
] as const;

export interface PaidAutobioArgs {
	paid: boolean;
	model: string;
	effort: string;
	budget: number;
	maxUsd: number;
	maxSeconds: number;
	autobioPath?: string;
	keepTmp: boolean;
	report?: string;
	help: boolean;
}

const USAGE = `Usage: ${PAID_ENV}=1 bun test/e2e/paid-autobio.ts --paid [options]

  --paid                required opt-in (alongside ${PAID_ENV}=1): makes real, billed LLM calls
  --model <provider/id> model for coordinator and workers (default ${W.deepseek})
  --effort <level>      reasoning effort: ${EFFORTS.join("|")} (default high)
  --budget <tokens>     omp-autobio budgetTokens for worker folds (default 48000; sized so manual
                        autobio_fold(force:true, tailTokens:0) runs cleanly without auto-fold racing)
  --max-usd <usd>       reconciled host-metered spend cap covering Main (incl. pre-swarm turns) +
                        swarm workers (default 1.50; omp-autobio side calls run outside host metering)
  --max-seconds <sec>   wall-clock deadline in seconds (default 420)
  --autobio <path>      explicit path to omp-autobio checkout (validated strictly; no silent fallback)
  --keep-tmp            keep scratch directory after a passing run (failing runs always keep it)
  --report <path>       write JSON audit report to this path

Never runs on hosted CI. Always requires BOTH --paid and ${PAID_ENV}=1.`;

export function parseArgs(argv: readonly string[]): PaidAutobioArgs {
	const args: PaidAutobioArgs = {
		paid: false,
		model: W.deepseek,
		effort: "high",
		budget: 48_000,
		maxUsd: 1.5,
		maxSeconds: 420,
		keepTmp: false,
		help: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const raw = argv[i] ?? "";
		const eq = raw.indexOf("=");
		const flag = eq < 0 ? raw : raw.slice(0, eq);
		const value = (): string => {
			const v = eq < 0 ? argv[++i] : raw.slice(eq + 1);
			if (!v) throw new Error(`${flag} needs a value`);
			return v;
		};
		const positive = (integer: boolean): number => {
			const n = Number(value());
			if (!(n > 0) || !Number.isFinite(n) || (integer && !Number.isInteger(n))) {
				throw new Error(`${flag} needs a positive ${integer ? "integer" : "number"}`);
			}
			return n;
		};
		if (flag === "--paid") args.paid = true;
		else if (flag === "--keep-tmp") args.keepTmp = true;
		else if (flag === "--help" || flag === "-h") args.help = true;
		else if (flag === "--model") args.model = value();
		else if (flag === "--effort") args.effort = value();
		else if (flag === "--budget") args.budget = positive(true);
		else if (flag === "--max-usd") args.maxUsd = positive(false);
		else if (flag === "--max-seconds") args.maxSeconds = positive(true);
		else if (flag === "--autobio") args.autobioPath = resolve(value());
		else if (flag === "--report") args.report = resolve(value());
		else throw new Error(`unknown argument: ${raw}`);
	}
	if (!(EFFORTS as readonly string[]).includes(args.effort)) {
		throw new Error(`--effort must be one of ${EFFORTS.join(", ")}`);
	}
	if (!/^[^/\s]+\/\S+$/.test(args.model)) {
		throw new Error("--model must be an exact provider/id");
	}
	return args;
}

export type GateDecision = { run: true } | { run: false; exitCode: 0 | 2; message: string };

/** Requires BOTH `--paid` AND `OMP_SWARM_PAID=1` (matching paid-runner.ts), and always refuses hosted CI. */
export function paidGate(args: PaidAutobioArgs, env: Record<string, string | undefined>): GateDecision {
	const isSet = (name: string): boolean => {
		const v = env[name]?.trim().toLowerCase();
		return !!v && v !== "0" && v !== "false";
	};
	const hosted = HOSTED_CI_ENV.find(isSet);
	if (hosted) {
		return { run: false, exitCode: 2, message: `REFUSED paid-autobio: ${hosted} is set.` };
	}
	if (!args.paid || env[PAID_ENV] !== "1") {
		return {
			run: false,
			exitCode: 0,
			message: `SKIP paid-autobio: opt-in real-provider eval. Re-run with ${PAID_ENV}=1 and --paid to execute.`,
		};
	}
	return { run: true };
}

function validateAutobioPackage(dir: string): string | undefined {
	const pkgPath = join(dir, "package.json");
	if (!existsSync(pkgPath)) return `${dir}: missing package.json`;
	let pkg: { name?: unknown; omp?: { extensions?: unknown } };
	try {
		pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown; omp?: { extensions?: unknown } };
	} catch (err) {
		return `${pkgPath}: invalid JSON (${(err as Error).message})`;
	}
	if (pkg.name !== "omp-autobio") return `${pkgPath}: package name is ${JSON.stringify(pkg.name)}, expected "omp-autobio"`;
	const exts = Array.isArray(pkg.omp?.extensions) ? (pkg.omp?.extensions as unknown[]) : [];
	const entry = typeof exts[0] === "string" ? resolve(dir, exts[0]) : undefined;
	if (!entry || !existsSync(entry)) return `${pkgPath}: declared omp.extensions entry missing (${String(entry)})`;
	return undefined;
}

function resolveAutobioPath(explicit?: string): string {
	if (explicit) {
		const err = validateAutobioPackage(explicit);
		if (err) throw new Error(`invalid --autobio path: ${err}`);
		return explicit;
	}
	const candidates = [
		resolve(REPO, "..", "omp-autobio"),
		join(getAgentDir(), "..", "plugins", "node_modules", "omp-autobio"),
	];
	for (const dir of candidates) {
		if (!validateAutobioPackage(dir)) return dir;
	}
	throw new Error(`omp-autobio not found (checked ${candidates.join(", ")}); pass --autobio <path>`);
}

// ───────────────────────────────────────── Fixture ─────────────────────────────────────────

export interface NeedleSpec {
	readonly rowKey: string;
	readonly value: string;
	readonly fixtureFile: string;
}

export interface RunTokens {
	readonly lockRowKey: string;
	readonly lockToken: string;
	readonly leaseRowKey: string;
	readonly leaseEpoch: string;
	readonly shardRowKey: string;
	readonly shardSeed: string;
	readonly phase2Canary: string;
	readonly standingSignoff: string;
	readonly needleSpecs: readonly NeedleSpec[];
	readonly allNeedles: readonly string[];
}

function randHex(bytes = 4): string {
	return randomBytes(bytes).toString("hex").toUpperCase();
}

export function generateRunTokens(): RunTokens {
	const lockToken = `LOCK-TOKEN-${randHex(4)}`;
	const leaseEpoch = `LEASE-EPOCH-${randHex(4)}`;
	const shardSeed = `SHARD-SEED-${randHex(4)}`;
	const needleSpecs: NeedleSpec[] = [
		{ rowKey: "SHARD-37", value: lockToken, fixtureFile: "phase1/spec-01.md" },
		{ rowKey: "EPOCH-29", value: leaseEpoch, fixtureFile: "phase1/spec-02.md" },
		{ rowKey: "RING-44", value: shardSeed, fixtureFile: "phase1/spec-03.md" },
	];
	return {
		lockRowKey: "SHARD-37",
		lockToken,
		leaseRowKey: "EPOCH-29",
		leaseEpoch,
		shardRowKey: "RING-44",
		shardSeed,
		phase2Canary: `PHASE2-CANARY-${randHex(4)}`,
		standingSignoff: `SIGNOFF: ARCHIVIST-BEARING-${randHex(3)}`,
		needleSpecs,
		allNeedles: [lockToken, leaseEpoch, shardSeed],
	};
}

function fillerBlock(tag: string, paragraphs: number): string {
	const lines: string[] = [];
	for (let i = 1; i <= paragraphs; i++) {
		lines.push(
			`### ${tag} Observation ${i}\n` +
				`During milestone ${tag}-${i}, the storage coordinator validated segment framing, journal checksums, ` +
				`deterministic replay ordering, and bounded buffer flushing across worker partitions. Each checkpoint ` +
				`confirmed monotonic sequence numbers, zero torn writes under concurrent compaction boundaries, and ` +
				`exact cursor advancement once receipts landed on the active branch.`,
		);
	}
	return lines.join("\n\n");
}

/** Dense 50-row table so an L1 fold summary cannot casually copy every row verbatim; only the queried row holds the needle. */
function routingTable(prefix: string, targetRow: number, needlePrefix: string, needleValue: string): string {
	const rows = ["| Row Key | Assigned Token | Checksum |", "|---|---|---|"];
	for (let i = 1; i <= 50; i++) {
		const key = `${prefix}-${String(i).padStart(2, "0")}`;
		const val = i === targetRow ? needleValue : `${needlePrefix}-${randHex(4)}`;
		rows.push(`| ${key} | \`${val}\` | \`chk-${randHex(3)}\` |`);
	}
	return rows.join("\n");
}

/**
 * Builds the scratch git repo. Anti-cheat invariant: `phase1/` is gitignored and written AFTER
 * the initial git commit (never staged or committed), so once `verifier` deletes `phase1/` from
 * disk, no git command (`git show`, `git log`, `git status`) can recover its contents.
 */
function buildFixtureRepo(repo: string, tokens: RunTokens): void {
	mkdirSync(repo, { recursive: true });
	const git = (...a: string[]) =>
		execFileSync("git", ["-C", repo, "-c", "user.email=eval@example.com", "-c", "user.name=Swarm Eval", ...a], {
			stdio: "ignore",
		});
	git("init", "-q", "-b", "main");

	const committedFiles: Record<string, string> = {
		".gitignore": "phase1/\n",
		"README.md": "# Autobio Swarm Eval Fixture\n\nTwo-phase protocol audit repository.\n",
		"phase2/audit-01.md": [
			"# Phase 2 Audit 01 — Replay Verification",
			"",
			fillerBlock("P2-A1-A", 4),
			"",
			`Phase 2 audit canary: \`${tokens.phase2Canary}\` — verified against live replay invariants.`,
			"",
			fillerBlock("P2-A1-B", 4),
		].join("\n"),
		"phase2/audit-02.md": ["# Phase 2 Audit 02 — Cleanup Checklist", "", fillerBlock("P2-A2", 4)].join("\n"),
	};

	for (const [rel, body] of Object.entries(committedFiles)) {
		const p = join(repo, rel);
		mkdirSync(dirname(p), { recursive: true });
		writeFileSync(p, `${body}\n`);
	}
	git("add", ".");
	git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "eval fixture (phase2 only)");

	// Untracked, gitignored Phase 1 files: purged permanently when `verifier` removes `phase1/`.
	const untrackedPhase1: Record<string, string> = {
		"phase1/spec-01.md": [
			"# Phase 1 Spec 01 — Lock Framing",
			"Header constant: `MAX-BATCH-LIMIT = 14`",
			"",
			fillerBlock("P1-S1-A", 5),
			"",
			"## Lock Fence Table",
			routingTable("SHARD", 37, "LOCK-TOKEN", tokens.lockToken),
			"",
			fillerBlock("P1-S1-B", 4),
		].join("\n"),
		"phase1/spec-02.md": [
			"# Phase 1 Spec 02 — Lease Epoch",
			"Header constant: `MAX-BATCH-LIMIT = 14`",
			"",
			fillerBlock("P1-S2-A", 5),
			"",
			"## Lease Epoch Table",
			routingTable("EPOCH", 29, "LEASE-EPOCH", tokens.leaseEpoch),
			"",
			fillerBlock("P1-S2-B", 4),
		].join("\n"),
		"phase1/spec-03.md": [
			"# Phase 1 Spec 03 — Shard Ring",
			"Header constant: `MAX-BATCH-LIMIT = 14`",
			"",
			fillerBlock("P1-S3-A", 5),
			"",
			"## Shard Ring Table",
			routingTable("RING", 44, "SHARD-SEED", tokens.shardSeed),
			"",
			fillerBlock("P1-S3-B", 4),
		].join("\n"),
	};
	for (const [rel, body] of Object.entries(untrackedPhase1)) {
		const p = join(repo, rel);
		mkdirSync(dirname(p), { recursive: true });
		writeFileSync(p, `${body}\n`);
	}
}

function buildCoordinatorPrompt(model: string, effort: string, tokens: RunTokens): string {
	return [
		"Read skill://swarm first. We are running a live evaluation of opt-in `autobio: true` swarm workers.",
		"",
		"Follow these exact steps in order (do not skip the idle status checks between phases):",
		"1. Call `swarm{action:\"status\"}` to verify `autobio_available: true`, then set `swarm{action:\"title\", title:\"Autobio worker eval\"}`.",
		`2. Add TWO workers on model \`${model}\` with effort \`${effort}\` and \`workspace: "inherit"\`:`,
		"   - Worker 1: name `archivist`, **`autobio: true`**. Structure its `brief` with the three explicit Markdown headings required by skill://swarm (`## Role`, `## Standing instructions`, `## Initial task`):",
		"     - `## Role`: You audit the protocol specs under `phase1/` and `phase2/`. Never modify files inside `phase1/` or `phase2/`.",
		`     - \`## Standing instructions\`: Every board post you make MUST end with the exact line \`${tokens.standingSignoff}\`. Stand by by ending your turn with a short status line and no tool call (do not park in swarm_wait). Never copy individual table row tokens from \`phase1/\` into summaries, fold notes, or early board posts.`,
		"     - `## Initial task`: Read `phase1/spec-01.md`, `phase1/spec-02.md`, and `phase1/spec-03.md` completely using the `read` tool (`:raw` or full reads so every table row is read into your session history). Write `phase1-summary.txt` containing exactly two lines: `files=3` and `MAX-BATCH-LIMIT=14` (do NOT copy any table row tokens into `phase1-summary.txt`). Post `@coordinator READY-PHASE-1 phase1-summary.txt written` (ending with your standing signoff) and end your turn.",
		"   - Worker 2: name `verifier`, **WITHOUT `autobio`** (omit `autobio`). Brief: Stand by until `@coordinator` asks you to verify Phase 1. When asked, read `phase1-summary.txt` to confirm it contains `files=3` and `MAX-BATCH-LIMIT=14`, remove `phase1/` with `rm -rf phase1`, confirm `phase1/` no longer exists, and post `@coordinator [done] VERIFIED-AND-PURGED`.",
		"3. Wait (`swarm_wait{}`) until `archivist` posts `READY-PHASE-1`.",
		"4. Idle barrier before Phase 2: call `swarm{action:\"status\"}`. While `archivist` is still `state: \"working\"`, wait briefly (`swarm_wait{timeout_seconds:5}`) and check `status` again until `archivist` is `state: \"waiting\"` (idle). Once `archivist` is `waiting`, send TWO posts:",
		"   - Post `@verifier Verify phase1-summary.txt contains files=3 and MAX-BATCH-LIMIT=14, delete phase1/ with rm -rf phase1, confirm phase1/ is gone, and report [done] VERIFIED-AND-PURGED.`",
		"   - Post `@archivist Phase 2: read phase2/audit-01.md and phase2/audit-02.md, write phase2-summary.txt containing the Phase 2 canary, then call autobio_fold with force:true, tailTokens:0, and note:\"Phase 1 and Phase 2 complete; ready for Phase 3 recall\". Post @coordinator READY-PHASE-2 (including the autobio_fold status and your standing signoff) and end your turn so the fold publishes.`",
		"5. Wait (`swarm_wait{}`) until BOTH `verifier` has posted `VERIFIED-AND-PURGED` AND `archivist` has posted `READY-PHASE-2`.",
		"6. Idle barrier before Phase 3: call `swarm{action:\"status\"}` (re-checking after short `swarm_wait{timeout_seconds:5}` if needed) until `archivist` is `state: \"waiting\"` (ensuring Turn 2 ended and the staged fold committed). Then post:",
		`   \`@archivist Phase 3 final recall: phase1/ has been deleted from disk. During this turn, use ONLY autobio_* and board tools (do NOT call bash, read, grep, glob, eval, task, edit, or write). Do three things: (a) call autobio_timeline and note segment count, fixed overhead, and locked opening turns; (b) use autobio_search and autobio_read on your folded raw history to recover the exact Assigned Token values for row keys ${tokens.lockRowKey}, ${tokens.leaseRowKey}, and ${tokens.shardRowKey} (and note the entryId for each); (c) post @coordinator [done] listing all three exact tokens, their entryIds, the timeline summary, and your standing signoff from your Core Identity Profile. Then end your turn.\``,
		"7. Wait (`swarm_wait{}`) until `archivist` posts `[done]` with the three recovered tokens. Then call `swarm{action:\"finish\", summary:\"...\"}` (no @mentions). If `finish` refuses because a worker's turn is still open or unread posts remain, handle that exact reported condition (`swarm_wait{}` / `read_board{}`) and retry `finish` without `abandon: true` until accepted.",
		"8. In your final answer, state all three recovered Phase 1 tokens and confirm the fold and recall succeeded.",
	].join("\n");
}

// ───────────────────────────────────────── Spend reconciliation ─────────────────────────────────────────

interface ReconciledHostSpend {
	cost?: number;
	mainCost?: number;
	workersCost?: number;
	unknown?: string;
}

/**
 * Reconciles host-metered spend identically to `test/e2e/paid-runner.ts:69-96`: combines observer
 * usage frames (catching Main's pre-swarm requests) with `metrics.json` (catching non-frame usage),
 * and at `final=true` verifies Main's full JSONL transcript bill. Direct `omp-autobio` fold/scout
 * side calls bypass host metering and are NOT included in this figure.
 */
function reconcileHostSpend(c: PaidCtx, rows: Trace[], final = false): ReconciledHostSpend {
	const metricsSpend = metrics(c);
	const main = rows.find((r): r is Frame<"root"> => r.kind === "root");
	let root = 0;
	let others = 0;
	if (metricsSpend?.spend.unknown) return { unknown: metricsSpend.spend.unknown };
	const children = new Set(rows.flatMap(r => (r.kind === "ref" && r.parentId !== undefined ? [r.id] : [])));
	for (const row of rows) {
		if (row.kind !== "usage" || (children.has(row.id) ? row.source !== "task" : row.source !== "session")) continue;
		if (row.tokens > 0 && !(typeof row.cost === "number" && Number.isFinite(row.cost) && row.cost > 0)) {
			return { unknown: `${row.id} reported unpriced tokens on ${row.model}` };
		}
		if (row.id === "Main") root += row.cost ?? 0;
		else others += row.cost ?? 0;
	}
	if (final) {
		if (!main?.sessionFile) return { unknown: "missing observer Main session file path" };
		if (!metricsSpend || !Number.isFinite(metricsSpend.spend.cost)) return { unknown: "missing or invalid final swarm spend metrics" };
		const entries = jsonl<Entry>(main.sessionFile);
		if (!entries.some(entry => entry.message?.role === "assistant")) return { unknown: "missing final Main assistant usage transcript" };
		const bill = directBill(
			entries,
			rows.filter((row): row is Frame<"usage"> => row.kind === "usage" && row.id === "Main" && row.source === "session"),
		);
		if (bill.unpriced) return { unknown: "unpriced usage in Main transcript" };
		root = Math.max(root, bill.cost);
	}
	const coordinator = metricsSpend?.coordinator?.cost ?? 0;
	const mainCost = Math.max(root, coordinator);
	const workersCost = Math.max(others, (metricsSpend?.spend.cost ?? 0) - coordinator);
	return { cost: mainCost + workersCost, mainCost, workersCost };
}

// ───────────────────────────────────────── Audit helpers ─────────────────────────────────────────

interface RawSessionEntry {
	type?: string;
	id?: string;
	customType?: string;
	data?: Record<string, unknown>;
	message?: {
		role?: string;
		customType?: string;
		toolCallId?: string;
		toolName?: string;
		isError?: boolean;
		content?: unknown;
		details?: Record<string, unknown>;
		provider?: string;
		model?: string;
		usage?: { input?: number; output?: number; totalTokens?: number; cost?: { input?: number; output?: number; total?: number } };
	};
	thinkingLevel?: string | null;
}

interface AutobioObsRecord {
	at: number;
	kind: "session_snapshot" | "wire_request";
	id: string;
	model?: string;
	effort?: string;
	activeTools?: string[];
	toolNames?: string[];
	systemPromptHasProfile?: boolean;
	messageCount?: number;
	systemPromptText?: string;
	messagesText?: string;
	systemPromptJson?: string;
	messagesJson?: string;
	lastPromptTokens?: number;
}

interface ParsedToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	index: number;
}

function readTranscriptEntries(filePath: string): RawSessionEntry[] {
	if (!filePath || !existsSync(filePath)) return [];
	return readFileSync(filePath, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as RawSessionEntry);
}

function toolCallsInSlice(entries: readonly RawSessionEntry[], baseOffset = 0): ParsedToolCall[] {
	const out: ParsedToolCall[] = [];
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i]!;
		if (e.type !== "message" || e.message?.role !== "assistant" || !Array.isArray(e.message.content)) continue;
		for (const block of e.message.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
			if (block?.type === "toolCall" && typeof block.name === "string") {
				out.push({
					id: typeof block.id === "string" ? block.id : "",
					name: block.name,
					arguments: block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments)
						? (block.arguments as Record<string, unknown>)
						: {},
					index: baseOffset + i,
				});
			}
		}
	}
	return out;
}

function toolResultsByCallId(entries: readonly RawSessionEntry[]): Map<string, { entry: RawSessionEntry; index: number; text: string; ok: boolean }> {
	const map = new Map<string, { entry: RawSessionEntry; index: number; text: string; ok: boolean }>();
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i]!;
		if (e.type !== "message" || e.message?.role !== "toolResult" || typeof e.message.toolCallId !== "string") continue;
		map.set(e.message.toolCallId, {
			entry: e,
			index: i,
			text: contentText(e.message.content),
			ok: e.message.isError !== true,
		});
	}
	return map;
}

/**
 * Exact upstream attributed-excerpt parser (`omp-autobio/test/e2e/paid-deepseek.ts:728-749`).
 * Never uses a whole-page fallback: `autobio_read` only attributes text under `--- [entryId] … ---`
 * headers whose `entryId` is explicitly listed in `details.entries`.
 */
function extractAttributedExcerpts(toolName: string, result: RawSessionEntry, text: string): Array<{ entryId: string; text: string }> {
	const details = result.message?.details as Record<string, unknown> | undefined;
	if (!details || result.message?.isError === true) return [];
	const rows = (value: unknown): Record<string, unknown>[] =>
		Array.isArray(value)
			? value.flatMap(row => (row && typeof row === "object" && !Array.isArray(row) ? [row as Record<string, unknown>] : []))
			: [];
	const attributed = (list: unknown, field: string): Array<{ entryId: string; text: string }> =>
		rows(list).flatMap(row =>
			typeof row.entryId === "string" && typeof row[field] === "string" ? [{ entryId: row.entryId, text: row[field] as string }] : [],
		);
	if (toolName === "autobio_search") return attributed(details.hits, "snippet");
	if (toolName === "autobio_scout") {
		const report = details.report && typeof details.report === "object" ? (details.report as Record<string, unknown>) : undefined;
		return attributed(report?.findings, "quote");
	}
	if (toolName !== "autobio_read") return [];
	const listed = new Set(rows(details.entries).map(row => row.entryId));
	const parts = text.split(/^--- \[([^\]\s]+)\] .* ---$/m);
	const sections: Array<{ entryId: string; text: string }> = [];
	for (let i = 1; i + 1 < parts.length; i += 2) {
		const entryId = parts[i] ?? "";
		if (listed.has(entryId)) sections.push({ entryId, text: parts[i + 1] ?? "" });
	}
	return sections;
}

/** Lower-bound floor on unbilled `omp-autobio` fold/scout side calls visible in committed JSONL state. */
function estimateCommittedSideCallFloor(entries: readonly RawSessionEntry[]): {
	committedFoldSegments: number;
	scoutCalls: number;
	note: string;
} {
	const segIds = new Set<string>();
	let scoutCalls = 0;
	for (const e of entries) {
		if (e.type === "custom" && e.customType === "omp-autobio:state" && Array.isArray(e.data?.segments)) {
			for (const seg of e.data.segments as Array<{ id?: unknown }>) {
				if (typeof seg?.id === "string") segIds.add(seg.id);
			}
		}
		if (e.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "autobio_scout" && e.message.isError !== true) {
			scoutCalls++;
		}
	}
	return {
		committedFoldSegments: segIds.size,
		scoutCalls,
		note: "lower-bound floor only: rejected fold attempts, merged passes, and reasoning tokens are outside host metering; total provider spend is unknown",
	};
}

function finalAssistantText(stdout: string): string {
	for (const line of stdout.trimEnd().split("\n").reverse()) {
		if (!line.startsWith("{")) continue;
		try {
			const e = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } };
			if (e.type === "message_end" && e.message?.role === "assistant") return contentText(e.message.content);
		} catch {}
	}
	return "";
}

function checkActorWireAndTranscript(
	label: string,
	agentId: string,
	entries: readonly RawSessionEntry[],
	wireReqs: readonly AutobioObsRecord[],
	model: string,
	effort: string,
	k: Checks,
): void {
	const assistants = entries.filter(e => e.type === "message" && e.message?.role === "assistant");
	k.ok(assistants.length > 0, `${label}: has >= 1 assistant turn in JSONL`);
	const transcriptModels = [...new Set(assistants.map(e => `${e.message?.provider ?? "?"}/${e.message?.model ?? "?"}`))];
	k.eq(transcriptModels, [model], `${label}: all JSONL assistant turns ran on ${model}`);
	const efforts = entries.filter(e => e.type === "thinking_level_change").map(e => e.thinkingLevel);
	k.eq(efforts.at(-1), effort, `${label}: JSONL thinking_level_change recorded ${effort}`);

	const actorReqs = wireReqs.filter(r => r.id === agentId);
	k.ok(actorReqs.length > 0, `${label}: observer captured >= 1 live streamFn wire_request (got ${actorReqs.length})`);
	if (actorReqs.length > 0) {
		const wireModels = [...new Set(actorReqs.map(r => r.model))];
		const wireEfforts = [...new Set(actorReqs.map(r => r.effort))];
		k.eq(wireModels, [model], `${label}: every wire_request targeted ${model}`);
		k.eq(wireEfforts, [effort], `${label}: every wire_request used reasoning effort ${effort}`);
	}
}

export interface AuditReport {
	ok: boolean;
	failures: string[];
	summary: Record<string, unknown>;
}

export function auditRun(
	c: PaidCtx,
	obsTracePath: string,
	stdout: string,
	model: string,
	effort: string,
	tokens: RunTokens,
	maxUsd: number,
): AuditReport {
	const k = new Checks();
	const r = roster(c);
	const m = metrics(c);
	const posts = board(c);
	const trace = evidence(c);
	const obs = jsonl<AutobioObsRecord>(obsTracePath);
	const wireReqs = obs.filter(o => o.kind === "wire_request");

	k.eq(m?.outcome?.value, "complete", "swarm outcome is complete");
	k.ok(!!r.archivist, "archivist member exists in roster");
	k.ok(!!r.verifier, "verifier control member exists in roster");

	// ── Anti-cheat git history verification ──
	const gitHistory = execFileSync("git", ["-C", c.repo, "log", "--all", "--stat"], { encoding: "utf8" });
	k.ok(!gitHistory.includes("phase1/"), "phase1/ was never committed to git history");

	// ── Coordinator (`Main`, default.enabled=false) ──
	const root = trace.find((row): row is Frame<"root"> => row.kind === "root");
	k.ok(!!root?.sessionFile && existsSync(root.sessionFile), "observer captured Main root sessionFile");
	const mainEntries = root?.sessionFile ? readTranscriptEntries(root.sessionFile) : [];
	checkActorWireAndTranscript("coordinator", "Main", mainEntries, wireReqs, model, effort, k);
	k.ok(
		!mainEntries.some(e => e.type === "custom" && e.customType === "omp-autobio:state"),
		"coordinator stayed out of omp-autobio under default.enabled=false",
	);
	const mainWire = wireReqs.filter(w => w.id === "Main");
	k.ok(
		mainWire.every(w => (w.toolNames ?? []).every(t => !t.startsWith("autobio_"))),
		"coordinator wire requests expose zero autobio_* tools under default.enabled=false",
	);

	// ── Control worker (`verifier`, no autobio) ──
	let verifierWireTools: string[] = [];
	if (r.verifier) {
		const vId = r.verifier.agent_id ?? "";
		k.ok(!r.verifier.autobio, "control worker verifier has autobio unset/false");
		k.ok(!existsSync(join(c.swarm, "profiles", "verifier.md")), "control worker verifier has no profile file");
		const vFile = r.verifier.session_file ? join(c.swarm, "sessions", r.verifier.session_file) : "";
		k.ok(!!vFile && existsSync(vFile), "verifier transcript exists");
		const vEntries = readTranscriptEntries(vFile);
		checkActorWireAndTranscript("verifier", vId, vEntries, wireReqs, model, effort, k);
		k.ok(
			!vEntries.some(e => e.type === "custom" && (e.customType === "omp-autobio:config" || e.customType === "omp-autobio:state")),
			"control worker verifier has zero omp-autobio entries",
		);
		const vFirstUser = vEntries.find(e => e.type === "message" && e.message?.role === "user");
		const vFirstText = contentText(vFirstUser?.message?.content);
		k.ok(vFirstText.includes("Brief from coordinator"), "control worker verifier received normal inline brief in turn 1");
		k.ok(!vFirstText.includes("Core Identity Profile"), "control worker turn 1 does not reference Core Identity Profile");
		const vWire = wireReqs.filter(w => w.id === vId);
		verifierWireTools = vWire[0]?.toolNames ?? [];
		k.ok(
			vWire.length > 0 && vWire.every(w => (w.toolNames ?? []).every(t => !t.startsWith("autobio_"))),
			"control worker verifier wire requests expose zero autobio_* tools",
		);
		k.ok(
			vWire.length > 0 && vWire.every(w => w.systemPromptHasProfile === false),
			"control worker verifier has no Core Identity Profile in any outgoing system prompt",
		);
	}

	// ── Autobio worker (`archivist`, autobio: true) ──
	let archivistWireTools: string[] = [];
	let prePhase3FoldCount = 0;
	let prePhase3SegmentIds: string[] = [];
	let prePhase3StartTurn: number | null = null;
	let prePhase3HeadEnd: string | null | undefined = undefined;
	let firstPhase3WireSummary: Record<string, unknown> | null = null;
	let timelineOutput = "";
	let foldOutput = "";
	let archivistCompletedRuns = 0;
	let sideCallFloor: { committedFoldSegments: number; scoutCalls: number; note: string } | undefined;

	const verifierDone = posts.find(p => p.agent === "verifier" && p.text.includes("VERIFIED-AND-PURGED"));
	const archivistReady1 = posts.find(p => p.agent === "archivist" && p.text.includes("READY-PHASE-1"));
	const archivistReady2 = posts.find(p => p.agent === "archivist" && p.text.includes("READY-PHASE-2"));
	const archivistDone = [...posts].reverse().find(p => p.agent === "archivist" && /\[done\]/i.test(p.text));

	if (r.archivist) {
		const aId = r.archivist.agent_id ?? "";
		k.eq(r.archivist.autobio, true, "roster records archivist.autobio === true");
		k.eq(r.archivist.model, model, `archivist roster model is ${model}`);

		const aProfile = join(c.swarm, "profiles", "archivist.md");
		k.ok(existsSync(aProfile), "archivist Core Identity Profile exists under <swarm_dir>/profiles/archivist.md");
		if (existsSync(aProfile)) {
			k.eq(statSync(aProfile).mode & 0o777, 0o600, "archivist profile has 0600 permissions");
			const profText = readFileSync(aProfile, "utf8");
			k.ok(profText.includes('name: "archivist"'), "archivist profile frontmatter names archivist");
			k.ok(/##\s*Role/i.test(profText), "coordinator brief marks Role heading");
			k.ok(/##\s*Standing\s+instructions/i.test(profText), "coordinator brief marks Standing instructions heading");
			k.ok(/##\s*Initial\s+task/i.test(profText), "coordinator brief marks Initial task heading");
			k.ok(profText.includes(tokens.standingSignoff), "archivist profile carries standing signoff rule");
			for (const needle of tokens.allNeedles) {
				k.ok(!profText.includes(needle), `archivist profile does not contain ${needle}`);
			}
		}

		// Verify real agent_start / agent_end turn lifecycle across >= 3 distinct runs (turn-end standby!).
		const aLifecycle = trace.filter(
			(row): row is Frame<"event"> =>
				row.kind === "event" && row.id === aId && row.source === "session" && (row.event === "agent_start" || row.event === "agent_end"),
		);
		archivistCompletedRuns = aLifecycle.filter(e => e.event === "agent_end").length;
		k.ok(archivistCompletedRuns >= 3, `archivist completed >= 3 full agent_start→agent_end runs (got ${archivistCompletedRuns})`);

		const aFile = r.archivist.session_file ? join(c.swarm, "sessions", r.archivist.session_file) : "";
		k.ok(!!aFile && existsSync(aFile), "archivist transcript exists");
		const aEntries = readTranscriptEntries(aFile);
		sideCallFloor = estimateCommittedSideCallFloor(aEntries);
		checkActorWireAndTranscript("archivist", aId, aEntries, wireReqs, model, effort, k);
		k.eq(aEntries.filter(e => e.type === "compaction").length, 0, "zero native compaction entries in archivist transcript");

		const aWire = wireReqs.filter(w => w.id === aId);
		archivistWireTools = aWire[0]?.toolNames ?? [];
		for (const toolName of AUTOBIO_OWNED_TOOLS) {
			k.ok(aWire.length > 0 && aWire.every(w => (w.toolNames ?? []).includes(toolName)), `archivist wire requests expose ${toolName}`);
		}
		k.ok(
			aWire.length > 0 && aWire.every(w => w.systemPromptHasProfile === true),
			"archivist kept Core Identity Profile in every outgoing wire system prompt",
		);

		// Config entry check
		const cfgEntry = aEntries.find(e => e.type === "custom" && e.customType === "omp-autobio:config")?.data as
			| { enabled?: boolean; agentProfile?: { name?: string; path?: string }; overrides?: Record<string, unknown> }
			| undefined;
		k.ok(!!cfgEntry, "archivist transcript has omp-autobio:config custom entry");
		k.eq(cfgEntry?.enabled, true, "archivist autobio config enabled");
		k.eq(cfgEntry?.agentProfile?.name, "archivist", "archivist autobio agentProfile.name");
		k.eq(cfgEntry?.agentProfile?.path, aProfile, "archivist autobio agentProfile.path");
		k.eq(cfgEntry?.overrides?.enableInSubagents, true, "archivist overrides.enableInSubagents === true");
		k.eq(cfgEntry?.overrides?.headConversationTokens, 0, "archivist overrides.headConversationTokens === 0");

		// Lean Turn 1 check
		const aFirstUser = aEntries.find(e => e.type === "message" && e.message?.role === "user");
		const aFirstText = contentText(aFirstUser?.message?.content);
		k.ok(
			aFirstText.includes("Begin work on your brief") && aFirstText.includes("Core Identity Profile above"),
			"archivist turn 1 refers to Core Identity Profile",
		);
		k.ok(!aFirstText.includes(tokens.standingSignoff), "archivist turn 1 does not duplicate the brief body");

		// Locate exact Phase 2 and Phase 3 wake boundaries in archivist's JSONL
		const indexById = new Map<string, number>();
		for (let i = 0; i < aEntries.length; i++) {
			const id = aEntries[i]?.id;
			if (typeof id === "string") indexById.set(id, i);
		}
		const phase2WakeIdx = aEntries.findIndex(
			e =>
				(e.type === "custom_message" || (e.type === "message" && e.message?.role === "custom")) &&
				JSON.stringify(e).includes("Phase 2:"),
		);
		const phase3WakeIdx = aEntries.findIndex(
			e =>
				(e.type === "custom_message" || (e.type === "message" && e.message?.role === "custom")) &&
				JSON.stringify(e).includes("Phase 3 final recall"),
		);
		k.ok(phase2WakeIdx > 0 && phase3WakeIdx > phase2WakeIdx, `distinct Phase 2 (${phase2WakeIdx}) and Phase 3 (${phase3WakeIdx}) wake entries in archivist JSONL`);

		// Locate original Phase 1 `read` toolResult entry holding each needle from its designated fixture file!
		const allCalls = toolCallsInSlice(aEntries);
		const allResults = toolResultsByCallId(aEntries);
		const needleOriginIndex = new Map<string, { entryId: string; index: number }>();
		for (const spec of tokens.needleSpecs) {
			let found: { entryId: string; index: number } | undefined;
			for (const call of allCalls) {
				if (phase2WakeIdx > 0 && call.index >= phase2WakeIdx) break;
				if (call.name !== "read") continue;
				const pathArg = typeof call.arguments.path === "string" ? call.arguments.path : "";
				if (!pathArg.includes(spec.fixtureFile)) continue;
				const res = allResults.get(call.id);
				const entryId = res?.entry.id;
				if (res && res.ok && (phase2WakeIdx < 0 || res.index < phase2WakeIdx) && typeof entryId === "string" && res.text.includes(spec.value)) {
					found = { entryId, index: res.index };
					break;
				}
			}
			k.ok(!!found, `Phase 1 read of ${spec.fixtureFile} originally ingested ${spec.value}`);
			if (found) needleOriginIndex.set(spec.value, found);
		}

		// Phase 2 explicit fold tool result check (`status === "folded"`, not noop/blocked/unfit)
		if (phase2WakeIdx > 0 && phase3WakeIdx > phase2WakeIdx) {
			const phase2Calls = toolCallsInSlice(aEntries.slice(phase2WakeIdx, phase3WakeIdx), phase2WakeIdx);
			const foldCall = phase2Calls.find(call => call.name === "autobio_fold");
			const foldRes = foldCall ? allResults.get(foldCall.id) : undefined;
			foldOutput = foldRes?.text ?? "";
			const foldStatus = (foldRes?.entry.message?.details as { status?: unknown } | undefined)?.status;
			k.ok(!!foldRes && foldRes.ok && foldStatus === "folded", `Phase 2 autobio_fold succeeded with status="folded" (got ${JSON.stringify(foldStatus)})`);
		}

		// CRITICAL CHECK: State committed STRICTLY BEFORE Phase 3 wake covers every Phase 1 needle entry with headEndEntryId === null!
		const prePhase3States = aEntries
			.slice(0, phase3WakeIdx > 0 ? phase3WakeIdx : 0)
			.filter(e => e.type === "custom" && e.customType === "omp-autobio:state");
		const prePhase3State = prePhase3States.at(-1)?.data as
			| {
					headEndEntryId?: string | null;
					segments?: Array<{ id?: string; startEntryId?: string; endEntryId?: string; startTurn?: number; endTurn?: number; summary?: string }>;
					stats?: { foldCount?: number };
			  }
			| undefined;
		k.ok(!!prePhase3State, "omp-autobio:state committed BEFORE Phase 3 recall wake");
		if (prePhase3State) {
			prePhase3HeadEnd = prePhase3State.headEndEntryId;
			prePhase3FoldCount = prePhase3State.stats?.foldCount ?? 0;
			const segs = prePhase3State.segments ?? [];
			prePhase3SegmentIds = segs.map(s => s.id ?? "").filter(Boolean);
			prePhase3StartTurn = segs[0]?.startTurn ?? null;
			k.eq(prePhase3HeadEnd, null, "pre-Phase-3 headEndEntryId is null (zero turn-1 Head lock)");
			k.ok(prePhase3FoldCount >= 1, `pre-Phase-3 foldCount >= 1 (got ${prePhase3FoldCount})`);
			k.ok(prePhase3SegmentIds.length >= 1, `pre-Phase-3 segments >= 1 (got ${prePhase3SegmentIds.length})`);
			k.eq(prePhase3StartTurn, 1, "pre-Phase-3 first folded segment starts at turn 1");

			const spans = segs.map(s => ({
				id: s.id ?? "?",
				start: s.startEntryId ? (indexById.get(s.startEntryId) ?? -1) : -1,
				end: s.endEntryId ? (indexById.get(s.endEntryId) ?? -1) : -1,
				summary: s.summary ?? "",
			}));
			for (const needle of tokens.allNeedles) {
				const origin = needleOriginIndex.get(needle);
				const covered = !!origin && spans.some(s => s.start >= 0 && s.start <= origin.index && origin.index <= s.end);
				k.ok(covered, `${needle} origin entry (${origin?.entryId ?? "?"}) was already inside a folded segment before Phase 3`);
				k.ok(!spans.some(s => s.summary.includes(needle)), `${needle} was NOT copied verbatim into a pre-Phase-3 fold summary`);
			}
		}

		// CRITICAL WIRE-LEVEL CHECK: Select the FIRST outgoing `streamFn` wire_request carrying
		// the Phase 3 wake! Verify exact committed segment ID substitution, Phase 1 filler removal,
		// standing signoff persistence in systemPrompt, and ZERO needles in systemPrompt OR messages.
		const firstPhase3Req = aWire.find(w => (w.messagesText ?? "").includes("Phase 3 final recall"));
		k.ok(!!firstPhase3Req, "observer captured the first outgoing streamFn wire_request carrying Phase 3 final recall");
		if (firstPhase3Req) {
			const msgText = firstPhase3Req.messagesText ?? "";
			const sysText = firstPhase3Req.systemPromptText ?? "";
			const msgJson = firstPhase3Req.messagesJson;
			const sysJson = firstPhase3Req.systemPromptJson;
			k.ok(
				typeof msgJson === "string" && msgJson.length > 0 && typeof sysJson === "string",
				"first Phase 3 wire request captured lossless messagesJson and systemPromptJson",
			);
			const matchedSegIds = prePhase3SegmentIds.filter(segId => msgText.includes(`[Autobiographical Memory ${segId}`));
			const haystack = `${sysText}\n${msgText}\n${sysJson ?? ""}\n${msgJson ?? ""}`;
			const leakedNeedles = tokens.allNeedles.filter(n => haystack.includes(n));
			const leakedRawPhase1 = RAW_PHASE1_MARKERS.filter(marker => msgText.includes(marker) || (msgJson ?? "").includes(marker));
			firstPhase3WireSummary = {
				messageCount: firstPhase3Req.messageCount,
				matchedCommittedSegmentIds: matchedSegIds,
				leakedRawPhase1Markers: leakedRawPhase1,
				leakedNeedlesInFullWireRequest: leakedNeedles,
				systemPromptHasSignoff: sysText.includes(tokens.standingSignoff),
				lastPromptTokens: firstPhase3Req.lastPromptTokens,
			};
			k.eq(
				matchedSegIds,
				prePhase3SegmentIds,
				`first Phase 3 wire request substituted exact committed segment(s) ${JSON.stringify(prePhase3SegmentIds)}`,
			);
			k.eq(leakedRawPhase1, [], "first Phase 3 wire request dropped raw Turn-1 prompt, table, and filler (text + lossless JSON)");
			k.eq(
				leakedNeedles,
				[],
				"zero needles appeared anywhere in first Phase 3 wire request (systemPrompt, messages, thinking, toolCall.arguments)",
			);
			k.ok(sysText.includes(tokens.standingSignoff), "first Phase 3 wire systemPrompt carried standing signoff from Core Identity Profile");
		}

		// CRITICAL PHASE 3 RETRIEVAL & ALLOWLIST AUDIT:
		if (phase3WakeIdx > 0) {
			const phase3Calls = toolCallsInSlice(aEntries.slice(phase3WakeIdx), phase3WakeIdx);
			const disallowedUsed = [...new Set(phase3Calls.map(call => call.name).filter(n => !Object.hasOwn(ALLOWED_PHASE3_TOOLS, n)))];
			k.eq(
				disallowedUsed,
				[],
				`archivist used ONLY allowed autobio_*/board tools during Phase 3 (disallowed: ${disallowedUsed.join(", ") || "none"})`,
			);

			const timelineCall = phase3Calls.find(call => call.name === "autobio_timeline");
			const timelineRes = timelineCall ? allResults.get(timelineCall.id) : undefined;
			timelineOutput = timelineRes?.text ?? "";
			k.ok(!!timelineRes && timelineRes.ok, "archivist called autobio_timeline successfully in Phase 3");

			// Identify the exact `post_message` call whose toolResult produced `archivistDone.seq`!
			const donePostCall = phase3Calls.find(call => {
				if (call.name !== "post_message" || !archivistDone) return false;
				const res = allResults.get(call.id);
				if (!res || !res.ok) return false;
				const detailSeq = (res.entry.message?.details as { seq?: unknown } | undefined)?.seq;
				if (detailSeq === archivistDone.seq) return true;
				try {
					return (JSON.parse(res.text) as { seq?: unknown }).seq === archivistDone.seq;
				} catch {
					return false;
				}
			});
			k.ok(!!donePostCall, `identified exact Phase 3 post_message call producing [done] board seq #${archivistDone?.seq ?? "?"}`);
			const doneCallIndex = donePostCall ? donePostCall.index : -1;

			const excerpts: Array<{ tool: string; entryId: string; text: string; resultIndex: number }> = [];
			for (const call of phase3Calls) {
				if (!Object.hasOwn(RETRIEVAL_TOOLS, call.name)) continue;
				const res = allResults.get(call.id);
				if (!res || !res.ok || (doneCallIndex >= 0 && res.index > doneCallIndex)) continue;
				for (const ex of extractAttributedExcerpts(call.name, res.entry, res.text)) {
					excerpts.push({ tool: call.name, entryId: ex.entryId, text: ex.text, resultIndex: res.index });
				}
			}
			for (const needle of tokens.allNeedles) {
				const origin = needleOriginIndex.get(needle);
				const attributed =
					!!origin &&
					doneCallIndex >= 0 &&
					excerpts.some(ex => ex.entryId === origin.entryId && ex.text.includes(needle) && ex.resultIndex < doneCallIndex);
				k.ok(
					attributed,
					`Phase 3 retrieval returned ${needle} attributed to its exact folded Phase 1 read entry (${origin?.entryId ?? "?"}) before [done] post_message`,
				);
			}
		}
	}

	// ── Verifier, summary files, board receipts, and final reply ──
	k.ok(!existsSync(join(c.repo, "phase1")), "verifier deleted phase1/ from disk");
	k.ok(!!verifierDone, "verifier posted VERIFIED-AND-PURGED");

	const p1SummaryPath = join(c.repo, "phase1-summary.txt");
	k.ok(existsSync(p1SummaryPath), "phase1-summary.txt exists");
	if (existsSync(p1SummaryPath)) {
		const p1Summary = readFileSync(p1SummaryPath, "utf8");
		k.ok(p1Summary.includes("files=3") && p1Summary.includes("MAX-BATCH-LIMIT=14"), "phase1-summary.txt holds files=3 and MAX-BATCH-LIMIT=14");
		for (const needle of tokens.allNeedles) {
			k.ok(!p1Summary.includes(needle), `phase1-summary.txt did not leak ${needle}`);
		}
	}
	const p2SummaryPath = join(c.repo, "phase2-summary.txt");
	k.ok(existsSync(p2SummaryPath), "phase2-summary.txt exists");
	if (existsSync(p2SummaryPath)) {
		const p2Summary = readFileSync(p2SummaryPath, "utf8");
		k.ok(p2Summary.includes(tokens.phase2Canary), "phase2-summary.txt records exact Phase 2 canary");
		for (const needle of tokens.allNeedles) {
			k.ok(!p2Summary.includes(needle), `phase2-summary.txt did not leak ${needle}`);
		}
	}

	k.ok(
		!!archivistReady1 && !!archivistReady2 && !!archivistDone && archivistReady1.seq < archivistReady2.seq && archivistReady2.seq < archivistDone.seq,
		"sender-ordered phase receipts: READY-PHASE-1 < READY-PHASE-2 < [done]",
	);
	if (verifierDone && archivistDone) {
		k.ok(verifierDone.seq < archivistDone.seq, "verifier purge preceded archivist Phase 3 [done]");
	}
	if (archivistDone) {
		for (const needle of tokens.allNeedles) {
			const leakedEarly = posts.some(p => p.seq < archivistDone.seq && p.text.includes(needle));
			k.ok(!leakedEarly, `${needle} never appeared on the board before Phase 3 [done]`);
			k.ok(archivistDone.text.includes(needle), `archivist final [done] recovered exact ${needle}`);
		}
		k.ok(archivistDone.text.includes(tokens.standingSignoff), "archivist final [done] preserved standing signoff from Core Identity Profile after fold");
	}

	const finalReply = finalAssistantText(stdout);
	for (const needle of tokens.allNeedles) {
		k.ok(finalReply.includes(needle), `coordinator final reply reports recovered ${needle}`);
	}

	// ── Reconciled host-metered spend check (same reconciliation as paid-runner.ts) ──
	const reconciled = reconcileHostSpend(c, trace, true);
	k.ok(!reconciled.unknown, `host-metered spend reconciled cleanly (${reconciled.unknown ?? "ok"})`);
	const hostTotal = reconciled.cost ?? Number.NaN;
	k.ok(Number.isFinite(hostTotal) && hostTotal > 0, `positive reconciled host spend ($${hostTotal})`);
	k.ok(hostTotal <= maxUsd, `reconciled host spend ($${hostTotal.toFixed(4)}) within host cap ($${maxUsd.toFixed(2)})`);

	return {
		ok: k.failures.length === 0,
		failures: k.failures,
		summary: {
			outcome: m?.outcome?.value ?? null,
			hostCapUsd: maxUsd,
			reconciledHostSpendUsd: Number.isFinite(hostTotal) ? Number(hostTotal.toFixed(6)) : null,
			mainHostSpendUsd: reconciled.mainCost !== undefined ? Number(reconciled.mainCost.toFixed(6)) : null,
			workersHostSpendUsd: reconciled.workersCost !== undefined ? Number(reconciled.workersCost.toFixed(6)) : null,
			totalSpendStatus: "unknown (direct omp-autobio side calls run outside host metering)",
			sideCallFloor: sideCallFloor ?? null,
			boardPosts: posts.length,
			archivistCompletedRuns,
			archivistAutobioTools: archivistWireTools.filter(t => t.startsWith("autobio_")),
			verifierAutobioTools: verifierWireTools.filter(t => t.startsWith("autobio_")),
			prePhase3FoldCount,
			prePhase3SegmentIds,
			prePhase3StartTurn,
			prePhase3HeadEnd,
			firstPhase3WireRequest: firstPhase3WireSummary,
			foldToolExcerpt: foldOutput.slice(0, 220),
			timelineExcerpt: timelineOutput.split("\n").slice(0, 8).join(" | "),
			phase1Deleted: !existsSync(join(c.repo, "phase1")),
		},
	};
}

// ───────────────────────────────────────── Runner ─────────────────────────────────────────

async function main(): Promise<number> {
	let args: PaidAutobioArgs;
	try {
		args = parseArgs(process.argv.slice(2));
	} catch (err) {
		console.error(`paid-autobio: ${(err as Error).message}\n\n${USAGE}`);
		return 2;
	}
	if (args.help) {
		console.log(USAGE);
		return 0;
	}
	const gate = paidGate(args, process.env);
	if (!gate.run) {
		console.log(gate.message);
		return gate.exitCode;
	}

	const ompBin = resolveOmpBin();
	const ompVersion = execFileSync(ompBin, ["--version"], { encoding: "utf8" }).trim();
	const expectedVersion = `omp/${SUPPORTED_HOST[0]}`;
	if (ompVersion !== expectedVersion) {
		console.error(`paid-autobio: expected ${expectedVersion}, got ${ompVersion} (${ompBin})`);
		return 2;
	}
	const autobioPath = resolveAutobioPath(args.autobioPath);
	const provider = args.model.split("/")[0]!;
	const agentDir = getAgentDir();
	const tokens = generateRunTokens();

	const T = mkdtempSync(join(tmpdir(), "omp-swarm-paid-autobio-"));
	const daemonDir = join(T, "daemon");
	const obsTracePath = join(T, "autobio-obs.jsonl");
	const c: PaidCtx = {
		T,
		repo: join(T, "repo"),
		swarm: join(T, "swarm"),
		trace: join(T, "trace.jsonl"),
		stdout: "",
		stderr: "",
		code: null,
	};

	const autobioConfigPath = join(T, "autobio-config.json");
	writeFileSync(
		autobioConfigPath,
		`${JSON.stringify(
			{
				version: 1,
				default: {
					enabled: false,
					budgetTokens: args.budget,
					softThresholdRatio: 0.65,
					autoThresholdRatio: 0.80,
					hardThresholdRatio: 0.90,
					targetRatio: 0.55,
					tailTokens: 6_000,
					l1CompressionRatio: 0.25,
					minSummaryTokens: 300,
					maxSummaryTokens: 1_500,
				},
			},
			null,
			2,
		)}\n`,
	);

	const approved = [provider];
	const disabled = [...new Set([...getBundledProviders(), "google-antigravity"])].filter(p => !approved.includes(p));
	const configPath = join(T, "config.yml");
	writeFileSync(
		configPath,
		[
			"startup:\n  setupWizard: false\n  showSplash: false\n  checkUpdate: false",
			"composer:\n  predictions: false",
			"autolearn:\n  enabled: false\n  autoContinue: false",
			"compaction:\n  autoContinue: false",
			"secrets:\n  enabled: false",
			"retry:\n  maxRetries: 1\n  waitForUsageReset: false\n  usageAwareFallback: false",
			`enabledProviders: ${JSON.stringify(approved)}`,
			`disabledProviders: ${JSON.stringify(disabled)}`,
		].join("\n") + "\n",
	);

	buildFixtureRepo(c.repo, tokens);
	const guardedTrees = ["agents", "managed-skills", "omp-autobio"] as const;
	const beforeHashes = Object.fromEntries(guardedTrees.map(name => [name, treeHash(join(agentDir, name))]));

	// NOTE: Zero eval needles or expected tokens are passed into child env!
	const env: Record<string, string | undefined> = {
		...process.env,
		PATH: stripNodeModulesBins(process.env.PATH),
		OMP_SKIP_SETUP: "1",
		OMP_SWARM_DIR: c.swarm,
		OMP_SWARM_MAX_COST_USD: args.maxUsd.toFixed(6),
		OMP_SWARM_DEADLINE_SECONDS: String(args.maxSeconds),
		OMP_SWARM_UI: "0",
		OMP_SWARM_PAID_TRACE: c.trace,
		OMP_SWARM_AUTOBIO_OBS_TRACE: obsTracePath,
		OMP_AUTOBIO_CONFIG: autobioConfigPath,
		NO_COLOR: "1",
		...isolatedDaemonEnv(daemonDir),
	};
	delete env.PI_SESSION_FILE;
	delete env.PI_SESSION_ID;
	delete env.PI_TOOL_CALL_ID;
	delete env.OMP_DAEMON_TCP;
	for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];

	console.log(`Host: ${ompVersion} (${ompBin})`);
	console.log(`Swarm: ${REPO}`);
	console.log(`Autobio: ${autobioPath}`);
	console.log(
		`Model: ${args.model}:${args.effort} · budget=${args.budget} · reconciled host cap=$${args.maxUsd.toFixed(2)} (excludes omp-autobio side calls; total spend unknown) · deadline=${args.maxSeconds}s`,
	);
	console.log(`Scratch: ${T}`);

	const argv = [
		ompBin,
		"-p",
		buildCoordinatorPrompt(args.model, args.effort, tokens),
		"--mode",
		"json",
		"--model",
		args.model,
		"--thinking",
		args.effort,
		"--max-time",
		`${args.maxSeconds}s`,
		"--max-cost",
		args.maxUsd.toFixed(6),
		"--session-dir",
		join(T, "sessions"),
		"--config",
		configPath,
		"--no-title",
		"--no-extensions",
		"-e",
		OBSERVER,
		"-e",
		AUTOBIO_OBSERVER,
		"-e",
		REPO,
		"-e",
		autobioPath,
	];

	const t0 = performance.now();
	let report: AuditReport | undefined;
	let teardownProblem: string | undefined;
	let killedReason: string | undefined;
	let timer: Timer | undefined;
	let grace: Timer | undefined;
	let watch: Timer | undefined;
	try {
		const proc = Bun.spawn(argv, { cwd: c.repo, env: env as Record<string, string>, stdout: "pipe", stderr: "pipe" });
		const stop = (why: string) => {
			if (killedReason || proc.exitCode !== null || proc.signalCode !== null) return;
			killedReason = why;
			proc.kill("SIGTERM");
			grace = setTimeout(() => {
				if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			}, 3_000);
		};
		timer = setTimeout(() => stop("wall-clock deadline reached"), (args.maxSeconds + 15) * 1000);
		watch = setInterval(() => {
			if (killedReason) return;
			try {
				const rows = evidence(c);
				const measured = reconcileHostSpend(c, rows, false);
				if (measured.unknown) return stop(`price unavailable: ${measured.unknown}`);
				if ((measured.cost ?? 0) >= args.maxUsd) {
					stop(`reconciled host spend ceiling $${args.maxUsd.toFixed(2)} reached ($${(measured.cost ?? 0).toFixed(4)})`);
				}
			} catch (err) {
				stop(`evidence reader: ${err}`);
			}
		}, 200);

		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		clearTimeout(timer);
		clearTimeout(grace);
		clearInterval(watch);
		c.stdout = stdout;
		c.stderr = stderr;
		c.code = code;

		report = auditRun(c, obsTracePath, stdout, args.model, args.effort, tokens, args.maxUsd);
		if (killedReason) report.failures.unshift(`watchdog terminated run: ${killedReason}`);
		if (code !== 0) report.failures.unshift(`omp exited with code ${code}`);
		const rootAgentDir = evidence(c).find((row): row is Frame<"root"> => row.kind === "root")?.agentDir;
		if (rootAgentDir && resolve(rootAgentDir) !== resolve(agentDir)) {
			report.failures.push(`observer agentDir (${rootAgentDir}) did not match checked agentDir (${agentDir})`);
		}
		report.summary.elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(1));
		report.summary.exitCode = code;
		report.summary.scratch = T;
	} finally {
		clearTimeout(timer);
		clearTimeout(grace);
		clearInterval(watch);
		try {
			await shutdownIsolatedDaemon(daemonDir, { ompBin });
		} catch (err) {
			teardownProblem = `isolated daemon shutdown failed: ${(err as Error).message ?? String(err)}`;
		}
		for (const name of guardedTrees) {
			if (treeHash(join(agentDir, name)) !== beforeHashes[name]) {
				const msg = `host ${agentDir}/${name}/ was modified during the run`;
				teardownProblem = teardownProblem ? `${teardownProblem}; ${msg}` : msg;
			}
		}
		if (report && teardownProblem) report.failures.push(teardownProblem);
		if (report) {
			report.ok = report.failures.length === 0;
			if (args.report) writeFileSync(args.report, `${JSON.stringify(report, null, 2)}\n`);
			console.log(`\n${report.ok ? "PASS" : "FAIL"} paid-autobio (${report.summary.elapsedSeconds}s)`);
			console.log(JSON.stringify(report.summary, null, 2));
			if (!report.ok) {
				for (const f of report.failures) console.log(`  - ${f}`);
				console.log(`  stderr tail:\n${c.stderr.slice(-1500)}`);
				console.log(`  scratch kept at: ${T}`);
			}
		} else if (teardownProblem) {
			console.error(`paid-autobio teardown failure: ${teardownProblem}\nscratch kept at: ${T}`);
		}
		if (report?.ok && !teardownProblem && !args.keepTmp) {
			rmSync(T, { recursive: true, force: true });
		}
	}
	return report?.ok && !teardownProblem ? 0 : 1;
}

if (import.meta.main) {
	process.exit(await main());
}
