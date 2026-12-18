"use client";

// The pay-with / cash-out token picker — a custom dropdown (not a native <select>)
// so it can carry brand coins, a live quote per row, and the app's glass-and-green
// aesthetic. Closes on outside-click / Esc. Keyboard-reachable (button + listbox).

import { useEffect, useRef, useState } from "react";
import StockCoin from "./StockCoin";

export type TokenOption = {
  symbol: string;
  name: string;
  /** live quote line, e.g. "≈ 0.0804 AAPL" — optional, rendered dim on the right */
  quote?: string | null;
  disabled?: boolean;
  disabledLabel?: string;
};

export default function TokenPicker({
  label,
  options,
  value, // symbol
  onChange,
}: {
  label: string;
  options: TokenOption[];
  value: string;
  onChange: (symbol: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const selected = options.find((o) => o.symbol === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="tk-wrap" ref={ref}>
      <span className="tk-label">{label}</span>
      <button type="button" className={`tk-btn ${open ? "tk-open" : ""}`} onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open}>
        <StockCoin symbol={selected.symbol} size={24} />
        <span className="tk-sym">{selected.symbol}</span>
        <span className="tk-caret" aria-hidden="true">▾</span>
      </button>

      {open && (
        <div className="tk-menu" role="listbox">
          {options.map((o) => (
            <button
              key={o.symbol}
              type="button"
              role="option"
              aria-selected={o.symbol === value}
              disabled={o.disabled}
              className={`tk-row ${o.symbol === value ? "tk-sel" : ""}`}
              onClick={() => {
                if (o.disabled) return;
                onChange(o.symbol);
                setOpen(false);
              }}
            >
              <StockCoin symbol={o.symbol} size={30} />
              <span className="tk-meta">
                <span className="tk-row-sym">{o.symbol}</span>
                <span className="tk-row-name">{o.disabled ? o.disabledLabel ?? o.name : o.name}</span>
              </span>
              {o.quote && !o.disabled && <span className="tk-row-quote">{o.quote}</span>}
              {o.symbol === value && <span className="tk-check" aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      )}

      <style jsx>{`
        .tk-wrap {
          position: relative;
          display: inline-flex;
          align-items: center;
          gap: 9px;
          font-size: 12.5px;
        }
        .tk-label {
          color: var(--sc-text-dim, #9aa394);
          white-space: nowrap;
          letter-spacing: 0.02em;
        }
        .tk-btn {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          padding: 6px 10px 6px 7px;
          border-radius: 11px;
          background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.015));
          border: 1px solid rgba(154, 255, 0, 0.16);
          color: #f4f6ee;
          font-weight: 700;
          cursor: pointer;
          transition: border-color 0.15s ease, box-shadow 0.15s ease, transform 0.06s ease;
        }
        .tk-btn:hover {
          border-color: rgba(154, 255, 0, 0.4);
          box-shadow: 0 0 0 3px rgba(154, 255, 0, 0.07);
        }
        .tk-btn:active {
          transform: translateY(1px);
        }
        .tk-open {
          border-color: rgba(154, 255, 0, 0.55);
          box-shadow: 0 0 0 3px rgba(154, 255, 0, 0.09);
        }
        .tk-sym {
          font-family: var(--font-mono, ui-monospace, monospace);
          letter-spacing: 0.04em;
        }
        .tk-caret {
          font-size: 10px;
          color: var(--sc-text-dim, #9aa394);
          transition: transform 0.18s ease;
        }
        .tk-open .tk-caret {
          transform: rotate(180deg);
          color: #9aff00;
        }
        .tk-menu {
          position: absolute;
          top: calc(100% + 8px);
          left: 0;
          z-index: 40;
          min-width: 268px;
          padding: 6px;
          border-radius: 15px;
          background: linear-gradient(180deg, rgba(12, 18, 10, 0.98), rgba(6, 9, 6, 0.98));
          border: 1px solid rgba(154, 255, 0, 0.2);
          box-shadow: 0 24px 60px rgba(0, 0, 0, 0.6), 0 0 0 1px rgba(0, 0, 0, 0.4) inset,
            0 0 40px -12px rgba(154, 255, 0, 0.35);
          backdrop-filter: blur(14px);
          -webkit-backdrop-filter: blur(14px);
          animation: tk-pop 0.16s cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
        }
        @keyframes tk-pop {
          from {
            opacity: 0;
            transform: translateY(-6px) scale(0.97);
          }
          to {
            opacity: 1;
            transform: none;
          }
        }
        .tk-row {
          display: flex;
          align-items: center;
          gap: 11px;
          width: 100%;
          padding: 9px 11px;
          border: none;
          border-radius: 10px;
          background: transparent;
          color: #f4f6ee;
          text-align: left;
          cursor: pointer;
          transition: background 0.12s ease;
        }
        .tk-row:hover:not(:disabled) {
          background: rgba(154, 255, 0, 0.09);
        }
        .tk-row:disabled {
          opacity: 0.4;
          cursor: not-allowed;
        }
        .tk-sel {
          background: rgba(154, 255, 0, 0.06);
        }
        .tk-meta {
          display: flex;
          flex-direction: column;
          gap: 1px;
          min-width: 0;
          flex: 1;
        }
        .tk-row-sym {
          font-family: var(--font-mono, ui-monospace, monospace);
          font-weight: 700;
          font-size: 13px;
          letter-spacing: 0.04em;
        }
        .tk-row-name {
          font-size: 11px;
          color: var(--sc-text-dim, #9aa394);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .tk-row-quote {
          font-family: var(--font-mono, ui-monospace, monospace);
          font-size: 11px;
          color: #9aff00;
          white-space: nowrap;
        }
        .tk-check {
          color: #9aff00;
          font-weight: 800;
          margin-left: 4px;
        }
      `}</style>
    </div>
  );
}
