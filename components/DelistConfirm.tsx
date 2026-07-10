"use client";

import { useEffect } from "react";
import type { Card } from "@/lib/types";

export default function DelistConfirm({
  card,
  onCancel,
  onConfirm,
}: {
  card: Card;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="cm-overlay" onClick={onCancel}>
      <div className="delist-modal" onClick={(e) => e.stopPropagation()}>
        <h3>Delist this card?</h3>
        <p className="dim">
          Are you sure you want to delist <b>{card.name}</b>? It&apos;ll be pulled from the SCALPERS marketplace and
          Collector Crypt&apos;s marketplace. Any standing offers stay escrowed until the bidders cancel.
        </p>
        <div className="delist-acts">
          <button className="sc-btn" onClick={onCancel}>
            Cancel
          </button>
          <button className="sc-btn-primary" onClick={onConfirm}>
            Yes, delist
          </button>
        </div>
      </div>
    </div>
  );
}
