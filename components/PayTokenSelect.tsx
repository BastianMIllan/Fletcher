"use client";

// Pay-with selector for a rip: USDG (default) or a whitelisted Robinhood stock.
// Every stock row shows a LIVE quote — how much of it this ticket costs right now —
// quoted in parallel from QuoterV2 and refreshed every 20s. The number shown is the
// number the swap executes against, so what you see is what you sign.

import { useEffect, useState } from "react";
import { STOCKS, stockBySymbol, canPayWithStock, type StockToken } from "@/lib/stocks";
import { quoteStockForExactUsdg, fmtStock } from "@/lib/stock-swap";
import TokenPicker, { type TokenOption } from "./TokenPicker";

export default function PayTokenSelect({
  priceUsd,
  value,
  onChange,
  onSelectedQuote,
}: {
  priceUsd: number;
  value: StockToken | null;
  onChange: (s: StockToken | null) => void;
  /** live "0.0804 AAPL" for the currently-selected stock (null for USDG) */
  onSelectedQuote?: (label: string | null) => void;
}) {
  const [quotes, setQuotes] = useState<Record<string, string | null>>({});

  // quote every eligible stock in parallel, refresh every 20s
  useEffect(() => {
    let alive = true;
    const usdgBase = BigInt(Math.round(priceUsd * 1e6));
    const tick = async () => {
      const eligible = STOCKS.filter((s) => canPayWithStock(s, priceUsd));
      const results = await Promise.all(
        eligible.map(async (s) => {
          try {
            const q = await quoteStockForExactUsdg(s, usdgBase);
            return [s.symbol, fmtStock(q.stockBase, s)] as const;
          } catch {
            return [s.symbol, null] as const;
          }
        }),
      );
      if (!alive) return;
      const map = Object.fromEntries(results);
      setQuotes(map);
      onSelectedQuote?.(value ? (map[value.symbol] ?? null) : null);
    };
    void tick();
    const iv = setInterval(tick, 20_000);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, [priceUsd, value, onSelectedQuote]);

  const options: TokenOption[] = [
    { symbol: "USDG", name: "Global Dollar" },
    ...STOCKS.map<TokenOption>((s) => {
      const ok = canPayWithStock(s, priceUsd);
      return {
        symbol: s.symbol,
        name: s.name,
        quote: quotes[s.symbol] ? `≈ ${quotes[s.symbol]}` : ok ? "quoting…" : null,
        disabled: !ok,
        disabledLabel: `${s.name} · over per-swap cap`,
      };
    }),
  ];

  return (
    <TokenPicker
      label="Pay with"
      options={options}
      value={value?.symbol ?? "USDG"}
      onChange={(sym) => onChange(sym === "USDG" ? null : stockBySymbol(sym) ?? null)}
    />
  );
}
