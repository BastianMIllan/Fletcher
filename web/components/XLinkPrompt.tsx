"use client";

// First-connect invite: the moment a wallet connects for the first time, offer to link an X
// account so the user can tweet-rip with the FLETCHER BOT. Shows once (localStorage), never
// for already-linked wallets. The modal itself is shared with the nav's "Link X" button.

import { useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { ripLiveConfig } from "@/lib/rip-live";
import XLinkModal from "./XLinkModal";

const DISMISS_KEY = "sc-xlink-prompted";

export default function XLinkPrompt() {
  const { address } = useAccount();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!address) return;
    if (typeof window === "undefined" || localStorage.getItem(DISMISS_KEY)) return;
    const cfg = ripLiveConfig();
    if (!cfg) return;
    let alive = true;
    // Only invite wallets that aren't linked yet — a returning linked user never sees this.
    void fetch(`${cfg.workerUrl}/xbot/link/${address}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { linked?: boolean }) => {
        if (alive && !j.linked) setOpen(true);
      })
      .catch(() => {
        /* worker unreachable — don't pester */
      });
    return () => {
      alive = false;
    };
  }, [address]);

  const dismiss = () => {
    if (typeof window !== "undefined") localStorage.setItem(DISMISS_KEY, "1");
    setOpen(false);
  };

  return <XLinkModal open={open} onClose={dismiss} onProceed={dismiss} />;
}
