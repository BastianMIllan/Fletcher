"use client";

// NEXT DRAW countdown + DRAW HISTORY for /stake. One ticket-weighted verifiable draw per day;
// each settled round ships the proof fields the worker records (same family as the flywheel
// giveaway's keccak draw). Display-only here — the expander shows the recorded inputs and
// links the block, the delivery tx and the published snapshot.

import { useEffect, useState } from "react";
import Link from "next/link";
import { shortAddr } from "@/lib/engine";
import { EXPLORER_BLOCK, EXPLORER_TX, fmtCountdown, tsMs, type StakeRaffleView, type StakeRound } from "./StakeData";

const shortHash = (h: string) => (h.length > 18 ? `${h.slice(0, 10)}…${h.slice(-6)}` : h);

function ProofBlock({ r, workerUrl }: { r: StakeRound; workerUrl: string | null }) {
  const p = r.proof!;
  return (
    <div className="stk-proof mono">
      <div className="stk-proof-head">Verifiable draw{p.round !== undefined ? ` · round ${p.round}` : ""}</div>
      {(p.winningTicket ?? p.winnerIndex) !== undefined && (
        <div>
          winning ticket index <span className="stk-hi">{p.winningTicket ?? p.winnerIndex}</span>
          {p.totalTickets !== undefined ? ` of ${p.totalTickets} tickets` : ""}
          {(p.eligible ?? p.entrants) !== undefined ? ` across ${p.eligible ?? p.entrants} stakers` : ""}
        </div>
      )}
      {p.blockHash && (
        <div>
          block {p.blockNumber !== undefined ? `#${p.blockNumber} ` : ""}
          {p.blockNumber !== undefined ? (
            <a href={`${EXPLORER_BLOCK}${p.blockNumber}`} target="_blank" rel="noopener noreferrer">
              {shortHash(p.blockHash)}
            </a>
          ) : (
            shortHash(p.blockHash)
          )}
        </div>
      )}
      {p.snapshotHash && (
        <div>
          snapshot {shortHash(p.snapshotHash)}
          {workerUrl && p.round !== undefined && (
            <>
              {" · "}
              <a href={`${workerUrl}/stake-raffle/snapshot/${p.round}`} target="_blank" rel="noopener noreferrer">
                published snapshot
              </a>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default function StakeDraws({ raffle, workerUrl }: { raffle: StakeRaffleView | null; workerUrl: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const [openProof, setOpenProof] = useState<string | null>(null);

  const nextDrawAt = tsMs(raffle?.nextDrawAt);
  const rounds = raffle?.rounds ?? [];

  return (
    <>
      {/* ---- NEXT DRAW ---- */}
      <div className="stk-panel stk-draw">
        <div className="stk-panel-title">Next draw</div>
        <div className="stk-count mono">{nextDrawAt ? fmtCountdown(nextDrawAt - now) : "--:--:--"}</div>
        <div className="stk-drawmeta">
          <span>
            <b className="mono">{raffle?.totalTickets ?? "—"}</b> tickets in tonight&apos;s draw
          </span>
          <span>
            <b className="mono">{raffle?.stakerCount ?? "—"}</b> stakers
          </span>
        </div>
        <p className="stk-fine">Ticket-weighted verifiable draw. The winner&apos;s $100 slab is ripped and delivered like any pack.</p>
      </div>

      {/* ---- DRAW HISTORY ---- */}
      <div className="stk-panel">
        <div className="stk-panel-title">Winners</div>
        {rounds.length === 0 ? (
          <p className="stk-dim">No draws yet — the first winner lands after the first daily draw.</p>
        ) : (
          <div className="stk-rounds">
            {rounds.map((r) => {
              const key = `${r.round ?? ""}-${r.at}`;
              const opened = openProof === key;
              return (
                <div key={key} className="stk-round">
                  <div className="stk-round-in">
                    {r.card?.image ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={r.card.image} alt="" className="stk-round-img" />
                    ) : (
                      <div className="stk-round-img is-empty" />
                    )}
                    <div className="stk-round-body">
                      <div className="stk-round-name">{r.card?.name ?? "Slab being ripped…"}</div>
                      <div className="stk-round-sub">
                        Won by{" "}
                        <Link href={`/profile/${r.handle ?? r.winner}`} className="stk-round-winner">
                          {r.handle ? `@${r.handle}` : shortAddr(r.winner, 6)}
                        </Link>
                        {r.tickets !== undefined ? ` · ${r.tickets} ticket${r.tickets === 1 ? "" : "s"}` : ""}
                        {" · "}
                        {new Date(r.at).toLocaleDateString()}
                      </div>
                      <div className="stk-round-links">
                        {r.card?.insuredUsd ? <span className="stk-green">~${Math.round(r.card.insuredUsd).toLocaleString()}</span> : null}
                        {r.txHash && (
                          <a href={`${EXPLORER_TX}${r.txHash}`} target="_blank" rel="noopener noreferrer">
                            Delivery tx
                          </a>
                        )}
                        {r.proof && (
                          <button className="stk-linkbtn" onClick={() => setOpenProof(opened ? null : key)}>
                            {opened ? "Hide draw" : "Verify draw"}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                  {opened && r.proof && <ProofBlock r={r} workerUrl={workerUrl} />}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
