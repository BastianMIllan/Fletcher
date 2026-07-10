/* Render-quality scaling for phones. Visual fidelity only — NEVER gate game
   mechanics, odds, or settlement on this. Desktop behavior is unchanged:
   isMobileViewport() is false there, so renderDpr() === min(devicePixelRatio, 2)
   exactly as before. */

export function isMobileViewport(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(max-width: 768px), ((pointer: coarse) and (max-width: 1024px))").matches;
}

/** Device-pixel-ratio cap for WebGL/Pixi canvases. Phones get 1.5 (a 3x phone
    renders 4x fewer pixels than uncapped, 2.25x fewer than the old cap of 2 —
    the single biggest GPU win available without touching scene content). */
export function renderDpr(desktopMax = 2): number {
  if (typeof window === "undefined") return 1;
  return Math.min(window.devicePixelRatio || 1, isMobileViewport() ? 1.5 : desktopMax);
}
