"use client";

import { useEffect, useState } from "react";
import type { Machine } from "@/lib/types";
import { useScalpers } from "./providers";
import { usd } from "@/lib/engine";
import { useAvailability } from "@/lib/useAvailability";
import UsdcLogo from "./UsdcLogo";
import TurboModal from "./TurboModal";
import PayTokenSelect from "./PayTokenSelect";
import StockCoin from "./StockCoin";
import type { RipPayWith } from "@/lib/useRipLive";

export default function RipButton({ machine }: { machine: Machine }) {
  const { rip, phase, user, mounted, launched, walletConnected } = useScalpers();
  // Machine-level policy: the vintage machine has NO turbo — the toggle never renders and a
  // rip can never send turbo:true, so a Common is always the real card, never a cash-out.
  const [turboOn, setTurbo] = useState(false);
  const turbo = machine.noTurbo ? false : turboOn;
  const [showTurboModal, setShowTurboModal] = useState(false);
  // Pay-with selection: null = USDG (default). A stock is swapped to the exact USDG deposit
  // first; "fletcher" pays the whole rip in $FLETCHER (fee waived, own deposit rail).
  const [payWith, setPayWith] = useState<RipPayWith | null>(null);
  // live "0.0804 AAPL" for the button when paying with a stock (from the free quote RPC)
  const [payQuote, setPayQuote] = useState<string | null>(null);
  // "0.08040 AAPL" -> "0.0804 AAPL" so the button label stays tight next to "Open Pack".
  const compactQuote = (() => {
    if (!payQuote) return null;
    const [amt, sym] = payQuote.split(" ");
    const n = Number(amt);
    if (!isFinite(n)) return payQuote;
    const short = n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
    return `${short} ${sym}`;
  })();
  const avail = useAvailability(machine.slug);

  const broke = mounted && walletConnected && !payWith && user.balanceUsdc < machine.priceUsd;
  // When the machine is low on inventory, only a Turbo rip can go through (Commons auto-sell).
  // A noTurbo machine has no such escape hatch: low inventory simply blocks the rip.
  const blockedLow = avail.status === "low" && !turbo;
  const disabled = !launched || phase !== "idle" || !walletConnected || broke || blockedLow;

  // Turbo Open explains itself first (modal) → confirm → rip. A plain Open just rips.
  const onClick = () => (turbo ? setShowTurboModal(true) : rip(machine, false, payWith ?? undefined));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {showTurboModal && (
        <TurboModal
          machine={machine}
          onCancel={() => setShowTurboModal(false)}
          onConfirm={() => {
            setShowTurboModal(false);
            rip(machine, true, payWith ?? undefined);
          }}
        />
      )}
      <PayTokenSelect priceUsd={machine.priceUsd} feeUsd={machine.feeUsd} value={payWith} onChange={setPayWith} onSelectedQuote={setPayQuote} />
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <button
          className="sc-btn-primary sc-btn-lg"
          style={{ flex: 1 }}
          disabled={disabled}
          onClick={onClick}
          title={blockedLow ? (machine.noTurbo ? "Low on inventory — check back soon" : "Low on inventory — turn on Turbo to open it now") : undefined}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
            <span>{turbo ? "Turbo Open" : "Open Pack"}</span>
            {payWith === "fletcher" ? (
              <>
                <StockCoin symbol="FLETCHER" size={18} />
                <span style={{ fontVariantNumeric: "tabular-nums" }}>{payQuote ?? "… FLETCHER"}</span>
              </>
            ) : payWith ? (
              <>
                <StockCoin symbol={payWith.symbol} size={18} />
                <span style={{ fontVariantNumeric: "tabular-nums" }}>{compactQuote ?? `… ${payWith.symbol}`}</span>
              </>
            ) : (
              <>
                <UsdcLogo size={16} /> {usd(machine.priceUsd, 0)}
              </>
            )}
          </span>
        </button>

        {/* Turbo toggle — mirrors Collector Crypt's own UX. Hidden on noTurbo machines. */}
        {!machine.noTurbo && (
        <button
          type="button"
          onClick={() => setTurbo((t) => !t)}
          aria-pressed={turbo}
          title="Turbo: if you hit a Common, it's instantly sold for cash and credited to your wallet. Lets you open machines that are low on inventory."
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            background: "transparent",
            border: "none",
            cursor: "pointer",
            color: "var(--text-dim, #9aa3b2)",
            fontSize: 12.5,
            fontWeight: 600,
            whiteSpace: "nowrap",
          }}
        >
          Turbo
          <span
            style={{
              position: "relative",
              width: 38,
              height: 22,
              borderRadius: 999,
              background: turbo ? "linear-gradient(90deg,#7c4dff,#4f8bff)" : "rgba(255,255,255,0.14)",
              transition: "background .18s ease",
              flex: "0 0 auto",
            }}
          >
            <span
              style={{
                position: "absolute",
                top: 2,
                left: turbo ? 18 : 2,
                width: 18,
                height: 18,
                borderRadius: "50%",
                background: "#fff",
                transition: "left .18s ease",
              }}
            />
          </span>
        </button>
        )}
      </div>

      {/* Live availability hint — never let the user click blind into a depleted machine. */}
      {avail.status === "low" && (
        <div style={{ fontSize: 12, color: "#f0883e", lineHeight: 1.4 }}>
          {machine.noTurbo
            ? "● Low on inventory right now. This machine has no Turbo — try again later or try another pack."
            : turbo
              ? "● Low on inventory — Turbo on, a Common will be auto-sold for cash."
              : "● Low on inventory right now. Turn on Turbo to open it, or try another pack."}
        </div>
      )}
      {avail.status === "live" && (
        <div style={{ fontSize: 12, color: "#3fb950" }}>● In stock — ready to open.</div>
      )}
    </div>
  );
}
