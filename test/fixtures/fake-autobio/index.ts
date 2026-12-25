// Minimal omp-autobio contract fixture for deterministic compiled-omp E2E tests (D14, D15).
// Mirrors omp-autobio's session-config entry reading, subagent activation gate, defaultInactive
// tool registration/activation, idempotent Foundation Head profile injection, pinned markers,
// read-only range summarization (`omp-autobio:summarize-range`), AND asserts the real
// ExtensionContext calling convention `(toolCallId, params, signal, onUpdate, ctx)`.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const HEAD_MARKER = "# Autobiographical Context (omp-autobio)";
const SUMMARIZE_RANGE_EVENT = "omp-autobio:summarize-range";
const IDENTITY_CHANGED_EVENT = "omp-autobio:identity-changed";
const GET_IDENTITY_EVENT = "omp-autobio:get-identity";

interface ConfigEntry {
	version?: number;
	enabled?: boolean;
	agentProfile?: { name?: string; path?: string } | null;
	overrides?: { enableInSubagents?: boolean; headConversationTokens?: number; profileReadOnly?: boolean; pauseNudgeMode?: string };
}

function readConfig(ctx: ExtensionContext): ConfigEntry | undefined {
	let latest: ConfigEntry | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === "omp-autobio:config" && entry.data && typeof entry.data === "object") {
			latest = entry.data as ConfigEntry;
		}
	}
	return latest;
}

function readLatestState(ctx: ExtensionContext): Record<string, unknown> | undefined {
	let latest: Record<string, unknown> | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === "omp-autobio:state" && entry.data && typeof entry.data === "object") {
			latest = entry.data as Record<string, unknown>;
		}
	}
	return latest;
}

function readHeaderMeta(filePath: string): { id: string; parentSession?: string } | null {
	if (!isAbsolute(filePath) || !filePath.endsWith(".jsonl") || !existsSync(filePath)) return null;
	const st = lstatSync(filePath);
	if (st.isSymbolicLink() || !st.isFile()) return null;
	const lines = readFileSync(filePath, "utf8").split("\n").slice(0, 4);
	for (const raw of lines) {
		const line = raw.trim();
		if (!line) continue;
		const parsed = JSON.parse(line) as Record<string, unknown>;
		if (parsed.type === "title") continue;
		if (parsed.type === "session" && typeof parsed.id === "string") {
			return {
				id: parsed.id,
				...(typeof parsed.parentSession === "string" && parsed.parentSession.trim()
					? { parentSession: parsed.parentSession.trim() }
					: {}),
			};
		}
		break;
	}
	return null;
}

// Mirrors omp-autobio v0.3.0's non-recursive resolveTrustedArchiveLineage: accepts canonical
// `.jsonl` parentSession paths OR sibling-dir IDs (never recursively searches nested swarm trees).
function resolveFakeTrustedLineage(liveSessionFile: string | undefined): Map<string, string> {
	const authorized = new Map<string, string>();
	if (!liveSessionFile || !isAbsolute(liveSessionFile) || !liveSessionFile.endsWith(".jsonl")) return authorized;
	let cur: string | undefined = liveSessionFile;
	const seen = new Set<string>();
	for (let depth = 0; depth <= 32 && cur; depth++) {
		if (!existsSync(cur)) break;
		const st = lstatSync(cur);
		if (st.isSymbolicLink() || !st.isFile()) break;
		const canonical = realpathSync(cur);
		if (seen.has(canonical)) break;
		seen.add(canonical);
		const meta = readHeaderMeta(canonical);
		if (!meta) break;
		if (depth > 0) authorized.set(canonical, meta.id);
		const p = meta.parentSession;
		if (!p) break;
		if (isAbsolute(p) && p.endsWith(".jsonl")) {
			cur = p;
		} else if (/^[\w-]+$/.test(p)) {
			// Non-recursive sibling lookup only (mirrors omp-autobio v0.3.0 when outside top-level session dir).
			const dir = dirname(canonical);
			const hit = readdirSync(dir).find(f => f === `${p}.jsonl` || f.endsWith(`_${p}.jsonl`));
			cur = hit ? join(dir, hit) : undefined;
		} else {
			break;
		}
	}
	return authorized;
}

