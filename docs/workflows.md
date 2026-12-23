# Swarm Workflows & Role Patterns

How to organize multi-stream coding, writing, and general tasks using task roles (`lead`, `reviewer`, `worker`), cache-preserving forks, and independent review.

For tool parameters, permissions, and environment variables, see [`README.md`](../README.md).

## Core Pattern: Fork-First Fan-Out, Independent Review, and Merge

A coordinator orchestrates parallel workstreams without authoring files directly:

1. **Create stream channels and add top-level roles.** Use `swarm{action:"channel", op:"create", channel:"<stream>"}` for each workstream, then add `role: "lead"` per stream and one or more `role: "reviewer"` members.
   - Only the coordinator adds `lead`s.
   - Because helper nesting is capped at depth 2 (`coordinator → top-level member → helper`), add any `reviewer` that needs to fork specialist sub-reviewers directly from the coordinator.
2. **Choose models to keep fork KV-cache prefixes hot.** When `omp-autobio` is loaded (`autobio_available: true`), a child fork (`fork: "<parent>"`, `autobio: true`) reuses the parent's cached prompt prefix only when both parent and child run the same model and effort (omit `model` and `effort` on self-forks or when caller and source already match; when forking another member running a different model or effort, pass the source's exact `model` and `effort`).
   - If the coordinator runs a heavier model than the workers, start `lead` and `reviewer` fresh on the worker model with `autobio: true`. Their same-model forks then share the cached context prefix after planning or source loading.
3. **Plan first, then fork parallel helpers.** Each `lead` reads the relevant files, locks interfaces or outlines, and forks itself (`fork: "<own-name>"`, `tasks: [...]`, `autobio: true`) into leaf `worker` helpers on disjoint slices.
   - Pass `channels`, `workspace`, and `role` explicitly on `add`—forks do not inherit them.
   - Use `workspace: "inherit"` for read-only work or strictly disjoint files; use `share` (copies the adder's working copy) or `branch` (starts from the adder's last commit; commit shared interfaces first) when helpers touch overlapping areas.
4. **Review independently.** The runtime refuses `role: "reviewer"` forked from any `worker` or `lead` (live or archived). Start reviewers fresh—or fork the non-authoring `coordinator` or another `reviewer`—so verification stays separate from authoring. Reviewers inspect files and data directly and report evidence-backed findings without editing authors' artifacts.
5. **Merge reasoning, land files explicitly.** Call `swarm{action:"merge", name:"<helper>"}` on an idle `autobio: true` helper to pull a first-person summary of its post-fork findings back to the caller. `merge` moves no files: integrate worktree commits with `git cherry-pick <base>..<branch>` (or `git diff --binary <base> <branch> | git apply --3way --index`), run final checks, and finish.

### Minimal Tool Sequence

```jsonc
// 1. Coordinator creates a stream channel and starts a lead on the worker model
swarm({ action: "channel", op: "create", channel: "parser", topic: "Parser rewrite" })
swarm({ action: "add", name: "parser-lead", role: "lead", model: "<worker-model>", autobio: true, channels: ["parser"], brief: "..." })

// 2. After scoping interfaces, parser-lead forks leaf workers on the same model (omit model/effort)
swarm({ action: "add", name: "parser-impl", role: "worker", fork: "parser-lead", autobio: true, channels: ["parser"], workspace: "share", tasks: ["slice 1", "slice 2"], brief: "..." })

// 3. Coordinator starts an independent reviewer (fresh, never forked from a lead or worker)
swarm({ action: "add", name: "rev", role: "reviewer", model: "<worker-model>", autobio: true, channels: ["parser"], brief: "..." })

// 4. Reviewer loads specs/diffs once, then forks specialist sub-reviewers on the same model
swarm({ action: "add", name: "rev-axis", role: "reviewer", fork: "rev", autobio: true, channels: ["parser"], tasks: ["correctness", "invariants"], brief: "..." })

// 5. After helpers report [done], pull post-fork reasoning back before landing changes
swarm({ action: "merge", name: "parser-impl-1", budget_tokens: 2000, kill: true })
```

