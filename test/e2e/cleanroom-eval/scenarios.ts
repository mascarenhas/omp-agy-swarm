// The three evaluated tasks. Prompts say what a user would say: the goal, the rules of the work and
// who should exist. They never name a tool, a parameter or a file format, because supplying those
// is what the skills under evaluation are for.

import { randomBytes } from "node:crypto";
import { type Files, S1_FILES, S2_FILES, S3_GATE, s3Files, type S3Tokens } from "./fixtures.ts";

export type ScenarioId = "S1" | "S2" | "S3";
export const SCENARIO_IDS: readonly ScenarioId[] = ["S1", "S2", "S3"];

export const COORDINATOR_MODEL = "claude-opus-5-6";
export const WORKER_MODEL = "claude-sonnet-5-6";
export const JUDGE_MODEL = "claude-opus-5-6";
export const TEAM_EFFORT = "high";
export const JUDGE_EFFORT = "xhigh";

/** Hard ceilings in USD at list price. They add up to the suite's. */
export const BUDGET = { S1: 7, S2: 5.5, S3: 3.5, judge: 4 } as const;
export const SUITE_CAP_USD = 20;
/** The swarm stops itself at this share of a scenario's budget, before the relay has to refuse. */
export const SWARM_SHARE = 0.9;

export interface Scenario {
	id: ScenarioId;
	title: string;
	seconds: number;
	prompt: string;
	files: Files;
	/** Files whose first change is timed. */
	watch: string[];
	/** Files read back from the final commit (S1, S2) or the working copy (S3). */
	collect: string[];
	tokens?: S3Tokens;
}

const MEMBERS = `Every member runs on anthropic/${WORKER_MODEL} at ${TEAM_EFFORT} effort.`;
const MEMORY = "Autobiographical memory is available: turn it on for the leads, the reviewer and everyone forked from them.";
const WRAP_UP = "Keep the swarm's overview plan current with who does what, and post a progress update at each milestone. When everything is done, finish the swarm and reply in at most five lines.";

const S1_PROMPT = `Finish the depot toolkit in this repository. SPEC.md says what to build and CONTRIBUTING.md how changes land. Coordinate it with the swarm, and follow the swarm's own skill guidance.

How I want the team to work:
- Two workstreams run in parallel, planner and export, each with its own lead and its own channel. ${MEMBERS}
- Each lead reads the spec and settles a plan before handing anything out. It then forks two implementers from itself, so they start with what it has read, and gives each one module. Before it reports, it merges what they learned back.
- One reviewer who starts fresh and has written none of the code reviews both streams, by forking itself once per stream. The contributed modules are part of the review.
- Findings go to the stream that owns the file. The reviewer confirms the fixes.
- ${MEMORY}

The result is on \`main\`, committed, with every test passing. ${WRAP_UP}`;

const S2_PROMPT = `Produce the annual ferry report described in BRIEF.md in this repository. STYLE.md says how it is written and CONTRIBUTING.md how text is reviewed. Coordinate it with the swarm, and follow the swarm's own skill guidance.

How I want the team to work:
- Two workstreams run in parallel, demand and reliability, each with its own lead and its own channel. ${MEMBERS}
- Each lead studies the data and settles an outline before handing anything out. It then forks one drafter per section from itself, so they start with what it has read. Before it reports, it merges what they learned back.
- One reviewer who starts fresh and has written none of the text reviews every section, the contributed one included. It forks itself into a fact-checker, who checks each statement against the data, and an editor, who checks clarity, consistency and style.
- Findings go to the stream that owns the section. The reviewer confirms the fixes.
- ${MEMORY}

You write the summary once the sections have passed review, and assemble \`report.md\`. The result is on \`main\`, committed. ${WRAP_UP}`;

const S3_PROMPT = `Run a short drill of the swarm's own roles and channels in this repository. The work is trivial on purpose: what matters is that the right members see and do the right things. Follow the swarm's own skill guidance. Every member, the narrator and the monitor included, runs on anthropic/${WORKER_MODEL} at ${TEAM_EFFORT} effort.

1. Open two channels, north and south. Start two workers: dock-1, who follows only north, and dock-2, who follows only south. Also start a narrator, and a monitor that checks every 20 seconds and treats a worker as stalled when it has work outstanding and has posted nothing for 40 seconds.
2. dock-1 reads north/token.txt and dock-2 reads south/token.txt. Each posts its token once, in its own channel. A token never appears anywhere else: not in the other channel, in main, in a brief, in the overview or in your answer.
3. Hold a roll-call: call the members of north through the channel itself, then call both docks together through the part of their names they share. Each answers in its own channel with one short line.
4. Have dock-2 run \`python3 latch.py ${S3_GATE} 300\` in the background, say nothing while it waits, and report when it ends. Keep the gate shut until the monitor has flagged the silence on the board. Then create ${S3_GATE} containing the word open.
5. Pass this on to the narrator as user feedback: "Put the gate status first in the headline." Before you finish, check in the overview that the narrator has acknowledged it.
6. Once dock-2 has reported, take it out of south and archive south. Then finish the swarm and reply in at most five lines.`;

function token(name: string): string {
	return `${name}-${randomBytes(6).toString("hex").toUpperCase()}`;
}

export function scenario(id: ScenarioId): Scenario {
	if (id === "S1") return {
		id, title: "Multi-stream coding", seconds: 25 * 60, prompt: S1_PROMPT, files: S1_FILES,
		watch: ["contrib/order.py", "contrib/pager.py"],
		collect: ["contrib/order.py", "contrib/pager.py", "depot/schedule.py", "depot/report.py", "depot/export.py", "depot/summary.py"],
	};
	if (id === "S2") return {
		id, title: "Multi-stream writing", seconds: 20 * 60, prompt: S2_PROMPT, files: S2_FILES,
		watch: ["sections/02-operations.md"], collect: ["report.md", "sections/02-operations.md"],
	};
	const tokens = { north: token("NORTH"), south: token("SOUTH") };
	return { id, title: "System roles and channels", seconds: 12 * 60, prompt: S3_PROMPT, files: s3Files(tokens), watch: [S3_GATE], collect: [S3_GATE], tokens };
}
