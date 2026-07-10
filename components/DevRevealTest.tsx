"use client";

/** DEV ONLY — floating button that replays the reveal cinematic with a sample card
 *  (no wallet, no money). NODE_ENV is inlined at build time, so production renders
 *  nothing. The hook itself lives in providers (window.__scalpersTestReveal). */
export default function DevRevealTest() {
  if (process.env.NODE_ENV !== "development") return null;
  const fire = (rarity?: string) =>
    (window as unknown as { __scalpersTestReveal?: (r?: string) => void }).__scalpersTestReveal?.(rarity);
  return (
    <div className="dev-reveal-test">
      <button onClick={() => fire()}>Test reveal</button>
      <button onClick={() => fire("Epic")}>Test reveal · Epic</button>
    </div>
  );
}
