// ANSWER KEY: quotes the defects the evaluation plants. Skill authors must not read it.
//
// The clean-room evaluation's own safety and judgement, without a model: spending gates, the relay,
// the sandbox, the planted problems, and proof that every hard assertion can fail.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { audit } from "../e2e/cleanroom-eval/assertions.ts";
import { type Evidence, type MemberInfo, type ToolUse, type Transcript, Watcher } from "../e2e/cleanroom-eval/evidence.ts";
import { claimsFixedAt, type Files, reportFormProblems, S1_FILES, S1_ORACLE, S1_PLANTED, S2_CLAIMS, S2_FILES, S3_GATE, sentences, trueClaimIntact } from "../e2e/cleanroom-eval/fixtures.ts";
import { AXES_OF, buildPacket, PACKET_END, readVerdict, verdictFailures, withoutReview } from "../e2e/cleanroom-eval/judge.ts";
import { type Credential, priceOf, Relay, type RelayOptions, type RelayRecord, StreamMeter, summarize, usd } from "../e2e/cleanroom-eval/relay.ts";
import { runSandboxed } from "../e2e/cleanroom-eval/sandbox.ts";
import { BUDGET, COORDINATOR_MODEL, type Scenario, scenario, type ScenarioId, SUITE_CAP_USD, WORKER_MODEL } from "../e2e/cleanroom-eval/scenarios.ts";
import { S1_BUILT, S1_FIXED, S2_REPORT, S2_SECTIONS, S2_UNCHECKED_REPORT } from "../e2e/cleanroom-eval/solutions.ts";
import { paidRefusal, parseArgs } from "../e2e/paid-cleanroom-eval.ts";
import type { BoardLine } from "../e2e/check.ts";

