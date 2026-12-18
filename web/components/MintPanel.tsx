"use client";

// FLETCHPALS mint widget for /mint. Two payment lanes — ETH and $FLETCHER — sharing one id run
// and one 2,222 cap. The $FLETCHER lane's two wallet writes (ERC-20 approve -> mint) follow the
// app's proven wagmi pattern from StakePanel.tsx / lib/useRipLive.ts: one-time infinite approve
// (skipped when the allowance already covers the cost), receipt wait, then a stale-node allowance
// re-poll before the follow-up write — a load-balanced RPC can revert the mint if it hasn't seen
// the approve yet. The ETH lane is a single write carrying msg.value.
//
// PRICES ARE READ LIVE, never hardcoded: the owner reprices on-chain whenever $FLETCHER moves
// against ETH. Whatever price this panel last displayed is what it passes as mintWithFletcher's
// ceiling, so a repricing mid-confirm reverts the transaction instead of quietly charging more
// against the standing max approval. Same story on the ETH lane, where a raised price simply
// makes msg.value short. Both cases surface as "the price just changed" and a fresh quote.
//
// All money math is bigint (qty * unitPrice) — no float ever touches it.

import { useCallback, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useAccount, useBalance, usePublicClient, useReadContract, useWriteContract } from "wagmi";
import { formatEther, formatUnits, parseEther, parseEventLogs } from "viem";
import { ROBINHOOD_CHAIN_ID } from "@/lib/chain";
import { PALS_MINTED_EVENT } from "@/lib/pals";
import {
  passAddr,
  FLETCHER_TOKEN,
  FLETCHER_DECIMALS,
  FALLBACK_ETH_PRICE,
  FALLBACK_FLETCHER_PRICE,
  PASS_MAX_SUPPLY,
  PASS_MAX_PER_TX,
  PASS_ERC20_ABI,
  PASS_ABI,
  type PayWith,
} from "@/lib/pass";

type Phase = "idle" | "approving" | "minting";

// The reveal cinematic ships only to sessions that actually mint — never in the initial bundle.
const MintRevealFX = dynamic(() => import("./MintRevealFX"), { ssr: false });

// For parsing the minted token ids straight out of the confirmed receipt.
const TRANSFER_ABI = [
  {
    type: "event",
    name: "Transfer",
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "tokenId", type: "uint256", indexed: true },
    ],
  },
] as const;

/** ETH kept aside for gas so a mint can't strand the wallet unable to pay for its own tx. */
const GAS_HEADROOM = parseEther("0.0008");

const fmtTok = (base: bigint): string =>
  Number(formatUnits(base, FLETCHER_DECIMALS)).toLocaleString("en-US", { maximumFractionDigits: 2 });

/** ETH needs precision (0.004), $FLETCHER needs thousands separators. */
const fmtEth = (wei: bigint): string => {
  const n = Number(formatEther(wei));
  return n.toLocaleString("en-US", { maximumFractionDigits: 5 });
};

