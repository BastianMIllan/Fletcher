// USDG mark (Global Dollar) — the stablecoin users pay in on Robinhood Chain.
// Kept the component name `UsdcLogo` so every call site (`<UsdcLogo size={n} />`) works unchanged.
export default function UsdcLogo({ size = 14, className }: { size?: number; className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src="/usdg-logo.png"
      width={size}
      height={size}
      alt="USDG"
      aria-label="USDG"
      className={className}
      style={{ flex: "none", display: "block" }}
    />
  );
}