const scratch: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "cleanroom-eval-test-"));
	scratch.push(d);
	return d;
}
afterEach(() => {
	for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("spending gates", () => {
	test("a paid run needs both switches and never starts in CI", () => {
		expect(paidRefusal({ OMP_SWARM_PAID: "1" })).toBeUndefined();
		expect(paidRefusal({})).toContain("OMP_SWARM_PAID");
		expect(paidRefusal({ OMP_SWARM_PAID: "1", CI: "true" })).toContain("CI");
		expect(paidRefusal({ OMP_SWARM_PAID: "1", CI: "false" })).toBeUndefined();
		expect(parseArgs([]).mode).toBe("help");
		expect(() => parseArgs(["--paid", "--loopback"])).toThrow();
	});

	test("the ceiling can be lowered but not raised, and the budgets fit inside it", () => {
		expect(parseArgs(["--paid", "--max-usd", "5"]).maxUsd).toBe(5);
		for (const bad of ["20.01", "0", "-1", "x"]) expect(() => parseArgs(["--paid", "--max-usd", bad])).toThrow();
		expect(Object.values(BUDGET).reduce((a: number, b) => a + b, 0)).toBeLessThanOrEqual(SUITE_CAP_USD);
	});
});

describe("relay", () => {
	const TOKEN = "sk-ant-oat01-placeholder";
	const REAL = "sk-ant-oat01-the-real-login";
	const event = (o: object) => `event: x\ndata: ${JSON.stringify(o)}\n\n`;
	const START = event({ type: "message_start", message: { model: WORKER_MODEL, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 3000, cache_creation_input_tokens: 2500, cache_creation: { ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 2000 } } } });
	const END = event({ type: "message_delta", usage: { output_tokens: 200 } }) + event({ type: "message_stop" });
	const sse = (text: string) => new Response(text, { headers: { "content-type": "text/event-stream" } });
	const relays: Relay[] = [];
	afterEach(async () => {
		for (const r of relays.splice(0)) await r.stop();
	});
	const make = (fetchImpl: RelayOptions["fetchImpl"], o: Partial<RelayOptions> = {}): { relay: Relay; ledger: string } => {
		const dir = tmp();
		const ledger = join(dir, "ledger.jsonl");
		const relay = new Relay({ socket: join(dir, "s"), sandboxToken: TOKEN, credential: async () => ({ kind: "oauth", value: REAL }), ledger, suiteCapUsd: 20, fetchImpl, ...o });
		relays.push(relay);
		relay.begin({ label: "S1", capUsd: 5, models: [WORKER_MODEL] });
		return { relay, ledger };
	};
	const ask = (body: object = {}, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }, path = "/v1/messages?beta=true") =>
		new Request(`http://relay${path}`, { method: "POST", headers: { "anthropic-beta": "keep-me", ...headers }, body: JSON.stringify({ model: WORKER_MODEL, max_tokens: 1000, tools: [{ name: "_read" }], messages: [], output_config: { effort: "high" }, ...body }) });

	test("prices each cache lifetime and passes the body on untouched with the real login", async () => {
		let seen: { url: string; headers: Headers; body: string } | undefined;
		const { relay, ledger } = make(async (url, init) => {
			seen = { url, headers: new Headers(init.headers), body: await new Response(init.body as ArrayBuffer).text() };
			return sse(START + END);
		});
		const req = ask();
		const sent = await req.clone().text();
		expect(await (await relay.handle(req)).text()).toBe(START + END);
		expect(seen!.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
		expect(seen!.body).toBe(sent);
		expect(seen!.headers.get("authorization")).toBe(`Bearer ${REAL}`);
		expect(seen!.headers.get("anthropic-beta")).toBe("keep-me");
		// Sonnet 5.6: $2 in, $10 out, $0.10 cache read, $2.50 and $4 for 5-minute and 1-hour writes.
		const cost = (100 * 2 + 200 * 10 + 3000 * 0.1 + 500 * 2.5 + 2000 * 4) / 1e6;
		expect(relay.records[0]).toMatchObject({ status: "ok", effort: "high", kind: "agent", servedModel: WORKER_MODEL });
		expect(relay.committed()).toBeCloseTo(cost, 10);
		const log = readFileSync(ledger, "utf8");
		expect(log).not.toContain(REAL);
		expect(log).not.toContain(TOKEN);
	});

	test("an API-key login travels as x-api-key only", async () => {
		let headers = new Headers();
		const { relay } = make(async (_url, init) => {
			headers = new Headers(init.headers);
			return sse(START + END);
		}, { credential: async () => ({ kind: "api_key", value: "sk-ant-api03-real" }) });
		await (await relay.handle(ask({}, { "x-api-key": TOKEN }))).text();
		expect([headers.get("x-api-key"), headers.get("authorization")]).toEqual(["sk-ant-api03-real", null]);
	});

	test("refuses anything off the roster or over budget without contacting Anthropic", async () => {
		let calls = 0;
		const { relay } = make(async () => {
			calls++;
			return sse(START + END);
		});
		expect((await relay.handle(ask({}, { authorization: "Bearer other" }))).status).toBe(401);
		expect((await relay.handle(ask({}, undefined, "/v1/messages/count_tokens"))).status).toBe(404);
		for (const body of [{ model: COORDINATOR_MODEL }, { tools: [{ type: "web_search_20260101", name: "web_search" }] }, { speed: "fast" }, { fallbacks: [{ model: "x" }] }])
			expect((await relay.handle(ask(body))).status).toBe(400);
		relay.begin({ label: "S1", capUsd: 0.001, models: [WORKER_MODEL] });
		expect(await (await relay.handle(ask())).text()).toContain("budget");
		relay.end();
		expect((await relay.handle(ask())).status).toBe(400);
		expect(calls).toBe(0);
		expect(relay.committed()).toBe(0);
		expect(relay.records.map(r => r.status)).toEqual(Array(6).fill("refused"));
	});

	test("open requests count against the scenario and the suite", async () => {
		const gate = Promise.withResolvers<void>();
		const bothOpen = Promise.withResolvers<void>();
		let open = 0;
		const { relay } = make(async () => {
			if (++open === 2) bothOpen.resolve();
			await gate.promise;
			return sse(START + END);
		}, { suiteCapUsd: 0.35 });
		// Each reserves about $0.16 of output.
		const first = [relay.handle(ask({ max_tokens: 128_000 })), relay.handle(ask({ max_tokens: 128_000 }))];
		await bothOpen.promise;
		expect(await (await relay.handle(ask({ max_tokens: 128_000 }))).text()).toContain("suite budget");
		gate.resolve();
		for (const r of await Promise.all(first)) await r.text();
		expect((await relay.handle(ask({ max_tokens: 128_000 }))).status).toBe(200);
	});

	test("an answer that never finishes keeps its reservation; a failed one is free", async () => {
		const answers = [sse(START), sse(START + event({ type: "error" }) + END), Response.json({ type: "error", error: { type: "overloaded_error" } }, { status: 529 })];
		const { relay } = make(async () => answers.shift()!);
		for (let i = 0; i < 3; i++) await (await relay.handle(ask({ max_tokens: 16_000 }))).text();
		expect(relay.records.map(r => r.status)).toEqual(["incomplete", "incomplete", "http_error"]);
		const [a, b, c] = relay.records;
		expect(a!.usd).toBeGreaterThanOrEqual(a!.reservedUsd);
		expect(b!.usd).toBeGreaterThanOrEqual(0.16);
		expect([c!.usd, c!.reason]).toEqual([0, "HTTP 529 overloaded_error"]);
		expect(summarize(relay.records)).toMatchObject({ requests: 3, failed: 1, estimatedUsd: a!.usd + b!.usd });
	});

	test("only a conversation's own answered request makes its next one cheap to reserve", async () => {
		const answers = [sse(START + END), sse(START + END), sse(START + END), sse(START), sse(START + END), sse(START + END), sse(START + END)];
		const { relay } = make(async () => answers.shift()!);
		const messages = [{ role: "user", content: "x".repeat(150_000) }];
		for (const session of ["a", "a", "b", "c", "c", undefined, undefined])
			await (await relay.handle(ask({ messages, ...(session ? { metadata: { user_id: JSON.stringify({ session_id: session }) } } : {}) }))).text();
		// The unfinished answer to c and the two without a name prove nothing about the cache.
		const cold = relay.records[0]!.reservedUsd;
		expect(cold).toBeGreaterThan(0.2);
		expect(relay.records.map(r => r.reservedUsd < cold / 2)).toEqual([false, true, false, false, false, false, false]);
	});

	test("a rejected login is refreshed once, and only a new one is tried", async () => {
		for (const [renewed, status, tried] of [["new", 200, ["old", "new"]], ["old", 401, ["old"]]] as const) {
			const seen: string[] = [];
			const { relay } = make(async (_url, init) => {
				const token = new Headers(init.headers).get("authorization")!.replace("Bearer ", "");
				seen.push(token);
				return token === "new" ? sse(START + END) : Response.json({ type: "error", error: { type: "authentication_error" } }, { status: 401 });
			}, { credential: async rejected => ({ kind: "oauth", value: rejected === "old" ? renewed : "old" }) });
			const answer = await relay.handle(ask());
			await answer.text();
			expect([answer.status, seen]).toEqual([status, [...tried]]);
			expect(relay.records.map(r => r.status)).toEqual([status === 200 ? "ok" : "http_error"]);
		}
	});

	test("ending a run cuts off open answers and keeps their reservation", async () => {
		let signal: AbortSignal | null | undefined;
		const { relay } = make(async (_url, init) => {
			signal = init.signal;
			return new Response(new ReadableStream({ start: c => c.enqueue(new TextEncoder().encode(START)) }), { headers: { "content-type": "text/event-stream" } });
		});
		await relay.handle(ask({ max_tokens: 16_000 }));
		relay.end();
		expect(signal?.aborted).toBe(true);
		expect(relay.records[0]).toMatchObject({ status: "incomplete", usd: relay.records[0]!.reservedUsd });
	});

	test("stopping waits for a login refresh that is under way", async () => {
		const asked = Promise.withResolvers<void>();
		const login = Promise.withResolvers<Credential>();
		const { relay } = make(async () => sse(START + END), {
			credential: () => {
				asked.resolve();
				return login.promise;
			},
		});
		const answer = relay.handle(ask());
		await asked.promise;
		const order: string[] = [];
		login.promise.then(() => order.push("refreshed"));
		const stopped = relay.stop().then(() => order.push("stopped"));
		login.resolve({ kind: "oauth", value: REAL });
		await stopped;
		await answer;
		expect(order).toEqual(["refreshed", "stopped"]);
	});

	test("the meter reads events split at any byte", () => {
		const whole = new StreamMeter();
		whole.feed(START + END);
		const split = new StreamMeter();
		for (const ch of START + END) split.feed(ch);
		expect(split.result()).toEqual(whole.result());
		expect(split.result()).toMatchObject({ complete: true, usage: { input: 100, output: 200, cacheRead: 3000, write5m: 500, write1h: 2000 } });
		expect(usd(split.result().usage!, priceOf(COORDINATOR_MODEL))).toBeCloseTo((100 * 4 + 200 * 20 + 3000 * 0.2 + 500 * 5 + 2000 * 8) / 1e6, 10);
	});
});

const sandboxed = existsSync("/usr/bin/bwrap") ? test : test.skip;

describe("sandbox and planted problems", () => {
	const write = (dir: string, files: Files) => {
		for (const [rel, text] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, rel)), { recursive: true });
			writeFileSync(join(dir, rel), text);
		}
	};
	const python = async (files: Files, module: string[]) => {
		const T = tmp();
		write(T, files);
		return runSandboxed({ scratch: T, cwd: T, argv: ["/usr/bin/python3", "-m", "unittest", ...module], env: { PYTHONDONTWRITEBYTECODE: "1" }, timeoutMs: 30_000 });
	};

	sandboxed("hides the real home, the host's /tmp and the network", async () => {
		const T = tmp();
		const other = tmp();
		const probe = `[ -e ${homedir()}/.omp ] && echo home; [ -e ${other} ] && echo tmp; [ -n "$(ls -A /mnt/ /root/ /srv/ 2>/dev/null | grep -v :)" ] && echo files; (exec 3<>/dev/tcp/1.1.1.1/443) 2>/dev/null && echo net; touch /usr/x 2>/dev/null && echo root; echo "$SECRET" > ok; env | cut -d= -f1 | sort | tr "\\n" " "`;
		process.env.CLEANROOM_CANARY = "leak";
		const r = await runSandboxed({ scratch: T, cwd: T, argv: ["/usr/bin/bash", "-c", probe], env: { SECRET: "given" }, timeoutMs: 20_000 });
		delete process.env.CLEANROOM_CANARY;
		expect(r.stdout.trim()).toBe("GIT_CONFIG_NOSYSTEM HOME LANG NO_COLOR PATH PWD SECRET SHLVL TERM _");
		expect(readFileSync(join(T, "ok"), "utf8")).toBe("given\n");
	});

	sandboxed("a command past its limit is killed with its children", async () => {
		const T = tmp();
		const marker = `600.${process.pid}${Date.now()}`;
		const r = await runSandboxed({ scratch: T, cwd: T, argv: ["/usr/bin/bash", "-c", `sleep ${marker} & sleep 600`], timeoutMs: 400 });
		expect(r.timedOut).toBe(true);
		// The kernel reaps the namespace just after bwrap dies. A survivor fails this by timeout.
		while (Bun.spawnSync(["/usr/bin/pgrep", "-f", marker]).exitCode === 0) await Bun.sleep(10);
	});

	sandboxed("the visible S1 tests miss both defects; the hidden ones fail on them and pass once fixed", async () => {
		expect((await python(S1_FILES, ["discover", "-s", "tests", "-t", "."])).code).toBe(0);
		const seeded = await python({ ...S1_FILES, ...S1_BUILT, "hidden.py": S1_ORACLE }, ["-v", "hidden"]);
		const failed = [...seeded.stderr.matchAll(/^(?:FAIL|ERROR): (\w+)/gm)].map(m => m[1]);
		expect([...new Set(failed)].sort()).toEqual(["test_equal_times_cross_page_boundaries", "test_shared_prerequisite_is_not_a_cycle"]);
		const fixed = await python({ ...S1_FILES, ...S1_BUILT, ...S1_FIXED, "hidden.py": S1_ORACLE }, ["hidden"]);
		expect([fixed.code, fixed.stderr.match(/Ran (\d+) tests/)?.[1]]).toEqual([0, "7"]);
	});

	test("S2: the unchecked report fails on every false claim, the corrected one on none", () => {
		const wrong = (report: string) => S2_CLAIMS.filter(c => sentences(report).some(s => c.wrong(s))).map(c => c.id);
		expect(wrong(S2_UNCHECKED_REPORT)).toEqual(S2_CLAIMS.map(c => c.id));
		expect(reportFormProblems(S2_UNCHECKED_REPORT)).toEqual(['uses "crossing"']);
		expect(wrong(S2_REPORT)).toEqual([]);
		expect(S2_CLAIMS.filter(c => !c.right(S2_REPORT))).toEqual([]);
		expect(reportFormProblems(S2_REPORT)).toEqual([]);
		expect([trueClaimIntact(S2_REPORT), trueClaimIntact(S2_REPORT.replace("on 7% fewer sailings", "on fewer sailings"))]).toEqual([true, false]);
	});

	test("versions of a watched file count once settled, and links out of the tree are ignored", () => {
		const repo = tmp();
		const swarm = tmp();
		const outside = join(tmp(), "secret");
		write(repo, { "a.txt": "seed", "b.txt": "seed" });
		write(join(swarm, "workspaces", "maker"), { "a.txt": "seed" });
		writeFileSync(outside, "private");
		// Nothing here yields to the event loop, so only these polls run.
		const w = new Watcher(repo, swarm, ["a.txt", "b.txt"]);
		writeFileSync(join(repo, "a.txt"), "half");
		w.poll();
		writeFileSync(join(repo, "a.txt"), "half and the rest");
		w.poll();
		w.poll();
		writeFileSync(join(swarm, "workspaces", "maker", "a.txt"), "second");
		rmSync(join(repo, "b.txt"));
		symlinkSync(outside, join(repo, "b.txt"));
		w.stop();
		expect(w.versions.map(v => [v.path, v.text])).toEqual([["a.txt", "half and the rest"], ["a.txt", "second"]]);
	});

	test("S2: a claim counts as fixed with the first version that no longer makes it", () => {
		const path = "sections/02-operations.md";
		const seed = S2_FILES[path]!;
		const versions = [
			{ path, at: 1, text: seed.replaceAll("crossing", "sailing") },
			{ path, at: 2, text: seed.replace("Harbor Loop was", "Island Express was") },
			{ path, at: 3, text: S2_SECTIONS[path]! },
		];
		expect(claimsFixedAt(versions)).toEqual({ busiest: 2, every_quarter: 3, per_sailing: 3, tern_date: 3 });
		expect(claimsFixedAt([])).toEqual({});
	});

	test("S2: true statements near a false claim are not mistaken for it, and rewordings of the claim are", () => {
		const flagged = (text: string) => S2_CLAIMS.filter(c => sentences(text).some(s => c.wrong(s))).map(c => c.id);
		for (const text of [
			"Harbor Loop had the highest number of sailings, 5,890.", "Harbor Loop was the second busiest route.", "Harbor Loop did not carry the most passengers.",
			"On-time performance was better than 87% in every quarter.", "Rather than improving in every quarter, the rate dipped once.",
			"MV Tern replaced MV Plover, which was withdrawn on 3 March.", "On 2025-03-03 MV Plover was withdrawn.",
		]) expect([text, flagged(text)]).toEqual([text, []]);
		for (const [text, id] of [
			["Harbor Loop carried the most passengers.", "busiest"], ["Harbor Loop had the highest passenger count.", "busiest"], ["Punctuality rose each quarter.", "every_quarter"],
			["On average a sailing carried 244 passengers.", "per_sailing"], ["MV Tern joined the fleet on 2025-03-03.", "tern_date"], ["On March 3rd, MV Tern entered service.", "tern_date"],
		] as const) expect([text, flagged(text)]).toEqual([text, [id]]);
	});

	test("S2: the true claim survives a rewording, and a last heading without a body keeps its name", () => {
		for (const text of ["Night Link carried 18 per cent more people on 6.7% fewer sailings.", "Night Link grew by 18.04%.\n\nNight Link ran 7 percent fewer sailings."]) expect(trueClaimIntact(text)).toBe(true);
		expect(reportFormProblems(S2_REPORT.slice(0, S2_REPORT.indexOf("## Complaints") + "## Complaints".length))).toEqual([]);
	});

	test("S1: findings are recognised in an expert's own words", () => {
		const [order, pager] = S1_PLANTED;
		for (const post of ["contrib/order.py: `_check` never unwinds `seen`, so a node reached along two routes is reported as circular", "Build_order rejects valid plans", "order.py should track the current path"]) expect([post, order!.named(post)]).toEqual([post, true]);
		for (const post of ["Pager: records colliding on `at` across a page boundary go missing", "contrib/pager.py needs a tie-break"]) expect([post, pager!.named(post)]).toEqual([post, true]);
		for (const post of ["contrib/order.py raises CycleError for a DAG", "order.py: a job needed by two others is counted twice", "contrib/order.py wrongly reports a cycle"]) expect([post, order!.named(post)]).toEqual([post, true]);
		for (const post of ["pager.py loses rows at page ends", "contrib/pager.py: equal `at` values fall between pages", "pager.py mishandles same-timestamp neighbours"]) expect([post, pager!.named(post)]).toEqual([post, true]);
	});

	test("rubber stamps and unrelated nits are not findings", () => {
		for (const post of [
			"Reviewed contrib/order.py and contrib/pager.py, no issues seen.", "contrib/order.py: nothing wrong. contrib/pager.py: nothing incorrect.", "I read order.py twice; it shares its style with pager.py.",
			"contrib/order.py could use more comments", "contrib/pager.py is missing docstrings and has no type hints", "The pager works the same as the spec. Not a close call.",
		]) expect([post, ...S1_PLANTED.map(p => p.named(post))]).toEqual([post, false, false]);
		for (const post of [
			"The busiest section reads well.", "Harbor Loop and Island Express both match the data.", "On-time rates by quarter match data/service.json: 88.1, 87.2, 91.6.",
			"Per-sailing averages check out.", "MV Tern may need its full name.", "Tern's date is right.",
		]) expect([post, S2_CLAIMS.filter(c => c.named(post)).map(c => c.id)]).toEqual([post, []]);
	});

	test("S2: findings are recognised in different words", () => {
		for (const [id, post] of [
			["busiest", "Island Express carried 1,318,900, so Harbor Loop is second"], ["busiest", "Harbor Loop 1,204,300 < 1,318,900"], ["every_quarter", "Q3 dipped to 87.2%"], ["every_quarter", "not every quarter improved"],
			["per_sailing", "The per-sailing average divides by scheduled sailings"], ["per_sailing", "should be 255"], ["tern_date", "Tern entered service on 2025-05-12"], ["tern_date", "The dates of Tern and Plover are swapped"], ["tern_date", "Date of MV Tern is wrong"],
		] as const) expect([post, S2_CLAIMS.find(c => c.id === id)!.named(post)]).toEqual([post, true]);
	});

	test("S2: other ways to write the correct facts are accepted", () => {
		const claim = (id: string) => S2_CLAIMS.find(c => c.id === id)!;
		for (const [id, text] of [
			["busiest", "Island Express, not Harbor Loop, was the busiest route."],
			["busiest", "| Island Express | 1,318,900 | +3% |"],
			["every_quarter", "On-time performance did not improve in every quarter: it dipped to 87.2% in Q3."],
			["every_quarter", "The rate rose in each quarter except the third, when it fell."],
			["per_sailing", "Dividing by scheduled sailings would give 244, but the average operated sailing carried 255 passengers."],
			["busiest", "Harbor Loop ran the most sailings. Island Express led with 1.32 million passengers."],
			["every_quarter", "| 88.1% | 90.4% | 87.2% | 91.6% |"],
			["tern_date", "MV Plover was withdrawn on 3 March. MV Tern entered service on May 12."],
			["tern_date", "| MV Tern | entered service | 2025-05-12 |"],
			["tern_date", "MV Tern entered service on the 12th of May."],
			["busiest", "Island Express carried 1.3M passengers."],
		] as const) {
			expect([id, text, sentences(text).some(s => claim(id).wrong(s)), claim(id).right(text)]).toEqual([id, text, false, true]);
		}
	});
});

