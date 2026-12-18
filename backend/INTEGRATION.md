# SCALPERS — External integration constants (gathered, real)

Real addresses/facts we build against (no stubs). Verified by research + on-chain reads.

## Wormhole Core Bridge (authenticated messaging)

| Chain | Mainnet | Testnet / Devnet |
|---|---|---|
| **Base** — MirrorCard `publishMessage` target | `0xbebdb6C8ddC678FfA9f8748f85C815C556Dd8ac6` | Base Sepolia: `0x79A1027a6A159502049F10906D333EC57E95F083` |
| **Solana** — vault `Config.wormhole_core` (the VAA owner-check root of trust) | `worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth` | Devnet: `3u8hJUVTA4jH1wYAyUur7FFZVQ8H635K3tSHHF4ssjQ5` |

Wormhole chain ids: **Solana = 1**, **Base = 30** (vault `WORMHOLE_CHAIN_ID_BASE = 30`).

## Collector Crypt cards (the real asset in the vault)

- **Token standard:** classic **SPL Token** (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`), `decimals = 0`, `supply = 1` → standard NFT. (Vault uses `anchor_spl::token` classic — correct.)
- **CC retains mint + freeze authority** on the NFT. Sampled live mint
  `ACTG3MV64VJYToFezEap5BSAHLniQhtVsh45mYaQqc99`:
  - `mintAuthority   = FcKkP8WZtgNUUCpMvULQCvgL6NCBhP8dt8eqE7et5U2q`
  - `freezeAuthority = FcKkP8WZtgNUUCpMvULQCvgL6NCBhP8dt8eqE7et5U2q` (CC-controlled)
- **Trust implication (disclose):** CC can **freeze** a card even while it sits in our
  vault — it can be *immobilized* (no redeem/sell while frozen) but **not stolen**
  (freeze ≠ transfer). This is inherent to *any* CC-backed RWA, not something our
  wrapper adds. In normal operation cards stay unfrozen (so they trade); CC freezes
  only on redemption/compliance. Our value-prop ("**we** can't rug you, even hacked")
  is unaffected.

## CC secondary marketplace (for the "list on CC" flow)

> 🔄 **REVISED 2026-06-04 (CR-1): list on Collector Crypt's OWN marketplace program, not
> Magic Eden M2.** CC's docs confirm CC runs its own Solana Anchor marketplace
> (`CcmRKTuZCGJBWQwMHvDYApBRvSZNHqGJXkznqpDTSQUr`); Magic Eden only *indexes* CC listings, it
> is not the settlement venue. The vault now CPIs into CC's program. Full CPI spec (real
> on-chain IDL: discriminators + ordered account vectors) is in `../CONTRACTS-REVIEW.md`.

- CC's marketplace program: **`CcmRKTuZCGJBWQwMHvDYApBRvSZNHqGJXkznqpDTSQUr`** — USDC-settled,
  **2% (200 bps)** platform fee (read live from the `Market` account's `royalty_fee` +
  `usdc_mint` + `treasury`), **escrowless via delegation** (the `Listing` PDA becomes the MPL
  transfer-delegate; the card stays in the vault's token account).
- The vault **PDA is the seller** (signs via `invoke_signed`); proceeds land in the vault's
  USDC ATA → `settle_cc_sale` bridges them to Base via CCTP. CC cards are **pNFTs**
  (`ProgrammableNonFungible`), so the CPIs carry the MPL accounts (metadata / master_edition /
  token_record / authorization_rules + the token-auth-rules program).
- Vault instructions (`programs/scalpers_vault/src/cc_market.rs`):
  - **`list_pnft`** (disc `[51,174,139,27,151,226,10,126]`, arg `price:u64`) — vault flow
    `list_on_cc` (VAA `ListCc`, price from the VAA).
  - **`cancel_pnft_listing`** (disc `[205,243,105,114,209,28,199,229]`) — vault flow `cancel_cc`.
  - **`accept_offer_for_pnft`** (disc `[113,89,181,177,251,32,36,195]`, arg `expected_price:u64`)
    — vault flow `accept_offer_cc` (VAA `AcceptOffer`; buyer + price from the owner-signed VAA,
    proceeds ATA pinned to the vault). A buyer-initiated `buy_pnft` routes proceeds to the vault
    automatically; we only observe it then `settle_cc_sale`.
- ⚠️ **Devnet-validate before mainnet:** the pNFT `make_offer` Merkle-arg zeros, the
  combined listed-and-offered accept path (no `accept_offer_for_listed_pnft` exists), and the
  per-card `collection` pubkey used in the `whitelist_entry` PDA seed.

## USDC

- **Base mainnet USDC:** `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`.
- **Solana mainnet USDC:** `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`.
- **Solana devnet USDC:** `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` (Circle test mint).

## CCTP — Circle Cross-Chain Transfer Protocol (trustless USDC payout)

Wired into the vault's `settle_cc_sale` (`programs/scalpers_vault/src/cctp.rs`). After a
CC-marketplace sale, the vault burns the proceeds on Solana and Circle mints native USDC on Base **to
the on-chain-recorded `cc_payout`** — the recipient is fixed in vault state, so no caller
can redirect the money. This is what makes the *payout* leg gold-standard, not just the card.

> 🛑 **CORRECTION 2026-06-04 — MUST USE CCTP V2, NOT V1.** Solana CCTP launched Oct 2025 as
> **V2-only** (it skipped V1); Solana is absent from Circle's "V1 Legacy only" list. **V1 and V2
> are not interoperable** — a V1 burn on Solana would succeed but **never mint on Base**, silently
> losing the seller's payout. The vault currently hardcodes the V1 programs (below, ~~struck~~) and
> a V1-shaped `deposit_for_burn`. Both the program ids **and** the CPI arg/account layout must move
> to V2. Sources: developers.circle.com/cctp/concepts/supported-chains-and-domains, /solana-programs,
> /migration-from-v1-to-v2. (Domain ids 5/6 are unchanged across versions.)

- **Program ids — ✅ V2 (use these), identical mainnet + devnet:**
  - Solana TokenMessengerMinterV2: `CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe`
  - Solana MessageTransmitterV2: `CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC`
  - Base TokenMessengerV2: `0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d`
  - Base MessageTransmitterV2: `0x81D40F21F12A8F0E3252Bccb954D722d4c464B64`
  - Base TokenMinterV2: `0xfd78EE919681417d192449715b2594ab58f5D002`
- **❌ V1 (WRONG for Solana↔Base — do not use):** Solana `CCTPiPYPc6As…` / `CCTPmbSD7gX1…`;
  Base `0x1682Ae63…` / `0xAD09780d…`. (V1 also enters phase-out July 2026.)
- **Destination domain — Base = `6`** (Solana 5, Ethereum 0, Avalanche 1, OP 2, Arbitrum 3, Polygon 7).
- **Instruction `deposit_for_burn` (V2)** — V2 ADDS three params over V1: `destination_caller:
  Pubkey` (bytes32; zero = any caller), `max_fee: u64`, `min_finality_threshold: u32`. So params
  are `{ amount, destination_domain, mint_recipient, destination_caller, max_fee,
  min_finality_threshold }`. The discriminator + account vector also differ from V1 → rebuild the
  CPI in `cctp.rs` against the **V2** TokenMessengerMinter IDL (do not reuse the V1
  `[215,60,61,46,114,55,128,176]` discriminator or the V1 account list below).
- **`mint_recipient`** = the 20-byte EVM payout **right-aligned into 32 bytes** (12 zero
  bytes + address) → `Pubkey`. Helper: `cctp::evm_to_recipient(&[u8;20])`.
- **Accounts (17, incl. the two `#[event_cpi]` trailers):** `owner` (= vault PDA, signs via
  `invoke_signed`), `event_rent_payer` (orchestrator, mut signer), `sender_authority_pda`,
  `burn_token_account` (= vault USDC ATA, `has_one = owner`), `message_transmitter` (mut),
  `token_messenger`, `remote_token_messenger` (for the dest domain), `token_minter`,
  `local_token` (PDA `[b"local_token", usdc_mint]`, mut), `burn_token_mint` (USDC, mut),
  `message_sent_event_data` (**fresh keypair**, mut signer — orchestrator generates),
  `message_transmitter_program`, `token_messenger_minter_program`, `token_program`,
  `system_program`, `event_authority` (TMM `[b"__event_authority"]`), `program` (= TMM id).
