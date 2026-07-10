"use client";

import { useState } from "react";
import type { PoolCard } from "@/lib/pool";
import GradedCard from "./GradedCard";
import CardModal from "./CardModal";

export default function PoolGrid({ cards }: { cards: PoolCard[] }) {
  const [selected, setSelected] = useState<PoolCard | null>(null);
  return (
    <>
      <div className="pool-grid">
        {cards.map((c, i) => (
          <button key={i} className="gcard-btn" onClick={() => setSelected(c)} aria-label={`View ${c.name}`}>
            <GradedCard name={c.name} image={c.image} valueUsd={c.valueUsd} grade={c.grade} />
          </button>
        ))}
      </div>
      {selected && <CardModal card={selected} onClose={() => setSelected(null)} />}
    </>
  );
}
