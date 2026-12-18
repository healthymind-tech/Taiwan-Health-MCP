# Country packs

A country pack is a folder `packs/<id>/` with a `pack.yaml` manifest. The server
reads `PACKS` (comma-separated ids; unset → `tw`) at startup, loads each
manifest through `node-server/src/packs/loader.ts` and logs what it found.

**Phase 2 (now): packs are shells.** `packs/tw/pack.yaml` documents where the
Taiwan-specific code and data live today (`impl` / `source`, repo-relative) and
the values the core still hard-codes (`status: shell`). Nothing in the core reads
a pack for behaviour yet, so `PACKS` unset, `PACKS=tw` and a missing `packs/`
folder all serve exactly the same tools and responses.

| Variable | Meaning |
|----------|---------|
| `PACKS` | Pack ids to load, first = deployment default. Unset → `tw`. Set explicitly and a pack fails to load → startup error. Unset and `tw` missing → warning, server starts as before. |
| `PACKS_DIR` | Override the `packs/` folder. Default: `dist/../packs` (app image `/app/packs`) or `dist/../../packs` (repo checkout, worker image). |

Manifest schema: `node-server/src/packs/manifest.ts` (zod, unknown keys rejected,
`id` must equal the folder name, `core` is a semver range over `SERVER_VERSION`).
Plan: the "Core 與 Country Pack 拆分規劃" document, phases 3–5 (providers, mixed-tool
rules, International pack).
