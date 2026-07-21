"use client";

// Shared types + chain constants for the STAKE page (stake $FLETCHER, win a $100 slab daily).
// The worker's GET /stake-raffle is the source of truth for tickets (snapshot-priced at stake
// time — NOT derivable client-side), the draw schedule and the round history; the FletcherStake
// contract is the source of truth for the staked balance and the 7-day lock (block.timestamp).

/** FletcherStake on Robinhood Chain. Unset -> the page shows "staking goes live soon". */
export function stakeAddr(): `0x${string}` | null {
  const a = process.env.NEXT_PUBLIC_STAKE_ADDR;
  return a && /^0x[0-9a-fA-F]{40}$/.test(a) ? (a as `0x${string}`) : null;
}

/** $FLETCHER ERC-20 — the stake token. The worker reports it on /stake-raffle (`token`);
 *  NEXT_PUBLIC_FLETCHER_TOKEN is the env fallback so the widget still works if the worker
 *  is mid-deploy. */
export function fletcherTokenAddr(fromWorker?: string): `0x${string}` | null {
  for (const a of [fromWorker, process.env.NEXT_PUBLIC_FLETCHER_TOKEN]) {
    if (a && /^0x[0-9a-fA-F]{40}$/.test(a)) return a as `0x${string}`;
  }
  return null;
}

// The FIXED FletcherStake interface — do not deviate (locks use block.timestamp only).
export const STAKE_ABI = [
  { type: "function", name: "stake", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "unstake", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "stakedOf", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "lockedUntil", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "totalStaked", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

export const STAKE_ERC20_ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

// Raffle rules (the worker's response can override; these are the launch defaults).
export const TICKET_USD = 100; // every $100 of stake-time USD value = 1 ticket
export const MAX_TICKETS = 25; // hard cap per wallet
export const MIN_LOCK_DAYS = 7; // minimum lock from the MOST RECENT stake (top-ups re-lock)

/** Fairness proof the worker records with a draw (same family as the flywheel giveaway's).
 *  All fields optional — render what's present, never invent. */
export type StakeDrawProof = {
  round?: number;
  blockNumber?: number;
  blockHash?: string;
  snapshotHash?: string;
  totalTickets?: number;
  eligible?: number; // staker count in the snapshot
  entrants?: number; // the worker's name for the same staker count
  winnerIndex?: number;
  winningTicket?: number; // the worker records winningTicket (ticket-weighted draw)
};

export type StakeRound = {
  round?: number;
  at: number; // epoch ms of the draw
  winner: string;
  handle?: string; // X @handle when linked (and not hidden)
  tickets?: number; // the winner's tickets in that draw
  totalTickets?: number;
  card?: { name?: string; image?: string; insuredUsd?: number };
  txHash?: string; // mirror-mint / delivery tx on Robinhood Chain
  state?: string;
  proof?: StakeDrawProof;
};

export type StakePosition = {
  staked?: string; // token base units, stringified (JSON-safe)
  usdBasis?: number; // snapshot-priced USD value recorded when each stake landed
  tickets?: number; // floor(usdBasis / 100) capped at 25 — the worker's number is canonical
  lockedUntil?: number; // epoch seconds or ms (normalize with tsMs)
};

export type StakeRaffleView = {
  found?: boolean;
  token?: string; // $FLETCHER ERC-20 address
  priceUsd?: number; // live $FLETCHER price the worker reports
  nextDrawAt?: number; // epoch ms of tonight's draw
  totalTickets?: number; // tickets across all stakers in the next draw
  stakerCount?: number;
  ticketUsd?: number;
  maxTickets?: number;
  minLockDays?: number;
  position?: StakePosition; // present when ?wallet= was passed and has a stake
  rounds?: StakeRound[]; // most recent first
};

/** Best-effort fetch of the raffle view — null keeps the page calm when the worker is deploying. */
export async function fetchStakeRaffle(workerUrl: string, wallet?: string): Promise<StakeRaffleView | null> {
  try {
    const q = wallet ? `?wallet=${encodeURIComponent(wallet)}` : "";
    const r = await fetch(`${workerUrl}/stake-raffle${q}`, { cache: "no-store" });
    if (!r.ok) return null;
    return (await r.json()) as StakeRaffleView;
  } catch {
    return null;
  }
}

/** Normalize a timestamp that may be epoch seconds (chain) or ms (worker) to ms. */
export function tsMs(t?: number): number | undefined {
  if (!t || !Number.isFinite(t)) return undefined;
  return t < 1e12 ? t * 1000 : t;
}

/** "2d 13h 04m" for long spans (the 7-day lock), "hh:mm:ss" under a day (the draw). */
export function fmtCountdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${String(m).padStart(2, "0")}m`;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

export const EXPLORER_TX = "https://robinhoodchain.blockscout.com/tx/";
export const EXPLORER_BLOCK = "https://robinhoodchain.blockscout.com/block/";
