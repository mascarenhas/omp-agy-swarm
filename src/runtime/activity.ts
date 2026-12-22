// Session events → steps, activity line and spend.
// No transcript polling: everything comes from host events (§3.6).

import { LIMITS } from "../env.ts";
import type { ContentBlock, HostMessage } from "./ports.ts";

export function oneLine(s: string, max: number): string {
	// Strip control characters (C0/C1, ESC) and bidi overrides; collapse whitespace.
	const clean = s
		.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const KEY_ARGS = ["command", "path", "file_path", "pattern", "query", "url", "text", "action", "name", "code"];
const PREVIEW_ARGS = ["path", "file_path", "pattern", "query", "action", "name"];

/** `<tool>: <key argument>` (≤ 96 characters, sanitized). */
export function describeToolCall(toolName: string, args: unknown, preview = false): string {
	let key = "";
	if (args && typeof args === "object") {
		const a = args as Record<string, unknown>;
		for (const k of preview ? PREVIEW_ARGS : KEY_ARGS) {
			const value = a[k];
			const v = preview && typeof value === "string" ? value.slice(0, LIMITS.activityChars) : value;
			if (typeof v === "string" && v.trim()) {
				key = v;
				break;
			}
		}
	}
	return oneLine(key ? `${toolName}: ${key}` : toolName, LIMITS.activityChars);
}

export function messageText(m: HostMessage | undefined): string {
	if (!m) return "";
	if (typeof m.content === "string") return m.content;
	if (!Array.isArray(m.content)) return "";
	return m.content
		.filter((c: ContentBlock) => c.type === "text" && typeof c.text === "string")
		.map(c => c.text)
		.join("");
}

export class ActivityTracker {
	steps = 0;
	activity = "";
	activityKind: "" | "tool" | "thinking" = "";
	lastEventAt = 0;

	touch(now = Date.now()): void {
		this.lastEventAt = now;
	}

	onAssistant(message: HostMessage): void {
		if (!Array.isArray(message.content) || message.content.some((c: ContentBlock) => c.type === "toolCall")) return;
		const thinking = message.content.find((c: ContentBlock) => c.type === "thinking" && typeof c.thinking === "string");
		if (thinking?.thinking) {
			this.activity = oneLine(thinking.thinking.split("\n")[0] ?? "", LIMITS.activityChars);
			this.activityKind = "thinking";
		}
	}

	onToolStart(toolName: string, args: unknown): void {
		this.activity = describeToolCall(toolName, args);
		this.activityKind = "tool";
	}

	onRetry(attempt: number, max: number, error: string): void {
		this.activity = oneLine(`retrying ${attempt}/${max}: ${error}`, LIMITS.activityChars);
		this.activityKind = "tool";
	}

	onRunEnd(): void {
		this.activity = "";
		this.activityKind = "";
	}
}