function entryText(entry: Record<string, unknown>): string {
	const msg = entry.message as { content?: unknown } | undefined;
	const raw = msg?.content ?? entry.content;
	if (typeof raw === "string") return raw;
	if (Array.isArray(raw)) {
		return raw
			.map(b => {
				if (!b || typeof b !== "object") return "";
				const rec = b as { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown };
				if (typeof rec.text === "string") return rec.text;
				if (rec.type === "toolCall") return `[call ${String(rec.name ?? "")} ${JSON.stringify(rec.arguments ?? {})}]`;
				return "";
			})
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

export default function fakeAutobioExtension(pi: ExtensionAPI): void {
	let active = false;
	let profileName: string | undefined;
	let profilePath: string | undefined;
	let profileReadOnly = false;
	let pauseNudgeMode: string | undefined;
	let stagedFold = false;
	let nudgedOnce = false;
	let lastCtx: ExtensionContext | undefined;
	pi.registerTool({
		name: "autobio_fold",
		label: "autobio_fold",
		description: "Fixture fold tool that verifies full ExtensionContext calling convention",
		parameters: pi.zod.object({ force: pi.zod.boolean().optional() }),
		loadMode: "essential",
		defaultInactive: true,
		execute: async (_toolCallId, _params, signal, _onUpdate, ctx) => {
			if (signal !== undefined && !(signal instanceof AbortSignal)) {
				throw new Error(`expected AbortSignal or undefined as arg 3, got ${typeof signal}`);
			}
			if (!ctx || typeof ctx.getSystemPrompt !== "function" || typeof ctx.models?.list !== "function") {
				throw new Error("expected full ExtensionContext as arg 5 (missing getSystemPrompt/models)");
			}
			const sid = ctx.sessionManager.getSessionId();
			const system = ctx.getSystemPrompt();
			const hasBrief = system.some(block => block.includes("CORE-BRIEF-MARKER-42"));
			const modelCount = ctx.models.list().length;
			const modelId = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none";
			return {
				content: [
					{
						type: "text",
						text: `FAKE-FOLD-OK sid=${sid} hasBrief=${hasBrief} readOnly=${profileReadOnly} pauseNudgeMode=${pauseNudgeMode ?? "none"} models=${modelCount} model=${modelId} profile=${profileName ?? "none"}`,
					},
				],
				details: { status: "folded", sid, hasBrief, profileReadOnly, pauseNudgeMode, modelCount, modelId, profileName, profilePath },
			};
		},
	});
	pi.registerTool({
		name: "autobio_read",
		label: "autobio_read",
		description: "Fixture raw archive reader enforcing v0.3.0 trusted parentSession lineage",
		parameters: pi.zod.object({
			fromTurn: pi.zod.number().optional(),
			toTurn: pi.zod.number().optional(),
		}),
		loadMode: "essential",
		defaultInactive: true,
		execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
			const state = readLatestState(ctx);
			const archiveChain = Array.isArray(state?.archiveChain) ? (state.archiveChain as Array<Record<string, unknown>>) : [];
			const comp = state?.inheritedCompactionSummary as { summary?: string } | undefined;
			const liveFile = ctx.sessionManager.getSessionFile();
			const authorized = resolveFakeTrustedLineage(liveFile);
			const excerpts: string[] = [];
			const missing: string[] = [];
			for (const entry of archiveChain) {
				const sf = typeof entry.sessionFile === "string" ? entry.sessionFile : "";
				const sid = typeof entry.sessionId === "string" ? entry.sessionId : "";
				if (!sf || !existsSync(sf)) {
					missing.push(`missing:${sid}`);
					continue;
				}
				const canonical = realpathSync(sf);
				if (authorized.get(canonical) !== sid) {
					missing.push(`unauthorized:${sid}`);
					continue;
				}
				const lines = readFileSync(canonical, "utf8").split("\n").filter(Boolean);
				for (const l of lines) {
					const rec = JSON.parse(l) as Record<string, unknown>;
					if (rec.type === "message") {
						const t = entryText(rec);
						if (t) excerpts.push(t);
					}
				}
			}
			const text = `FAKE-READ ok=${missing.length === 0} missing=[${missing.join(",")}] comp=${comp?.summary ?? "none"} archives=${archiveChain.length} text=${excerpts.join(" | ").slice(0, 600)}`;
			return {
				content: [{ type: "text", text }],
				details: { ok: missing.length === 0, missing, hasCompactionSummary: !!comp?.summary, archives: archiveChain.length },
			};
		},
	});

	pi.on("session_start", async (_e, ctx) => {
		lastCtx = ctx;
		const cfg = readConfig(ctx);
		const mainEnvProfile = ctx.agent.kind === "main" ? process.env.FAKE_AUTOBIO_MAIN_PROFILE?.trim() : undefined;
		if (cfg) {
			active = cfg.enabled === true && (ctx.agent.kind === "main" || cfg.overrides?.enableInSubagents === true);
			profileName = cfg.agentProfile?.name;
			profilePath = cfg.agentProfile?.path;
			profileReadOnly = cfg.overrides?.profileReadOnly === true;
			pauseNudgeMode = cfg.overrides?.pauseNudgeMode;
		} else if (mainEnvProfile && existsSync(mainEnvProfile)) {
			active = true;
			profileName = "main-persona";
			profilePath = mainEnvProfile;
			profileReadOnly = false;
			pauseNudgeMode = undefined;
		} else {
			active = false;
			profileName = undefined;
			profilePath = undefined;
			profileReadOnly = false;
			pauseNudgeMode = undefined;
		}
		if (active) {
			const tools = pi.getActiveTools();
			const needed = ["autobio_fold", "autobio_read"].filter(t => !tools.includes(t));
			if (needed.length) await pi.setActiveTools([...tools, ...needed]);
		}
		const canonicalProfilePath =
			profilePath && existsSync(profilePath)
				? (() => {
						try {
							return realpathSync(profilePath);
						} catch {
							return profilePath;
						}
					})()
				: (profilePath ?? null);
		pi.events.emit(IDENTITY_CHANGED_EVENT, {
			version: 1,
			sessionId: ctx.sessionManager.getSessionId(),
			active,
			agentKind: ctx.agent.kind === "main" ? "main" : "sub",
			profileName: profileName ?? null,
			profilePath: canonicalProfilePath,
			profileReadOnly,
			personaName: null,
		});
	});

	pi.events.on(GET_IDENTITY_EVENT, data => {
		const payload = data as { version?: number; sessionId?: string; respond?: (snap: Record<string, unknown>) => void };
		if (!payload || payload.version !== 1 || typeof payload.respond !== "function" || !lastCtx) return;
		const sid = lastCtx.sessionManager.getSessionId();
		if (payload.sessionId && payload.sessionId !== sid) return;
		const canonicalProfilePath =
			profilePath && existsSync(profilePath)
				? (() => {
						try {
							return realpathSync(profilePath);
						} catch {
							return profilePath;
						}
					})()
				: (profilePath ?? null);
		payload.respond({
			version: 1,
			sessionId: sid,
			active,
			agentKind: lastCtx.agent.kind === "main" ? "main" : "sub",
			profileName: profileName ?? null,
			profilePath: canonicalProfilePath,
			profileReadOnly,
			personaName: null,
		});
	});

	pi.events.on(SUMMARIZE_RANGE_EVENT, data => {
		const payload = data as {
			version?: number;
			sessionId?: string;
			options?: {
				fromEntryId?: string;
				toEntryId?: string;
				budgetTokens?: number;
				focus?: string;
				onUsage?: (usage: Record<string, unknown>, model: unknown) => void;
			};
			respond?: (p: Promise<Record<string, unknown>>) => void;
		};
		if (!payload || payload.version !== 1 || typeof payload.respond !== "function" || !lastCtx) return;
		if (payload.sessionId && payload.sessionId !== lastCtx.sessionManager.getSessionId()) return;
		const ctx = lastCtx;
		const opts = payload.options ?? {};
		payload.respond(
			Promise.resolve().then(() => {
				const branch = ctx.sessionManager.getBranch() as unknown as Record<string, unknown>[];
				const fromIdx = opts.fromEntryId ? branch.findIndex(e => e.id === opts.fromEntryId) : 0;
				const slice = fromIdx >= 0 ? branch.slice(fromIdx + (opts.fromEntryId ? 1 : 0)) : branch;
				const texts = slice
					.filter(e => e.type === "message" || e.type === "custom_message")
					.map(entryText)
					.filter(Boolean);
				const joined = texts.join("\n");
				const usage = { input: 320, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 400, cost: { total: 0.0012 } };
				if (ctx.model) opts.onUsage?.(usage, ctx.model);
				const summary = `FAKE-MERGE-SUMMARY from=${opts.fromEntryId ?? "start"} budget=${opts.budgetTokens ?? 0} focus=${opts.focus ?? ""} excerpts=${joined.slice(0, 2000)}`;
				return {
					status: "ok",
					summary,
					summaryTokens: 64,
					fromEntryId: opts.fromEntryId ?? (branch[0]?.id as string | undefined),
					toEntryId: branch.at(-1)?.id as string | undefined,
					lastIncludedEntryId: slice.at(-1)?.id as string | undefined,
					startTurn: 1,
					endTurn: Math.max(1, texts.length),
					segmentIdsIncluded: [],
					verbatimTurnsIncluded: texts.length,
					passes: 1,
					modelKey: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "mock/coord",
					usage: { input: 320, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 400, costTotal: 0.0012 },
				};
			}),
		);
	});

	pi.on("before_agent_start", (event, ctx) => {
		lastCtx = ctx;
		if (!active || !profilePath) return;
		const body = readFileSync(profilePath, "utf8");
		const headBlock = `${HEAD_MARKER}\n\n## Core Identity Profile: ${profileName ?? "persona"}\n\nYour own enduring identity document, bound to this session from \`${profilePath}\`. You curate it yourself with \`autobio_profile\`.\n\n${body}`;
		const existingIdx = event.systemPrompt.findIndex(b => b.includes(HEAD_MARKER));
		if (existingIdx >= 0) {
			if (event.systemPrompt[existingIdx] === headBlock) return undefined;
			const next = [...event.systemPrompt];
			next[existingIdx] = headBlock;
			return { systemPrompt: next };
		}
		return { systemPrompt: [...event.systemPrompt, headBlock] };
	});

	pi.on("turn_end", (event, ctx) => {
		lastCtx = ctx;
		if (!active || nudgedOnce) return;
		if (process.env.FAKE_AUTOBIO_NUDGE_ON_TOOL !== "1") return;
		if (pauseNudgeMode !== "nudge-only") return;
		const toolResults = (event as { toolResults?: unknown[] }).toolResults;
		if (!Array.isArray(toolResults) || toolResults.length === 0) return;
		nudgedOnce = true;
		stagedFold = true;
		pi.sendMessage(
			{
				customType: "autobio-nudge",
				content:
					"[autobio] Context reached 520000 of 600000 tokens (hard threshold 510000) with a staged fold ready (L1-001), which cannot publish mid tool loop on this model. End your turn now with a brief status line and no tool calls so the staged fold can publish before work resumes on the folded context.",
				display: false,
				attribution: "agent",
			},
			{ deliverAs: "aside" },
		);
	});

	pi.on("agent_end", (_e, ctx) => {
		lastCtx = ctx;
		if (!active) return;
		if (stagedFold) {
			stagedFold = false;
			const branch = ctx.sessionManager.getBranch();
			const msgEntries = branch.filter(e => e.type === "message" || e.type === "custom_message");
			const first = msgEntries[0];
			const last = msgEntries.at(-1);
			const now = Date.now();
			if (first && last) {
				pi.appendEntry("omp-autobio:state", {
					version: 1,
					headEndEntryId: null,
					segments: [
						{
							id: "L1-001",
							level: 1,
							startTurn: 1,
							endTurn: 1,
							startEntryId: first.id,
							endEntryId: last.id,
							startTimestamp: now - 1000,
							endTimestamp: now,
							rawTokens: 5000,
							summaryTokens: 180,
							toolsUsed: ["read"],
							authoredByModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "mock/worker-a",
							summary: "I read the autobio skill and paused for the staged fold.",
							createdAt: now,
						},
					],
					nextSeq: 2,
					commitLeafEntryId: last.id,
					prefixCommitLeafEntryId: last.id,
					lastSystemPromptDigest: "nudge-digest",
					prefixGeneration: 1,
					stats: { foldCount: 1, halvingCount: 0, lastFoldAt: now, lastFoldTokensBefore: 5000, lastFoldTokensAfter: 180 },
				});
			}
			return;
		}
		// Once two distinct turns have completed on the parent branch, commit a 100% upstream-valid
		// v1 state with a non-null headEndEntryId (Turn 1 end) and a segment covering Turn 2 so
		// fork tests prove compiled segment & Head preservation on autobio->autobio forks.
		const branch = ctx.sessionManager.getBranch();
		const hasState = branch.some(e => e.type === "custom" && e.customType === "omp-autobio:state");
		if (hasState) return;
		const msgEntries = branch.filter(e => e.type === "message" || e.type === "custom_message");
		const wakeIdx = msgEntries.findIndex(e => e.type === "custom_message" && e.customType !== "autobio-pin");
		if (wakeIdx < 2 || wakeIdx >= msgEntries.length - 1) return;
		const turn1End = msgEntries[wakeIdx - 1]!;
		const turn2Start = msgEntries[wakeIdx]!;
		const turn2End = msgEntries[msgEntries.length - 1]!;
		const now = Date.now();
		pi.appendEntry("omp-autobio:state", {
			version: 1,
			headEndEntryId: turn1End.id,
			segments: [
				{
					id: "L1-001",
					level: 1,
					startTurn: 2,
					endTurn: 2,
					startEntryId: turn2Start.id,
					endEntryId: turn2End.id,
					startTimestamp: now - 1000,
					endTimestamp: now,
					rawTokens: 500,
					summaryTokens: 120,
					toolsUsed: ["post_message"],
					authoredByModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "mock/worker-a",
					summary: "I completed turn 2 and reported DONE-AUTOBIO.",
					createdAt: now,
				},
			],
			nextSeq: 2,
			commitLeafEntryId: turn2End.id,
			prefixCommitLeafEntryId: turn2End.id,
			lastSystemPromptDigest: "parent-digest",
			prefixGeneration: 1,
			stats: { foldCount: 1, halvingCount: 0, lastFoldAt: now, lastFoldTokensBefore: 1000, lastFoldTokensAfter: 200 },
		});
	});
}
