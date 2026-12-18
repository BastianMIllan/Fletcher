// ============================================================
// Collector Crypt's FULL secondary marketplace — every graded card listed for sale on
// CC (68k+: 51k Pokémon, 5k One Piece, + sports/TCG). Public + keyless.
//   GET api.collectorcrypt.com/marketplace?page=N&categories=Pokemon&orderBy=price[&search=]
//   -> { total, totalPages, cardsQtyByCategory, filterNFtCard:[ {itemName, frontImage,
//        gradingCompany, gradeNum, insuredValue, price, currency, nftAddress, category} ] }
//
// We surface these in OUR marketplace so a Robinhood Chain user can buy any CC card with USDG and get
// the mirror — same wrap flow as a rip, just a chosen card. `price`/`currency` is the real
// ask; FLETCHER adds NO fee (FEE_PCT=0 below — the buyer pays exactly the ask).
// ============================================================
import type { Card } from "./types";

const CC_API = process.env.NEXT_PUBLIC_CC_API ?? "https://api.collectorcrypt.com";

// No FLETCHER service fee on marketplace buys — the buyer pays exactly the ask.
export const FEE_PCT = 0;
export const FEE_MIN = 0;

// Featured card categories (exact CC category strings). Pokémon + One Piece only for now.
export const CC_CATEGORIES = ["Pokemon", "One Piece"] as const;

// CC marketplace filter options (param names verified valid against the live API:
// gradingCompany, grade, language, yearMin/yearMax, authenticated — price/sort are rejected).
export const GRADING_COMPANIES = ["PSA", "CGC", "BGS", "SGC"] as const;
// `grade` filters on the full PSA grade STRING (e.g. "GEM-MT 10"), not the number.
export const GRADES = [
  { label: "Gem Mint 10", value: "GEM-MT 10" },
  { label: "Mint 9", value: "MINT 9" },
  { label: "NM-Mint 8", value: "NM-MT 8" },
  { label: "Near Mint 7", value: "NM 7" },
  { label: "Excellent 6", value: "EX-MT 6" },
] as const;
export const LANGUAGES = ["English", "Japanese"] as const;

export interface CcFilters {
  gradingCompany?: string;
  grade?: string;
  language?: string;
  yearMin?: string;
  yearMax?: string;
  authenticated?: boolean;
}

// Fast, resized, cached thumbnail (the raw Arweave originals are huge + slow to load).
// Proxies through weserv's image CDN → WebP at the display size, globally cached.
export function ccThumb(url: string, w: number): string {
  if (!url) return url;
  return `https://images.weserv.nl/?url=${encodeURIComponent(url)}&w=${w}&output=webp&q=78&we`;
}

export type Source = "cc" | "scalpers";

// The full on-chain / grading / custody record for a card — everything CC's API exposes
// beyond the thumbnail. Surfaced in the card modal so a buyer sees exactly what they're
// getting (same depth as the gacha reveal modal). All optional — member resales carry less.
export interface CcDetail {
  gradingId?: string; // grader's cert number
  serial?: string;
  set?: string;
  year?: string;
  language?: string;
  type?: string; // Card / Pack / …
  authenticated?: boolean;
  autographed?: boolean;
  centering?: string; // PSA/BGS subgrades (present on some cards)
  corners?: string;
  edges?: string;
  surface?: string;
  vault?: string; // custodian (PWCC, …)
  vaultId?: string;
  location?: string; // physical vault address, cleaned
  ownerName?: string;
  ownerWallet?: string;
  status?: string; // nft status (Valid, …)
  blockchain?: string;
  marketplace?: string; // where it's listed (ME, …)
}

export interface CcListing {
  id: string;
  ccId?: string; // CC's internal card_db_id — required to place an offer
  mirrorTokenId?: string; // member resales: the mirror that transfers on an internal buy
  ripAt?: number; // member resales: original rip time (drives the 72h buyback window)
  sellerBase?: string; // member resales: the Robinhood Chain address paid on settlement
  source: Source; // "cc" = on Collector Crypt · "scalpers" = a member's mirror resale
  offers: number; // standing bids/offers on the card
  name: string;
  image: string;
  back?: string;
  grade: string;
  gradingCompany?: string;
  category: string;
  insuredUsd: number; // CC insured value
  priceRaw: number; // listed ask in `currency`
  currency: string; // SOL | USDC
  priceUsd: number; // ask converted to USD
  feeUsd: number; // our service fee
  buyUsd: number; // what the user pays = priceUsd + feeUsd
  mint: string; // Solana nft address (the real card)
  detail?: CcDetail; // full record for the modal
}

