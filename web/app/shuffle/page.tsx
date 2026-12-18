"use client";

// THE SHUFFLE — pay $5 for a 1-in-5 shot at a $25 gacha pack. FRONTEND PREVIEW build:
// the round result is decided locally and NO money moves — the real entry fee + a
// server-committed winning index (worker-side, verifiable) land before this goes live.
// The page owns the game state machine; ShellGame3D renders it.

import { useCallback, useRef, useState } from "react";
import ShellGame3D, { type ShellPhase } from "@/components/ShellGame3D";
import { packArt } from "@/lib/engine";
import styles from "./shuffle.module.css";

const ENTRY_USD = 5;
const PACK_USD = 25;

export default function ShufflePage() {
  const [phase, setPhase] = useState<ShellPhase>("loading");
  const [picked, setPicked] = useState<number | null>(null);
  const [rounds, setRounds] = useState({ played: 0, won: 0 });
  const winning = useRef(0);
  const art = packArt("pokemon_25");

  const play = useCallback(() => {
    // PREVIEW ONLY: local random. The live version gets the index from the worker
    // (committed before the shuffle, revealed after the pick — verifiable).
    winning.current = Math.floor(Math.random() * 5);
    setPicked(null);
    setPhase("shuffling");
  }, []);

  const onPick = useCallback((i: number) => {
    setPicked(i);
    setPhase("picked");
    setTimeout(() => {
      const won = i === winning.current;
      setPhase(won ? "reveal-win" : "reveal-lose");
      setRounds((r) => ({ played: r.played + 1, won: r.won + (won ? 1 : 0) }));
    }, 1300);
  }, []);

  const done = phase === "reveal-win" || phase === "reveal-lose";

  return (
    <div className={styles.fullStage}>
      <ShellGame3D
        phase={phase}
        front={art.front}
        back={art.back}
        pickedIndex={picked}
        onReady={() => setPhase((p) => (p === "loading" ? "idle" : p))}
        onShuffleDone={() => setPhase("present")}
        onPick={onPick}
      />

      {/* HUD */}
      <div className={styles.hud}>
        <div className={styles.title}>THE SHUFFLE</div>
        <div className={styles.sub}>
          {phase === "loading" && "Waking the beast…"}
          {phase === "idle" && `One of these five holds a $${PACK_USD} gacha pack. He knows which.`}
          {phase === "shuffling" && "Eyes on the packs."}
          {phase === "present" && "Pick one."}
          {phase === "picked" && "…"}
          {phase === "reveal-win" && `IT'S THE PACK. A $${PACK_USD} gacha rip is yours.`}
          {phase === "reveal-lose" && "Empty. The beast keeps his secret."}
        </div>

        {(phase === "idle" || done) && (
          <button className={styles.cta} onClick={play}>
            {done ? "Run it back" : `Shuffle`} · ${ENTRY_USD} <span className={styles.preview}>preview — no charge</span>
          </button>
        )}

        {rounds.played > 0 && (
          <div className={styles.score}>
            {rounds.won}/{rounds.played} packs hit
          </div>
        )}
      </div>

      {/* model attribution — required by CC-BY-4.0 */}
      <a
        className={styles.credit}
        href="https://sketchfab.com/3d-models/charizard-006-sv-661ea62da9b5405fb5b01407dd88bc47"
        target="_blank"
        rel="noopener noreferrer"
      >
        3D: "Charizard 006 SV" by jimmyho905 (CC-BY-4.0)
      </a>
    </div>
  );
}
