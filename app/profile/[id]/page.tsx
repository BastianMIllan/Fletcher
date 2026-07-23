"use client";

// PUBLIC PROFILE — X-style: banner on top, overlapping avatar, identity + stats, then
// slabs left / recent activity right. Everything is real (on-chain mirror scan + durable
// history). The OWNER (connected wallet == profile wallet) can change the banner and
// avatar: images downscale client-side, upload owner-signed, pin to Pinata server-side.

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useScalpers } from "@/components/providers";
import {
  ripLiveConfig,
  fetchProfile,
  fetchUserRips,
  fetchUserListings,
  postProfileMedia,
  postProfileInfo,
  type ProfileView,
  type RipStatus,
  type SellEvent,
  type MemberListing,
} from "@/lib/rip-live";
import { usd } from "@/lib/engine";
import ActivityPanel from "@/components/ActivityPanel";
import ProfilePosts from "@/components/ProfilePosts";
import FollowButton from "@/components/FollowButton";

/** Small cog — the single entry to profile settings. */
function CogIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

/** Downscale + re-encode an image file on a canvas — nothing huge ever leaves the
 *  browser. Returns base64 (no data: prefix) + mime. */
async function downscale(file: File, maxW: number, maxH: number): Promise<{ data: string; mime: string }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error("that file doesn't look like an image"));
      i.src = url;
    });
    const scale = Math.min(1, maxW / img.width, maxH / img.height);
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d")!.drawImage(img, 0, 0, w, h);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.87);
    return { data: dataUrl.split(",")[1]!, mime: "image/jpeg" };
  } finally {
    URL.revokeObjectURL(url);
  }
}

