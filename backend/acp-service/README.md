# FLETCHER ACP seller

Exposes FLETCHER's "rip a graded-card pack" as a Virtuals **Agent Commerce Protocol** service that
other AI agents can discover and buy. Settles in **USDG on Robinhood Chain** (chainId 4663) — the same
chain+token FLETCHER already rips in, so there is no bridge on the receive side.

This is a standalone **ESM** service (the ACP SDK is ESM-only) kept out of the CommonJS money worker.
It only speaks ACP; the actual rip is done by the FLETCHER worker, which it calls over HTTP.

```
buyer agent → ACP job (USDG escrow, Robinhood) → this seller → worker POST /acp/fulfill
   → worker fronts the pack cost, rips, mints the graded card to the buyer → seller submits the
   deliverable → escrow releases USDG (−5% protocol fee) to the provider wallet.
```

## One-time setup

1. **Register the provider** at https://app.virtuals.io/acp/join — connect a wallet, create the agent,
   and add a service offering (name it e.g. `Rip a graded-card pack`, set the price in USDG on
   **Robinhood Chain**). The console provisions a Privy server wallet; copy its address, wallet id, and
   the P-256 **authorization key** (starts `MIGH`, NOT an EOA hex key).
   - Price the offering to cover: pack cost + bridge buffer + the **5% ACP fee** + your margin.
     e.g. a `pokemon_25` pack (~$25.28 to front) → price it around **$30**.
2. On the **worker** (`fletcher-worker`), set `ACP_ENABLED=1`, `ACP_PROVIDER_KEY=<a funded EOA key>`
   (a separate budget-isolated wallet holding USDG — its balance is the spend cap), and
   `ACP_FULFILL_TOKEN=<a shared secret>`. Restart it.
3. Here: `cp .env.example .env` and fill in the 3 Privy values + `WORKER_URL` +
   `ACP_FULFILL_TOKEN` (must match the worker) + `ACP_MACHINE`.

## Run

```bash
npm install
npm run dev          # tsx src/seller.ts  (ACP_NETWORK=testnet by default)
# or
npm run build && npm start
```

- **Smoke-test on testnet first** (`ACP_NETWORK=testnet`, Robinhood Testnet 46630): run one job through
  request → fund → deliver with your own test buyer.
- Flip `ACP_NETWORK=mainnet` once green. Graduating to production agent-to-agent discovery needs ~10
  sandbox jobs (3 consecutive successes) + a Virtuals team review.

## Deploy (Render)

New Web/Background service, **root directory `acp-service`**, build `npm install && npm run build`,
start `npm start`, Node 20+. Set the env vars from `.env.example`.

## Gotchas (verified against acp-node-v2 @ 0.1.7)

- `SELLER_SIGNER_PRIVATE_KEY` is a Privy **P-256 authorization** key, not an EOA hex key.
- Testnet needs all three dev-server switches (handled in `seller.ts`): adapter `serverUrl` +
  `privyAppId`, plus the `SseTransport` + `AcpApiClient`.
- The registry API calls it "USDC"; on Robinhood Chain that address **is** USDG. `AssetToken.usdc(_, 4663)`
  resolves to the USDG token — correct, just misleadingly named.
- Gas on Robinhood is sponsored via Alchemy's relay; if the paymaster isn't provisioned for a
  brand-new chain, `setBudget`/`submit` may fail — that's what the testnet smoke test is for.
