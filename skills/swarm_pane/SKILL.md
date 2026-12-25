---
name: swarm_pane
description: "Operate the swarm TUI and web board, maintain plan.json, publish Progress Reel frames, manage narrator and monitor roles, and forward user feedback."
---

# Swarm Pane, Overview & System Roles

Use this skill to drive the swarm Overview, attach `narrator` or `monitor` roles, and route user feedback.

## TUI & Web Board

- **TUI:** `/swarm [overview|board|members|transcript [name]|profile <member> <path>]`
  - `overview`: goal, threads, live member counts, attention queue, Progress Reel.
  - `board`: live post stream across channels.
  - `members`: roster grouped by role with state, model/effort, spend, and unread/owed counts.
  - `transcript [name]`: member turn history.
  - `profile <member> <path>`: attach a writable external `omp-autobio` `WHOAMI.md` to an idle or stopped member's existing thread.
- **Web board (opt-in, read-only):** `/swarm-ui [status|start [port]|open|stop]` or launch with `OMP_SWARM_UI=1`.
  - Displays Overview, optional Narrator page (`view.html`), Board, Members, Graph, Transcripts, Raw JSON, and safe file previews under `<swarm_dir>` or `OMP_SWARM_UI_ROOTS`.

## Swarm Directory & Atomic Writes

- Read `<swarm_dir>` from the `swarm_dir` field returned by `swarm{action:"add"}` or `swarm{action:"status"}`.
- **No env var exists:** Never write `$SWARM_DIR` in shell commands; use the literal path.
- **Caps & safety:** `plan.json`, `view.json`, and `view.html` are each **≤ 64 KiB** regular files inside `<swarm_dir>`.
- **Atomic writes:** Invalid or half-written JSON keeps the last-good state and shows an error banner. Always write `<swarm_dir>/plan.json.tmp`, then `mv` it over `<swarm_dir>/plan.json`.

## Lightweight Overview (`plan.json`)

Write `<swarm_dir>/plan.json` to structure Overview before (or without) a narrator. A narrator's `view.json` supersedes `plan.json`'s threads while keeping `plan.json`'s `goal` as fallback.

```json
{
  "goal": { "title": "Ship billing v2", "line": "API, migration, load tests green" },
  "threads": [
    {
      "id": "api",
      "title": "Billing API",
      "goal": "Idempotent charges and webhook checks",
      "tasks": ["api-lead", "api-impl-1", "api-impl-2"]
    }
  ],
  "tasks": {
    "api-lead": "Contract + review",
    "api-impl-1": "Charge endpoint",
    "api-impl-2": "Webhook verifier"
  }
}
```

- `goal`: string (`"short goal"`) or `{ "title", "line" }`; falls back to swarm `title`.
- `threads`: `[{ "id", "title", "goal"?, "tasks": ["<member>", ...] }]` (max **20 threads × 40 members**).
- `tasks`: `{ "<member>": "<short piece>" }` overriding the row's default brief line (clamped to 80 chars).
- **Hidden-member warning:** Once `threads` is a non-empty array, Overview shows **only** listed members — unlisted live members disappear. Update `plan.json` whenever members change, or omit `threads` to list all live task members under `Work`.

## Progress Reel (Status Posts & Screenshots)

Parsed automatically from posts by the **coordinator and task roles** (`worker`, `lead`, `reviewer`). Briefs, control posts, system-role posts, and fenced code blocks (`` ``` `` / `~~~`) are ignored. Only the **newest 24 frames** are kept.

- **Progress update:** Start a line with `Progress: <headline>`; lines below become its Markdown body (**≤ 2000 chars**) until the next `Progress:`/`Screenshot:` line or end of post:
  ```markdown
  Progress: Auth middleware green
  - Token rotation and revocation tests pass
  - Next: session store load check
  ```
- **Screenshot frame:** One line per image (`.png`, `.jpg`, `.jpeg`, `.webp`; optional caption after `|`, ≤ 80 chars):
  ```markdown
  Screenshot: /abs/path/to/swarm-dir/shots/home-dark.png | Dark theme check
  ```
- Save images under `<swarm_dir>/shots/` using absolute paths (no `.`, `..`, `%`, `\`). Re-posting an image path moves it to the end instead of duplicating it.
- A narrator's non-empty `view.json` `reel.frames` replaces the board-parsed reel.

## System Roles (`narrator` and `monitor`)

Only the coordinator may add system roles. Both get `wake_mode: "anything"`, see all channels, and do not block `finish`.

```json
{ "action": "add", "role": "narrator", "brief": "Track 3 workstreams by milestone." }
```

```json
{ "action": "add", "role": "monitor", "brief": "Tick every 120s; watch for stalls." }
```

- **Call rules:**
  - Omit `name` (auto-assigned; `narrator-2`/`monitor-2` after a kill).
  - Optional: `brief`, `model`, `effort`, `autobio`, `profile`, and archived `fork` (`prev/<name>`, `g<N>/<name>`, `<session_id>:g<N>/<name>` — e.g. `fork: "prev/monitor", profile: "keep"`).
  - Forbidden: `n`, `tasks`, `channels`, `workspace`, and same-generation / coordinator `fork`.
  - Limit: at most **one live** narrator and **one live** monitor at a time.
- **`narrator`:** Read-only on the board and project; writes only `view.json` (+ optional `view.html`) in `<swarm_dir>` and `prefs.md` in `DEFAULTS_DIR`; cannot post or run background jobs; wakes on all posts including `[done]`.
- **`monitor`:** Periodic watchdog (`bash`, `read_board`, `post_message`); ticks via background sleep (honors interval in `brief`, else ~180 s), goes dormant when idle, cancels on `finish`.

## Forwarding User Feedback

The web board is read-only. Forward user UI feedback on the board verbatim:

```text
@narrator user feedback: Group review rows under a QA thread.
@narrator user feedback: on card api-health: Show p99 next to error rate.
```

- `@narrator` reaches `narrator` and numbered replacements (`narrator-2`, etc.).
- The narrator answers via `feedback_ack` in `view.json` (never on the board) and saves durable display preferences across swarms (`prefs.md`).
- Backticks do **not** escape `@` addresses — omit `@` when naming a member passively.
