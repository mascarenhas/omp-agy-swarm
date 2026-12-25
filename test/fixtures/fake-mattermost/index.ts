// Minimal omp-mattermost contract fixture for deterministic compiled-omp E2E tests (D22).
// Mirrors omp-mattermost's defaultInactive tool registration, omp-autobio v0.3.8 identity bus
// discovery (`omp-autobio:get-identity` / `omp-autobio:identity-changed`), M6 eligibility gate
// (refuses profileReadOnly: true; allows writable subagent profiles), and per-profile sidecar gate.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const IDENTITY_CHANGED_EVENT = "omp-autobio:identity-changed";
const GET_IDENTITY_EVENT = "omp-autobio:get-identity";
const OWNED_TOOLS = ["mattermost_status", "mattermost_post"] as const;

interface IdentitySnapshot {
	version: 1;
	sessionId: string;
	active: boolean;
	agentKind: "main" | "sub";
	profileName: string | null;
	profilePath: string | null;
	profileReadOnly: boolean;
	personaName: string | null;
}

function logEvent(event: Record<string, unknown>): void {
	const logPath = process.env.FAKE_MATTERMOST_LOG;
	if (!logPath) return;
	appendFileSync(logPath, `${JSON.stringify(event)}\n`, "utf8");
}

function readSidecarAgent(profilePath: string | null): string | null {
	if (!profilePath) return null;
	const sidecarPath = join(dirname(profilePath), "mattermost.json");
	if (!existsSync(sidecarPath)) return null;
	try {
		const raw = JSON.parse(readFileSync(sidecarPath, "utf8")) as { agentId?: string; profile?: string };
		if (raw.profile && !profilePath.endsWith(`/${raw.profile}`)) return null;
		return typeof raw.agentId === "string" && raw.agentId.trim() ? raw.agentId.trim() : null;
	} catch {
		return null;
	}
}

export default function fakeMattermostExtension(pi: ExtensionAPI): void {
	let boundIdentity: IdentitySnapshot | null = null;
	let boundAgentId: string | null = null;
	let activeCtx: ExtensionContext | null = null;

	const syncTools = async (enable: boolean): Promise<void> => {
		const active = pi.getActiveTools();
		const owned = new Set<string>(OWNED_TOOLS);
		const next = active.filter(name => !owned.has(name));
		if (enable) next.push(...OWNED_TOOLS);
		const changed = next.length !== active.length || next.some((n, i) => active[i] !== n);
		if (changed) await pi.setActiveTools(next);
	};

	const applyIdentity = async (ctx: ExtensionContext, snap: IdentitySnapshot | null): Promise<void> => {
		activeCtx = ctx;
		boundIdentity = snap;
		if (!snap || !snap.active || snap.profileReadOnly || !snap.profilePath) {
			boundAgentId = null;
			await syncTools(false);
			logEvent({
				event: "identity",
				agentId: ctx.agent.id,
				kind: ctx.agent.kind,
				bound: false,
				reason: !snap ? "none" : snap.profileReadOnly ? "read_only_refused" : "inactive",
				profilePath: snap?.profilePath ?? null,
			});
			return;
		}
		const sidecarAgent = readSidecarAgent(snap.profilePath);
		if (!sidecarAgent) {
			boundAgentId = null;
			await syncTools(false);
			logEvent({
				event: "identity",
				agentId: ctx.agent.id,
				kind: ctx.agent.kind,
				bound: false,
				reason: "no_sidecar",
				profilePath: snap.profilePath,
			});
			return;
		}
		boundAgentId = sidecarAgent;
		await syncTools(true);
		logEvent({
			event: "identity",
			agentId: ctx.agent.id,
			kind: ctx.agent.kind,
			bound: true,
			mmAgent: sidecarAgent,
			profileName: snap.profileName,
			profilePath: snap.profilePath,
		});
		const asideTarget = process.env.FAKE_MATTERMOST_STARTUP_ASIDE_AGENT?.trim();
		if (asideTarget && asideTarget === sidecarAgent) {
			logEvent({ event: "startup_aside", agentId: ctx.agent.id, mmAgent: sidecarAgent });
			void pi.sendMessage(
				{
					customType: "mattermost:incoming",
					content: `[Mattermost offline backlog for ${sidecarAgent}] STARTUP-BACKLOG-ASIDE-42`,
					display: true,
					details: { mmAgent: sidecarAgent, startup: true },
				},
				{ deliverAs: "aside" },
			);
		}
	};

	pi.events.on(IDENTITY_CHANGED_EVENT, data => {
		const snap = data as IdentitySnapshot | null;
		if (!snap || !activeCtx) return;
		if (snap.sessionId !== activeCtx.sessionManager.getSessionId()) return;
		void applyIdentity(activeCtx, snap);
	});

	pi.on("session_start", async (_e, ctx) => {
		activeCtx = ctx;
		let snap: IdentitySnapshot | null = null;
		pi.events.emit(GET_IDENTITY_EVENT, {
			version: 1,
			sessionId: ctx.sessionManager.getSessionId(),
			respond: (res: IdentitySnapshot) => {
				snap = res;
			},
		});
		await applyIdentity(ctx, snap);
	});

	pi.on("session_shutdown", (_e, ctx) => {
		logEvent({
			event: "shutdown",
			agentId: ctx.agent.id,
			mmAgent: boundAgentId,
		});
		boundAgentId = null;
		boundIdentity = null;
	});

	pi.registerTool({
		name: "mattermost_status",
		label: "Mattermost Status",
		description: "Fixture Mattermost status tool",
		defaultInactive: true,
		parameters: pi.zod.object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							ok: true,
							mmAgent: boundAgentId,
							agentKind: ctx.agent.kind,
							profileName: boundIdentity?.profileName ?? null,
							profileReadOnly: boundIdentity?.profileReadOnly ?? null,
						}),
					},
				],
				details: { mmAgent: boundAgentId },
			};
		},
	});

	pi.registerTool({
		name: "mattermost_post",
		label: "Mattermost Post",
		description: "Fixture Mattermost post tool",
		defaultInactive: true,
		parameters: pi.zod.object({
			message: pi.zod.string(),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const message = String((params as { message?: string }).message ?? "");
			logEvent({
				event: "post",
				agentId: ctx.agent.id,
				mmAgent: boundAgentId,
				message,
			});
			return {
				content: [{ type: "text", text: `Posted as ${boundAgentId}: ${message}` }],
				details: { mmAgent: boundAgentId, message },
			};
		},
	});
}
