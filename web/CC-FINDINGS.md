# Collector Crypt — research findings & system review

_Compiled 2026-06-04 from a deep crawl of https://docs.collectorcrypt.com + a codebase audit._
_Confidence tags: **[DOC]** = quoted from CC's own docs · **[CORR]** = corroborated by CC's partner (Magic Eden) or multiple 3rd parties · **[INFER]** = reasoned, not stated._

---

## 0. The headline: the 72-hour window is REAL

Your memory was correct. **[DOC]** (`docs.collectorcrypt.com/gacha/api`)

- CC's instant **buyback** (`POST gacha.collectorcrypt.com/api/buyback`) **"verifies the player won the NFT within 72 hours"** before it will process.
- Payout = **a percentage of the card's _insured value_, in USDC** — `instantBuyback: 85` (**85%**) for the standard pack; **90%** for the $250 legendary pack **[CORR]**. **Capped at 40,000 USDC** per buyback **[DOC]**.
- It applies **only to freshly-pulled gacha cards**. Ordinary owned/vaulted cards have **no buyback** — the marketplace program has no instant-sell mechanism **[DOC]**.
- **After 72 h:** instant-sell is gone; the only exit is listing on the marketplace. (CC doesn't spell out the post-expiry behavior in a sentence, but it's the direct consequence of the eligibility check — **[INFER]**.)

### What this means for us
Our app shows **"Instant sell · 85%"** on **every** inventory card, forever (`VaultCard.tsx`, `InventoryDetail.tsx`, `RevealOverlay.tsx`). That's wrong against CC's real rules. A SCALPERS card can only be CC-instant-sold **within 72 h of the rip**. This is both an accuracy fix and a genuine product/strategy fork (see §3).

---

## 1. The thing we got WRONG: Magic Eden M2

**We claim, in our supposedly "ultra-transparent" /docs page and our architecture, that listings route through Magic Eden's M2 auction house. CC's own docs contradict this.** **[DOC]** (`/marketplace/program`)

- CC runs its **own** Solana Anchor marketplace program: `CcmRKTuZCGJBWQwMHvDYApBRvSZNHqGJXkznqpDTSQUr`.
- Settlement currency is **USDC only**. Platform fee **2.00% (200 bps)**.
- It is **escrowless / non-custodial**: _"NFTs remain in your wallet while listed... using delegation, not escrow transfers."_ The on-chain **escrow holds USDC only, never NFTs.**
- Magic Eden is **only a listing/indexing/UX layer** — you can surface ME-sourced listings via the `marketplaceSource=ME` filter on `GET /marketplace`, but trades **settle through CC's program, not ME M2**.

➡️ **Action:** scrub Magic Eden M2 from the /docs "Secondary liquidity" + "On-chain references" sections and from any architecture copy. Replace with CC's marketplace program. (This matters most because that page's entire pitch is transparency.)

---

## 2. The CC API surface — three hosts, three auth models (we use ~half of one)

| Host | Auth | What it does | Our usage |
|---|---|---|---|
| `api.collectorcrypt.com` | keyless reads; wallet-signed tx for writes; Bearer JWT for member/PII | marketplace browse/buy/list/offer; redemption/shipping | **read-only** (`GET /marketplace`) |
| `gacha.collectorcrypt.com` | **`x-api-key`** on writes; keyless reads | packs, openPack, **buyback**, machines, stock, winners, VRF | reads only (`/machines`, `/getNfts`, `/stock`) |
| on-chain Anchor programs | wallet signatures | settlement | none yet |

Devnet mirrors: `dev-api.` / `dev-gacha.collectorcrypt.com`.

### Endpoints we are NOT using but probably should
- **`POST /api/buyback`** + `GET /api/buyback/available?wallet=&nft=` + `/api/buyback/check?memo=` — the real instant-sell. Needs the **`x-api-key`** and respects the 72 h window. We currently hardcode 85% locally and never call it.
- **Marketplace write builders** (all return an unsigned base64 tx → you sign → `POST /marketplace/broadcast`): `list`, `cancel-listing`, `update-listing`, `buy` (supports `fundingSource:"escrow"`), `make-offer`, `cancel-offer`, `update-offer`, `accept-offer`. This is the entire buy/sell/offer surface we'll need for the real flow.
- **Redemption flow** (Bearer-auth): `POST /redeem/estimate` → `/redeem/prepare` → sign → `POST /blockchain/:id/burn`. **Fee = 2% of insured value + shipping** **[CORR]**. The burn response includes an **`evmTransactions[]`** array — _the only EVM/Base touchpoint anywhere in CC's docs_. Worth a closer look for our Base layer.
- **`GET /api/machines`** exposes live `odds`, `tierRanges` (`common 0–25, uncommon 25–75, rare 75–200, epic 200+`), `stock`, and per-machine `instantBuyback` % — we read machines but could pull the buyback % per machine instead of hardcoding 85.
- **VRF proof**: `GET /api/vrf/verify?memo=` (ECVRF-SECP256K1-SHA256-TAI, RFC 9381) — a real "provably fair" verification link we could surface on every rip.
- **`GET /marketplace`** filters we ignore: `ownerAddress`, `ccBuyback`, `insuredValueMin/Max`, `marketplaceSource=ME`, subgrades, `offers[]`.
- **CCSwap program** `CCSwaptcDXtfjyRMYBqavqBwiW162yXFAJrXN53UuENC` — escrow P2P swaps (Anchor only, no REST).

### Data CC gives us that we fetch but don't show
Standing **offers[]** on a card (we only keep the count), **owner** wallet/name, PSA **subgrades** (centering/corners/edges/surface), `autographed`, vault location.

