# SCALPERS Protocol — Gold-Standard Custody, Mirror Marketplace & CC Listing

> This is the canonical design spec for the on-chain protocol. It supersedes and
> extends `ARCHITECTURE.md` (which covered the instant-UX RIP/SELL sagas). Build
> from this document.

> 🔄 **CORRECTIONS 2026-06-04 (authoritative — see `STATUS.md` + `../CONTRACTS-REVIEW.md`):**
> 1. **Capital model A — NO house float.** The "Base float / Solana float" language below is
>    superseded. Instant-sell is funded by **Collector Crypt's own buyback** (sell the real
>    card back to CC → bridge proceeds → pay the user), gated on CC's **72h** eligibility
>    window (`/api/buyback/available`); after 72h the exit is a marketplace listing. The only
>    capital provisioned is gas + an optional transient buffer. `Buyback.sol`'s prefunded-float
>    desk is **deprecated/inert**.
> 2. **List on CC's OWN marketplace program** (`CcmRKTuZ…SQUr`), **not Magic Eden M2.** ME only
>    indexes CC listings.
> 3. **CCTP V2** (Solana is V2-only), not V1.
> Where this doc still says "float", "M2", or "CCTP v1", read the correction above.

---

## 0. Prime directives

1. **One asset, two faces.** Every pull is a *real graded card* (a Collector Crypt
   NFT on **Solana**) and a *mirror* (an ERC-721 on **Base**). They are the same
   asset represented twice. Backing is always **1:1**.
2. **Gold standard — we cannot move your card.** The real card lives inside a
   Solana **program vault**, not a wallet we control. It moves *only* on an
   authenticated message from the canonical Base mirror contract — i.e. only when
   the **current mirror holder** acts. No SCALPERS key, multisig, or human can
   move it. This holds **even if our keys are compromised.**
3. **Single-exit lock.** The mirror and the real card are two faces of one asset,
   so **at most one "exit" can ever be in flight, and starting any action locks
   the other side.** This is the invariant that prevents a fractional-reserve
   double-spend. Everything below is in service of it.
4. **Money-safe always.** No user ever loses funds to a failed step; we never pay
   twice and never strand a user who is owed. Enforced by the saga reducers.

---

## 1. Entities & where they live

