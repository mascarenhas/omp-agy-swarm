// The web board's event stream. An event carries no data, only the revisions a client compares
// with its own before fetching, so one tick serves every client and a missed one costs nothing.

import { LIMITS, TIMING } from "../../env.ts";
import type { SwarmReadModel } from "../model.ts";
import type { WebState } from "./state.ts";

type Client = ReadableStreamDefaultController<Uint8Array>;

const encoder = new TextEncoder();

export class EventStreams {
	readonly #model: SwarmReadModel;
	readonly #state: WebState;
	readonly #clients = new Set<Client>();
	#last = "";
	#checkedAt = 0;
	#sentAt = 0;
	#timer: Timer | undefined;
	#poll: Timer | undefined;
	#unsubscribe: (() => void) | undefined;

	constructor(model: SwarmReadModel, state: WebState) {
		this.#model = model;
		this.#state = state;
	}

	/** Streams open now. */
	get size(): number {
		return this.#clients.size;
	}

	/** A stream that starts with the current tick, or undefined when too many are open. */
	open(): ReadableStream<Uint8Array> | undefined {
		if (this.#clients.size >= LIMITS.webStreams) return undefined;
		this.#state.sync();
		const tick = this.#state.tick();
		if (!this.#clients.size) this.#watch(tick);
		let client: Client;
		return new ReadableStream<Uint8Array>({
			start: c => {
				client = c;
				this.#clients.add(c);
				c.enqueue(encoder.encode(`retry: 2000\nevent: tick\ndata: ${tick}\n\n`));
			},
			cancel: () => this.#drop(client),
		});
	}

	close(): void {
		this.#unwatch();
		for (const c of this.#clients) {
			try {
				c.close();
			} catch {} // Its connection is already gone.
		}
		this.#clients.clear();
	}

	#watch(tick: string): void {
		this.#last = tick;
		this.#sentAt = Date.now();
		this.#unsubscribe = this.#model.onChange(() => {
			if (this.#timer) return;
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				this.#check();
			}, Math.max(0, this.#checkedAt + TIMING.webTickMs - Date.now()));
			this.#timer.unref();
		});
		// The Overview files change without telling the runtime.
		this.#poll = setInterval(() => this.#check(), TIMING.uiFilePollMs);
		this.#poll.unref();
	}

	#unwatch(): void {
		clearTimeout(this.#timer);
		clearInterval(this.#poll);
		this.#unsubscribe?.();
		this.#timer = this.#poll = this.#unsubscribe = undefined;
	}

	#drop(c: Client): void {
		if (this.#clients.delete(c) && !this.#clients.size) this.#unwatch();
	}

	#check(): void {
		this.#checkedAt = Date.now();
		try {
			this.#state.sync();
		} catch {
			return; // A timer must not take the session down; the next request answers 500.
		}
		const tick = this.#state.tick();
		if (tick !== this.#last) {
			this.#last = tick;
			this.#send(`event: tick\ndata: ${tick}\n\n`);
		} else if (this.#checkedAt - this.#sentAt >= TIMING.webHeartbeatMs) this.#send(":\n\n");
	}

	#send(text: string): void {
		this.#sentAt = Date.now();
		const chunk = encoder.encode(text);
		for (const c of this.#clients) {
			try {
				c.enqueue(chunk);
			} catch {
				this.#drop(c);
			}
		}
	}
}