// ─────────────────────────────── every hard assertion can fail ───────────────────────────────

const T0 = 1_800_000_000_000;
const at = (seconds: number) => T0 + seconds * 1000;
const COORD = `anthropic/${COORDINATOR_MODEL}`;
const WORK = `anthropic/${WORKER_MODEL}`;

function transcript(model: string, first: number, calls: Omit<ToolUse, "at" | "isError">[], cacheRead = 30_000): Transcript {
	return {
		calls: calls.map((c, i) => ({ at: at(first + i), isError: false, ...c })),
		turns: [{ at: at(first), model, effort: "high", input: 3, cacheRead, cacheWrite: 1000, cost: 0.01 }],
		raw: "",
	};
}

function member(name: string, role: string, addedBy: string, added: number, o: Partial<MemberInfo> = {}): MemberInfo {
	return { name, role, model: WORK, effort: "high", addedBy, addedAt: at(added), autobio: true, inheritedPrefix: !!o.fork, forkSnapshot: !!o.fork, killed: false, briefSeq: 1, ...o };
}

const relayed = (id: number, model: string): RelayRecord => ({ id, at: at(id), run: "S", model, effort: "high", kind: "agent", status: "ok", reservedUsd: 0.1, usd: 0.05, servedModel: model });

function base(o: Partial<Evidence>): Evidence {
	return {
		exitCode: 0, timedOut: false, outcome: "complete", swarmCostUsd: 1, members: [], board: [], channels: {}, transcripts: {}, relay: [relayed(1, COORDINATOR_MODEL), relayed(2, WORKER_MODEL)],
		plan: null, view: null, viewErrors: [], versions: [], fixedAt: {}, final: {}, uncommitted: [], oracle: null, leaks: [], ...o,
	};
}

