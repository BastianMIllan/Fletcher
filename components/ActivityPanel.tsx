"use client";

import { useMemo, useState, type ReactElement } from "react";
import type { RipStatus, SellEvent, MemberListing } from "@/lib/rip-live";
import { getMachine, usd } from "@/lib/engine";
import UsdcLogo from "./UsdcLogo";

type Filter = "all" | "kept" | "sold";

type EvtType = "kept" | "turbo" | "sell" | "list" | "msold";

// One normalized row for the timeline — a rip OR an instant sell.
type Row = {
  id: string;
  type: EvtType;
  at?: number;
  sold: boolean; // turbo auto-sell or instant sell (green) vs kept (red) — drives the accent
  label: string;
  sub: string;
  meta: string;
  paid?: number; // what the user paid (rips only)
  got: number; // value received (cash for sells/turbo, card value for keeps)
};

// KEPT a graded card → a graded-slab icon (label bar + card).
const SlabIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round">
    <rect x="5" y="2.5" width="14" height="19" rx="2" />
    <path d="M5 7h14" />
    <rect x="8.5" y="10" width="7" height="7.5" rx="1" />
  </svg>
);
// TURBO auto-sell → a lightning bolt (turbo mode).
const BoltIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" stroke="none">
    <path d="M13.5 2 4 13.2h5.6L8.8 22 20 9.4h-5.8z" />
  </svg>
);
// INSTANT SELL → cash out: a coin with an outgoing arrow.
const CashOutIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="9" cy="13" r="6" />
    <path d="M9 10.5v5M7 13h4" />
    <path d="M16 5l4 4-4 4M20 9h-7" />
  </svg>
);
// LISTED on the marketplace → a price tag.
const TagIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20.6 13.4 12 22 2 12V2h10l8.6 8.6a2 2 0 0 1 0 2.8z" />
    <circle cx="7.5" cy="7.5" r="1.6" fill="currentColor" stroke="none" />
  </svg>
);
const EVT_ICON: Record<EvtType, () => ReactElement> = { kept: SlabIcon, turbo: BoltIcon, sell: CashOutIcon, list: TagIcon, msold: CashOutIcon };

function dayLabel(ts?: number): string {
  if (!ts) return "Earlier";
  const d = new Date(ts);
  const now = new Date();
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: d.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}
const timeLabel = (ts?: number) =>
  ts ? new Date(ts).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : "";

