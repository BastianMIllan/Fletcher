# Multichain rollout (Base, then BSC)

The code is chain-parameterized. Adding a chain = deploy the contracts + stand up a worker +
set the frontend env. Robinhood is untouched (everything defaults to chainId 4663, 6-dec).

## What's already done (code, committed)
- **Backend:** `LiveConfig.evmChainId` + `stablecoinDecimals` threaded through the bridge
  adapters and `GET /config`; hardhat `base` (8453) and `bsc` (56) networks. Deploy script is
  env-driven. **18-dec money math is complete** — the deposit/sweep/bridge/payout boundary
  converts canonical 6-dec <-> chain units via `toChainUnits`/`fromChainUnits` (`domain/money.ts`),
  a proven no-op at 6-dec. 219 tests green (incl. a decimals section), Robinhood behavior identical.
- **Frontend:** `lib/chains.ts` registry, chain-aware rip flow + balance + pay-lane gating,
  RainbowKit network switcher, and `toChainUnits` scaling of the Intake deposit + allowance to the
  active chain's decimals. A chain appears only when its `NEXT_PUBLIC_<CHAIN>_*` env is set.

## Phase 1 — Base (drop-in, 6-dec USDC)

### 1. Deploy the contracts on Base (needs the deployer key + Base ETH for gas)
```bash
# in backend/, with BASE_PRIVATE_KEY funded with a little Base ETH
USDC=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
OWNER=<base treasury/owner addr> TREASURY=<base treasury addr> FEE_WALLET=<fee addr> \
npx hardhat run scripts/deploy.cjs --network base
# prints MIRROR_ADDR, INTAKE_ADDR, DESK_ADDR, MARKET_ADDR — record them
```

### 2. Stand up a Base worker (new Render service, same repo/branch = master)
Env for the Base worker (a SEPARATE service, its own persistent disk / `DATA_DIR`):
```
EVM_CHAIN_ID=8453
STABLECOIN_DECIMALS=6
ROBINHOOD_RPC=https://mainnet.base.org        # (generic "EVM RPC"; name unchanged)
ROBINHOOD_PRIVATE_KEY=<base treasury/operator key>   # separate key recommended
USDC=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
INTAKE_ADDR=<from step 1>   MIRROR_ADDR=<from step 1>   DESK_ADDR=<from step 1>
TREASURY=<base treasury addr>
BRIDGE_PROVIDER=fallback
# SHARED with the Robinhood worker: SOLANA_RPC, SOLANA_TREASURY_SECRET, VAULT_ADDRESS, SOLANA_USDC, CC_* 
# Leave the ancillary engines OFF (no GIVEAWAY/STAKE/X/TELEGRAM/GRAIL/HYPER/SLABZ envs) — Robinhood-only for now.
```
The Base worker's Solana treasury must hold USDC float to front nothing (rips are self-funded,
no float) — it only needs a little Base ETH for gas + the shared Solana treasury for buying.

### 3. Point the frontend at the Base worker (frontend Render service env)
```
NEXT_PUBLIC_BASE_WORKER_URL=https://<base-worker>.onrender.com
NEXT_PUBLIC_BASE_INTAKE_ADDRESS=<INTAKE_ADDR from step 1>
NEXT_PUBLIC_BASE_VAULT_RECIPIENT=<same Solana vault as Robinhood>
NEXT_PUBLIC_BASE_USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913   # optional (defaults to this)
NEXT_PUBLIC_BASE_RPC=<optional base RPC override>
```
Redeploy the frontend → the Base option appears in the wallet's network switcher, and a Base
rip settles USDC on Base → bridges to Solana → buys the pack → mints the MirrorCard on Base.

### 4. First supervised Base rip
Connect a Base wallet with a few USDC, switch to Base, rip a starter pack, watch the deposit →
bridge → CC buy → mirror mint. Only announce Base once this lands.

## Phase 2 — BSC (18-dec stablecoins)
The 18-dec math is DONE in code (see "What's already done"): the deposit, sweep fee, bridge
destination amount, treasury payout, and the frontend deposit/allowance all scale by
`stablecoinDecimals`; the underpayment gate normalizes the raw deposit back to 6-dec (truncating,
the safe direction). Solana stays 6-dec throughout. So BSC is now just the SAME 3 deploy steps as
Base with different env:
```
EVM_CHAIN_ID=56
STABLECOIN_DECIMALS=18
ROBINHOOD_RPC=https://bsc-dataseed.binance.org
USDC=0x55d398326f99059fF775485246999027B3197955   # USDT (18-dec) — the deep-liquidity BSC stable
# ...plus the same INTAKE_ADDR/MIRROR_ADDR/DESK_ADDR from `--network bsc` deploy, shared Solana env
```
Frontend: `NEXT_PUBLIC_BSC_WORKER_URL` / `NEXT_PUBLIC_BSC_INTAKE_ADDRESS` /
`NEXT_PUBLIC_BSC_VAULT_RECIPIENT` (+ optional `NEXT_PUBLIC_BSC_USDC_ADDRESS`, defaults to the USDT
above). The chain registry already carries `stablecoinDecimals: 18` for BSC.

**Verify the exact-amount round-trip on the FIRST supervised BSC rip:** deposit a small pack, then
confirm on-chain that (a) the Intake `Deposited` event amount == price × 1e18, (b) the worker logged
the deposit as confirmed (not "UNDERPAID"), and (c) the Solana leg received the 6-dec amount. A
decimals mismatch shows up as an underpayment hold, not a silent overspend — funds stay safe in
Intake either way.

## Notes
- Verify contracts: `npx hardhat verify --network base <addr> <ctor args>` (set BASESCAN_API_KEY).
- One Solana treasury/vault serves all chains safely (self-funded rips, sagaId-keyed idempotency).
- A separate deployer/treasury key per chain limits blast radius (BASE_PRIVATE_KEY / BSC_PRIVATE_KEY).
