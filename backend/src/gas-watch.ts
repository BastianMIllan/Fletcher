// GAS WATCHDOG — warn BEFORE the worker signer runs dry, not hours after.
//
// Every money leg the worker performs (mirror mints, Intake sweeps, payouts) is signed by one
// EOA on Robinhood Chain. When its native balance hits zero the failures are silent from the
// outside: sagas still start, cards are still bought, and then the last step reverts with
// "insufficient funds" and parks in manual_review. On 2026-09-02 that emptied mid-giveaway and
// nobody noticed until a round went quiet — a winner's card sat undelivered for hours, and any
// paid rip in that window would have stalled the same way.
//
// So: poll the balance on the maintenance tick and shout while there is still runway. Alerts
// go to the same Telegram bot the openings feed uses (reusing TELEGRAM_BOT_TOKEN, with
// TELEGRAM_ALERT_CHAT_ID falling back to TELEGRAM_CHANNEL_ID) and are rate-limited so a low
// balance doesn't spam the channel every tick. Recovery is announced once, which also re-arms
// the alert for the next dip.
//
// Fail-soft by construction: an RPC blip is logged and skipped, never thrown — a watchdog must
// not be able to take down the tick it rides on.

import type { Provider } from "ethers";
import { formatEther } from "ethers";

/** Roughly what one mirror mint costs at Robinhood Chain's fee levels (~150k gas at ~0.9 gwei).
 *  Only used to phrase alerts in the unit that actually matters to an operator: "N mints left". */
const MINT_COST_WEI = 137_326_128_192_000n;

export type GasWatchConfig = {
  provider: Provider;
  /** The worker's signing EOA — the address whose emptiness stops the world. */
  address: string;
  /** Alert while the balance is below this. */
  minWei: bigint;
  /** How often to actually hit the RPC (the tick itself runs far more often). */
  checkEveryMs: number;
  /** Minimum gap between two alerts about the same ongoing outage. */
  alertEveryMs: number;
  log: (m: string) => void;
  /** Optional Telegram push; absent = log-only. */
  notify?: (text: string) => Promise<void>;
};

export function gasWatch(cfg: GasWatchConfig): { tick: () => Promise<void> } {
  let lastCheck = 0;
  let lastAlert = 0;
  let low = false; // currently below the line — drives the one-shot recovery notice

  return {
    async tick(): Promise<void> {
      const now = Date.now();
      if (now - lastCheck < cfg.checkEveryMs) return;
      lastCheck = now;

      let bal: bigint;
      try {
        bal = await cfg.provider.getBalance(cfg.address);
      } catch (e) {
        cfg.log(`gas-watch: balance read failed (${String(e).slice(0, 90)})`);
        return; // a blind tick is not an emergency; the next one re-checks
      }

      const mints = bal / MINT_COST_WEI;
      if (bal >= cfg.minWei) {
        if (low) {
          low = false;
          const msg = `✅ GAS RECOVERED — worker signer ${cfg.address} back to ${formatEther(bal)} ETH (~${mints} mints)`;
          cfg.log(msg);
          void cfg.notify?.(msg).catch(() => {});
        }
        return;
      }

      low = true;
      if (now - lastAlert < cfg.alertEveryMs) return;
      lastAlert = now;
      const msg =
        `🚨 GAS LOW — worker signer ${cfg.address} holds ${formatEther(bal)} ETH on Robinhood Chain ` +
        `(~${mints} mirror mints left). Below this, rips buy the card and then FAIL to deliver it. ` +
        `Top it up.`;
      cfg.log(msg);
      void cfg.notify?.(msg).catch(() => {});
    },
  };
}

/** Telegram push for operator alerts. Plain sendMessage (no photo) so it can never fail on
 *  media the way the openings feed can. Returns silently on any transport error — an alert
 *  that cannot be delivered must not break the caller. */
export function telegramAlerter(botToken: string, chatId: string): (text: string) => Promise<void> {
  return async (text: string) => {
    try {
      await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      /* the log line already carries the alert */
    }
  };
}
