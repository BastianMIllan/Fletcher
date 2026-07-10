import type { Metadata } from "next";
import { fetchRecentOpenings } from "@/lib/rip-live";
import RecentPulls, { type Opening } from "@/components/RecentPulls";

export const metadata: Metadata = { title: "Recent Pulls · FLETCHER" };
export const dynamic = "force-dynamic"; // the feed is live — never serve a stale build

/* The Pulls tab — the live feed of packs ripped on FLETCHER, full-page. Same rows
   and same card modal as the gacha panel's sidebar feed (RecentPulls). */
export default async function PullsPage() {
  const recent: Opening[] = await fetchRecentOpenings(process.env.NEXT_PUBLIC_WORKER_URL ?? "");

  return (
    <div className="sc-container pulls-page">
      <div className="gacha-recent-head pulls-head">
        <span className="cc-reddot" />
        Recent Pulls
      </div>
      <RecentPulls recent={recent} />
    </div>
  );
}
