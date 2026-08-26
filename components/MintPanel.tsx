"use client";

// FLETCHER PASS mint widget for /mint. The two wallet writes (ERC-20 approve -> mint)
// follow the app's proven wagmi pattern from StakePanel.tsx / lib/useRipLive.ts: one-time
// infinite approve (skipped when the allowance already covers the cost), receipt wait,
// then a stale-node allowance re-poll before the follow-up write — a load-balanced RPC
// can revert the mint if it hasn't seen the approve yet.
//
// On-chain truth polled every ~15s: totalSupply (the 2,222 progress bar) and the wallet's
// $FLETCHER balance. Cost math is all bigint (qty * PASS_PRICE) — no float ever touches it.

import { useCallback, useMemo, useState } from "react";
import { useAccount, usePublicClient, useReadContract, useWriteContract } from "wagmi";
import { formatUnits } from "viem";
import { ROBINHOOD_CHAIN_ID } from "@/lib/chain";
import {
  passAddr,
  FLETCHER_TOKEN,
  FLETCHER_DECIMALS,
  PASS_PRICE,
  PASS_PRICE_TOKENS,
  PASS_MAX_SUPPLY,
  PASS_MAX_PER_TX,
  PASS_ERC20_ABI,
  PASS_ABI,
} from "@/lib/pass";

type Phase = "idle" | "approving" | "minting";

const fmtTok = (base: bigint): string =>
  Number(formatUnits(base, FLETCHER_DECIMALS)).toLocaleString("en-US", { maximumFractionDigits: 2 });

