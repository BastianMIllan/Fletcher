import { NextResponse } from "next/server";
import { listMachines } from "@/lib/collectorcrypt";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/price?slug=<machine> -> { priceUsd } : Collector Crypt's LIVE machine price — the only
// number the rip's money math trusts (fetched fresh at click time, never the possibly-stale grid).
// listMachines() overlays CC's current /api/machines prices onto our catalog server-side.
// NOTE: this route existed in the SCALPERS gacha frontend but was never ported to this fork, which
// is why every rip 404'd at the price lookup (fixed 2026-07-11).
export async function GET(req: Request): Promise<NextResponse> {
  const slug = new URL(req.url).searchParams.get("slug") ?? "";
  if (!slug) return NextResponse.json({ error: "missing slug" }, { status: 400 });
  try {
    const machine = (await listMachines()).find((m) => m.slug === slug);
    if (!machine) return NextResponse.json({ error: `unknown machine: ${slug}` }, { status: 404 });
    const priceUsd = Number(machine.priceUsd);
    if (!(priceUsd > 0)) return NextResponse.json({ error: "no live price for this machine" }, { status: 502 });
    return NextResponse.json({ priceUsd });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