---

## 3. Custody, reconciled (we're mostly right, with one nuance)

- Physical slab: vaulted at **PWCC / ALT**, insured, **no storage fees**, graded by **PSA/BGS/CGC** **[CORR]**. ✅ matches our narrative.
- The "non-custodial / delegation" language is about the **Solana NFT staying in the owner's wallet while listed on CC's marketplace** — not about the physical card. So CC's marketplace itself doesn't escrow the NFT.
- **Our moat is unaffected and actually clarified:** SCALPERS adds a custody layer CC doesn't — our vault program _does_ hold the CC NFT on Solana and mints the Base mirror. That's the wrapper. Just stop attributing the trade settlement to ME M2.

---

## 4. Fee table (corrected)

| Action | Fee | Conf |
|---|---|---|
| Gacha pack purchase | $0 fee (you pay the $50/$250 price) | [DOC] |
| Instant buyback (≤72 h) | you receive **85%** (std) / **90%** (legendary) of insured value, cap 40k USDC | [DOC]/[CORR] |
| Marketplace platform fee | **2.00% (200 bps)**, USDC | [DOC] |
| Marketplace royalty | ~2% (CC) / "1% platform + 1% royalty" (ME framing) | [DOC]/[CORR] |
| Redemption (burn → ship) | **2% of insured value + shipping/insurance** | [CORR] |
| Vault storage / insurance | **$0 ongoing** | [CORR] |

---

## 5. The strategic fork the 72 h window creates

After 72 h a CC card has **no instant exit** — only a marketplace listing that may sit. This is exactly the gap a Base liquidity layer can fill, but it forces a capital decision:

- **(A) Mirror CC honestly:** instant-sell only ≤72 h; after that, "List on marketplace" only. No float. Accurate, but the card-holder's UX degrades after 3 days.
- **(B) Become the post-72 h buyback counterparty:** SCALPERS (or a liquidity pool) offers a standing bid on aged cards and recoups by relisting. This is a real product edge — but it needs float/inventory risk, which breaks the current "no house float" claim.

This is a decision for you, not a code change. Flagging it because the whole economic model downstream depends on which we pick.

---

## 5b. LIVE ENDPOINT VERIFICATION — probed 2026-06-04 (all real, all from CC)

Every endpoint below was hit directly from this machine. **Keyless reads all return real data.**
Writes all return CC's own validation errors (not 404s) → they exist and are genuine.

| Endpoint | Method | Result | Notes |
|---|---|---|---|
| `api.collectorcrypt.com/marketplace` | GET | **200 ✅** | `findTotal: 68,966`; `Pokemon: 50,911`. Keyless. |
| `gacha…/api/machines` | GET | **200 ✅** | `pokemon_250 instantBuyback:90`, **`pokemon_1000:93`** (Grail), odds, `tierRanges`, `ev`, stock. Keyless. |
| `gacha…/api/stock` | GET | **200 ✅** | per-machine rarity counts. Keyless. |
| `gacha…/api/status` | GET | **200 ✅** | machine open/closed flags. Keyless. |
| `gacha…/api/getNfts?code=&rarity=` | GET | **200 ✅** | real cards (Umbreon Vmax PSA 10…). Keyless. |
| `gacha…/api/getAllWinners?count=` | GET | **200 ✅** | live winners: `winner`, `nft_address`, `nft.content.{files,metadata}`, `insuredValue`, `created_at`, `prize_tier`. Keyless. **→ now wired into Live Drops.** |
| `gacha…/api/buyback/available?wallet=&nft=` | GET | **200 ✅** | `{available:false}` — keyless 72h-eligibility check. **Use in the real sell flow.** |
| `gacha…/api/buyback/check?memo=` | GET | **200 ✅** | `{exists:false,…}` — keyless. |
| `gacha…/api/vrf/verify?memo=` | GET | **exists ✅** | 404 `{"error":"Pack not found"}` on a fake memo → validates real memos. For the provably-fair link. |
| `gacha…/api/buyback` | POST | **exists ✅** | 400 `Invalid altRecipient address` (body-validated; no 401 on empty body). |
| `gacha…/api/generatePack` | POST | **exists ✅** | 400 `Invalid request body`. |
| `api…/marketplace/buy` | POST | **exists ✅** | 400 `wallet is required` — **keyless tx-builder** (security = wallet signature). |
| `api…/marketplace/list` | POST | **exists ✅** | 400 `wallet is required` — keyless tx-builder. |
| `api…/redeem/estimate` | POST | **401 🔒** | Bearer-auth required (Privy / SIWS), as documented. |

**Confirmed corrections to earlier findings:** legendary buyback is **90%** and the **Grail ($1000) is 93%** (not a flat 85). The `tierRanges` are per-machine (e.g. `pokemon_250`: common 150–250, … epic 2000–50000). Field names above are from the **raw live responses**, so they're authoritative (supersede the summarized GitBook crawl).

**Wired so far:** Live Drops + the winners ticker now consume the real `getAllWinners` feed via a server proxy (`/api/winners`), with the seeded mock only as an offline fallback.

---

## 6. Caveats on this research
GitBook leaf pages (`/vault/deposit`, `/vault/withdraw`, `/marketplace/user-guide`) are JS-rendered and returned no static text, so vault/redemption specifics lean on the Magic Eden partner article + 3rd parties. The **72 h, 85%, 2%, 40k cap, and program ID `Ccm…SQUr` are quoted directly** and reliable. Exact JSON field spellings should be confirmed against a raw request before hard-coding.
