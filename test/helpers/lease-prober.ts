// Child process for the lease tests: until stdin closes, `query` asks over and over whether argv[3]
// is held, and `share` holds it shared for a moment again and again, as a query without /proc/locks does.

import { acquireSharedLease, isLeaseHeld } from "../../src/board/lock.ts";

const [how, dir] = process.argv.slice(2) as ["query" | "share", string];
let ended = false;
process.stdin.on("end", () => (ended = true)).resume();
process.stdout.write("ready\n");
let rounds = 0;
while (!ended) {
	if (how === "query") for (let i = 0; i < 50; i++) isLeaseHeld(dir);
	else {
		const lease = acquireSharedLease(dir);
		Bun.sleepSync(1);
		if (!("error" in lease)) lease.release();
		Bun.sleepSync(4);
	}
	rounds++;
	await Bun.sleep(0);
}
process.stdout.write(`${rounds}\n`);
