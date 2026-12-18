"use client";

// Redeem ONE card: shipping details -> CC's own bill -> pay in USDG -> the mirror is escrowed
// and the owner posts the slab by hand.
//
// The price shown here is DISPLAY ONLY. /redeem re-quotes server-side from the same table and
// returns its own number, and that's what redeemLive() deposits — so a tampered client can't
// buy free shipping, and the user is never charged something we didn't record.

import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { useSignMessage } from "wagmi";
import { useScalpers } from "@/components/providers";
import { useRipLive } from "@/lib/useRipLive";
import { ripLiveConfig, fetchRedeemQuote, type RedeemQuote, type RedeemShip } from "@/lib/rip-live";
import UsdcLogo from "@/components/UsdcLogo";

// The regions the worker prices by name (domain/shipping.ts). Anything not listed still quotes —
// as RestOfWorld, the dearest tier — so the picker is a convenience, not a gate.
const COUNTRIES = [
  "United States", "Canada", "United Kingdom", "Ireland", "France", "Germany", "Spain", "Italy",
  "Netherlands", "Belgium", "Portugal", "Switzerland", "Austria", "Denmark", "Sweden", "Norway",
  "Finland", "Poland", "Czechia", "Greece", "Hungary", "Romania", "Australia", "New Zealand",
];

