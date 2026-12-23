// The only way out of the evaluation sandbox: a relay in the parent process that holds the real
// Anthropic credential, admits only the roster's models, stops at the spend caps, and prices every
// request from the usage Anthropic returns. Request bodies are forwarded byte for byte and never
// logged; neither is any token.

import { appendFileSync } from "node:fs";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { list, record, str } from "../../../src/ui/model.ts";

export const UPSTREAM = "https://api.anthropic.com";
/** Output tokens reserved per request. omp asks for up to 128k, which would starve parallel members. */
export const RESERVED_OUTPUT_TOKENS = 16_000;
const BYTES_PER_TOKEN = 3;

/** USD per million tokens. */
export interface Price {
	input: number;
	output: number;
	cacheRead: number;
	write5m: number;
	write1h: number;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	write5m: number;
	write1h: number;
}

export interface Credential {
	kind: "oauth" | "api_key";
	value: string;
}

export type RelayStatus = "open" | "ok" | "incomplete" | "http_error" | "network_error" | "refused";

export interface RelayRecord {
	id: number;
	at: number;
	run: string;
	model: string;
	effort: string | null;
	/** A request that offers no tools is a side call, such as an omp-autobio summary. */
	kind: "agent" | "side";
	status: RelayStatus;
	reservedUsd: number;
	usd: number;
	usage?: Usage;
	servedModel?: string;
	httpStatus?: number;
	reason?: string;
}

export interface RunBudget {
	label: string;
	capUsd: number;
	models: readonly string[];
}

/** Fixed list prices from the pinned catalog. Anthropic bills a 1-hour cache write at twice the input rate. */
export function priceOf(model: string): Price {
	const cost = record(getBundledModel("anthropic", model)?.cost);
	if (!cost || cost.longContext !== undefined || cost.timeBased !== undefined) throw new Error(`anthropic/${model} has no fixed list price in the pinned catalog`);
	const [input, output, cacheRead, write5m] = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite].map(count);
	if (!input || !output || !cacheRead || !write5m) throw new Error(`anthropic/${model} has an unusable list price`);
	return { input, output, cacheRead, write5m, write1h: input * 2 };
}

export function usd(u: Usage, p: Price): number {
	return (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.write5m * p.write5m + u.write1h * p.write1h) / 1e6;
}

const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Overlays one Anthropic `usage` object on what earlier events reported (`message_delta` totals are cumulative). */
export function readUsage(raw: unknown, before?: Usage): Usage | undefined {
	const r = record(raw);
	if (!r) return before;
	const split = record(r.cache_creation);
	const written = count(r.cache_creation_input_tokens);
	const write1h = count(split?.ephemeral_1h_input_tokens) ?? before?.write1h ?? 0;
	return {
		input: count(r.input_tokens) ?? before?.input ?? 0,
		output: count(r.output_tokens) ?? before?.output ?? 0,
		cacheRead: count(r.cache_read_input_tokens) ?? before?.cacheRead ?? 0,
		write5m: count(split?.ephemeral_5m_input_tokens) ?? (written === undefined ? before?.write5m ?? 0 : Math.max(0, written - write1h)),
		write1h,
	};
}

/** The JSON object in `text`, or undefined for anything else. */
function parseRecord(text: string): Record<string, unknown> | undefined {
	try {
		return record(JSON.parse(text));
	} catch {
		return undefined;
	}
}

export interface StreamResult {
	complete: boolean;
	usage?: Usage;
	servedModel?: string;
	reason?: string;
}

/** Follows an Anthropic event stream. Only `message_stop` after a usage report makes the bill final. */
export class StreamMeter {
	#carry = "";
	#usage: Usage | undefined;
	#model: string | undefined;
	#sawDelta = false;
	#stopped = false;
	#error: string | undefined;

	feed(text: string): void {
		this.#carry += text;
		let nl = this.#carry.indexOf("\n");
		while (nl >= 0) {
			const line = this.#carry.slice(0, nl).trimEnd();
			this.#carry = this.#carry.slice(nl + 1);
			if (line.startsWith("data:")) this.#event(line.slice(5).trim());
			nl = this.#carry.indexOf("\n");
		}
	}

