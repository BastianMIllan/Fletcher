"use client";

// /stake — "Stake $FLETCHER. Win a $100 slab every day."
// The worker's GET /stake-raffle drives tickets / schedule / history (snapshot-priced tickets
// are NOT derivable client-side); the FletcherStake contract drives balances + the 7-day lock.
// Styles live in the STYLES block below (page-scoped stk- classes on the app's sc- variables)
// so this feature stays inside its own new files.

import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { ripLiveConfig } from "@/lib/rip-live";
import StakePanel from "@/components/StakePanel";
import StakeDraws from "@/components/StakeDraws";
import { fetchStakeRaffle, stakeAddr, TICKET_USD, MAX_TICKETS, MIN_LOCK_DAYS, type StakeRaffleView } from "@/components/StakeData";

const STYLES = `
.stk-page { padding: 26px 0 64px; }
.stk-hero { margin-bottom: 22px; max-width: 760px; }
.stk-hero h1 { font-size: clamp(26px, 4.4vw, 40px); line-height: 1.12; color: var(--sc-text-hi); margin: 0 0 10px; letter-spacing: -0.01em; }
.stk-hero h1 b { color: var(--sc-gold); }
.stk-hero p { color: var(--sc-text-dim); font-size: 13.5px; line-height: 1.6; margin: 0; }
.stk-soon-pill { display: inline-block; margin-bottom: 12px; font-size: 10px; font-weight: 800; letter-spacing: 1.6px; text-transform: uppercase; color: var(--sc-gold); border: 1px solid rgba(154,255,0,0.38); border-radius: 999px; padding: 3px 11px; }
.stk-grid { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); gap: 16px; align-items: start; }
.stk-col { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.stk-panel { background: var(--sc-surface); border: 1px solid var(--sc-border); border-radius: 16px; padding: 18px; min-width: 0; }
.stk-panel-title { font-size: 10px; font-weight: 800; letter-spacing: 1.8px; text-transform: uppercase; color: var(--sc-gold); margin-bottom: 12px; }
.stk-dim { color: var(--sc-text-dim); font-size: 13px; line-height: 1.55; margin: 0; }
.stk-statgrid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-bottom: 14px; }
.stk-stat { background: var(--sc-surface-row); border: 1px solid var(--sc-border); border-radius: 12px; padding: 10px 12px; min-width: 0; }
.stk-stat .v { font-size: 17px; font-weight: 700; color: var(--sc-text-hi); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stk-stat .k { font-size: 10.5px; color: var(--sc-text-dim); margin-top: 3px; line-height: 1.35; }
.stk-cap { color: var(--sc-text-mute); font-size: 13px; }
.stk-btn { width: 100%; margin-top: 10px; padding: 11px 14px; border-radius: 11px; border: none; background: var(--sc-gold); color: #0a0b09; font-size: 13px; font-weight: 800; letter-spacing: 0.4px; cursor: pointer; }
.stk-btn:hover:not(:disabled) { filter: brightness(1.08); }
.stk-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.stk-btn.is-ghost { background: var(--sc-surface-solid); border: 1px solid var(--sc-border-hi); color: var(--sc-text); }
.stk-btn.is-ghost:hover:not(:disabled) { border-color: var(--sc-gold); filter: none; }
.stk-inputrow { display: flex; gap: 8px; margin-bottom: 12px; }
.stk-input { flex: 1; min-width: 0; background: var(--sc-surface-row); border: 1px solid var(--sc-border-hi); border-radius: 11px; padding: 11px 13px; font-size: 15px; color: var(--sc-text-hi); outline: none; }
.stk-input:focus { border-color: var(--sc-gold); }
.stk-max { flex-shrink: 0; padding: 0 14px; border-radius: 11px; border: 1px solid var(--sc-border-hi); background: var(--sc-surface-solid); color: var(--sc-gold); font-size: 11px; font-weight: 800; letter-spacing: 0.8px; cursor: pointer; }
.stk-max:disabled { opacity: 0.45; cursor: not-allowed; }
.stk-kv { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; font-size: 12.5px; color: var(--sc-text-dim); padding: 3px 0; }
.stk-kv b { color: var(--sc-text); font-weight: 600; }
.stk-green { color: var(--sc-gold); }
.stk-warn { margin-top: 10px; border: 1px dashed rgba(154,255,0,0.3); border-radius: 10px; padding: 9px 12px; font-size: 12px; line-height: 1.5; color: var(--sc-text-dim); }
.stk-err { margin-top: 10px; color: var(--sc-red); font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
.stk-note { margin-top: 10px; color: var(--sc-gold); font-size: 12.5px; line-height: 1.5; }
.stk-fine { margin: 8px 0 0; color: var(--sc-text-mute); font-size: 11.5px; line-height: 1.5; }
.stk-draw { background: radial-gradient(120% 90% at 50% 0%, rgba(154,255,0,0.07), rgba(154,255,0,0) 60%), var(--sc-surface); }
.stk-count { font-size: clamp(30px, 5vw, 42px); font-weight: 700; color: var(--sc-gold); text-shadow: 0 0 22px rgba(154,255,0,0.35); }
.stk-drawmeta { display: flex; gap: 20px; margin-top: 8px; font-size: 12.5px; color: var(--sc-text-dim); flex-wrap: wrap; }
.stk-drawmeta b { color: var(--sc-text-hi); }
.stk-rounds { display: flex; flex-direction: column; gap: 10px; }
.stk-round { background: var(--sc-surface-row); border: 1px solid var(--sc-border); border-radius: 12px; padding: 11px; min-width: 0; }
.stk-round-in { display: flex; gap: 12px; align-items: center; min-width: 0; }
.stk-round-img { width: 46px; height: 64px; border-radius: 6px; object-fit: contain; background: #0d1206; flex-shrink: 0; }
.stk-round-img.is-empty { background: var(--sc-surface-solid); }
.stk-round-body { flex: 1; min-width: 0; }
.stk-round-name { color: var(--sc-text-hi); font-size: 13.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.stk-round-sub { color: var(--sc-text-dim); font-size: 12px; margin-top: 3px; }
.stk-round-winner { color: var(--sc-gold); text-decoration: none; }
.stk-round-winner:hover { text-decoration: underline; }
.stk-round-links { display: flex; gap: 12px; margin-top: 4px; font-size: 12px; align-items: baseline; flex-wrap: wrap; }
.stk-round-links a { color: var(--sc-text-dim); text-decoration: underline; }
.stk-linkbtn { background: none; border: none; padding: 0; color: var(--sc-gold); font-size: 12px; text-decoration: underline; cursor: pointer; }
.stk-proof { margin-top: 10px; border-top: 1px dashed rgba(154,255,0,0.2); padding-top: 9px; font-size: 11px; line-height: 1.7; color: var(--sc-text-dim); overflow-wrap: anywhere; }
.stk-proof a { color: inherit; text-decoration: underline; }
.stk-proof-head { color: rgba(154,255,0,0.8); letter-spacing: 1.4px; font-size: 10px; text-transform: uppercase; margin-bottom: 3px; }
.stk-hi { color: var(--sc-text); }
@media (max-width: 940px) {
  .stk-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 720px) {
  .stk-page { padding: 18px 0 96px; }
  .stk-statgrid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stk-drawmeta { gap: 14px; }
}
`;

