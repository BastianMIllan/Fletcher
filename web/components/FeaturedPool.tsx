import { getPool, getStock, POOL_TIERS } from "@/lib/pool";

// Server component — fetches CC's real pool + stock at request time (ISR).
export default async function FeaturedPool() {
  const [pool, stock] = await Promise.all([getPool(), getStock("pokemon_50")]);
  const tiers = POOL_TIERS.map((t) => {
    const cards = pool.filter((c) => c.rarity === t.rarity).sort((a, b) => b.valueUsd - a.valueUsd);
    return { ...t, top: cards[0], remaining: stock[t.rarity] };
  });

  return (
    <div className="cc-panel">
      <div className="cc-panel-head">
        <h3>Featured Pool</h3>
        <span className="more">Live</span>
      </div>
      <div className="cc-pool-grid">
        {tiers.map((t) => (
          <div
            className="cc-tier"
            key={t.rarity}
            style={
              {
                "--tc": t.color,
                "--tc-edge": `${t.color}55`,
                "--tc-glow": `${t.color}3a`,
                "--tc-bg": `${t.color}14`,
              } as React.CSSProperties
            }
          >
            <div className="cc-tier-name">{t.label}</div>
            <div className="cc-tier-pct">{t.pct}%</div>
            <div className="cc-tier-card">
              {t.top?.image ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={t.top.image} alt={t.top.name} loading="lazy" />
              ) : (
                <div className="ph">🃏</div>
              )}
            </div>
            <div className="cc-tier-cardname">{t.top?.name ?? "—"}</div>
            <div className="cc-tier-rem">
              Remaining
              <b>{t.remaining.toLocaleString()}</b>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