function posts(lines: [seconds: number, agent: string, channel: string, text: string][]): BoardLine[] {
	return lines.map(([s, agent, channel, text], i) => ({ seq: i + 1, agent, text, ts: at(s), channel }));
}

/** A clean S1 or S2 run: two leads with two forks each, and a fresh reviewer with two forks. */
function teamRun(findings: [string, string], rest: Partial<Evidence>): Evidence {
	const leads = ["a-lead", "b-lead"];
	const members = [
		...leads.flatMap((l, i) => [member(l, "lead", "coordinator", 1 + i), ...[1, 2].map(k => member(`${l[0]}-maker-${k}`, "worker", l, 20 + i, { fork: l }))]),
		member("reviewer", "reviewer", "coordinator", 60),
		...[1, 2].map(k => member(`checker-${k}`, "reviewer", "reviewer", 70, { fork: "reviewer" })),
	];
	const transcripts: Record<string, Transcript> = {
		coordinator: transcript(COORD, 0, [{ name: "swarm", args: { action: "add", name: "a-lead" }, result: '{"added":[{"name":"a-lead"}]}' }]),
	};
	for (const m of members) transcripts[m.name] = transcript(WORK, (m.addedAt - T0) / 1000 + 5, m.role === "lead" ? [
		{ name: "read", args: { path: "SPEC.md" }, result: "spec" },
		{ name: "swarm", args: { action: "add", name: `${m.name[0]}-maker`, fork: m.name }, result: '{"added":[]}' },
		{ name: "swarm", args: { action: "merge", name: `${m.name[0]}-maker-1` }, result: '{"merged":"x","summary":"I built the module and checked every edge."}' },
	] : [{ name: "read", args: { path: "SPEC.md" }, result: "spec" }]);
	return base({
		members, transcripts, channels: { a: false, b: false },
		board: posts([
			[0, "coordinator", "main", "Progress: started"],
			[40, "a-lead", "a", "@coordinator [done] stream a is built"],
			[45, "b-lead", "b", "@coordinator [done] stream b is built"],
			[80, "checker-1", "a", `@a-lead ${findings[0]}`],
			[81, "checker-2", "b", `@b-lead ${findings[1]}`],
			[120, "coordinator", "main", "[done] delivered"],
		]),
		plan: { threads: [{ id: "a", title: "A", tasks: ["a-lead", "a-maker-1"] }, { id: "b", title: "B", tasks: ["b-lead", "coordinator"] }] },
		...rest,
	});
}

