import { NextResponse } from "next/server";

// Pre-rip availability gate. CC machines run low on *Common* cards minute-to-minute; a
// low machine returns 500 "Machine is empty" to a turbo-off buy. We probe with the SAME
// shape CC's own frontend sends (slug:"cc", token, turbo) BEFORE the user signs anything,
// so an empty machine is caught with zero wallet interaction and zero funds moved.
// The generated tx is never signed/submitted — the reservation just expires.
const CC_GACHA = process.env.NEXT_PUBLIC_CC_GACHA ?? "https://gacha.collectorcrypt.com";
// Any valid Solana pubkey works for the probe (verified: result is address-independent).
const PROBE_ADDR = process.env.NEXT_PUBLIC_VAULT_RECIPIENT ?? "3k5rCbQ44orBqC5xdR9MJFnzK1FmR2pCM75dr9UAMYsX";

export async function GET(req: Request): Promise<NextResponse> {
  const url = new URL(req.url);
  const slug = url.searchParams.get("slug") ?? "";
  const turbo = url.searchParams.get("turbo") === "1";
  if (!slug) return NextResponse.json({ available: false, reason: "missing slug" }, { status: 400 });
  try {
    const res = await fetch(`${CC_GACHA}/api/generatePack`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ playerAddress: PROBE_ADDR, packType: slug, turbo, slug: "cc", token: "USDC" }),
      cache: "no-store",
    });
    if (res.ok) return NextResponse.json({ available: true });
    const body = (await res.json().catch(() => ({}))) as { details?: string };
    const empty = /empty|low|off/i.test(body.details ?? "");
    return NextResponse.json({
      available: false,
      lowInventory: empty,
      reason: empty
        ? "This machine is currently low on inventory. Turn on Turbo to open it now, try a different pack, or check back in a few minutes."
        : body.details ?? "This pack can’t be opened right now.",
    });
  } catch (e) {
    // Network hiccup checking CC — don't hard-block the rip; let the worker's probe decide.
    return NextResponse.json({ available: true, soft: true, reason: String(e instanceof Error ? e.message : e) });
  }
}
