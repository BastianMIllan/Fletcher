import { NextResponse } from "next/server";
import { readVerified } from "@/lib/x-oauth";

// The /link page asks "did this browser just verify an X account?" — reads the signed cookie.
export async function GET(req: Request): Promise<NextResponse> {
  const cookie = req.headers.get("cookie") ?? "";
  const raw = /(?:^|;\s*)x_verified=([^;]+)/.exec(cookie)?.[1];
  try {
    const v = readVerified(raw ? decodeURIComponent(raw) : undefined);
    return NextResponse.json(v ? { verified: true, handle: v.handle } : { verified: false }, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ verified: false }, { headers: { "cache-control": "no-store" } });
  }
}
