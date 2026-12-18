# FLETCHER Agent Stack — Risk Register

Source: three-track adversarial review of the ACP seller / worker / offerings / social surfaces
(money-math property simulation, hostile HTTP-boundary simulation, lifecycle tabletop), followed
by a verify-and-fix pass. Every finding was re-verified against source before disposition.

Simulation suites (all green, re-run on every change):
- `acp-service/test/money-math.sim.mjs` — 8.66M cases, 21 properties incl. 5 fix-verification properties (`cd acp-service && node test/money-math.sim.mjs`)
- `test/acp-routes.sim.cjs` — 82 assertions incl. 18 fix-holds regression guards (`npm run build && node test/acp-routes.sim.cjs`)

## 1. Fixed in this pass (index)

| id | severity | fix |
|---|---|---|
| ACP-MM-1 | critical | `machineForOffering` legacy `ACP_MACHINE` fallback hard-gated away from current-format names; optional `ACP_LEGACY_OFFERING` env pins the exact legacy offering name (`acp-service/src/seller.ts`) |
| ACP-MM-2 / T3-01 | high | Seller reads the funded job's fund-request intent and passes `maxDepositMicro`; worker `startFulfill`/`startMarketBuy` refuse any deposit above it — upward CC drift lands in the loud manual path instead of silently fronting (`acp-service/src/seller.ts`, `src/acp-rip.ts`, `src/server.ts`) |
| ACP-MM-3 | high | Offering-name price suffix is display-only: unmapped `Rip: …` names resolve by price-stripped prefix (ambiguity fails closed), so CC reprices no longer orphan quoted/funded jobs (`acp-service/src/seller.ts`) |
| T3-02 | high | ACP sends go through `SelfHealingNonceManager`; when the provider wallet is the treasury EOA the treasury's own manager instance is shared (one nonce authority per account) (`src/serve.ts`, `src/acp-rip.ts` `sendSigner`) |
| T3-03 | high | Fixed-rip SLA timeout now mirrors the market path: ALERT + buyer message + reconcile note before the reject (`acp-service/src/seller.ts`) |
| T3-10 | high | Idempotency short-circuit requires saga found AND `Intake.payer(sagaId) != 0`; a found-but-unfunded saga (crash between arm and deposit) re-arms and funds; lost deposit races re-check payer and succeed (`src/acp-rip.ts`) |
| ACP-MM-4 / T3-07 | medium | `marketQuote` propagates `source`; member-path buys transfer the bare ask (transfer == deposit, zero strand); path flips are caught by the worker deposit cap (`acp-service/src/seller.ts`) |
| ACP-MM-5 | medium | `offeringName` canonicalizes (NFC + trim) in both byte-identical copies — registration and runtime derive the same bytes from raw or trimmed rows (`acp-service/src/catalog.ts`, `acp-service/scripts/generate-offerings.ts`) |
| ACP-MM-6 | low→load-bearing | Quote-time coverage guard: `priceValue * 0.95 >= costToServeMicro(live price)` or reject "registered price stale" — required now that reprices keep resolving (ACP-MM-3 fix) (`acp-service/src/seller.ts`) |
| T3-05 (partial) | medium | Per-job fulfillment latch absorbs the SDK's hydrate+live `job.funded` double-fire; any message entry on a still-`funded` session re-drives fulfillment (covers the trailing-buyer-message rehydration gap). Residual below. |
| F-NO-BODY-CAP | high | `readJsonBody` caps at 256KB (8MB for `/profile-media`), content-length gated, 413 on excess (`src/server.ts`) |
| F-INF-MAXPRICE | medium | `maxPriceUsd` must be finite and > 0 (JSON `1e309` no longer disables the price rail) |
| F-ZERO-REFUND / F-ZERO-RECIP | medium/low | Zero address rejected for `recipient` and `refundTo` on both ACP money routes |
| F-TURBO | medium | `turbo` must be a real boolean or absent (string `"false"` can no longer force a turbo cash-out) |
| F-JOBID-TYPE | medium | `jobId` must be a string, 1..256 chars, on fulfill/status/market-buy (array/object saga-id collapse closed) |
| F-SLUG | low | `machineSlug` validated `^[a-z0-9_]{1,40}$/i` (same as `/machine-stock/`) |
| F-SIG-RAWTEXT | medium | Signed posts must send pre-sanitized text (`cleanPostText` identity) or 400 — the verified badge attests to exactly the displayed bytes; GAME plugin now sanitizes before signing (`src/server.ts`, `integrations/virtuals/game-plugin/src/signing.ts`) |

