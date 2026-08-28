"use client";

// Pay-with selector for a rip: USDG (default), a whitelisted Robinhood stock, or $FLETCHER.
// Every stock row shows a LIVE quote — how much of it this ticket costs right now —
// quoted in parallel from QuoterV2 and refreshed every 20s. The number shown is the
// number the swap executes against, so what you see is what you sign.
//
// The $FLETCHER row appears only when the worker says the lane is open (GET /fletcher-lane)
// and quotes from the V2 pools' live reserves — the same math the swap executes against.
// Paying with $FLETCHER waives the pack fee, so the row quotes the DISCOUNTED (margin-free)
// deposit, not the sticker.

import { useEffect, useState } from "react";
import { STOCKS, stockBySymbol, canPayWithStock } from "@/lib/stocks";
import { quoteStockForExactUsdg, fmtStock } from "@/lib/stock-swap";
import { fetchFletcherLane, quoteFletcherForExactUsdg, fmtFletcher, type FletcherLane } from "@/lib/fletcher-pay";
import { ripLiveConfig } from "@/lib/rip-live";
import type { RipPayWith } from "@/lib/useRipLive";
import TokenPicker, { type TokenOption } from "./TokenPicker";

export default function PayTokenSelect({
  priceUsd,
  feeUsd = 0,
  value,
  onChange,
  onSelectedQuote,
}: {
  priceUsd: number;
  /** the FLETCHER pack fee inside priceUsd — what the $FLETCHER lane waives */
  feeUsd?: number;
  value: RipPayWith | null;
  onChange: (s: RipPayWith | null) => void;
  /** live "0.0804 AAPL" / "≈ 64,135 FLETCHER" for the currently-selected option (null for USDG) */
  onSelectedQuote?: (label: string | null) => void;
}) {
  const [quotes, setQuotes] = useState<Record<string, string | null>>({});
  const [lane, setLane] = useState<FletcherLane | null>(null);
  const [flQuote, setFlQuote] = useState<string | null>(null);

  // Lane discovery — 30s refresh; a closed/unreachable lane hides the row (and if it was
  // selected, falls back to USDG so the button never shows a dead option).
  useEffect(() => {
    let alive = true;
    const cfg = ripLiveConfig();
    if (!cfg) return;
    const tick = async () => {
      const l = await fetchFletcherLane(cfg.workerUrl);
      if (alive) setLane(l);
    };
    void tick();
    const iv = setInterval(tick, 30_000);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, []);
  useEffect(() => {
    if (value === "fletcher" && !lane?.enabled) onChange(null);
  }, [lane, value, onChange]);

  // $FLETCHER row quote — the margin-free deposit (base + bridge buffer, fee waived) priced
  // through the live V2 reserves, refreshed every 20s. Its own effect: the 30s lane tick and
  // this must never re-trigger the stock QuoterV2 fan-out below.
  useEffect(() => {
    if (!lane?.enabled) {
      setFlQuote(null);
      return;
    }
    let alive = true;
    const base = Math.max(0, priceUsd - feeUsd);
    const depositBase = BigInt(Math.round(base * 1e6)) + 250_000n + BigInt(Math.round(base * 1e6)) / 1000n;
    const tick = async () => {
      try {
        const q = await quoteFletcherForExactUsdg(depositBase);
        if (alive) setFlQuote(`≈ ${fmtFletcher(q.fletcherBase)}`);
      } catch {
        if (alive) setFlQuote(null);
      }
    };
    void tick();
    const iv = setInterval(tick, 20_000);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, [lane?.enabled, priceUsd, feeUsd]);
  useEffect(() => {
    if (value === "fletcher") onSelectedQuote?.(flQuote);
    else if (!value) onSelectedQuote?.(null);
  }, [value, flQuote, onSelectedQuote]);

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
      if (value && value !== "fletcher") onSelectedQuote?.(map[value.symbol] ?? null);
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
    ...(lane?.enabled
      ? [
          {
            symbol: "FLETCHER",
            name: feeUsd > 0 ? `$FLETCHER · no $${feeUsd} fee` : "$FLETCHER",
            quote: flQuote ?? "quoting…",
          } satisfies TokenOption,
        ]
      : []),
    // House/community tokens ($AI, $PONS) sit right after $FLETCHER, above the tokenized
    // stocks, rather than at the bottom of the list.
    ...(() => {
      const houseFirst = ["AI", "PONS"];
      return [...houseFirst.map((sym) => STOCKS.find((s) => s.symbol === sym)).filter(Boolean) as typeof STOCKS,
        ...STOCKS.filter((s) => !houseFirst.includes(s.symbol))];
    })().map<TokenOption>((s) => {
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
      value={value === "fletcher" ? "FLETCHER" : value?.symbol ?? "USDG"}
      onChange={(sym) => onChange(sym === "USDG" ? null : sym === "FLETCHER" ? "fletcher" : stockBySymbol(sym) ?? null)}
    />
  );
}
