"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import type { CcListing } from "@/lib/cc-market";
import UsdcLogo from "./UsdcLogo";
import { useScalpers, MARKET_LIVE } from "./providers";
import { ripLiveConfig, fetchMyOffers, type OfferStatus } from "@/lib/rip-live";
import type { RipLivePhase } from "@/lib/useRipLive";

// Offers gate — separate switch from buying; flips on after the first supervised live offer.
export const OFFERS_LIVE = process.env.NEXT_PUBLIC_OFFERS_LIVE === "1";

// Same 3D card stage the gacha reveal uses — front/back textures, drag-to-rotate.
const Card3D = dynamic(() => import("./Card3D"), {
  ssr: false,
  loading: () => (
    <div className="cm-loading">
      <span className="cm-spinner" />
    </div>
  ),
});

const money = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
function shortId(s: string | undefined, n = 5): string {
  if (!s) return "—";
  return s.length > n * 2 ? `${s.slice(0, n)}…${s.slice(-n)}` : s;
}

type Row = [string, string];

// Collapsible data section — identical look to the gacha CardModal.
function Section({ title, rows, open = false }: { title: string; rows: Row[]; open?: boolean }) {
  const [o, setO] = useState(open);
  if (!rows.length) return null;
  return (
    <div className="cm-sec">
      <button className="cm-sec-head" onClick={() => setO(!o)}>
        <span>{title}</span>
        <span className="cm-sec-tog">{o ? "−" : "+"}</span>
      </button>
      {o && (
        <div className="cm-sec-body">
          {rows.map(([k, v]) => (
            <div className="cm-row" key={k}>
              <span className="cm-k">{k}</span>
              <span className="cm-v">{v}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function CcCardModal({
  listing,
  onClose,
  mode = "buy",
  onList,
  onSell,
  onBuy,
  onOffer,
}: {
  listing: CcListing;
  onClose: () => void;
  mode?: "buy" | "list";
  onList?: (priceUsd: number) => void;
  onSell?: () => void;
  onBuy?: (listing: CcListing) => void; // wired when the real marketplace buy saga ships
  onOffer?: (amountUsd: number) => void;
}) {
  const [offer, setOffer] = useState("");
  const [placed, setPlaced] = useState(false);
  const [listPrice, setListPrice] = useState(String(Math.round(listing.priceUsd)));
  const { launched, buyListingLive, makeOfferLive, cancelOfferLive, user } = useScalpers();

  // Live offer state for THIS card: an in-flight placement, an error, or an already-open offer.
  const [offerPhase, setOfferPhase] = useState<RipLivePhase | null>(null);
  const [offerErr, setOfferErr] = useState<string | null>(null);
  const [myOffer, setMyOffer] = useState<OfferStatus | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);
  useEffect(() => {
    if (!OFFERS_LIVE || !user.address) return;
    const cfg = ripLiveConfig();
    if (!cfg) return;
    void fetchMyOffers(cfg.workerUrl, user.address as `0x${string}`).then((os) =>
      setMyOffer(os.find((o) => o.cardMint === listing.mint && o.state === "open") ?? null)
    );
  }, [user.address, listing.mint, placed]);

  const runOffer = async () => {
    setOfferErr(null);
    try {
      const final = await makeOfferLive(listing, offerNum, (p) => setOfferPhase(p));
      if (final.state === "open") setPlaced(true);
      else if (final.status === "manual") setOfferErr("Your deposit went through — the offer needs a quick manual check. Nothing is lost.");
      else setOfferErr(final.error ?? "The offer is still processing — your funds are safe.");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/user rejected|user denied|rejected the request/i.test(msg)) return; // clean cancel
      setOfferErr(msg);
    } finally {
      setOfferPhase(null);
    }
  };

  const runCancelOffer = async () => {
    if (!myOffer?.id) return;
    setCancelBusy(true);
    setOfferErr(null);
    try {
      await cancelOfferLive({ id: myOffer.id, cardMint: listing.mint });
      setMyOffer(null);
      setPlaced(false);
    } catch (e) {
      setOfferErr(e instanceof Error ? e.message : String(e));
    } finally {
      setCancelBusy(false);
    }
  };

  // Live buy progress (marketplace). Mirrors the rip flow's phases.
  const [buyPhase, setBuyPhase] = useState<RipLivePhase | null>(null);
  const [buyErr, setBuyErr] = useState<string | null>(null);
  const [bought, setBought] = useState(false);
  const buyBusy = buyPhase !== null;
  const PHASE_LABEL: Record<RipLivePhase, string> = {
    swapping: "Swapping to USDG…",
    approving: "Approve in your wallet…",
    depositing: "Confirm the payment…",
    processing: "Buying your card…",
    done: "Finishing up…",
    manual: "Finishing up…",
    error: "Finishing up…",
  };
  const runBuy = async () => {
    setBuyErr(null);
    try {
      const final = await buyListingLive(listing, (p) => setBuyPhase(p));
      if (final.status === "done") setBought(true);
      else if (final.status === "manual")
        setBuyErr("Your payment went through — the card needs a quick manual check on our side. Nothing is lost.");
      else setBuyErr(final.error ?? "Still processing — your funds are safe; your card will appear in your inventory shortly.");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/user rejected|user denied|rejected the request/i.test(msg)) return; // clean cancel
      setBuyErr(`The buy hit a snag: ${msg}. If your payment went through, the card will appear in your inventory.`);
    } finally {
      setBuyPhase(null);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [onClose]);

  const d = listing.detail ?? {};
  const isOurs = listing.source === "scalpers";
  // Buyable = member resales (internal Robinhood Chain settlement: mirror transfer + direct payout,
  // settles in seconds) OR external CC cards that are USDC-priced and CC-escrowed.
  const usdcPriced = (listing.currency || "USDC").toUpperCase() === "USDC";
  const ccEscrowed = !d.marketplace || d.marketplace === "CC";
  const memberSettleable = isOurs && !!listing.mirrorTokenId && !!listing.sellerBase;
  const buyable = isOurs ? memberSettleable : usdcPriced && ccEscrowed;
  const notBuyableWhy = isOurs
    ? "This listing can't settle right now — refresh the marketplace"
    : !usdcPriced
      ? "Priced in SOL on Collector Crypt — USDC buys only for now"
      : "Escrowed on an external marketplace — not buyable here yet";

  const grading: Row[] = (
    [
      ["Grading Company", listing.gradingCompany],
      ["Grade", listing.grade && listing.grade !== "—" ? listing.grade : undefined],
      ["Cert / Grading ID", d.gradingId],
      ["Centering", d.centering],
      ["Corners", d.corners],
      ["Edges", d.edges],
      ["Surface", d.surface],
      ["Authenticated", d.authenticated ? "Yes" : undefined],
      ["Autographed", d.autographed ? "Yes" : undefined],
    ] as [string, string | undefined][]
  ).filter((r): r is Row => Boolean(r[1]));

  const cardRows: Row[] = (
    [
      ["Set", d.set],
      ["Year", d.year],
      ["Serial #", d.serial],
      ["Language", d.language],
      ["Category", listing.category],
      ["Type", d.type],
    ] as [string, string | undefined][]
  ).filter((r): r is Row => Boolean(r[1]));

  const vault: Row[] = (
    [
      ["Custodian", d.vault],
      ["Vault ID", d.vaultId ? shortId(d.vaultId, 6) : undefined],
      ["Location", d.location],
    ] as [string, string | undefined][]
  ).filter((r): r is Row => Boolean(r[1]));

  const chain: Row[] = (
    [
      ["Mint", listing.mint ? shortId(listing.mint, 5) : undefined],
      ["Blockchain", d.blockchain ?? "Solana"],
      ["Status", d.status],
      ["Listed on", isOurs ? "FLETCHER (Robinhood Chain)" : "Collector Crypt"],
      ["Escrow", d.marketplace === "ME" ? "Magic Eden (M2)" : d.marketplace],
      ["Owner", d.ownerName],
      ["Owner wallet", d.ownerWallet ? shortId(d.ownerWallet, 4) : undefined],
      ["Standing offers", listing.offers ? String(listing.offers) : undefined],
    ] as [string, string | undefined][]
  ).filter((r): r is Row => Boolean(r[1]));

  const offerNum = Number(offer);
  const offerValid = offerNum > 0;

  return (
    <div className="cm-overlay" onClick={onClose}>
      <div className="cm" onClick={(e) => e.stopPropagation()}>
        <div className="cm-head">
          <span>{mode === "list" ? "List your card" : isOurs ? "Member resale" : "Collector Crypt listing"}</span>
          <button className="cm-x" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <div className="cm-body">
          <div className="cm-stage">
            <Card3D front={listing.image} back={listing.back} />
            <span className="hud-frame" />
            <span className="cm-hint">drag to rotate</span>
          </div>

          <div className="cm-info">
            {d.authenticated && (
              <div className="cm-auth">
                <span className="cm-check">✓</span> Guaranteed Authenticity
              </div>
            )}
            <h3 className="cm-name">{listing.name}</h3>

            <div className="cm-value">
              <div>
                <div className="cm-value-lbl">Insured Value</div>
                <div className="cm-value-num">
                  <UsdcLogo size={20} />
                  {money(listing.insuredUsd)}
                </div>
                {listing.mint && <div className="cm-token">Mint: {shortId(listing.mint, 5)}</div>}
              </div>
              {listing.mint && (
                <a
                  className="cm-view"
                  href={`https://solscan.io/token/${listing.mint}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  View on-chain ↗
                </a>
              )}
            </div>

            {/* ---- list (inventory) ---- */}
            {mode === "list" && (
              <div className="cc-act">
                <label className="cc-list-lbl">Your asking price</label>
                <div className="cc-amt">
                  <input
                    className="cc-amt-input"
                    inputMode="decimal"
                    placeholder={money(Math.round(listing.insuredUsd))}
                    value={listPrice}
                    onChange={(e) => setListPrice(e.target.value.replace(/[^0-9.]/g, ""))}
                  />
                  <span className="cc-amt-suffix">
                    <UsdcLogo size={18} /> USDC
                  </span>
                </div>
                <button
                  className="sc-btn-primary cc-buy-btn"
                  disabled={!(Number(listPrice) > 0)}
                  onClick={() => onList?.(Number(listPrice))}
                >
                  List{listPrice ? ` for ${money(Number(listPrice))}` : ""} USDC
                </button>
                <div className="cc-list-2nd">
                  <button className="sc-btn" disabled={!launched} onClick={() => launched && onSell?.()}>
                    Instant sell · {money(Math.round(listing.insuredUsd * 0.85))}
                  </button>
                </div>
                <p className="cc-note">
                  Listing posts your mirror on the FLETCHER marketplace + lists the real card on Collector
                  Crypt&apos;s marketplace at your price; buyers can buy now or make an offer.
                </p>
              </div>
            )}

            {/* ---- buy / make-an-offer (marketplace) ---- */}
            {mode === "buy" && (
              <div className="cc-act">
              <div className="cc-pay">
                <div className="cc-pay-row">
                  <span>
                    {isOurs ? "Member ask" : "CC ask"}
                    {listing.currency === "SOL" ? ` · ${listing.priceRaw} SOL` : ""}
                  </span>
                  <b>
                    <UsdcLogo size={13} /> {money(listing.priceUsd)}
                  </b>
                </div>
                <div className="cc-pay-row cc-pay-total">
                  <span>You pay</span>
                  <b>
                    <UsdcLogo size={15} /> {money(listing.buyUsd)}
                  </b>
                </div>
              </div>

              <button
                className="sc-btn-primary cc-buy-btn"
                disabled={!MARKET_LIVE || !buyable || buyBusy || bought}
                title={MARKET_LIVE && !buyable ? notBuyableWhy : undefined}
                onClick={() => MARKET_LIVE && buyable && (onBuy ? onBuy(listing) : runBuy())}
              >
                {bought
                  ? "✓ Bought — it's in your inventory"
                  : buyPhase
                    ? PHASE_LABEL[buyPhase]
                    : !MARKET_LIVE
                      ? "Buying coming soon"
                      : buyable
                        ? `Buy for ${money(listing.buyUsd)} USDC`
                        : notBuyableWhy}
              </button>

              <div className="cc-or">
                <span>or make an offer</span>
              </div>

              {myOffer ? (
                <div className="cc-offer" style={{ alignItems: "center" }}>
                  <p className="cc-note cc-note-ok" style={{ flex: 1, margin: 0 }}>
                    Your offer of {money(myOffer.priceUsd ?? 0)} USDC is open — escrowed until the seller
                    accepts or you cancel.
                  </p>
                  <button className="sc-btn cc-offer-btn" disabled={cancelBusy} onClick={runCancelOffer}>
                    {cancelBusy ? "Cancelling…" : "Cancel offer"}
                  </button>
                </div>
              ) : (
                <div className="cc-offer">
                  <div className="cc-amt">
                    <input
                      className="cc-amt-input"
                      inputMode="decimal"
                      placeholder={money(Math.max(1, Math.round(listing.priceUsd * 0.9)))}
                      value={offer}
                      disabled={!OFFERS_LIVE || !buyable || isOurs || offerPhase !== null}
                      onChange={(e) => {
                        setOffer(e.target.value.replace(/[^0-9.]/g, ""));
                        setPlaced(false);
                      }}
                    />
                    <span className="cc-amt-suffix">
                      <UsdcLogo size={18} /> USDC
                    </span>
                  </div>
                  <button
                    className="sc-btn cc-offer-btn"
                    disabled={!OFFERS_LIVE || !buyable || isOurs || !listing.ccId || !offerValid || offerNum >= listing.priceRaw || offerPhase !== null}
                    title={!OFFERS_LIVE ? undefined : isOurs ? "Member listings can be bought at ask" : !buyable ? notBuyableWhy : undefined}
                    onClick={() => OFFERS_LIVE && (onOffer ? onOffer(offerNum) : runOffer())}
                  >
                    {offerPhase ? PHASE_LABEL[offerPhase] : OFFERS_LIVE ? "Place Offer" : "Soon"}
                  </button>
                </div>
              )}

              {buyErr || offerErr ? (
                <p className="cc-note" style={{ color: "var(--sc-red)" }}>{buyErr ?? offerErr}</p>
              ) : bought ? (
                <p className="cc-note cc-note-ok">
                  ✓ Bought — the real card is vaulted on Solana and your mirror is minted on Robinhood Chain. It’s
                  in your inventory now.
                </p>
              ) : placed ? (
                <p className="cc-note cc-note-ok">
                  ✓ Offer of {money(offerNum)} USDC placed — your USDC is escrowed on-chain backing it.
                  If the seller accepts, the card lands in your inventory automatically; you can cancel
                  anytime from this card for a full refund.
                </p>
              ) : MARKET_LIVE ? (
                <p className="cc-note">
                  You pay in USDG on Robinhood Chain; the real card is bought + vaulted on Solana and your mirror is
                  minted on Robinhood Chain. Funds can take ~2 minutes. FLETCHER fronts nothing — your payment funds
                  the purchase.
                </p>
              ) : (
                <p className="cc-note">
                  Browsing is live. Buying any card with USDG — paid on Robinhood Chain, the real card vaulted on
                  Solana, your mirror minted on Robinhood Chain — is coming soon. FLETCHER fronts nothing; your
                  payment funds the purchase.
                </p>
              )}
            </div>
            )}

            <Section title="Grading" rows={grading} open />
            <Section title="Card" rows={cardRows} />
            <Section title="Vault & Custody" rows={vault} />
            <Section title="On-chain" rows={chain} />
          </div>
        </div>
      </div>
    </div>
  );
}
