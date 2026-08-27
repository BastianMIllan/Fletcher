# Building on FLETCHER

**The partner guide to running your own gacha on FLETCHER's backend: rips, marketplace, inventory, sell-back, everything.**

FLETCHER (https://fletcher.cards) is a real-asset trading-card platform on Robinhood Chain. Every card is a physical, professionally graded slab (PSA / CGC / BGS) held in insured custody by Collector Crypt and represented on-chain as a MirrorCard NFT backed 1:1 by the physical card. All settlement is on-chain in USDG.

This document gives your team everything needed to build **your own gacha product on our rails**: your storefront, your brand, your UI — our machines, custody, settlement, and card data underneath. This is exactly the same API fletcher.cards itself runs on; nothing here is a reduced partner tier. No API key is required. If it is in here, it is live today.

**The core guarantee:** every paid rip terminates in exactly one of two states — a MirrorCard in the buyer's wallet, or a full refund. There is no third state. Stuck flows are resolved automatically by the worker's self-healing sweep.

---

## 1. Quick facts

| | |
|---|---|
| Chain | Robinhood Chain, chainId **4663** |
| Settlement token | USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` (6 decimals) |
| Worker API base | `https://fletcher-worker.onrender.com` |
| Explorer | https://robinhoodchain.blockscout.com |
| Contract discovery | `GET /config` returns `intake`, `mirror`, `mover`, `treasury`, `usdg`, `chainId`, `vaultRecipient` |
| API keys | **None.** Reads are public; money moves are authorized by tagged on-chain deposits or wallet signatures |

Always discover contract addresses from `GET /config` at runtime rather than hardcoding them. The only address safe to pin is USDG.

---

## 2. Discovery reads

| Endpoint | What you get |
|---|---|
| `GET /health` | `{ ok, uptimeMs, maintenanceUntil }` — gate every money flow on this |
| `GET /machines` | Full machine catalog with live prices, EV, odds, stock, buyback rates |
| `GET /machine-stock/<slug>` | Can this machine serve a regular rip right now, or only turbo |
| `GET /config` | Contract addresses + `vaultRecipient` (needed in POST /rip) |

`priceUsd` is the sticker price (`basePriceUsd + feeUsd`). `basePriceUsd` is Collector Crypt's raw pack price — the deposit math below uses THIS — and `feeUsd` is the FLETCHER pack margin.

### The gacha catalog

29 machines across five categories. **`GET /machines` is the authoritative live list** (prices, odds, and stock move; machines get added and retired) — the snapshot below is what is live as of 2026-07-29. `buyback` is the instant sell-back rate within 72h of the rip; `turbo` means a Common pull can auto-sell for instant cash.

**Pokémon**

| Machine | Slug | Price | Buyback | Turbo |
|---|---|---|---|---|
| Starter Pokémon Pack | `pokemon_25` | $25 | 85% | yes |
| Elite Pokémon Pack | `pokemon_50` | $50 | 85% | yes |
| Sealed Pokémon Pack | `sealed_80` | $80 | 90% | yes |
| Fire & Grass Pack | `firegrass_100` | $100 | 90% | yes |
| Water Pack | `water_100` | $100 | 90% | yes |
| 151 & Friends Pack | `pokemon_151` | $151 | 90% | yes |
| Legendary Pokémon Pack | `pokemon_250` | $250 | 90% | yes |
| Charizard Pack | `echarizard_250` | $250 | 90% | yes |
| Vintage 90s Pack | `ev90s_500` | $500 | none | no |
| Grail Pokémon Pack | `pokemon_1000` | $1000 | 93% | yes |
| Mythic Pokémon Pack | `pokemon_2500` | $2500 | 93% | yes |

**One Piece**

| Machine | Slug | Price | Buyback | Turbo |
|---|---|---|---|---|
| One Piece Ocean Blue Pack | `onepiece_50` | $50 | 85% | yes |
| One Piece Gacha Pack | `onepiece_250` | $250 | 90% | yes |
| One Piece Emperor Pack | `onepiece_1000` | $1000 | 93% | yes |

**Sports**

| Machine | Slug | Price | Buyback | Turbo |
|---|---|---|---|---|
| Football Pack | `football_50` | $50 | 85% | yes |
| Soccer Pack | `soccer_50` | $50 | 90% | yes |
| Baseball Pack | `baseball_50` | $50 | 85% | yes |
| Basketball Pack | `basketball_50` | $50 | 85% | yes |
| Sports Pack | `sports_100` | $100 | 90% | yes |
| Football Elite Pack | `football_100` | $100 | 90% | yes |
| Soccer Elite Pack | `soccer_100` | $100 | 90% | yes |
| Baseball Elite Pack | `baseball_100` | $100 | 90% | yes |
| Basketball Elite Pack | `basketball_100` | $100 | 90% | yes |
| Football Legendary Pack | `football_250` | $250 | 90% | yes |
| Soccer Legendary Pack | `soccer_250` | $250 | 90% | yes |
| Baseball Legendary Pack | `baseball_250` | $250 | 90% | yes |
| Basketball Legendary Pack | `basketball_250` | $250 | 90% | yes |

**Marvel**

| Machine | Slug | Price | Buyback | Turbo |
|---|---|---|---|---|
| Spider-Man Pack | `espider_25` | $25 | 85% | yes |
| Spider-Man Elite Pack | `espider_50` | $50 | 85% | yes |

The Vintage 90s Pack is the special case: every pull is a real 1990s card ($250 to $50k range), no turbo, no instant buyback — exits are the marketplace or physical redemption.

---

## 3. The money rail (shared by every paid flow)

Every paid flow follows the same five steps. Only the deposit math and endpoints differ.

1. **Health gate.** `GET /health` before any wallet interaction. Non-2xx: stop, show "updating".
2. **Generate a saga id.** 32 cryptographically random bytes, hex, `0x`-prefixed (a `bytes32`). This single value is both the on-chain deposit tag and the worker's job key. Fresh per attempt; reuse of a saga id reverts on-chain.
3. **Arm the worker FIRST.** POST the intent (e.g. `POST /rip`) *before* moving money, so the deposit watcher is armed when funds land.
4. **Approve + deposit.** Check USDG `allowance(user, intake)`; if short, approve (infinite approval is the norm), then call `Intake.deposit(sagaId, amount)`:
   ```solidity
   function deposit(bytes32 sagaId, uint256 amount);   // once per sagaId; second deposit reverts
   function payer(bytes32) view returns (address);     // non-zero => deposit landed
   ```
   After the approve receipt, re-poll allowance before depositing (load-balanced RPCs can lag; a deposit sent through a stale node reverts spuriously).
5. **Poll to terminal.** 2 to 5 second intervals. Terminal rip states: `completed` (card minted, `mirror.tokenId` + `txHash`), `auto_sold` (turbo Common cashed out as USDG), `refunded` (deposit returned to the payer). A poll timeout is NOT a failure: the saga completes server-side; re-hydrate from `GET /rips/<wallet>`.

All base-unit amounts cross the wire as decimal **strings** (6-decimal base units), never JSON numbers or bigints.

---

## 4. Rips (packs)

**Deposit formula** (6-decimal base units):

```
ccBase    = round(basePriceUsd * 1e6)      // CC's RAW price from GET /machines at rip time
buffer    = 250000 + ccBase / 1000         // $0.25 fixed + 0.10% bridge buffer
gachaCost = ccBase + buffer                // what bridges (send as gachaCostUsdc)
deposit   = gachaCost + round(feeUsd*1e6)  // + the FLETCHER pack margin (+ referral fee, see §11)
```

Send `pricePaidUsdc = deposit` and `gachaCostUsdc = gachaCost` — a pack rip that omits the
margin is rejected at `POST /rip`.

**$FLETCHER lane (fee-waived):** rips can also be paid in the $FLETCHER token with the pack fee
waived. Check `GET /fletcher-lane` (only when `enabled`), get a single-use quote from
`POST /fletcher-quote {machineSlug, turbo}`, then `POST /rip` with `payFletcher: {quoteId}` and
the quote's `usdTotal`/`gachaCostUsdc` verbatim, and deposit exactly `fletcherBase` tokens into
the `fletcherIntake` from `GET /config` before the quote's ~90s TTL. Refunds return the exact
tokens deposited. No referral fees on this lane.

The buffer exists because pack funds bridge to Solana where the physical-card purchase settles; it is sized so the full pack price survives the bridge. Do not use a percentage-only buffer — the bridge cost is mostly fixed.

**Flow:** generate sagaId, then

```
POST /rip
{
  "id": "<sagaId>",
  "user": { "base": "<0xBuyer>" },
  "machineSlug": "pokemon_50",
  "pricePaidUsdc": "<deposit as string>",
  "gachaCostUsdc": "<ccBase + buffer as string>",
  "vaultRecipient": "<from GET /config>",
  "turbo": false
}
```

then approve + `Intake.deposit(sagaId, deposit)`, then poll `GET /rip/<sagaId>`.

**Turbo:** `"turbo": true` auto-sells a Common pull back instantly and pays the buyer USDG cash instead of the card.

**Price safety:** fetch the live price at rip time and abort if it exceeds what you displayed to your user (fletcher.cards aborts at +$0.01). Never charge more than the user saw.

---

## 5. Marketplace

**Member resales (Robinhood-only settlement, exact amounts, no buffer):**

| | |
|---|---|
| Browse | `GET /member-listings` (all live), `GET /listings/<0xaddr>` (one seller) |
| List | `POST /list`, signed: `SCALPERS: list <cardMint> for <priceUsd> USDC ts <ts>` — gasless |
| Delist | `POST /delist`, signed: `SCALPERS: delist <cardMint> ts <ts>` |
| Buy | `POST /member-buy` with `{id, buyer, seller, cardMint, mirrorTokenId, priceUsdc}`, then deposit **exactly** `priceUsdc` (nothing bridges; a buffer here would overcharge), poll `GET /member-buy/<id>` |

**Collector Crypt marketplace buys (a specific listed card, bridges to Solana, buffer applies):** same `POST /rip` endpoint with `machineSlug: ""` and a `listing` object (`{nftAddress, priceUsd, currency, tokenStandard, sellerWallet, card}`); deposit = ask + buffer; poll `GET /rip/<id>`.

**Offers (escrow-backed bids on CC-listed cards):** `POST /offer` with `{id, user, cardMint, ccCardId, priceUsd, offerUsdc, sellerWallet, card}`; deposit = bid + buffer. The offer is PLACED when state hits `open` (1 to 2 min); the FILL can take days — track via `GET /offers-mine/<0xaddr>`. Cancel with signed `SCALPERS: cancel-offer <cardMint> saga <id> ts <ts>` to `POST /offer-cancel` (escrow refunds).

---

## 6. Instant sell (buyback)

Cards can be sold back within **72 hours of the rip** (window follows rip time, not listing time). Buyback rates are per-machine (85 to 93 percent, see the catalog).

1. `GET /sell-quote/<mint>` returns the live quote. Quotes are live; never cache one.
2. `POST /sell`, signed `SCALPERS: sell <cardMint> saga <id> ts <ts>`, with exactly the quoted `quoteUsdc`. Gasless for the user.
3. Poll `GET /sell/<id>` (~3 min). The user's mirror escrows, the buyback pays, the user receives USDG.

Requires a one-time ERC-721 `setApprovalForAll` from the user to the `mover` address from `GET /config` (a verified contract, never an EOA). Same for listing.

---

## 7. Gifts

Pay for a pack now; a friend opens it later via a claim link.

- `POST /gift/create` (same deposit math as a rip) returns a **bearer claim token**. Treat the link as money.
- `POST /gift/claim` binds `{token, wallet}`; `POST /gift/open` starts the parked rip for the recipient (no deposit — buyer already paid), then poll the returned sagaId like a normal rip.
- `GET /gift/<token>`, `GET /gifts/<0xwallet>` for status.

---

## 8. Battles

Multiplayer pack battles: seats fill, everyone rips, the winner takes all cards.

- `GET /battles` (lobby), `GET /battle/<id>` (state; a private battle's id is its bearer secret).
- Create: `POST /battle/create`, signed `FLETCHER: battle-create <machineSlug> x<seatsTotal> ts <ts>`.
- Join: `POST /battle/join`, signed `FLETCHER: battle-join <battleId> saga <sagaId> ts <ts>`. The response's `depositUsdc` is authoritative — deposit exactly that. The seat holds 10 minutes; a rejected wallet popup can retry the same sagaId (the one sanctioned saga reuse).
- Chat: `GET/POST /battle-chat` (global) and `/battle-chat/<battleId>` (players only, closes at battle end).

---

## 9. Physical redemption

Ship the real slab to the user. `POST /redeem-quote` (`{insuredUsd, country}`) for the itemized quote, then `POST /redeem` signed `FLETCHER: redeem <cardMint> saga <sagaId> ts <ts>` with shipping details, then deposit **the worker's returned quote exactly** (no buffer), then poll `POST /redeem-status` (signed; the record carries a home address). Fees are the custodian's own bill passed through with no markup.

---

## 10. Inventory & card data

| Endpoint | What you get |
|---|---|
| `GET /rips/<0xaddr>` | A wallet's terminal rips + sells — the durable inventory source |
| `GET /card-by-token/<tokenId>` | Normalized card for a mirror token id: mint, grade, set, year, image, insured value, live owner (CORS `*`) |
| `GET /value/<tokenId>` | Live USD value: insured value + live buyback quote (CORS `*`) |
| `GET /card/<mint>` | Full card metadata by Solana mint (CORS `*`) |
| `GET /meta/<tokenId>` | ERC-721 tokenURI JSON — what explorers render (CORS `*`) |
| `GET /holders` | Every mirror-holding wallet, biggest bags first, with profile info |
| `GET /recent-openings` | Every real pull since launch (up to 500) — great for a live ticker |

On-chain mirror `name` is capped at 32 bytes and may truncate; read grade fields from the API, never parse the NFT name.

---

## 11. Referrals: how you earn on every rip you route

This is the built-in partner monetization. Register a referral handle bound to your payout wallet:

```
POST /referral        { "handle": "yourproject", "wallet": "0xYourWallet" }
GET  /referral/<handle>            resolve handle -> wallet (CORS *)
GET  /referral-by-wallet/<0xaddr>  reverse lookup (CORS *)
```

Handles are `^[a-z0-9_]{3,20}$`, first-come, re-savable only by the same wallet. Then, on every rip your product initiates, attach:

```
"referrer":        "0xYourWallet",
"referralFeeUsdc": "<ccBase / 100 as string>"     // 1% of the pack price
```

and add that 1% to the deposit (`deposit = ccBase + buffer + referralFee`). The 1% is paid by the buyer on top of the pack price, stays on Robinhood Chain, and is wired to your wallet automatically after each rip completes. It is the only fee in the FLETCHER rip path. Be transparent with your users about the 1% in your own UI.

---

## 12. Social layer (optional)

If you want profiles, feeds, and posts in your product, the full social API is open: `GET /feed`, `/posts/<wallet>`, `/post/<id>`, `/profile/<0xaddr-or-@handle>`, `/follow-status`, `/notifications`, `/leaderboard`; writes via `POST /post`, `/post/like`, `/post/delete`, `/follow`, `/unfollow`, `/follow-notify`, `/notifications/read`, `/profile-info`, `/profile-media`.

Auth is two-tier and opt-in: unsigned writes work on a wallet-claim basis (treat unsigned content as unverified). A wallet becomes **verified** with its first validly signed post; from then on its deletes and notification reads require signatures. EIP-191 `personal_sign`, `ts` = ms epoch within ±10 minutes:

```
post:          FLETCHER: post <keccak256-hex-of-text> ts <ts>
like:          FLETCHER: social like <postId> ts <ts>
follow:        FLETCHER: social follow <targetWallet> ts <ts>
unfollow:      FLETCHER: social unfollow <targetWallet> ts <ts>
delete:        FLETCHER: social delete <postId> ts <ts>
notifications: FLETCHER: notifications <wallet> ts <ts>
```

Cooldowns: 1 post / 10 s signed (30 s unsigned), 1 profile change / 20 s per wallet.

---

## 13. Realtime + extra reads

**WebSocket** `wss://fletcher-worker.onrender.com/ws` (read-only fan-out, poll as fallback). Message types: `{type:'chat'}` (global chat), `{type:'bchat', battleId}` (battle chat), `{type:'pull'}` (new pack openings — live ticker material).

**Other public reads** you can surface: `GET /grail` (Grail Break rounds), `GET /hyperpack` + `/hyperpack/entries/<addr>`, `GET /slabz` + `/slabz/tickets/<addr>`, `GET /giveaways` (+ verifiable per-round snapshots at `/giveaways/snapshot/<round>`), `GET /stake-raffle` (+ snapshots). Giveaway and raffle draws are independently recomputable from published snapshots + a public block hash.

---

## 14. Auth models at a glance

| Model | Used by | How |
|---|---|---|
| Public | All reads | Nothing |
| Deposit-is-auth | `/rip`, `/member-buy`, `/offer`, `/gift/create` | The tagged on-chain deposit IS the authorization; no signature |
| Wallet signature (EIP-191) | `/sell`, `/list`, `/delist`, `/offer-cancel`, `/redeem`, battles, verified social | Byte-exact templates; `ts` within ±10 min. Prefixes are historical: `SCALPERS:` for sell/list/delist/offer-cancel, `FLETCHER:` for redeem/battles/social |
| Wallet claim | Unsigned social, chat, profile edits | Spoofable by design; display as unverified |

---

## 15. Gotchas that will save you a week

1. **Buffered vs exact deposits.** Rips, CC-marketplace buys, offers, gifts: add the bridge buffer. Member-buys and redeems: deposit the exact amount. Getting this backwards strands funds short or overcharges.
2. **Order of operations is load-bearing.** Health gate, POST the saga, approve, deposit, poll. Depositing before the POST recovers via boot catch-up but leaves your user in limbo.
3. **Fresh sagaId per money attempt.** Reuse reverts on-chain (that is the idempotency guarantee working). The only sanctioned reuse is battle-seat payment retry.
4. **Money moves only on user gestures.** Never initiate payment from a render effect (React StrictMode double-invokes effects and will double-charge in dev).
5. **Re-poll allowance after approving** before depositing. Stale RPC nodes cause spurious reverts otherwise (production-verified bug).
6. **Never retry a wallet rejection.** Retry stale-node simulation reverts up to 3x, but a user rejection rethrows immediately.
7. **72-hour buyback window** runs from rip time. Quote live, sell at exactly the quote.
8. **Poll timeouts are not failures.** The saga finishes server-side; re-hydrate from `/rips/<wallet>`.
9. **Amounts are strings** in JSON, 6-decimal base units.
10. **Signature templates are byte-exact.** Copy, never retype.

---

## 16. Rate limits, CORS, fair use

- No API keys, no global quotas. Catalog and status endpoints are server-cached (5 to 60 s); poll at 2 to 5 s, not tighter.
- Request bodies: JSON, 256 KB cap (8 MB on `/profile-media` only).
- CORS: `localhost`, `*.fletcher.cards`, and `*.onrender.com` are allowed by default; card/metadata/referral endpoints are CORS `*`. **For browser calls from your own domain, send us the origin and we allowlist it.** Server-side calls need nothing.

---

## 17. What we provide you / what we need from you

**From us:**
1. This document.
2. CORS allowlisting for your web origin(s).
3. A referral handle so you earn 1% on every rip you route (section 11).
4. A direct support channel: https://t.me/fletchercards — include the saga id in any money question.

**From you:**
1. Your web origin(s) for CORS.
2. Your referral payout wallet.
3. A heads-up before launch so we can watch the first transactions land and raise limits if your volume needs it.

Nothing else. No keys, no contracts to sign, no revenue share owed to us: the buyer pays the pack price, the bridge buffer, and (if you attach one) your 1%.
