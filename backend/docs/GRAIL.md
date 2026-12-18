# Grail Break — founder-funded burn arena

One vaulted MirrorCard prize per round. Every hit burns a round-fixed amount of $SCALPERS
(the "$5 worth", priced once at round creation, frozen) and rolls verifiable randomness
against the round's odds. Crack = the hitter wins the mirror (hold / sell / redeem like any
other). If the hard cap is reached with no natural crack, the same randomness picks one
previous hit — every hit stays a live ticket, so there is no last-hit snipe.

## Contracts (`wrapper/contracts/`)

| Contract | Role |
|---|---|
| `SCALPERSToken.sol` | $SCALPERS — fixed-supply ERC-20 with REAL burn (`burnFrom`, supply decreases). No owner, no mint. Only deployed if the token doesn't already exist elsewhere; the game just needs `burnFrom`. |
| `PrizeVault.sol` | Holds the prize mirror. Sponsor deposits BEFORE a round opens; once a round locks it, only the game can release it (winner, or sponsor on a zero-hit cancel). Must be a MirrorCard **mover**. |
| `GrailBreak.sol` | The game: hits, burns, randomness, fallback raffle, Crack Shards, compliance switches. |
| `ChainlinkVrfProvider.sol` | Production randomness — Chainlink VRF v2.5 adapter (subscription mode, native payment). |
| `IRandomness.sol` / `mocks/MockRandomnessProvider.sol` | Provider interface + test mock. |

## Trust rules (enforced on-chain, not by policy)

- `createGame` reverts unless the prize is already in the vault — "Prize already vaulted" is a guarantee.
- Cancel only at **zero hits**; after the first burn, the prize can only leave to the winner.
- Odds (`breakChancePpm`), hit cost, and max hits are frozen at round creation.
- 100% of the hit is burned — no fee, no house cut, total supply decreases.
- A stuck randomness request is recoverable by ANYONE (`retryRandomness` after timeout); a retry
  never changes whose hit is pending.

## Compliance switches (built in from day one)

- `freeHit` — operator-submitted free entries, identical tickets (same odds, same fallback eligibility).
- `setBlocked` — jurisdiction blocklist. `setGamePaused` — stop new hits, in-flight resolves.
- `maxHitsPerWallet` — per-round spend limit. Odds + entries publicly verifiable on-chain.

## Launch config (first $2,300 round, from the spec)

```
hitCostTokens   = $5 / TWAP($SCALPERS), frozen at createGame  (e.g. 1,000 tokens @ $0.005)
breakChancePpm  = 2000        (1 in 500)
maxHits         = 1000
maxHitsPerWallet= 0           (unlimited; set for stricter jurisdictions)
```

Expected ≈ 430–460 hits / ~$2,150–2,300 notional burn; hard max $5,000 notional.

## Deploy + round ops

```
# deploy (additive; see scripts/deploy-grail.cjs header for env)
MIRROR_ADDR=0x... VRF_COORDINATOR=0x... VRF_KEY_HASH=0x... VRF_SUB_ID=... \
  npx hardhat run scripts/deploy-grail.cjs --network base

# per round
1. founder: mirror.setApprovalForAll(vault, true)      (one-time)
2. founder: vault.deposit(prizeTokenId)
3. owner:   game.createGame(prizeTokenId, hitCostTokens, ppm, maxHits, perWallet)
```

VRF ops: create a v2.5 subscription on vrf.chain.link, fund with ETH, add the provider
contract as a consumer. v1 allows ONE pending hit per game (no queued randomness).

## Read model + frontend

- Worker: `GET /grail` (latest round) and `GET /grail/<id>` — wired in `src/grail.ts` /
  `serve.ts`, enabled by `GRAIL_GAME_ADDR` (+ optional `SCALPERS_TOKEN`) env.
- Frontend: `SOLANA/app/grail/` — HIT THE GLASS, live damage, odds, burn totals, hit history,
  claim flow. Full shatter animation only after the chain emits `SlabBroken`.

## Tests

`npx hardhat test test/grailbreak.test.cjs` — 20 cases: vault-before-open, burn math,
pending lock, natural crack, fallback raffle, cancel rules, per-wallet limits, blocklist,
pause, free entries, retry/stale-randomness, claim.
