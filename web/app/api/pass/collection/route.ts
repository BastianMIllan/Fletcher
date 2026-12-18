import { NextResponse } from "next/server";

// GET /api/pass/collection -> the COLLECTION-level metadata, i.e. what Fletchpals.contractURI()
// points at. This is the card OpenSea and every other marketplace draw at the top of the
// collection page: name, description, logo, banner, site link, royalty.
//
// It sits beside the per-token route at /api/pass/[id]. A static segment wins over a dynamic one
// in Next's router, so "collection" lands here and never reaches the [id] handler — and it can
// never collide with a token, because token ids are numeric.
//
// Royalty is declared here AND on chain via ERC-2981. The on-chain one is the real one; this
// copy exists because some marketplaces read the JSON and never call royaltyInfo. They must
// agree — 500 bps to the same address the contract returns.

export const dynamic = "force-static";

const SITE = process.env.NEXT_PUBLIC_SITE_URL || "https://fletcher.market";
const TREASURY = "0x8d50e2FbbD9A0b539c76F205761366a8Fbbab4ca";

export async function GET(): Promise<NextResponse> {
  return NextResponse.json(
    {
      name: "FLETCHPALS",
      description:
        "2,222 FLETCHPALS on Robinhood Chain. Every Pal is a standing ticket in every hourly Fletcher giveaway — " +
        "Common counts once, Uncommon twice, Mythic three times — for as long as you hold it. No staking, no lockups, " +
        "no re-entry: if it is in your wallet at snapshot time, it counts.\n\n" +
        "Rarity was committed before the mint opened with the public keccak256 hash " +
        "0x8e610cf84f0d6321775147d10e8f6f14f6d2ccbce27cc791edf9ddaaeebcf5be, and the full mapping is published, so " +
        "anyone can recompute one from the other and confirm no rarity moved after the fact.\n\n" +
        `Mint at ${SITE.replace(/^https?:\/\//, "")}/mint, in ETH or $FLETCHER.`,
      image: `${SITE}/mint/pal-sealed.jpg`,
      banner_image_url: `${SITE}/default-banner.jpg`,
      external_link: `${SITE}/mint`,
      // Legacy keys some indexers still read. Same values — a marketplace that picks either one
      // gets the same answer.
      external_url: `${SITE}/mint`,
      seller_fee_basis_points: 500,
      fee_recipient: TREASURY,
    },
    {
      headers: {
        "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800",
        "Access-Control-Allow-Origin": "*",
      },
    },
  );
}
