"use client";

import { useCallback, useEffect, useState } from "react";
import { useScalpers } from "@/components/providers";
import InventoryCard from "@/components/InventoryCard";
import InventoryDetail from "@/components/InventoryDetail";
import InventoryGifts from "@/components/InventoryGifts";
import PalsShelf from "@/components/PalsShelf";
import DelistConfirm from "@/components/DelistConfirm";
import ActivityPanel from "@/components/ActivityPanel";
import { useSignMessage } from "wagmi";
import { useRipLive } from "@/lib/useRipLive";
import { ripLiveConfig, fetchUserListings, postList, postDelist, listMessage, delistMessage, type MemberListing } from "@/lib/rip-live";
import { usd } from "@/lib/engine";
import type { Card } from "@/lib/types";

export default function InventoryPage() {
  const { user, mounted, walletConnected, launched, userRips, userSells } = useScalpers();
  
  const [detail, setDetail] = useState<Card | null>(null);
  const [delistTarget, setDelistTarget] = useState<Card | null>(null);

  // REAL listed + sold state from the worker's durable listing store, polled every 20s so a
  // sale (on FLETCHER or CC) removes the card from the SELLER's view within seconds — they
  // were paid; the card isn't theirs anymore.
  const [listedMints, setListedMints] = useState<Set<string>>(new Set());
  const [myListings, setMyListings] = useState<MemberListing[]>([]); // full records — the activity feed shows listed/sold events
  const refreshListings = useCallback(async () => {
    const cfg = ripLiveConfig();
    if (!cfg || !user.address) return;
    const mine = await fetchUserListings(cfg.workerUrl, user.address as `0x${string}`);
    setMyListings(mine);
    setListedMints(new Set(mine.filter((l) => l.status === "live").map((l) => l.cardMint)));
  }, [user.address]);
  useEffect(() => {
    void refreshListings();
    const t = setInterval(() => void refreshListings(), 20_000);
    return () => clearInterval(t);
  }, [refreshListings]);

  const isListed = (c: Card) => listedMints.has(c.mint);
  // What the user actually still OWNS — sold cards vanish here even before hydration catches
  // up. TIME-AWARE: a sold listing only hides the card if it sold AFTER this copy was acquired
  // — instant-sold cards recycle into CC's machines and can be legitimately re-pulled.
  const soldAway = (c: Card) =>
    myListings.some((l) => l.cardMint === c.mint && l.status.startsWith("sold") && (l.soldAt ?? l.listedAt ?? 0) >= (c.acquiredAt ?? 0));
  const owned = user.collection.filter((c) => !soldAway(c));
  const total = owned.reduce((s, c) => s + c.valueUsd, 0);

  // REAL list: the worker lists the actual card on CC's marketplace at the member's price.
  // The wallet signs a gasless auth message first — only the mirror's owner can list/delist.
  // FIRST listing also collects the one-time marketplace approval (setApprovalForAll): the
  // worker REFUSES unsettleable listings, and without this tx the internal buy couldn't
  // transfer the mirror to a buyer. (Its absence is exactly why the first list attempt 409'd.)
  const { ensureMirrorApproval } = useRipLive();
  const { signMessageAsync } = useSignMessage();
  const sign = async (message: string): Promise<string> => {
    try {
      return await signMessageAsync({ message });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/user rejected|user denied|rejected the request/i.test(msg)) {
        throw new Error("Signature cancelled — nothing changed.");
      }
      throw e;
    }
  };
  const doList = async (c: Card, priceUsd: number) => {
    const cfg = ripLiveConfig();
    if (!cfg || !user.address) throw new Error("connect your wallet first");
    if (!c.mirrorTokenId) throw new Error("this card has no mirror to list yet");
    // One-time approval (first listing or first sale only) — required for the listing to be
    // sellable. Wallet tx; no-ops once granted.
    try {
      await ensureMirrorApproval();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/user rejected|user denied|rejected the request/i.test(msg)) {
        throw new Error("Approval cancelled — listing needs the one-time marketplace approval. Nothing was listed.");
      }
      throw e;
    }
    const ts = Date.now();
    const sig = await sign(listMessage(c.mint, priceUsd, ts));
    await postList(cfg.workerUrl, {
      user: user.address as `0x${string}`,
      mirrorTokenId: c.mirrorTokenId,
      cardMint: c.mint,
      priceUsd,
      ts,
      sig,
    });
    await refreshListings();
  };
  const doDelist = async (c: Card) => {
    const cfg = ripLiveConfig();
    if (!cfg || !user.address) throw new Error("connect your wallet first");
    const ts = Date.now();
    const sig = await sign(delistMessage(c.mint, ts));
    await postDelist(cfg.workerUrl, { user: user.address as `0x${string}`, cardMint: c.mint, ts, sig });
    await refreshListings();
  };

  const confirm = delistTarget && (
    <DelistConfirm
      card={delistTarget}
      onCancel={() => setDelistTarget(null)}
      onConfirm={() => {
        void doDelist(delistTarget).catch(() => refreshListings());
        setDelistTarget(null);
      }}
    />
  );

  // ---- full-page detail for one card ----
  if (detail) {
    return (
      <div className="sc-container" style={{ paddingTop: 24 }}>
        <InventoryDetail
          card={detail}
          listed={isListed(detail)}
          listedPriceUsd={myListings.find((l) => l.cardMint === detail.mint && l.status === "live")?.priceUsd}
          onBack={() => setDetail(null)}
          onList={(priceUsd) => doList(detail, priceUsd)}
          onDelist={() => setDelistTarget(detail)}
        />
        {confirm}
      </div>
    );
  }

  return (
    <div className="sc-container" style={{ paddingTop: 28 }}>
      <div className="inv-layout">
        <div className="inv-main">
          <div className="sc-stat-row" style={{ marginBottom: 22 }}>
            <div className="sc-stat inv-stat">
              <span className="inv-stat-ico">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <rect x="2" y="6" width="20" height="13" rx="2.5" />
                  <path d="M2 10h20" />
                </svg>
              </span>
              <div>
                <div className="v mono">{mounted && walletConnected ? usd(user.balanceUsdc, 2) : "—"}</div>
                <div className="k">USDG Balance</div>
              </div>
            </div>
            <div className="sc-stat inv-stat">
              <span className="inv-stat-ico">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <rect x="3" y="4" width="18" height="16" rx="2.5" />
                  <circle cx="12" cy="12" r="3.4" />
                  <path d="M12 10.4v3.2" />
                </svg>
              </span>
              <div>
                <div className="v mono">{mounted ? usd(total) : "—"}</div>
                <div className="k">Vault Value</div>
              </div>
            </div>
            <div className="sc-stat inv-stat">
              <span className="inv-stat-ico">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
                  <path d="M12 3l9 4.5-9 4.5-9-4.5L12 3z" />
                  <path d="M3 12l9 4.5 9-4.5" />
                  <path d="M3 16.5L12 21l9-4.5" />
                </svg>
              </span>
              <div>
                <div className="v mono">{mounted ? owned.length : "—"}</div>
                <div className="k">Cards Held</div>
              </div>
            </div>
          </div>

          <InventoryGifts />

          <div className="row" style={{ marginBottom: 22, gap: 10 }}>
            <a className="sc-btn-primary" href="/gacha">
              Rip a pack →
            </a>
            {/* phones only (CSS) — Points left the bottom tab bar, this is its mobile home */}
            <a className="sc-btn inv-points-link" href="/points">
              Points
            </a>
          </div>
          <PalsShelf />
          {mounted && owned.length === 0 ? (
            <div className="sc-panel center" style={{ padding: "64px 20px" }}>
              <span className="inv-empty-art" aria-hidden>
                <svg viewBox="0 0 120 76" fill="none" xmlns="http://www.w3.org/2000/svg">
                  {/* fanned graded-slab trio + sparkles */}
                  <g opacity="0.55">
                    <rect x="22" y="20" width="34" height="46" rx="4" transform="rotate(-14 39 43)" stroke="currentColor" strokeWidth="2" />
                    <rect x="64" y="20" width="34" height="46" rx="4" transform="rotate(14 81 43)" stroke="currentColor" strokeWidth="2" />
                  </g>
                  <rect x="43" y="12" width="34" height="48" rx="4.5" fill="rgba(154, 255, 0,0.06)" stroke="currentColor" strokeWidth="2.2" />
                  <rect x="49" y="18" width="22" height="3" rx="1.5" fill="currentColor" opacity="0.7" />
                  <rect x="49" y="27" width="22" height="26" rx="2.5" stroke="currentColor" strokeWidth="1.6" opacity="0.55" />
                  {/* sparkles */}
                  <path d="M16 14l1.4 3.6L21 19l-3.6 1.4L16 24l-1.4-3.6L11 19l3.6-1.4z" fill="currentColor" opacity="0.85" />
                  <path d="M101 34l1 2.6 2.6 1-2.6 1-1 2.6-1-2.6-2.6-1 2.6-1z" fill="currentColor" opacity="0.7" />
                  <path d="M86 8l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" fill="currentColor" opacity="0.6" />
                </svg>
              </span>
              <h3 style={{ marginTop: 12 }}>
                {!walletConnected ? "Connect your wallet" : "Your vault is empty"}
              </h3>
              <p className="dim" style={{ marginTop: 6 }}>
                {!walletConnected
                  ? "Connect a wallet to see the cards you hold."
                  : launched
                    ? "Rip a pack to pull your first real graded card."
                    : "Your graded cards will appear here at launch."}
              </p>
              {walletConnected && launched && (
                <a href="/gacha" className="sc-btn-primary" style={{ marginTop: 18 }}>
                  Go rip →
                </a>
              )}
            </div>
          ) : (
            <div className="pool-grid inv-grid">
              {owned.map((c, i) => (
                <InventoryCard
                  key={`${c.mint}-${i}`}
                  card={c}
                  listed={isListed(c)}
                  offers={0}
                  onOpen={() => setDetail(c)}
                  onDelist={() => setDelistTarget(c)}
                />
              ))}
            </div>
          )}
        </div>
        {mounted && walletConnected && <ActivityPanel rips={userRips} sells={userSells} listings={myListings} />}
      </div>

      {confirm}
    </div>
  );
}
