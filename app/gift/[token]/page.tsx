"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { useScalpers } from "@/components/providers";
import ConnectButton from "@/components/ConnectButton";
import { GiftIcon } from "@/components/GiftButton";
import XLinkModal from "@/components/XLinkModal";
import UsdcLogo from "@/components/UsdcLogo";
import { getMachine, packArt, usd } from "@/lib/engine";
import { ripLiveConfig, fetchGiftByToken, postGiftClaim, type GiftView } from "@/lib/rip-live";

const short = (a: string) => (a && a.length > 10 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

export default function GiftClaimPage() {
  const params = useParams<{ token: string }>();
  const token = String(params.token ?? "");
  const { user, walletConnected, openGift, phase } = useScalpers();

  const [gift, setGift] = useState<GiftView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [claimErr, setClaimErr] = useState<string | null>(null);
  const [showXLink, setShowXLink] = useState(false);

  const load = useCallback(async () => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    setGift(await fetchGiftByToken(cfg.workerUrl, token));
    setLoading(false);
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  // Once a wallet connects and the gift is unclaimed, try to bind it to this wallet. The worker
  // enforces the binding (open link / wallet-lock / X-handle-lock); a rejection surfaces below.
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg || !walletConnected || !user.address || !gift?.found || gift.status !== "unclaimed") return;
    void postGiftClaim(cfg.workerUrl, token, user.address as `0x${string}`).then((r) => {
      if (!r.ok) setClaimErr(r.error ?? "couldn't claim this gift");
      else setClaimErr(null);
      void load();
    });
  }, [walletConnected, user.address, gift?.found, gift?.status, token, load]);

  const machine = gift?.machineSlug ? getMachine(gift.machineSlug) : undefined;
  const art = gift?.machineSlug ? packArt(gift.machineSlug).front : "/pack-grail-front.png";
  const mine = !!gift?.claimedBy && gift.claimedBy.toLowerCase() === user.address.toLowerCase();
  const xBound = gift?.boundXHandle;
  const walletBound = gift?.boundWallet;

  const onOpen = async () => {
    if (!gift?.machineSlug) return;
    setErr(null);
    setBusy(true);
    try {
      await openGift(token, gift.machineSlug); // drives the global reveal cinematic
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      void load();
    }
  };

  const center: React.CSSProperties = { maxWidth: 460, margin: "0 auto", padding: "56px 20px 80px", textAlign: "center" };

  if (loading) {
    return (
      <div style={center}>
        <p className="dim">Loading your gift…</p>
      </div>
    );
  }
  if (!gift?.found) {
    return (
      <div style={center}>
        <div className="gift-claim-kick">
          <GiftIcon size={13} /> Gift
        </div>
        <h1 className="gift-claim-title">This gift link isn&apos;t valid</h1>
        <p className="dim" style={{ marginTop: 8 }}>It may have expired or been mistyped. Ask the sender for a fresh link.</p>
      </div>
    );
  }

  const status = gift.status;
  const done = status === "opened" || status === "opening";
  const reclaimed = status === "reclaimed";
  const funding = status === "funding";
  const reservedFor = xBound ? `@${xBound}` : walletBound ? short(walletBound) : null;

  return (
    <div style={center}>
      <div className="gift-claim-kick">
        <GiftIcon size={13} /> A gift for you
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={art} alt="" className="gift-claim-art" />
      <h1 className="gift-claim-title">Someone sent you a pack</h1>
      <p className="gift-claim-sub">
        {machine?.name ?? "A FLETCHER pack"} · worth <UsdcLogo size={13} /> {usd(gift.amountUsd ?? 0, 0)}. Open it whenever you want.
        The card is yours, backed 1:1 and vaulted. You pay nothing.
      </p>
      {reservedFor && !done && !reclaimed && (
        <div className="gift-reserved">Reserved for {reservedFor}</div>
      )}

      {done ? (
        <div className="gift-claim-note">This gift has been opened. Check your inventory for the card.</div>
      ) : reclaimed ? (
        <div className="gift-claim-note">This gift expired and was refunded to the sender.</div>
      ) : funding ? (
        <div className="gift-claim-note">This gift is still being set up. Refresh in a moment.</div>
      ) : !walletConnected ? (
        <div style={{ display: "grid", placeItems: "center", gap: 10 }}>
          <p className="dim" style={{ fontSize: 13 }}>
            {walletBound ? `Connect ${short(walletBound)} to open it.` : xBound ? `Connect your wallet and link @${xBound} to open it.` : "Connect a wallet to claim and open it."}
          </p>
          <ConnectButton />
        </div>
      ) : mine ? (
        <>
          <button className="sc-btn-primary sc-btn-lg" style={{ width: "100%" }} disabled={busy || phase !== "idle"} onClick={onOpen}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <GiftIcon size={16} /> {busy ? "Opening…" : "Open your gift"}
            </span>
          </button>
          <p className="dim" style={{ fontSize: 11.5, marginTop: 10 }}>It&apos;s saved to your account — you can also open it later from the gift bell in the nav.</p>
        </>
      ) : claimErr ? (
        <div style={{ display: "grid", placeItems: "center", gap: 12 }}>
          <div className="gift-claim-note">{claimErr}</div>
          {xBound && (
            <button className="sc-btn-primary" onClick={() => setShowXLink(true)}>
              Link your X account to claim
            </button>
          )}
        </div>
      ) : (
        <div className="gift-claim-note">Checking your eligibility…</div>
      )}
      {err && <div style={{ fontSize: 12.5, color: "#f0883e", lineHeight: 1.45, marginTop: 12 }}>{err}</div>}
      <XLinkModal open={showXLink} onClose={() => setShowXLink(false)} onProceed={() => setShowXLink(false)} />
    </div>
  );
}
