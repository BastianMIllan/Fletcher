"use client";

import { useEffect, useState } from "react";
import type { Card } from "@/lib/types";
import { useScalpers } from "./providers";
import { ripLiveConfig, fetchSellQuote } from "@/lib/rip-live";
import { usd } from "@/lib/engine";
import { useAccount, usePublicClient, useWalletClient } from "wagmi";
import { ROBINHOOD_CHAIN_ID } from "@/lib/chain";
import { STOCKS, stockBySymbol, type StockToken } from "@/lib/stocks";
import { quoteUsdgToStock, swapUsdgToStock, fmtStock } from "@/lib/stock-swap";
import TokenPicker, { type TokenOption } from "./TokenPicker";
import StockCoin from "./StockCoin";
import UsdcLogo from "./UsdcLogo";
import CashOutStock from "./CashOutStock";

type Step = "quote" | "ready" | "selling" | "done" | "error";

// Terminal-style settlement progress (same boot-line language as the rip's terminal loader).
// The saga is one promise, so steps pace on timers tuned to the real legs: escrow ~12s,
// buyback ~25s, then the bridge+payout leg holds until the promise resolves.
function SettlementTerminal() {
  const STEPS = ["locking your card in escrow", "executing the buyback at the locked quote", "routing your USDC to your wallet"];
  const [n, setN] = useState(0);
  useEffect(() => {
    const t1 = setTimeout(() => setN(1), 12_000);
    const t2 = setTimeout(() => setN(2), 38_000);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, []);
  return (
    <div
      style={{
        background: "#0a0a0c",
        border: "1px solid var(--sc-border, #1b2030)",
        borderRadius: 12,
        padding: "16px 16px 14px",
      }}
    >
      <div className="boot-lines" style={{ minHeight: 0, gap: 10 }}>
        {STEPS.slice(0, n + 1).map((s, i) => (
          <div className={`boot-line ${i < n ? "ok" : "run"}`} key={i}>
            <span className="boot-ic">{i < n ? "✓" : <span className="boot-spin" />}</span>
            <span className="boot-txt">{s}</span>
          </div>
        ))}
      </div>
      <div
        style={{
          fontFamily: "var(--font-mono, monospace)",
          fontSize: 11,
          color: "var(--sc-text-mute, #626c85)",
          margin: "16px 0 0",
          display: "flex",
          flexDirection: "column",
          gap: 4,
          whiteSpace: "nowrap",
        }}
      >
        <span>keep this open — takes a minute or two.</span>
        <span>first sale? a one-time approval pops up.</span>
      </div>
    </div>
  );
}

// Instant-sell confirmation: fetches CC's LIVE quote, asks for explicit confirmation, then
// drives the real sale (escrow -> buyback -> USDG payout on Robinhood Chain) with honest status copy.
export default function SellConfirm({ card, onClose, onSold }: { card: Card; onClose: () => void; onSold: () => void }) {
  const { sellLive } = useScalpers();
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: ROBINHOOD_CHAIN_ID });
  const { data: walletClient } = useWalletClient();
  const [step, setStep] = useState<Step>("quote");
  const [quoteUsd, setQuoteUsd] = useState<number | null>(null);
  const [message, setMessage] = useState<string>("");
  // "Sell to": the token the payout is delivered in. null = keep USDG (default).
  const [payoutStock, setPayoutStock] = useState<StockToken | null>(null);
  const [received, setReceived] = useState<string | null>(null); // "0.0804 AAPL" once converted
  const [stockQuotes, setStockQuotes] = useState<Record<string, string | null>>({});

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const cfg = ripLiveConfig();
        if (!cfg) throw new Error("selling isn't available right now");
        const q = await fetchSellQuote(cfg.workerUrl, card.mint);
        if (!alive) return;
        if (!q.available || q.amountUsdc <= 0n) {
          // Collector Crypt declined an instant buyback. CC doesn't tell us WHY, so don't invent a
          // reason — only claim the 72h window when the card is actually past it (we know its age).
          // Either way the real path forward is a marketplace listing, which always works.
          const ageMs = card.acquiredAt ? Date.now() - card.acquiredAt : 0;
          const past72 = ageMs > 72 * 3_600_000;
          setMessage(
            past72
              ? "This card is past Collector Crypt's 72-hour instant-buyback window. You can still sell it by listing it on the marketplace."
              : "Collector Crypt isn't offering an instant buyback for this card right now. You can sell it by listing it on the marketplace instead."
          );
          setStep("error");
          return;
        }
        setQuoteUsd(Number(q.amountUsdc) / 1e6);
        setStep("ready");
      } catch (e) {
        if (!alive) return;
        setMessage(e instanceof Error ? e.message : String(e));
        setStep("error");
      }
    })();
    return () => {
      alive = false;
    };
  }, [card.mint]);

  // Quote every stock for the payout amount so each "Sell to" row shows what you'd get.
  useEffect(() => {
    if (quoteUsd == null || !publicClient) return;
    let alive = true;
    const usdgBase = BigInt(Math.round(quoteUsd * 1e6));
    (async () => {
      const rows = await Promise.all(
        STOCKS.map(async (st) => {
          try {
            const q = await quoteUsdgToStock(st, usdgBase);
            return [st.symbol, fmtStock(q.stockBase, st)] as const;
          } catch {
            return [st.symbol, null] as const;
          }
        }),
      );
      if (alive) setStockQuotes(Object.fromEntries(rows));
    })();
    return () => {
      alive = false;
    };
  }, [quoteUsd, publicClient]);

  const confirm = async () => {
    setStep("selling");
    try {
      const paidUsd = await sellLive(card);
      setQuoteUsd(paidUsd);
      // "Sell to" a stock: convert the USDG payout on the spot.
      if (payoutStock && walletClient && address && publicClient) {
        const usdgBase = BigInt(Math.round(paidUsd * 1e6));
        const r = await swapUsdgToStock(walletClient, publicClient, payoutStock, usdgBase, address);
        setReceived(fmtStock(r.minOut, payoutStock));
      }
      setStep("done");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
      setStep("error");
    }
  };

  const pct = card.buybackPct ?? 85;

  return (
    <div
      className="sc-sheet"
      onClick={step === "selling" ? undefined : onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(2,3,8,0.74)",
        backdropFilter: "blur(6px)",
        WebkitBackdropFilter: "blur(6px)",
        padding: 20,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: 432,
          background: "var(--sc-surface-solid, #121522)",
          border: "1px solid var(--sc-border, #1b2030)",
          borderRadius: 18,
          padding: "24px 24px 20px",
          boxShadow: "0 26px 90px rgba(0,0,0,0.62)",
        }}
      >
        <div
          style={{
            fontFamily: "var(--font-mono, monospace)",
            fontSize: 10.5,
            letterSpacing: 1.8,
            textTransform: "uppercase",
            color: "var(--sc-text-mute, #626c85)",
            marginBottom: 14,
          }}
        >
          FLETCHER <span style={{ color: "var(--sc-red, #9aff00)" }}>·</span> instant sell
        </div>

        {step === "quote" && (
          <p className="dim" style={{ fontSize: 13.5, margin: "8px 0 4px" }}>
            Fetching the live buyback quote…
          </p>
        )}

        {step === "ready" && quoteUsd !== null && (
          <>
            <h3 style={{ fontSize: 19, fontWeight: 800, color: "#fff", margin: "0 0 9px", lineHeight: 1.3 }}>
              Sell {card.name}?
            </h3>
            <div
              style={{
                display: "flex",
                alignItems: "baseline",
                gap: 8,
                margin: "14px 0 6px",
                fontFamily: "var(--font-mono)",
              }}
            >
              <span style={{ fontSize: 30, fontWeight: 800, color: "#fff", display: "inline-flex", alignItems: "center", gap: 8 }}>
                <UsdcLogo size={22} /> {usd(quoteUsd, 2)}
              </span>
              <span className="dim" style={{ fontSize: 12.5 }}>
                {pct}% of insured value
              </span>
            </div>
            <p className="dim" style={{ fontSize: 13, lineHeight: 1.6, margin: "10px 0 18px" }}>
              The sale is final — your mirror returns to the vault and the card is sold back at the instant-buyback
              rate. USDG is paid to your wallet on Robinhood Chain, usually within <b style={{ color: "#fff" }}>~2 minutes</b>.
            </p>
            <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "0 0 16px" }}>
              <TokenPicker
                label="Sell to"
                value={payoutStock?.symbol ?? "USDG"}
                onChange={(sym) => setPayoutStock(sym === "USDG" ? null : stockBySymbol(sym) ?? null)}
                options={[
                  { symbol: "USDG", name: "Keep as Global Dollar" },
                  ...STOCKS.map<TokenOption>((st) => ({
                    symbol: st.symbol,
                    name: st.name,
                    quote: stockQuotes[st.symbol] ? `≈ ${stockQuotes[st.symbol]}` : "quoting…",
                  })),
                ]}
              />
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <button
                type="button"
                onClick={onClose}
                style={{
                  flex: "0 0 auto",
                  padding: "12px 20px",
                  borderRadius: 12,
                  background: "transparent",
                  border: "1px solid var(--sc-border-hi, #283150)",
                  color: "var(--sc-text-dim, #9aa3b8)",
                  fontWeight: 700,
                  fontSize: 13.5,
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button className="sc-btn-primary" style={{ flex: 1 }} onClick={confirm}>
                {payoutStock ? `Sell → ${payoutStock.symbol}` : `Sell for ${usd(quoteUsd, 2)}`}
              </button>
            </div>
          </>
        )}

        {step === "selling" && <SettlementTerminal />}

        {step === "done" && quoteUsd !== null && (
          <>
            {received && payoutStock ? (
              <>
                <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "0 0 9px" }}>
                  <StockCoin symbol={payoutStock.symbol} size={30} />
                  <h3 style={{ fontSize: 18, fontWeight: 800, color: "var(--sc-green)", margin: 0 }}>
                    Sold — received {received}
                  </h3>
                </div>
                <p className="dim" style={{ fontSize: 13, lineHeight: 1.6, margin: "0 0 16px" }}>
                  Your {usd(quoteUsd, 2)} buyback was converted straight into {payoutStock.name} and is in your wallet.
                </p>
              </>
            ) : (
              <>
                <h3 style={{ fontSize: 18, fontWeight: 800, color: "var(--sc-green)", margin: "0 0 9px" }}>
                  Sold — {usd(quoteUsd, 2)} USDC paid
                </h3>
                <p className="dim" style={{ fontSize: 13, lineHeight: 1.6, margin: "0 0 14px" }}>
                  The funds are in your Robinhood Chain wallet and your balance is updated.
                </p>
                {/* Still offer a post-sale conversion if they kept USDG. */}
                <CashOutStock usdAmount={quoteUsd} />
              </>
            )}
            <button
              className="sc-btn-primary"
              style={{ width: "100%" }}
              onClick={() => {
                onSold();
                onClose();
              }}
            >
              Done
            </button>
          </>
        )}

        {step === "error" && (
          <>
            <h3 style={{ fontSize: 17, fontWeight: 800, color: "#fff", margin: "0 0 9px" }}>Couldn&apos;t complete the sale</h3>
            <p className="dim" style={{ fontSize: 13, lineHeight: 1.6, margin: "0 0 18px" }}>{message}</p>
            <button className="sc-btn-primary" style={{ width: "100%" }} onClick={onClose}>
              Close
            </button>
          </>
        )}
      </div>
    </div>
  );
}
