# Contracts (Base)

Two contracts back the wrapper on Base. They target **Base Sepolia** first.

- **`MirrorCard.sol`** — ERC-721 mirror of a Solana card (1:1). `mint` (operator) on
  pull, `redeem` (owner) to unwrap back to Solana. `tokenId → solanaMint` on-chain.
- **`Intake.sol`** — per-`sagaId` USDC escrow. `deposit` (user) → `sweep` (operator,
  forward to bridge) **xor** `refund` (operator, pre-purchase). Enforces the RIP
  refund invariant on-chain: a sagaId is swept or refunded, once.

## Build (Foundry)

```bash
forge init --force
forge install OpenZeppelin/openzeppelin-contracts   # v5.x (Ownable(owner_) ctor)
echo '@openzeppelin/=lib/openzeppelin-contracts/' >> remappings.txt
forge build
```

## Operators

After deploy, the **orchestrator's Base MPC wallet** is set as operator:
`setOperator(orchestrator, true)` on both. Only it can `mint`/`escrow`/`sweep`/`refund`.
Owner = a multisig (key rotation, base URI, operator management).

## Escrow for SELL

The SELL saga locks a mirror by transferring it from the user to the treasury
(standard `safeTransferFrom` with the user's prior approval), and `giveBack`
returns it. A dedicated escrow holder can replace this if we want the lock to be
non-custodial; v1 uses the treasury as escrow for simplicity.

> Not yet compiled in CI — needs `forge` + OZ installed. The Solidity is written
> against OpenZeppelin v5. The TypeScript engine (saga + runner) is the
> source of truth for the money-safety invariant and is fully tested.