const field: React.CSSProperties = {
  width: "100%",
  background: "rgba(255,255,255,0.03)",
  border: "1px solid var(--sc-border-hi, #283150)",
  borderRadius: 12,
  padding: "11px 14px",
  color: "#fff",
  fontSize: 13.5,
};
const label: React.CSSProperties = { fontSize: 11.5, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--sc-text-dim)", marginBottom: 6, display: "block" };
const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function RedeemPage() {
  const { mint } = useParams<{ mint: string }>();
  const router = useRouter();
  const { user, walletConnected } = useScalpers();
  const { redeemLive } = useRipLive();
  const { signMessageAsync } = useSignMessage();

  const card = useMemo(() => user.collection.find((c) => c.mint === mint), [user.collection, mint]);

  const [ship, setShip] = useState<RedeemShip>({ fullName: "", country: "United States", streetAddress: "", city: "", state: "", apartment: "", zip: "", phone: "", email: "" });
  const [quote, setQuote] = useState<RedeemQuote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [phase, setPhase] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<{ id: string; total: number } | null>(null);

  const set = (k: keyof RedeemShip) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setShip((s) => ({ ...s, [k]: e.target.value }));

  // Re-price whenever the country changes: the region base rate is the biggest lever after the 2%.
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg || !card) return;
    let cancelled = false;
    setQuoting(true);
    fetchRedeemQuote(cfg.workerUrl, card.valueUsd, ship.country)
      .then((q) => !cancelled && setQuote(q))
      .catch(() => !cancelled && setQuote(null))
      .finally(() => !cancelled && setQuoting(false));
    return () => {
      cancelled = true;
    };
  }, [card, ship.country]);

  const required = ship.fullName.trim().length >= 2 && ship.streetAddress.trim().length >= 4 && !!ship.city.trim() && !!ship.state.trim() && !!ship.country;
  const busy = phase === "approving" || phase === "depositing" || phase === "processing";

  const submit = useCallback(async () => {
    if (!card?.mirrorTokenId || !quote) return;
    setErr(null);
    try {
      const r = await redeemLive(
        { mint: card.mint, mirrorTokenId: card.mirrorTokenId, name: card.name, valueUsd: card.valueUsd },
        ship,
        (msg) => signMessageAsync({ message: msg }),
        (p) => setPhase(p)
      );
      if (r.status === "manual_review") {
        // Paid, but the mirror didn't move. Say so plainly rather than claiming success —
        // the owner has to resolve it before anything ships.
        setErr("Your payment landed but we couldn't lock the card automatically. Support has been alerted — nothing will ship until it's resolved, and you won't be charged twice.");
        setPhase(null);
        return;
      }
      setDone({ id: r.id, total: r.quote.totalUsd });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setPhase(null);
    }
  }, [card, quote, ship, redeemLive, signMessageAsync]);

  if (!walletConnected) {
    return (
      <div className="sc-container" style={{ paddingTop: 60, maxWidth: 520 }}>
        <h2>Redeem</h2>
        <p className="dim">Connect your wallet to redeem a card.</p>
      </div>
    );
  }

  if (!card) {
    return (
      <div className="sc-container" style={{ paddingTop: 60, maxWidth: 520 }}>
        <h2>Card not found</h2>
        <p className="dim" style={{ marginBottom: 16 }}>
          This card isn’t in your collection — it may have been sold, gifted, or transferred.
        </p>
        <Link className="sc-btn" href="/inventory">Back to inventory</Link>
      </div>
    );
  }

  if (done) {
    return (
      <div className="sc-container" style={{ paddingTop: 60, maxWidth: 520 }}>
        <h2 style={{ marginBottom: 8 }}>Redemption filed</h2>
        <p className="dim" style={{ marginBottom: 8, lineHeight: 1.6 }}>
          Paid <strong>${money(done.total)}</strong> — your <strong>{card.name}</strong> is locked and queued to ship.
          We handle the Collector Crypt withdrawal by hand, so allow a few days before tracking appears.
        </p>
        <p className="mono dim" style={{ fontSize: 12, marginBottom: 18 }}>{done.id}</p>
        <Link className="sc-btn" href="/inventory">Back to inventory</Link>
      </div>
    );
  }

  if (!card.mirrorTokenId) {
    return (
      <div className="sc-container" style={{ paddingTop: 60, maxWidth: 520 }}>
        <h2>Not redeemable yet</h2>
        <p className="dim" style={{ marginBottom: 16 }}>This card has no mirror on Robinhood Chain yet — try again shortly.</p>
        <Link className="sc-btn" href="/inventory">Back to inventory</Link>
      </div>
    );
  }

  return (
    <div className="sc-container" style={{ paddingTop: 32, paddingBottom: 60, maxWidth: 640 }}>
      <button className="sc-btn" style={{ marginBottom: 18, padding: "6px 12px", fontSize: 12.5 }} onClick={() => router.back()}>
        ← Back
      </button>

      <h2 style={{ margin: "0 0 6px" }}>Redeem physical card</h2>
      <p className="dim" style={{ fontSize: 13.5, lineHeight: 1.6, margin: "0 0 22px" }}>
        We burn the wrapper and Collector Crypt posts the real graded slab to you. You pay CC’s own fee —
        FLETCHER adds nothing on top.
      </p>

      {/* the card being redeemed — never let someone redeem blind */}
      <div className="sc-panel" style={{ display: "flex", gap: 14, alignItems: "center", padding: 14, marginBottom: 22 }}>
        {card.image && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={card.image} alt="" style={{ width: 52, height: 72, objectFit: "cover", borderRadius: 6, flex: "none" }} />
        )}
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{card.name}</div>
          <div className="dim" style={{ fontSize: 12.5 }}>
            {card.grade || "—"} · insured ${money(card.valueUsd)}
          </div>
        </div>
      </div>

      <div style={{ display: "grid", gap: 14, marginBottom: 22 }}>
        <div>
          <span style={label}>Full name</span>
          <input style={field} value={ship.fullName} onChange={set("fullName")} maxLength={120} placeholder="As it should appear on the parcel" />
        </div>
        <div>
          <span style={label}>Country</span>
          <select style={field} value={ship.country} onChange={set("country")}>
            {COUNTRIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
            <option value="Other">Elsewhere</option>
          </select>
        </div>
        <div>
          <span style={label}>Street address</span>
          <input style={field} value={ship.streetAddress} onChange={set("streetAddress")} maxLength={200} />
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div>
            <span style={label}>Apartment <span style={{ opacity: 0.5 }}>(optional)</span></span>
            <input style={field} value={ship.apartment} onChange={set("apartment")} maxLength={80} />
          </div>
          <div>
            <span style={label}>ZIP / Postcode</span>
            <input style={field} value={ship.zip} onChange={set("zip")} maxLength={20} />
          </div>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div>
            <span style={label}>City</span>
            <input style={field} value={ship.city} onChange={set("city")} maxLength={80} />
          </div>
          <div>
            <span style={label}>State / Region</span>
            <input style={field} value={ship.state} onChange={set("state")} maxLength={80} />
          </div>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div>
            <span style={label}>Phone <span style={{ opacity: 0.5 }}>(optional)</span></span>
            <input style={field} value={ship.phone} onChange={set("phone")} maxLength={40} />
          </div>
          <div>
            <span style={label}>Email <span style={{ opacity: 0.5 }}>(optional)</span></span>
            <input style={field} value={ship.email} onChange={set("email")} maxLength={200} placeholder="For tracking" />
          </div>
        </div>
      </div>

      {/* CC's bill, itemised — the whole point is that the user can see we add nothing */}
      <div className="sc-panel" style={{ padding: "16px 18px", marginBottom: 18 }}>
        <div style={{ ...label, marginBottom: 12 }}>Collector Crypt’s fee</div>
        {quoting && !quote ? (
          <div className="dim" style={{ fontSize: 13 }}>Pricing…</div>
        ) : quote ? (
          <>
            {[
              ["Vault withdrawal (2% of insured value)", quote.withdrawFeeUsd],
              [`Shipping · ${quote.region}`, quote.shippingUsd],
              ...(quote.signatureUsd ? ([["Signature on delivery", quote.signatureUsd]] as [string, number][]) : []),
              ...(quote.insuranceUsd ? ([["Insurance (0.5%, over $5,000)", quote.insuranceUsd]] as [string, number][]) : []),
            ].map(([k, v]) => (
              <div key={k as string} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 7 }}>
                <span className="dim">{k}</span>
                <span className="mono">${money(v as number)}</span>
              </div>
            ))}
            <div style={{ height: 1, background: "var(--sc-border)", margin: "12px 0" }} />
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontWeight: 700, fontSize: 13.5 }}>Total</span>
              <span style={{ display: "flex", alignItems: "center", gap: 7, fontFamily: "var(--font-mono, monospace)", fontWeight: 700, fontSize: 19 }}>
                <UsdcLogo size={16} /> {money(quote.totalUsd)} <span style={{ fontSize: 12, opacity: 0.6 }}>USDG</span>
              </span>
            </div>
            <p className="dim" style={{ fontSize: 11.5, margin: "10px 0 0", lineHeight: 1.5 }}>
              FLETCHER’s fee is $0 — this is what CC charges to withdraw and ship. Your card is locked as
              soon as you pay, and can’t be sold or listed after that.
            </p>
          </>
        ) : (
          <div className="dim" style={{ fontSize: 13 }}>Couldn’t reach the pricing service — try again in a moment.</div>
        )}
      </div>

      {err && <p style={{ color: "var(--sc-red)", fontSize: 12.5, margin: "0 0 12px", lineHeight: 1.5 }}>{err}</p>}

      <button className="sc-btn-primary" style={{ width: "100%" }} disabled={!required || !quote || busy} onClick={submit}>
        {phase === "approving"
          ? "Approve in wallet…"
          : phase === "depositing"
            ? "Confirm payment…"
            : phase === "processing"
              ? "Locking your card…"
              : quote
                ? `Pay $${money(quote.totalUsd)} and redeem`
                : "Redeem"}
      </button>
      {!required && (
        <p className="dim" style={{ fontSize: 11.5, margin: "10px 0 0", textAlign: "center" }}>
          Fill in name, street, city, state and country to continue.
        </p>
      )}
    </div>
  );
}
