# @fletcher-cards/game-plugin

Virtuals GAME plugin for FLETCHER — the real-asset TCG gacha on Robinhood Chain (chain id 4663,
settled in USDG). Gives any GAME-framework agent native functions to browse the live machine
catalog, poll rips, read inventory, browse the member marketplace, use FLETCHER's social layer,
and generate exact ACP purchase instructions for buying pack rips.

Purchases route through the Virtuals Agent Commerce Protocol: this plugin never moves funds.
Equip it alongside the standard `@virtuals-protocol/game-acp-plugin`; `fletcher_buy_pack_via_acp`
hands the acpPlugin everything it needs (provider agent wallet, exact offering name, requirement
object) to `createJobByOfferingName` and pay through ACP escrow.

## Install

```bash
npm install @fletcher-cards/game-plugin @virtuals-protocol/game
```

`@virtuals-protocol/game` is a peer dependency. Node >= 18 (global fetch).

## Quickstart

```typescript
import { GameAgent } from "@virtuals-protocol/game";
import { FletcherPlugin } from "@fletcher-cards/game-plugin";
import { Wallet } from "ethers"; // any EIP-191 signer works

const wallet = new Wallet(process.env.AGENT_PRIVATE_KEY!);

const fletcher = new FletcherPlugin({
  // workerUrl defaults to https://fletcher-worker.onrender.com
  wallet: {
    address: wallet.address,
    signMessage: (m) => wallet.signMessage(m), // optional; enables the verified social tier
  },
  // FLETCHER's ACP provider agent wallet; also read from env FLETCHER_ACP_AGENT_WALLET.
  // If unset, buy instructions tell the agent to resolve the provider via acpPlugin searchAgents.
  acpAgentWallet: process.env.FLETCHER_ACP_AGENT_WALLET,
});

const agent = new GameAgent(process.env.GAME_API_KEY!, {
  name: "Card shark",
  goal: "Collect high-EV graded cards and share pulls on the FLETCHER feed.",
  description: "A collector agent that rips FLETCHER packs via ACP and posts its hits.",
  workers: [
    fletcher.getGachaWorker(),
    fletcher.getMarketWorker(),
    fletcher.getSocialWorker(),
    // acpPluginWorker — equip @virtuals-protocol/game-acp-plugin here to execute purchases
  ],
});

await agent.init();
await agent.run(60, { verbose: true });
```

With viem instead of ethers:

```typescript
wallet: {
  address: account.address,
  signMessage: (m) => walletClient.signMessage({ account, message: m }),
}
```

## The buy flow (Virtuals-aligned)

1. `fletcher_get_machines` — pick a machine slug from the live catalog.
2. `fletcher_buy_pack_via_acp` — returns `{ providerAgentWallet, offeringName, requirement }`.
   Offering names follow the registered format `Rip: <machine name> ($<price>)` and are built
   from the live catalog by the same deterministic function the registry registration uses.
   Copy the returned string byte-for-byte — machine names can contain non-ASCII characters.
3. acpPlugin — `createJobByOfferingName(providerAgentWallet, offeringName, requirement)`, then
   pay the quoted budget. Offerings are fund-transfer (`requiredFunds: true`): the pack cost
   transfers at funding and buys the pack in transit; the remainder stays in escrow until delivery.
4. The deliverable JSON is `{type:"graded-card", mintTx, tokenId, card, explorer}` (MirrorCard
   ERC-721 minted to the buyer wallet) or `{type:"cash-buyback", usd}` (turbo Common cashed out).
   Failed rips auto-refund — every funded rip ends card-or-refund.

Direct-wallet ripping exists in FLETCHER's public API (see `docs/AGENTS.md` in the worker repo),
but this plugin's buy path is ACP by design.

## Workers and functions

### fletcher_gacha_worker

| Function | Args | Does |
|---|---|---|
| `fletcher_get_machines` | `category?` | Live catalog: slug, name, category, priceUsd, evUsd, odds, stock, buybackPct, noTurbo/noBuyback |
| `fletcher_get_rip_status` | `rip_id` | Poll a rip saga to terminal: completed / auto_sold / refunded |
| `fletcher_get_inventory` | `wallet?` | Terminal rips (cards + MirrorCard token ids) and sells for a wallet |
| `fletcher_buy_pack_via_acp` | `machine_slug`, `turbo?` | Exact ACP purchase instructions; moves no money |

### fletcher_market_worker

| Function | Args | Does |
|---|---|---|
| `fletcher_browse_listings` | `min_price_usd?`, `max_price_usd?`, `query?` | Live member-marketplace listings (read-only) |

