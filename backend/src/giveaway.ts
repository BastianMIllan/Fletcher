// HOLDER FLYWHEEL GIVEAWAY — every hour, pick one eligible $FLETCHER holder and airdrop them a
// free rip, then tweet it. Reuses the proven rails:
//   - startRip with user.base = WINNER and giftPayer = the giveaway wallet (so any pre-purchase
//     refund goes BACK to the giveaway wallet, never to the winner).
//   - Intake.deposit(sagaId, amount) funded by the giveaway wallet (a separate, budget-isolated
//     wallet — its balance is the natural spend cap).
//   - the X bot's card-image + tweet primitives (postTweet / uploadMedia / cardImageUrl).
//
// SAFETY: gated by GIVEAWAY_ENABLED. Runs at most once/hour and once at a time (busy latch), no
// more than GIVEAWAY_MAX_PER_DAY in any rolling 24h, and self-stops when the wallet can't cover a
// pack. Contracts (LP / bonding curve), the treasury, the giveaway wallet itself and dust wallets
// (< GIVEAWAY_MIN_TOKENS) are never eligible.

import { Contract, Wallet, formatUnits } from "ethers";
import { randomInt } from "node:crypto";
import type { Worker } from "./worker";
import type { XCreds, XLinkStore } from "./xbot";
import { postTweet, uploadMedia, cardImageUrl, parseCardMeta } from "./xbot";

type Hex = `0x${string}`;

const USDG_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];
const INTAKE_DEPOSIT_ABI = ["function deposit(bytes32 sagaId, uint256 amount)"];

export type GiveawayRecord = {
  at: number;
  sagaId: string;
  winner: Hex;
  handle?: string; // @handle if the winner linked their X (and didn't hide it)
  tokens: string; // whole-token $FLETCHER balance at snapshot, display string e.g. "28,107"
  card?: { name?: string; image?: string; rarity?: string; insuredUsd?: number; mint?: string };
  mirrorTokenId?: string;
  txHash?: string; // Robinhood mint tx (mirror.txHash)
  tweetId?: string;
  state: string; // final saga state (completed / refunded / manual_review)
};

type GiveawayState = {
  lastRunAt: number;
  records: GiveawayRecord[];
  runTimes: number[]; // epoch ms of started giveaways (rolling 24h cap)
  inFlight?: { sagaId: string; winner: Hex; tokens: string; handle?: string; at: number };
};

export type GiveawayConfig = {
  worker: Worker;
  giveawaySigner: Wallet; // GIVEAWAY_PRIVATE_KEY — the funded, budget-isolated wallet
  intakeAddress: string;
  usdcAddress: string; // USDG on Robinhood
  vaultRecipient: string; // Solana CC vault
  fletcherToken: string; // $FLETCHER ERC20
  machineSlug: string; // "pokemon_25"
  minUsd: number; // eligibility floor in USD — holders must hold >= this much $FLETCHER by market value
  minTokensOverride?: bigint; // optional absolute floor (GIVEAWAY_MIN_TOKENS); when set, skips live pricing
  dexChain: string; // dexscreener chain slug, "robinhood"
  dexPairAddress?: string; // known FLETCHER pair — fallback price read if the token-search route hiccups
  intervalMs: number;
  maxPerDay: number;
  ccGachaUrl: string;
  holdersApi: string; // blockscout /api/v2/tokens/<addr>/holders
  explorerTxBase: string; // https://robinhoodchain.blockscout.com/tx/
  x: XCreds;
  links: XLinkStore;
  siteUrl: string;
  dataDir: string;
  exclude: Set<string>; // lowercased addrs never eligible (treasury, self, zero)
  log: (m: string) => void;
};

