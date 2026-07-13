// LIVE OPENINGS -> TELEGRAM. Posts every completed pull (giveaways AND regular paid rips) to a
// Telegram channel with the SAME card composite image the X bot uses + the opening data. Gated by
// TELEGRAM_BOT_TOKEN + TELEGRAM_CHANNEL_ID; watches worker.recentOpenings() on the maintenance tick.
//
// Each opening posts exactly once (a persisted set of posted mints, crash-safe). On first enable it
// PRIMES silently — marks the existing backlog as posted without dumping it into the channel — so only
// new pulls from that point on get posted. No emojis (brand rule).

import type { Worker } from "./worker";
import { cardImageUrl, parseCardMeta } from "./xbot";

export type TelegramConfig = {
  worker: Worker;
  botToken: string;
  chatId: string; // @channelusername or a -100… numeric id
  siteUrl: string; // renders the composite image (…/api/x/card-image)
  dataDir: string;
  minValueUsd?: number; // optional floor to keep the channel high-signal (0 = post everything; giveaways always post)
  log: (m: string) => void;
};

const short = (a: string): string => (a && a.startsWith("0x") && a.length > 10 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || "someone");
const esc = (s: string): string => s.replace(/[<&>]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;"));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const ROBINHOOD_TX = "https://robinhoodchain.blockscout.com/tx/";

// Reads like the giveaway tweet — a sentence, not a stat block. Giveaways get the flywheel framing +
// CTA; paid rips state the buyer + pack + card. Both link the Robinhood mirror-mint tx when there is
// one (auto_sold Commons have no mirror, so the on-chain line is simply dropped). No emojis (brand rule).
type OpeningRow = { name?: string; valueUsd?: number; who?: string; packUsd?: number; via?: string; mirrorTx?: string };
function buildCaption(o: OpeningRow): string {
  const name = esc(o.name || "a graded card");
  const value = o.valueUsd ? ` (market ~$${Math.round(o.valueUsd)})` : "";
  const who = short(o.who || "");
  const onchain = o.mirrorTx ? `\n\nOn-chain: <a href="${ROBINHOOD_TX}${o.mirrorTx}">${ROBINHOOD_TX}${o.mirrorTx}</a>` : "";
  if (o.via === "giveaway") {
    return `<b>Flywheel giveaway — $FLETCHER holders.</b>\n\n${who} just won a free rip: <b>${name}</b>${value}.${onchain}\n\nHold $FLETCHER, get picked. Next drop in 2h.`;
  }
  const pack = o.packUsd ? `a $${Math.round(o.packUsd)} pack` : "a pack";
  return `${who} just ripped ${pack}: <b>${name}</b>${value}.${onchain}`;
}

type State = { posted: string[]; primed: boolean; backfilledAt?: number; backfillTag?: string };

export function telegramFeed(cfg: TelegramConfig): { tick: () => Promise<void> } {
  const log = cfg.log;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const statePath = `${cfg.dataDir}/telegram-posted.json`;
  const posted = new Set<string>();
  let primed = false;
  let backfilledAt: number | undefined;
  let backfillTag: string | undefined;
  try {
    if (fs.existsSync(statePath)) {
      const s = JSON.parse(fs.readFileSync(statePath, "utf8")) as State;
      for (const m of s.posted ?? []) posted.add(m);
      primed = !!s.primed;
      backfilledAt = s.backfilledAt;
      backfillTag = s.backfillTag;
    }
  } catch {
    /* start fresh */
  }
  const persist = () => {
    try {
      const arr = [...posted].slice(-8000); // cap the set so the file can't grow forever
      const tmp = `${statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ posted: arr, primed, backfilledAt, backfillTag } satisfies State));
      fs.renameSync(tmp, statePath);
    } catch {
      /* best-effort */
    }
  };

  // BACKFILL: set TELEGRAM_BACKFILL to any non-empty value to seed the channel with the FULL opening
  // history. Clears the posted set so the tick re-posts everything (oldest first, rate-limited). The
  // flag is keyed by VALUE — a run stamps it as the tag, so it fires ONCE per distinct value. To
  // re-run after clearing the channel (e.g. to re-post with a new caption format), just bump the value
  // (1 -> 2 -> 3). Leaving the same value set does nothing on restart.
  const backfillFlag = process.env.TELEGRAM_BACKFILL;
  if (backfillFlag && backfillFlag !== backfillTag) {
    posted.clear();
    primed = true; // skip the silent prime — the tick will post the (now unposted) backlog
    backfilledAt = Date.now();
    backfillTag = backfillFlag;
    persist();
    log(`telegram: backfill armed (tag=${backfillFlag}) — seeding the channel with the full opening history`);
  }

  async function sendPhoto(photoUrl: string, caption: string): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await fetch(`https://api.telegram.org/bot${cfg.botToken}/sendPhoto`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: cfg.chatId, photo: photoUrl, caption, parse_mode: "HTML" }),
        });
        if (r.ok) return true;
        const body = (await r.json().catch(() => ({}))) as { parameters?: { retry_after?: number }; description?: string };
        if (r.status === 429 && body.parameters?.retry_after) {
          await sleep((body.parameters.retry_after + 1) * 1000); // Telegram rate limit — wait it out and retry
          continue;
        }
        log(`telegram: sendPhoto ${r.status}: ${String(body.description ?? "").slice(0, 160)}`);
        return false;
      } catch (e) {
        log(`telegram: sendPhoto error: ${String(e).slice(0, 140)}`);
        return false;
      }
    }
    return false;
  }

  let busy = false;
  return {
    async tick(): Promise<void> {
      if (busy) return;
      busy = true;
      try {
        const openings = await cfg.worker.recentOpenings(200);

        // First enable ever: mark the existing backlog as posted WITHOUT posting it, so turning the
        // feed on doesn't flood the channel. Persisted, so this happens once — not on every restart.
        if (!primed) {
          for (const o of openings) if (o.mint) posted.add(o.mint);
          primed = true;
          persist();
          log(`telegram: primed — ${posted.size} existing openings marked; posting new pulls only`);
          return;
        }

        // Newest first from recentOpenings; reverse so the channel reads oldest -> newest.
        const fresh = openings.filter((o) => o.mint && !posted.has(o.mint)).reverse();
        let n = 0;
        for (const o of fresh) {
          const isGiveaway = o.via === "giveaway";
          if (!isGiveaway && (cfg.minValueUsd ?? 0) > 0 && (o.valueUsd || 0) < (cfg.minValueUsd as number)) {
            posted.add(o.mint); // below the floor — mark seen so we don't re-check it forever
            continue;
          }
          if (n >= 25) break; // batch large backfills across ticks; new pulls are few so normal ops never hit this
          n++;
          const meta = parseCardMeta(o.name || "");
          const img = cardImageUrl(cfg.siteUrl, { name: o.name, rarity: o.rarity, insuredUsd: o.valueUsd, image: o.image }, meta);
          const caption = buildCaption(o);
          const ok = await sendPhoto(img, caption);
          if (ok) {
            posted.add(o.mint);
            persist();
          }
          await sleep(2500); // stay under Telegram's per-channel rate limit (~20/min)
        }
      } catch (e) {
        log(`telegram: tick error (retry next interval): ${String(e).slice(0, 180)}`);
      } finally {
        busy = false;
      }
    },
  };
}