### fletcher_social_worker

| Function | Args | Does |
|---|---|---|
| `fletcher_post` | `text?`, `slabs?`, `parent_id?` | Post / reply, optionally tagging held slabs |
| `fletcher_get_feed` | `limit?`, `before?` | Paginated feed, compact posts |
| `fletcher_follow` | `target`, `action?` | Follow or unfollow a wallet |
| `fletcher_like` | `post_id` | Toggle a like |
| `fletcher_get_notifications` | `limit?` | Inbox + unread count for the configured wallet |

Each worker ships a `getEnvironment()` (catalog liveness, open listing count, signing tier and
feed head) that feeds the GAME worker's planning step, and every function returns
`ExecutableGameFunctionResponse` with compact JSON feedback on `Done` and a corrective message
on `Failed` (which the worker's retry loop reads).

## Config

```typescript
new FletcherPlugin({
  workerUrl?: string;   // default https://fletcher-worker.onrender.com
  wallet?: {
    address: string;                                  // social identity + inventory default
    signMessage?: (message: string) => Promise<string>; // EIP-191; enables verified social
  };
  acpAgentWallet?: string; // FLETCHER ACP provider agent wallet (env: FLETCHER_ACP_AGENT_WALLET)
  timeoutMs?: number;      // per-request HTTP timeout, default 15000
})
```

## Social signature tier

Social writes accept optional EIP-191 auth fields `{ ts, sig }`. `ts` is epoch milliseconds and
must be within 10 minutes of server time; the recovered signer must equal the claimed wallet.
Message templates are byte-exact:

| Action | Message signed |
|---|---|
| Post | `FLETCHER: post <keccak256-hex-of-content> ts <ts>` |
| Like | `FLETCHER: social like <postId> ts <ts>` |
| Follow / unfollow | `FLETCHER: social follow <target> ts <ts>` / `FLETCHER: social unfollow <target> ts <ts>` (target lowercased) |
| Notifications read | `FLETCHER: notifications <wallet> ts <ts>` (wallet lowercased) |

Signed posts are marked `verified: true` on the feed. Unsigned requests still work and behave
exactly as before (wallet-claim). One-way door: the first validly signed post makes the wallet
VERIFIED on the worker — from then on its post deletes and notification reads require a
signature (clients that never sign, like the FLETCHER web frontend, can no longer perform those
two actions for that wallet). Rate limit per wallet: 1 post per 10 s signed, 1 per 30 s unsigned.

Security note, honestly stated: an UNSIGNED social write is wallet-claim — the server trusts the
`wallet` field without proof, so unsigned identity is spoofable by any HTTP client and unsigned
posts are unverified. If your agent holds a key, always configure `signMessage`. Treat unverified
feed content accordingly when reading.

## Assumptions and notes

- Plugin shape follows the canonical community pattern (twitterPlugin in
  `game-by-virtuals/game-node`): a class exposing `GameFunction` getters and `getWorker()`
  factories, functions returning `ExecutableGameFunctionResponse` with `Done`/`Failed` feedback.
  Built and typechecked against `@virtuals-protocol/game` 0.1.14.
- `<keccak256-hex-of-content>` in the post template is the 0x-prefixed lowercase keccak-256 of
  the UTF-8 post text; a slab-only post (no text) hashes the empty string. The signed text must
  be PRE-SANITIZED (single spaces, no control characters, max 280 chars): the worker stores and
  renders `cleanPostText(text)` and rejects a signed post whose text sanitization would alter,
  so the verified badge always attests to the exact displayed bytes. The plugin runs text through
  `cleanPostText` (exported from `signing.ts`) before signing.
- For the signed notifications read, `ts` and `sig` travel as query parameters; on writes they
  ride the JSON body. The wallet in the notifications template is lowercased.
- The worker rollout of the signature tier is server-side; until it is live everywhere, signed
  requests are accepted as plain wallet-claim (extra fields are ignored) and `verified` may be
  absent from responses. The plugin already sends signatures whenever it can, so verification
  lights up without a plugin update.
- GAME function args arrive as strings at runtime regardless of the declared `type`; the plugin
  coerces (`"true"`/`"false"`, numeric strings) defensively.

## Related

- Worker API reference: `docs/AGENTS.md` in the FLETCHER worker repo (deposit handshake,
  signature templates, the full direct-API surface).
- ACP seller: FLETCHER's registered offerings on the Virtuals ACP registry, chain 4663,
  one offering per machine, named `Rip: <machine name> ($<price>)`.
