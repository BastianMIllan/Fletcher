"use client";

import { useState, useEffect } from "react";
import type { Machine } from "@/lib/types";
import { useScalpers } from "./providers";
import { ripLiveConfig } from "@/lib/rip-live";

// "Referral gacha" — a creator shares a link for this machine and earns 1% of every rip through it,
// paid straight to their connected wallet. The handle is bound to the wallet once (or prefilled from a
// linked X). No separate page: it lives right under "Gift this pack".

const HELP = "Share this referral gacha link and earn 1% of all rips, straight to your connected wallet.";

/** Share/referral nodes glyph — no emoji (house rule). */
function ReferralIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="M8.6 13.5l6.8 3.9M15.4 6.6l-6.8 3.9" />
    </svg>
  );
}

export default function ReferralButton({ machine }: { machine: Machine }) {
  const { walletConnected, launched } = useScalpers();
  const [open, setOpen] = useState(false);
  const disabled = !launched || !walletConnected;
  return (
    <>
      <button
        className="gift-cta referral-cta"
        disabled={disabled}
        onClick={() => setOpen(true)}
        title={disabled ? "Connect your wallet to create a referral gacha" : HELP}
      >
        <ReferralIcon size={15} />
        <span>Referral gacha</span>
      </button>
      {open && <ReferralModal machine={machine} onClose={() => setOpen(false)} />}
    </>
  );
}

function ReferralModal({ machine, onClose }: { machine: Machine; onClose: () => void }) {
  const { user, walletConnected } = useScalpers();
  const workerUrl = ripLiveConfig()?.workerUrl;
  const [handle, setHandle] = useState("");
  const [saved, setSaved] = useState<string | null>(null); // the registered handle, once created
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Load an existing referral for this wallet; else prefill the handle from a linked X account.
  useEffect(() => {
    if (!workerUrl || !user.address) return;
    let alive = true;
    void (async () => {
      try {
        const r = (await (await fetch(`${workerUrl}/referral-by-wallet/${user.address}`, { cache: "no-store" })).json()) as { handle?: string | null };
        if (!alive) return;
        if (r.handle) {
          setSaved(r.handle);
          return;
        }
        const x = (await (await fetch(`${workerUrl}/xbot/link/${user.address}`, { cache: "no-store" })).json().catch(() => ({}))) as { linked?: boolean; handle?: string };
        if (alive && x.linked && x.handle) setHandle(x.handle);
      } catch {
        /* worker unreachable — the user can still type a handle */
      }
    })();
    return () => {
      alive = false;
    };
  }, [workerUrl, user.address]);

  const origin = typeof window !== "undefined" ? window.location.origin : (process.env.NEXT_PUBLIC_SITE_URL || "https://fletcher.market");
  const activeHandle = (saved ?? handle).trim().replace(/^@+/, "").toLowerCase();
  const link = `${origin}/gacha?cat=${encodeURIComponent(machine.category)}&machine=${machine.slug}&ref=${encodeURIComponent(activeHandle)}`;
  const cleanHandle = handle.trim().replace(/^@+/, "").toLowerCase();
  const validHandle = /^[a-z0-9_]{3,20}$/.test(cleanHandle);

  const create = async () => {
    if (!workerUrl || !user.address) return;
    setErr(null);
    setBusy(true);
    try {
      const r = (await (
        await fetch(`${workerUrl}/referral`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ handle: cleanHandle, wallet: user.address }),
        })
      ).json()) as { ok?: boolean; error?: string; referral?: { handle: string } };
      if (r.ok && r.referral) setSaved(r.referral.handle);
      else setErr(r.error ?? "Could not create your referral gacha.");
    } catch {
      setErr("Could not reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const copy = () => {
    navigator.clipboard?.writeText(link).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <div className="gift-share-overlay" onClick={onClose}>
      <div className="gift-share" onClick={(e) => e.stopPropagation()}>
        <button className="gift-share-x" onClick={onClose} aria-label="Close">
          ✕
        </button>
        <div className="gift-share-kick">Referral gacha</div>
        <h3 className="gift-share-title">Earn 1% of every rip</h3>
        <p className="gift-share-sub">Share your link. Anyone who opens a pack through it pays you 1%, straight to your connected wallet.</p>

        {!walletConnected ? (
          <p className="gift-mode-hint">Connect your wallet to create your referral gacha.</p>
        ) : !saved ? (
          <>
            <label className="gift-share-label">Pick your handle</label>
            <div className="gift-share-row">
              <input className="gift-share-input" placeholder="@yourhandle" value={handle} onChange={(e) => setHandle(e.target.value)} spellCheck={false} maxLength={20} />
              <button className="gift-share-copy" onClick={create} disabled={busy || !validHandle}>
                {busy ? "…" : "Create"}
              </button>
            </div>
            <p className="gift-mode-hint">3–20 characters: letters, numbers, underscore. This becomes your link and can&apos;t be changed later.</p>
            {err && <div style={{ fontSize: 12, color: "#f0883e", marginTop: 8, lineHeight: 1.45 }}>{err}</div>}
          </>
        ) : (
          <>
            <label className="gift-share-label">Your referral link</label>
            <div className="gift-share-row">
              <input className="gift-share-input" readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
              <button className="gift-share-copy" onClick={copy}>
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <p className="gift-mode-hint">
              You are <b style={{ color: "#fff" }}>@{saved}</b>. 1% of every rip through this link is paid to your wallet, per open.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