// FNV-1a → stable uint32 (used to deterministically tag a slice of listings as member resales).
function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Adapt a vault Card (the user's own mirror) into a CcListing so it can reuse the same
// marketplace card + modal components. Price defaults to the insured value (the user edits it).
export function cardToListing(card: Card, priceUsd?: number): CcListing {
  const grade =
    card.grade || (card.gradeCompany && card.gradeNum ? `${card.gradeCompany} ${card.gradeNum}` : "—");
  const price = Math.round(priceUsd ?? card.valueUsd);
  return {
    id: card.mint,
    source: "scalpers",
    offers: 0,
    name: card.name,
    image: card.image || "",
    back: card.back,
    grade,
    gradingCompany: card.gradeCompany,
    category: card.category,
    insuredUsd: card.valueUsd,
    priceRaw: price,
    currency: "USDC",
    priceUsd: price,
    feeUsd: 0,
    buyUsd: price,
    mint: card.mint,
    detail: {
      gradingId: card.cert,
      set: card.set,
      year: card.year,
      type: "Card",
      authenticated: true,
      blockchain: "Solana",
      status: "Vaulted",
    },
  };
}

// Inverse of cardToListing: turn a marketplace listing into a vault Card to drop into the
// buyer's collection after a successful purchase. Display fields come from the listing; the
// on-chain bits (mint, mirror) are filled by the buy result.
export function listingToCard(l: CcListing): Card {
  const gradeNum = Number((String(l.grade).match(/(\d+(?:\.\d+)?)/) ?? [])[0]) || 0;
  return {
    mint: l.mint,
    name: l.name,
    set: l.detail?.set ?? "",
    year: l.detail?.year ?? "",
    gradeCompany: (l.gradingCompany as Card["gradeCompany"]) || "PSA",
    gradeNum,
    grade: l.grade && l.grade !== "—" ? l.grade : l.gradingCompany ? `${l.gradingCompany} ${gradeNum}` : "—",
    valueUsd: l.insuredUsd || l.priceUsd,
    rarity: "Rare",
    category: l.category || "Pokemon",
    grad: "linear-gradient(135deg,#2a2a33,#15151b)",
    glyph: "◆",
    image: l.image || undefined,
    back: l.back,
    cert: l.detail?.gradingId,
    viaRip: false, // a marketplace buy is NOT a pack pull — no CC instant-buyback eligibility
    acquiredAt: Date.now(),
  };
}

export interface CcPage {
  listings: CcListing[];
  total: number;
  totalPages: number;
}

// SOL→USD for SOL-denominated listings (ISR-cached; safe fallback).
async function getSolUsd(): Promise<number> {
  try {
    const res = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd",
      { next: { revalidate: 600 } }
    );
    if (res.ok) {
      const d = await res.json();
      const p = Number(d?.solana?.usd);
      if (p > 0) return p;
    }
  } catch {
    /* fall through */
  }
  return 150;
}

