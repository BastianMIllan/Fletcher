# PLUGIN-COPY-PLAN — @fletcher-cards/game-plugin into game-node/plugins/fletcherPlugin

Target repo: https://github.com/game-by-virtuals/game-node
Target directory: `plugins/fletcherPlugin/` (matches the repo's camelCase convention: twitterPlugin, acpPlugin, onChainActionsPlugin, ... — 26 existing plugins, all `plugins/<name>Plugin` or short camelCase names). VERIFIED against the live plugins listing.

Source: `C:\Users\PC\fletcher-backend\integrations\virtuals\game-plugin\`

## File mapping

| Source (this repo) | Destination (game-node fork) | Action |
|---|---|---|
| `src/fletcherPlugin.ts` | `plugins/fletcherPlugin/src/fletcherPlugin.ts` | copy verbatim |
| `src/http.ts` | `plugins/fletcherPlugin/src/http.ts` | copy verbatim |
| `src/signing.ts` | `plugins/fletcherPlugin/src/signing.ts` | copy verbatim |
| `src/types.ts` | `plugins/fletcherPlugin/src/types.ts` | copy verbatim |
| `src/index.ts` | `plugins/fletcherPlugin/src/index.ts` | copy verbatim |
| `README.md` | `plugins/fletcherPlugin/README.md` | copy, then apply the two edits below |
| `package.json` | `plugins/fletcherPlugin/package.json` | copy, then apply the edits below |
| `tsconfig.json` | `plugins/fletcherPlugin/tsconfig.json` | copy verbatim (align only if sibling plugins differ; see checks) |
| `pr-package/plugin_metadata.yml` | `plugins/fletcherPlugin/plugin_metadata.yml` | copy after filling the OWNER-FILL fields |

## Explicitly NOT copied

- `HOSTED.md` — GAME Cloud custom-function spec; fletcher-backend-specific, not part of the SDK plugin.
- `node_modules/`, `package-lock.json`, `dist/` — sibling plugins are source-only npm workspaces (ASSUMED: lockfiles are not committed per-plugin; CONFIRM at fork time by checking whether e.g. `plugins/twitterPlugin/` contains a lockfile, and mirror whatever the siblings do).
- `pr-package/` itself.

## package.json edits at copy time

1. `name` — DECISION for the PR: keep `@fletcher-cards/game-plugin` (we control the npm scope), or request `@virtuals-protocol/game-fletcher-plugin` from maintainers. VERIFIED precedent: third-party plugins are published under the `@virtuals-protocol` scope (game-twitter-plugin, game-s3-plugin, game-acp-plugin), so maintainers may rename on merge. Recommendation: submit as `@fletcher-cards/game-plugin` and state in the PR body that we are happy to rename to `@virtuals-protocol/game-fletcher-plugin` if they prefer. Do not guess their choice.
2. `peerDependencies["@virtuals-protocol/game"]` — currently `^0.1.7` (built and typechecked against 0.1.14 devDependency). ASSUMED acceptable; CONFIRM at fork time what version sibling plugins pin and match the dominant pattern.
3. `version_note` field — nonstandard package.json key; harmless, but remove it in the copied package.json and keep the note in README only (it already is).
4. `repository` field — add `{"type":"git","url":"https://github.com/game-by-virtuals/game-node.git","directory":"plugins/fletcherPlugin"}` to match monorepo convention (ASSUMED: check a sibling's package.json and mirror it exactly).

## README.md edits at copy time

1. In "Related", the line referencing `docs/AGENTS.md` "in this repo" must become an absolute link: `https://github.com/BastianMIllan/Fletcher-backend/blob/main/docs/AGENTS.md` (OWNER CHECK: this URL is only reachable if the Fletcher-backend repo is public; if it is private, host AGENTS.md publicly first or drop the link).
2. Same fix for the `HOSTED.md`/worker-repo references if any remain relative.

## Module-system check (do at fork time, before committing)

Our package is ESM (`"type": "module"`, `module: NodeNext`, `.js` import specifiers). UNVERIFIED whether game-node plugin workspaces build as ESM or CommonJS. At fork time: open `plugins/twitterPlugin/tsconfig.json` and `package.json`; if the siblings are CommonJS, either keep ours as-is if the workspace tooling allows per-package module settings, or convert (drop `"type":"module"`, switch tsconfig `module` to the sibling value, remove `.js` suffixes from relative imports). The source has no Node-ESM-only APIs, so a CommonJS conversion is mechanical.

## Build verification before the PR

From the fork root (assuming npm workspaces or per-plugin install like the siblings):

```
cd plugins/fletcherPlugin
npm install
npm run typecheck
npm run build
```

All three must pass. The contribution guide (VERIFIED) also asks for demo evidence — attach the screenshots/logs listed in SUBMIT-STEPS.md.
