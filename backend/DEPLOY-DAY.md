# FLETCHER — Deploy Day Runbook (programless, Robinhood Chain)

Everything below is code-complete and waiting on **wallets + funding**. Follow top to bottom.
No custom Solana program. Treasury WALLET holds the cards; users get a mirror NFT on Robinhood.

---

## 0. Provision the two wallets (YOU)

**A) Robinhood-Chain EVM wallet** (deployer + worker operator)
- Generate a FRESH private key (never reuse SCALPERS' — those are compromised).
- Fund it with **~$10–15 of ETH on Robinhood Chain** (gas). Bridge ETH in via https://across.to.

**B) Solana treasury wallet** (CC player + card custody)
- `solana-keygen new -o fletcher-treasury.json` (keep the .json backed up OFFLINE).
- Fund with **~0.2 SOL** (fees + refundable card rent) + **~$10–20 USDC** (for the bridge test).
- Its pubkey (`solana-keygen pubkey fletcher-treasury.json`) becomes `VAULT_ADDRESS`.

> For production, put both keys behind Turnkey/Privy MPC with spend caps rather than raw keys.

## 1. Fill `.env` (from `.env.example`)
```
cp .env.example .env
```
Fill only the blanks: `BASE_PRIVATE_KEY` (0x-hex Robinhood key), `SOLANA_RPC`,
`SOLANA_TREASURY_SECRET` (the JSON byte array from the keypair), `VAULT_ADDRESS`
(= the treasury pubkey), `TREASURY` (your Robinhood EVM address). Everything else is
pre-filled + verified.

## 2. Preflight (no secrets printed)
```
node scripts/check-env.cjs
```
Confirms: keys parse, Robinhood RPC = chainId 4663, ETH funded, Solana funded,
`VAULT_ADDRESS` == treasury wallet. Fix anything red before continuing.

## 3. Deploy the contracts to Robinhood Chain
```
npx hardhat compile
npx hardhat run scripts/deploy.cjs --network robinhood
```
Deploys **MirrorCard, Marketplace, Buyback (inert), Intake, SettlementDesk** and wires
operators/movers. Wormhole is intentionally NOT wired (programless — on-chain settle/redeem
stays inert; custody is the treasury wallet). The script prints the addresses — paste them
into `.env`: `MIRROR_ADDR`, `INTAKE_ADDR`, `DESK_ADDR`, `MARKET_ADDR`.

(Optional) verify on Blockscout:
```
npx hardhat verify --network robinhood <MIRROR_ADDR> "<OWNER>" "https://meta.fletcher.cards/"
```

## 4. Validate the Across bridge with $1 (mainnet — the one thing only mainnet can prove)
First fund the Robinhood treasury with ~$2 USDG (bridge it in via https://across.to), then:
```
npm run build && node dist/probe/across-d1.js
```
Sends ~$1 USDG Robinhood→Solana and ~$0.9 back, using the REAL adapters — confirming the
hand-built Solana deposit instruction + fill polling work end-to-end. **Do this before any
real rip.** (The PDA derivations already match the on-chain program; this proves the live fill.)

## 5. Start the worker + point the frontend at it
```
npm run build && node dist/serve.js         # or the run script
```
Then in the **frontend** (Desktop\QUIVER) set on Render:
`NEXT_PUBLIC_WORKER_URL` = the worker URL, `NEXT_PUBLIC_INTAKE_ADDRESS` = `INTAKE_ADDR`,
`NEXT_PUBLIC_MIRROR_ADDRESS` = `MIRROR_ADDR`, `NEXT_PUBLIC_VAULT_RECIPIENT` = `VAULT_ADDRESS`,
`NEXT_PUBLIC_USDC_ADDRESS` = USDG, `NEXT_PUBLIC_ROBINHOOD_RPC`, `NEXT_PUBLIC_WC_PROJECT_ID`.
`ripLiveConfig()` goes non-null → live mode turns on automatically.

## 6. First supervised real rip
- Rip the cheapest machine with your own wallet. Watch the saga: deposit → sweep → Across
  fund (USDG→USDC) → CC buy → mirror mint. Confirm the mirror lands + the card is in the
  treasury wallet. Then instant-sell it to confirm the reverse (CC buyback → Across → USDG payout).

---

## What changed from SCALPERS (for reference)
- Chain: Base (8453) → **Robinhood Chain (4663)**, ETH gas.
- Stablecoin: USDC → **USDG** (`0x5fc5360D…168`, 6dp).
- Bridge: Circle CCTP → **Across** (`across.ts` / `across.live.ts` / `across.solana.ts`).
- Custody: Solana vault program → **treasury wallet** (already the live path; just `VAULT_ADDRESS`).
- Wormhole VAA settlement: **removed** (programless — mirror lifecycle driven off-chain by the saga).
- Everything else (saga engine, CC integration, Intake, MirrorCard, payouts) is unchanged.

## Fee note
Across relayer fee (Robinhood→Solana) is passed to the user as a transparent buffer — the
frontend adds the live quote as a "network fee" line so it stays true no-float. It shrinks as
Robinhood liquidity deepens.
