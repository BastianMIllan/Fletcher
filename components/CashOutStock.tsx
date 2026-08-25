"use client";

// Cash out a USDG payout into a Robinhood stock token — an optional wallet-side
// swap AFTER the sale has already settled in USDG. The sale is never contingent on
// it: if the swap fails or the user walks away, they keep the USDG. Each row shows
// a live "you would receive" quote; the convert button appears once a stock is picked.

import { useEffect, useState } from "react";
import { useAccount, usePublicClient, useWalletClient } from "wagmi";
import { ROBINHOOD_CHAIN_ID } from "@/lib/chain";
import { STOCKS, stockBySymbol, type StockToken } from "@/lib/stocks";
import { quoteUsdgToStock, swapUsdgToStock, fmtStock } from "@/lib/stock-swap";
import TokenPicker, { type TokenOption } from "./TokenPicker";
import StockCoin from "./StockCoin";

export default function CashOutStock({ usdAmount }: { usdAmount: number }) {
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: ROBINHOOD_CHAIN_ID });
  const { data: walletClient } = useWalletClient();
  const [stock, setStock] = useState<StockToken | null>(null);
  const [quotes, setQuotes] = useState<Record<string, string | null>>({});
  const [state, setState] = useState<"idle" | "swapping" | "done" | "error">("idle");
  const [msg, setMsg] = useState<string>("");

  const usdgBase = BigInt(Math.round(usdAmount * 1e6));

  useEffect(() => {
    if (!publicClient) return;
    let alive = true;
    const tick = async () => {
      const results = await Promise.all(
        STOCKS.map(async (s) => {
          try {
            const q = await quoteUsdgToStock(s, usdgBase);
            return [s.symbol, fmtStock(q.stockBase, s)] as const;
          } catch {
            return [s.symbol, null] as const;
          }
        }),
      );
      if (alive) setQuotes(Object.fromEntries(results));
    };
    void tick();
    const iv = setInterval(tick, 20_000);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, [publicClient, usdgBase]);

  const convert = async () => {
    if (!stock || !publicClient) return;
    if (!walletClient || !address) return;
    setState("swapping");
    setMsg("");
    try {
      if (!walletClient || !address) return;
      const r = await swapUsdgToStock(walletClient, publicClient, stock, usdgBase, address);
      setState("done");
      setMsg(`Received at least ${fmtStock(r.minOut, stock)}`);
    } catch (e) {
      setState("error");
      setMsg(e instanceof Error ? e.message : String(e));
    }
  };

  if (state === "done") {
    return (
      <div className="cos-done">
        {stock && <StockCoin symbol={stock.symbol} size={22} />}
        <span>✓ {msg}</span>
        <style jsx>{`
          .cos-done {
            display: flex;
            align-items: center;
            gap: 8px;
            font-size: 12.5px;
            color: #9aff00;
            margin: 0 0 14px;
          }
        `}</style>
      </div>
    );
  }

  const options: TokenOption[] = [
    { symbol: "USDG", name: "Keep as Global Dollar" },
    ...STOCKS.map<TokenOption>((s) => ({
      symbol: s.symbol,
      name: s.name,
      quote: quotes[s.symbol] ? `≈ ${quotes[s.symbol]}` : "quoting…",
    })),
  ];

  return (
    <div className="cos">
      <TokenPicker
        label="Cash out as"
        options={options}
        value={stock?.symbol ?? "USDG"}
        onChange={(sym) => setStock(sym === "USDG" ? null : stockBySymbol(sym) ?? null)}
      />
      {stock && (
        <button type="button" className="sc-btn cos-go" disabled={state === "swapping"} onClick={convert}>
          {state === "swapping" ? "Swapping…" : `Convert $${usdAmount.toFixed(2)} → ${stock.symbol}`}
        </button>
      )}
      {state === "error" && <p className="cos-err">{msg}</p>}
      <style jsx>{`
        .cos {
          display: flex;
          flex-direction: column;
          gap: 10px;
          margin: 0 0 16px;
        }
        .cos-go {
          font-size: 12.5px;
          align-self: flex-start;
        }
        .cos-err {
          font-size: 12px;
          color: var(--sc-red, #ff5c5c);
          margin: 0;
        }
      `}</style>
    </div>
  );
}
