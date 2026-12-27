# omp-agy-swarm

A multi-agent swarm extension for [omp](https://omp.sh) **19.8.14**: parallel worker agents, each in its own isolated conversation, collaborating through one append-only shared message board.

- **In-process workers, zero persistent agent profiles:** workers run as restricted `createAgentSession` instances registered in omp's global `AgentRegistry`—making live workers inspectable via Agent Hub (`/hub` in terminals, `Ctrl+S` in Tern), native transcript focus, and (in tray-capable hosts like Tern) Tray cards and Fleet Tape (`/hub`) without touching `~/.omp/agent/agents/` (worker transcripts stay under `<swarm_dir>/sessions/`).
- **Structured task and system roles:** organize multi-stream work with task roles (`lead`, `reviewer`, `worker`) plus optional singleton system roles (`narrator`, `monitor`), with runtime-enforced reviewer independence and fork-first fan-out; see [`docs/workflows.md`](./docs/workflows.md).
- **Full per-worker model and exact reasoning effort control:** inherit the coordinator's model and effort by default, or pin any runnable `provider/id` and exact effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `persistent` — never `auto`; `persistent` is excluded from scouts) with live boundary model switching, immediate effort-only switching, and no silent fallback downgrades.
- **Opt-in worker context folding, persistent profiles, cache-preserving forks, autobiographical merge & fresh swarms (`omp-autobio`):** when [`omp-autobio`](https://github.com/mascarenhas/omp-autobio) is loaded, any member role (`worker`, `lead`, `reviewer`, `narrator`, `monitor`) can pass `autobio: true` on `swarm{action:"add"}` for long-horizon work (brief pinned in `<swarm_dir>/profiles/<name>.md`), bind a writable external `WHOAMI.md` Core Identity Profile via `profile` on `add` or in place on an existing thread via `/swarm profile <member> <path>` / `swarm{action:"profile"}`, continue persistent agents cleanly across generations (`fork: "prev/<name>", profile: "keep" | "<path>"` without `autobio-pin` bloat), combine `fork` + `autobio: true` (without `profile`) on a same-model autobio parent for KV-cache-preserving read-only helper forks, pull compressed post-fork autobiographical summaries back with `swarm{action:"merge"}` (requires `omp-autobio >= 0.2.0`), and rotate to a clean board and roster in long-lived sessions with `swarm{action:"new"}`.
- **Native Tern & ANSI TUI (`/swarm`) + opt-in local web board (`/swarm-ui`):** `/swarm` provides four read-only, keyboard-driven views (Overview, Board, Members, Transcript) plus a live status widget under the editor with **zero open network ports**—rendering natively with pointer support on terminals that negotiate TSP (such as Tern) and falling back to ANSI where TSP is not negotiated (plain terminals and ordinary SSH). `/swarm-ui` starts a separate optional read-only loopback web board only when explicitly requested.
- **Standalone viewer (`omp-swarm-ui`):** a read-only command that needs no omp session. It lists every finished, archived and running swarm under your omp sessions folder and opens each one in the same web board.
- **First-class headless (`omp -p`) execution:** stop-gate, stall/quiescence detection, spend ceilings, monotonic deadlines, and durable `metrics.json` outcomes.
- **Clean-room current tree, private repository:** zero files in the current tree originate from Antigravity; `"private": true` remains in `package.json` while pre-replacement commits stay in Git history (see [`NOTICE.md`](./NOTICE.md)).

---

## Installation & Loading

Requires **omp `19.8.14`** (`@oh-my-pi/pi-coding-agent: 19.8.14`), **Bun**, and **git** (for `share`/`branch` workspaces).

```sh
# 1. Link a local checkout for persistent use in omp
omp plugin link /path/to/omp-agy-swarm

# 2. Or install from a local path / git repository
omp plugin install /path/to/omp-agy-swarm

# 3. Or load ad-hoc for one session
omp -e /path/to/omp-agy-swarm

# 4. Or load isolated (without other installed extensions)
omp --no-extensions -e /path/to/omp-agy-swarm
```

At `session_start` in the main session, the extension activates the three swarm tools (`swarm`, `post_message`, `read_board`) automatically so they are available from turn 1.

---

## Quick Start

### Interactive TUI

Start `omp` in your project directory and ask it to run a swarm (or prompt it to read `skill://swarm`; see [`docs/workflows.md`](./docs/workflows.md) for multi-stream coding, writing, and review patterns):

```text
Read skill://swarm and split the parser rewrite across two authors (lexer and parser) plus one verifier.
```

- A status widget appears below the editor (ANSI: `swarm · <title> · ●2 ○1 · #12 · /swarm`; native TSP: wrapping text with word counts such as `2 working · 1 waiting`).
- Run `/swarm` at any time to open the full-screen terminal board (or `/swarm board`, `/swarm members`, `/swarm transcript <name>`).
- Open omp's **Agent Hub** (`/hub` → `1` Agents in a terminal, or `Ctrl+S` in Tern where `/hub` opens the Fleet Tape) → select → `Enter`—or click a **Tern Tray** card in a tray-capable host—to focus a live member's native omp transcript.
- Optionally run `/swarm-ui start` to start the read-only loopback web board: in TUI the status widget immediately shows `http://127.0.0.1:<port>/` (even mid-turn; native wraps the full URL, while ANSI clips it only if the URL alone exceeds the terminal width), and a copyable transcript notice appears immediately when idle or when the active run ends (a brief toast is also sent, though it may not appear when idle—notably in Tern—and neither display depends on it).
- Send a direct message to any live swarm participant right from the main composer with `@<handle> <message>` (e.g. `@parser focus on the edge cases`): the plugin intercepts it before dispatch and steers that participant directly without waking the coordinator or posting to the board.

### Headless (`omp -p`)

```sh
omp -p "Read skill://swarm. Add two workers to implement and test feature X, verify their diff, then finish." \
  --mode json \
  --no-extensions -e /path/to/omp-agy-swarm
```

In headless runs (`print` and `json` modes):
- `swarm{action:"add"}` and `swarm{action:"status"}` report `mode: "headless"` and `open_board: ""`.
- The coordinator waits by ending its turn, as in interactive runs. While task workers are live or posts/notices are unread, the plugin keeps the run open with one background job of the main session (no model turns) and wakes the coordinator with new posts. If omp refuses that job (its running-job cap), the stop-gate holds each stop instead and refuses premature ones.
- Coordinator background work is supported: while a headless swarm is active, the plugin leases omp's print wake (`async.printWake = true`) if it is not already enabled, and restores the prior override on completion or close unless a later operator override or clear changed it (in headless runs, omp treats `cmd &` shell children as observe-only, and when effective `async.printWake` is `false` at headless startup—for example, persisted `async.printWake: false` without `--wait-async`—omp disables timed 60-second `bash`/`eval` promotion at startup; holding jobs such as native background `task` subagents still wake the coordinator through the lease).
- The coordinator finishes via `swarm{action:"finish", summary:"…"}` (or posting `[done] <summary>` with no `@mentions`) and then prints its final answer.
- Outcomes (`complete`, `complete_with_abandonment`, `quiescent_no_done`, `incomplete`, `coordinator_failed`, `aborted`), swarm-level `spend` (`{ tokens, cost, ceiling, unknown? }`), and per-member token/USD spend (`tokens`/`cost` for the member's own requests, `scout_tokens`/`scout_cost` for its native scouts) are written atomically to `<swarm_dir>/metrics.json`.

---

## Tools Reference

### `swarm` actions

Omit unused `effort`, `workspace`, `role`, and `op` fields. If a caller must send every field, use `"omit"` for these enums; it has the same effect as leaving the field out. Gemini rejects tool declarations that offer `""` as an enum value.

| Action | Key parameters | Purpose | Approval tier | Who can call |
|---|---|---|---|---|
| `status` | — | Swarm state, `generation`, mode, `swarm_dir`, `open_board`, `completion`, `outcome`, `autobio_available`, `autobio_active`, swarm-level `spend` (`{ tokens, cost, ceiling, unknown? }`), `scout` override, `scout_default_effort`, `scout_effort_policy`, `attention`, and per-member `agent_id`/status/`autobio`/`inherited_prefix`/cursors/owed/spend | `read` | Coordinator, task roles |
| `models` | `query?`, `provider?`, `limit?` (1..100, default 40) | Lists runnable models, supported `efforts`, context window, and per-provider `quota` summary | `read` | Coordinator, task roles |
| `add` | `name?`, `brief?`, `model?`, `effort?`, `tasks?` (1..16), `n?` (2..16), `fork?`, `workspace?`, `channels?`, `role?` (`worker`\|`lead`\|`reviewer`\|`narrator`\|`monitor`), `autobio?` | Starts a task-role member (`worker`, `lead`, `reviewer`), numbered group (`<name>-1..k`), or singleton system role (`narrator`/`monitor`), returns its `agent_id`, and posts its brief (`autobio: true` opts task roles into `omp-autobio`; `fork` + `autobio: true` on a same-model autobio parent preserves KV cache via pinned `autobio-pin` identity marker; `role: "reviewer"` refuses forks from any `worker` or `lead`) | `exec` | Coordinator (any role); task roles (`worker` or `reviewer` helpers up to depth 2) |
| `model` | `name?`, `model?`, `effort?` | Changes a member's (or caller's) model and/or reasoning effort while keeping its conversation | `write` | Coordinator (anyone); task roles (self or own helpers) |
| `scout` | `model?`, `effort?` | Replaces the swarm's scout override (`effort` alone keeps native model selection; omitting both resets to default precedence); returns `scout_default_effort` and `scout_effort_policy`; applies to newly added or revived task-role members only (Main keeps its native scout settings) | `write` | Coordinator only |
| `kill` | `name`, `discard_ignored?`, `keep_workspace?` | Permanently stops a member (or group) and runs preservation-first worktree cleanup | `exec` | Coordinator (any non-coordinator); task roles (own helpers) |
| `revive` | `name?` | Revives stopped members after a restart (omit `name` to revive all stopped members with owed posts) and replays owed posts | `exec` | Coordinator (any non-coordinator); task roles (own helpers) |
| `merge` | `name`, `budget_tokens?` (100..32000, default 2000), `focus?`, `kill?`, `discard_ignored?`, `keep_workspace?` | Returns a first-person autobiographical summary of an idle `autobio: true` task-role member from its pinned fork marker (or start) without mutating its transcript or moving files (`kill: true` permanently kills after summarizing) | `write` (`exec` if `kill: true`) | Coordinator (any task role); task roles (own helpers) |
| `new` | `title?` (≤ 80 chars), `abandon?` | Archives the current swarm in place (preserving logs, transcripts, and worktrees) and opens a clean board, roster, and generation (`swarms/<N>`) | `exec` | Coordinator only |
| `finish` | `summary` (≤ 2,000 chars, no `@`), `abandon?` | Marks the swarm `[done]`; normal `finish` is an immediate state check that refuses with a specific reason while task-role members are live (including background jobs and timers) or unread, and wakes the coordinator to retry once that work is over; `abandon: true` fences workers and waits for bounded cleanup (without cancelling Main's own jobs) | `exec` | Coordinator only |
| `title` | `title` (≤ 80 chars) | Sets the swarm's title | `write` | Coordinator only |
| `channel` | `op` (`create`\|`list`\|`subscribe`\|`unsubscribe`\|`archive`), `channel?`, `topic?`, `name?`, `wake_mode?` (`mentions`\|`anything`) | Manages topic channels (`main` is always visible to everyone); `subscribe` takes a `channel`, a `wake_mode`, or both | `read` (`list`), `write` (others) | `list`: coordinator & task roles; `create`/`archive`: coordinator only; `(un)subscribe`: coordinator (anyone) or task role (self/own helpers) |

### Board tools & waking

- **`post_message{text, channel?}`** (`write`): posts 1..8,000 characters to `channel` (default: caller's first channel, else `main`). Begin with `@name`, `@group-prefix`, `@#channel`, or `@all` (`@#main` is refused). `@#channel` addresses only members explicitly subscribed to that channel by name (the coordinator, narrator, and monitor still see every channel via `["*"]`, without being addressed by `@#channel`, so the coordinator and a timer-armed monitor stay quiet). Returns `seq`, `channel`, `mentions`, `all`, `channel_mentions`, `woke`, plus `unknown_mentions` and `stopped` (with a `revive` hint) when relevant. Disabled for `narrator`.
- **`read_board{since?, limit?, channel?, status?}`** (`read`): reads up to `limit` posts (1..200, default 50, capped at 48 KB per page) after `since` (default: caller's read cursor; own-view cursor reads never skip unread posts, omit already-receipted mid-turn posts, and while a mid-turn aside is queued return the other unread posts excluding only queued/receipted ones, whereas explicit history—`since < cursor` or an explicit `channel`—still includes them). Pass `channel: "<name>"` for one channel or `"*"` for all. Pass `status: true` to return member states, `detail`, `wake_mode`, `last_read_seq` (contiguous floor; sparse mid-turn receipts may exist above it), `channels`, `last_post_seq`/`last_post_time`, and `error` instead of posts.
- **Waiting:** there is no wait tool. A member (the coordinator included) ends its turn, and the board router starts its next one with a message that carries the new posts.
  - **What wakes an idle member (`wake_mode`):** `mentions` (default for workers and the coordinator) wakes it for posts that address it; `anything` (default for `narrator` and `monitor`) for any post it can see. The coordinator's final `[done]` wakes only the narrator. Set it with `swarm{action:"channel", op:"subscribe", wake_mode, name?}`; it persists in `members.json`. While a monitor's timer runs, only posts that address it wake it early. The coordinator always sees every channel and can change only its `wake_mode`. System notices and a member's own background job results also wake it.
  - **Coalescing:** a post opens a window for each member it wakes. The window closes after 400 ms without another such post, 2 s after the first at the latest, and everything pending goes out as one message. `woke` in the `post_message` result lists the members being woken. Briefs, resumes, and nudges are sent at once.
  - **Delivery receipts:** a read cursor advances only after the host confirms that the message or tool result was received. Pending posts are derived from the board and the cursor, never buffered, so a lost wake, a kill, or a restart loses nothing: rejected wakes are retried with backoff, and a stopped member's posts stay owed until it is revived. Sparse mid-turn receipts are tracked separately in `addressed_read_seqs`, so unread unaddressed chatter survives restarts.
  - **Quiescence:** if the coordinator ended its turn while task workers were live or posts were unread, or its `finish` was refused, it is woken once more when every worker is idle: with the posts nobody addressed to it, with a note to retry `finish`, or, after 5 s of silence, with a list of the idle workers. If nothing was running or unread, it stays asleep.

### Roles, tool sets & permissions

Swarm members hold one of six roles: the main-session **`coordinator`**, three **task roles** (`worker`, `lead`, `reviewer`), and two optional singleton **system roles** (`narrator`, `monitor`). For multi-stream fork-first, independent-review, and merge playbooks across coding and writing, see [`docs/workflows.md`](./docs/workflows.md).

| Role | Kind | Purpose | Tool scope | Can spawn / fork | Wake default |
|---|---|---|---|---|---|
| `coordinator` | Main | Orchestrates channels, top-level roles, integration, and `finish` | All 3 swarm tools + all main-session tools | Any role; forks self, any member, or archived members | `mentions` |
| `lead` | Task | Scopes a workstream, forks parallel helpers, merges rationale, verifies stream | All 3 swarm tools + `OMP_SWARM_WORKER_TOOLS` (injected `swarm_lead` role block) | `worker` or `reviewer` helpers up to depth 2; forks self or own helpers | `mentions` |
| `reviewer` | Task | Independently verifies artifacts and reports evidence-backed findings without editing authors' files | All 3 swarm tools + `OMP_SWARM_WORKER_TOOLS` (injected `swarm_reviewer` role block) | `worker` or `reviewer` helpers up to depth 2; starts fresh or forks `coordinator` / another `reviewer` (never a `worker` or `lead`) | `mentions` |
| `worker` | Task (default) | Leaf implementer, drafter, or executor on a bounded slice | All 3 swarm tools + `OMP_SWARM_WORKER_TOOLS` | `worker` or `reviewer` helpers up to depth 2; forks self or own helpers | `mentions` |
| `narrator` | System | Maintains live Overview `view.json` / optional `view.html` from `<swarm_dir>` | `read_board` + `read, write, edit, bash, glob, grep` (no `post_message`, no `swarm`, no async/subagents) | None | `anything` |
| `monitor` | System | Periodically checks board/member status via background timer and nudges genuine stalls | `read_board`, `post_message`, `bash` with managed background jobs (no `swarm`, no file tools, no subagents) | None | `anything` (narrowed to `mentions` while timer runs) |

- **Shared task-role tool surface:** `worker`, `lead`, and `reviewer` receive the exact same tool allowlist (`OMP_SWARM_WORKER_TOOLS`, default `read, bash, edit, write, glob, grep, eval, task, todo, web_search, lsp, ast_grep, ast_edit`, intersected with active main-session tools; hard-excluded tools `wait`, `manage_skill`, `new_context`, `yield`, `irc`, `async`, `job` are always stripped). Keeping the tool list identical preserves the KV-cache wire prefix when a `lead` forks `worker` helpers; keeping reviewers read-only on authors' artifacts is enforced by `swarm_reviewer`. Task roles get omp-managed background jobs (shared per-swarm `AsyncJobManager`) and, when `task` is active, native `task` (and eval `agent()`/`workpool()`) restricted by the SDK to the `scout` agent.
- **Role skill fail-closed:** adding a member whose role requires a skill (`lead`, `reviewer`, `narrator`, `monitor`) fails if that skill file is missing or empty.
- **Task-role options & helper depth:** `name` is required for all task roles (`narrator` and `monitor` are named automatically). All task roles support `autobio`, `fork`, `merge`, `tasks`, `n`, `workspace`, and `channels`. Helper nesting is capped at depth 2 (`coordinator → top-level member → helper`), so the coordinator adds `lead`s and any `reviewer` that needs to fork specialist reviewers.

### Worker background jobs, scouts & liveness

- **Managed background jobs:** task roles (`worker`, `lead`, `reviewer`) and the monitor share a per-swarm `AsyncJobManager`. Long or noisy commands should run in the background (`cmd &` in `bash`) rather than blocking, since 10 minutes without activity while `working` trips the stuck check. Background jobs share the worker's working copy/worktree while it edits.
- **Pauses & wakeups:** when a worker ends its turn awaiting a native wake source (`agent_pause{awaiting: true}`), it becomes `waiting` (`detail: "waiting on background work"` — idle on the board, still live, not flagged stuck, and not prematurely nudged). Both job results and directed board posts wake it, so a background `sleep` is how a member checks on something later.
- **Mid-turn delivery:** posts addressing a busy member (`@name`, group prefix, `@all`, or a subscribed `@#channel`) and its targeted notices arrive at the next tool-batch or stop boundary (starting another model turn in the same run) through omp's aside queue (the same channel as native IRC). Foreground tools are not interrupted, though omp's native interruptible waits can be; unaddressed chatter still waits for the next normal `read_board` or wake. A single long blocking tool call delays delivery until it returns (managed background jobs keep boundaries frequent). Applies to eligible working workers, narrator, monitor, and the coordinator. After an assistant error, one aside already queued in the host may resume the same native run, but no further pushed asides are sent until the run settles or omp's native auto-retry succeeds (`auto_retry_end` with `success: true`; an exhausted retry does not lift the fence—including while paused on background work, where wakes stay blocked until that work finishes—and same-ID `/clear` or same-file `/resume` resets the latch). At most one pushed page is in flight per member and can coexist with an explicit `read_board`; receiving a mid-turn aside does not reset the stuck clock or nudge cycle, and switch, non-coordinator spend, kill, and finish fences apply before dispatch (the coordinator keeps receiving reporting wakes whether idle or streaming; `finish{abandon:true}` also detaches task workers with a queued mid-turn wake).
- **Owner-scoped job control (`proc://`):** workers inspect and cancel only their own jobs via native `proc://` (`read proc://`, `read proc://<id>`, `write proc://<id>/kill` with empty content). There is no `job` tool, and worker jobs do not appear in Main's jobs sheet.
- **Teardown & restart:** `swarm{action:"kill"}`, Hub/Tray stop, `finish{abandon:true}`, and shutdown attempt bounded cancellation and reaping of the member's jobs (`finish{abandon:true}` detaches async-bearing worker sessions so late results cannot reopen turns or post after `[done]`, without cancelling Main's own jobs). If stop is not confirmed within the teardown bound, the worktree is retained; detached members remain `stopped` and `swarm{action:"revive"}` waits until any pending disposal finishes. Background jobs are lost on restart; `revive` reminds the worker to check outputs before restarting work.
- **Liveness & `finish` refusals:** a task worker that is running, about to be woken, or awaiting background work (its own timers included) counts as live work. Normal `swarm{action:"finish"}` stays an immediate state check and refuses with the specific reason, such as `"<name> is waiting on background work."` or `"<name> posted, but its turn is still open."` (plus unread posts/notices only when actually owed); the coordinator then ends its turn and is woken to retry.
- **Native scouts (`agent: "scout"`):** task roles (`worker`, `lead`, `reviewer` with `task` active) can spawn native `scout` subagents via `task` — enforced by the SDK for `task` as well as eval `agent()` and `workpool()` (`narrator` and `monitor` cannot spawn, and `wait` stays excluded). Bundled native `task` scouts run in the background by default as the worker's own jobs and wake the worker with their results (a custom shadow `scout` profile can declare `blocking: true`); scouts are not swarm board members and are not resumed on restart. Native profile precedence is `project` > `user` > `extension` > `bundled`, and the operator's `task.agentModelOverrides.scout` applies. For worker scouts spawned without a per-call model pin, effort precedence is: explicit swarm effort → configured selector suffix → a custom scout profile's declared thinking level (kept even with a bare operator or swarm model-only override) → `high` (replacing the bundled scout's `medium` and the no-level case). Workers' `task` tool does not expose or honor a per-call `effort` parameter (eval `agent()`/`workpool()` have none). Approved per-call model pins (`task` `model`, eval `agent()` and `workpool()`) follow omp's native permission/conflict checks and are capped at the lower of the operator's `task.maxEffort` and the swarm effort (or `high`): without an explicit swarm effort a pin's own suffix applies under that cap (e.g. `:low` stays low), an effort-only swarm override supplies the effort for an approved pin, a configured scout model override (operator or swarm) makes native preflight reject pins, and swarm effort `off` disables pins. Because omp's `task.capEffortAtParent` is disabled for swarm members, scouts run at the swarm's resolved scout effort even when the spawning member runs at a lower effort. Main's own scouts keep native settings (bundled `scout` defaults to `@smol` at `medium` unless a higher-priority selector applies).
- **Swarm scout override (`swarm{action:"scout", model?, effort?}`):** coordinator-only (`write` tier). Each call replaces the swarm override: `effort` alone keeps native model selection, a model-only override falls through to a custom scout profile's declared thinking level or `high`, and omitting both fields resets to that default precedence (without creating an absent swarm; returns `scout_default_effort` and `scout_effort_policy`). The setting persists in `members.json` and applies only to workers added or revived afterwards (running workers are unchanged, and Main's own scouts keep their native settings).
- **Spend attribution:** scouts are attributed once to the owning member by exact registry ancestry (no double-billing from Hub progress or task-result totals) and kept apart from its own requests (`scout_tokens`/`scout_cost` beside `tokens`/`cost` in `members.json`, `metrics.json` and the member details); swarm-level `spend` and the ceiling count both. Stateless eval `completion()`/`judge()` calls are billed through the calling session's journal as the caller's own requests (Main's other journaled auxiliary calls, such as composer predictions and labels, also count toward swarm spend). Any token-bearing request without a usable price fails closed under `OMP_SWARM_MAX_COST_USD`.

### Model & effort resolution

1. Omitting `model` and `effort` on `add` inherits the caller's live model and reasoning effort.
2. Resolution order for `model`: `@role[:effort]` alias → exact `provider/id` → exact bare `id` (prefers caller's provider if ambiguous) → trailing `:effort` split. Qualified specs never fuzzy-match.
3. Supported effort values: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `persistent` (`auto` is rejected; `persistent` is not supported for scouts). Unsupported depth efforts clamp to the nearest supported depth (or `off` for non-reasoning models); unsupported `persistent` falls back to the model's declared default level when present or leaves effort unset (model default), reported in `notes`.
4. **Live switching (`swarm{action:"model"}`):** effort-only changes take effect immediately. Model changes apply at a run boundary (other workers must be `waiting` or `stopped`; coordinator self-switch schedules for the next turn boundary). Switching a failed worker clears its failure and resumes it where it left off; host model fallbacks are disabled so workers never silently switch models.


### Worker context folding (`omp-autobio`)

When [`omp-autobio`](https://github.com/mascarenhas/omp-autobio) is loaded in the host `omp` session (via `omp plugin link`, `omp plugin install`, or `-e /path/to/omp-autobio`), `swarm{action:"status"}` reports `autobio_available: true` and `swarm{action:"add", …, autobio: true}` (or `profile: "<path>"`) starts any member role (`worker`, `lead`, `reviewer`, `narrator`, `monitor`) with `omp-autobio` context management active:

- **Brief as Core Identity Profile (fresh temporary workers):** for non-forked `autobio: true` members without `profile` (and forks from non-autobio parents without `profile`), the coordinator's `brief` (plus `Your slice: …` for `tasks` groups) is created exclusively at `<swarm_dir>/profiles/<name>.md` (`0600`) with valid YAML frontmatter and bound via a session-local `omp-autobio:config` entry (`enabled: true`, `enableInSubagents: true`, `headConversationTokens: 0`). Global `~/.omp/agent/agents/` is never touched. Coordinators are instructed in `skill://swarm` to structure `autobio: true` briefs with explicit `## Role`, `## Standing instructions`, and `## Initial task` sections.
- **Persistent external profiles (`profile`, `/swarm profile`, clean continuation, optional `omp-mattermost` forwarding):** coordinators can bind a writable external `WHOAMI.md` profile on `add` (`profile: "~/.<name>/WHOAMI.md"`, implies `autobio: true`, `profileReadOnly: false`, single active member per profile file, never deleted by swarm cleanup) or attach one **in place** to an existing idle or stopped member's thread via `/swarm profile <member> <path>` or `swarm{action:"profile", name, profile}` (preserving all existing memories and cleanly reloading live idle sessions on the same `.jsonl` file, including enabling `omp-autobio` on a previously non-autobio `monitor` or `narrator`). Combining `fork: "prev/<name>"` (or `g<N>/<name>`) with `profile: "keep"` (reusing the archived member's recorded `profile_path`) or an explicit path starts a **clean continuation thread**: new `.jsonl` linked via `parentSession`, all compiled memories and `archiveChain` intact, writable `WHOAMI.md` in Head, **no** `autobio-pin` barrier, fresh new-swarm system prompt, brief delivered as a regular Turn-1 board message, and a zero-token `merge_from_entry_id` boundary for `merge`. When [`omp-mattermost`](https://github.com/mascarenhas/omp-mattermost) is also loaded in the host session, writable-external-profile members (across all roles, including `monitor` and `narrator`) automatically inherit `omp-mattermost` and `skill://mattermost` (`mattermost_*` tools stay inactive unless that profile has a valid `0600` sidecar connected to `omp-mattermostd`), while plain members, temporary inherited-prefix helper forks, and nested scouts never receive it.
- **Cache-preserving forks (`fork` + `autobio: true`, requires `omp-autobio >= 0.2.0`):** when forking a live autobio-active parent (`coordinator` with `autobio_active: true`, or another live `autobio: true` worker — or a stopped Option A worker whose saved prefix snapshot matches its latest model and profile) onto the same model without excluded provider-executed tools or prefix drift, the worker preserves the parent's verified byte-identical `systemPrompt`, Foundation Head, Core Identity Profile (`profileReadOnly: true`), compiled `omp-autobio:state` segments, prompt cache key, and wire tool prefix (aligning tool order and wire schemas while still enforcing full worker runtime policy, with disallowed client-executed parent tools rendered as wire-identical refusal stubs) while placing its fork identity, role assignment, `<swarm_worker>` contract (plus `<swarm_role>` when applicable), differing-worktree path disambiguation, and brief in a standalone pinned `autobio-pin` marker (clarifying that any earlier `<swarm_worker>` or `<swarm_role>` block in the inherited Foundation Head describes the parent). Pre-pin and post-pin turns fold independently without crossing the pin. Forking a stopped non-Option-A task member, cross-model forks, or forks whose prefix cannot match safely still inherit the read-only profile, session-local autobio overrides, and compiled memories while fencing signed reasoning at the fork point. A prefix snapshot saved under `<swarm_dir>/forks/<name>.json` (`0600`) preserves revival fidelity across restarts.
- **Autobiographical merge (`swarm{action:"merge"}`):** calls `omp-autobio`'s read-only `omp-autobio:summarize-range` event (requires `omp-autobio >= 0.2.0`) on an idle `autobio: true` worker from its `fork_pin_entry_id` (or start) through its leaf, compressing post-fork segments and verbatim turns in first-person voice to `budget_tokens` (`100..32000`, default `2000`). Merge is non-destructive by default (`kill: true` terminates only after a successful non-empty summary), respects `secrets.enabled` fail-closed guards, and meters its pass usage directly into the worker's spend and `OMP_SWARM_MAX_COST_USD` ceiling.
- **Fresh swarm rotation (`swarm{action:"new"}`) & cross-generation / cross-rollover forking:** archives the current swarm in place (leaving `board.jsonl`, `members.json`, `sessions/`, `profiles/`, `forks/`, `metrics.json`, and any retained git worktree paths untouched), advances `<base>/current.json` to a clean `<base>/swarms/<N>` generation directory while holding the base lease continuously across the transition, and scopes generation `N >= 2` git worktree branches/refs to `swarm/<sid>-g<N>/<name>` and `refs/swarm/<sid>-g<N>/<name>/*` so worker names can be reused without collisions. Across `swarm{action:"new"}` rotations, `omp-autobio` `/autobio roll` session rollovers, and native `omp` `/fork` sessions (walked read-only via verified `parentSession` headers, with monotonic generation numbers continuing across boundaries and isolated child bases under `<artifacts>/swarm/by-session/<sid>` when `/fork` copies a parent's artifacts), coordinators see `archived_generations` (with `session_id` and `selector`) in `swarm{action:"status"}` and can fork archived members into the new swarm with `fork: "prev/<name>"`, `fork: "g<N>/<name>"`, or `fork: "<session_id>:g<N>/<name>"` (holding a fail-closed shared flock while verifying member/transcript identity and staging frozen inputs, preserving compiled memories, `archiveChain`, `inheritedCompactionSummary`, read-only profiles, canonical `parentSession` lineage, and verified Option A prefix snapshots when `autobio: true`).
- **Lean turn 1, zero head lock:** the worker's first conversation message refers to its Core Identity Profile (or pinned fork marker) and board `#seq` rather than repeating the brief, and `headConversationTokens: 0` leaves turn 1 completely foldable.
- **Turn boundaries, mid-loop fold pauses & folding tools:** `omp-autobio`'s tools (`autobio_fold`, `autobio_timeline`, `autobio_search`, `autobio_read`, `autobio_scout`, `autobio_profile`) and `skill://autobio` are exposed inside the worker session. Workers wait by ending their turn, so each completed board cycle closes as a turn boundary where staged folds publish and completed turns become foldable. When `omp-autobio >= 0.2.3` is loaded, workers are seeded (and upgraded on `revive`) with `pauseNudgeMode: "nudge-only"`: if a long prefix-bound tool loop reaches `hardThresholdTokens` with a staged fold ready, `omp-autobio` delivers a prefix-stable `autobio-nudge` aside asking the worker to end its turn; when the worker stops cleanly without posting after it (or having just posted `[done]`/`[blocked]`), the swarm suppresses silent-finish nudging, keeps the worker live (no false quiescence), lets `omp-autobio` publish the staged fold, and automatically wakes the worker on the folded context to continue. If host secret obfuscation (`secrets.enabled`) is active, `omp-autobio` remains active and keeps suppressing native compaction while folding, `autobio_scout`, and `merge` fail closed.
- **Transport, switching, and revival guards:** server-side conversation transports that `omp-autobio` cannot fold (`antigravity-cli`, `cursor`, `gitlab-duo-agent`, `devin`) are refused on `add`, `model` switches, and `revive`. On restart, reviving an `autobio: true` worker requires `omp-autobio` to be loaded and validates the profile (and fork snapshot for inherited-prefix forks) bound in its transcript (`error`, retryable once fixed—never permanently marking an intact transcript `lost`). Like omp's native compaction summaries, `omp-autobio`'s background folding and scout side calls run outside `OMP_SWARM_MAX_COST_USD` accounting, whereas `swarm{action:"merge"}` passes are metered into the worker's spend and ceiling.
---

## Visualization UI

### Primary UI: Native TUI (`/swarm`)

Binds no network ports, is strictly read-only (nothing in `/swarm` moves any agent's read cursor), and stays keyboard-driven. `/swarm-ui` remains the separate optional web board.

- **Tern (TSP) vs. ANSI/SSH:** in Tern (terminals that negotiate the Tern Surface Protocol), `/swarm` (a fullscreen reactive `@oh-my-pi/pi-tui` `omp.swarm` page with `dock: 1`, a shared header showing title, mode, `#seq`, directory basename—full path in the coordinator's Members details—spend, and worker counts, a dock, and a hoisted modal help overlay on peers with `overlay` support, falling back to inline help with a Close button on reduced peers), the below-editor status widget, wake messages (`swarm-wake`), and web-board notices (`swarm-ui`) render as native semantic nodes with zero `rows` fallbacks and pointer support for tabs, lists, filters, paging, help, and search/jump inputs. Active search (`/`) and `#seq` jump inputs mount inside the focused `page` subtree (not `dock`), so Tern focuses them automatically on open and clears focus on close without losing page focus, with pointer/keyboard editing and `Esc`/`Enter` working cleanly. Main-session tool calls and results return `ExtensionRows`—compact one-line summaries in ANSI terminals while Tern keeps omp's full expandable tool cards. Plain terminals and ordinary SSH sessions (non-TSP peers) render `/swarm` (`≥ 24×6`), the status widget, and `swarm-wake`/`swarm-ui` notices via width-aware `<canvas>` rows.
- **Tabs:**
  - **1 Overview:** goal and outcome work threads, attention items, recent flagged screenshot captions (up to 8), and jump actions to the selected member or board post (Overview/header file info refreshes every 2 s).
  - **2 Board:** in native mode, selected post detail above the feed (with expand/collapse and sender link), filter toolbar, bounded 50-post feed with unread divider (leaving follow keeps the current window and slides at its edges; Older/Newer page explicitly), plus focused search (`/`) and `#seq` jump inputs in the page; in ANSI mode, visible post blocks lay out by available rows and expose filters via keys and the status line.
  - **3 Members:** grouped roster (coordinator, leads/workers/reviewers with helpers nested under their adder and role labels on non-`worker` members, narrator/monitor) with killed toggle (`K`), selected member facts, and **View transcript** (`Enter` / `t` in native; `t` in ANSI).
  - **4 Transcript:** read-only conversation history for live and historical members (newest-first, content-budgeted right after the member line in native, with paging moving the window; search typing/`Esc` keep your place), plus member cycling and follow. To watch a live worker in omp's native transcript instead: close `/swarm`, open Agent Hub (`/hub` → `1` in terminals, or `Ctrl+S` in Tern where `/hub` opens the Fleet Tape), select the displayed registry ID (e.g., `swarm~parser`), and press `Enter`—or click its Tern Tray card (stopped, killed, and coordinator entries show no live-focus hint).

```text
/swarm [overview | board | members | transcript [name] | profile <member> <path>]
```

In `rpc` mode, `/swarm` prints a compact text summary notification.

| Scope | Keys | Action |
|---|---|---|
| **Global** | `1`–`4`, `Tab` / `Shift-Tab` | Switch between Overview, Board, Members, Transcript |
| | `?` | Toggle keybindings help |
| | `q`, `Esc` | Close overlay (`Esc` first pops navigation back-stack or closes detail/search) |
| **1 Overview** | `↑` / `↓`, `Enter` | Select row; open member in Members (if a member) or jump to post in Board |
| **2 Board** | `↑` / `↓`, `PgUp` / `PgDn`, `Home` / `End` | Navigate posts |
| | `/`, `n` / `N` | Filter/search (`Enter` keeps, `Esc` clears); next/previous |
| | `#` `<digits>` `Enter`, `b` | Jump to `#seq` (suspends filters only if they exclude the target); `b` restores the snapshot taken at the first suspending jump |
| | `a` / `A`, `m`, `c`, `x` | Cycle author (`A` clears), cycle mention filter, cycle unique channels, clear all filters |
| | `f`, `u`, `Enter`, `o` | Toggle follow tail, select first post past coordinator cursor in the current filtered list, expand/collapse long post, open author in Members (if a member) |
| **3 Members** | `↑` / `↓`, `PgUp` / `PgDn` | Select member (native places the roster and selected card in a wrapping row that stacks on narrow panes; ANSI renders side-by-side at width ≥ 110 cols) |
| | `Enter`, `t`, `K` | Open transcript (native) or toggle detail view (ANSI), open transcript, toggle killed members |
| **4 Transcript** | `↑` / `↓`, `PgUp` / `PgDn`, `Home` / `End` | Page backwards/forwards across the full conversation branch |
| | `f`, `[` / `]`, `/`, `Esc` | Toggle follow, cycle member, search loaded items, go back |

### Native omp Agent Hub, Tern Tray & Fleet Tape (`/hub`, `Ctrl+S`)

Live workers (including `narrator` and `monitor`) register in omp's global `AgentRegistry` without writing any agent profiles (`~/.omp/agent/agents/` is never touched). In interactive sessions, they appear in Agent Hub (`/hub` in plain terminals, `Ctrl+S` everywhere; subject to the persisted-root filter below), and in Tray and Fleet Tape (`/hub`) on tray-capable native hosts such as Tern with agent display enabled (which may group settled members).

- **Native transcript focus & input:** open Agent Hub (`/hub` → `1` Agents in a terminal, or `Ctrl+S` directly on Agents in Tern) → select a member → `Enter` (or click its Tray card) to view the worker's live native omp transcript (`Esc` returns to Main when the composer is empty; otherwise it clears the draft first). Submitting sends live human input to the focused worker—steering an active run or starting an idle one.
- **Direct participant steering (`@<handle> <message>`):** from the main composer (TUI or RPC), starting a message with `@<handle> <message>` (or `@<handle>:` / `@<handle>,` — and optional attached images) for an existing non-coordinator participant intercepts the input before it reaches the coordinator and steers that participant's session directly (steering an active run, or starting a turn when idle) without posting to the shared board. Unrecognized handles (including `@file` mentions) and `@coordinator` pass through to the coordinator untouched.
- **Live activity:** Tray cards and Hub rows show live tool/activity updates; a worker that ended its turn to wait shows as finished until a post starts its next one.
- **Registry IDs:** new allocations and collision fallbacks use `swarm~<name>` (adding `~2`, `~3`, … only on collision), persisted in `members.json` and preferred on `revive` (an available persisted legacy ID is reused verbatim). The assigned ID is shown in Tray and Hub and returned as `agent_id` in `swarm{action:"add"}` and `swarm{action:"status"}` results.
- **Stop, exit, and `/clear`:**
  - Stopping a member from Hub (`x`) or Tray permanently **kills** it in the swarm: the fence engages at the native tombstone transition (Hub/Tray may await abort first), the coordinator receives one stop notice (unlike explicit `swarm{action:"kill"}`, which emits no stop notice), and preservation-first workspace WIP cleanup runs once stop is confirmed.
  - Normal session exit reloads non-killed members as `stopped`; `swarm{action:"revive"}` restarts members that have a valid recorded transcript and workspace (an interrupted launch that never recorded a session cannot be revived).
  - `/clear` keeps live workers running and preserves their registry refs and existing Hub/Tray visibility.
- **Limitations:**
  - A custom `OMP_SWARM_DIR` outside a persisted root session's artifact tree hides workers from the in-session Hub filter and excludes them from native subagent tree cost (durable swarm spend in `status`/`metrics.json` is unaffected; when the default `<Main artifacts>/swarm/sessions` directory is reached through a symlink such as `/home` → `/var/home`, worker transcript paths use Main's spelling when both resolve to that same physical directory, while custom paths keep their own spelling and stay subject to Hub's lexical filter). With `--no-session` (which falls back to a temp dir only when `OMP_SWARM_DIR` is unset), the Hub's root-file filter is disabled so workers remain visible, though file-backed worker refs do not contribute to native tree cost without a matching root.
  - After a restart, stopped workers stay hidden from Hub and Tray until revived with `swarm{action:"revive"}`.
  - Creating, forking, and reviving workers never overwrites the terminal's resume breadcrumb, so `omp --continue` (and auto-resume) follows omp's normal breadcrumb and recent-session rules rather than jumping to a worker transcript. If an older plugin version left the terminal's resume pointer on a worker transcript, resume the coordinator session once explicitly (`omp --resume <session id prefix>`) to reset it.
  - Live swarm workers are among the global registry's visible peers and can appear in `agent://all` broadcast receipts (workers disable both `enableIrc` and `task.crossInstance`, so they neither use IRC nor advertise cross-instance peers).
  - Headless (`print`/`json`) runs register globally too, but have no Hub or Tray UI.

### Optional Web Board (`/swarm-ui`)

Opt-in, read-only (`GET`-only; non-`GET` returns `405` with `Allow: GET`), and bound strictly to `127.0.0.1`. No HTTP server is created or port bound at load; start it with `/swarm-ui start` or `/swarm-ui open` (or `OMP_SWARM_UI=1`, which auto-starts once when a new or restored swarm attaches in interactive `tui`/`rpc` sessions, never in headless `print`/`json`).

```text
/swarm-ui [status | start [port] | open | stop]
```

- `status` (default): if running, triggers a brief toast (which may not show when idle) and re-posts the copyable transcript notice (immediately when idle, or when the active run ends); otherwise notifies that the web board is off.
- `start [port]`: starts the server on `127.0.0.1` (`port` defaults to `OMP_SWARM_UI_PORT`, or an ephemeral port if `0`), updates the TUI status widget below the editor immediately with the live `http://127.0.0.1:<port>/` URL (even mid-turn; native renders the full URL in a wrapping text node, while ANSI clips it only if the URL alone cannot fit; RPC has no widget), sends a brief toast (which may not appear when idle), and posts a persistent, copyable transcript notice (`customType: "swarm-ui"`, excluded from model context, no turn triggered; appears immediately when idle or when the active run ends) with the URL and remote-access commands. When Tailscale is running it also shares the board on your tailnet (see **Remote access**) and lists that `https://` URL too. Auto-start via `OMP_SWARM_UI=1` shares and announces the same way.
- `open`: starts if needed, announces the URL the same way, and makes a best-effort attempt to launch the host browser (`xdg-open` / `open`).
- `stop`: closes the listener, ends the board's own Tailscale route, and removes the URLs from the status widget immediately (earlier transcript notices remain in history).

The board has five tabs: Overview, Board, Members, Graph and Raw. It opens on the latest page of posts and loads older ones as you scroll, search or jump to a `#seq`, so a board with thousands of posts opens as quickly as a short one. Live updates send only what changed. If the browser or a proxy blocks the event stream, or 32 streams are already open, the page polls instead.

Because the URL is plain (`http://127.0.0.1:<port>/`, with no credentials), page reloads and bookmarks work while that address is listening. While running, the TUI status widget shows the full live URL (ANSI: `swarm · http://127.0.0.1:<port>/ · <title> · ●2 ○1 · #12 · /swarm`, dropping other segments before clipping the URL; native: wrapping text node with word counts such as `2 working · 1 waiting`; RPC has no widget), and `open_board` in `swarm{action:"add"}` and `swarm{action:"status"}` returns `http://127.0.0.1:<port>/` (otherwise `/swarm` in TUI and `""` in RPC/headless; `/swarm` remains available independently).

**Security model:**
There is no authentication: anyone who can reach the loopback port or a Tailscale Serve proxy exposing it can read the board, transcripts, and allowlisted files under `<swarm_dir>` (plus up to 4 optional `OMP_SWARM_UI_ROOTS`). While Tailscale is running, starting the board gives that access to everyone your tailnet's access rules let reach this machine; set `OMP_SWARM_UI_TAILSCALE=0` to keep it on this machine only. Use tailnet-only `tailscale serve`, never `tailscale funnel` (marked `Tailscale-Funnel-Request` `GET` requests return `403`, while non-`GET` requests return `405` first). To block DNS rebinding and cross-site reads, the server accepts only `GET` requests with a `Host` of `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>` (a bare loopback `Host` is accepted only when listening on `http` port `80` or forwarded `https` port `443`), or `*.ts.net` (optional `:<port>`) (`421` otherwise) and, when `Origin` is present, a matching origin using `http` for direct loopback and `https` for MagicDNS hosts or `X-Forwarded-Proto: https` (`403` otherwise), serves no CORS headers, and sets `Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` on everything except the board's own static files. The page's CSP allows scripts, styles and connections from the board itself only, no inline code, and no framing by other pages; Trusted Types make the browser refuse to turn post text into markup. A narrator's `view.html` is the one page that runs inline scripts: it is served from `/narrator-page` under its own CSP, sandboxed in a separate origin with no network access, even when opened directly.

**Remote access (Tailscale Serve or SSH):**
- **Tailscale Serve, automatic:** if `tailscale` is installed and running with HTTPS enabled in your tailnet, the board is also served at `https://<machine>.<tailnet>.ts.net:<port>/`, on the same port number. The status widget shows that address as well where it fits (ANSI drops it before the member counts).
  - The route is a foreground `tailscale serve` process that ends with the board, on `/swarm-ui stop`, on session shutdown, or if omp crashes. Nothing is written to your saved Serve configuration, and your other routes are never changed.
  - If something else is already served on that port, or Funnel is enabled for it, the board stays local and the notice says why. If you already serve this board on that port yourself, that address is shown and your route is left running.
  - `/swarm-ui start` tries again after a failure; `status` only reports. `OMP_SWARM_UI_TAILSCALE=0` turns sharing off.
- **Tailscale Serve, by hand** (tailnet-only — never `tailscale funnel`, whose marked `Tailscale-Funnel-Request` `GET` requests return `403` and non-`GET` requests `405`; requires HTTPS enabled in your tailnet; `*.ts.net` hosts are accepted):
  ```sh
  tailscale serve <port>
  ```
  Runs in the foreground (`Ctrl+C` stops serving) and proxies `http://127.0.0.1:<port>` on default HTTPS port `443` at `https://<machine>.<tailnet>.ts.net`. Add `--bg` to persist in the background (`tailscale serve --bg <port>`) and optional `--https=<https-port>` to serve on another HTTPS port; to stop only that background serve without resetting other Serve entries, run `tailscale serve --https=443 off` (or `tailscale serve --https=<https-port> off`).
- **SSH port forwarding:**
  ```sh
  ssh -L <port>:127.0.0.1:<port> <host>
  ```
  Forward the **same** port locally (pinning `OMP_SWARM_UI_PORT=43123` makes the forward reusable across sessions), then open `http://127.0.0.1:<port>/` in your local browser.

### Standalone Viewer (`omp-swarm-ui`)

Browse past and running swarms without starting omp. It needs only Bun.

```sh
bun /path/to/omp-agy-swarm/bin/omp-swarm-ui.ts --open

# Or put the command on your PATH once
cd /path/to/omp-agy-swarm && bun link
omp-swarm-ui --open
```

```text
omp-swarm-ui [path] [--sessions <dir>] [--project <filter>] [--port <N>] [--roots <p1:p2>]
             [--all] [--no-tailscale] [--open] [--help]
```

| Argument | Effect |
|---|---|
| `[path]` | One swarm directory opens that swarm. A session's swarm folder with several generations, a project folder or a sessions folder opens a catalog of what is in it |
| `--sessions <dir>` | Sessions folder to scan. Default: `~/.omp/agent/sessions`, or the one under `PI_CODING_AGENT_DIR` / `OMP_AGENT_DIR` when set |
| `--project <filter>` | Lists only matching projects |
| `--port <N>` | Port on `127.0.0.1`. Default: `OMP_SWARM_UI_PORT`, else any free port |
| `--roots <p1:p2>` | More folders that screenshots and linked files may be read from, besides each swarm's own. Default: `OMP_SWARM_UI_ROOTS` |
| `--all` | Also lists scratch sessions (`-tmp-*` projects), which are hidden by default |
| `--no-tailscale` | Keeps the viewer on this machine (as does `OMP_SWARM_UI_TAILSCALE=0`) |
| `--open` | Opens the page in your browser |

- **Catalog:** search by title, summary, project, member, model or session ID; filter by project and status; sort by date, posts or spend. Generations of one session, and sessions continued from one another, share a card that unfolds to list them; **All generations** lists each on its own. **Refresh** scans again.
- **Boards:** each swarm has the five tabs of `/swarm-ui`, with transcripts, the progress reel and the narrator's page. The bar at the top leads back to the catalog and switches generations. A swarm that is still running keeps updating.
- **Read-only:** the viewer writes nothing into the folders it reads and never takes an exclusive lock, so it is safe to use next to running sessions. To tell whether a swarm is running, it looks in `/proc/locks`, which takes no lock. Where that check isn't available (for example on macOS, on overlay, FUSE or network filesystems, or in a container), it briefly probes with a non-blocking shared lock instead.
- **Sharing:** when Tailscale is running, the viewer is also served on your tailnet under the same rules as `/swarm-ui` (see **Security model** and **Remote access** above). That gives everyone your tailnet lets reach this machine access to every swarm in the catalog, transcripts included, not just one board. `Ctrl+C` stops the viewer and its Tailscale route.

---

## Workspaces

Each task worker's `workspace` mode defaults to `inherit`:

| Mode | Behavior | Requirements |
|---|---|---|
| `inherit` | Shares the adder's working directory (best for readers, verifiers, or disjoint single-owner files) | None |
| `share` | Creates a git worktree at `<swarm_dir>/workspaces/<name>` on branch `swarm/<sid>/<name>` from a snapshot of the adder's current working copy via a scratch index (leaves user's index, worktree, and stash untouched; includes tracked, untracked, and tracked-and-ignored files; excludes untracked ignored files, nested git repos, `<swarm_dir>`, and other worktrees) | Git repo with ≥ 1 commit, non-sparse checkout, clean submodules, untracked files ≤ `OMP_SWARM_SHARE_MAX_MB` and ≤ 20,000 files |
| `branch` | Creates a git worktree at `<swarm_dir>/workspaces/<name>` on branch `swarm/<sid>/<name>` from clean `HEAD` | Git repo with ≥ 1 commit |

Every git invocation runs with `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, and `-c core.hooksPath=/dev/null` (no shell).

**Landing changes:** authors commit on their branch (and never push or switch branches). Land their commits into your working copy with:

```sh
git cherry-pick <base>..<branch>
# or on a dirty working tree:
git diff --binary <base> <branch> | git apply --3way --index
```

**Preservation-first cleanup on `kill`:**
- The runtime never deletes branches or refs and never runs `push`, `merge`, `prune`, or `gc`.
- Before removing a worktree, `kill` verifies worktree identity and saves any uncommitted work to `refs/swarm/<sid>/<name>/wip` (and detached HEAD to `refs/swarm/<sid>/<name>/head` if not an ancestor of the branch).
- If `keep_workspace: true` is set, ignored files exist (unless `discard_ignored: true`), live `inherit` helpers still use the worktree, or any conflict/unmerged/staged-vs-worktree/nested-repo ambiguity is detected, the worktree is **retained**, reported in `kill.workspaces` with a cleanup command, and raises a `workspace_retained` notice (which the coordinator must read before `finish`).

---

## Bundled Skills

All six bundled skills are clean-room originals authored for this repository (see [`NOTICE.md`](./NOTICE.md)):

| Skill | Visibility | Audience | Purpose |
|---|---|---|---|
| `swarm` | Public (`skill://swarm`) | Coordinator | Coordinate multi-agent swarms on a shared message board: roles, fork-first fan-out, channels, workspaces, `omp-autobio` merge, and clean completion |
| `swarm_pane` | Public (`skill://swarm_pane`) | Coordinator | Operate the swarm TUI and web board, maintain `<swarm_dir>/plan.json`, publish Progress Reel frames, manage `narrator` and `monitor` roles, and forward user feedback |
| `swarm_lead` | `hide: true` | Injected into `role:"lead"` (augments `<swarm_worker>`) | Own a swarm workstream end-to-end: scope contracts, fork leaf helpers with prefix-cache reuse, supervise, `merge`, integrate, and verify |
| `swarm_reviewer` | `hide: true` | Injected into `role:"reviewer"` (augments `<swarm_worker>`) | Conduct independent, read-only swarm reviews from primary evidence, parallel specialist forks, structured findings, and direct re-verification |
| `swarm_narrator` | `hide: true` | Injected into `role:"narrator"` (replaces rules 2–6) | Maintain the swarm's live `view.json` overview and optional sandboxed `view.html` page from board traffic without posting |
| `swarm_monitor` | `hide: true` | Injected into `role:"monitor"` (replaces rules 2–6) | Run periodic swarm health checks via a background sleep timer (brief-overridable, default ~180 s), catch silent stalls or dropped handoffs, and stay dormant when idle |

---

## Configuration (Environment Variables)

All plugin tunables are read from `src/env.ts` at runtime startup:

| Variable | Default | Range / Format | Behavior |
|---|---|---|---|
| `OMP_SWARM_DIR` | `<session artifacts>/swarm` (or private temp dir with `--no-session`) | Absolute/relative directory path | Overrides where `board.jsonl`, `members.json`, `metrics.json`, `plan.json`, `view.json`, `sessions/`, `workspaces/`, `shots/`, and `owner.lock` live |
| `OMP_SWARM_UI` | unset (`off`) | `1` to enable | Auto-starts the loopback web board when a new or restored swarm attaches in `tui`/`rpc` sessions (never in headless `print`/`json`) |
| `OMP_SWARM_UI_PORT` | `0` (ephemeral) | Integer `0..65535` | Default port on `127.0.0.1` when `/swarm-ui start`, `/swarm-ui open`, `OMP_SWARM_UI=1`, or `omp-swarm-ui` starts the listener |
| `OMP_SWARM_UI_TAILSCALE` | unset (on) | `0` to disable | Shares a running web board or `omp-swarm-ui` on your tailnet with `tailscale serve` when Tailscale is up; with `0`, `tailscale` is never run |
| `OMP_SWARM_UI_ROOTS` | unset | Colon-separated absolute paths (up to 4) | Extra canonical root directories permitted for web `/api/frame` and `/api/file` reads in addition to `<swarm_dir>` |
| `OMP_SWARM_MAX_WORKERS` | `24` | Integer `1..256` | Maximum concurrent non-killed members (excluding coordinator) |
| `OMP_SWARM_WORKER_TOOLS` | `read,bash,edit,write,glob,grep,eval,task,todo,web_search,lsp,ast_grep,ast_edit` | Comma-separated tool names | Built-in tool allowlist for task workers (intersected with main session's active tools; hard-excluded tools are always stripped) |
| `OMP_SWARM_GATE_MAX_REFUSALS` | `8` | Integer `1..1000` | Maximum headless stop-gate refusals without progress before declaring the run `incomplete` |
| `OMP_SWARM_GATE_WAIT_SECONDS` | `20` | Integer `1..25` | Seconds one headless `session_stop` call may wait for live workers before refusing the stop (used only when omp refuses the job that holds the run open) |
| `OMP_SWARM_NO_PROGRESS_SECONDS` | `3600` | Integer `0..604800` (`0` disables) | Headless inactivity budget (seconds without worker progress while the coordinator waits) before declaring `incomplete` |
| `OMP_SWARM_DEADLINE_SECONDS` | `0` (disabled) | Integer `0..604800` | Headless monotonic wall-clock deadline across the entire run before declaring `incomplete` |
| `OMP_SWARM_SHARE_MAX_MB` | `200` | Integer `1..100000` | Maximum MB of untracked files copied into a `workspace: "share"` snapshot (file count cap: 20,000) |
| `OMP_SWARM_MAX_COST_USD` | `0` (disabled) | Non-negative number | Soft USD spend ceiling across all members (including native scouts, eval `completion()`/`judge()`, and Main's other journaled auxiliary calls). Once reached (or if token usage arrives without a usable price, failing closed with `spend.unknown`), no new members or non-coordinator wakes are admitted (the coordinator still receives reporting wakes both idle and mid-turn so it can wrap up), worker chat and other gated inference (including native result wakes and eval inference) plus native spawn admission are blocked, and headless runs become `incomplete`; omp's automatic compaction summaries, in-flight requests, and Main's reporting turns can still add cost. Main's native delegation (`task` / eval `agent()`) stays blocked while that capped swarm is registered, including after `finish` and after reopen; to resume delegation, restart without `OMP_SWARM_MAX_COST_USD` or switch to a session without that swarm. Under a ceiling, worker-owned scouts run on the main thread (session-scoped `task.workerThreads=0`) so each scout request checks an up-to-date ledger (without a ceiling, thread placement follows omp's defaults); Main keeps the operator's thread settings, so while new Main scout launches are blocked, an already-running Main scout on a worker thread can issue another auxiliary request before its prior bill reaches the ledger. Unknown spend persists across reopen; disabling the ceiling lets work continue without erasing the unknown-spend marker, and a fresh swarm starts a fresh capped ledger. A host cost-cap refusal records a `cost` failure with no automatic retry |

---

## Development, Testing & Evaluation

```sh
bun install

# Static typecheck
bun run typecheck

# Unit + integration suites (includes real-Chrome Playwright tests for /swarm-ui and omp-swarm-ui)
bun run test

# Real TUI PTY tests against a scripted mock provider
bun run test:pty

# Hermetic deterministic e2e scenarios against the real omp binary + scripted mock LLM
bun run test:e2e
# Filter to specific scenario IDs or keep temp dirs for inspection:
bun test/e2e/run.ts D0a D1 --keep

# Run the full deterministic verification suite (typecheck + test + test:pty + test:e2e)
bun run test:all

# Bump @oh-my-pi/* pins + SUPPORTED_HOST + README to the installed omp version, reinstall, and run test:all
bun run bump-omp
# Optional flags: bun run bump-omp 19.2.0 --dry-run | --no-test

# Clean-room eval harness unit tests and zero-spend loopback self-tests (no provider spend)
bun test test/unit/paid-cleanroom-eval.test.ts
bun test/e2e/paid-cleanroom-eval.ts --plan
bun test/e2e/paid-cleanroom-eval.ts --loopback

# Opt-in real Anthropic clean-room evaluation (spends real Anthropic quota; hard suite ceiling $20:
# S1 $7.00, S2 $5.50, S3 $3.50, judge $4.00; in-flight requests may slightly overshoot)
# Models: anthropic/claude-opus-5-6:high (coordinator), anthropic/claude-sonnet-5-6:high (workers;
#         omp-autobio merge summaries run at low), anthropic/claude-opus-5-6:xhigh (independent judge)
env -u CI OMP_SWARM_PAID=1 bun test/e2e/paid-cleanroom-eval.ts --paid --report <path>
# Optional flags: --scenario S1|S2|S3  --autobio /path/to/omp-autobio

# Legacy opt-in paid evaluation suite (default ceiling $15 / 90 min)
OMP_SWARM_PAID=1 bun run test:paid
# Optional overrides: OMP_SWARM_PAID_CEILING_USD=10 OMP_SWARM_PAID_MINUTES=45 bun test/e2e/run.ts --paid R1 R7
```

The clean-room evaluation harness (`test/e2e/paid-cleanroom-eval.ts`) runs three scenarios inside a network-isolated `bwrap` sandbox with separate `HOME`, `PI_CODING_AGENT_DIR`, and `OMP_SWARM_DIR` (`OMP_SWARM_UI_TAILSCALE=0`), mounting only `package.json`, `src/`, `skills/`, and `web/` from the plugin and routing all model traffic over a local socket to an OAuth-aware parent-owned relay (agents see only a dummy sentinel key and cannot reach the real home, internet, or answer key):

- **S1 — Multi-stream coding:** parallel `lead`s fork leaf implementers and merge rationale; an independent `reviewer` forks across streams to catch defects before final verification.
- **S2 — Multi-stream writing & editorial:** parallel `lead`s fork drafters; an independent `reviewer` forks into a fact-checker and an editor before final integration.
- **S3 — System roles & clean-room channels:** exercises channel creation, subscription, `@#channel`, `@prefix`, unsubscribe, archive, `narrator` (`view.json` + feedback), and `monitor` stall detection.

#### Latest Verified Clean-Room Anthropic Evaluation Results

Evaluated on `omp 19.8.11` with `omp-autobio 0.3.7` using `anthropic/claude-opus-5-6:high` (coordinator), `anthropic/claude-sonnet-5-6:high` (team members; `omp-autobio` merge summaries at `low`), and `anthropic/claude-opus-5-6:xhigh` (independent judge). Across `289` team calls and `4` judge calls, `0` requests failed or were refused; total list-price equivalent spend was **`$7.25`** of the `$20.00` ceiling (`$5.87` teams + `$1.38` judge).

| Scenario | Verdict | Hard checks | Judge (`opus-5-6:xhigh`) | Duration | Team cost (calls) | Fork Turn-1 cache read |
|---|---|---|---|---|---|---|
| **S1 — Multi-stream coding** | PASS | `30/30` | PASS (`5/5` outcome, planning, fork/merge, review rigor, role adherence; `4/5` communication) | `301 s` | `$2.36` (`15` Opus + `85` Sonnet) | `6/6` forks (`84.9%–91.0%`) |
| **S2 — Multi-stream writing (fact-check + edit)** | PASS | `34/34` | PASS (`5/5` outcome, planning, review rigor, role adherence, factual integrity; `4/5` fork/merge, communication, editorial quality) | `248 s` | `$2.65` (`21` Opus + `99` Sonnet) | `6/6` forks (`83.1%–91.7%`) |
| **S3 — System roles & channels (`narrator` + `monitor`)** | PASS | `25/25` | PASS (`5/5` outcome, planning, communication, role adherence, channel use, monitor judgement; `3/5` narrator usefulness) | `148 s` | `$0.86` (`18` Opus + `51` Sonnet) | — |
| **Judge negative control (S1 review stripped)** | PASS | — | Review scored `1/5` (judge trusted) | — | `$1.38` (4 judge calls total) | — |

- **Scope & review caveat:** One live run per scenario, all passed. In the writing scenario, an independent fact-checker found all four planted errors before anyone else. In the coding scenario, both planted defects were found and fixed; the leads spotted them first, and independent reviewers confirmed them with their own probes before any edits.
- **Verified fork & merge telemetry:** `12/12` forked workers read `100%` of their parent's context at fork time from Anthropic prompt cache (`83.1%–91.7%` of own Turn-1 input), and `10/10` `merge` calls returned a summary and retired the helper cleanly.
- **Limits & post-run refinements:** Single-run (`n = 1`) results do not establish a pass rate, and the OAuth `401` token-refresh path remains untested live (no token expired during the run). Two small skill refinements surfaced by this run (`skills/swarm/SKILL.md` subscribing leads to `#review` or posting findings in stream channels, and `skills/swarm_narrator/SKILL.md` clarifying that a narrator's working directory is `<swarm_dir>`, not the project root) were applied afterward without rerunning.

GitHub Actions CI (`.github/workflows/ci.yml`) runs the deterministic suites (typecheck, unit/integration, PTY, deterministic e2e, and loopback paid-harness self-tests) on pull requests and pushes to `main` against the compiled `omp` release matching `package.json`, with no provider secrets.

---

## Known Limits & Platform Notes

- **omp `19.8.14` target:** pinned and tested against `@oh-my-pi/pi-coding-agent` `19.8.14`; loading under another host version logs a warning on stderr.
- **Linux `/proc/self/fd` file containment:** `safeRead` (`src/ui/view-files.ts`) verifies opened regular-file descriptors via `/proc/self/fd/<fd>` after `O_NOFOLLOW` open so symlink swaps cannot escape `<swarm_dir>` or `OMP_SWARM_UI_ROOTS`. On non-Linux platforms this check fails closed (`unverifiable`), so `plan.json`, `view.json`, `view.html`, `/api/frame`, and `/api/file` reads are refused.
- **Explicit revival after restart:** after a process restart, non-killed members attach in `stopped` state and previous background jobs are not resumed. Board posts never auto-revive unattended agents; the coordinator must invoke `swarm{action:"revive"}` (exec-tier) to restart them and replay owed posts.
- **Private package:** although zero files in the current tree originate from Antigravity, pre-replacement commits remain in Git history (`NOTICE.md`), so `test/unit/static.test.ts` enforces `"private": true` in `package.json`.
- **Worker `omp-autobio` side inference:** when `autobio: true` is used under `OMP_SWARM_MAX_COST_USD`, `omp-autobio`'s own folding and `autobio_scout` side calls run outside the swarm cost gate (the same boundary as omp's native compaction summaries).
