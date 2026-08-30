"use client";

import { useState } from "react";
import type { Machine } from "@/lib/types";
import { useScalpers } from "./providers";
import type { RipLivePhase } from "@/lib/useRipLive";
import { usd, packArt } from "@/lib/engine";
import UsdcLogo from "./UsdcLogo";

/** Wrapped-gift glyph — no emoji (house rule). */
export function GiftIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="8" width="18" height="5" rx="1" />
      <path d="M5 13v6a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-6" />
      <path d="M12 8v12" />
      <path d="M12 8S10.7 4 8.2 4a2 2 0 1 0 0 4H12zM12 8s1.3-4 3.8-4a2 2 0 1 1 0 4H12z" />
    </svg>
  );
}

type Mode = "link" | "wallet" | "x";

/** "Gift this pack" — opens a composer (who can claim) → pays → shows the share link. */
export default function GiftButton({ machine }: { machine: Machine }) {
  const { user, mounted, launched, walletConnected } = useScalpers();
  const [open, setOpen] = useState(false);

  const broke = mounted && walletConnected && user.balanceUsdc < machine.priceUsd;
  const disabled = !launched || !walletConnected || broke;

  return (
    <>
      <button className="gift-cta" disabled={disabled} onClick={() => setOpen(true)} title={broke ? "Not enough USDC to gift this pack" : "Buy this pack for a friend"}>
        <GiftIcon size={15} />
        <span>Gift this pack</span>
        <span className="gift-cta-price">
          <UsdcLogo size={13} /> {usd(machine.priceUsd, 0)}
        </span>
      </button>
      {open && <GiftComposer machine={machine} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Pick who can claim (open link / a wallet / an X user), pay, then hand over the share link. */
function GiftComposer({ machine, onClose }: { machine: Machine; onClose: () => void }) {
  const { giftLive, phase } = useScalpers();
  const [mode, setMode] = useState<Mode>("link");
  const [wallet, setWallet] = useState("");
  const [handle, setHandle] = useState("");
  const [busy, setBusy] = useState<RipLivePhase | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);

  const cleanHandle = handle.trim().replace(/^@/, "");
  const validWallet = /^0x[0-9a-fA-F]{40}$/.test(wallet.trim());
  const validHandle = cleanHandle.length >= 1 && /^[A-Za-z0-9_]{1,15}$/.test(cleanHandle);
  const canPay = mode === "link" || (mode === "wallet" && validWallet) || (mode === "x" && validHandle);

  const onPay = async () => {
    setErr(null);
    setBusy("approving");
    try {
      const bind = mode === "wallet" ? { wallet: wallet.trim() } : mode === "x" ? { xHandle: cleanHandle } : undefined;
      const r = await giftLive(machine, bind, (p) => setBusy(p));
      setToken(r.token);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/user rejected|user denied|rejected the request/i.test(msg)) setErr(msg);
    } finally {
      setBusy(null);
    }
  };

  if (token) return <GiftShareModal token={token} machine={machine} boundTo={mode === "x" ? `@${cleanHandle}` : mode === "wallet" ? wallet.trim() : null} onClose={onClose} />;

  const payLabel = busy === "approving" ? "Approve in wallet…" : busy === "depositing" ? "Confirm payment…" : busy ? "Wrapping…" : "Gift for";

  return (
    <div className="gift-share-overlay" onClick={onClose}>
      <div className="gift-share" onClick={(e) => e.stopPropagation()}>
        <button className="gift-share-x" onClick={onClose} aria-label="Close">
          ✕
        </button>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={packArt(machine.slug).front} alt="" className="gift-share-art" />
        <div className="gift-share-kick">
          <GiftIcon size={13} /> Gift a pack
        </div>
        <h3 className="gift-share-title">{machine.name}</h3>
        <p className="gift-share-sub">Choose who can open it. The card is theirs, and the pull isn&apos;t decided until they open it.</p>

        <div className="gift-modes">
          <button type="button" className={`gift-mode${mode === "link" ? " on" : ""}`} onClick={() => setMode("link")}>
            Anyone with the link
          </button>
          <button type="button" className={`gift-mode${mode === "wallet" ? " on" : ""}`} onClick={() => setMode("wallet")}>
            A wallet
          </button>
          <button type="button" className={`gift-mode${mode === "x" ? " on" : ""}`} onClick={() => setMode("x")}>
            An X user
          </button>
        </div>

        {mode === "wallet" && (
          <input className="gift-share-input gift-bind-input" placeholder="0x… recipient wallet" value={wallet} onChange={(e) => setWallet(e.target.value)} spellCheck={false} />
        )}
        {mode === "x" && (
          <input className="gift-share-input gift-bind-input" placeholder="@username" value={handle} onChange={(e) => setHandle(e.target.value)} spellCheck={false} />
        )}
        <p className="gift-mode-hint">
          {mode === "link"
            ? "Anyone you send the link to can open it. Best for a group chat."
            : mode === "wallet"
              ? "Only that exact wallet can open it."
              : "Only the verified owner of that X account can claim it, after linking X to their wallet."}
        </p>

        <button className="sc-btn-primary" style={{ width: "100%", marginTop: 14 }} disabled={!canPay || busy !== null || phase !== "idle"} onClick={onPay}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <GiftIcon size={15} /> {payLabel}
            {!busy && (
              <>
                <UsdcLogo size={14} /> {usd(machine.priceUsd, 0)}
              </>
            )}
          </span>
        </button>
        {err && <div style={{ fontSize: 12, color: "#f0883e", marginTop: 10, lineHeight: 1.45 }}>{err}</div>}
      </div>
    </div>
  );
}

/** The share sheet shown once a gift is funded — a copyable claim link + a ready-to-send line. */
function GiftShareModal({ token, machine, boundTo, onClose }: { token: string; machine: Machine; boundTo: string | null; onClose: () => void }) {
  const [copied, setCopied] = useState<"link" | "msg" | null>(null);
  const origin = typeof window !== "undefined" ? window.location.origin : (process.env.NEXT_PUBLIC_SITE_URL || "https://fletcher.market");
  const link = `${origin}/gift/${token}`;
  const art = packArt(machine.slug).front;
  const shareMsg = boundTo
    ? `${boundTo}, I sent you a FLETCHER gift pack. Open it here: ${link}`
    : `I sent you a FLETCHER gift pack. Open it here: ${link}`;

  const copy = (text: string, which: "link" | "msg") => {
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(which);
      setTimeout(() => setCopied(null), 1800);
    });
  };

  return (
    <div className="gift-share-overlay" onClick={onClose}>
      <div className="gift-share" onClick={(e) => e.stopPropagation()}>
        <button className="gift-share-x" onClick={onClose} aria-label="Close">
          ✕
        </button>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={art} alt="" className="gift-share-art" />
        <div className="gift-share-kick">
          <GiftIcon size={13} /> Gift funded
        </div>
        <h3 className="gift-share-title">Your gift is wrapped and ready</h3>
        <p className="gift-share-sub">
          {boundTo ? (
            <>
              Reserved for <b style={{ color: "#fff" }}>{boundTo}</b>. Send them this link — only they can open it, and the pull
              isn&apos;t decided until they do.
            </>
          ) : (
            <>Send this link to a friend. They open it whenever they want, the card lands in their wallet, and they never pay.</>
          )}
        </p>

        <label className="gift-share-label">Claim link</label>
        <div className="gift-share-row">
          <input className="gift-share-input" readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
          <button className="gift-share-copy" onClick={() => copy(link, "link")}>
            {copied === "link" ? "Copied" : "Copy"}
          </button>
        </div>

        <button className="gift-share-msg" onClick={() => copy(shareMsg, "msg")}>
          {copied === "msg" ? "Message copied" : "Copy a ready-to-send message"}
        </button>
      </div>
    </div>
  );
}
