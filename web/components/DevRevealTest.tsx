"use client";

/** DEV ONLY — floating buttons that replay the reveal cinematic with a sample card
 *  (no wallet, no money). NODE_ENV is inlined at build time, so production renders
 *  nothing. The hook itself lives in providers (window.__scalpersTestReveal). */

// one machine per foil pack so every pack can be previewed in the reveal.
const PACKS: [string, string][] = [
  ["Starter", "pokemon_25"],
  ["Water", "water_100"],
  ["Fire", "firegrass_100"],
  ["Elite", "pokemon_50"],
  ["Legendary", "pokemon_250"],
  ["Grail", "pokemon_1000"],
  ["Marvel", "espider_25"],
];

export default function DevRevealTest() {
  if (process.env.NODE_ENV !== "development") return null;
  const fire = (rarity?: string, slug?: string) =>
    (window as unknown as { __scalpersTestReveal?: (r?: string, s?: string) => void }).__scalpersTestReveal?.(rarity, slug);
  return (
    <div className="dev-reveal-test">
      <button onClick={() => fire("Epic")}>Test reveal · Epic</button>
      {PACKS.map(([label, slug]) => (
        <button key={slug} onClick={() => fire(undefined, slug)}>
          {label} pack
        </button>
      ))}
    </div>
  );
}