| Entity | Chain | Role |
|---|---|---|
| **Real card** | Solana | CC NFT (a graded physical card in CC's vault). Held in the Vault PDA. |
| **Mirror** | Base | ERC-721, 1:1 with the real card. What the user holds, trades, gifts. |
| **Vault program** | Solana | Custodies real cards in PDAs; the only thing that can move them; enforces owner + lock state. |
| **MirrorCard contract** | Base | Canonical ownership + per-token state machine. Mints/burns mirrors; emits cross-chain messages on transfer/redeem/list. |
| **Marketplace contract** | Base | USDC listing/buying/selling of mirrors. |
| **Intake contract** | Base | USDC deposit for a rip + refunds. |
| **Messaging layer** | Base ↔ Solana | Authenticated cross-chain messages (auth/ownership). **Wormhole (recommended, to confirm).** |
| **USDC value bridge** | Base ↔ Solana | deBridge → CCTP fallback. **Float rebalance ONLY — never on a user's path.** |
| **Base float (MPC)** | Base | Pays instant-sells/payouts. Working capital, NOT custody of vaulted cards. |
| **Solana float (MPC)** | Solana | Fronts the gacha pull at rip time. Working capital, NOT custody. |

> The MPC treasuries are **operating floats** for instant UX. They never custody a
> user's vaulted card — that's the program's job.

---

## 2. Trust model

**What we guarantee on-chain:**
- The vault acts only on authenticated messages from the canonical Base contract.
- No SCALPERS-controlled key can move a vaulted card in any code path.
- A leak of our treasury keys cannot drain vaulted cards.
- Public proof-of-reserves: `mirrors_outstanding == cards_in_vault`, continuously.

**Residual trust (disclosed honestly):**
- **CC issuer authorities.** The real card is a CC NFT; CC may retain **freeze
  authority** over the token (can't *steal* it, but could freeze). Upstream of us.
  → *Verify exactly which authorities CC's NFTs carry during the build.*
- **Messaging layer** (Wormhole guardians / DVNs) — battle-tested but a real assumption.
- **Smart-contract risk** — a vault bug is catastrophic → audit + immutability before real grails.
- **Physical layer** — the graded card sits in CC's physical vault; value depends on CC honoring redemption.

---

## 3. The core invariant — single-exit lock + state machine

Per-card state is **canonical on the Base MirrorCard contract**; the Solana vault
keeps a synced view and enforces its own guard. **Only `Free` may start a new
action; any in-flight action freezes mirror transfers AND every other exit.**

```
                  ┌───────────── transfer / gift / sale (re-points owner) ─────────────┐
                  ▼                                                                     │
   (mint) ───►  FREE  ──list-on-our-market──►  LISTED_BASE  ──sold──►  FREE (new owner)─┘
                  │  └──────────────────────── cancel ◄───────────────┘
                  │
                  ├──list-on-CC──►  LISTED_CC  ──sold-on-CC──►  BURNED  (proceeds → Base → seller)
                  │                     └────── cancel ──────►  FREE
                  │
                  ├──redeem──────►  REDEEMING  ──────────────►  BURNED  (card → user's Solana addr)
                  │
                  └──instant-sell►  SELLING_TO_SCALPERS ─────►  BURNED  (paid from float; card liquidated)
```

- **FREE** — mirror held by owner; real card in vault. Owner may: transfer/gift,
  list-on-our-market, list-on-CC, redeem, instant-sell.
- **LISTED_BASE** — mirror escrowed in our marketplace; transfers + other exits locked.
- **LISTED_CC** — real card listed on CC; mirror frozen (non-transferable, non-redeemable).
- **REDEEMING** — burn-to-release in flight.
- **SELLING_TO_SCALPERS** — buyback in flight.
- **BURNED** — terminal; mirror consumed, card left the system (redeemed or sold on CC).

---

## 4. Ownership & transfers (the model, with the latest updates)

**The vault stores `owner(cardId)` and re-points it on EVERY mirror transfer —
sale OR gift.** "Change owner" means **update the vault's internal controller
pointer**; the real NFT **stays locked in the vault PDA** (it's still backing the
mirror). The new owner becomes the one who can *sell / redeem / gift / CC-list* —
they only physically receive the card if they **redeem**.

**The owner re-sync binds to the ERC-721 transfer event itself, not to any one
"sale" function.** So all three of these go through the exact same path:

| Action | What moves on Base | Owner re-sync to Solana |
|---|---|---|
| **Gift** (Alice→Bob, free) | bare `transferFrom` | yes |
| **Sale** (our marketplace) | `transferFrom` inside marketplace + USDC swap | yes |
| **External sale** (if allowed) | `transferFrom` via 3rd-party market | yes |

The MirrorCard **transfer hook** (`_update` in OZ v5) is the single chokepoint:
1. If the token is **not FREE** → **revert** (can't move a locked card).
2. On a successful transfer → emit `OWNER_UPDATE(cardId, newOwner)` cross-chain
   message; mark the card **SYNCING** until the vault acks.

**Sync-lock window.** Right after receiving a mirror, the new owner **cannot
trigger a card action** (sell/redeem/gift-again/CC-list) until Solana confirms
`owner = newOwner`. This closes the window where Base says Bob but Solana still
says Alice. Cost: one cross-chain message per transfer (~cents + a few seconds).
We accept it for an explicit, on-chain ownership record.

**Only the current holder can transfer/gift** — it's their ERC-721, enforced by
`msg.sender`/approval at the contract.

---

## 5. The flows (step by step)

### 5.1 RIP (mint a mirror)
```
User pays USDC on Base (Intake: price + $5)
  → orchestrator fronts the Solana pull from the Solana float
  → CC generatePack → submitTransaction → openPack  (keyless)
  → real card deposited into Vault PDA, owner = user
  → MirrorCard.mint(user, cardId)  → mirror appears in the user's Base wallet
Bridge runs in the background to rebalance the floats (never on the user's path).
```
Money-safety: refund is allowed **only before a real card is bought**. After
`openPack` reveals a card, a mint failure → `manual_review` (we hold the card and
settle), never refund-and-keep.

### 5.2 TRANSFER / GIFT (Alice → Bob, free)  ← new
```
Alice: MirrorCard.transferFrom(alice, bob, cardId)
  → hook: require state == FREE
  → mirror → Bob; state = SYNCING
  → emit OWNER_UPDATE(cardId, bob)  (Wormhole)
  → vault sets owner(cardId) = bob  → ack → state = FREE
Now only Bob can act on the real card.
```

### 5.3 MIRROR SALE (our marketplace)
```
Alice: Marketplace.list(cardId, priceUSDC)   → mirror escrowed, state = LISTED_BASE
Bob:   Marketplace.buy(cardId)               → USDC: Bob → Alice (minus fee)
                                              → mirror → Bob (transfer hook fires)
                                              → OWNER_UPDATE(cardId, bob) → vault owner = bob
                                              → state = FREE
Cancel: Marketplace.cancel(cardId) → mirror back to Alice → FREE
```

### 5.4 INSTANT-SELL (buyback to us)
```
Holder: MirrorCard.sellToScalpers(cardId)  → state = SELLING_TO_SCALPERS (locked)
  → pay holder from Base float (buybackPct, e.g. 85%) INSTANTLY
  → background: LIST_CC/buyback message → vault liquidates the real card via CC buyback
  → mirror burned
```
Money-safety: once paid, downstream failures → `manual_review` (we recoup, the user is whole).

### 5.5 REDEEM (unwrap to native Solana card)
```
Holder: MirrorCard.redeem(cardId, solanaDestination)  → state = REDEEMING (locked)
  → REDEEM(cardId, solanaDestination) message (Wormhole)
  → vault releases the real card from the PDA to solanaDestination
  → mirror burned
```
Graduation from wrapped to native. 1:1 preserved (mirror gone, card gone from vault).

### 5.6 LIST ON CC (sell the real card on CC's market; get paid on Base)
```
Holder picks a wished price in our app
  → MirrorCard.listOnCC(cardId, price, basePayoutAddr)  → state = LISTED_CC (mirror frozen)
  → LIST_CC(cardId, price, basePayoutAddr) message (Wormhole)
  → vault lists the real card on CC at `price`, proceeds HARD-WIRED to the Vault PDA
  → a CC buyer purchases on Solana  → card → CC buyer; proceeds → Vault PDA
  → CC_SOLD(cardId, proceeds) ack
  → bridge proceeds → Base → pay basePayoutAddr (seller)
  → mirror burned
Cancel: MirrorCard.cancelCC(cardId) → CANCEL_CC message → vault delists → FREE
```
Money-safety: **after the CC sale settles, any payout/bridge failure → `manual_review`**
(we hold the proceeds and owe the user; never strand them). While `LISTED_CC`, the
mirror is frozen so it can't be double-sold.

---

## 6. Solana Vault Program — responsibilities & instruction set

**Holds** real cards in per-card PDAs. **The only entity that can move them.**
**Verifies** every privileged instruction against an authenticated message
(Wormhole VAA) whose emitter is the **canonical Base MirrorCard address**.
**Immutable / governance-timelocked**; the PDA authority is the program itself.

Per-card account (PDA): `{ cardMint, owner, state, baseTokenId, nonce }`.

Instructions (interface-level):
- `deposit_card(cardMint, owner)` — at rip; lock the CC NFT into the PDA, set owner.
- `set_owner(cardId, newOwner)` — on `OWNER_UPDATE`; re-point controller (transfer/sale/gift).
- `redeem(cardId, solDestination)` — on `REDEEM`; release the NFT out of the PDA.
- `list_on_cc(cardId, price, payoutRef)` — on `LIST_CC`; CPI into CC's marketplace, proceeds → PDA.
- `cancel_cc(cardId)` — on `CANCEL_CC`; delist.
- `settle_cc_sale(cardId)` — on CC fill; route proceeds → bridge → Base payout; emit `CC_SOLD`.
- `liquidate_for_buyback(cardId)` — on instant-sell; CC buyback, proceeds → float.

Guards on every instruction: valid VAA, correct emitter, matching `nonce`/sequence
(replay protection), and `state`/`owner` consistency with the message.

---

## 7. Base contracts

### MirrorCard (ERC-721)
- `tokenId ↔ Solana cardMint` (stored on-chain + in metadata); `tokenURI` mirrors CC metadata.
- Per-token `state` (FREE / LISTED_BASE / LISTED_CC / REDEEMING / SELLING / SYNCING / BURNED).
- **Transfer hook** (`_update`): revert unless FREE; on transfer emit `OWNER_UPDATE` + set SYNCING.
- `mint(to, cardId)` — orchestrator-only, at rip.
- `redeem(cardId, solDest)`, `sellToScalpers(cardId)`, `listOnCC(cardId, price, payout)`,
  `cancelCC(cardId)` — holder-only (`msg.sender` == owner); set lock state + emit message.
- `lock/unlock(cardId)` — internal, used by Marketplace escrow.
- `onMessage(...)` — apply Solana→Base acks (CC_SOLD → burn, CARD_RELEASED → burn, SYNCING → FREE).

### Marketplace (Base)
- `list(cardId, priceUSDC)` / `buy(cardId)` / `cancel(cardId)`; USDC escrow + take-rate fee.
- `buy` transfers the mirror (hook fires owner-sync) and pays the seller.

### Intake (Base)
- `deposit(priceUSDC)` for a rip; `refund(...)` for pre-card failures.

---

## 8. Cross-chain message schema (authenticated)

**Base → Solana:**
- `OWNER_UPDATE(cardId, newOwner)` — transfer/sale/gift.
- `REDEEM(cardId, solDestination)`
- `LIST_CC(cardId, price, basePayoutAddr)` / `CANCEL_CC(cardId)`
- `BUYBACK(cardId)`

**Solana → Base (acks):**
- `OWNER_SYNCED(cardId, owner)` — clears SYNCING → FREE.
- `CARD_RELEASED(cardId)` — redeem done → burn mirror.
- `CC_SOLD(cardId, proceeds)` — CC fill → burn mirror + trigger payout.

Auth: Wormhole VAA; fixed emitter address per chain; monotonic `sequence` +
per-card `nonce` for replay protection. Every message is idempotent (re-delivery is a no-op).

---

## 9. Money-safety & sagas (reuse the existing engine)

Pure reducers `(state, event) → {state, commands}`, durable runner persists after
every transition, idempotent executors keyed by `sagaId + command.kind`. The
escalation rules:
- **RIP:** refund only before the card is bought; after reveal → `manual_review`.
- **SELL / CC-LIST:** lock the mirror before selling; after the card is sold → `manual_review` (we owe USDC, never abort).

---

## 10. Fees & economics

- **Rip:** flat **+$5** over CC's base price.
- **Mirror marketplace:** take-rate % on each sale (configurable).
- **CC listing:** user receives `CC_sale_price − (CC fee + our routing fee + bridge cost)`.
- **Instant-sell:** buyback spread (e.g. pay 85% of insured value).

---

## 11. Proof of reserves

Public page + on-chain view proving, continuously:
- `count(mirrors_outstanding) == count(cards_in_vault)`
- each mirror `tokenId` maps to a real `cardMint` actually held by the Vault PDA
- `owner` records agree across Base and Solana

---

## 12. Decisions

**Locked:**
1. **Mirror is a *gated* ERC-721 — SCALPERS + CC only.** Mirror *sales* happen only
   on the SCALPERS marketplace; the real card sells only on CC. **No external Base
   marketplaces** (OpenSea / Seaport / etc.). Enforced by an **operator allowlist**
   in the transfer hook: a token may only move when the initiator is (a) the owner
   moving their own token directly (a **gift**, allowed to anyone) or (b) the
   allowlisted SCALPERS Marketplace. Any other operator (an external market's
   conduit) reverts at transfer time. Gifts are allowed by design.
2. **Messaging layer: Wormhole.** Most battle-tested on Solana (Pyth + major Solana
   bridges ride it), deepest Solana/Anchor tooling — the right pick for the leg
   that guards the vault. Designed so a messaging delay = a *slower* action, never
   a lost card (idempotent VAAs + saga retries). USDC value still bridges via
   deBridge → CCTP (float rebalance only).

3. ✅ **RESOLVED — CC integration facts** (see `INTEGRATION.md` + `../CONTRACTS-REVIEW.md`):
   CC cards are **pNFTs** (`ProgrammableNonFungible`); the CC-listing path CPIs into
   **Collector Crypt's own marketplace program** (`CcmRKTuZ…SQUr`) — Magic Eden only indexes
   CC listings, it is not the settlement venue. **CC retains freeze authority** (confirmed
   on-chain) — can immobilize but not steal a vaulted card; disclosed as inherent RWA trust.
   Wormhole core-bridge + USDC + CCTP **V2** addresses gathered.

---

## 13. Build order (devnet-first, audited)

0. ✅ **Spec + interfaces** (this doc).
1. 🟢 **Solana Vault program** (`solana-vault/`, Anchor): `deposit_card`, `set_owner`,
   `begin/cancel_cc_listing`, `redeem` built + **`cargo-build-sbf` clean →
   `scalpers_vault.so`**. User cross-chain actions are **Wormhole-VAA-gated**
   (core-bridge owner check + Base emitter + per-sequence replay claim). TODO:
   devnet deploy + live VAA integration test; confirm the posted-VAA discriminator
   offset; CC-marketplace CPI + instant-sell liquidation. ◀ we are here
2. 🟢 **Base contracts**: `MirrorCard` (state machine + gated transfers + sync-lock)
   built + **8/8 Hardhat tests pass**. `Intake` exists. TODO: `Marketplace`.
3. 🟢 **Wormhole wiring (code)**: Base **emit** side built — `MirrorCard.publishMessage`
   to core bridge `0xbebd…8ac6`, **payload cross-validated** with the vault's
   `parse_action` (same `[action][mint][fields]` bytes on both chains). Solana
   **verify** side already built (VAA owner + emitter + replay). TODO: live
   devnet guardian→VAA→vault round-trip (validates the discriminator offset).
4. 🟢 **Marketplace** (Base): `Marketplace.sol` built + **4/4 Hardhat tests** (escrow
   list / buy with fee + re-sync / cancel / guards). Gift transfers live on MirrorCard.
5. **CC listing**: vault ↔ CC marketplace + proceeds → bridge → Base payout.
6. **Proof-of-reserves** + ops dashboard + **security audit**.
7. **Mainnet**: same code, config + compliance sign-off + working-capital for floats.
