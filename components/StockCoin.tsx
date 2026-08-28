"use client";

// Circular token chip carrying the real brand logo. The stock marks are bundled
// SVGs (public/stock/<sym>.svg, brand-coloured on a white field), clipped to a
// coin with a thin brand-tinted ring so the picker reads as a premium token list.
// USDG is the house green coin using the app's own USDG mark.

// eslint-disable-next-line @next/next/no-img-element

const RING: Record<string, string> = {
  USDG: "rgba(154,255,0,0.55)",
  USDC: "rgba(39,117,202,0.6)", // Base stablecoin — Circle blue
  USDT: "rgba(38,161,123,0.6)", // BSC stablecoin — Tether green
  FLETCHER: "rgba(154,255,0,0.55)", // house token — same lime as USDG
  AAPL: "rgba(214,217,220,0.6)",
  TSLA: "rgba(232,33,39,0.6)",
  NVDA: "rgba(118,185,0,0.6)",
  MSFT: "rgba(59,167,240,0.55)",
  SPY: "rgba(224,182,74,0.6)",
  SPCX: "rgba(226,229,234,0.65)", // SpaceX — monochrome silver
  AMZN: "rgba(255,153,0,0.6)", // Amazon orange
  AI: "rgba(122,236,120,0.6)", // Artificial Inu — the goggles' green
  PONS: "rgba(214,222,230,0.6)", // Pons — chrome silver
};

export default function StockCoin({ symbol, size = 26 }: { symbol: string; size?: number }) {
  const sym = symbol.toUpperCase();
  const ring = RING[sym] ?? "rgba(255,255,255,0.25)";
  const src = sym === "USDG" || sym === "USDC" || sym === "USDT" ? "/usdg-logo.png" : sym === "FLETCHER" ? "/fletcher-logo.png" : sym === "AI" ? "/stock/ai.png" : sym === "PONS" ? "/stock/pons.png" : `/stock/${sym.toLowerCase()}.svg`;

  return (
    <span
      style={{
        width: size,
        height: size,
        flex: "none",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        borderRadius: "50%",
        overflow: "hidden",
        background: sym === "USDG" || sym === "USDC" || sym === "USDT" || sym === "FLETCHER" ? "radial-gradient(circle at 50% 35%, #16250a, #05070a)" : sym === "AI" ? "#2b2b45" : sym === "PONS" ? "radial-gradient(circle at 50% 35%, #2a2f3a, #14171d)" : "#fff",
        boxShadow: `0 0 0 1.4px ${ring}, 0 2px 6px rgba(0,0,0,0.45)`,
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={sym}
        width={size}
        height={size}
        style={{
          width: sym === "USDG" ? size * 0.66 : size,
          height: sym === "USDG" ? size * 0.66 : size,
          objectFit: "contain",
          display: "block",
        }}
      />
    </span>
  );
}
