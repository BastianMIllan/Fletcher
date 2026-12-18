"use client";

import { useState } from "react";
import type { Card } from "@/lib/types";
import UsdcLogo from "./UsdcLogo";
import { ccThumb } from "@/lib/cc-market";

export default function InventoryCard({
  card,
  listed,
  offers,
  onOpen,
  onDelist,
}: {
  card: Card;
  listed: boolean;
  offers: number;
  onOpen: () => void;
  onDelist: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const grade =
    card.grade || (card.gradeCompany && card.gradeNum ? `${card.gradeCompany} ${card.gradeNum}` : "—");

  return (
    <div className="gcard mkt-card inv-card" onClick={onOpen}>
      <div className="gcard-img">
        {card.image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={ccThumb(card.image, 380)} alt={card.name} loading="lazy" decoding="async" />
        ) : (
          <div className="inv-ph" style={{ background: card.grad }}>
            <span className="inv-ph-glyph">{card.glyph}</span>
          </div>
        )}
        {listed && <span className="inv-listed-tag">Listed</span>}
        {offers > 0 && (
          <span className="inv-offer-badge">
            {offers} offer{offers > 1 ? "s" : ""}
          </span>
        )}
      </div>

      {listed && (
        <div className="inv-menu" onClick={(e) => e.stopPropagation()}>
          <button className="inv-dots" onClick={() => setMenu((m) => !m)} aria-label="Actions">
            ⋯
          </button>
          {menu && (
            <>
              <div className="inv-menu-back" onClick={() => setMenu(false)} />
              <div className="inv-menu-pop">
                <button
                  onClick={() => {
                    setMenu(false);
                    onDelist();
                  }}
                >
                  Delist
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <div className="gcard-body">
        <div className="gcard-name" title={card.name}>
          {card.name}
        </div>
        <div className="gcard-meta">
          <div>
            <span className="gcard-lbl">Value</span>
            <span className="gcard-val">
              <UsdcLogo size={14} />
              {Math.round(card.valueUsd).toLocaleString()}
            </span>
          </div>
          <div className="gcard-right">
            <span className="gcard-lbl">Grade</span>
            <span className="gcard-val">{grade}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