const genSagaId = (): Hex => ("0x" + require("node:crypto").randomBytes(32).toString("hex")) as Hex;
// Match QUIVER/lib/rip-live.ts + xbot.ts bridgeFeeBuffer EXACTLY (Across near-fixed fee).
const bridgeFeeBuffer = (ccBase: bigint): bigint => 250_000n + ccBase / 1000n;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const fmtWhole = (n: number) => Math.floor(n).toLocaleString("en-US");

export type GiveawayStatus = { enabled: boolean; intervalMs: number; nextDropAt: number };
export function giveawayEngine(cfg: GiveawayConfig): {
  tick: () => Promise<void>;
  list: () => GiveawayRecord[];
  status: () => GiveawayStatus;
  triggerNow: () => void;
  reschedule: () => void;
} {
  const log = cfg.log;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const statePath = `${cfg.dataDir}/giveaway-state.json`;
  let state: GiveawayState = { lastRunAt: 0, records: [], runTimes: [] };
  try {
    if (fs.existsSync(statePath)) state = { ...state, ...(JSON.parse(fs.readFileSync(statePath, "utf8")) as GiveawayState) };
  } catch (e) {
    throw new Error(`giveaway state ${statePath} unreadable — fix/remove before serving: ${String(e)}`);
  }
  const persist = () => {
    if (state.records.length > 500) state.records = state.records.slice(-500);
    const now = Date.now();
    state.runTimes = (state.runTimes ?? []).filter((t) => now - t < 24 * 3_600_000);
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
  };

  const usdg = new Contract(cfg.usdcAddress, USDG_ABI, cfg.giveawaySigner);
  const intake = new Contract(cfg.intakeAddress, INTAKE_DEPOSIT_ABI, cfg.giveawaySigner);

  /** Snapshot eligible holders: real EOAs holding >= minTokens, excluding contracts/treasury/self. */
  async function eligibleHolders(minTokens: bigint): Promise<{ addr: Hex; bal: bigint }[]> {
    const out: { addr: Hex; bal: bigint }[] = [];
    let url = cfg.holdersApi;
    for (let page = 0; page < 20; page++) {
      // eslint-disable-next-line no-await-in-loop
      const r = await fetch(url, { headers: { accept: "application/json" } }).catch(() => null);
      if (!r || !r.ok) break;
      // eslint-disable-next-line no-await-in-loop
      const j = (await r.json()) as { items?: any[]; next_page_params?: Record<string, string | number> };
      for (const h of j.items ?? []) {
        const a = (h.address?.hash ?? h.address) as string;
        if (!a || h.address?.is_contract) continue; // skip LP / bonding curve / any contract
        if (cfg.exclude.has(a.toLowerCase())) continue;
        const bal = BigInt(h.value ?? "0");
        if (bal < minTokens) continue; // below the eligibility floor
        out.push({ addr: a as Hex, bal });
      }
      if (!j.next_page_params) break;
      const qs = new URLSearchParams(Object.entries(j.next_page_params).map(([k, v]) => [k, String(v)]));
      url = `${cfg.holdersApi}?${qs.toString()}`;
    }
    return out;
  }

  /** Live $FLETCHER price in USD from DexScreener — the most-liquid pair where $FLETCHER is the base
   *  token, with the known-pair route as a fallback. Returns null if no sane positive price is found
   *  (caller then skips the hour rather than run an unpriced eligibility check). */
  async function fletcherPriceUsd(): Promise<number | null> {
    const pickFrom = (pairs: unknown): number | null => {
      if (!Array.isArray(pairs)) return null;
      const mine = (pairs as any[])
        .filter((p) => String(p?.baseToken?.address ?? "").toLowerCase() === cfg.fletcherToken.toLowerCase() && Number(p?.priceUsd) > 0)
        .sort((a, b) => Number(b?.liquidity?.usd ?? 0) - Number(a?.liquidity?.usd ?? 0));
      const px = Number(mine[0]?.priceUsd);
      return Number.isFinite(px) && px > 0 ? px : null;
    };
    // One pass over both DexScreener routes (token-search, then the known pair).
    const attempt = async (): Promise<number | null> => {
      try {
        const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${cfg.fletcherToken}`, { headers: { accept: "application/json" } });
        if (r.ok) {
          const px = pickFrom(((await r.json()) as { pairs?: unknown }).pairs);
          if (px) return px;
        }
      } catch {
        /* fall through to the known-pair route */
      }
      if (cfg.dexPairAddress) {
        try {
          const r = await fetch(`https://api.dexscreener.com/latest/dex/pairs/${cfg.dexChain}/${cfg.dexPairAddress}`, { headers: { accept: "application/json" } });
          if (r.ok) {
            const px = pickFrom(((await r.json()) as { pairs?: unknown }).pairs);
            if (px) return px;
          }
        } catch {
          /* both routes failed this pass */
        }
      }
      return null;
    };
    // Retry a few times — the very first outbound fetch right after a boot can cold-start/blip, and a
    // transient miss must never skip a whole giveaway hour.
    for (let i = 0; i < 3; i++) {
      const px = await attempt();
      if (px) return px;
      if (i < 2) await sleep(1500);
    }
    return null;
  }

  async function packPriceUsd(): Promise<number> {
    try {
      const r = await fetch(`${cfg.ccGachaUrl}/api/machines`, { headers: { accept: "application/json" } });
      const rows = ((await r.json()) as { machines?: { code: string; price: number }[] }).machines ?? [];
      const m = rows.find((x) => String(x.code) === cfg.machineSlug);
      if (m && Number(m.price) > 0) return Number(m.price);
    } catch {
      /* fall through to the tier default */
    }
    const n = Number(cfg.machineSlug.split("_").pop());
    return n > 0 ? n : 25; // pokemon_25 -> 25
  }

  /** Post the giveaway tweet with the card composite. Never throws (a tweet must never strand funds). */
  async function tweetGiveaway(rec: GiveawayRecord): Promise<string | null> {
    try {
      const who = rec.handle ? `@${rec.handle}` : short(rec.winner);
      const worth = rec.card?.insuredUsd ? ` (market ~$${Math.round(rec.card.insuredUsd).toLocaleString("en-US")})` : "";
      const tx = rec.txHash ? `\n\nOn-chain: ${cfg.explorerTxBase}${rec.txHash}` : "";
      const everyH = Math.max(1, Math.round(cfg.intervalMs / 3_600_000)); // cadence from GIVEAWAY_INTERVAL_MS
      const text =
        `Flywheel giveaway — $FLETCHER holders.\n\n` +
        `${who} (${rec.tokens} $FLETCHER) just won a free rip: ${rec.card?.name ?? "a graded card"}${worth}.` +
        `${tx}\n\nHold $FLETCHER, get picked. Next drop in ${everyH}h.`;
      const imgUrl = cardImageUrl(cfg.siteUrl, rec.card ?? {}, parseCardMeta(rec.card?.name ?? ""), { mirrorTokenId: rec.mirrorTokenId });
      const mediaId = await uploadMedia(cfg.x, imgUrl, log);
      return await postTweet(cfg.x, text, mediaId ? [mediaId] : undefined);
    } catch (e) {
      log(`giveaway: tweet failed (card is delivered regardless): ${String(e).slice(0, 140)}`);
      return null;
    }
  }

  /** Poll a giveaway saga to a terminal state, then record + tweet. */
  async function settle(sagaId: string, winner: Hex, tokens: string, handle: string | undefined): Promise<void> {
    const deadline = Date.now() + 8 * 60_000;
    for (;;) {
      const s = await cfg.worker.ripStatus(sagaId);
      const terminal = s.found && (s.status === "done" || s.state === "manual_review" || s.state === "refunded");
      if (terminal || Date.now() > deadline) {
        const card = s.found && s.card ? { name: s.card.name, image: s.card.image, rarity: s.card.rarity, insuredUsd: s.card.insuredUsd, mint: s.card.mint } : undefined;
        const mirror = s.found ? s.mirror : undefined;
        const rec: GiveawayRecord = {
          at: Date.now(),
          sagaId,
          winner,
          handle,
          tokens,
          state: s.found ? String(s.state) : "timeout",
          card,
          mirrorTokenId: mirror?.tokenId,
          txHash: mirror?.txHash,
        };
        // Only announce a genuine win (card delivered + minted). A refund/timeout is logged, not tweeted.
        const won = s.found && s.status === "done" && !!card && !!mirror;
        state.records.push(rec);
        state.inFlight = undefined;
        persist();
        if (won) {
          rec.tweetId = (await tweetGiveaway(rec)) ?? undefined;
          persist();
          log(`giveaway: ${handle ? "@" + handle : short(winner)} won ${rec.card?.name ?? "a card"}${rec.tweetId ? " (tweeted)" : ""}`);
        } else {
          log(`giveaway: saga ${sagaId.slice(0, 10)}… ended ${rec.state} (no card) — refund routes to the giveaway wallet, not tweeted`);
        }
        return;
      }
      await sleep(4000);
    }
  }

  let busy = false;
  return {
    list: () => state.records.slice().reverse(),

    // The real drop schedule for the frontend countdown. nextDropAt = last run + interval; before the
    // first run it's "now" (the next tick fires it). Persists across deploys (lastRunAt is on disk),
    // so the countdown does NOT reset when we redeploy.
    status: (): GiveawayStatus => ({
      enabled: process.env.GIVEAWAY_ENABLED === "1",
      intervalMs: cfg.intervalMs,
      nextDropAt: state.lastRunAt ? state.lastRunAt + cfg.intervalMs : Date.now(),
    }),

    // Force the NEXT tick to drop immediately (clears the hourly wait). Every gate — enabled, budget,
    // price, holders — still applies; this only skips the interval timer. After it drops, lastRunAt is
    // stamped fresh, so the cadence returns to a clean 1 hour from that drop.
    triggerNow: (): void => {
      state.lastRunAt = 0;
      persist();
      log("giveaway: manual trigger armed — next maintenance tick will drop");
    },

    // Reset the clock: stamp lastRunAt = now so the NEXT drop is a full interval from now (e.g. after
    // changing GIVEAWAY_INTERVAL_MS). No drop, no pack spent — just re-bases the countdown.
    reschedule: (): void => {
      state.lastRunAt = Date.now();
      persist();
      log(`giveaway: rescheduled — next drop in ${Math.round(cfg.intervalMs / 60000)}min`);
    },

    async tick(): Promise<void> {
      if (process.env.GIVEAWAY_ENABLED !== "1") return;
      if (busy) return;
      busy = true;
      try {
        // Resume a giveaway that was mid-flight across a restart (never re-deposit — the sagaId
        // guards the Intake deposit; just poll it home).
        if (state.inFlight) {
          const f = state.inFlight;
          log(`giveaway: resuming in-flight ${f.sagaId.slice(0, 10)}…`);
          await settle(f.sagaId, f.winner, f.tokens, f.handle);
        }
        if (Date.now() - state.lastRunAt < cfg.intervalMs) return; // not due yet

        const prevLastRunAt = state.lastRunAt;
        state.lastRunAt = Date.now(); // claim the hour up front (skips are still hourly, not spammy)
        persist();

        const now = Date.now();
        if ((state.runTimes ?? []).filter((t) => now - t < 24 * 3_600_000).length >= cfg.maxPerDay) {
          log(`giveaway: daily cap (${cfg.maxPerDay}) reached — skipping this hour`);
          return;
        }

        const price = await packPriceUsd();
        const ccBase = BigInt(Math.round(price * 1e6));
        const deposit = ccBase + bridgeFeeBuffer(ccBase);
        const bal = (await usdg.getFunction("balanceOf")(cfg.giveawaySigner.address)) as bigint;
        if (bal < deposit) {
          log(`giveaway: budget depleted — wallet ${short(cfg.giveawaySigner.address)} holds ${formatUnits(bal, 6)} USDG, need ${formatUnits(deposit, 6)}. Fund it to resume.`);
          return;
        }

        // Eligibility floor: a live USD value (default $50) unless an absolute token count is pinned.
        // Price only decides WHO qualifies; the spend is one pack capped by the wallet, so a price
        // swing can never change how much money leaves.
        let minTokens: bigint;
        let floorLabel: string;
        if (cfg.minTokensOverride && cfg.minTokensOverride > 0n) {
          minTokens = cfg.minTokensOverride;
          floorLabel = `${fmtWhole(Number(formatUnits(minTokens, 18)))} $FLETCHER (pinned)`;
        } else {
          const px = await fletcherPriceUsd();
          if (!px) {
            // Transient price-feed blip (a cold-start hiccup on the first request right after a boot).
            // Don't burn the whole hour on it — roll the clock back so the next 45s tick retries.
            state.lastRunAt = prevLastRunAt;
            persist();
            log(`giveaway: $FLETCHER price unavailable — will retry shortly (hour not consumed)`);
            return;
          }
          const whole = cfg.minUsd / px; // tokens worth $minUsd at the current price
          minTokens = BigInt(Math.ceil(whole * 1e6)) * 10n ** 12n; // 6-dec precision, rounded up, to 18-dec base units
          floorLabel = `$${cfg.minUsd} ≈ ${fmtWhole(whole)} $FLETCHER @ $${px.toPrecision(4)}`;
        }

        const holders = await eligibleHolders(minTokens);
        if (!holders.length) {
          log(`giveaway: no eligible holders this hour (floor ${floorLabel}) — skipping`);
          return;
        }
        const win = holders[randomInt(holders.length)]!;
        const link = cfg.links.byWallet(win.addr);
        const handle = link && !link.hidden ? link.handle : undefined;
        const tokens = fmtWhole(Number(formatUnits(win.bal, 18)));
        log(`giveaway: picked ${handle ? "@" + handle : short(win.addr)} from ${holders.length} holders over ${floorLabel} (winner holds ${tokens} $FLETCHER)`);

        // Arm the saga to mint to the WINNER; refunds route to the giveaway wallet.
        const sagaId = genSagaId();
        await cfg.worker.startRip({
          id: sagaId,
          user: { base: win.addr },
          machineSlug: cfg.machineSlug,
          pricePaidUsdc: deposit.toString(),
          gachaCostUsdc: deposit.toString(),
          vaultRecipient: cfg.vaultRecipient,
          via: "giveaway",
          giftPayer: cfg.giveawaySigner.address as Hex,
        });
        // Record in-flight BEFORE any money moves (crash-safe resume).
        state.inFlight = { sagaId, winner: win.addr, tokens, handle, at: Date.now() };
        state.runTimes = [...(state.runTimes ?? []), Date.now()];
        persist();

        // Fund it from the giveaway wallet (approve once, then deposit the exact amount).
        const allowance = (await usdg.getFunction("allowance")(cfg.giveawaySigner.address, cfg.intakeAddress)) as bigint;
        if (allowance < deposit) await (await usdg.getFunction("approve")(cfg.intakeAddress, (1n << 256n) - 1n)).wait();
        await (await intake.getFunction("deposit")(sagaId, deposit)).wait();
        log(`giveaway: funded saga ${sagaId.slice(0, 10)}… (${formatUnits(deposit, 6)} USDG) — waiting on the rip`);

        await settle(sagaId, win.addr, tokens, handle);
      } catch (e) {
        log(`giveaway: tick error (will retry next interval): ${String(e).slice(0, 180)}`);
      } finally {
        busy = false;
      }
    },
  };
}