// The user's movement history — a full-height rail beside the collection, styled as a
// timeline grouped by day. Every rip outcome comes from the worker's durable records;
// listings/sales join the feed when the marketplace backend lands.
export default function ActivityPanel({
  rips,
  sells = [],
  listings = [],
  emptyText = "Your moves show up here — packs ripped, cards kept, turbo sells, listings.",
}: {
  rips: RipStatus[];
  sells?: SellEvent[];
  listings?: MemberListing[];
  /** Override for public profiles — the default copy is second-person ("Your moves…"). */
  emptyText?: string;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [expanded, setExpanded] = useState(false);

  const events = useMemo(() => {
    const ripRows: Row[] = rips.map((r) => {
      const sold = r.state === "auto_sold";
      const name = typeof r.card?.name === "string" ? r.card.name : "Graded card";
      const machine = r.machineSlug ? getMachine(r.machineSlug)?.name ?? r.machineSlug : undefined;
      const got = sold ? r.card?.autoSoldUsd ?? 0 : r.card?.insuredUsd ?? 0;
      return {
        id: r.id ?? `${name}-${r.at}`,
        type: (sold ? "turbo" : "kept") as EvtType,
        at: r.at,
        sold,
        label: sold ? "Turbo · instantly sold" : "Pack ripped · kept",
        sub: name + (!sold && r.mirror?.tokenId ? ` · Mirror #${r.mirror.tokenId}` : ""),
        meta: `${r.paidUsd !== undefined ? `Paid ${usd(r.paidUsd, 2)} · ` : ""}${sold ? `${usd(got, 2)} cash back` : `card value ${usd(got)}`}${machine ? ` · ${machine}` : ""}`,
        paid: r.paidUsd,
        got,
      };
    });
    const sellRows: Row[] = sells
      .filter((s) => s.state === "completed")
      .map((s) => ({
        id: s.id,
        type: "sell" as EvtType,
        at: s.at,
        sold: true,
        label: "Instant sell · paid out",
        sub: s.cardName ?? "Graded card",
        meta: `Sold back to Collector Crypt · ${usd(s.payoutUsd, 2)} USDC`,
        got: s.payoutUsd,
      }));
    // Member listings: every listing is a "Listed" event, and a sold one ALSO gets a
    // "Sold · marketplace" event (the money story: ask in, payout out).
    const listRows: Row[] = listings.flatMap((l): Row[] => {
      const name = l.name ?? "Graded card";
      const rows: Row[] = [
        {
          id: `list-${l.cardMint}-${l.listedAt}`,
          type: "list" as EvtType,
          at: l.listedAt,
          sold: false,
          label: "Listed for sale",
          sub: name,
          meta: `Asking ${usd(l.priceUsd)} · live on FLETCHER + Collector Crypt`,
          got: 0,
        },
      ];
      if (l.status === "sold_paid" || l.status === "sold_pending_payout") {
        const paidOut = l.status === "sold_paid";
        rows.push({
          id: `msold-${l.cardMint}-${l.soldAt ?? l.listedAt}`,
          type: "msold" as EvtType,
          at: l.soldAt ?? l.listedAt,
          sold: true,
          label: paidOut ? "Sold on marketplace · paid out" : "Sold on marketplace · payout on the way",
          sub: name,
          meta: `Your ask ${usd(l.priceUsd)} · USDC ${paidOut ? "paid to your wallet" : "arriving shortly"}`,
          got: l.priceUsd,
        });
      }
      return rows;
    });
    const merged = [...ripRows, ...sellRows, ...listRows].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).reverse();
    return merged.filter((r) => (filter === "all" ? true : filter === "sold" ? r.sold : !r.sold));
  }, [rips, sells, listings, filter]);

  const visible = expanded ? events : events.slice(0, 8);

  const groups: { label: string; items: Row[] }[] = [];
  for (const e of visible) {
    const label = dayLabel(e.at);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(e);
    else groups.push({ label, items: [e] });
  }

  return (
    <aside className="inv-activity">
      <div className="inv-activity-head">
        <span>Recent Activity</span>
        <select className="inv-activity-filter" value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
          <option value="all">All activity</option>
          <option value="kept">Kept cards</option>
          <option value="sold">Turbo sells</option>
        </select>
      </div>

      {events.length === 0 ? (
        <div className="inv-activity-empty dim">{emptyText}</div>
      ) : (
        <div className="inv-activity-list">
          {groups.map((g, gi) => (
            <div key={`${g.label}-${gi}`}>
              <div className="inv-activity-day">{g.label}</div>
              {g.items.map((r) => {
                const time = timeLabel(r.at);
                const net = r.paid !== undefined ? r.got - r.paid : undefined;
                const Icon = EVT_ICON[r.type];
                return (
                  <div className="inv-activity-row" key={r.id}>
                    <div className={`inv-activity-ico is-${r.type}`}>
                      <Icon />
                    </div>
                    <div className="inv-activity-main">
                      <div className="inv-activity-label">{r.label}</div>
                      <div className="inv-activity-sub">{r.sub}</div>
                      <div className="inv-activity-meta">{r.meta}</div>
                    </div>
                    <div className="inv-activity-right">
                      {r.type === "list" ? null : net !== undefined ? (
                        <div className={`inv-activity-net ${net >= 0 ? "is-up" : "is-down"}`}>
                          {net >= 0 ? "+" : "−"}
                          {usd(Math.abs(net), 2)} <UsdcLogo size={11} />
                        </div>
                      ) : (
                        <div className="inv-activity-net is-up">
                          +{usd(r.got, 2)} <UsdcLogo size={11} />
                        </div>
                      )}
                      {time && <div className="inv-activity-time">{time}</div>}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}

      {events.length > 8 && !expanded && (
        <button className="inv-activity-more" onClick={() => setExpanded(true)}>
          View full activity
        </button>
      )}
    </aside>
  );
}