export default function StakePage() {
  const { address } = useAccount();
  const workerUrl = ripLiveConfig()?.workerUrl ?? process.env.NEXT_PUBLIC_WORKER_URL ?? null;
  const live = !!stakeAddr();

  const [raffle, setRaffle] = useState<StakeRaffleView | null>(null);
  const load = useCallback(() => {
    if (!workerUrl) return;
    void fetchStakeRaffle(workerUrl, address).then((v) => {
      if (v) setRaffle(v);
    });
  }, [workerUrl, address]);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [load]);

  const ticketUsd = raffle?.ticketUsd ?? TICKET_USD;
  const maxTickets = raffle?.maxTickets ?? MAX_TICKETS;
  const lockDays = raffle?.minLockDays ?? MIN_LOCK_DAYS;

  return (
    <div className="stk-page sc-container">
      <style>{STYLES}</style>
      <header className="stk-hero">
        {!live && <span className="stk-soon-pill">Goes live soon</span>}
        <h1>
          Stake <b>$FLETCHER</b>. Win a $100 slab every day.
        </h1>
        <p>
          Every ${ticketUsd} of staked value earns 1 raffle ticket, priced at the moment your stake
          lands (never repriced), up to {maxTickets} tickets per wallet. Tokens lock for a minimum of{" "}
          {lockDays} days — and every top-up re-locks your whole position for {lockDays} days — then
          stay staked, and in every draw, until you unstake. One ticket-weighted verifiable draw per
          day: the winner gets a ~$100 graded slab, ripped and delivered like any pack.
        </p>
      </header>
      <div className="stk-grid">
        <div className="stk-col">
          <StakePanel raffle={raffle} onChanged={load} />
        </div>
        <div className="stk-col">
          <StakeDraws raffle={raffle} workerUrl={workerUrl} />
        </div>
      </div>
    </div>
  );
}
