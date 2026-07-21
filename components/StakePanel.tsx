"use client";

// POSITION CARD + STAKE WIDGET for /stake. The two wallet writes (ERC-20 approve -> stake,
// and unstake) follow the app's proven wagmi pattern from lib/useRipLive.ts: one-time infinite
// approve, receipt wait, then a stale-node allowance re-poll before the follow-up write. The
// 7-day lock is block.timestamp on the contract — the countdown here is display only.

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount, usePublicClient, useReadContract, useWriteContract } from "wagmi";
import { formatUnits, parseUnits } from "viem";
import { ROBINHOOD_CHAIN_ID } from "@/lib/chain";
import { usd } from "@/lib/engine";
import {
  stakeAddr,
  fletcherTokenAddr,
  STAKE_ABI,
  STAKE_ERC20_ABI,
  TICKET_USD,
  MAX_TICKETS,
  MIN_LOCK_DAYS,
  fmtCountdown,
  type StakeRaffleView,
} from "./StakeData";

type Phase = "idle" | "approving" | "staking" | "unstaking";

const fmtTok = (base: bigint, decimals: number): string =>
  Number(formatUnits(base, decimals)).toLocaleString("en-US", { maximumFractionDigits: 2 });

export default function StakePanel({
  raffle,
  onChanged,
}: {
  raffle: StakeRaffleView | null;
  /** Fired after a confirmed stake/unstake so the page re-pulls /stake-raffle. */
  onChanged: () => void;
}) {
  const stake = stakeAddr();
  const token = fletcherTokenAddr(raffle?.token);
  const { address, isConnected } = useAccount();
  const publicClient = usePublicClient({ chainId: ROBINHOOD_CHAIN_ID });
  const { writeContractAsync } = useWriteContract();

  const ticketUsd = raffle?.ticketUsd ?? TICKET_USD;
  const maxTickets = raffle?.maxTickets ?? MAX_TICKETS;
  const lockDays = raffle?.minLockDays ?? MIN_LOCK_DAYS;

  // ---- on-chain truth: staked balance + lock (block.timestamp seconds) ----
  const reads = { chainId: ROBINHOOD_CHAIN_ID, query: { enabled: !!stake && !!address, refetchInterval: 15_000 } } as const;
  const { data: stakedRaw, refetch: refetchStaked } = useReadContract({
    address: stake ?? undefined, abi: STAKE_ABI, functionName: "stakedOf", args: address ? [address] : undefined, ...reads,
  });
  const { data: lockedRaw, refetch: refetchLocked } = useReadContract({
    address: stake ?? undefined, abi: STAKE_ABI, functionName: "lockedUntil", args: address ? [address] : undefined, ...reads,
  });
  const { data: balRaw, refetch: refetchBal } = useReadContract({
    address: token ?? undefined, abi: STAKE_ERC20_ABI, functionName: "balanceOf", args: address ? [address] : undefined,
    chainId: ROBINHOOD_CHAIN_ID, query: { enabled: !!token && !!address, refetchInterval: 15_000 },
  });
  const { data: decRaw } = useReadContract({
    address: token ?? undefined, abi: STAKE_ERC20_ABI, functionName: "decimals",
    chainId: ROBINHOOD_CHAIN_ID, query: { enabled: !!token },
  });

  const decimals = typeof decRaw === "number" ? decRaw : 18;
  const staked = typeof stakedRaw === "bigint" ? stakedRaw : 0n;
  const balance = typeof balRaw === "bigint" ? balRaw : 0n;
  const lockedUntilMs = typeof lockedRaw === "bigint" ? Number(lockedRaw) * 1000 : undefined;

  // 1s ticker so the lock countdown moves.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const locked = !!lockedUntilMs && lockedUntilMs > now && staked > 0n;
  const unlockDate = lockedUntilMs ? new Date(lockedUntilMs).toLocaleString() : null;

  const pos = raffle?.position;
  const tickets = pos?.tickets ?? 0;
  const usdBasis = pos?.usdBasis;

  // ---- stake widget state ----
  const [amount, setAmount] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const amountBase = useMemo(() => {
    try {
      const clean = amount.trim();
      if (!clean || !/^\d*\.?\d*$/.test(clean)) return null;
      const v = parseUnits(clean as `${number}`, decimals);
      return v > 0n ? v : null;
    } catch {
      return null;
    }
  }, [amount, decimals]);

  // Live preview — the SAME math the worker applies to the whole position: new tickets =
  // min(cap, floor((existing basis + this stake's usd) / $100)) minus current tickets. Flooring
  // only the delta would deny e.g. the ticket a $60 top-up mints on a $50 basis.
  // The worker's snapshot price at LANDING time is canonical — this is an estimate.
  const priceUsd = raffle?.priceUsd;
  const previewUsd = amountBase && priceUsd ? Number(formatUnits(amountBase, decimals)) * priceUsd : null;
  const previewTickets =
    previewUsd !== null
      ? Math.max(0, Math.min(maxTickets, Math.floor(((usdBasis ?? 0) + previewUsd) / ticketUsd)) - tickets)
      : null;

  const busy = phase !== "idle";

  const doStake = useCallback(async () => {
    if (!stake || !token || !address || !publicClient || !amountBase) return;
    setErr(null);
    setNote(null);
    try {
      if (amountBase > balance) throw new Error("amount exceeds your $FLETCHER balance");
      // 1) One-time infinite approve (skipped when the allowance already covers it), with the
      // stale-node re-poll — a load-balanced RPC can revert the stake if it hasn't seen the approve.
      setPhase("approving");
      const readAllowance = async () =>
        (await publicClient.readContract({
          address: token,
          abi: STAKE_ERC20_ABI,
          functionName: "allowance",
          args: [address, stake],
        })) as bigint;
      if ((await readAllowance()) < amountBase) {
        const approveHash = await writeContractAsync({
          address: token,
          abi: STAKE_ERC20_ABI,
          functionName: "approve",
          args: [stake, (1n << 256n) - 1n],
          chainId: ROBINHOOD_CHAIN_ID,
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        for (let i = 0; i < 15 && (await readAllowance()) < amountBase; i++) {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
      // 2) stake(amount) — transfers the tokens in and re-locks the WHOLE position for 7 days.
      setPhase("staking");
      const hash = await writeContractAsync({
        address: stake,
        abi: STAKE_ABI,
        functionName: "stake",
        args: [amountBase],
        chainId: ROBINHOOD_CHAIN_ID,
      });
      await publicClient.waitForTransactionReceipt({ hash });
      setAmount("");
      setNote(`Staked. Your position is locked for ${lockDays} days; tickets update once the worker snapshots the price.`);
      void refetchStaked();
      void refetchLocked();
      void refetchBal();
      onChanged();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setErr(/user rejected|user denied|rejected the request/i.test(msg) ? "Transaction rejected in your wallet." : msg);
    } finally {
      setPhase("idle");
    }
  }, [stake, token, address, publicClient, amountBase, balance, lockDays, writeContractAsync, refetchStaked, refetchLocked, refetchBal, onChanged]);

  const doUnstake = useCallback(async () => {
    if (!stake || !address || !publicClient || staked <= 0n || locked) return;
    setErr(null);
    setNote(null);
    try {
      setPhase("unstaking");
      const hash = await writeContractAsync({
        address: stake,
        abi: STAKE_ABI,
        functionName: "unstake",
        args: [staked],
        chainId: ROBINHOOD_CHAIN_ID,
      });
      await publicClient.waitForTransactionReceipt({ hash });
      setNote("Unstaked — your $FLETCHER is back in your wallet. You're out of the daily draw until you stake again.");
      void refetchStaked();
      void refetchLocked();
      void refetchBal();
      onChanged();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setErr(/user rejected|user denied|rejected the request/i.test(msg) ? "Transaction rejected in your wallet." : msg);
    } finally {
      setPhase("idle");
    }
  }, [stake, address, publicClient, staked, locked, writeContractAsync, refetchStaked, refetchLocked, refetchBal, onChanged]);

  // ---- "goes live soon" state: no contract deployed yet ----
  if (!stake) {
    return (
      <div className="stk-panel">
        <div className="stk-panel-title">Your stake</div>
        <p className="stk-dim">
          Staking goes live soon. When the FletcherStake contract is deployed, you&apos;ll stake
          $FLETCHER here and enter the daily $100-slab draw.
        </p>
      </div>
    );
  }

  return (
    <>
      {/* ---- POSITION CARD ---- */}
      <div className="stk-panel">
        <div className="stk-panel-title">Your stake</div>
        {!isConnected ? (
          <p className="stk-dim">Connect your wallet to see your position and stake $FLETCHER.</p>
        ) : (
          <>
            <div className="stk-statgrid">
              <div className="stk-stat">
                <div className="v mono">{fmtTok(staked, decimals)}</div>
                <div className="k">$FLETCHER staked{usdBasis !== undefined ? ` · ${usd(usdBasis, 2)} basis` : ""}</div>
              </div>
              <div className="stk-stat">
                <div className="v mono">
                  {tickets} <span className="stk-cap">/ {maxTickets}</span>
                </div>
                <div className="k">Tickets in the daily draw</div>
              </div>
              <div className="stk-stat">
                <div className="v mono">{staked <= 0n ? "—" : locked ? fmtCountdown(lockedUntilMs! - now) : "Unlocked"}</div>
                <div className="k">{locked ? `Locked until ${unlockDate}` : `${lockDays}-day minimum lock`}</div>
              </div>
            </div>
            <button
              className="stk-btn is-ghost"
              disabled={busy || staked <= 0n || locked}
              onClick={() => void doUnstake()}
              title={locked && unlockDate ? `Locked — unstake opens ${unlockDate}` : undefined}
            >
              {phase === "unstaking"
                ? "Unstaking…"
                : staked <= 0n
                  ? "Nothing staked"
                  : locked
                    ? `Unstake (unlocks ${unlockDate})`
                    : "Unstake all"}
            </button>
            {staked > 0n && (
              <p className="stk-fine">
                Your position stays staked — and in every daily draw — until you unstake.
              </p>
            )}
          </>
        )}
      </div>

      {/* ---- STAKE WIDGET ---- */}
      <div className="stk-panel">
        <div className="stk-panel-title">Stake $FLETCHER</div>
        {!isConnected ? (
          <p className="stk-dim">Connect your wallet to stake.</p>
        ) : !token ? (
          <p className="stk-dim">Token address unavailable right now — try again in a minute.</p>
        ) : (
          <>
            <div className="stk-inputrow">
              <input
                className="stk-input mono"
                inputMode="decimal"
                placeholder="0.0"
                value={amount}
                disabled={busy}
                onChange={(e) => setAmount(e.target.value)}
                aria-label="Amount of $FLETCHER to stake"
              />
              <button
                className="stk-max"
                disabled={busy || balance <= 0n}
                onClick={() => setAmount(formatUnits(balance, decimals))}
              >
                MAX
              </button>
            </div>
            <div className="stk-kv">
              <span>Wallet balance</span>
              <b className="mono">{fmtTok(balance, decimals)} $FLETCHER</b>
            </div>
            <div className="stk-kv">
              <span>Estimated value</span>
              <b className="mono">{previewUsd !== null ? usd(previewUsd, 2) : "—"}</b>
            </div>
            <div className="stk-kv">
              <span>New tickets</span>
              <b className="mono stk-green">
                {previewTickets !== null ? `= ${previewTickets} ticket${previewTickets === 1 ? "" : "s"}` : "—"}
              </b>
            </div>
            {priceUsd === undefined && (
              <p className="stk-fine">Live price unavailable — tickets are computed from the price when your stake lands.</p>
            )}
            {tickets >= maxTickets && (
              <p className="stk-fine">You&apos;re at the {maxTickets}-ticket cap — extra stake earns no additional tickets.</p>
            )}
            <div className="stk-warn">
              Topping up re-locks your ENTIRE staked position for {lockDays} days from this stake.
            </div>
            <button className="stk-btn" disabled={busy || !amountBase || amountBase > balance} onClick={() => void doStake()}>
              {phase === "approving" ? "Approving in your wallet…" : phase === "staking" ? "Staking…" : "Approve and stake"}
            </button>
            {err && <div className="stk-err">{err}</div>}
            {note && <div className="stk-note">{note}</div>}
          </>
        )}
      </div>
    </>
  );
}
