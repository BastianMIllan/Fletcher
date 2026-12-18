"use client";

import { useCallback, useEffect, useState } from "react";
import { useSignMessage } from "wagmi";
import Link from "next/link";
import { useScalpers } from "@/components/providers";
import { ripLiveConfig } from "@/lib/rip-live";
import { shortAddr, MACHINES } from "@/lib/engine";
import { fetchHyperEntries } from "@/lib/hyperpack";
import {
  fetchLeaderboard,
  pointsFromRips,
  fmtPoints,
  ripPoints,
  POINTS_PER_USD_RIPPED,
  POINTS_PER_USD_HYPER,
  POINTS_PER_GRAIL_HIT,
  type LeaderboardEntry,
} from "@/lib/points";
import "./points.css";

// Byte-match fletcher-backend/src/xbot.ts (the worker verifies this exact string).
const xTagVisibilityMessage = (hidden: boolean, wallet: string, ts: number) =>
  `FLETCHER: x-tag ${hidden ? "hide" : "show"} ${wallet.toLowerCase()} ts ${ts}`;

export default function PointsPage() {
  const { user, mounted, walletConnected, userRips } = useScalpers();
  const { signMessageAsync } = useSignMessage();

  // X link + tag visibility for the connected wallet (drives the Hide/Show X tag toggle).
  const [xLink, setXLink] = useState<{ linked: boolean; handle?: string; hidden?: boolean } | null>(null);
  const [tagBusy, setTagBusy] = useState(false);
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg || !walletConnected || !user.address) {
      setXLink(null);
      return;
    }
    let alive = true;
    void fetch(`${cfg.workerUrl}/xbot/link/${user.address}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { linked?: boolean; handle?: string; hidden?: boolean }) => {
        if (alive) setXLink({ linked: !!j.linked, handle: j.handle, hidden: !!j.hidden });
      })
      .catch(() => {
        if (alive) setXLink(null);
      });
    return () => {
      alive = false;
    };
  }, [walletConnected, user.address]);

  const toggleTag = useCallback(async () => {
    const cfg = ripLiveConfig();
    if (!cfg || !user.address || !xLink?.linked) return;
    const hidden = !xLink.hidden;
    setTagBusy(true);
    try {
      const ts = Date.now();
      const sig = await signMessageAsync({ message: xTagVisibilityMessage(hidden, user.address, ts) });
      const r = await fetch(`${cfg.workerUrl}/xbot/tag-visibility`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallet: user.address, hidden, ts, sig }),
      });
      if (r.ok) setXLink((p) => (p ? { ...p, hidden } : p));
    } catch {
      /* user rejected the signature, or a transient error — leave the state as-is */
    } finally {
      setTagBusy(false);
    }
  }, [user.address, xLink, signMessageAsync]);

  // The worker's /leaderboard is the ranking's source of truth (the airdrop pays off that
  // exact list). null = still loading; [] = loaded but empty (or worker not deployed yet).
  const [board, setBoard] = useState<LeaderboardEntry[] | null>(null);
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) {
      setBoard([]);
      return;
    }
    let alive = true;
    const load = async () => {
      const b = await fetchLeaderboard(cfg.workerUrl);
      if (alive) setBoard(b);
    };
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  // HYPER PACK tickets bought by this wallet (on-chain reads via the worker).
  const [hyperCount, setHyperCount] = useState<number | null>(null);
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg || !user.address) {
      setHyperCount(null);
      return;
    }
    let alive = true;
    const load = async () => {
      try {
        const entries = await fetchHyperEntries(cfg.workerUrl, user.address);
        if (alive) setHyperCount(entries.length);
      } catch {
        /* hyper not deployed/reachable — keep the dash */
      }
    };
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [user.address]);

  const me = user.address.toLowerCase();
  const myIdx = me && board ? board.findIndex((e) => e.user === me) : -1;
  const myEntry = myIdx >= 0 ? board![myIdx] : null;
  // Server tally when the wallet is on the board; otherwise derive from the durable rip
  // history with the same math, so a fresh ripper sees points before the board refreshes.
  const myPoints = myEntry?.points ?? pointsFromRips(userRips);
  const myRips =
    myEntry?.rips ?? userRips.filter((r) => r.machineSlug && (r.state === "completed" || r.state === "auto_sold")).length;
  const connected = mounted && walletConnected;
  const stat = (v: string | number) => (connected ? String(v) : "—");

  return (
    <div className="pts-page sc-container">
      <div className="sc-stat-row pts-statrow">
        <div className="sc-stat inv-stat">
          <span className="inv-stat-ico">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
              <path d="M12 3l2.7 5.6 6.3.9-4.5 4.3 1 6.2-5.5-3-5.5 3 1-6.2L3 9.5l6.3-.9L12 3z" />
            </svg>
          </span>
          <div>
            <div className="v mono">{stat(fmtPoints(myPoints))}</div>
            <div className="k">Total Points</div>
          </div>
        </div>
        <div className="sc-stat inv-stat">
          <span className="inv-stat-ico">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
              <path d="M7 4h10v4a5 5 0 0 1-10 0V4z" />
              <path d="M7 5H4.5v1.5A3.5 3.5 0 0 0 8 10M17 5h2.5v1.5A3.5 3.5 0 0 1 16 10" />
              <path d="M12 13v4M8.5 20h7M10 17h4" />
            </svg>
          </span>
          <div>
            <div className="v mono">{stat(myIdx >= 0 ? `#${myIdx + 1}` : "—")}</div>
            <div className="k">Rank</div>
          </div>
        </div>
        <div className="sc-stat inv-stat">
          <span className="inv-stat-ico">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <rect x="6" y="3" width="12" height="18" rx="2.5" />
              <path d="M6 8h12" />
            </svg>
          </span>
          <div>
            <div className="v mono">{stat(myRips)}</div>
            <div className="k">Gachas Opened</div>
          </div>
        </div>
        <div className="sc-stat inv-stat">
          <span className="inv-stat-ico">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
              <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" />
              <path d="M12 12l8-4.5M12 12v9M12 12L4 7.5" />
            </svg>
          </span>
          <div>
            <div className="v mono">{stat(myEntry?.hyperPacks ?? hyperCount ?? "—")}</div>
            <div className="k">Hyper Packs</div>
          </div>
        </div>
        <div className="sc-stat inv-stat">
          <span className="inv-stat-ico">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
              <path d="M13 2L5 13h6l-1 9 9-12h-6l0-8z" />
            </svg>
          </span>
          <div>
            <div className="v mono">{stat(myEntry?.grailHits ?? 0)}</div>
            <div className="k">Grail Break</div>
          </div>
        </div>
      </div>

      <div className="pts-cta">
        <a className="pts-btn" href="/gacha">
          Rip a pack →
        </a>
        <a className="pts-btn is-ghost" href="/games">
          Games →
        </a>
        {connected && xLink?.linked && (
          <button
            type="button"
            role="switch"
            aria-checked={!xLink.hidden}
            className="pts-tag-toggle"
            onClick={toggleTag}
            disabled={tagBusy}
            title="Show or hide your X @handle on the public leaderboard"
          >
            <span className="pts-tag-toggle-label">Show X tag</span>
            <span className={`pts-switch${!xLink.hidden ? " is-on" : ""}${tagBusy ? " is-busy" : ""}`}>
              <span className="pts-switch-knob" />
            </span>
          </button>
        )}
      </div>

      <div className="pts-grid">
        <section className="pts-board">
          <div className="pts-board-head">
            <span className="pts-board-title">Leaderboard</span>
            <span className="pts-live-pill">
              <i aria-hidden /> Updates every 30s
            </span>
          </div>
          <div className="pts-cols">
            <span>Rank</span>
            <span>Wallet</span>
            <span className="pts-opt">X Profile</span>
            <span className="pts-num pts-opt">Rips</span>
            <span className="pts-num pts-opt">Hyper</span>
            <span className="pts-num pts-opt">Grail</span>
            <span className="pts-num">Points</span>
          </div>
          <div className="pts-rows">
            {board === null ? (
              <div className="pts-empty">Loading the board…</div>
            ) : board.length === 0 ? (
              <div className="pts-empty">No points on the board yet — rip a pack to put your wallet on it.</div>
            ) : (
              board.map((e, i) => (
                <div key={e.user} className={`pts-row${i === 0 ? " is-first" : ""}${e.user === me ? " is-you" : ""}`}>
                  <span className="pts-rank">
                    {i + 1}
                    {i === 0 && (
                      <svg className="pts-crown" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden>
                        <path d="M3 17h18M4 16l-1-8 5.5 3L12 5l3.5 6L21 8l-1 8H4z" />
                      </svg>
                    )}
                  </span>
                  <span className="pts-wallet mono">
                    <Link className="pts-profile-link" href={`/profile/${e.user}`} title="View FLETCHER profile">
                      {shortAddr(e.user, 6)}
                    </Link>
                    {e.user === me && <em className="pts-you-chip">you</em>}
                  </span>
                  <span className="pts-opt">
                    {e.handle ? (
                      <a
                        className="pts-xtag"
                        href={`https://x.com/${e.handle}`}
                        target="_blank"
                        rel="noreferrer"
                        title={`@${e.handle} on X`}
                      >
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                          <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                        </svg>
                        @{e.handle}
                      </a>
                    ) : (
                      <span className="pts-nox">-</span>
                    )}
                  </span>
                  <span className="pts-num pts-opt mono">{e.rips}</span>
                  <span className="pts-num pts-opt mono">{e.hyperPacks}</span>
                  <span className="pts-num pts-opt mono">{e.grailHits}</span>
                  <span className="pts-num pts-points mono">{fmtPoints(e.points)}</span>
                </div>
              ))
            )}
          </div>
        </section>

        <aside className="pts-side">
          <div className="pts-panel">
            <div className="pts-panel-title">How points work</div>
            <div className="pts-subhead">Gacha packs · +{POINTS_PER_USD_RIPPED} pts per $1</div>
            {MACHINES.map((m) => (
              <div className="pts-kv" key={m.slug}>
                <span>
                  {m.name} <i className="pts-price">${fmtPoints(m.priceUsd)}</i>
                </span>
                <b className="is-red">+{fmtPoints(ripPoints(m.priceUsd))} pts</b>
              </div>
            ))}
            <div className="pts-subhead">Games</div>
            <div className="pts-kv">
              <span>Hyper Pack play</span>
              <b className="is-red">+{POINTS_PER_USD_HYPER} pts / $1</b>
            </div>
            <div className="pts-kv">
              <span>Grail Break hit</span>
              <b className="is-red">+{fmtPoints(POINTS_PER_GRAIL_HIT)} pts</b>
            </div>
            <p className="pts-note">
              Scored on what you actually pay at rip time. Hyper earns more per $1 because the
              posted odds run against you — a $300 play is {fmtPoints(300 * POINTS_PER_USD_HYPER)} pts.
              Every play counts: turbo rips, lost tickets, missed hits.
            </p>
          </div>

          <div className="pts-panel">
            <div className="pts-panel-title is-red">The airdrop</div>
            <p className="pts-note">
              We will airdrop <b>$FLETCHER</b> to the users with the most points. Allocations are
              ranked off this exact leaderboard at the snapshot — the more points you stack before
              it, the bigger your share. Date announced ahead of time.
            </p>
          </div>

          <p className="pts-fine">
            Points are a loyalty score with no cash value — they can&apos;t be bought, sold or
            transferred, and aren&apos;t a deposit, security or investment. Botted or self-dealing
            wallets can be disqualified; rules may change before the snapshot. Not financial advice.
          </p>
        </aside>
      </div>
    </div>
  );
}
