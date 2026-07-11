# SCALPERS Wrapper — Base × Solana liquidity engine

We let a user on **Base** rip Collector Crypt (CC) gacha that only exists on **Solana**,
hand them an on-chain mirror of the card they pulled, and (optionally) buy it back
instantly. We are the liquidity provider sitting between the two chains.

> **Prime directive:** no user ever loses funds to a failed step, and we never
> pay out twice. Every dollar in flight lives in a state that knows how to either
> finish, refund, or escalate. This is enforced by the saga reducers in
> `src/orchestrator/saga.ts` — read those first.
>
> **⚡ Instant-UX (supersedes the bridge steps in the diagrams below):** the user
> pays once on Base and the rip/sell feels **instant** — we front the Solana pull
> from a working float (RIP) and pay out from a Base float (SELL). The
> Base↔Solana USDC bridge is a **background treasury job** (deBridge primary →
> CCTP fallback) that only rebalances the floats; it is **never on a user's path**.
> Small floats suffice because bridging is seconds.

---

## Locked decisions

| Area | Choice | Why |
|---|---|---|
| Money flow | **Model 2 — bridge in the loop** | Capital-light; no large pre-funded float required |
| Bridge | **Intent (Across/deBridge) primary → CCTP V2 fallback**, via one router | 1–5s normal, never stuck; Circle-native safety net |
| Mirror | **On-chain ERC-721 minted per pull** on Base | Real, composable, user-owned from the first second |
| Custody | **MPC (Turnkey/Privy)** for both treasury wallets | Programmable, policy-gated keys; no raw seed on a box |
| Rollout | **Testnet-first** (Base Sepolia + Solana devnet + CC sandbox) | Prove the whole loop with fake money before real money |

---

## Components

1. **Base contracts** — `MirrorCard` ERC-721 (the wrapped card) + `Intake` (USDC deposit + refund).
2. **Orchestrator** — durable worker running the RIP and SELL **sagas**. The brain.
3. **Solana treasury** — MPC wallet: buys gacha via CC API, custodies the real card NFTs, sells via CC buyback.
4. **Base treasury** — MPC wallet: receives deposits, mints mirrors, pays out sells, refunds.
5. **Bridge router** — `bridgeUsdc(from,to,amount)`: tries intent, auto-falls back to CCTP.
6. **CC adapter** — `generatePack → submitTransaction → openPack`, `instantBuyback`, price/odds sync.
7. **Proof-of-reserves** — public page proving `mirrors_outstanding == real_cards_in_vault`.

---

## RIP saga (Base → Solana → Base)

```
await_deposit ─DEPOSIT─► bridging ─OK─► gacha_purchasing ─REVEAL─► minting_mirror ─OK─► completed
      │                     │                    │                        │
      │                     └─fail─► refunding    └─fail─► refunding        └─fail─► manual_review
      └─(never charged) ─► abort      (nothing bought, safe)   (CARD HELD — never auto-refund)
```

**The one rule that matters:** the refund door is open *only before a real card is
bought*. After `gacha_revealed`, a mint failure goes to `manual_review` (we hold the
real card and retry/mint/settle) — we never refund a user *and* keep their card, and
we never burn money refunding a pull we already paid CC for.

## SELL saga (Base → Solana → Base)

```
escrowing_mirror ─OK─► selling_solana ─SOLD─► bridging_back ─OK─► paying_user ─OK─► completed
       │                     │                      │                  │
       │                     └─fail─► returning_     └─fail─► manual    └─fail─► manual_review
       └─fail─► aborted        mirror (give it back)  (CARD SOLD — we owe the user, never abort)
```

Mirror image of the same rule: we lock the user's mirror **before** selling (so it
can't be moved mid-sale); if the buyback fails we hand it back; once the card is
**sold**, every downstream failure escalates to `manual_review` (we owe USDC and will
pay) — never an abort that strands the user.

---

## Why this is "flawless"

- **Pure reducers, durable state.** `(state, event) → {state, commands}` with no I/O.
  The runner persists `{state, ctx}` after every transition, then executes commands.
- **Idempotency.** Every external call is keyed by `sagaId + command.kind`. Re-delivering
  an event in the same state is a no-op → safe to crash and replay at any point.
- **Compensation, not optimism.** Each failure has an explicit, money-safe path.
- **Bridge as a *state with a fallback*, not a hard dependency.** Solver downtime =
  a slower rip (CCTP path), never a broken one.

---

## On-chain mirror (`MirrorCard`)

- ERC-721 on Base; `tokenId` ↔ Solana card `mint` (stored on-chain + in metadata).
- Minted to the user the instant `openPack` reveals the card.
- `tokenURI` mirrors CC metadata (name, grade, insured value, image).
- **Redeem / unwrap** path: burn the mirror → we release the real Solana NFT to a
  Solana address the user controls (graduation from wrapped to native), or trigger
  CC physical redemption. Backed 1:1, always.

## Treasury & custody

- Two MPC wallets (Turnkey/Privy): `base-treasury`, `solana-treasury`.
- Policy-gated: spend caps per tx/day, allow-listed contracts/programs, no human seed.
- Reserves invariant continuously checked by the proof-of-reserves job.

---

## Environments

| | Base | Solana | CC |
|---|---|---|---|
| **testnet** | Base Sepolia | devnet | CC sandbox / mocked buy |
| **mainnet** | Base | mainnet-beta | gacha.collectorcrypt.com |

Mainnet = same code, different config + **legal sign-off** (custodial + gacha is
money-transmitter / gambling-adjacent) + **working-capital funding**.

## Build order

0. **Foundation (this commit)** — blueprint + saga reducers + types. ✅
1. **CC adapter** on sandbox/mainnet-read — real `generatePack/submit/openPack`.
2. **Orchestrator runtime** — durable runner around the reducers (Temporal/Inngest), idempotent command executors (stubbed chains first).
3. **Contracts + bridge router** — `MirrorCard`, `Intake`, intent+CCTP router on testnet.
4. **End-to-end testnet** — full RIP + SELL with faucet funds.
5. **Proof-of-reserves + ops dashboard + hardening.**
6. **Mainnet** — config + compliance + capital.