export default function MintPanel() {
  const pass = passAddr();
  const { address, isConnected } = useAccount();
  const publicClient = usePublicClient({ chainId: ROBINHOOD_CHAIN_ID });
  const { writeContractAsync } = useWriteContract();

  // ---- on-chain truth: live supply + wallet $FLETCHER balance (poll ~15s) ----
  const { data: supplyRaw, refetch: refetchSupply } = useReadContract({
    address: pass ?? undefined,
    abi: PASS_ABI,
    functionName: "totalSupply",
    chainId: ROBINHOOD_CHAIN_ID,
    query: { enabled: !!pass, refetchInterval: 15_000 },
  });
  const { data: balRaw, refetch: refetchBal } = useReadContract({
    address: FLETCHER_TOKEN,
    abi: PASS_ERC20_ABI,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: ROBINHOOD_CHAIN_ID,
    query: { enabled: !!pass && !!address, refetchInterval: 15_000 },
  });

  const minted = typeof supplyRaw === "bigint" ? Number(supplyRaw) : null; // null = not loaded yet
  const balance = typeof balRaw === "bigint" ? balRaw : 0n;
  const remaining = minted !== null ? Math.max(0, PASS_MAX_SUPPLY - minted) : PASS_MAX_SUPPLY;
  const soldOut = minted !== null && minted >= PASS_MAX_SUPPLY;

  // ---- widget state ----
  const [qty, setQty] = useState(1);
  const [phase, setPhase] = useState<Phase>("idle");
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const maxQty = Math.max(1, Math.min(PASS_MAX_PER_TX, remaining));
  const boundedQty = Math.max(1, Math.min(qty, maxQty));
  const cost = useMemo(() => BigInt(boundedQty) * PASS_PRICE, [boundedQty]);
  const insufficient = isConnected && balance < cost;

  const busy = phase !== "idle";
  const step = (d: number) => {
    setNote(null);
    setQty((q) => Math.max(1, Math.min(q + d, maxQty)));
  };

  const doMint = useCallback(async () => {
    if (!pass || !address || !publicClient || soldOut) return;
    setErr(null);
    setNote(null);
    try {
      if (balance < cost) throw new Error("cost exceeds your $FLETCHER balance");
      // Fresh supply read at submit time — the 15s poll can be a full sellout stale, and a
      // doomed mint still burns the user's gas.
      const fresh = (await publicClient.readContract({
        address: pass,
        abi: PASS_ABI,
        functionName: "totalSupply",
      })) as bigint;
      const left = PASS_MAX_SUPPLY - Number(fresh);
      if (left <= 0) throw new Error("sold out — all 2,222 Passes are minted");
      if (boundedQty > left) throw new Error(`only ${left} Pass${left === 1 ? "" : "es"} left — lower the quantity`);
      // 1) One-time infinite approve (skipped when the allowance already covers the cost),
      // with the stale-node re-poll before the mint.
      setPhase("approving");
      const readAllowance = async () =>
        (await publicClient.readContract({
          address: FLETCHER_TOKEN,
          abi: PASS_ERC20_ABI,
          functionName: "allowance",
          args: [address, pass],
        })) as bigint;
      if ((await readAllowance()) < cost) {
        const approveHash = await writeContractAsync({
          address: FLETCHER_TOKEN,
          abi: PASS_ERC20_ABI,
          functionName: "approve",
          args: [pass, (1n << 256n) - 1n],
          chainId: ROBINHOOD_CHAIN_ID,
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        for (let i = 0; i < 15 && (await readAllowance()) < cost; i++) {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
      // 2) mint(qty) — the contract pulls qty * 45,000 $FLETCHER and mints sequential ids.
      setPhase("minting");
      const hash = await writeContractAsync({
        address: pass,
        abi: PASS_ABI,
        functionName: "mint",
        args: [BigInt(boundedQty)],
        chainId: ROBINHOOD_CHAIN_ID,
      });
      await publicClient.waitForTransactionReceipt({ hash });
      setNote(
        `Minted ${boundedQty} Fletcher Pass${boundedQty === 1 ? "" : "es"}! Each one is a ticket in every hourly giveaway from the next snapshot on.`
      );
      void refetchSupply();
      void refetchBal();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setErr(/user rejected|user denied|rejected the request/i.test(msg) ? "Transaction rejected in your wallet." : msg);
    } finally {
      setPhase("idle");
    }
  }, [pass, address, publicClient, soldOut, balance, cost, boundedQty, writeContractAsync, refetchSupply, refetchBal]);

  // ---- "minting soon" state: no contract deployed yet ----
  if (!pass) {
    return (
      <div className="fp-panel">
        <div className="fp-panel-title">
          <span className="fp-pulse" />
          Mint opens soon
        </div>
        <div className="fp-supply">
          <span className="mono fp-supply-n">
            0 <span className="fp-cap">/ {PASS_MAX_SUPPLY.toLocaleString("en-US")}</span>
          </span>
          <span className="fp-supply-k">minted</span>
        </div>
        <div className="fp-bar" role="progressbar" aria-valuenow={0} aria-valuemin={0} aria-valuemax={PASS_MAX_SUPPLY}>
          <div className="fp-bar-fill" style={{ width: "0%" }} />
        </div>
        <p className="fp-dim">
          The Fletcher Pass contract deploys shortly. You&apos;ll mint right here with $FLETCHER —
          no allowlist, no per-wallet cap, first come first minted. Every Pass hides a rarity —
          Common, Uncommon, or Mythic, worth 1–3 giveaway tickets — revealed once all 2,222 are
          gone.
        </p>
        <button className="sc-btn sc-btn-primary fp-mintbtn" disabled>
          Minting opens soon
        </button>
      </div>
    );
  }

  const pct = minted !== null ? Math.min(100, (minted / PASS_MAX_SUPPLY) * 100) : 0;

  return (
    <div className="fp-panel">
      <div className="fp-panel-title">Mint</div>

      {/* ---- live supply ---- */}
      <div className="fp-supply">
        <span className="mono fp-supply-n">
          {minted !== null ? minted.toLocaleString("en-US") : "—"} <span className="fp-cap">/ {PASS_MAX_SUPPLY.toLocaleString("en-US")}</span>
        </span>
        <span className="fp-supply-k">{minted === null ? "syncing…" : soldOut ? "sold out" : `${remaining.toLocaleString("en-US")} left`}</span>
      </div>
      <div className="fp-bar" role="progressbar" aria-valuenow={minted ?? 0} aria-valuemin={0} aria-valuemax={PASS_MAX_SUPPLY}>
        <div className="fp-bar-fill" style={{ width: `${pct}%` }} />
      </div>

      {!isConnected ? (
        <p className="fp-dim">Connect your wallet to mint with $FLETCHER.</p>
      ) : (
        <>
          {/* ---- quantity stepper ---- */}
          <div className="fp-steprow">
            <button className="fp-stepbtn" disabled={busy || soldOut || boundedQty <= 1} onClick={() => step(-1)} aria-label="One fewer Pass">
              −
            </button>
            <div className="fp-qty mono" aria-live="polite">
              {boundedQty}
            </div>
            <button className="fp-stepbtn" disabled={busy || soldOut || boundedQty >= maxQty} onClick={() => step(1)} aria-label="One more Pass">
              +
            </button>
            <button
              className="fp-stepmax"
              disabled={busy || soldOut || boundedQty >= maxQty}
              onClick={() => {
                setNote(null);
                setQty(maxQty);
              }}
            >
              MAX
            </button>
          </div>
          <p className="fp-fine">
            Up to {PASS_MAX_PER_TX} per transaction — no wallet cap. Rarity (1–3 giveaway
            tickets) is revealed at sellout; the odds were committed before mint.
          </p>

          {/* ---- cost readout ---- */}
          <div className="fp-kv">
            <span>Cost ({boundedQty} × {PASS_PRICE_TOKENS.toLocaleString("en-US")})</span>
            <b className="mono fp-green">{(boundedQty * PASS_PRICE_TOKENS).toLocaleString("en-US")} $FLETCHER</b>
          </div>
          <div className="fp-kv">
            <span>Wallet balance</span>
            <b className="mono">{fmtTok(balance)} $FLETCHER</b>
          </div>

          <button
            className="sc-btn sc-btn-primary fp-mintbtn"
            disabled={busy || soldOut || insufficient || minted === null}
            onClick={() => void doMint()}
          >
            {phase === "approving"
              ? "Approving in your wallet…"
              : phase === "minting"
                ? "Minting…"
                : minted === null
                  ? "Syncing supply…"
                  : soldOut
                    ? "Sold out"
                    : insufficient
                      ? "Not enough $FLETCHER"
                      : `Mint ${boundedQty} Pass${boundedQty === 1 ? "" : "es"}`}
          </button>

          {err && <div className="fp-err">{err}</div>}
          {note && <div className="fp-note">{note}</div>}
        </>
      )}
    </div>
  );
}
