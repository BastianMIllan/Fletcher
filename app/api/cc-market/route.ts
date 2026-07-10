import { NextRequest, NextResponse } from "next/server";
import { getCcListings } from "@/lib/cc-market";

// Proxy CC's marketplace so the client can paginate / filter / search without CORS.
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const data = await getCcListings({
    category: sp.get("category") ?? undefined,
    page: Number(sp.get("page")) || 1,
    search: sp.get("search") ?? undefined,
    gradingCompany: sp.get("gradingCompany") ?? undefined,
    grade: sp.get("grade") ?? undefined,
    language: sp.get("language") ?? undefined,
    yearMin: sp.get("yearMin") ?? undefined,
    yearMax: sp.get("yearMax") ?? undefined,
    authenticated: sp.get("authenticated") === "true",
  });
  return NextResponse.json(data);
}