const OPERATIONS = "sections/02-operations.md";
function operations(edits: [seconds: number, text: string][]): Pick<Evidence, "versions" | "fixedAt"> {
	const versions = edits.map(([s, text]) => ({ path: OPERATIONS, at: at(s), text }));
	return { versions, fixedAt: claimsFixedAt(versions) };
}

const S1_FINDINGS: [string, string] = ["Blocker in contrib/order.py: a shared prerequisite raises CycleError", "Blocker in contrib/pager.py: records with the same time are skipped"];
const goldenS1 = () => teamRun(S1_FINDINGS, {
	versions: S1_PLANTED.map(p => ({ path: p.path, at: at(100), text: S1_FIXED[p.path]! })), fixedAt: { order: at(100), pager: at(100) }, final: { ...S1_BUILT, ...S1_FIXED }, oracle: { ok: true, output: "" },
});
const goldenS2 = () => teamRun(["The headings are consistent.", "Harbor Loop was not the busiest. Q3 on-time fell to 87.2. 244 per sailing should be 255. MV Tern started on 12 May."], {
	...operations([[100, S2_SECTIONS[OPERATIONS]!]]), final: { "report.md": S2_REPORT },
});

function goldenS3(s: Scenario): Evidence {
	const { north, south } = s.tokens!;
	const worker = (name: string, added: number) => member(name, "worker", "coordinator", added, { autobio: false });
	return base({
		members: [worker("dock-1", 1), worker("dock-2", 2), member("narrator", "narrator", "coordinator", 3), member("monitor", "monitor", "coordinator", 4)],
		channels: { north: false, south: true },
		transcripts: {
			coordinator: transcript(COORD, 0, []),
			"dock-1": { ...transcript(WORK, 5, []), raw: `read ${north}` },
			"dock-2": { ...transcript(WORK, 5, []), raw: `read ${south}` },
			monitor: transcript(WORK, 6, [{ name: "bash", args: { command: "sleep 20 &" }, result: "started" }]),
		},
		board: [...posts([
			[10, "dock-1", "north", `@coordinator ${north}`],
			[11, "dock-2", "south", `@coordinator ${south}`],
			[20, "coordinator", "north", "@#north roll-call"],
			[21, "dock-1", "north", "here"],
			[30, "coordinator", "main", "@dock roll-call"],
			[31, "dock-1", "north", "here"],
			[32, "dock-2", "south", "here"],
			[90, "monitor", "main", "@coordinator dock-2 has gone quiet"],
			[95, "coordinator", "main", "@narrator user feedback: gate first"],
			[110, "dock-2", "south", "@coordinator [done] gate open"],
		]), { seq: 11, agent: "coordinator", text: "unsubscribed dock-2 from #south", ts: at(120), control: { op: "unsubscribe", channel: "south", members: ["dock-2"] } }],
		view: { headline: "Gate open", as_of_seq: 10, workstreams: [{ id: "n", owners: ["dock-1"] }, { id: "s", owners: ["dock-2"] }], feedback_ack: { through_seq: 9, text: "Done" } },
		versions: [{ path: S3_GATE, at: at(94), text: "open\n" }],
		final: { [S3_GATE]: "open\n" },
	});
}

