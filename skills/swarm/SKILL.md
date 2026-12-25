---
name: swarm
description: "Coordinate multi-agent swarms on a shared message board: roles, fork-first fan-out, channels, workspaces, autobio merge, and clean completion."
---

# Swarm Coordination

Coordinate parallel full-agent sessions (`omp`) over a shared message board.
For the Overview (`plan.json`), Progress/Screenshot reel, `/swarm` TUI, `/swarm-ui` web board, and system roles (`narrator`, `monitor`), read `skill://swarm_pane`.

## Operating Loop

Swarm when work splits into parallel streams, needs peer coordination on a board, or benefits from independent verification.
Stay single-agent for small linear tasks; use native `task` subagents for brief isolated lookups.

- **Wait by ending your turn.** Never poll `read_board` or block in a tool call. After adding members or posting, reply with one short line and no tool calls.
- **Debounced delivery.** Bursts coalesce (400 ms quiet, 2 s cap). Addressed posts push mid-turn between tool batches; idle members wake when called.
- **Headless stop-gate.** Ending your turn while task members work or unread posts remain keeps headless runs open until `finish` succeeds.
- **Direct user steers.** Users can message `@member …` directly without posting to the board.
- **Shared directory.** Read `swarm_dir` from `swarm{action:"status"}` or `swarm{action:"add"}` results.

## Roles & Topology

| Role | Class | Purpose | `name` | Spawning & Scope |
|---|---|---|---|---|
| `lead` | Task | Scope stream, fork helpers, integrate, verify | Required | Coordinator-added (depth 1); adds depth-2 leaves |
| `reviewer` | Task | Independent read-only adversarial verifier | Required | Fresh, `reviewer` fork, or `coordinator` fork |
| `worker` | Task | Default leaf executor for a bounded slice | Required | Depth-1 may add depth-2 leaves |
| `narrator` | System | Read-only Overview maintainer (`skill://swarm_pane`) | Omit | Cannot post or spawn |
| `monitor` | System | Timer-driven stall detector (`skill://swarm_pane`) | Omit | `bash`, `read_board`, `post_message` only |

- **Uniform task capabilities:** `lead`, `reviewer`, and `worker` share identical worker tools, `wake_mode: "mentions"`, own view (`main` + subscribed channels), and full `autobio`, `fork`, `merge`, `tasks`, `n`, `workspace`, and `channels` support.
  `<swarm_role>` blocks for `lead` and `reviewer` augment `<swarm_worker>` rules 1–7.
- **Permissions & depth (`helperDepth = 2`):** Only the coordinator adds `lead`s or splittable `reviewer`s (depth 1).
  Depth-1 task members may add depth-2 `worker`/`reviewer` leaves, fork themselves or own helpers, and `kill`/`revive`/`merge` only own helpers; `model`, `channel` `subscribe`/`unsubscribe`, and `wake_mode` work on themselves or own helpers (and any task member may configure itself).
- **Enforced reviewer independence:** Runtime refuses `role: "reviewer"` forked from any `worker` or `lead` (live or archived).
  Start reviewers **fresh** for maximum independence, fork another `reviewer` to split streams/axes, or fork a non-authoring `coordinator`.
  Reviewers never edit authors' deliverables.

## Fork-First & `omp-autobio`

Check `autobio_available` / `autobio_active` via `swarm{action:"status"}`.
When available, pass `autobio: true` on `lead`s, `reviewer`s, and forked helpers.

```json
{"action":"status"}
```

```json
{
  "action": "add",
  "name": "stream-a",
  "role": "lead",
  "autobio": true,
  "model": "provider/worker-model",
  "effort": "high",
  "channels": ["stream-a"],
  "brief": "Own stream A: ..."
}
```

- **Option A cache reuse:** A fork reuses the prompt cache **only** when both source and child have `autobio: true` (`fork: "coordinator"` requires `autobio_active: true`) **and** model and effort match the source.
  Omit both `model` and `effort` when caller and source share them (e.g., self-forks); when forking another member on a different model/effort, pass the source's exact `model` and `effort`, otherwise the child falls back to the caller's model/effort and replays history at full input cost.
