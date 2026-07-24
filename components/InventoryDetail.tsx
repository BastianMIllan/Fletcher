"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Card } from "@/lib/types";
import { offersForCard } from "@/lib/offers";
import { buybackStatus, buybackPayout, buybackCapped, fmtCountdown } from "@/lib/engine";
import { MIRROR_CARD_ADDRESS } from "@/lib/rip-live";
import SellConfirm from "./SellConfirm";
import UsdcLogo from "./UsdcLogo";

const Card3D = dynamic(() => import("./Card3D"), {
  ssr: false,
  loading: () => (
    <div className="cm-loading">
      <span className="cm-spinner" />
    </div>
  ),
});

const shortAddr = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const ago = (s: number) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`);
const money = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
const shortId = (s: string | undefined, n = 5) =>
  !s ? "—" : s.length > n * 2 ? `${s.slice(0, n)}…${s.slice(-n)}` : s;

type Row = [string, string];
function DetailCol({ title, rows, footer }: { title: string; rows: Row[]; footer?: ReactNode }) {
  if (!rows.length && !footer) return null;
  return (
    <div className="inv-col">
      <div className="inv-col-head">{title}</div>
      {rows.map(([k, v]) => (
        <div className="inv-col-row" key={k}>
          <span className="inv-col-k">{k}</span>
          <span className="inv-col-v">{v}</span>
        </div>
      ))}
      {footer && <div className="inv-col-foot">{footer}</div>}
    </div>
  );
}

export default function InventoryDetail({
  card,
  listed,
  listedPriceUsd,
  onBack,
  onList,
  onDelist,
}: {
  card: Card;
  listed: boolean;
  listedPriceUsd?: number; // the live listing's ask — shown under "Live on the marketplace"
  onBack: () => void;
  onList: (priceUsd: number) => Promise<void> | void; // REAL listing — async, can fail honestly
  onDelist: () => void;
}) {
  const offers = useMemo(() => offersForCard(card), [card]);
  const [done, setDone] = useState<Record<string, boolean>>({});
  const [price, setPrice] = useState(String(Math.round(card.valueUsd)));
  const [tab, setTab] = useState<"details" | "offers">("details");
  const [showSell, setShowSell] = useState(false); // live instant-sell confirmation
  const [listBusy, setListBusy] = useState(false); // real listing in flight
  const [listErr, setListErr] = useState<string | null>(null);
  const [confirmList, setConfirmList] = useState(false); // "are you sure?" before the real listing
  // tick once a minute so the 72h buyback countdown stays fresh
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const bbTime = buybackStatus(card, now);
  // A 0% card came from a noBuyback machine (vintage): CC will never buy it back, so the
  // instant-sell column must read "not eligible" even inside the 72h window — never "$0.00".
  const noBuyback = (card.buybackPct ?? 85) === 0;
  const bb = noBuyback ? { ...bbTime, eligible: false, everEligible: false } : bbTime;
  const live = offers.filter((o) => !done[o.id]);
  const grade =
    card.grade || (card.gradeCompany && card.gradeNum ? `${card.gradeCompany} ${card.gradeNum}` : "—");
  const buybackPct = card.buybackPct ?? 85;
  const buyback = buybackPayout(card.valueUsd, buybackPct);
  const capped = buybackCapped(card.valueUsd, buybackPct);

  const grading: Row[] = (
    [
      ["Grading Company", card.gradeCompany],
      ["Grade", grade !== "—" ? grade : undefined],
      ["Cert / Grading ID", card.cert],
      ["Authenticated", "Yes"],
    ] as [string, string | undefined][]
  ).filter((r): r is Row => Boolean(r[1]));
  const cardRows: Row[] = (
    [
      ["Set", card.set],
      ["Year", card.year],
      ["Category", card.category],
      ["Rarity", card.rarity],
    ] as [string, string | undefined][]
  ).filter((r): r is Row => Boolean(r[1]));
  const chain: Row[] = (
    [
      ["Backing asset", card.mint ? shortId(card.mint, 6) : undefined],
      ["You hold", card.mirrorTokenId ? `Mirror #${card.mirrorTokenId}` : undefined],
      ["Status", listed ? "Listed" : "Vaulted"],
    ] as [string, string | undefined][]
  ).filter((r): r is Row => Boolean(r[1]));

  return (
    <div className="inv-detail">
      <button className="inv-back" onClick={onBack}>
        ← Back to inventory
      </button>

      <div className="inv-detail-grid">
        <div className="inv-detail-stage">
          {card.image ? (
            <Card3D front={card.image} back={card.back} />
          ) : (
            <div className="inv-ph inv-ph-lg" style={{ background: card.grad }}>
              <span className="inv-ph-glyph">{card.glyph}</span>
            </div>
          )}
          <span className="hud-frame" />
          {card.image && <span className="cm-hint">drag to rotate</span>}
        </div>

        <div className="inv-detail-side">
          <h2 className="cm-name">{card.name}</h2>

          <div className="inv-subline">
            <span className="inv-insured">
              <UsdcLogo size={15} /> {money(card.valueUsd)}
              <span className="inv-insured-lbl">insured value</span>
            </span>
          </div>

          <div className="inv-offers-tags">
            {grade !== "—" && <span className="inv-tag">{grade}</span>}
            {card.category && <span className="inv-tag">{card.category}</span>}
            <span className={`inv-tag ${listed ? "inv-tag-live" : ""}`}>
              {listed ? "● Listed" : "● Vaulted"}
            </span>
          </div>

          {/* ---- action panel ---- */}
          <div className="inv-panel inv-act-panel">
            <div className="inv-act-col">
              <div className="inv-act-head">
                <svg className="inv-act-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <circle cx="8" cy="8" r="5.6" />
                  <circle cx="8" cy="8" r="1.7" fill="currentColor" stroke="none" />
                </svg>
                List for sale
              </div>
              {listed ? (
                <>
                  <div className="inv-act-note">Live on the marketplace</div>
                  {listedPriceUsd !== undefined && (
                    <div className="inv-act-amt">
                      <UsdcLogo size={16} /> {money(listedPriceUsd)} <span className="inv-act-cur">USDC</span>
                    </div>
                  )}
                  <button className="sc-btn inv-delist-btn inv-act-btn" onClick={onDelist}>
                    Delist
                  </button>
                </>
              ) : (
                <>
                  <div className="cc-amt">
                    <input
                      className="cc-amt-input"
                      inputMode="decimal"
                      placeholder={money(Math.round(card.valueUsd))}
                      value={price}
                      onChange={(e) => setPrice(e.target.value.replace(/[^0-9.]/g, ""))}
                    />
                    <span className="cc-amt-suffix">
                      <UsdcLogo size={16} /> USDC
                    </span>
                  </div>
                  <button
                    className="sc-btn-primary inv-act-btn"
                    disabled={!(Number(price) > 0) || listBusy || !card.mirrorTokenId}
                    title={card.mirrorTokenId ? undefined : "This card has no mirror to list yet"}
                    onClick={() => {
                      setListErr(null);
                      setConfirmList(true);
                    }}
                  >
                    {listBusy ? "Listing…" : "List item"}
                  </button>
                  {listErr && (
                    <div className="inv-act-note" style={{ color: "var(--sc-red)" }}>
                      {listErr}
                    </div>
                  )}
                </>
              )}
            </div>

            <span className="inv-act-sep" />

            <div className="inv-act-col">
              <div className="inv-act-head">
                <svg className="inv-act-ic" viewBox="0 0 16 16" fill="currentColor">
                  <path d="M9 1 3.2 9.2H7l-.9 5.8L12.8 6.6H9z" />
                </svg>
                Instant sell
              </div>
              {bb.eligible ? (
                <>
                  <div className="inv-act-amt">
                    <UsdcLogo size={16} /> {money(buyback)} <span className="inv-act-cur">USDC</span>
                  </div>
                  <div className="inv-act-window">
                    CC buyback · {buybackPct}%{capped ? " · 40k cap" : ""} · {fmtCountdown(bb.msLeft)} left
                  </div>
                  <button
                    className="sc-btn inv-act-btn"
                    disabled={!card.mirrorTokenId}
                    title={card.mirrorTokenId ? undefined : "This card has no mirror to sell yet"}
                    onClick={() => card.mirrorTokenId && setShowSell(true)}
                  >
                    Sell now
                  </button>
                </>
              ) : (
                <>
                  <div className="inv-act-closed">
                    {noBuyback ? "No instant buyback" : bb.everEligible ? "Buyback window closed" : "Not buyback-eligible"}
                  </div>
                  <div className="inv-act-note">
                    {noBuyback
                      ? "This machine's cards have no CC buyback. List it on the marketplace to sell."
                      : bb.everEligible
                        ? "Past the 72h post-rip window — list it on the marketplace instead."
                        : "Only pack pulls qualify for CC's buyback. List it on the marketplace instead."}
                  </div>
                  <button className="sc-btn inv-act-btn" disabled aria-disabled>
                    Sell now
                  </button>
                </>
              )}
            </div>
          </div>

          {/* ---- redeem the real slab ----
              A full-width strip rather than a third column: .inv-act-panel is a hard
              `1fr 1px 1fr` grid (collector.css), and a third column would fight it and
              crush on mobile. Disabled while listed — a listed mirror is ListedBase, which
              the worker's Free-state check rejects; better to never offer it than to take
              the click and fail. */}
          <div className="inv-panel inv-redeem-strip">
            <div className="inv-redeem-copy">
              <div className="inv-act-head">
                <svg className="inv-act-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <path d="M2 5.5 8 2.5l6 3v5L8 13.5l-6-3z" />
                  <path d="M2 5.5 8 8.5l6-3M8 8.5v5" />
                </svg>
                Redeem physical card
              </div>
              <div className="inv-act-note">
                {listed
                  ? "Delist it first — a listed card can’t be shipped."
                  : "Burn the wrapper and have the real graded slab posted to you. You pay Collector Crypt’s own fee — we add nothing."}
              </div>
            </div>
            <a
              className={`sc-btn inv-act-btn inv-redeem-btn${!card.mirrorTokenId || listed ? " is-off" : ""}`}
              href={!card.mirrorTokenId || listed ? undefined : `/redeem/${card.mint}`}
              aria-disabled={!card.mirrorTokenId || listed}
              title={
                !card.mirrorTokenId
                  ? "This card has no mirror to redeem yet"
                  : listed
                    ? "Delist this card before redeeming it"
                    : undefined
              }
            >
              Redeem
            </a>
          </div>

          {/* ---- tabs: details / offers ---- */}
          <div className="inv-tabs">
            <button
              className={`inv-tab ${tab === "details" ? "on" : ""}`}
              onClick={() => setTab("details")}
            >
              Details
            </button>
            <button
              className={`inv-tab ${tab === "offers" ? "on" : ""}`}
              onClick={() => setTab("offers")}
            >
              Offers{live.length > 0 ? ` (${live.length})` : ""}
            </button>
          </div>

          <div className="inv-panel inv-data-panel">
          {tab === "details" ? (
            <div className="inv-detail-cols">
              <DetailCol title="Grading" rows={grading} />
              <DetailCol title="Card" rows={cardRows} />
              <DetailCol
                title="On-chain"
                rows={chain}
                footer={
                  card.mint || card.mirrorTokenId ? (
                    <span style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      {card.mint && (
                        <a
                          className="inv-onchain"
                          href={`https://solscan.io/token/${card.mint}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Backing asset ↗
                        </a>
                      )}
                      {card.mirrorTokenId && (
                        <a
                          className="inv-onchain"
                          href={`https://robinhoodchain.blockscout.com/token/${MIRROR_CARD_ADDRESS}/instance/${card.mirrorTokenId}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Your mirror ↗
                        </a>
                      )}
                    </span>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <div className="inv-tabpane">
              {!listed ? (
                <div className="inv-offers-empty dim">List this card to start receiving offers.</div>
              ) : live.length === 0 ? (
                <div className="inv-offers-empty dim">No offers on this card yet — when buyers bid, they show here.</div>
              ) : (
                <div className="inv-offers-list">
                  {live.map((o) => {
                    const pct = Math.round((o.amountUsd / Math.max(1, card.valueUsd)) * 100);
                    const tier = pct >= 92 ? "good" : pct >= 80 ? "mid" : "low";
                    return (
                      <div className="inv-offer-row" key={o.id}>
                        <div className="inv-offer-main">
                          <div className="inv-offer-amt">
                            <UsdcLogo size={15} /> {money(o.amountUsd)}
                          </div>
                          <div className="inv-offer-by">
                            {shortAddr(o.bidder)} · {ago(o.secs)} ago ·{" "}
                            <span className={`off-pct ${tier}`}>{pct}% of value</span>
                          </div>
                        </div>
                        <div className="inv-offer-acts">
                          <button
                            className="sc-btn-primary inv-offer-btn"
                            onClick={() => setDone((d) => ({ ...d, [o.id]: true }))}
                          >
                            Accept
                          </button>
                          <button
                            className="sc-btn inv-offer-btn"
                            onClick={() => setDone((d) => ({ ...d, [o.id]: true }))}
                          >
                            Pass
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          </div>
        </div>
      </div>

      {showSell && (
        <SellConfirm
          card={card}
          onClose={() => setShowSell(false)}
          onSold={onBack} // card left the collection — return to the inventory grid
        />
      )}

      {confirmList && (
        <div
          className="sc-sheet"
          onClick={listBusy ? undefined : () => setConfirmList(false)}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 1000,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "rgba(2,3,8,0.74)",
            backdropFilter: "blur(6px)",
            WebkitBackdropFilter: "blur(6px)",
            padding: 20,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "100%",
              maxWidth: 432,
              background: "var(--sc-surface-solid, #121522)",
              border: "1px solid var(--sc-border, #1b2030)",
              borderRadius: 18,
              padding: "24px 24px 20px",
              boxShadow: "0 26px 90px rgba(0,0,0,0.62)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 9, marginBottom: 13 }}>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 800,
                  letterSpacing: 1.4,
                  textTransform: "uppercase",
                  color: "var(--sc-red, #9aff00)",
                  border: "1px solid rgba(154, 255, 0,0.38)",
                  borderRadius: 999,
                  padding: "3px 10px",
                }}
              >
                List for sale
              </span>
            </div>
            <h3 style={{ fontSize: 19, fontWeight: 800, color: "#fff", margin: "0 0 9px", lineHeight: 1.3 }}>
              List {card.name} for {money(Number(price))} USDC?
            </h3>
            <p className="dim" style={{ fontSize: 13, lineHeight: 1.6, margin: "10px 0 18px" }}>
              Your first listing asks for a <b style={{ color: "#fff" }}>one-time marketplace approval</b>, then a
              quick free signature (it just proves it&apos;s you). The real card is listed on the marketplace at your
              price; it can take <b style={{ color: "#fff" }}>1–2 minutes</b> to appear. You can delist anytime.
            </p>
            <p className="dim" style={{ fontSize: 12.5, lineHeight: 1.6, margin: "-8px 0 18px" }}>
              Your card also sells on <b style={{ color: "#fff" }}>Collector Crypt&apos;s marketplace</b> — if it fills
              there, CC charges 2% (a ${money(Number(price))} ask pays you ${(Number(price) * 0.98).toFixed(2)}).
              Sales on FLETCHER pay your <b style={{ color: "#fff" }}>full ask</b>. Either way the USDC lands in this
              wallet automatically.
            </p>
            <div style={{ display: "flex", gap: 10 }}>
              <button
                type="button"
                disabled={listBusy}
                onClick={() => setConfirmList(false)}
                style={{
                  flex: "0 0 auto",
                  padding: "12px 20px",
                  borderRadius: 12,
                  background: "transparent",
                  border: "1px solid var(--sc-border-hi, #283150)",
                  color: "var(--sc-text-dim, #9aa3b8)",
                  fontWeight: 700,
                  fontSize: 13.5,
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button
                className="sc-btn-primary"
                style={{ flex: 1 }}
                disabled={listBusy}
                onClick={async () => {
                  setListErr(null);
                  setListBusy(true);
                  try {
                    await onList(Number(price));
                    setConfirmList(false);
                  } catch (e) {
                    setListErr(e instanceof Error ? e.message : String(e));
                    setConfirmList(false);
                  } finally {
                    setListBusy(false);
                  }
                }}
              >
                {listBusy ? "Listing…" : `List for ${money(Number(price))} USDC`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