## 2. Documented risks (accepted / deferred, with mitigations)

### T3-04 — "No-float" is not fully realized across wallets (medium)
- Finding: fund-transfer destination is the ACP seller's Privy wallet (`SELLER_WALLET_ADDRESS`), while Intake deposits are paid by the worker's provider wallet (`ACP_PROVIDER_KEY` / treasury). The buyer's transferred money accumulates in one wallet while another fronts the deposits; no code reconciles them. As the provider wallet drains, fund-transfer jobs take the buyer's money then fail to start (underfunded), which is the loud manual-refund path — money is never silently lost, but "the owner parks no capital" only holds at the system level, not per-wallet.
- Trigger: normal operation; accelerated by job volume, self-dealing, or forced buy-failures.
- Operational mitigation: treat the seller Privy wallet as the float reservoir — sweep it to the provider wallet on a schedule; watch for the `provider wallet underfunded` log line (it precedes any user impact); keep `MAX_JOB_USD` sized to the provider balance.
- Future fix (pick one): set the fund-request destination to the worker provider wallet address (worker would expose it, e.g. on `/config`; verify Virtuals accepts an arbitrary destination), or add an automated Privy-seller -> provider reimbursement crank keyed to funded jobs.

### T3-05 residual — rehydration blind spot when the seller's OWN message trails (medium, narrowed)
- Fixed portion: hydrate+live double-fires are absorbed by the per-job latch; a funded job whose last entry is a BUYER message now re-enters fulfillment on restart.
- Residual: the SDK fires only the last entry per job on restart, and `shouldRespond` drops the seller's own messages — a funded job whose last entry is the seller's own chat message still re-enters nothing until a buyer message arrives or the job expires. The SLA-timeout ALERT (T3-03 fix) and the funded-abort ALERTs make the money reconcilable, not silent.
- Operational mitigation: after any deploy, scan logs for `job.expired` on jobs with no matching `rip started`; reconcile via `/acp/status`.
- Future fix: drive rehydration off `session.status === "funded" && not submitted` instead of the last entry (needs SDK support or session enumeration).

### T3-06 — evaluator reject-after-delivery strips margin (medium, economic)
- Finding: a buyer who opts into self/third-party evaluation can reject a validly delivered rip. The MirrorCard is already minted to them (irreversible); the reject refunds the escrowed fee+margin, so the buyer keeps a real slab at ~pack cost and the seller loses margin+fee on top of the 5% evaluator fee. Repeatable; SLA expiry mid-fulfillment produces the same shape non-adversarially. The fund-transfer itself is NOT reversed, so it is margin strip, not free cards.
- Trigger: any evaluated job; adversarial buyers can do it every time.
- Operational mitigation: monitor completed-vs-rejected ratios per buyer agent; the pricing note in `generate-offerings.ts` now models the reject case explicitly.
- Future fix: surcharge evaluated jobs to cover full-margin loss, restrict high-value offerings to skip-evaluation, or deliver via redemption-gated mirrors so a rejected delivery is economically neutral.

### T3-08 — downward-reprice residual retained by the house (low)
- Finding: when the live cost at fulfill is BELOW the transferred amount (CC repriced down, or a cc->member path flip), the worker deposits the lower amount and the difference stays in the provider wallet; it is neither refunded nor credited. The deposit cap (ACP-MM-2 fix) closes the upside; the downside asymmetry remains. Typical size: cents to low dollars per event; only on drift within the quote->fulfill window.
- Operational mitigation: the amounts are bounded by drift, not by job size (the cap refuses large mismatches only upward; downward drift is limited by how far CC moves in <=10 min).
- Future fix: `submitWithTransfer` cashback of `transferred - deposited` on submit, or re-quote the transfer from the same live read the worker deposits from.