// CC stores `location` as a string[] (custodian, vault line, street, city). Flatten to one
// readable line, stripping the noisy "…Collector Crypt #732795" internal-ref fragment.
function cleanLocation(loc: any): string | undefined {
  const parts = Array.isArray(loc) ? loc : typeof loc === "string" ? [loc] : [];
  const cleaned = parts
    .map((p) => String(p).replace(/:?\s*collector crypt\s*#?\d*/gi, "").replace(/\s{2,}/g, " ").trim())
    .filter(Boolean);
  return cleaned.length ? Array.from(new Set(cleaned)).join(", ") : undefined;
}

const str = (v: any): string | undefined => {
  if (v == null) return undefined;
  const s = String(v).trim();
  return s ? s : undefined;
};

function mapListing(c: any, solUsd: number): CcListing | null {
  // The sale price is nested under `listing` (present only on for-sale cards).
  const listing = c?.listing;
  const priceRaw = Number(listing?.price);
  const image = c?.frontImage || "";
  if (!priceRaw || priceRaw <= 0 || !image) return null;
  const currency = String(listing?.currency ?? "USDC").toUpperCase();
  const priceUsd = currency === "SOL" ? priceRaw * solUsd : priceRaw;
  const company = c?.gradingCompany;
  const gradeNum = c?.gradeNum;
  const id = String(c?.nftAddress || c?.id || ""); // mint is unique; CC `id` can repeat
  const fee = Math.max(FEE_MIN, priceUsd * FEE_PCT);
  const detail: CcDetail = {
    gradingId: str(c?.gradingID),
    serial: str(c?.serial),
    set: str(c?.set),
    year: str(c?.year),
    language: str(c?.language),
    type: str(c?.type),
    authenticated: c?.authenticated === true ? true : undefined,
    autographed: c?.autographed === true ? true : undefined,
    centering: str(c?.centering),
    corners: str(c?.corners),
    edges: str(c?.edges),
    surface: str(c?.surface),
    vault: str(c?.vault),
    vaultId: str(c?.vaultId),
    location: cleanLocation(c?.location),
    ownerName: str(c?.owner?.name),
    ownerWallet: str(c?.owner?.wallet),
    status: str(c?.nftStatus) ?? str(c?.status),
    blockchain: str(c?.blockchain) ?? "Solana",
    marketplace: str(listing?.marketplace),
  };
  return {
    id: id || `cc-${Math.round(priceUsd)}-${Math.round(priceRaw)}`,
    ccId: c?.id != null ? String(c.id) : undefined, // CC's card_db_id (offers need it)
    source: "cc", // every card from CC's marketplace is a CC listing — never faked as ours
    offers: Array.isArray(c?.offers) ? c.offers.length : 0, // live standing offers on the card
    name: String(c?.itemName ?? "Graded Card"),
    image,
    back: c?.backImage || undefined,
    grade: company && gradeNum != null ? `${company} ${gradeNum}` : String(c?.grade ?? "—"),
    gradingCompany: company || undefined,
    category: String(c?.category ?? ""),
    insuredUsd: Number(c?.insuredValue) || 0,
    priceRaw,
    currency,
    priceUsd: Math.round(priceUsd),
    feeUsd: Math.round(fee),
    buyUsd: Math.round(priceUsd + fee),
    mint: String(c?.nftAddress ?? ""),
    detail,
  };
}

export async function getCcListings(
  opts: { category?: string; page?: number; search?: string } & CcFilters = {}
): Promise<CcPage> {
  const { category = "Pokemon", page = 1, search, gradingCompany, grade, language, yearMin, yearMax, authenticated } =
    opts;
  const qs = new URLSearchParams({ page: String(page) }); // note: orderBy=price returns 0 → never sent
  if (category && category !== "All") qs.set("categories", category);
  if (search) qs.set("search", search);
  if (gradingCompany) qs.set("gradingCompany", gradingCompany);
  if (grade) qs.set("grade", grade);
  if (language) qs.set("language", language);
  if (yearMin) qs.set("yearMin", yearMin);
  if (yearMax) qs.set("yearMax", yearMax);
  if (authenticated) qs.set("authenticated", "true");
  try {
    const [res, solUsd] = await Promise.all([
      fetch(`${CC_API}/marketplace?${qs.toString()}`, { next: { revalidate: 120 } }),
      getSolUsd(),
    ]);
    if (!res.ok) return { listings: [], total: 0, totalPages: 0 };
    const data = await res.json();
    const cards: any[] = data?.filterNFtCard ?? [];
    const seen = new Set<string>();
    const listings: CcListing[] = [];
    for (const c of cards) {
      const m = mapListing(c, solUsd);
      if (m && !seen.has(m.id)) {
        seen.add(m.id);
        listings.push(m);
      }
    }
    // `total`/`totalPages` are global; prefer the per-category count when filtering.
    const catCount = category && category !== "All" ? Number(data?.cardsQtyByCategory?.[category]) : 0;
    const total = catCount || Number(data?.total) || 0;
    return { listings, total, totalPages: Number(data?.totalPages) || 0 };
  } catch {
    return { listings: [], total: 0, totalPages: 0 };
  }
}

// OUR marketplace: cards FLETCHER members have re-listed from their inventory. REAL listings
// only — the worker lists the actual card on CC's marketplace at the member's price and
// records who's owed the proceeds; this reads that durable store.
/** Shape a worker member-listing into a CcListing for the marketplace grid/modal. */
export function memberToCcListing(l: {
  cardMint: string;
  mirrorTokenId?: string;
  user?: string;
  ripAt?: number;
  priceUsd: number;
  name?: string;
  image?: string;
  back?: string;
  insuredUsd?: number;
}): CcListing {
  const g = /(PSA|CGC|BGS)\s*(10|[1-9](?:\.5)?)/i.exec(l.name ?? "");
  const price = Math.round(l.priceUsd);
  return {
    id: l.cardMint,
    mirrorTokenId: l.mirrorTokenId,
    sellerBase: l.user,
    ripAt: l.ripAt,
    source: "scalpers" as const,
    offers: 0,
    name: l.name ?? "Graded Card",
    image: l.image ?? "",
    back: l.back, // without it the 3D card mirrors its front
    grade: g ? `${g[1].toUpperCase()} ${g[2]}` : "—",
    gradingCompany: g?.[1]?.toUpperCase(),
    category: "Pokemon",
    insuredUsd: l.insuredUsd ?? price,
    priceRaw: l.priceUsd,
    currency: "USDC",
    priceUsd: price,
    feeUsd: 0,
    buyUsd: price,
    mint: l.cardMint,
    detail: { type: "Card", authenticated: true, blockchain: "Solana", status: "Vaulted", marketplace: "CC" },
  };
}

export async function getMemberCards(): Promise<CcListing[]> {
  const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
  if (!workerUrl) return [];
  try {
    const r = await fetch(`${workerUrl}/member-listings`, { next: { revalidate: 30 } });
    if (!r.ok) return [];
    const j = (await r.json()) as { listings?: Array<Parameters<typeof memberToCcListing>[0]> };
    return (j.listings ?? []).map(memberToCcListing);
  } catch {
    return [];
  }
}
