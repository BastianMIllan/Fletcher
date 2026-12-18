import { NextResponse } from "next/server";
import bs58 from "bs58";

// Pre-rip availability gate. CC machines run low on *Common* cards minute-to-minute; a
// low machine returns 500 "Machine is empty" to a turbo-off buy. We probe with the SAME
// shape CC's own frontend sends (slug:"cc", token, turbo) BEFORE the user signs anything,
// so an empty machine is caught with zero wallet interaction and zero funds moved.
// The generated tx is never signed/submitted — the reservation just expires.
const CC_GACHA = process.env.NEXT_PUBLIC_CC_GACHA ?? "https://gacha.collectorcrypt.com";

// A FRESH throwaway address per probe. generatePack's stock result is address-independent
// (verified) and the reservation is never signed/submitted — so a unique random address per
// probe means we NEVER pollute the real treasury's pending-pack count, and no single account
// ever hits CC's "too many pending packs" cap.
// BUG FIXED 2026-07-11: this used NEXT_PUBLIC_VAULT_RECIPIENT (the treasury = the CC player),
// so every page load reserved a pending pack on the real account until CC blocked all rips.
function throwawayAddr(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return bs58.encode(b);
}

export async function GET(req: Request): Promise<NextResponse> {
  const url = new URL(req.url);
  const slug = url.searchParams.get("slug") ?? "";
  const turbo = url.searchParams.get("turbo") === "1";
  if (!slug) return NextResponse.json({ available: false, reason: "missing slug" }, { status: 400 });
  try {
    const res = await fetch(`${CC_GACHA}/api/generatePack`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ playerAddress: throwawayAddr(), packType: slug, turbo, slug: "cc", token: "USDC" }),
      cache: "no-store",
    });
    if (res.ok) return NextResponse.json({ available: true });
    const body = (await res.json().catch(() => ({}))) as { details?: string; error?: string };
    const msg = body.details ?? body.error ?? "";
    // "Too many pending packs" is a probe-account saturation state, NOT a machine-stock signal —
    // never hard-block a rip on it (the worker buys on a clean treasury player anyway).
    if (/too many pending/i.test(msg)) return NextResponse.json({ available: true, soft: true });
    const empty = /empty|low|off/i.test(msg);
    return NextResponse.json({
      available: false,
      lowInventory: empty,
      reason: empty
        ? "This machine is currently low on inventory. Turn on Turbo to open it now, try a different pack, or check back in a few minutes."
        : msg || "This pack can’t be opened right now.",
    });
  } catch (e) {
    // Network hiccup checking CC — don't hard-block the rip; let the worker's probe decide.
    return NextResponse.json({ available: true, soft: true, reason: String(e instanceof Error ? e.message : e) });
  }
}
