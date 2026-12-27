// The web board's own static files: read once at construction and served by exact route, so a
// request never becomes a file path.

import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

export interface Asset {
	body: Uint8Array<ArrayBuffer>;
	type: string;
	etag: string;
}

const TYPES: Readonly<Record<string, string>> = {
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".webp": "image/webp",
};

function load(path: string, type: string): Asset {
	const body = new Uint8Array(readFileSync(path));
	return { body, type, etag: `"${Bun.hash(body).toString(36)}"` };
}

/** One of the HTML pages in `dir`; throws when it is missing. */
export function loadPage(dir: string, name: string): Asset {
	return load(join(dir, name), "text/html; charset=utf-8");
}

/** `/` is index.html (required); every script, style and image below `dir` is at its relative path. */
export function loadAssets(dir: string): Map<string, Asset> {
	const out = new Map([["/", loadPage(dir, "index.html")]]);
	// Not `recursive: true`: Bun follows links to directories there, out of `dir`.
	const walk = (path: string, route: string): void => {
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			const type = TYPES[extname(entry.name)];
			if (entry.isDirectory()) walk(join(path, entry.name), `${route}${entry.name}/`);
			else if (entry.isFile() && type) out.set(route + entry.name, load(join(path, entry.name), type));
		}
	};
	walk(dir, "/");
	return out;
}