	#event(data: string): void {
		const ev = parseRecord(data);
		if (!ev) {
			this.#error ??= "malformed event";
			return;
		}
		if (ev.type === "message_start") {
			const m = record(ev.message);
			this.#usage = readUsage(m?.usage, this.#usage);
			this.#model = str(m?.model) || undefined;
		} else if (ev.type === "message_delta") {
			this.#usage = readUsage(ev.usage, this.#usage);
			this.#sawDelta = true;
		} else if (ev.type === "message_stop") this.#stopped = true;
		else if (ev.type === "error") this.#error ??= "error event in the stream";
	}

	result(): StreamResult {
		const complete = this.#stopped && this.#sawDelta && !!this.#usage && !this.#error;
		return { complete, usage: this.#usage, servedModel: this.#model, ...(complete ? {} : { reason: this.#error ?? "the stream ended before message_stop" }) };
	}
}

export interface RelayOptions {
	socket: string;
	/** What sandboxed members present; worthless anywhere else. */
	sandboxToken: string;
	/** The login to use now. Given a token Anthropic just rejected, it returns a newer one if there is one. */
	credential: (rejected?: string) => Promise<Credential>;
	ledger: string;
	suiteCapUsd: number;
	/** Loopback runs answer here instead of on the network. */
	fetchImpl?: (url: string, init: BunFetchRequestInit & { timeout?: boolean }) => Promise<Response>;
}

/** Never forwarded: hop-by-hop headers, the sandbox's own credential, and encodings fetch negotiates itself. */
const DROPPED_HEADERS: Readonly<Record<string, true>> = {
	host: true, connection: true, "content-length": true, "accept-encoding": true, "transfer-encoding": true, authorization: true, "x-api-key": true,
};
const PAID_SERVER_TOOL = /^(?:web_search|web_fetch|code_execution)/;

/** The conversation a request belongs to: only its own earlier requests are sure to be in the cache. */
function sessionOf(body: Record<string, unknown>, headers: Headers): string {
	return str(parseRecord(str(record(body.metadata)?.user_id))?.session_id) || (headers.get("x-claude-code-session-id") ?? "");
}

const errorBody = (status: number, message: string): Response =>
	Response.json({ type: "error", error: { type: status === 401 ? "authentication_error" : "invalid_request_error", message } }, { status });

export class Relay {
	readonly records: RelayRecord[] = [];
	readonly #o: RelayOptions;
	readonly #server: Bun.Server<undefined>;
	readonly #prices = new Map<string, Price>();
	/** Largest body answered in a conversation: that much of its next one is likely a cache read. */
	readonly #answered = new Map<string, number>();
	readonly #inFlight = new Set<AbortController>();
	readonly #logins = new Set<Promise<Credential>>();
	#run: RunBudget | undefined;

	constructor(o: RelayOptions) {
		this.#o = o;
		// A thinking model can stay silent for minutes; Bun cuts a silent request after 10 seconds.
		// Its types wrongly rule idleTimeout out for unix sockets, where server.timeout() has no effect.
		const options = { unix: o.socket, idleTimeout: 0, fetch: (req: Request) => this.handle(req) };
		this.#server = Bun.serve(options as unknown as Bun.Serve.Options<undefined>);
	}

