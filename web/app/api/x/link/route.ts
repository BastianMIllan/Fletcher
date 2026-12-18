import { NextResponse } from "next/server";
import { readVerified } from "@/lib/x-oauth";

// Step 3 of linking: the browser sends the WALLET proof (EIP-191 signature over the canonical
// link message); the verified X identity comes from our signed cookie — never from the client,
// so nobody can claim a handle they didn't log into. Forwarded server-side to the worker with
// the shared secret.
export async function POST(req: Request): Promise<NextResponse> {
  const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
  const linkSecret = process.env.XBOT_LINK_SECRET;
  if (!workerUrl || !linkSecret) return NextResponse.json({ error: "X linking not configured" }, { status: 503 });

  const cookie = req.headers.get("cookie") ?? "";
  const raw = /(?:^|;\s*)x_verified=([^;]+)/.exec(cookie)?.[1];
  const v = readVerified(raw ? decodeURIComponent(raw) : undefined);
  if (!v) return NextResponse.json({ error: "X session expired — sign in with X again" }, { status: 401 });

  const b = (await req.json().catch(() => ({}))) as { wallet?: string; ts?: number; sig?: string };
  if (!b.wallet || !b.ts || !b.sig) return NextResponse.json({ error: "missing fields" }, { status: 400 });

  const r = await fetch(`${workerUrl}/xbot/link`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: linkSecret, wallet: b.wallet, xUserId: v.xUserId, handle: v.handle, ts: b.ts, sig: b.sig }),
  });
  const j = (await r.json().catch(() => ({}))) as { linked?: boolean; handle?: string; error?: string };
  if (!r.ok) return NextResponse.json({ error: j.error ?? `link failed (${r.status})` }, { status: r.status });

  const res = NextResponse.json({ linked: true, handle: j.handle ?? v.handle });
  res.cookies.delete("x_verified"); // one verification, one link
  return res;
}
