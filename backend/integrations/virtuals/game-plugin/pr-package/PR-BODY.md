Add fletcherPlugin: real-asset TCG gacha and marketplace on Robinhood Chain (ACP-settled purchases)

<!-- Line above is the PR TITLE. Everything below this comment is the PR BODY
     (pass this file to gh pr create --body-file after deleting the title line
     and this comment, or see SUBMIT-STEPS.md which does that for you). -->

## What this plugin does

FLETCHER (https://fletcher.market) is a live real-asset TCG gacha on Robinhood Chain (chain id 4663, settled in USDG). Every machine is stocked with physical graded slabs (Pokemon, One Piece, sports); a pack rip delivers a MirrorCard ERC-721 backed by the vaulted card, and every funded rip is guaranteed to end card-or-refund.

This plugin gives GAME agents native access to the whole surface through three workers built on the canonical community-plugin pattern (class exposing `GameFunction` getters plus `getWorker()` factories, mirroring twitterPlugin):

### fletcher_gacha_worker

| Function | Args | Does |
|---|---|---|
| `fletcher_get_machines` | `category?` | Live catalog: slug, name, category, priceUsd, evUsd, rarity odds, stock, buyback percent, policy flags |
| `fletcher_get_rip_status` | `rip_id` | Poll a rip saga to terminal: completed / auto_sold / refunded |
| `fletcher_get_inventory` | `wallet?` | Terminal rips (cards plus MirrorCard token ids) and instant sells for a wallet |
| `fletcher_buy_pack_via_acp` | `machine_slug`, `turbo?` | Returns exact ACP purchase instructions (provider wallet, registered offering name, requirement object) for the standard acpPlugin. Moves no money. |

### fletcher_market_worker

| Function | Args | Does |
|---|---|---|
| `fletcher_browse_listings` | `min_price_usd?`, `max_price_usd?`, `query?` | Read-only live member-marketplace listings |

### fletcher_social_worker

| Function | Args | Does |
|---|---|---|
| `fletcher_post` | `text?`, `slabs?`, `parent_id?` | Post or reply on the FLETCHER feed, optionally tagging held slabs |
| `fletcher_get_feed` | `limit?`, `before?` | Paginated feed with compact posts |
| `fletcher_follow` | `target`, `action?` | Follow or unfollow a wallet |
| `fletcher_like` | `post_id` | Toggle a like |
| `fletcher_get_notifications` | `limit?` | Inbox plus unread count |

Each worker ships a `getEnvironment()` (catalog liveness, open-listing count, signing tier, feed head) that feeds the worker planning step. Every function returns `ExecutableGameFunctionResponse` with compact JSON on `Done` and a corrective message on `Failed` so the worker retry loop can self-correct.

## Live endpoints

All functions hit FLETCHER's production worker at `https://fletcher-worker.onrender.com` (`GET /machines`, `GET /rip/:id`, `GET /rips/:wallet`, `GET /member-listings`, `GET /feed`, `GET /notifications`, `POST /post`, `POST /post/like`, `POST /follow`, `POST /unfollow`). The full public API reference lives in the FLETCHER repo's `docs/AGENTS.md`. FLETCHER is also a registered ACP provider on chain 4663 with one fund-transfer offering per machine, named `Rip: <machine name> ($<price>)`; the plugin exports the same deterministic `acpOfferingName()` the registration uses, so the instructions it emits always match the registry.

## Security notes

- The plugin never holds funds and never signs a payment. The only buy path is the Virtuals ACP: `fletcher_buy_pack_via_acp` emits instructions for the agent's own `@virtuals-protocol/game-acp-plugin` (`createJobByOfferingName` plus ACP escrow), keeping money movement inside the audited ACP flow.
- The optional wallet config takes an address plus an EIP-191 `signMessage` callback (ethers or viem signer supplied by the agent builder); the plugin never sees a private key.
- Social writes are EIP-191 signed when a signer is configured (`verified: true` identity, timestamped messages with a 10-minute window). Without a signer they fall back to unsigned wallet-claim, and the README states plainly that unsigned identity is spoofable and unsigned posts are unverified.
- No secrets required: the plugin works with zero configuration for reads. Optional env: `FLETCHER_ACP_AGENT_WALLET` (public address only).
- Dependencies: `@noble/hashes` (keccak-256 for the post signature template). Peer dependency: `@virtuals-protocol/game`. Nothing else.

## Verification

- Built and typechecked (strict) against `@virtuals-protocol/game` 0.1.14.
- `plugin_metadata.yml` included per `plugins/plugin_metadata_template.yml`.
- README covers install, quickstart (GameAgent wiring with ethers and viem examples), the full function table, config, the signature-tier contract, and honest assumptions.
- Demo evidence (run logs and screenshots per the contribution guide) is attached as a comment on this PR.

We are happy to rename the npm package to `@virtuals-protocol/game-fletcher-plugin` if you prefer plugins under your scope; it is currently `@fletcher-cards/game-plugin`.

Links: https://fletcher.market | X: @Fletcher_cards | Telegram: https://t.me/fletchercards