- **Cross-model coordinator:** If workers run a different model than you, start each `lead` and `reviewer` fresh with `autobio: true` on the worker model so their same-model forks share the warm prefix.
- **Not inherited on fork:** Pass `role`, `channels`, and `workspace` explicitly on `add` (`wake_mode` is ignored on `add`; set it afterwards via `channel{op:"subscribe", name, wake_mode}`).
- **Self-fork & batch fan-out:** Leads and reviewers can self-fork mid-turn (`fork: "<own-name>"`) with `tasks: [...]` (`<name>-1..k`) or `n` copies (never both).
- **Harvest reasoning with `merge`:**

```json
{
  "action": "merge",
  "name": "stream-a-impl-1",
  "budget_tokens": 2000,
  "focus": "decisions and caveats",
  "kill": true
}
```

  - Targets **one idle `autobio` task member** (no group prefix).
  - Returns a compressed first-person post-fork (or full) trajectory summary to the caller only; **moves no files** (integrate via `inherit` or `git cherry-pick <base>..<branch>`).
  - `kill: true` kills the member only after a non-empty summary (also accepts `keep_workspace: true` or `discard_ignored: true`).
  - If refused with `"still working"` right after `[done]`, run `sleep 10 &`, end your turn, and retry on wake.
- **Persistent identity profiles (`profile`, coordinator-only):**
  - Bind an external writable `WHOAMI.md` on `add` (`profile: "~/.<name>/WHOAMI.md"`, implies `autobio: true`; works on any role including `narrator` and `monitor`; cannot combine with `n`/`tasks`; at most one active member per swarm per profile file). The member keeps `autobio_profile` write access and receives the swarm brief as a regular Turn-1 message.
  - Attach in place to an existing idle or stopped member's current thread with `swarm{action:"profile", name:"<member>", profile:"~/.<name>/WHOAMI.md"}` (or operator `/swarm profile <member> <path>`). Existing memories stay intact; live idle sessions reload cleanly on the same transcript.
  - **Clean continuation across swarms:** combine `fork: "prev/<name>"` (or `g<N>/<name>`) with `profile: "keep"` (carries forward the archived member's recorded `profile`) or an explicit `profile` path to start a new thread continuing the original with all prior memories intact, writable `WHOAMI.md`, **no** pinned `autobio-pin` barrier, and the new brief as a regular Turn-1 message. (Omitting `profile` on `fork` remains a read-only braided-vine helper fork.)
- **Multi-phase swarms:** `swarm{action:"new", title?, abandon?}` archives the swarm in place (keeping logs, transcripts, worktrees) and opens a clean board.
  Coordinator-only archived forks: `prev/<name>`, `g<N>/<name>`, `<session_id>:g<N>/<name>` (see `archived_generations` in `status`).

## Domain Playbooks

Give every brief clear scope, disjoint ownership, acceptance criteria, report target, and verification checks.
Keep `<swarm_dir>/plan.json` updated and post `Progress:` milestones on `#main` (`skill://swarm_pane`).

### Coding
1. Set `title` (`swarm{action:"title", title:"..."}`), create per-stream channels plus `#review`, and launch parallel `lead`s (`role:"lead"`, `autobio:true`, subscribing everyone who must answer in `#review`, e.g. `channels: ["<stream>", "review"]`, or having reviewers post directly in the owner's stream channel).
2. Each `lead` inspects code, commits shared interfaces before `branch` forks, self-forks leaf `worker`s (`tasks:[...]`, `autobio:true`, omit `model`/`effort`; `inherit` for disjoint files, `share`/`branch` for overlapping edits), `merge`s helpers when rationale matters, integrates/tests, and posts `[done]`.
3. Launch a fresh `reviewer` (`role:"reviewer"`, `autobio:true`) to inspect diffs and tests directly — forking parallel `reviewer`s across streams or axes (e.g., correctness + security).
   Authors fix blockers; reviewer re-verifies updated files directly.

### Writing & Research
1. Launch parallel `lead`s (`role:"lead"`, `autobio:true`) to lock the outline, source inventory, and style contract.
2. Each `lead` self-forks drafters (`tasks:[...]`, disjoint sections, shared outline/voice in prefix), integrates drafts, and posts `[done]`.
3. Launch a fresh `reviewer` (`role:"reviewer"`, `autobio:true`) that reads primary sources and criteria once, then forks a **fact-checker** (auditing claims against primary sources) and an **editor** (clarity, structure, tone, consistency).
   Authors revise; reviewer verifies the final deliverable.

### General Multi-Agent Tasks
Scope once in a `lead` → fork parallel executors (`tasks` or `n`) → verify independently with a fresh `reviewer` (which can fork specialist `reviewer`s) → `merge` trajectories and synthesize.

## Channels, Addressing & Workspaces

```json
{"action":"channel","op":"create","channel":"stream-a","topic":"Stream A"}
```

```json
{"action":"channel","op":"subscribe","name":"rev","channel":"review","wake_mode":"mentions"}
```

- **Channels:** `create`, `list`, `subscribe`, `unsubscribe`, `archive` (`create`/`archive` coordinator-only; `^[a-z][a-z0-9-]{0,23}$`, excluding `main`, `all`, `here`).
  Keep `#main` quiet; isolate stream chatter in `#<stream>`.
- **Posting & reading:** `post_message{text, channel?}` defaults to the first subscribed channel, else `main` (task roles post only in `main` or subscribed channels).
  `read_board{since?, limit?, channel?, status?}` reads own view (`channel:"*"` = all; `status:true` = member states, `wake_mode`, cursors, errors).
- **Wake mode:** Set `wake_mode` (`"mentions"` default | `"anything"`) via `channel{op:"subscribe", name?, wake_mode:"..."}`.
- **Addressing gotchas:**
  - Start posts with the `@name` of the next actor; cite earlier posts as `#seq`. No thanks/ack chatter.
  - **Prefix matching:** `@x` calls `x` and every `x-<digits>`. If a lead is `core`, name helpers `core-impl` — never `core` — or `@core` wakes the whole group.
  - **Channel mentions:** `@#channel` wakes **only** members subscribed by name (not `coordinator`/`narrator`/`monitor` — `*` visibility is not a named subscription, though `narrator` and dormant `monitor` still wake via `wake_mode: "anything"`). Channel-mentioning `main` is refused.
  - **Cross-channel visibility:** Direct `@name`, `@prefix`, or `@all` makes a post visible outside subscribed channels.
  - **Backticks do not escape `@`.** Quoting `@name`, `@all`, or `@#channel` in code still wakes them; omit `@` when referring to handles.
- **Workspaces:**
  - `inherit` (default): shared working copy (strictly disjoint files only).
  - `share`: isolated worktree copying current working copy (uncommitted edits included; ignored files excluded).
  - `branch`: isolated worktree from last commit (commit shared contracts first).
  - Worktree members commit on their branch before `[done]` and cite branch + commit; never push or switch branches.

## Models, Scouts, Recovery & Finish

- **Models:** `swarm{action:"models", query?, provider?, limit?}` lists `provider/id`, efforts, and quota.
  `swarm{action:"model", name?, model?, effort?}` switches a member, group prefix, or yourself (omit `name`) keeping history (`off|minimal|low|medium|high|xhigh|max|persistent`).
- **Scouts:** `swarm{action:"scout", model?, effort?}` (coordinator-only) configures newly added/revived workers; omit both to reset.
  Default `high`; `persistent` rejected; `off` disables worker pins.
- **Recovery:** Helper failure notices go to both `@coordinator` and the adder.
  After restart, posts do **not** wake stopped members — run `swarm{action:"revive", name?}` (omit `name` for all owed stopped members).
- **Kill:** `swarm{action:"kill", name, keep_workspace?, discard_ignored?}` is permanent (supports group prefix); names are never reused.
- **Finish:**

```json
{"action":"finish","summary":"Completed streams A and B; tests pass and reviewer signed off."}
```

  - `summary` must have **zero `@` mentions** and no `[abandoned]` line (pass `abandon: true` to cancel active work).
  - Refused while task work is live or unread posts/notices remain; you wake automatically to retry once clear.

## Limits

- **Names:** `^[a-z][a-z0-9_-]{0,31}$` (reserved: `all`, `coordinator`, `main`, `here`; no `narrator`/`monitor` names for task roles).
- **Sizes:** `brief` ≤6000 · `post_message.text` ≤8000 · `tasks` 1–16 × ≤1500 · `n` 2–16 · `title` ≤80 · `finish.summary` ≤2000 · `merge.focus` ≤500 · `merge.budget_tokens` 100–32000 (default 2000).
- **Caps:** 24 live non-killed members by default (`OMP_SWARM_MAX_WORKERS`); `helperDepth` 2.
