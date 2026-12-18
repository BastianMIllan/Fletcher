import type { Metadata } from "next";
import { getCcListings, getMemberCards } from "@/lib/cc-market";
import CcMarketGrid from "@/components/CcMarketGrid";

export const metadata: Metadata = {};
export const revalidate = 120;

export default async function MarketPage() {
  const [initial, members] = await Promise.all([
    getCcListings({ category: "Pokemon", page: 1 }),
    getMemberCards(),
  ]);
  return (
    <div className="sc-container mkt-page mkt-page-cc">
      <CcMarketGrid initial={initial} initialCategory="Pokemon" members={members} />
    </div>
  );
}