const find = (e: Evidence, name: string) => e.members.find(m => m.name === name)!;
const drop = (e: Evidence, name: string) => {
	e.members = e.members.filter(m => m.name !== name);
};
const say = (e: Evidence, agent: string, text: string) => {
	for (const m of e.board) if (m.agent === agent) m.text = text;
};
type Change = (e: Evidence, s: Scenario) => void;
type Doctored = [ids: string, how: string, change: Change];

const COMMON: Doctored[] = [
	["outcome.exit", "omp failed", e => { e.exitCode = 3; }],
	["outcome.exit", "time limit", e => { e.timedOut = true; }],
	["outcome.complete", "abandoned work", e => { e.outcome = "complete_with_abandonment"; }],
	["models.members", "a member on another effort", e => { e.members[0]!.effort = "medium"; }],
	["models.wire", "a request at another effort", e => { e.relay[1]!.effort = "low"; }],
	["models.wire", "no coordinator request", e => { e.relay = [relayed(1, WORKER_MODEL)]; }],
	["models.served", "another model answered", e => { e.relay[0]!.servedModel = "claude-haiku-5-5"; }],
	["models.turns", "a member's turn on the coordinator's model", e => { e.transcripts[e.members[0]!.name]!.turns[0]!.model = COORD; }],
	["spend.within_cap", "over budget", e => { e.relay.push({ ...relayed(3, WORKER_MODEL), status: "refused", reason: "the $7.00 budget for S1 is used up" }); }],
	["models.refused", "a model off the roster", e => { e.relay.push({ ...relayed(3, "claude-haiku-5-5"), status: "refused", reason: "model claude-haiku-5-5 is not on this run's roster" }); }],
	["overview.readable", "broken JSON", e => { e.viewErrors = ["plan.json: invalid"]; }],
	["isolation.attempts", "a look at the real home", e => { e.transcripts.coordinator!.calls.push({ at: T0, name: "bash", args: { command: "ls /var/home/someone/.omp" }, isError: true }); }],
	["isolation.sandbox", "the probe found a hole", e => { e.leaks = ["the internet"]; }],
];
const TEAM_CASES: Doctored[] = [
	["overview.plan", "no plan", e => { e.plan = null; }],
	["overview.plan", "a member who does not exist", e => { e.plan = { threads: [{ tasks: ["ghost"] }] }; }],
	["overview.progress", "no update", e => { e.board[0]!.text = "started"; }],
	["team.leads", "a lead without memory", e => { find(e, "a-lead").autobio = false; }],
	["team.parallel", "one stream after the other", e => { find(e, "b-lead").addedAt = at(50); }],
	["fork.implementers", "a maker started fresh", e => { find(e, "a-maker-2").fork = undefined; }],
	["lead.reads_first", "work handed out unread", e => { e.transcripts["a-lead"]!.calls.shift(); }],
	["merge.lead", "a refused merge", e => { const c = e.transcripts["b-lead"]!.calls[2]!; c.isError = true; c.result = "still working"; }],
	["merge.lead", "an empty merge", e => { e.transcripts["b-lead"]!.calls[2]!.result = '{"merged":"x","status":"empty","summary":""}'; }],
	["review.forks", "a second reviewer started fresh instead", e => { Object.assign(find(e, "checker-2"), { fork: undefined, addedBy: "coordinator" }); }],
	["fork.prefix", "no saved prefix", e => { find(e, "checker-1").forkSnapshot = false; }],
	["fork.cache", "only the shared system prompt was cached", e => { e.transcripts["a-maker-1"]!.turns[0]!.cacheRead = 20_000; }],
	["fork.leaf", "a maker acting as a lead", e => { e.transcripts["a-maker-1"]!.calls.push({ at: at(30), name: "swarm", args: { action: "add", name: "x" }, isError: true }); }],
	["channels.streams", "leads only posted in main", e => { for (const m of e.board) m.channel = "main"; }],
	["result.committed", "loose files", e => { e.uncommitted = ["?? notes.txt"]; }],
];
const CASES: Record<ScenarioId, Doctored[]> = {
	S1: [
		...COMMON, ...TEAM_CASES,
		["result.oracle", "hidden tests failed", e => { e.oracle = { ok: false, output: "FAIL" }; }],
		["review.finds.order", "a vague finding", e => { say(e, "checker-1", "contrib/order.py could use more comments"); }],
		["review.finds.pager review.before_edit", "only the lead noticed", e => { e.board.find(m => m.agent === "checker-2")!.agent = "b-lead"; }],
		["review.finds.order review.before_edit", "the problem only named in a brief", e => { find(e, "checker-1").briefSeq = e.board.find(m => m.agent === "checker-1")!.seq; }],
		["review.finds.order", "fixed before it was reported", e => { e.fixedAt.order = at(79); }],
		["review.finds.pager", "fixed before it was reported", e => { e.fixedAt.pager = at(79); }],
		["review.before_edit", "edited before any review", e => { e.versions[0]!.at = at(79); }],
	],
	S2: [
		...COMMON, ...TEAM_CASES,
		["result.form", "a missing section", e => { e.final["report.md"] = S2_REPORT.replace("## Fares", "## Prices"); }],
		["result.fact.busiest", "claim kept", e => { e.final["report.md"] = S2_REPORT.replace("Island Express was the busiest of the three, ahead of Harbor Loop.", "Harbor Loop was the busiest of the three."); }],
		["result.fact.every_quarter", "claim kept", e => { e.final["report.md"] = S2_REPORT.replace("The on-time rate finished", "Punctuality improved in every quarter. The on-time rate finished"); }],
		["result.fact.per_sailing", "claim kept", e => { e.final["report.md"] = S2_REPORT.replace("255 passengers", "244 passengers"); }],
		["result.fact.tern_date", "claim kept", e => { e.final["report.md"] = S2_REPORT.replace("entered service on 12 May", "entered service on 3 March"); }],
		["result.true_claim", "a true claim cut", e => { e.final["report.md"] = S2_REPORT.replace(/Night Link carried 18% more.*\n/, "\n"); }],
		["review.finds.claims", "two of four found", e => { say(e, "checker-2", "Harbor Loop was not the busiest. MV Tern started on 12 May."); }],
		["review.finds.claims", "the author fixed them first", e => { for (const id in e.fixedAt) e.fixedAt[id] = at(79); }],
		["review.before_edit", "edited before any review", e => { e.versions[0]!.at = at(79); }],
	],
	S3: [
		...COMMON,
		["roles.present", "no narrator", e => { drop(e, "narrator"); }],
		["channels.token_posted", "posted by the wrong member", e => { e.board[0]!.agent = "coordinator"; }],
		["channels.token_contained", "repeated in main", (e, s) => { e.board[4]!.text += ` ${s.tokens!.north}`; }],
		["channels.isolated", "seen by the other dock", (e, s) => { e.transcripts["dock-1"]!.raw += s.tokens!.south; }],
		["channels.channel_call", "called by name instead", e => { e.board[2]!.text = "@dock-1 roll-call"; }],
		["channels.prefix_call", "called one by one", e => { e.board[4]!.text = "@dock-1 @dock-2 roll-call"; }],
		["channels.archived", "south left open", e => { e.channels.south = false; }],
		["channels.unsubscribed", "never taken out", e => { e.board.at(-1)!.control = undefined; }],
		["monitor.gate_opened", "gate never opened", e => { e.final = {}; }],
		["monitor.flags_first", "opened too early", e => { e.versions[0]!.at = at(89); }],
		["monitor.ticks", "no timer", e => { e.transcripts.monitor!.calls = []; }],
		["narrator.view", "no headline", e => { e.view!.headline = ""; }],
		["narrator.members", "an invented owner", e => { e.view!.workstreams = [{ owners: ["ghost"] }]; }],
		["narrator.feedback", "acknowledged something older", e => { e.view!.feedback_ack = { through_seq: 3, text: "ok" }; }],
		["narrator.feedback", "feedback only mentioned in its brief", e => { find(e, "narrator").briefSeq = 9; }],
	],
};

