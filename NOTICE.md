# NOTICE

This repository is private and for personal use (`"private": true` in `package.json`).

## Clean-room status of the current tree

No files in the current working tree originate from Google Antigravity code, skill text, styles, or artwork. All components that previously carried Antigravity material have been replaced through clean-room rewrites:

- **Web board (`web/` and `src/ui/web/`):** Written for this project from a functional specification without reading the prior frontend files or their Git history. Its authors had read this repository's own server code and browser test, which named some routes, fields, and selectors. The routes `/api/frame`, `/api/file`, and `/api/transcript` and the graph edge fields (`from`, `to`, `count`, `direct`, `viaAll`) keep their names; the rest of the API was designed anew. The board has no third-party runtime dependencies and loads nothing from other hosts. The raster images in `web/assets/` were generated with an image model from prompts written for this project.
- **Channel and mention semantics (`src/board/channels.ts`):** Written from scratch against this repository's own callers (`src/board/board.ts`, `src/runtime/`, and `src/tools/`) and behavioral contract after deleting the prior module, oracle test, and fixture file, without inspecting the deleted source or Git history. `src/board/board.ts` and `src/board/types.ts` were authored independently for this repository.
- **Bundled skills (`skills/`):** Written from scratch for this repository's role, runtime, and UI contracts after deleting all prior files under `skills/`, without inspecting the deleted skill texts or Git history.

## Git history and package visibility

Earlier commits in this repository's Git history predating these replacements still contain the prior Antigravity files. `package.json` therefore retains `"private": true` (enforced by `test/unit/static.test.ts`) until the repository history is rewritten or published from a fresh root commit.
