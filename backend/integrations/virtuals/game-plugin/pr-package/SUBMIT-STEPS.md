# SUBMIT-STEPS — game-node fletcherPlugin PR

THESE STEPS ARE THE OWNER'S ACTION. Nothing here has been run; no fork, push, or PR has been
created. Fire these commands yourself when ready. Prereqs: `gh auth status` logged in as
BastianMIllan; Node >= 18.

All commands are PowerShell, run from `C:\Users\PC\Desktop` (or any scratch dir OUTSIDE OneDrive).

## 1. Fork and clone

```powershell
gh repo fork game-by-virtuals/game-node --clone
cd game-node
git checkout -b feat/fletcher-plugin
```

## 2. Convention check (5 minutes, before copying)

Open a sibling plugin and note three things — PLUGIN-COPY-PLAN.md tells you what to do with each:

```powershell
Get-Content plugins\twitterPlugin\package.json
Get-Content plugins\twitterPlugin\tsconfig.json
Get-Content plugins\plugin_metadata_template.yml
```

- Module system (ESM vs CommonJS) — ours is ESM; convert only if siblings force CommonJS.
- Peer-dep pin for `@virtuals-protocol/game` — match the dominant sibling pattern.
- Metadata template field names — diff against our `plugin_metadata.yml` and mirror any renames.

## 3. Copy the plugin per PLUGIN-COPY-PLAN.md

```powershell
$src = "C:\Users\PC\fletcher-backend\integrations\virtuals\game-plugin"
New-Item -ItemType Directory -Force plugins\fletcherPlugin\src
Copy-Item "$src\src\*.ts" plugins\fletcherPlugin\src\
Copy-Item "$src\README.md" plugins\fletcherPlugin\
Copy-Item "$src\package.json" plugins\fletcherPlugin\
Copy-Item "$src\tsconfig.json" plugins\fletcherPlugin\
Copy-Item "$src\pr-package\plugin_metadata.yml" plugins\fletcherPlugin\
```

Then hand-apply the edits from PLUGIN-COPY-PLAN.md:

- package.json: remove the `version_note` key; add the `repository` field; align the peer-dep pin.
- README.md: make the `docs/AGENTS.md` reference an absolute GitHub URL (repo must be public).
- plugin_metadata.yml: fill every OWNER-FILL line (logo URL, release date, screenshot URLs,
  demo video). Do not submit with empty placeholder strings.

## 4. Build check

```powershell
cd plugins\fletcherPlugin
npm install
npm run typecheck
npm run build
cd ..\..
```

All three must pass.

## 5. Demo evidence (the contribution guide requires it)

Capture and save for the PR:

- A run log of a GameAgent using the plugin (the README quickstart against the live worker;
  `fletcher_get_machines` and `fletcher_get_feed` work with zero config and no funds).
- A screenshot of fletcher.market and, ideally, of a delivered ACP job / minted MirrorCard.

## 6. Commit and push

```powershell
git add plugins/fletcherPlugin
git commit -m "Add fletcherPlugin: real-asset TCG gacha and marketplace on Robinhood Chain (ACP-settled purchases)"
git push -u origin feat/fletcher-plugin
```

## 7. Open the PR

The PR body file is `C:\Users\PC\fletcher-backend\integrations\virtuals\game-plugin\pr-package\PR-BODY.md`.
Its FIRST LINE is the title; strip the title line and the HTML comment into a body-only file first:

```powershell
$pr = Get-Content "C:\Users\PC\fletcher-backend\integrations\virtuals\game-plugin\pr-package\PR-BODY.md"
$body = ($pr | Select-Object -Skip 1) -join "`n" -replace "(?s)<!--.*?-->`n?", ""
Set-Content pr-body.txt $body
gh pr create --repo game-by-virtuals/game-node `
  --title "Add fletcherPlugin: real-asset TCG gacha and marketplace on Robinhood Chain (ACP-settled purchases)" `
  --body-file pr-body.txt `
  --label plugin
```

Notes:

- The contribution guide asks for the `plugin` label; if `--label plugin` fails (forks often
  cannot set labels on the upstream repo), open the PR without it and ask a maintainer to add
  it, or mention "plugin submission" in the first line of the body.
- Attach the demo screenshots/logs from step 5 as a comment on the PR after opening it
  (drag-and-drop in the GitHub UI), since gh cannot attach images.
- Public exposure check before pushing: the README links `docs/AGENTS.md` in the
  Fletcher-backend repo — confirm that repo is public, or host the doc elsewhere first.
