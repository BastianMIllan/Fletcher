# SCALPERS Wrapper — Base × Solana liquidity engine

Lets a user on **Base** rip a Collector Crypt gacha that only exists on
**Solana**, get an on-chain mirror of the pulled card, and instant-sell it.
We are the liquidity provider in the middle. See **[ARCHITECTURE.md](./ARCHITECTURE.md)**.

## Run it (no keys needed — everything is mocked)

```bash
npm run typecheck     # strict tsc, whole engine
npm test              # 15 saga tests: every happy + failure + recovery path
npm run demo          # full RIP + SELL end-to-end with the audit log
npm run test:onchain  # deploy + simulate MirrorCard/Intake on a local EVM
```

## Layout

```
src/
  orchestrator/
    types.ts     domain types (states, events, commands)
    saga.ts      PURE reducers — the money-safety invariant lives here
    runner.ts    durable engine (persist, idempotent commands, retries, resume)
    rip.ts       RIP saga definition
    sell.ts      SELL saga definition
  adapters/      CC, bridge, MPC wallet, mirror-NFT interfaces + mocks
  executors.ts   Command -> adapter calls (the only I/O); returns events
  store/memory.ts in-memory SagaStore (swap for Postgres/Temporal in prod)
  wire.ts        composition root (mock or live deps -> engines)
  demo.ts        runnable end-to-end demo
  harness.ts     exhaustive test harness
contracts/       MirrorCard.sol + Intake.sol (Base; OZ v5; Foundry)
```

## Status

| Phase | State |
|---|---|
| 0 Foundation (blueprint, types) | ✅ |
| 1–2 Saga reducers + durable runner + executors + mocks + tests | ✅ tsc-clean, 15/15 (instant, bridge-free) |
| 3 Contracts (MirrorCard, Intake) | ✅ compiled (solc 0.8.28) + simulated on local EVM, 2/2 |
| CC gacha access | ✅ confirmed **keyless** (live devnet → 200 + tx) |
| 4 Live adapters on testnet (deploy + viem mint + bridge + Turnkey) | ⬜ needs RPCs + Turnkey (no CC key needed) |
| 5 Proof-of-reserves + ops | ⬜ |
| 6 Mainnet (compliance + capital) | ⬜ |

The TypeScript engine is the **source of truth** for correctness: reducers are
pure and fully tested. Going live = implementing the four adapter interfaces
against real services and flipping `mockDeps()` to live deps in `wire.ts`.
