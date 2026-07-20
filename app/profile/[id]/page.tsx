"use client";

// PUBLIC PROFILE — the slabs one wallet holds, looked up by 0x address or @handle.
// View-only and real: everything comes from the worker's on-chain mirror scan. A wallet
// with zero slabs is still a profile; only an unknown/hidden @handle is "not found".

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import {
  ripLiveConfig,
  fetchProfile,
  fetchUserRips,
  fetchUserListings,
  type ProfileView,
  type RipStatus,
  type SellEvent,
  type MemberListing,
} from "@/lib/rip-live";
import { usd } from "@/lib/engine";
import ActivityPanel from "@/components/ActivityPanel";

const short = (a: string) => (a.length > 9 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const walletHue = (w: string) => {
  let h = 0;
  for (let i = 2; i < w.length; i++) h = (h * 31 + w.charCodeAt(i)) % 360;
  return h;
};

/** "PSA 6" / "CGC 10" from the explicit fields, name-parse as fallback. */
const gradeChip = (s: { name: string; gradeCompany?: string; gradeNum?: string }) => {
  if (s.gradeCompany) return `${s.gradeCompany}${s.gradeNum ? ` ${s.gradeNum}` : ""}`;
  const m = /\b(PSA|CGC|BGS)\s*(10|[1-9](?:\.5)?)\b/i.exec(s.name);
  return m ? `${m[1].toUpperCase()} ${m[2]}` : null;
};

export default function ProfilePage() {
  const { id } = useParams<{ id: string }>();
  const [profile, setProfile] = useState<ProfileView | null | "missing">(null);
  const [copied, setCopied] = useState(false);
  const [activity, setActivity] = useState<{ rips: RipStatus[]; sells: SellEvent[]; listings: MemberListing[] } | null>(null);

  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg || !id) {
      setProfile("missing");
      return;
    }
    let dead = false;
    void fetchProfile(cfg.workerUrl, decodeURIComponent(id)).then((p) => {
      if (dead) return;
      setProfile(p ?? "missing");
      if (!p) return;
      // recent activity from the worker's durable public history (same source the
      // inventory rail uses — completed rips, turbo sells, instant sells, listings)
      const addr = p.wallet as `0x${string}`;
      void Promise.all([fetchUserRips(cfg.workerUrl, addr), fetchUserListings(cfg.workerUrl, addr)]).then(([{ rips, sells }, listings]) => {
        if (!dead) setActivity({ rips, sells, listings });
      });
    });
    return () => {
      dead = true;
    };
  }, [id]);

  if (profile === null) {
    return (
      <div className="sc-container hd-page">
        <p className="dim" style={{ padding: "40px 0" }}>Loading profile…</p>
      </div>
    );
  }
  if (profile === "missing") {
    return (
      <div className="sc-container hd-page">
        <h1 className="hd-title">Profile not found</h1>
        <p className="hd-sub">No FLETCHER profile matches that wallet or handle.</p>
        <Link href="/holders" className="sc-btn" style={{ display: "inline-block", marginTop: 16, padding: "9px 18px" }}>
          ← All holders
        </Link>
      </div>
    );
  }

  return (
    <div className="sc-container hd-page">
      <Link href="/holders" className="pf-back">← All holders</Link>

      <div className="pf-head">
        {profile.handle ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={`https://unavatar.io/x/${profile.handle}?fallback=false`}
            alt=""
            className="pf-avatar"
            onError={(e) => {
              (e.target as HTMLImageElement).style.visibility = "hidden";
            }}
          />
        ) : (
          <span className="pf-avatar pf-avatar-dot" style={{ background: `hsl(${walletHue(profile.wallet)}, 70%, 55%)` }} />
        )}
        <div className="pf-id">
          {profile.handle ? (
            <a className="pf-name" href={`https://x.com/${profile.handle}`} target="_blank" rel="noopener noreferrer">
              @{profile.handle}
            </a>
          ) : (
            <span className="pf-name">{short(profile.wallet)}</span>
          )}
          <button
            className="pf-addr"
            title="Copy address"
            onClick={() => {
              void navigator.clipboard.writeText(profile.wallet).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? "Copied ✓" : profile.wallet}
          </button>
        </div>
        <div className="pf-totals">
          <div className="pf-total">
            <span className="pf-total-num">{profile.slabs.length}</span>
            <span className="pf-total-label">slab{profile.slabs.length === 1 ? "" : "s"}</span>
          </div>
          <div className="pf-total">
            <span className="pf-total-num">{usd(profile.valueUsd)}</span>
            <span className="pf-total-label">insured value</span>
          </div>
        </div>
      </div>

      <div className="pf-cols">
        <div className="pf-cols-main">
          {profile.slabs.length === 0 ? (
            <p className="dim" style={{ padding: "26px 0" }}>This wallet isn&apos;t holding any slabs right now.</p>
          ) : (
            <div className="pf-grid">
              {[...profile.slabs]
                .sort((a, z) => z.insuredUsd - a.insuredUsd)
                .map((s) => {
                  const chip = gradeChip(s);
                  return (
                    <div key={s.tokenId} className="pf-card">
                      <div className="pf-card-art">
                        {s.image ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={s.image} alt={s.name} loading="lazy" />
                        ) : (
                          <span className="pf-card-noart">?</span>
                        )}
                      </div>
                      <div className="pf-card-name" title={s.name}>{s.name}</div>
                      <div className="pf-card-meta">
                        <span className="pf-card-value">{usd(s.insuredUsd)}</span>
                        {chip && <span className="pf-card-grade">{chip}</span>}
                      </div>
                    </div>
                  );
                })}
            </div>
          )}
        </div>
        <div className="pf-cols-side">
          <ActivityPanel
            rips={activity?.rips ?? []}
            sells={activity?.sells ?? []}
            listings={activity?.listings ?? []}
            emptyText="No public activity yet — rips, keeps, turbo sells and listings land here."
          />
        </div>
      </div>
    </div>
  );
}
