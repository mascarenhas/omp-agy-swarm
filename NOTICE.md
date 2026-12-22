# NOTICE

This repository is private and for personal use (`"private": true` in `package.json`).

## Files derived from Antigravity

- `src/board/channels.ts` is a typed port of `channels.mjs` from Google Antigravity's swarm board
  sidecar (`agy-swarm/plugins/swarm/sidecars/swarm_board/`), with the same names and semantics. An
  oracle test compares the two when `AGY_SWARM_REF` points at the upstream sidecar directory.
- The skill texts under `skills/` are adapted from Antigravity's `native_swarm`, `swarm_pane`,
  `swarm_narrator` and `swarm_monitor` skills.

A public release needs clearance for these files, or replacements. Until then
`test/unit/static.test.ts` fails if the package loses `"private": true`.

## Web board

The web board (`web/` and `src/ui/web/`) contains no Antigravity code, styles or artwork. It was
written for this project from a functional specification, without reading the vendored frontend
files it replaced or their Git history. Its authors had read this repository's own server code and
browser test for that frontend, which named some of its routes, fields and selectors. The routes
`/api/frame`, `/api/file` and `/api/transcript` and the graph's edge fields (`from`, `to`, `count`,
`direct`, `viaAll`) keep their names; the rest of the API was designed anew. The board has no
third-party runtime dependencies and loads nothing from other hosts. The raster images in
`web/assets/` were generated with an image model from prompts written for this project.

Commits made before that replacement still contain the vendored Antigravity files.