	begin(run: RunBudget): void {
		for (const m of run.models) if (!this.#prices.has(m)) this.#prices.set(m, priceOf(m));
		this.#run = run;
	}

	/** The sandbox is gone: nothing may start, and an answer nobody will read is cut off. */
	end(): void {
		this.#run = undefined;
		for (const c of this.#inFlight) c.abort();
	}

	/** Resolves once no login refresh is under way, so that its new token is not lost at exit. */
	async stop(): Promise<void> {
		this.end();
		this.#server.stop(true);
		await Promise.allSettled(this.#logins);
	}

	#login(rejected?: string): Promise<Credential> {
		const login = this.#o.credential(rejected);
		this.#logins.add(login);
		return login.finally(() => this.#logins.delete(login));
	}

	/** Settled spend plus reservations of open requests. */
	committed(run?: string): number {
		let total = 0;
		for (const r of this.records) if (run === undefined || r.run === run) total += r.status === "open" ? r.reservedUsd : r.usd;
		return total;
	}

	#log(event: string, r: RelayRecord): void {
		appendFileSync(this.#o.ledger, `${JSON.stringify({ event, ...r })}\n`);
	}

	#refuse(base: Omit<RelayRecord, "id" | "at" | "status" | "usd" | "reservedUsd">, reason: string, reservedUsd = 0): Response {
		const r: RelayRecord = { id: this.records.length + 1, at: Date.now(), ...base, status: "refused", reservedUsd, usd: 0, reason };
		this.records.push(r);
		this.#log("refused", r);
		return errorBody(400, `evaluation relay: ${reason}`);
	}

	async handle(req: Request): Promise<Response> {
		const presented = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? req.headers.get("x-api-key");
		if (presented !== this.#o.sandboxToken) return errorBody(401, "evaluation relay: unknown sandbox token");
		const url = new URL(req.url);
		if (req.method !== "POST" || url.pathname !== "/v1/messages") return errorBody(404, `evaluation relay: ${req.method} ${url.pathname} is not relayed`);
		const raw = await req.arrayBuffer();
		const body = parseRecord(new TextDecoder().decode(raw));
		if (!body) return errorBody(400, "evaluation relay: the body is not a JSON object");
		const tools = list(body.tools);
		const model = str(body.model);
		const run = this.#run;
		const base = { run: run?.label ?? "none", model, effort: str(record(body.output_config)?.effort) || null, kind: tools.length ? "agent" : "side" } as const;
		if (!run) return this.#refuse(base, "no run is active");
		if (!run.models.includes(model)) return this.#refuse(base, `model ${model || "(none)"} is not on this run's roster`);
		if (tools.some(t => PAID_SERVER_TOOL.test(str(record(t)?.type)))) return this.#refuse(base, "server-side tools are not allowed");
		if (body.speed === "fast" || body.fallbacks !== undefined) return this.#refuse(base, "fast mode and model fallbacks are not allowed");

		const price = this.#prices.get(model)!;
		const session = sessionOf(body, req.headers);
		const key = `${session}\0${model}\0${base.kind}`;
		const warm = Math.min(raw.byteLength, this.#answered.get(key) ?? 0);
		const maxOut = Math.min(count(body.max_tokens) ?? RESERVED_OUTPUT_TOKENS, RESERVED_OUTPUT_TOKENS);
		const reservedUsd = usd({
			input: 0, output: maxOut, cacheRead: Math.ceil(warm / BYTES_PER_TOKEN), write5m: 0, write1h: Math.ceil((raw.byteLength - warm) / BYTES_PER_TOKEN),
		}, price);
		if (this.committed(run.label) + reservedUsd > run.capUsd) return this.#refuse(base, `the $${run.capUsd.toFixed(2)} budget for ${run.label} is used up`, reservedUsd);
		if (this.committed() + reservedUsd > this.#o.suiteCapUsd) return this.#refuse(base, `the $${this.#o.suiteCapUsd.toFixed(2)} suite budget is used up`, reservedUsd);

		const cutOff = new AbortController();
		this.#inFlight.add(cutOff);
		const signal = AbortSignal.any([req.signal, cutOff.signal]);
		const rec: RelayRecord = { id: this.records.length + 1, at: Date.now(), ...base, status: "open", reservedUsd, usd: 0 };
		this.records.push(rec);
		this.#log("open", rec);
		const settle = (status: Exclude<RelayStatus, "open" | "refused">, got: Omit<StreamResult, "complete">, httpStatus?: number): void => {
			if (rec.status !== "open") return;
			this.#inFlight.delete(cutOff);
			if (status === "ok" && session) this.#answered.set(key, Math.max(raw.byteLength, warm));
			rec.status = status;
			rec.httpStatus = httpStatus;
			rec.usage = got.usage;
			rec.servedModel = got.servedModel;
			rec.reason = got.reason;
			const measured = got.usage ? usd(got.usage, price) : 0;
			// An unfinished answer may be billed for more than it reported, so keep the larger figure.
			rec.usd = status === "http_error" ? 0 : status === "ok" ? measured : Math.max(measured, reservedUsd);
			this.#log("settled", rec);
		};

		const send = (credential: Credential): Promise<Response> => {
			const headers = new Headers();
			req.headers.forEach((v, k) => {
				if (!Object.hasOwn(DROPPED_HEADERS, k.toLowerCase())) headers.set(k, v);
			});
			if (credential.kind === "oauth") headers.set("authorization", `Bearer ${credential.value}`);
			else headers.set("x-api-key", credential.value);
			return (this.#o.fetchImpl ?? fetch)(`${UPSTREAM}${url.pathname}${url.search}`, { method: "POST", headers, body: raw, redirect: "error", signal, timeout: false });
		};
		let upstream: Response;
		try {
			const credential = await this.#login();
			upstream = await send(credential);
			if (upstream.status === 401) {
				// The sandbox cannot fix this: it only has the placeholder.
				const fresh = await this.#login(credential.value).catch(() => undefined);
				if (fresh && fresh.value !== credential.value) {
					await upstream.body?.cancel().catch(() => {});
					upstream = await send(fresh);
				}
			}
		} catch (err) {
			settle("network_error", { reason: err instanceof Error ? err.name : "unknown" });
			return errorBody(502, "evaluation relay: could not reach Anthropic");
		}
		const headers = new Headers(upstream.headers);
		for (const h of ["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"]) headers.delete(h);
		if (!upstream.ok || !upstream.body) {
			const text = await upstream.text().catch(() => "");
			const type = str(record(parseRecord(text)?.error)?.type);
			settle("http_error", { reason: `HTTP ${upstream.status} ${type}`.trim() }, upstream.status);
			return new Response(text, { status: upstream.status, headers });
		}
		if (!(upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
			const text = await upstream.text();
			const parsed = parseRecord(text);
			const usage = readUsage(parsed?.usage);
			settle(usage ? "ok" : "incomplete", { usage, servedModel: str(parsed?.model) || undefined }, upstream.status);
			return new Response(text, { status: upstream.status, headers });
		}
		const meter = new StreamMeter();
		const reader = upstream.body.getReader();
		const decoder = new TextDecoder();
		const finish = (): void => {
			const { complete, ...got } = meter.result();
			settle(complete ? "ok" : "incomplete", got, upstream.status);
		};
		signal.addEventListener("abort", finish, { once: true });
		return new Response(new ReadableStream<Uint8Array>({
			async pull(c) {
				try {
					const { done, value } = await reader.read();
					if (done) {
						finish();
						c.close();
						return;
					}
					meter.feed(decoder.decode(value, { stream: true }));
					c.enqueue(value);
				} catch (err) {
					finish();
					c.error(err);
				}
			},
			cancel() {
				finish();
				reader.cancel().catch(() => {});
			},
		}), { status: upstream.status, headers });
	}
}

export interface RunSpend {
	requests: number;
	agentRequests: number;
	sideRequests: number;
	usd: number;
	/** Part of `usd` that is a reservation because the answer never reported its final usage. */
	estimatedUsd: number;
	refused: number;
	failed: number;
	byModel: Record<string, { requests: number; usd: number; usage: Usage }>;
}

export function summarize(records: readonly RelayRecord[]): RunSpend {
	const out: RunSpend = { requests: 0, agentRequests: 0, sideRequests: 0, usd: 0, estimatedUsd: 0, refused: 0, failed: 0, byModel: {} };
	for (const r of records) {
		if (r.status === "refused") {
			out.refused++;
			continue;
		}
		out.requests++;
		if (r.kind === "agent") out.agentRequests++;
		else out.sideRequests++;
		if (r.status === "http_error" || r.status === "network_error") out.failed++;
		const cost = r.status === "open" ? r.reservedUsd : r.usd;
		out.usd += cost;
		if (r.status !== "ok") out.estimatedUsd += cost;
		const m = (out.byModel[r.model] ??= { requests: 0, usd: 0, usage: { input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0 } });
		m.requests++;
		m.usd += cost;
		if (r.usage) for (const k of Object.keys(m.usage) as (keyof Usage)[]) m.usage[k] += r.usage[k];
	}
	return out;
}
