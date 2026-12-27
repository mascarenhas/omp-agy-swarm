// Terminal column widths: cutting, padding and wrapping text that sanitize() already cleaned.

import { truncate, visibleWidth, wrap as wrapText } from "@oh-my-pi/pi-tui/text/width";

export function width(text: string): number {
	return visibleWidth(text);
}

/** Cuts to `cols` visible columns (ellipsis when cut). */
export function fit(text: string, cols: number): string {
	if (cols <= 0) return "";
	return truncate(text, cols);
}

/** Cuts and pads to exactly `cols` visible columns. */
export function pad(text: string, cols: number): string {
	const t = fit(text, cols);
	const w = visibleWidth(t);
	return w < cols ? t + " ".repeat(cols - w) : t;
}

export function wrap(text: string, cols: number): string[] {
	if (cols <= 0) return [];
	const out: string[] = [];
	for (const line of text.split("\n")) {
		if (line === "") out.push("");
		else out.push(...wrapText(line, cols));
	}
	return out;
}