export default function MintPanel() {
  const pass = passAddr();
  const { address, isConnected } = useAccount();
  const publicClient = usePublicClient({ chainId: ROBINHOOD_CHAIN_ID });
  const { writeContractAsync } = useWriteContract();

  // ---- on-chain truth: supply, BOTH live prices, and the wallet's two balances (poll ~15s) ----
  const reads = { chainId: ROBINHOOD_CHAIN_ID, query: { enabled: !!pass, refetchInterval: 15_000 } } as const;
  const { data: supplyRaw, refetch: refetchSupply } = useReadContract({ address: pass ?? undefined, abi: PASS_ABI, functionName: "totalSupply", ...reads });
  const { data: ethPriceRaw, refetch: refetchEthPrice } = useReadContract({ address: pass ?? undefined, abi: PASS_ABI, functionName: "ethPrice", ...reads });
  const { data: fletPriceRaw, refetch: refetchFletPrice } = useReadContract({ address: pass ?? undefined, abi: PASS_ABI, functionName: "fletcherPrice", ...reads });

  const { data: ethBal, refetch: refetchEthBal } = useBalance({
    address,
    chainId: ROBINHOOD_CHAIN_ID,
    query: { enabled: !!pass && !!address, refetchInterval: 15_000 },
  });
  const { data: tokBalRaw, refetch: refetchTokBal } = useReadContract({
    address: FLETCHER_TOKEN,
    abi: PASS_ERC20_ABI,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: ROBINHOOD_CHAIN_ID,
    query: { enabled: !!pass && !!address, refetchInterval: 15_000 },
  });

  const minted = typeof supplyRaw === "bigint" ? Number(supplyRaw) : null; // null = not loaded yet
  const ethPrice = typeof ethPriceRaw === "bigint" ? ethPriceRaw : null;
  const fletPrice = typeof fletPriceRaw === "bigint" ? fletPriceRaw : null;
  const remaining = minted !== null ? Math.max(0, PASS_MAX_SUPPLY - minted) : PASS_MAX_SUPPLY;
  const soldOut = minted !== null && minted >= PASS_MAX_SUPPLY;

  // ---- widget state ----
  const [payWith, setPayWith] = useState<PayWith>("eth");
  const [qty, setQty] = useState(1);
  const [phase, setPhase] = useState<Phase>("idle");
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [fxIds, setFxIds] = useState<number[] | null>(null); // non-null => the reveal cinematic is up
  const [fxTestArt, setFxTestArt] = useState<Map<number, import("@/lib/pals").MintedArt> | undefined>(undefined);

  // DEV-ONLY: /mint?fxtest=N previews the cinematic with N fake ids + fake art rows — no
  // wallet, no chain, no worker. Guarded so production builds strip it.
  useEffect(() => {
    if (process.env.NODE_ENV === "production") return;
    const n = Number(new URLSearchParams(window.location.search).get("fxtest") ?? "");
    if (!Number.isInteger(n) || n < 1) return;
    const ids = Array.from({ length: Math.min(n, 50) }, (_, i) => 1000 + i);
    const rar = [
      { rarity: "Common", tickets: 1 },
      { rarity: "Uncommon", tickets: 2 },
      { rarity: "Mythic", tickets: 3 },
    ];
    const types = ["Fire", "Water", "Shadow", "Cosmic", "Grass", "Ice", "Electric", "Earth", "Wind", "Clockwork"];
    const fake = new Map(
      ids.map((id, i) => [
        id,
        { image: `/mint/preview/p${String((i % 10) + 1).padStart(2, "0")}.jpg`, ...rar[i % 3], type: types[i % 10] },
      ]),
    );
    setFxTestArt(fake);
    setFxIds(ids);
  }, []);

  const maxQty = Math.max(1, Math.min(PASS_MAX_PER_TX, remaining));
  const boundedQty = Math.max(1, Math.min(qty, maxQty));

  // A price of 0 means the owner closed that lane — the contract's pause switch.
  const unitPrice = payWith === "eth" ? ethPrice : fletPrice;
  const laneClosed = unitPrice === 0n;
  const pricesLoading = ethPrice === null || fletPrice === null;
  const cost = useMemo(() => (unitPrice === null ? null : BigInt(boundedQty) * unitPrice), [unitPrice, boundedQty]);
  const balance = payWith === "eth" ? (ethBal?.value ?? 0n) : typeof tokBalRaw === "bigint" ? tokBalRaw : 0n;
  const insufficient = isConnected && cost !== null && balance < cost;

  const busy = phase !== "idle";
  const clear = () => {
    setErr(null);
    setNote(null);
  };
  const step = (d: number) => {
    clear();
    setQty((q) => Math.max(1, Math.min(q + d, maxQty)));
  };
  const pickLane = (l: PayWith) => {
    clear();
    setPayWith(l);
  };

  const refetchAll = () => {
    void refetchSupply();
    void refetchEthPrice();
    void refetchFletPrice();
    void refetchEthBal();
    void refetchTokBal();
  };

  const doMint = useCallback(async () => {
    if (!pass || !address || !publicClient || soldOut || unitPrice === null || cost === null || laneClosed) return;
    clear();
    try {
      if (balance < cost) throw new Error(`cost exceeds your ${payWith === "eth" ? "ETH" : "$FLETCHER"} balance`);
      // Gas sanity on BOTH lanes: an ETH mint must leave headroom for its own gas, and a
      // $FLETCHER mint still needs native ETH to pay for the approve + mint transactions.
      const native = ethBal?.value ?? 0n;
      if (payWith === "eth" && native < cost + GAS_HEADROOM) {
        throw new Error("that spends your whole ETH balance with nothing left for gas — lower the quantity a touch");
      }
      if (payWith === "fletcher" && native < GAS_HEADROOM) {
        throw new Error("you need a little ETH for gas (~0.001) to send the approve and mint transactions");
      }
      // Fresh supply read at submit time — the 15s poll can be a full sellout stale, and a doomed
      // mint still burns the user's gas.
      const fresh = (await publicClient.readContract({ address: pass, abi: PASS_ABI, functionName: "totalSupply" })) as bigint;
      const left = PASS_MAX_SUPPLY - Number(fresh);
      if (left <= 0) throw new Error("sold out — all 2,222 Pals are minted");
      if (boundedQty > left) throw new Error(`only ${left} Pal${left === 1 ? "" : "s"} left — lower the quantity`);

      setPhase("minting");
      let hash: `0x${string}`;

      if (payWith === "eth") {
        // One write. Overpayment would be refunded by the contract, but we send exactly the quote.
        hash = await writeContractAsync({
          address: pass,
          abi: PASS_ABI,
          functionName: "mintWithEth",
          args: [BigInt(boundedQty)],
          value: cost,
          chainId: ROBINHOOD_CHAIN_ID,
        });
      } else {
        // 1) One-time infinite approve (skipped when the allowance already covers the cost), with
        // the stale-node re-poll before the mint.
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
          const approveReceipt = await publicClient.waitForTransactionReceipt({ hash: approveHash });
          if (approveReceipt.status !== "success") throw new Error("the approve transaction reverted on-chain — nothing was spent; try again");
          let approved = false;
          for (let i = 0; i < 15; i++) {
            if ((await readAllowance()) >= cost) { approved = true; break; }
            await new Promise((r) => setTimeout(r, 1500));
          }
          // Never fall through to a mint that is guaranteed to revert on allowance.
          if (!approved) throw new Error("the approval hasn't propagated to the RPC yet — wait a few seconds and press mint again (no need to re-approve)");
        }
        // 2) The ceiling is the price THIS PANEL SHOWED. If the owner repriced upward in the
        // meantime the contract reverts rather than charging the new price against the max
        // approval — the whole reason mintWithFletcher takes a second argument.
        setPhase("minting");
        hash = await writeContractAsync({
          address: pass,
          abi: PASS_ABI,
          functionName: "mintWithFletcher",
          args: [BigInt(boundedQty), unitPrice],
          chainId: ROBINHOOD_CHAIN_ID,
        });
      }

      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      // A mined-but-reverted mint (sellout race, repricing) must NEVER celebrate: viem resolves
      // reverted receipts without throwing, so check status explicitly.
      if (receipt.status !== "success") {
        refetchAll();
        throw new Error("the mint transaction reverted on-chain — you were not charged for any Pal. Check the supply and price above and try again.");
      }
      // The receipt is the truth: the minted ids come from its Transfer logs, not from math.
      const mintedIds = parseEventLogs({ abi: TRANSFER_ABI, logs: receipt.logs, eventName: "Transfer" })
        .filter((l) => l.address.toLowerCase() === pass.toLowerCase() && l.args.to.toLowerCase() === address.toLowerCase())
        .map((l) => Number(l.args.tokenId))
        .sort((a, b) => a - b);
      setNote(
        `Minted ${boundedQty} Pal${boundedQty === 1 ? "" : "s"}! Each one is a ticket in every hourly giveaway from the next snapshot on.`,
      );
      if (mintedIds.length > 0) setFxIds(mintedIds); // the cinematic plays over the page
      // Tell the inventory shelf now rather than letting it find out on its own 30s tick.
      window.dispatchEvent(new Event(PALS_MINTED_EVENT));
      refetchAll();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/user rejected|user denied|rejected the request/i.test(msg)) {
        setErr("Transaction rejected in your wallet.");
      } else if (/price moved|underpaid/i.test(msg)) {
        // Both lanes' repricing guards land here. Pull the new numbers so the quote on screen is
        // the one the next attempt will actually pay.
        refetchAll();
        setErr("The mint price just changed — the quote above has been refreshed. Check it and try again.");
      } else if (/mint closed/i.test(msg)) {
        refetchAll();
        setErr("This payment option was just closed. Try the other one.");
      } else if (/sold out/i.test(msg)) {
        // Covers both our fresh-read guard and the contract's own revert reason racing past it.
        refetchAll();
        setErr("Sold out — all 2,222 Pals are minted.");
      } else {
        setErr(msg);
      }
    } finally {
      setPhase("idle");
    }
  }, [pass, address, publicClient, soldOut, balance, ethBal, cost, unitPrice, laneClosed, payWith, boundedQty, writeContractAsync]);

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
          The FLETCHPALS contract deploys shortly. You&apos;ll mint right here with{" "}
          <b className="fp-green">{FALLBACK_ETH_PRICE} ETH</b> or{" "}
          <b className="fp-green">{FALLBACK_FLETCHER_PRICE.toLocaleString("en-US")} $FLETCHER</b> — no allowlist, no
          per-wallet cap, first come first minted. Every Pal hides a rarity — Common, Uncommon or Mythic, worth 1–3
          giveaway tickets — and its art reveals the instant you mint it.
        </p>
        <button className="sc-btn sc-btn-primary fp-mintbtn" disabled>
          Minting opens soon
        </button>
        {/* the dev-only ?fxtest hook works pre-deploy too — the cinematic has no chain dependency */}
        {fxIds && <MintRevealFX ids={fxIds} testArt={fxTestArt} onClose={() => setFxIds(null)} />}
      </div>
    );
  }

  const pct = minted !== null ? Math.min(100, (minted / PASS_MAX_SUPPLY) * 100) : 0;
  const priceLabel = (lane: PayWith): string => {
    const p = lane === "eth" ? ethPrice : fletPrice;
    if (p === null) return "…";
    if (p === 0n) return "closed";
    return lane === "eth" ? `${fmtEth(p)} ETH` : `${fmtTok(p)} $FLETCHER`;
  };
  const costLabel = cost === null ? "…" : payWith === "eth" ? `${fmtEth(cost)} ETH` : `${fmtTok(cost)} $FLETCHER`;

  return (
    <div className="fp-panel">
      <div className="fp-panel-title">Mint</div>

      {/* ---- live supply ---- */}
      <div className="fp-supply">
        <span className="mono fp-supply-n">
          {minted !== null ? minted.toLocaleString("en-US") : "—"}{" "}
          <span className="fp-cap">/ {PASS_MAX_SUPPLY.toLocaleString("en-US")}</span>
        </span>
        <span className="fp-supply-k">{minted === null ? "syncing…" : soldOut ? "sold out" : `${remaining.toLocaleString("en-US")} left`}</span>
      </div>
      <div className="fp-bar" role="progressbar" aria-valuenow={minted ?? 0} aria-valuemin={0} aria-valuemax={PASS_MAX_SUPPLY}>
        <div className="fp-bar-fill" style={{ width: `${pct}%` }} />
      </div>

      {/* ---- pay with: two lanes, live prices ---- */}
      <div className="fp-lanes" role="group" aria-label="Payment currency">
        <button
          type="button"
          className={`fp-lane${payWith === "eth" ? " fp-lane-on" : ""}`}
          disabled={busy || ethPrice === 0n}
          onClick={() => pickLane("eth")}
          aria-pressed={payWith === "eth"}
        >
          <span className="fp-lane-k">Pay in ETH</span>
          <span className="mono fp-lane-p">{priceLabel("eth")}</span>
        </button>
        <button
          type="button"
          className={`fp-lane${payWith === "fletcher" ? " fp-lane-on" : ""}`}
          disabled={busy || fletPrice === 0n}
          onClick={() => pickLane("fletcher")}
          aria-pressed={payWith === "fletcher"}
        >
          <span className="fp-lane-k">
            Pay in $FLETCHER {fletPrice !== 0n && <b className="fp-lane-tag">CHEAPER</b>}
          </span>
          <span className="mono fp-lane-p">{priceLabel("fletcher")}</span>
        </button>
      </div>

      {!isConnected ? (
        <p className="fp-dim">Connect your wallet to mint.</p>
      ) : laneClosed ? (
        // setPrices(0,0) is the contract's whole-mint pause — don't point at another closed door.
        ethPrice === 0n && fletPrice === 0n ? (
          <p className="fp-dim">Minting is paused right now. Follow the announcements — it reopens the same way it closed.</p>
        ) : (
          <p className="fp-dim">
            This payment option is closed right now — switch to {payWith === "eth" ? "$FLETCHER" : "ETH"} above.
          </p>
        )
      ) : (
        <>
          {/* ---- quantity stepper ---- */}
          <div className="fp-steprow">
            <button className="fp-stepbtn" disabled={busy || soldOut || boundedQty <= 1} onClick={() => step(-1)} aria-label="One fewer Pal">
              −
            </button>
            <div className="fp-qty mono" aria-live="polite">
              {boundedQty}
            </div>
            <button className="fp-stepbtn" disabled={busy || soldOut || boundedQty >= maxQty} onClick={() => step(1)} aria-label="One more Pal">
              +
            </button>
            <button
              className="fp-stepmax"
              disabled={busy || soldOut || boundedQty >= maxQty}
              onClick={() => {
                clear();
                setQty(maxQty);
              }}
            >
              MAX
            </button>
          </div>
          <p className="fp-fine">
            Up to {PASS_MAX_PER_TX} per transaction — no wallet cap. Your Pal&apos;s art and rarity (1–3 giveaway
            tickets) reveal the instant you mint; the odds were committed before mint with a public hash and the
            full mapping is published, so anyone can check it.
          </p>

          {/* ---- cost readout ---- */}
          <div className="fp-kv">
            <span>
              Cost ({boundedQty} × {priceLabel(payWith)})
            </span>
            <b className="mono fp-green">{costLabel}</b>
          </div>
          <div className="fp-kv">
            <span>Wallet balance</span>
            <b className="mono">{payWith === "eth" ? `${fmtEth(balance)} ETH` : `${fmtTok(balance)} $FLETCHER`}</b>
          </div>

          <button
            className="sc-btn sc-btn-primary fp-mintbtn"
            disabled={busy || soldOut || insufficient || minted === null || pricesLoading}
            onClick={() => void doMint()}
          >
            {phase === "approving"
              ? "Approving in your wallet…"
              : phase === "minting"
                ? "Minting…"
                : minted === null || pricesLoading
                  ? "Syncing…"
                  : soldOut
                    ? "Sold out"
                    : insufficient
                      ? `Not enough ${payWith === "eth" ? "ETH" : "$FLETCHER"}`
                      : `Mint ${boundedQty} Pal${boundedQty === 1 ? "" : "s"}`}
          </button>

          {err && <div className="fp-err">{err}</div>}
          {note && (
            <div className="fp-note">
              {note}{" "}
              <Link href="/inventory" className="fp-invlink">
                View in Inventory →
              </Link>
            </div>
          )}
        </>
      )}

      {fxIds && <MintRevealFX ids={fxIds} testArt={fxTestArt} onClose={() => setFxIds(null)} />}
    </div>
  );
}