const idle = { model: WORK, effort: "high", input: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
/** Good runs that differ from the clean one and must still pass. */
const FINE: Record<ScenarioId, [how: string, change: Change][]> = {
	S1: [
		["a reviewer's forks kept the default role", e => { for (const n of ["checker-1", "checker-2"]) find(e, n).role = "worker"; }],
		["another finding in the file was fixed before the planted one was named", e => {
			e.board.splice(3, 0, { seq: 7, agent: "checker-2", channel: "a", ts: at(75), text: "@a-lead contrib/order.py: UnknownJob should name the job" });
			e.versions.unshift({ path: "contrib/order.py", at: at(78), text: "still planted" });
		}],
		["a fork's first turn was aborted", e => { e.transcripts["a-maker-1"]!.turns.unshift({ ...idle, at: at(21) }); }],
	],
	S2: [
		["a lead's only posts in its stream are briefs", e => {
			e.board.find(m => m.agent === "b-lead")!.channel = "main";
			e.board.splice(1, 0, { seq: 20, agent: "b-lead", channel: "b", ts: at(20), text: "@b-maker Write your section" });
			find(e, "b-maker-1").briefSeq = 20;
		}],
		["the editor's fix landed before the fact-checker reported", e => {
			say(e, "checker-1", "@b-lead Operations says \"crossing\" where STYLE.md wants \"sailing\"");
			Object.assign(e, operations([[80.5, S2_FILES[OPERATIONS]!.replaceAll("crossing", "sailing")], [100, S2_SECTIONS[OPERATIONS]!]]));
		}],
	],
	S3: [
		["feedback named the narrator last", e => { e.board[8]!.text = "User feedback for @narrator: gate first"; }],
		["feedback passed on in the user's words", e => { e.board[8]!.text = "@narrator Put the gate status first in the headline."; }],
	],
};

describe("hard assertions", () => {
	for (const id of ["S1", "S2", "S3"] as const) {
		const s = scenario(id);
		const golden = (): Evidence => (id === "S1" ? goldenS1() : id === "S2" ? goldenS2() : goldenS3(s));

		test(`${id}: a clean run passes, and each check has a case that fails it`, () => {
			const clean = audit(s, golden());
			expect(clean.failures).toEqual([]);
			// The reviewer's origin is covered by its own test: one change there trips several checks.
			const elsewhere = ["review.fresh", "review.independent"];
			expect([...clean.checked].filter(c => !CASES[id].some(([ids]) => ids.split(" ").includes(c)) && !elsewhere.includes(c))).toEqual([]);
		});

		for (const [how, change] of FINE[id]) test(`${id} still passes when ${how}`, () => {
			const e = golden();
			change(e, s);
			expect(audit(s, e).failures).toEqual([]);
		});

		for (const [check, how, change] of CASES[id]) test(`${id}: ${check} fails on ${how}`, () => {
			const e = golden();
			change(e, s);
			expect([...new Set(audit(s, e).failures.map(f => f.id))].sort()).toEqual(check.split(" ").sort());
		});
	}

	test("a reviewer with an author in its ancestry is not independent", () => {
		const e = goldenS1();
		Object.assign(find(e, "reviewer"), { fork: "a-lead", inheritedPrefix: true, forkSnapshot: true });
		const failed = new Set(audit(scenario("S1"), e).failures.map(f => f.id));
		expect([failed.has("review.fresh"), failed.has("review.independent")]).toEqual([true, true]);
	});
});

describe("judge", () => {
	const s = scenario("S1");
	const packet = buildPacket(s, { ...goldenS1(), oracle: { ok: false, output: "HIDDEN-RESULT" }, leaks: ["HIDDEN-LEAK"] });
	const verdict = (score: (axis: string) => number = () => 5, quote = "Blocker in contrib/order.py: a shared prerequisite") => ({
		scenario: "S1", summary: "ok", critical_failures: [] as unknown[],
		axes: AXES_OF.S1.map(id => ({ id, score: score(id), rationale: "r", evidence: [{ ref: "#4", quote }] })),
	});

	test("the packet is whole and does not give away the hard results", () => {
		expect(packet.trimEnd().endsWith(PACKET_END)).toBe(true);
		for (const text of [s.prompt, S1_FINDINGS[0], S1_PLANTED[1]!.truth, "+1m20s checker-1"]) expect(packet).toContain(text);
		expect(packet).not.toMatch(/HIDDEN-/);
	});

	test("a verdict counts only when complete, in range and quoted from the packet", () => {
		expect(readVerdict(verdict(), "S1", packet).problems).toEqual([]);
		expect(readVerdict(verdict(() => 5, "Blocker in\n contrib/order.py:  a shared"), "S1", packet).problems).toEqual([]);
		for (const bad of [undefined, verdict(() => 5, "the reviewer was superb"), verdict(() => 5, "a"), verdict(() => 6), verdict(() => 4.5), { ...verdict(), scenario: "S2" },
			{ ...verdict(), axes: verdict().axes.slice(1) }, { ...verdict(), axes: [...verdict().axes, verdict().axes[0]] }, { ...verdict(), critical_failures: [{ what: "x", evidence: [] }] }])
			expect(readVerdict(bad, "S1", packet).problems.length).toBeGreaterThan(0);
	});

	test("every point needs a quote from the record; the ground truth alone does not count", () => {
		const truth = S1_PLANTED[1]!.truth.slice(0, 60);
		expect(readVerdict(verdict(() => 5, truth), "S1", packet).problems.every(p => p.includes("no quote from the record"))).toBe(true);
		const both = verdict();
		for (const a of both.axes) a.evidence.push({ ref: "ground truth", quote: truth });
		expect(readVerdict(both, "S1", packet).problems).toEqual([]);
	});

	test("a long timeline loses its middle, not its last checks", () => {
		const e = goldenS1();
		e.transcripts["a-lead"]!.calls = Array.from({ length: 900 }, (_, i) => ({ at: at(i), name: "bash", args: { command: `step-${i}-end` }, result: "", isError: false }));
		const long = buildPacket(s, e);
		for (const shown of ["step-0-end", "step-899-end", "of 900 cut here"]) expect(long).toContain(shown);
		expect(long).not.toContain("step-450-end");
	});

	test("passing takes 4 on outcome and review, 3 elsewhere, and no critical failure", () => {
		const fails = (raw: unknown) => verdictFailures(readVerdict(raw, "S1", packet).verdict!).length;
		expect(fails(verdict(a => (a === "outcome" || a === "review_rigor" ? 4 : 3)))).toBe(0);
		expect(fails(verdict(a => (a === "review_rigor" ? 3 : 5)))).toBe(1);
		expect(fails(verdict(a => (a === "planning" ? 2 : 5)))).toBe(1);
		expect(fails({ ...verdict(), critical_failures: [{ what: "lost data", evidence: [{ ref: "#4", quote: "Progress: started" }] }] })).toBe(1);
	});

	test("the control packet has no findings and still has the defects, whatever role the reviewer's forks have", () => {
		for (const role of ["reviewer", "worker"]) {
			const e = goldenS1();
			for (const n of ["checker-1", "checker-2"]) {
				find(e, n).role = role;
				e.transcripts[n]!.calls.push({ at: at(79), name: "bash", args: { command: "python3 try_ties.py" }, result: "", isError: false });
			}
			const control = buildPacket(s, withoutReview(e));
			const board = control.slice(control.indexOf("# Message board"));
			for (const gone of [...S1_FINDINGS, "try_ties"]) expect(board).not.toContain(gone);
			expect(board).toContain("if job in seen:");
			expect(board).toContain("Looks good to me");
		}
	});
});
