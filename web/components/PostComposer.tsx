"use client";

// Compose box for the feed: text (280), an @-mention autocomplete (search anyone by X handle,
// name, or wallet — resolves to their profile), and a slab picker (tag slabs you own; the image
// rides the post). No signature — the connected wallet is the identity.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ripLiveConfig, createPost, fetchHolders, fetchProfile, type FeedPost, type HolderRow, type ProfileSlab } from "@/lib/rip-live";
import { useScalpers } from "@/components/providers";

const TEXT_MAX = 280;
const SLABS_MAX = 4;

function short(w: string): string {
  return `${w.slice(0, 6)}…${w.slice(-4)}`;
}

export default function PostComposer({ parentId, onPosted, placeholder }: { parentId?: string; onPosted?: (p: FeedPost) => void; placeholder?: string }) {
  const { user, walletConnected } = useScalpers();
  const [text, setText] = useState("");
  const [taggedSlabs, setTaggedSlabs] = useState<string[]>([]);
  const [showSlabs, setShowSlabs] = useState(false);
  const [mySlabs, setMySlabs] = useState<ProfileSlab[]>([]);
  const [myAvatar, setMyAvatar] = useState<string | undefined>(undefined);
  const [holders, setHolders] = useState<HolderRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  // Mention autocomplete state: the @-query under the cursor, its start offset, and matches.
  const [mq, setMq] = useState<{ start: number; q: string } | null>(null);

  // Load the connected user's slabs (for the picker) + the holder directory (for @-mentions).
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    void fetchHolders(cfg.workerUrl).then(setHolders);
    if (user.address)
      void fetchProfile(cfg.workerUrl, user.address).then((p) => {
        setMySlabs(p?.slabs ?? []);
        setMyAvatar(p?.avatar);
      });
  }, [user.address]);

  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const v = e.target.value.slice(0, TEXT_MAX);
    setText(v);
    // detect an @token immediately before the caret
    const caret = e.target.selectionStart ?? v.length;
    const upto = v.slice(0, caret);
    const m = /(^|\s)@([A-Za-z0-9_]{0,20})$/.exec(upto);
    if (m) setMq({ start: caret - m[2].length, q: m[2].toLowerCase() });
    else setMq(null);
  };

  const matches = useMemo(() => {
    if (!mq) return [];
    const q = mq.q;
    return holders
      .filter((h) => {
        if (!q) return !!(h.handle || h.name);
        return (h.handle && h.handle.toLowerCase().includes(q)) || (h.name && h.name.toLowerCase().includes(q)) || h.wallet.toLowerCase().includes(q);
      })
      .slice(0, 6);
  }, [mq, holders]);

  const pickMention = useCallback(
    (h: HolderRow) => {
      if (!mq) return;
      // insert @handle (or @shortwallet if no handle), replacing the typed query
      const token = h.handle ? `@${h.handle}` : `@${h.wallet}`;
      const before = text.slice(0, mq.start - 1); // drop the "@"
      const after = text.slice(mq.start + mq.q.length);
      const next = `${before}${token} ${after}`.slice(0, TEXT_MAX);
      setText(next);
      setMq(null);
      requestAnimationFrame(() => taRef.current?.focus());
    },
    [mq, text]
  );

  const toggleSlab = (mint: string) =>
    setTaggedSlabs((cur) => (cur.includes(mint) ? cur.filter((m) => m !== mint) : cur.length >= SLABS_MAX ? cur : [...cur, mint]));

  const submit = async () => {
    if (busy) return;
    const cfg = ripLiveConfig();
    if (!cfg || !user.address) {
      setErr("connect your wallet to post");
      return;
    }
    if (!text.trim() && taggedSlabs.length === 0) return;
    setBusy(true);
    setErr(null);
    const r = await createPost(cfg.workerUrl, { wallet: user.address, text, slabs: taggedSlabs, parentId });
    setBusy(false);
    if (r.ok) {
      setText("");
      setTaggedSlabs([]);
      setShowSlabs(false);
      onPosted?.(r.post);
    } else {
      setErr(r.error);
    }
  };

  if (!walletConnected) {
    return <div className="composer-locked">Connect your wallet to post.</div>;
  }

  return (
    <div className="composer">
      <div className="composer-main">
        {myAvatar ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={myAvatar} alt="" className="composer-avatar" />
        ) : (
          <span className="composer-avatar composer-avatar-fallback">
            {(user.address ?? "0x").slice(2, 3).toUpperCase()}
          </span>
        )}
      <div className="composer-row">
        <textarea
          ref={taRef}
          className="composer-input"
          value={text}
          onChange={onChange}
          placeholder={placeholder ?? "What did you pull? Tag a slab, @ someone…"}
          rows={parentId ? 2 : 3}
          maxLength={TEXT_MAX}
        />
        {mq && matches.length > 0 && (
          <div className="composer-mentions">
            {matches.map((h) => (
              <button key={h.wallet} className="composer-mention" onMouseDown={(e) => { e.preventDefault(); pickMention(h); }}>
                {h.avatar ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={h.avatar} alt="" className="cm-av" />
                ) : (
                  <span className="cm-av cm-av-fallback">{(h.name ?? h.handle ?? "0x").slice(0, 1).toUpperCase()}</span>
                )}
                <span className="cm-name">{h.name ?? (h.handle ? `@${h.handle}` : short(h.wallet))}</span>
                {h.handle && h.name && <span className="cm-handle">@{h.handle}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      </div>

      {showSlabs && (
        <div className="composer-slabpicker">
          {mySlabs.length === 0 ? (
            <span className="dim">No slabs to tag yet.</span>
          ) : (
            mySlabs.map((s) => (
              <button
                key={s.mint}
                className={`composer-slab ${taggedSlabs.includes(s.mint) ? "on" : ""}`}
                onClick={() => toggleSlab(s.mint)}
                title={s.name}
                type="button"
              >
                {s.image ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={s.image} alt={s.name} loading="lazy" />
                ) : (
                  <span className="composer-slab-noart">?</span>
                )}
              </button>
            ))
          )}
        </div>
      )}

      {err && <div className="composer-err">{err}</div>}

      <div className="composer-foot">
        <button className={`composer-tool ${showSlabs ? "on" : ""}`} onClick={() => setShowSlabs((s) => !s)} type="button" title="Tag a slab">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2"><rect x="4" y="3" width="12" height="17" rx="2" /><rect x="8" y="7" width="12" height="14" rx="2" /></svg>
          {taggedSlabs.length > 0 && <span className="composer-tool-n">{taggedSlabs.length}</span>}
        </button>
        <span className={`composer-count ${text.length > TEXT_MAX - 20 ? "warn" : ""}`}>{TEXT_MAX - text.length}</span>
        <button className="composer-post" onClick={() => void submit()} disabled={busy || (!text.trim() && taggedSlabs.length === 0)}>
          {busy ? "Posting…" : parentId ? "Reply" : "Post"}
        </button>
      </div>
    </div>
  );
}
