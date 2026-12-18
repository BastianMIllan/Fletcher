<p align="center">
  <img src=".github/assets/hero.svg" width="100%" alt="FLETCHER ($FLETCHER) on Robinhood Chain: all-time-high market cap $805K">
</p>

<p align="center">
  <a href="https://gmgn.ai/robinhood/token/0x5f18b02B8320Ef1C5B7d7a5A8BAd482a767f4716"><img src=".github/assets/btn-chart.svg" height="34" alt="FLETCHER chart on GMGN"></a>&nbsp;
  <a href="https://x.com/Fletcher_cards"><img src=".github/assets/btn-x.svg" height="34" alt="FLETCHER on X"></a>
</p>

**FLETCHER** is a liquidity layer for graded collectible cards on Robinhood Chain. Every card is a real, professionally graded slab held in [Collector Crypt](https://collectorcrypt.com)'s insured vault, mirrored 1:1 as an ERC-721 and settled in USDG. You can rip packs from live gacha machines, battle other players pack against pack, trade on the marketplace, sell back instantly or have the physical card shipped to you. $FLETCHER launched on Virtuals and peaked at an **$805K** market cap.

This repository holds the whole system: the web app, the off-chain worker that settles every rip and sale, and the Solidity contracts with their tests.

> [!NOTE]
> The hosted app is offline. The web app runs locally, and the contracts below are still deployed on Robinhood Chain.

## How it works

<img src=".github/assets/how.svg" width="100%" alt="How FLETCHER works: rip a pack, pull a real slab, own its mirror, exit any way">

- **Custody:** a MirrorCard is minted only against a card held in the vault, and one slab always maps to exactly one token.
- **Deposits:** every deposit sits in Intake and is either swept forward or refunded, exactly once and never both.
- **Settlement:** the only NFT approval FLETCHER ever asks for goes to the SettlementDesk, which can move one token at a time on an allowlisted operator's request, with no batch operations.
- **Payments:** you can pay in USDG, or route tokenized stocks (AAPL, TSLA, NVDA, MSFT, SPY and more), $FLETCHER or $AI through Uniswap.
- **For AI agents:** rips are also sold to AI agents through Virtuals' Agent Commerce Protocol. A GAME plugin gives hosted agents the catalog, inventory, marketplace and ACP purchase calls.

## Screens

<img src=".github/assets/screens.svg" width="100%" alt="FLETCHER screens: games, marketplace, FLETCHPALS mint and docs">

## Contracts

Robinhood Chain mainnet, chain ID 4663.

| Contract | Address |
| :-- | :-- |
| $FLETCHER token | [`0x5f18b02B8320Ef1C5B7d7a5A8BAd482a767f4716`](https://robinhoodchain.blockscout.com/token/0x5f18b02B8320Ef1C5B7d7a5A8BAd482a767f4716) |
| MirrorCard: the ERC-721 mirror of each slab | [`0x95f075bEcc129c1f410D8221fe4855d13Bf20dBB`](https://robinhoodchain.blockscout.com/address/0x95f075bEcc129c1f410D8221fe4855d13Bf20dBB) |
| Intake: escrowed USDG deposits | [`0xCC432512373985831AaD7A6799a9fe12883b7977`](https://robinhoodchain.blockscout.com/address/0xCC432512373985831AaD7A6799a9fe12883b7977) |
| SettlementDesk: single-token settlement | [`0x9A52FC71339009591b92Ffa81fa8e1bDEaE85244`](https://robinhoodchain.blockscout.com/address/0x9A52FC71339009591b92Ffa81fa8e1bDEaE85244) |
| USDG: the settlement token | [`0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`](https://robinhoodchain.blockscout.com/token/0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168) |

The full set lives in [`backend/contracts`](backend/contracts): Buyback, Marketplace, TradableMirror (an OpenSea-listable wrapper), HyperPack, GrailBreak, SlabzScratch, FletcherStake, Fletchpals, XBotIntake and the VRF and keeper randomness providers.

## Repository layout

```text
web/                     Next.js app (App Router)
  app/                   routes: gacha, battles, market, inventory, redeem, mint, docs…
  components/            3D pack opening, reveal cinematic, battle arena
  lib/                   chain config, contract ABIs, Collector Crypt client, payment routing
backend/
  contracts/             Solidity 0.8.28 (OpenZeppelin 5)
  test/                  Hardhat tests, one suite per contract
  src/                   the worker: rip and sell sagas, bridges, treasury, HTTP API
  scripts/               deploy, verify and operations scripts
  acp-service/           Virtuals ACP seller: sells rips to AI agents
  integrations/virtuals/ GAME plugin for hosted agents
  render-service/        records the rip cinematic to MP4 for posts on X
  docs/                  agents, partners, multichain, Grail Break
```

## Stack

**Web:** Next.js 15 · React 19 · TypeScript · wagmi 2 + viem · RainbowKit · three.js + three.quarks · PixiJS · Lottie

**Backend:** Node + TypeScript · ethers 6 · @solana/web3.js · Hardhat · Solidity 0.8.28 · OpenZeppelin 5 · Across, CCTP and deBridge bridges · Chainlink VRF

## Run locally

Requires Node 20 or later.

**Web app**

```bash
cd web
npm install
npm run dev            # http://localhost:3001
```

The catalog, odds and marketplace load from Collector Crypt's public API. Rips, battles and the social pages need a worker. Point `NEXT_PUBLIC_WORKER_URL` at one in `web/.env.local`; [`web/.env.example`](web/.env.example) lists every variable.

**Contracts**

```bash
cd backend
npm install
npm run test:onchain   # Hardhat test suites
```

**Worker**

```bash
cd backend
cp .env.example .env   # RPC endpoints, operator key, treasury
npm run build && npm run serve   # http://localhost:8080
```

`npm test` runs the saga harness offline, with in-memory adapters, and checks the money-safety invariant on every branch of the rip and sell flows.

## License

MIT. See [LICENSE](LICENSE).

---

<sub>Built by <a href="https://github.com/BastianMIllan">Bastian Milan</a> · <a href="https://x.com/Kvothe_Web3">@Kvothe_Web3</a></sub>