### T3-09 — social tier: unsigned impersonation + verified-forever lock (low, by design)
- (a) Wallets that never opted into verification can be impersonated by any HTTP caller in the unsigned wallet-claim tier (posts/likes/follows as them). Mitigated by slab-ownership filtering and the absent verified badge; accepted as the frictionless tier's cost.
- (b) A wallet that signs once is verified forever with no un-verify or key-rotation path; losing the key permanently locks deletes and notification reads for that wallet.
- Future fix: signed "unbind"/recovery-signer flow; optional reserved-handle guard for high-profile wallets.

### T3-10 edge note — cross-store source flip on crash retry (informational)
- On the re-arm path (saga found, payer==0), a market buy re-quotes live; if the path flipped (member listing sold, same card now on CC) the retry arms the OTHER saga store while the stale unfunded arm remains in the first. `statusFulfill` reads the rip store first, so the stale rip arm can shadow a live member buy: the job times out loudly (T3-03 ALERT) while the card still delivers. Requires a crash in the arm->deposit window AND a source flip within seconds; no money is lost (buyer keeps card, escrow refund = margin loss, operator alerted).

## 3. Tabletop SAFE verdicts (checked and held — coverage, not problems)

These scenarios were walked against the real code + SDK and confirmed safe; recorded so the register shows what was exercised.

| Scenario | Held because (file:line) |
|---|---|
| A2 — `{turbo:true}` on a turbo-allowed fixed offering, Common cash-out | The turbo cash goes to the BUYER (`CREDIT_USER` to `user.base`, `orchestrator/saga.ts:117-123`); the seller SUBMITS, never rejects (`seller.ts` auto-sold branch), so no escrow refund stacks on the payout; `noTurbo` machines force `false` (`seller.ts` `effectiveTurbo`). House keeps the transfer (pack cost) ≥ Common buyback, seller net non-negative. |
| A4 — buy your own inflated member listing via your own agent | No laundering profit: attacker pays fee+margin+buffer to house+platform and nets negative. Self-buy guard (`acp-rip.ts:263-266`) fails closed on FLETCHER-custodied mints. (Provider-wallet liquidity drain is the T3-04 griefing lever, tracked above.) |
| B — crash after `setBudget`, before `funded` | Restart re-fires the last entry (`budget.set`); the provider does not respond; the buyer funds later and the funded handler runs normally. |
| B — crash after `funded`, before worker POST | Re-fires the `job.funded` handler (when it is the last entry); `startFulfill` idempotency (found + `Intake.payer`) makes the re-entry safe. Trailing-message gap = T3-05 (fixed/residual above); arm-without-deposit = T3-10 (fixed). |
| B — crash mid-poll / after worker POST | `startFulfill` short-circuits on found+funded and the seller re-polls `/acp/status`; no re-arm, no double-deposit. |
| C — member edits ask UP between quote and fulfill | Seller re-quote + worker re-resolve reject with the ALERT manual path; the `affordableUsd`/`maxDepositMicro` caps prevent any float. |
| C — CC delists the card mid-flow | Fails closed at re-quote (ALERT) or auto-refunds via the saga's `refunding_swept` guarantee (`orchestrator/saga.ts:145-148`). |
| C — same mint on member + CC at different prices | Member path wins the tie (`acp-rip.ts:221-232`); the self-buy guard fails closed on delist/live desync. |
| D — hostile plugin config points `workerUrl` at an attacker proxy | No secrets transit: `FletcherHttp` sends only wallet-claim bodies and EIP-191 signatures. Worst case is a ≤10-min signature replay of identical content or a lying proxy misleading the buyer agent's decisions — neither can alter the on-chain price (the money quote comes from the ACP seller, not the plugin). |
| Market-buy `ok:true` without a mirror mint | Treated as a contract violation and rejected (`seller.ts` `fulfillMarketJob`), because a bought card can never auto-sell — no double-payout path exists on the market path. |

## 4. Re-verification

- `npx tsc --noEmit` — clean in repo root, `acp-service/`, and `integrations/virtuals/game-plugin/`.
- `acp-service && node test/money-math.sim.mjs` — 8,661,009 cases, 0 violations, 21 properties (16 original + 5 fix-verification: Pb3/Pb4/Pd3/Pc3 + the D1fix-D4fix demos).
- `npm run build && node test/acp-routes.sim.cjs` — 82 passed, 0 failed (18 fix-holds regression guards).
- `node <scratchpad>/test-social-tier.cjs` — 30 passed, 0 failed (pre-existing suite, unaffected).