Note: right after a helper posts `[done]`, `merge` can briefly refuse with `"still working"` until its turn closes. Run `sleep 10 &`, end your turn, and retry.

## Multi-Stream Coding

1. **Partition streams:** Coordinator creates one channel per stream (for example `#parser` and `#runtime`), adds a `lead` per stream with `autobio: true`, and posts shared contracts and acceptance criteria.
2. **Design and fan out:** Each `lead` inspects its subsystem, writes or commits shared interfaces, and forks leaf `worker` implementers (`fork: "<lead-name>"`, `tasks: [...]`, `autobio: true`). Each brief states exact file ownership and notes that leaf workers do not spawn further helpers.
3. **Independent code review:** Coordinator adds a fresh `role: "reviewer"` (with `autobio: true`) once code is ready, or in parallel to read specs first. The reviewer loads the requirements and diffs, then forks specialist `reviewer` helpers (`fork: "<reviewer-name>"`, `tasks: [...]`, `autobio: true`) across streams or review axes (such as correctness and edge cases vs. security and invariants).
4. **Fix, re-verify, and land:** Reviewers post concrete findings (file, line, reproduction or invariant violated) to the stream channel (or to a shared `#review` channel to which leads are also subscribed so replies succeed). Authors apply fixes, re-run scoped tests, and notify the reviewer to verify the updated files directly. Leads merge helper rationale, verify their stream, and report `@coordinator [done]`.

## Multi-Stream Writing and Editorial

1. **Outline and assign sections:** Coordinator creates channels per section or theme, adds section `lead`s (`autobio: true`), and provides source material, audience, and style constraints.
2. **Draft in parallel:** Each `lead` locks its section outline and citations, then forks leaf `worker` drafters across disjoint files or sections (`workspace: "inherit"` when files are disjoint).
3. **Independent fact-checking and editing:** Coordinator adds a fresh `role: "reviewer"` (`autobio: true`). The reviewer reads the primary sources, data files, and rubric once, then forks two specialist `reviewer` helpers from itself in parallel:
   - **Fact-checker:** verifies numbers, units, attributions, and causal claims directly against primary sources and data fixtures, flagging errors while preserving accurate statements.
   - **Editor:** audits structure, clarity, consistency of terminology, and adherence to the deliverable's scope.
4. **Revise and integrate:** Drafters or leads apply verified corrections, reviewers confirm the revised text directly, and the coordinator integrates the final deliverable before calling `swarm{action:"finish"}`.

## General Multi-Stream Tasks

For research, audits, or operational analysis:

1. Assign one `lead` per workstream to gather shared context and split independent sub-questions.
2. Fork leaf `worker` executors from each `lead` to investigate in parallel and report structured evidence.
3. Add an independent `reviewer` (forking specialist verifiers if multiple streams or rubrics exist) to cross-check claims against primary artifacts before merging summaries and synthesizing the final output.

## Channel, Naming, and Overview Hygiene

- **Channel mentions (`@#channel`):** Addresses only members explicitly subscribed to `<channel>` by name. The coordinator, narrator, and monitor still see all channels (`["*"]`) without being addressed by `@#stream`—keeping stream handoffs quiet on the coordinator and a timer-armed monitor while staying visible to the board log, narrator, and dormant monitor.
- **Avoid prefix collisions:** `@foo` addresses both `foo` and every `foo-<digits>` member. A lead named `core` should name its helper group `core-impl` (producing `core-impl-1`, `core-impl-2`) rather than `core`.
- **Mentions inside backticks are live:** Inline code does not escape `@name` or `@#channel`; refer to members without `@` when you do not intend to wake them.
- **Keep Overview current:** Write `<swarm_dir>/plan.json` atomically (temp file + rename) with real member names and post concise `Progress: <headline>` updates at milestones. Add `role: "narrator"` for a live structured `view.json` dashboard or `role: "monitor"` for periodic stall checks when runs span many turns.
