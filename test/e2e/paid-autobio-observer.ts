// Read-only observer extension loaded ONLY by test/e2e/paid-autobio.ts alongside paid-observer.ts.
// Wraps the public `session.agent.streamFn` dispatch boundary read-only to capture the exact
// outgoing model, reasoning effort, active tool list, system prompt, and converted LLM messages
// sent to the provider (after omp-autobio's `context` hook has substituted folded memory segments).
// Never mutates messages, tools, settings, or model calls, and never receives eval needles.

import { appendFileSync } from "node:fs";
import { AgentRegistry, AgentSession, type AgentRef, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

function flattenContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as Record<string, unknown>;
		if (typeof rec.text === "string") parts.push(rec.text);
		else if (typeof rec.content === "string") parts.push(rec.content);
		else if (Array.isArray(rec.content)) parts.push(flattenContent(rec.content));
	}
	return parts.join("\n");
}

export default function observeAutobioEval(pi: ExtensionAPI): void {
	const tracePath = process.env.OMP_SWARM_AUTOBIO_OBS_TRACE;
	if (!tracePath) return;

	const write = (record: Record<string, unknown>): void => {
		appendFileSync(tracePath, `${JSON.stringify({ at: Date.now(), ...record })}\n`);
	};

	const registry = AgentRegistry.global();
	const subscriptions = new Map<string, () => void>();
	const wrappedSessions = new WeakSet<AgentSession>();
	let cleanup: (() => void) | undefined;

	const tapStreamFn = (id: string, session: AgentSession): void => {
		if (wrappedSessions.has(session)) return;
		wrappedSessions.add(session);
		const original = session.agent.streamFn;
		session.agent.streamFn = (model, context, options) => {
			try {
				const sysRaw = (context as { systemPrompt?: unknown }).systemPrompt;
				const sysText = Array.isArray(sysRaw) ? sysRaw.map(String).join("\n\n") : typeof sysRaw === "string" ? sysRaw : "";
				const msgs = Array.isArray(context.messages) ? context.messages : [];
				const rendered = msgs.map(m => `${m.role}: ${flattenContent((m as { content?: unknown }).content)}`);
				const toolNames = Array.isArray(context.tools) ? context.tools.map(t => t.name) : session.getActiveToolNames();
				write({
					kind: "wire_request",
					id,
					model: `${model.provider}/${model.id}`,
					effort: options?.reasoning ?? session.thinkingLevel ?? undefined,
					toolNames,
					systemPromptHasProfile: sysText.includes("## Core Identity Profile:"),
					messageCount: msgs.length,
					systemPromptText: sysText,
					messagesText: rendered.join("\n\n---\n\n"),
					// Lossless JSON serializations preserve thinking blocks, signatures, and toolCall.arguments
					// so parent-side leak checks inspect the complete outgoing request.
					systemPromptJson: JSON.stringify(sysRaw ?? ""),
					messagesJson: JSON.stringify(msgs),
					lastPromptTokens: session.lastPromptTokens(),
				});
			} catch {}
			return original(model, context, options);
		};
	};

	const observeRef = (ref: AgentRef, change: string): void => {
		const key = `${ref.id}:${ref.generation}`;
		if (ref.session instanceof AgentSession && change !== "removed" && !subscriptions.has(key)) {
			const session = ref.session;
			tapStreamFn(ref.id, session);
			const off = session.subscribe(ev => {
				if (ev.type === "agent_start") {
					const sys = Array.isArray(session.systemPrompt) ? session.systemPrompt.join("\n") : String(session.systemPrompt ?? "");
					write({
						kind: "session_snapshot",
						id: ref.id,
						model: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
						effort: session.thinkingLevel ?? undefined,
						activeTools: session.getActiveToolNames(),
						systemPromptHasProfile: sys.includes("## Core Identity Profile:"),
						lastPromptTokens: session.lastPromptTokens(),
					});
				}
			});
			subscriptions.set(key, off);
		}
		if (change === "removed") {
			subscriptions.get(key)?.();
			subscriptions.delete(key);
		}
	};

	pi.on("session_start", (_e, ctx) => {
		if (ctx.agent.kind !== "main" || cleanup) return;
		const off = registry.onChange(({ ref, type }) => observeRef(ref, type));
		for (const ref of registry.list()) observeRef(ref, "initial");
		cleanup = () => {
			off();
			for (const stop of subscriptions.values()) stop();
			subscriptions.clear();
		};
	});

	pi.on("session_shutdown", () => cleanup?.());
}
