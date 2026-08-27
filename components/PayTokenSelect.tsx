"use client";

// Pay-with selector for a rip: USDG (default), a whitelisted Robinhood stock, or $FLETCHER.
// Every stock row shows a LIVE quote — how much of it this ticket costs right now —
// quoted in parallel from QuoterV2 and refreshed every 20s. The number shown is the
// number the swap executes against, so what you see is what you sign.
//
// The $FLETCHER row appears only when the worker says the lane is open (GET /fletcher-lane)
// and shows an approximate token cost with the fee-waiver hook; the EXACT amount comes from
// a fresh server quote at click time (the token is too volatile to trust a 20s-old number).

import { useEffect, useState } from "react";
import { STOCKS, stockBySymbol, canPayWithStock } from "@/lib/stocks";
import { quoteStockForExactUsdg, fmtStock } from "@/lib/stock-swap";
import { fetchFletcherLane, previewFletcherTokens, type FletcherLane } from "@/lib/fletcher-pay";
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

  // Lane discovery — 30s refresh; a closed/unreachable lane simply hides the row (and if it
  // was selected, falls back to USDG so the button never shows a dead option).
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
    if (value === "fletcher" && !(lane?.enabled && priceUsd <= lane.maxRipUsd)) onChange(null);
  }, [lane, value, priceUsd, onChange]);

  const fletcherOk = !!lane?.enabled && priceUsd <= (lane?.maxRipUsd ?? 0);
  const fletcherPreview = (() => {
    if (!lane?.enabled) return null;
    const t = previewFletcherTokens(priceUsd, feeUsd, lane);
    return t ? `≈ ${Math.ceil(t).toLocaleString("en-US")} FLETCHER` : null;
  })();

  // quote every eligible stock in parallel, refresh every 20s. The $FLETCHER label lives in
  // its own effect below — its 30s lane tick must NOT re-run this QuoterV2 fan-out.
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

  // selected-label sync for the non-stock options (cheap — no RPC behind it)
  useEffect(() => {
    if (value === "fletcher") onSelectedQuote?.(fletcherPreview);
    else if (!value) onSelectedQuote?.(null);
  }, [value, fletcherPreview, onSelectedQuote]);

  const options: TokenOption[] = [
    { symbol: "USDG", name: "Global Dollar" },
    ...(lane?.enabled
      ? [
          {
            symbol: "FLETCHER",
            name: feeUsd > 0 ? `$FLETCHER · no $${feeUsd} fee` : "$FLETCHER",
            quote: fletcherOk ? fletcherPreview ?? "quoting…" : null,
            disabled: !fletcherOk,
            disabledLabel: `$FLETCHER · packs up to $${lane.maxRipUsd}`,
          } satisfies TokenOption,
        ]
      : []),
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
      value={value === "fletcher" ? "FLETCHER" : value?.symbol ?? "USDG"}
      onChange={(sym) => onChange(sym === "USDG" ? null : sym === "FLETCHER" ? "fletcher" : stockBySymbol(sym) ?? null)}
    />
  );
}