const short = (a: string) => (a.length > 9 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** 1400000 -> "1.4M", 250000 -> "250K", 900 -> "900" */
const compact = (n: number) => {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1).replace(/\.0$/, "")}K`;
  return Math.floor(n).toLocaleString("en-US");
};

/** GOLD verified badge — earned by holding >= $50 of $FLETCHER. */
function GoldCheck({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-label="Verified $FLETCHER holder" style={{ flex: "none" }}>
      <path
        d="M12 1.8l2.4 2 3.1-.4 1.2 2.9 2.9 1.2-.4 3.1 2 2.4-2 2.4.4 3.1-2.9 1.2-1.2 2.9-3.1-.4-2.4 2-2.4-2-3.1.4-1.2-2.9-2.9-1.2.4-3.1-2-2.4 2-2.4-.4-3.1 2.9-1.2 1.2-2.9 3.1.4z"
        fill="#f5c542"
      />
      <path d="M8.4 12.2l2.4 2.4 4.8-4.9" stroke="#1a1300" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    </svg>
  );
}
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
  const { user, walletConnected } = useScalpers();
  const [uploading, setUploading] = useState<"banner" | "avatar" | null>(null);
  const [pfTab, setPfTab] = useState<"posts" | "inventory">("posts");
  const [uploadErr, setUploadErr] = useState<string | null>(null);
  const bannerInput = useRef<HTMLInputElement>(null);
  const avatarInput = useRef<HTMLInputElement>(null);

  const isOwner =
    walletConnected && !!user.address && profile !== null && profile !== "missing" && user.address.toLowerCase() === profile.wallet.toLowerCase();

  // OWNER identity editing — name + bio, one signature per save
  const [editing, setEditing] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [bioDraft, setBioDraft] = useState("");
  const [saving, setSaving] = useState(false);

  const saveInfo = useCallback(async () => {
    const cfg = ripLiveConfig();
    if (!cfg || !user.address) return;
    setSaving(true);
    setUploadErr(null);
    try {
      const r = await postProfileInfo(cfg.workerUrl, { wallet: user.address, name: nameDraft, bio: bioDraft });
      if (!r.ok) throw new Error(r.error);
      setProfile((p) => (p && p !== "missing" ? { ...p, name: r.name, bio: r.bio } : p));
      setEditing(false);
    } catch (e) {
      setUploadErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }, [user.address, nameDraft, bioDraft]);

  /** OWNER media change: downscale on-canvas -> sign -> upload (pins to Pinata server-side). */
  const changeMedia = useCallback(
    async (kind: "banner" | "avatar", file: File) => {
      const cfg = ripLiveConfig();
      if (!cfg || !user.address || profile === null || profile === "missing") return;
      setUploading(kind);
      setUploadErr(null);
      try {
        const { data, mime } = kind === "banner" ? await downscale(file, 1500, 500) : await downscale(file, 400, 400);
        const r = await postProfileMedia(cfg.workerUrl, { wallet: user.address, kind, data, mime });
        if (!r.ok) throw new Error(r.error);
        setProfile((p) => (p && p !== "missing" ? { ...p, [kind]: r.url } : p));
      } catch (e) {
        setUploadErr(e instanceof Error ? e.message : String(e));
      } finally {
        setUploading(null);
      }
    },
    [user.address, profile]
  );

  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg || !id) {
      setProfile("missing");
      return;
    }
    let dead = false;
    void fetchProfile(cfg.workerUrl, decodeURIComponent(id), user.address).then((p) => {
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
  }, [id, user.address]);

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
      </div>
    );
  }

  return (
    <div className="sc-container hd-page pf-page">
      {/* X-style header: banner on top, avatar overlapping, identity + stats below */}
      <div className="pf-hero">
        <div className="pf-banner" style={{ backgroundImage: `url(${profile.banner ?? "/default-banner.jpg"})` }}>
          {isOwner ? (
            <button
              className="pf-cog"
              title="Profile settings"
              aria-label="Profile settings"
              onClick={() => {
                setNameDraft(profile.name ?? "");
                setBioDraft(profile.bio ?? "");
                setEditing(true);
              }}
            >
              <CogIcon size={16} />
            </button>
          ) : (
            <div className="pf-followbtn">
              <FollowButton
                target={profile.wallet}
                initialFollowing={profile.follows?.youFollow ?? false}
                initialNotify={profile.follows?.youNotify ?? false}
                onChange={(f) =>
                  setProfile((cur) =>
                    cur && cur !== "missing"
                      ? { ...cur, follows: { followers: (cur.follows?.followers ?? 0) + (f ? 1 : -1), following: cur.follows?.following ?? 0, youFollow: f, youNotify: f ? (cur.follows?.youNotify ?? false) : false } }
                      : cur
                  )
                }
              />
            </div>
          )}
        </div>
        <div className="pf-hero-row">
          <div className="pf-avatar-wrap">
            {profile.avatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={profile.avatar} alt="" className="pf-avatar" />
            ) : profile.handle ? (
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
              // eslint-disable-next-line @next/next/no-img-element
              <img src="/default-pfp.jpg" alt="" className="pf-avatar" />
            )}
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
            {profile.fletcher && profile.fletcher.tokens > 0 && (
              <div className="pf-total">
                <span className="pf-total-num">
                  {compact(profile.fletcher.tokens)} · {usd(profile.fletcher.usd)}
                </span>
                <span className="pf-total-label">$FLETCHER HODL</span>
              </div>
            )}
            {profile.pnl && (profile.pnl.packs > 0 || profile.pnl.sales > 0 || profile.pnl.spentUsd > 0) && (
              <>
                <div className="pf-total">
                  <span className="pf-total-num">{usd(profile.pnl.spentUsd)}</span>
                  <span className="pf-total-label">Spent</span>
                </div>
                <div className="pf-total">
                  <span className={`pf-total-num ${profile.pnl.netUsd < 0 ? "pf-pnl-down" : ""}`}>
                    {profile.pnl.netUsd >= 0 ? "+" : "−"}
                    {usd(Math.abs(profile.pnl.netUsd))}
                  </span>
                  <span
                    className="pf-total-label"
                    title="Profit after cards sold, plus the value of cards still held (Collector Crypt insured value, an estimate)"
                  >
                    Cards PnL
                  </span>
                </div>
              </>
            )}
          </div>
        </div>
        <div className="pf-id">
          <span className="pf-name-row">
            <span className="pf-name">{profile.name ?? (profile.handle ? `@${profile.handle}` : short(profile.wallet))}</span>
            {(profile.fletcher?.usd ?? 0) >= 50 && <GoldCheck size={20} />}
          </span>
          {profile.handle && (
            <a className="pf-handle" href={`https://x.com/${profile.handle}`} target="_blank" rel="noopener noreferrer">
              @{profile.handle}
            </a>
          )}
          {profile.bio && <p className="pf-bio">{profile.bio}</p>}
          {profile.follows && (
            <div className="pf-follow-counts">
              <span>
                <b>{compact(profile.follows.following)}</b> Following
              </span>
              <span>
                <b>{compact(profile.follows.followers)}</b> {profile.follows.followers === 1 ? "Follower" : "Followers"}
              </span>
            </div>
          )}
          <div className="pf-wallet-row">
            <span className="pf-addr">{profile.wallet}</span>
            <button
              className="pf-copy"
              title="Copy address"
              aria-label="Copy address"
              onClick={() => {
                void navigator.clipboard.writeText(profile.wallet).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}
            >
              {copied ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="9" y="9" width="12" height="12" rx="2" />
                  <path d="M5 15V5a2 2 0 0 1 2-2h10" />
                </svg>
              )}
            </button>
            <a
              className="pf-copy"
              href={`https://robinhoodchain.blockscout.com/address/${profile.wallet}`}
              target="_blank"
              rel="noopener noreferrer"
              title="View on Robinhood Chain explorer"
              aria-label="View on Robinhood Chain explorer"
            >
              {/* the Robinhood feather — this wallet on Robinhood Chain's explorer */}
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M20.24 12.24a6 6 0 0 0-8.49-8.49L5 10.5V19h8.5z" />
                <path d="M16 8 2 22" />
                <path d="M17.5 15H9" />
              </svg>
            </a>
          </div>
          {uploadErr && !editing && <span className="pf-upload-err">{uploadErr}</span>}
        </div>

        {/* PROFILE SETTINGS — the one editor behind the cog: banner, pfp, name, bio */}
        {editing && (
          <div className="pf-modal-veil" onClick={(e) => { if (e.target === e.currentTarget && !saving && uploading === null) setEditing(false); }}>
            <div className="pf-modal">
              <div className="pf-modal-head">
                <span>Profile settings</span>
                <button className="pf-modal-close" disabled={saving || uploading !== null} onClick={() => setEditing(false)} aria-label="Close">✕</button>
              </div>
              <button
                className="pf-modal-banner"
                style={{ backgroundImage: `url(${profile.banner ?? "/default-banner.jpg"})` }}
                disabled={uploading !== null}
                onClick={() => bannerInput.current?.click()}
                title="Change banner"
              >
                <span>{uploading === "banner" ? "Uploading…" : "Change banner"}</span>
              </button>
              <div className="pf-modal-row">
                <button
                  className="pf-modal-pfp"
                  disabled={uploading !== null}
                  onClick={() => avatarInput.current?.click()}
                  title="Change picture"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={profile.avatar ?? "/default-pfp.jpg"} alt="" />
                  <span className="pf-modal-pfp-label">{uploading === "avatar" ? "…" : "Change"}</span>
                </button>
                <div className="pf-editform" style={{ flex: 1 }}>
                  <input value={nameDraft} maxLength={24} placeholder="Display name" onChange={(e) => setNameDraft(e.target.value)} />
                  <textarea value={bioDraft} maxLength={200} rows={3} placeholder="Bio — who are you, what do you collect?" onChange={(e) => setBioDraft(e.target.value)} />
                </div>
              </div>
              {uploadErr && <div className="pf-upload-err">{uploadErr}</div>}
              <div className="pf-editform-row">
                <button className="sc-btn-primary" disabled={saving || uploading !== null} onClick={() => void saveInfo()}>
                  {saving ? "Signing…" : "Save"}
                </button>
                <button className="sc-btn" disabled={saving || uploading !== null} onClick={() => setEditing(false)}>
                  Close
                </button>
                <span className="dim" style={{ fontSize: 11 }}>Images apply on pick · Save applies name and bio.</span>
              </div>
            </div>
          </div>
        )}
        <input
          ref={bannerInput}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void changeMedia("banner", f);
          }}
        />
        <input
          ref={avatarInput}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void changeMedia("avatar", f);
          }}
        />
      </div>

      <div className="pf-tabs" role="tablist">
        <button className={`pf-tab ${pfTab === "posts" ? "on" : ""}`} role="tab" aria-selected={pfTab === "posts"} onClick={() => setPfTab("posts")}>
          Posts
        </button>
        <button className={`pf-tab ${pfTab === "inventory" ? "on" : ""}`} role="tab" aria-selected={pfTab === "inventory"} onClick={() => setPfTab("inventory")}>
          Inventory{profile.slabs.length > 0 ? ` · ${profile.slabs.length}` : ""}
        </button>
      </div>

      {pfTab === "posts" ? (
        <ProfilePosts wallet={profile.wallet} isOwner={isOwner} />
      ) : (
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
      )}
    </div>
  );
}
