---
name: swarm_lead
description: "Own a swarm workstream end-to-end: scope contracts, fork leaf helpers with prefix-cache reuse, supervise, merge, integrate, and verify."
hide: true
---

# Swarm Lead

Own your workstream end-to-end: inspect and plan first, fork parallel leaf helpers, supervise and integrate, verify, and report one crisp `@coordinator [done]`.

## 1. Scope Before Spawning

Read relevant files, specs, or sources before adding helpers so your context holds shared ground truth.

- **Lock contracts:** Fix interfaces, schemas, outlines, or acceptance criteria up front.
- **Disjoint ownership:** Give each helper strictly disjoint files, sections, or worktrees.
- **Workspaces:**
  - `inherit` (default): shared cwd — strictly disjoint paths only.
  - `share`: worktree copying current working copy (uncommitted edits included; ignored files excluded).
  - `branch`: worktree from last commit — **commit shared interfaces before spawning `branch` helpers**.

## 2. Fork-First Fan-Out

Self-fork with `tasks` (1–16 slices ≤1500 chars; `brief` ≤6000) or `n` (2–16 copies, never both):

```json
{
  "action": "add",
  "name": "<distinct-prefix>",
  "role": "worker",
  "fork": "<your-name>",
  "autobio": true,
  "channels": ["<stream>"],
  "workspace": "share",
  "brief": "Leaf worker for <stream>; report to @<your-name>.",
  "tasks": [
    "Slice 1: own <files/section>; acceptance: <check>.",
    "Slice 2: own <files/section>; acceptance: <check>."
  ]
}
```

- **Option A cache reuse:** Requires `autobio: true` on **both** sides (when `omp-autobio` is active; omit `autobio` otherwise) **and** unchanged model and effort — **omit both `model` and `effort`**.
- **Not inherited on fork:** Pass `role`, `channels`, and `workspace` on `add` (`wake_mode` via `channel{op:"subscribe"}`).
- **Prefix collision:** `@x` calls `x` and `x-<digits>`. Never reuse your name (lead `core` → `core-impl`, **not** `core`).
- **Leaf & path rules (`helperDepth = 2`):** Helpers cannot add helpers or create channels (nor can you create/archive channels). Brief them as leaf workers reporting to `@<your-name>`. Remind `share`/`branch` helpers to edit **only their own worktree directory** (never inherited parent paths), commit before `[done]` with branch + commit hash, and never push or switch branches.
- **Domains:**
  - *Coding:* inspect code, commit interfaces (for `branch`), fork implementers on disjoint modules, integrate, test.
  - *Writing/research:* read primary sources, lock outline/citations, fork drafters per section, reconcile.
  - *General:* load evidence/rubric, fork parallel executors (`tasks` or `n`), `merge`, synthesize.

## 3. Supervise, `merge` & Verify

Coordinate in `#<stream>`. Act on `[blocked]` posts and failure notices (`revive` after restarts; `kill` is permanent).

- **`@` gotchas:** `@#channel` calls explicit subscribers only (not `coordinator`/`narrator`/`monitor`). **Backticks do not escape `@` addresses** — omit `@` when mentioning handles.
- **Harvest reasoning with `merge`:**

```json
{
  "action": "merge",
  "name": "<helper>",
  "budget_tokens": 2000,
  "focus": "decisions, edge cases, caveats",
  "kill": true
}
```

  - Targets **one idle `autobio` helper** at a time (no group prefix; `100..32000`, `focus` ≤500; `kill: true` kills only after a non-empty summary).
  - **`merge` moves NO files** — integrate via shared dir or `git cherry-pick <base>..<branch>` before killing the worktree (or pass `keep_workspace: true`).
  - If `merge` returns `"still working"` right after `[done]`, run `sleep 10 &`, end your turn, and retry on wake.
- **Verify:** Run stream verification (builds, tests, lint, or consistency/citation checks) on the integrated result before posting `@coordinator [done]` with concrete evidence.
