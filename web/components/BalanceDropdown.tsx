"use client";

// Header balance, as a dropdown of holdings. The trigger shows the USDG balance;
// opening it lists USDG plus every Robinhood stock token the wallet holds. Real
// balances come from on-chain balanceOf.

import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount, usePublicClient } from "wagmi";
import { ROBINHOOD_CHAIN_ID } from "@/lib/chain";
import { STOCKS } from "@/lib/stocks";
import { usd } from "@/lib/engine";
import UsdcLogo from "./UsdcLogo";
import StockCoin from "./StockCoin";

const ERC20 = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export default function BalanceDropdown({ usdgBalance }: { usdgBalance: number }) {
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: ROBINHOOD_CHAIN_ID });
  const [open, setOpen] = useState(false);
  const [holdings, setHoldings] = useState<Record<string, number>>({});
  const ref = useRef<HTMLDivElement>(null);

  // read each stock's on-chain balanceOf.
  useEffect(() => {
    if (!address || !publicClient) return;
    let alive = true;
    const load = async () => {
      const rows = await Promise.all(
        STOCKS.map(async (s) => {
          try {
            const bal = await publicClient.readContract({ address: s.address, abi: ERC20, functionName: "balanceOf", args: [address] });
            return [s.symbol, Number(bal) / 10 ** s.decimals] as const;
          } catch {
            return [s.symbol, 0] as const;
          }
        }),
      );
      if (alive) setHoldings(Object.fromEntries(rows.filter(([, v]) => v > 0)));
    };
    void load();
    const iv = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, [address, publicClient]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const stockRows = useMemo(
    () => STOCKS.map((s) => ({ ...s, units: holdings[s.symbol] ?? 0 })).filter((s) => s.units > 0),
    [holdings],
  );

  return (
    <div className="bd" ref={ref}>
      <button type="button" className={`bd-chip ${open ? "bd-open" : ""}`} onClick={() => setOpen((o) => !o)} title="Your balances">
        <UsdcLogo size={16} />
        <span className="bd-amt">{usd(usdgBalance, 2)}</span>
        {stockRows.length > 0 && <span className="bd-badge">+{stockRows.length}</span>}
        <span className="bd-caret" aria-hidden="true">▾</span>
      </button>

      {open && (
        <div className="bd-menu">
          <div className="bd-head">Balances</div>
          <div className="bd-row">
            <UsdcLogo size={26} />
            <span className="bd-meta">
              <span className="bd-sym">USDG</span>
              <span className="bd-name">Global Dollar</span>
            </span>
            <span className="bd-val">{usd(usdgBalance, 2)}</span>
          </div>
          {stockRows.map((s) => (
            <div className="bd-row" key={s.symbol}>
              <StockCoin symbol={s.symbol} size={26} />
              <span className="bd-meta">
                <span className="bd-sym">{s.symbol}</span>
                <span className="bd-name">{s.name}</span>
              </span>
              <span className="bd-val">{s.units.toFixed(5)}</span>
            </div>
          ))}
          {stockRows.length === 0 && (
            <div className="bd-empty">No stock positions yet. Sell a card into a stock to start one.</div>
          )}
        </div>
      )}

      <style jsx>{`
        .bd {
          position: relative;
          display: inline-flex;
        }
        .bd-chip {
          display: inline-flex;
          align-items: center;
          gap: 7px;
          padding: 6px 10px;
          border-radius: 11px;
          background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.015));
          border: 1px solid rgba(154, 255, 0, 0.16);
          color: #f4f6ee;
          font-weight: 700;
          font-size: 13px;
          cursor: pointer;
          transition: border-color 0.15s ease, box-shadow 0.15s ease;
        }
        .bd-chip:hover {
          border-color: rgba(154, 255, 0, 0.4);
        }
        .bd-open {
          border-color: rgba(154, 255, 0, 0.55);
          box-shadow: 0 0 0 3px rgba(154, 255, 0, 0.09);
        }
        .bd-amt {
          font-family: var(--font-mono, ui-monospace, monospace);
        }
        .bd-badge {
          font-size: 10px;
          font-weight: 800;
          color: #05070a;
          background: #9aff00;
          border-radius: 999px;
          padding: 1px 6px;
        }
        .bd-caret {
          font-size: 10px;
          color: var(--sc-text-dim, #9aa394);
          transition: transform 0.18s ease;
        }
        .bd-open .bd-caret {
          transform: rotate(180deg);
          color: #9aff00;
        }
        .bd-menu {
          position: absolute;
          top: calc(100% + 8px);
          right: 0;
          z-index: 60;
          min-width: 260px;
          padding: 8px;
          border-radius: 15px;
          background: linear-gradient(180deg, rgba(12, 18, 10, 0.98), rgba(6, 9, 6, 0.98));
          border: 1px solid rgba(154, 255, 0, 0.2);
          box-shadow: 0 24px 60px rgba(0, 0, 0, 0.6), 0 0 40px -12px rgba(154, 255, 0, 0.35);
          backdrop-filter: blur(14px);
          -webkit-backdrop-filter: blur(14px);
          animation: bd-pop 0.16s cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
        }
        @keyframes bd-pop {
          from {
            opacity: 0;
            transform: translateY(-6px) scale(0.97);
          }
          to {
            opacity: 1;
            transform: none;
          }
        }
        .bd-head {
          font-family: var(--font-mono, monospace);
          font-size: 10px;
          letter-spacing: 0.14em;
          text-transform: uppercase;
          color: var(--sc-text-dim, #9aa394);
          padding: 4px 8px 8px;
        }
        .bd-row {
          display: flex;
          align-items: center;
          gap: 11px;
          padding: 8px;
          border-radius: 10px;
        }
        .bd-row:hover {
          background: rgba(154, 255, 0, 0.06);
        }
        .bd-meta {
          display: flex;
          flex-direction: column;
          gap: 1px;
          flex: 1;
          min-width: 0;
        }
        .bd-sym {
          font-family: var(--font-mono, monospace);
          font-weight: 700;
          font-size: 13px;
        }
        .bd-name {
          font-size: 11px;
          color: var(--sc-text-dim, #9aa394);
        }
        .bd-val {
          font-family: var(--font-mono, monospace);
          font-size: 13px;
          color: #9aff00;
          white-space: nowrap;
        }
        .bd-empty {
          font-size: 11.5px;
          color: var(--sc-text-dim, #9aa394);
          padding: 4px 8px 6px;
          line-height: 1.5;
        }
      `}</style>
    </div>
  );
}
