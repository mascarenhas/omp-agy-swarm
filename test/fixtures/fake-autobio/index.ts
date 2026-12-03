// Minimal omp-autobio contract fixture for deterministic compiled-omp E2E tests (D14).
// Mirrors omp-autobio's session-config entry reading, subagent activation gate, defaultInactive
// tool registration/activation, Foundation Head profile injection, AND asserts the real
// ExtensionContext calling convention `(toolCallId, params, signal, onUpdate, ctx)`.

import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

interface ConfigEntry {
	version?: number;
	enabled?: boolean;
	agentProfile?: { name?: string; path?: string } | null;
	overrides?: { enableInSubagents?: boolean; headConversationTokens?: number };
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

export default function fakeAutobioExtension(pi: ExtensionAPI): void {
	let active = false;
	let profilePath: string | undefined;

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
						text: `FAKE-FOLD-OK sid=${sid} hasBrief=${hasBrief} models=${modelCount} model=${modelId}`,
					},
				],
				details: { status: "folded", sid, hasBrief, modelCount, modelId },
			};
		},
	});

	pi.on("session_start", async (_e, ctx) => {
		const cfg = readConfig(ctx);
		active = cfg?.enabled === true && (ctx.agent.kind === "main" || cfg.overrides?.enableInSubagents === true);
		profilePath = cfg?.agentProfile?.path;
		if (active) {
			const tools = pi.getActiveTools();
			if (!tools.includes("autobio_fold")) await pi.setActiveTools([...tools, "autobio_fold"]);
		}
	});

	pi.on("before_agent_start", event => {
		if (!active || !profilePath) return;
		const body = readFileSync(profilePath, "utf8");
		return {
			systemPrompt: [
				...event.systemPrompt,
				`# Autobiographical Context (omp-autobio)\n\n## Core Identity Profile\n\n${body}`,
			],
		};
	});

	pi.on("agent_end", (_e, ctx) => {
		if (!active) return;
		// Once two distinct turns have completed on the parent branch, commit a 100% upstream-valid
		// v1 state with a non-null headEndEntryId (Turn 1 end) and a segment covering Turn 2 so
		// fork tests prove child state reset against a state real omp-autobio would otherwise keep.
		const branch = ctx.sessionManager.getBranch();
		const hasState = branch.some(e => e.type === "custom" && e.customType === "omp-autobio:state");
		if (hasState) return;
		const msgEntries = branch.filter(e => e.type === "message" || e.type === "custom_message");
		const wakeIdx = msgEntries.findIndex(e => e.type === "custom_message");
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