- CCTP validates its own PDAs/state; the vault pins only the two program ids
  (`VaultError::BadCctpProgram`) and binds `owner`/`burn_token_account` to the vault.
- **Off-chain leg:** Circle's attestation service relays burn → mint. A relayer (anyone)
  fetches the attestation and calls `receiveMessage` on Base; it cannot change the recipient.
- ✅ **v1 vs v2 RESOLVED (2026-06-04): V2.** ⚠️ Still devnet-validate before mainnet: the exact
  V2 CCTP PDA addresses (token_messenger / token_minter / remote_token_messenger / local_token /
  the new V2 `denylist`/fee PDAs), and that a PDA-owned token account is accepted as
  `owner`/`burn_token_account`.

## Settlement acks — Solana vault → Base MirrorCard (VAA-verified)

The reverse messaging channel. The Base `MirrorCard.settle(vaa)` (built + 22 tests) is the
ONLY thing that can retire a mirror or release a sync-lock; it verifies a guardian-signed
VAA whose **emitterChainId == 1 (Solana)** and **emitterAddress == `solanaEmitter`** (pinned
via `setSolanaEmitter`, = the vault's Wormhole emitter PDA), replay-guarded by VAA hash.

- **Payload (abi.encodePacked, must match what the vault publishes):** `[action:u8][mint:bytes32]`.
  - `1` OwnerSynced → `Syncing → Free`
  - `2` Redeemed    → burn mirror (real card released)
  - `3` CcSold      → burn mirror (CC-marketplace sale settled)
  - `4` BoughtBack  → burn mirror (instant buyback settled)
- **`mint`** = the raw 32-byte Solana card mint (same bytes as `MirrorCard.solanaMint`).

**The Solana publish half (Stage B) — BUILT** (`programs/scalpers_vault/src/wormhole_post.rs`
+ `publish_ack`). Each settlement queues a one-byte `Card.pending_ack` (set_owner→1,
redeem→2, settle_cc_sale→3, buyback→4); the permissionless `publish_ack` crank CPIs the
core bridge `post_message` to emit `[action:u8][mint:bytes32]` from the vault emitter PDA
`[b"emitter"]`, then clears the queue. Content is fixed by real on-chain state, so no caller
can fabricate an ack; the Base mirror stays frozen until it lands, so a delayed crank is safe.

- **Core bridge program** is NOT hardcoded — it's `Config.wormhole_core` (already trusted
  for VAA reads), pinned in `publish_ack` (`VaultError::BadWormholeProgram`). Known ids to
  set at init: mainnet `worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth`, devnet
  `3u8hJUVTA4jH1wYAyUur7FFZVQ8H635K3tSHHF4ssjQ5` (verify on devnet).
- **post_message** — data `[1u8 PostMessage] ++ borsh{nonce u32, payload Vec<u8>, consistency u8}`,
  consistency = **32 (finalized)** for custody-critical acks. Accounts (legacy order):
  bridge_config `[b"Bridge"]`, message (fresh keypair signer), emitter `[b"emitter"]` (signs),
  sequence `[b"Sequence", emitter]`, payer, fee_collector `[b"fee_collector"]`, clock, rent,
  system. The fee = `bridge.config.fee` (orchestrator reads it; passed as the `fee` arg; 0 on
  Solana today). The bridge/sequence/fee_collector PDAs are core-bridge-owned (it validates).
- **Deploy step:** after the vault deploys, derive the emitter PDA `[b"emitter"]` and call the
  Base `MirrorCard.setSolanaEmitter(<emitter>)` so the two halves are bound.
- ⚠️ **Devnet-validate:** the exact post_message account list (esp. whether `rent` is still
  required by the deployed program) and the fee mechanism before mainnet.

## Still to gather
- **Solana treasury keypair** — generate (devnet-funded) or provided. NOTE: the
  current `SOLANA_TREASURY_SECRET_KEY` in `.env.local` is an EVM hex key, not a valid
  Solana keypair — must be replaced.
