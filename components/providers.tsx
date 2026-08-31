"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { Card, Machine, PackResult, Rarity, UserState, WinnerEntry } from "@/lib/types";
import { RARITIES } from "@/lib/types";
import { getMachine, openPack, seededWinners, usd } from "@/lib/engine";
import type { RipPayWith } from "@/lib/useRipLive";
import { parseGradedName, gradedFields } from "@/lib/cards";
import { revealStages, revealAtMs } from "@/lib/reveal-stages";
import { useWalletUsdc } from "@/lib/useWalletUsdc";
import { useSignMessage } from "wagmi";
import { useRipLive, type BuyListingArg, type RipLivePhase } from "@/lib/useRipLive";
import { listingToCard } from "@/lib/cc-market";
import type { CcListing } from "@/lib/cc-market";
import { ripLiveConfig, fetchUserRips, fetchUserListings, fetchSellQuote, postSell, waitForSell, genSagaId, sellMessage, offerCancelMessage, postOfferCancel, type RipStatus, type SellEvent, type OfferStatus } from "@/lib/rip-live";

type RevealPhase = "idle" | "booting" | "charging" | "revealed" | "error";

// CC rarity strings (lowercase from the API; may include tiers above our four) → our tiers.
const CC_RARITY: Record<string, Rarity> = {
  common: "Common",
  uncommon: "Uncommon",
  rare: "Rare",
  epic: "Epic",
  legendary: "Epic",
  grail: "Epic",
};

// Single launch switch. Pre-launch we GATE every money-moving action (rip / buy / sell) —
// no fake balances, no play-money economy. The wallet + real USDC balance ARE live; the
// actions light up only when the contracts are deployed. Flip to true at mainnet launch.
export const LAUNCHED = true;

// Marketplace BUY switch — separate from LAUNCHED. The full buy pipeline (deposit on Robinhood Chain →
// bridge → CC /marketplace/buy → mirror mint) IS built; this gates whether the Buy button is
// live. Default OFF so the storefront never half-runs a purchase. Flip via env — set
// NEXT_PUBLIC_MARKET_LIVE=1 (locally to test, then on Render) AFTER a supervised live test buy
// passes. Never flip it on just to make a button look alive.
export const MARKET_LIVE = process.env.NEXT_PUBLIC_MARKET_LIVE === "1";

interface Ctx {
  user: UserState;
  winners: WinnerEntry[];
  mounted: boolean;
  result: PackResult | null;
  ripMachine: Machine | null;
  phase: RevealPhase;
  /** Timestamp the pack-opening cinematic clock starts (set when the boot sequence ends). */
  revealStartAt: number;
  /** True once a real wallet is connected — balance + address are then on-chain. */
  walletConnected: boolean;
  /** Master switch: money-moving actions are gated until the contracts are deployed. */
  launched: boolean;
  /** A live (real-payment) rip is in flight — the boot screen holds until it resolves. */
  bootHold: boolean;
  /** Set when a live rip fails/escalates — RevealOverlay shows it (phase === "error"). */
  ripError: string | null;
  /** The notice is a POSITIVE outcome (Common auto-sold, cash credited), not a failure. */
  ripNoticeOk: boolean;
  /** The current reveal is a TURBO rip (a Common is auto-sold for cash; anything else is kept). */
  ripTurbo: boolean;
  /** Durable rip history from the worker (oldest first) — feeds the inventory activity panel. */
  userRips: RipStatus[];
  /** Durable instant-sell history — also feeds the activity panel. */
  userSells: SellEvent[];
  rip: (m: Machine, turbo?: boolean, payWith?: RipPayWith) => Promise<void>;
  /** REAL instant sell (escrow -> CC buyback -> USDC payout on Robinhood Chain). Resolves to the paid USD. */
  sellLive: (card: Card) => Promise<number>;

  /** Boot sequence done → roll into the pack-opening cinematic. */
  startReveal: () => void;
  closeReveal: () => void;
  buyCard: (card: Card) => void;
  /** REAL marketplace buy of a CC listing (deposit on Robinhood Chain → bridge → CC buy → mirror). */
  buyListingLive: (listing: CcListing, onPhase?: (p: RipLivePhase, s?: RipStatus) => void) => Promise<RipStatus & { paidUsd?: number }>;
  /** REAL escrow-backed offer on a CC listing (deposit → bridge → CC offer; open until
   *  accepted or cancelled). Resolves once PLACED. */
  makeOfferLive: (listing: CcListing, bidUsd: number, onPhase?: (p: RipLivePhase, s?: OfferStatus) => void) => Promise<OfferStatus>;
  /** Cancel the user's open offer (signed) — escrow releases and the refund bridges back. */
  cancelOfferLive: (offer: { id: string; cardMint: string }) => Promise<void>;
  /** GIFT: buy a pack for a friend (deposit on Robinhood Chain, parks until opened). `bind` locks who may
   *  claim — a wallet, an X @handle, or nothing (open link). Returns the bearer claim token. */
  giftLive: (
    machine: { slug: string; priceUsd: number; name?: string; image?: string },
    bind?: { wallet?: string; xHandle?: string },
    onPhase?: (p: RipLivePhase) => void
  ) => Promise<{ token: string }>;
  /** GIFT: open a claimed gift — runs the rip now and plays the reveal cinematic (no payment). */
  openGift: (token: string, machineSlug: string) => Promise<void>;
}

const ScalpersCtx = createContext<Ctx | null>(null);

export function useScalpers(): Ctx {
  const v = useContext(ScalpersCtx);
  if (!v) throw new Error("useScalpers must be used within <Providers>");
  return v;
}

const INITIAL_WINNERS = seededWinners(18, 7331);

export function Providers({ children }: { children: React.ReactNode }) {
  const [mounted, setMounted] = useState(false);
  const [user, setUser] = useState<UserState>({
    address: "",
    balanceUsdc: 0,
    collection: [],
    pulls: [],
    points: 0,
  });
  // Real on-chain USDC balance for the connected wallet (Robinhood Chain). When a wallet
  // connects we seed the displayed balance + address from the chain; the demo
  // economy (rip/buy/sell) then adjusts locally. Disconnect restores the mock.
  const wallet = useWalletUsdc();
  const { signMessageAsync } = useSignMessage(); // gasless auth signatures (sell/list/delist)
  const { ripLive, buyLive, offerLive, memberBuyLive, giftLive, openGiftLive, ensureMirrorApproval, ready: ripLiveReady } = useRipLive(); // real Robinhood payment + worker poll (no float)
  const [liveActive, setLiveActive] = useState(false); // a real rip is in-flight -> boot screen holds
  const [ripError, setRipError] = useState<string | null>(null); // live-rip notice message
  const [ripNoticeOk, setRipNoticeOk] = useState(false); // notice is POSITIVE (cash credited), not an error
  const [ripTurbo, setRipTurbo] = useState(false); // this reveal is a TURBO rip (Common -> cash, else keep)
  const [userRips, setUserRips] = useState<RipStatus[]>([]); // durable rip history (activity feed)
  const [userSells, setUserSells] = useState<SellEvent[]>([]); // durable instant-sell history
  const startRevealRef = useRef<() => void>(() => {});
  const seededFor = useRef<string | null>(null);
  const [winners, setWinners] = useState<WinnerEntry[]>(INITIAL_WINNERS);
  const [result, setResult] = useState<PackResult | null>(null);
  const [ripMachine, setRipMachine] = useState<Machine | null>(null);
  const [phase, setPhase] = useState<RevealPhase>("idle");
  const [revealStartAt, setRevealStartAt] = useState(0); // cinematic clock — starts when boot ends
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const ripping = useRef(false);
  const pendingRes = useRef<PackResult | null>(null); // result held during the boot sequence

  useEffect(() => {
    setMounted(true);
    let alive = true;
    // Real live winners straight from CC (keyless /api/getAllWinners via our proxy).
    // Falls back to the seeded mock if CC is unreachable so the feed never empties.
    const load = async () => {
      try {
        const r = await fetch("/api/winners?count=30", { cache: "no-store" });
        const j = await r.json();
        if (alive && Array.isArray(j?.winners) && j.winners.length) {
          setWinners(j.winners.slice(0, 30));
        }
      } catch {
        /* keep whatever's on screen */
      }
    };
    load();
    const iv = setInterval(load, 20000);
    return () => {
      alive = false;
      clearInterval(iv);
      timers.current.forEach(clearTimeout);
    };
  }, []);

  // The displayed balance + address ARE the connected wallet's real on-chain values.
  // Disconnected = no wallet = empty (no fake balance). The collection stays empty until
  // the deployed MirrorCard is read at launch.
  useEffect(() => {
    if (wallet.isConnected && wallet.address) {
      if (seededFor.current !== wallet.address && wallet.usdc !== undefined) {
        seededFor.current = wallet.address;
        const addr = wallet.address;
        const bal = wallet.usdc;
        setUser((u) => ({ ...u, address: addr, balanceUsdc: bal }));
      }
    } else if (!wallet.isConnected && seededFor.current !== null) {
      seededFor.current = null;
      setUser((u) => ({ ...u, address: "", balanceUsdc: 0 }));
    }
  }, [wallet.isConnected, wallet.address, wallet.usdc]);

  // INVENTORY HYDRATION from the worker's DURABLE rip history — the collection survives any
  // browser crash/refresh (local state alone lost a real card's display once). Kept cards
  // (state "completed") merge in, deduped by mint; auto-sold ones are not owned.
  const hydratedFor = useRef<string | null>(null);
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg || !wallet.isConnected || !wallet.address) return;
    if (hydratedFor.current === wallet.address) return;
    hydratedFor.current = wallet.address;
    const addr = wallet.address as `0x${string}`;
    void Promise.all([fetchUserRips(cfg.workerUrl, addr), fetchUserListings(cfg.workerUrl, addr)]).then(([{ rips, sells }, myListings]) => {
      setUserRips(rips); // newest last from the store — the activity panel reverses
      setUserSells(sells);
      // TIME-AWARE ownership: instant-sold cards go back into CC's machines and can be
      // RE-PULLED (it happened live — Poliwhirl sold 05:12, re-ripped 05:13). A sale only
      // unowns a mint if it happened AFTER the latest rip of that mint; a mint-keyed
      // blacklist would hide a re-pulled card forever.
      const latestRipAt = new Map<string, number>();
      for (const r of rips) {
        if (r.state !== "completed" || !r.card?.mint) continue;
        const t = r.at ?? 0;
        if (t >= (latestRipAt.get(r.card.mint) ?? -1)) latestRipAt.set(r.card.mint, t);
      }
      const soldAfterRip = (mint: string, when?: number) => (when ?? 0) >= (latestRipAt.get(mint) ?? 0);
      const soldMints = new Set(sells.filter((s) => s.state === "completed" && soldAfterRip(s.cardMint, s.at)).map((s) => s.cardMint));
      // A member listing that SOLD means the mirror left this wallet — same as a sell.
      for (const l of myListings) {
        if ((l.status === "sold_paid" || l.status === "sold_pending_payout") && soldAfterRip(l.cardMint, l.soldAt ?? l.listedAt)) soldMints.add(l.cardMint);
      }
      // ON-CHAIN truth beats all bookkeeping: a rip whose mirror this wallet no longer owns
      // (member-buy, transfer) is not theirs — drop it even if every record was lost. BUT only
      // unown a mint when NO other rip of that mint is still held: a re-pull re-acquires the card,
      // and a corrupted zero-tokenId rip record must never strip a sibling rip that IS owned (that
      // silently hid a live card the user still holds).
      const heldMints = new Set<string>();
      for (const r of rips) {
        if (r.state === "completed" && r.card?.mint && !r.mirrorGone && r.mirror?.tokenId && r.mirror.tokenId !== "0") {
          heldMints.add(r.card.mint);
        }
      }
      for (const r of rips) if (r.mirrorGone && r.card?.mint && !heldMints.has(r.card.mint)) soldMints.add(r.card.mint);
      // Drop any sold card the local state still carries (e.g. single-wallet test).
      if (soldMints.size) setUser((u) => ({ ...u, collection: u.collection.filter((c) => !soldMints.has(c.mint)) }));
      // One card per mint. A re-pull is a fresh acquisition (fresh 72h window) and two rip records
      // of the same card must not dupe. Prefer the record whose mirror this wallet still HOLDS (a
      // corrupted zero-tokenId re-mint must never win over the owned copy), then the latest.
      const heldScore = (r: (typeof rips)[number]) => (!r.mirrorGone && r.mirror?.tokenId && r.mirror.tokenId !== "0" ? 1 : 0);
      // Best display name per mint: a recycled/re-pull record can carry a generic "Graded Card"
      // placeholder while a sibling rip of the same physical card holds the real graded name —
      // prefer any sibling whose name parses to a real grade so it never renders as "Graded Card".
      const bestNameByMint = new Map<string, string>();
      const byMint = new Map<string, (typeof rips)[number]>();
      for (const r of rips) {
        if (r.state !== "completed" || !r.card || typeof r.card.name !== "string") continue;
        const nm = bestNameByMint.get(r.card.mint);
        if (!nm || (!parseGradedName(nm).grade && !!parseGradedName(r.card.name).grade)) bestNameByMint.set(r.card.mint, r.card.name);
        const prev = byMint.get(r.card.mint);
        if (!prev || heldScore(r) > heldScore(prev) || (heldScore(r) === heldScore(prev) && (r.at ?? 0) >= (prev.at ?? 0))) {
          byMint.set(r.card.mint, r);
        }
      }
      const kept = [...byMint.values()];
      if (!kept.length) return;
      setUser((u) => {
        const have = new Set(u.collection.map((c) => c.mint));
        const restored: Card[] = kept
          .filter((r) => !have.has(r.card!.mint) && !soldMints.has(r.card!.mint))
          .map((r) => {
            const lc = r.card!;
            const displayName = bestNameByMint.get(lc.mint) ?? lc.name;
            const g = gradedFields(displayName, lc); // explicit worker attrs first, best-name parse fallback
            const rarity: Rarity =
              CC_RARITY[String(lc.rarity ?? "").toLowerCase()] ??
              ((RARITIES as readonly string[]).includes(lc.rarity) ? (lc.rarity as Rarity) : "Common");
            return {
              mint: lc.mint,
              name: displayName,
              set: "",
              year: g.year,
              num: g.num,
              gradeCompany: g.gradeCompany,
              gradeNum: g.gradeNum,
              grade: g.grade,
              valueUsd: lc.insuredUsd || 0,
              rarity,
              category: "Pokemon",
              grad: "",
              glyph: "",
              image: lc.image,
              back: lc.back,
              viaRip: true,
              // The REAL rip time, not "now" — Date.now() here restarted the 72h buyback
              // countdown on every refresh, displaying eligibility the worker would deny.
              acquiredAt: r.at ?? Date.now(),
              // per-machine CC buyback (85 / 90 / 93) — a flat 85 under-quoted Grail rips.
              // `?? 85`, NOT `|| 85`: a noBuyback machine's 0 is a real value that must
              // survive (the vintage machine has no instant buyback at all).
              buybackPct: (r.machineSlug ? getMachine(r.machineSlug)?.buybackPct : undefined) ?? 85,
              mirrorTokenId: r.mirror?.tokenId,
            } as Card;
          });
        return restored.length ? { ...u, collection: [...restored, ...u.collection] } : u;
      });
    });
  }, [wallet.isConnected, wallet.address]);

  const fireConfetti = useCallback(async (rarity: PackResult["rarity"]) => {
    if (rarity === "Common" || rarity === "Uncommon") return;
    try {
      const confetti = (await import("canvas-confetti")).default;
      const colors =
        rarity === "Epic"
          ? ["#9aff00", "#9aff00", "#ffffff", "#c9ccd3"]
          : ["#9aff00", "#ffffff", "#b3b8c2", "#9aff00"];
      confetti({ particleCount: rarity === "Epic" ? 220 : 120, spread: 90, origin: { y: 0.4 }, colors });
      if (rarity === "Epic") {
        timers.current.push(
          setTimeout(() => confetti({ particleCount: 160, angle: 60, spread: 80, origin: { x: 0 }, colors }), 250)
        );
        timers.current.push(
          setTimeout(() => confetti({ particleCount: 160, angle: 120, spread: 80, origin: { x: 1 }, colors }), 400)
        );
      }
    } catch {
      /* best-effort */
    }
  }, []);

  const rip = useCallback(
    async (m: Machine, turbo = false, payWith?: RipPayWith) => {
      if (!LAUNCHED) return; // gated until the contracts are live
      if (phase !== "idle" || ripping.current) return;
      // Stock payers do not need a USDG balance — the swap mints the exact deposit.
      if (!payWith && user.balanceUsdc < m.priceUsd) return;

      // LIVE (NO FLOAT): pay real USDG on Robinhood Chain -> the worker sweeps + bridges it to Solana ->
      // buys the pack -> mints the mirror. We poll for the result, then reveal the REAL card.
      // Active once the deploy env is wired (ripLiveReady). The boot screen holds during it.
      if (ripLiveReady) {
        ripping.current = true;
        setRipMachine(m);
        setRipError(null);
        setRipNoticeOk(false);
        setRipTurbo(turbo);
        setLiveActive(true);
        setPhase("booting");
        try {
          // Safety net: the wallet stages (approve/deposit popups) have no deadline of their
          // own — a dismissed-but-not-rejected popup would spin the boot screen forever. Cap
          // the whole flow at 5 minutes, then surface the honest "check inventory" message.
          const final = await Promise.race([
            ripLive(m, turbo, undefined, payWith),
            new Promise<never>((_, rej) =>
              setTimeout(
                () => rej(new Error("this is taking longer than expected — if you approved the payment, your card will appear in your inventory; nothing is lost")),
                300_000
              )
            ),
          ]);
          ripping.current = false;
          setLiveActive(false);
          if (final.found && (final.state === "completed" || final.state === "auto_sold")) {
            setUserRips((r) => [...r, { ...final, at: final.at ?? Date.now() }]); // live-update the activity feed
          }
          if (final.status === "done" && final.card) {
            // ALWAYS show the card cinematic — even a turbo auto-sold Common reveals the real
            // card first, THEN the cash-out (reveal overlay keys off card.autoSoldUsd).
            const base = openPack(m);
            const lc = final.card;
            // CC rarity strings are lowercase and may include tiers above ours — map them.
            const rarity: Rarity =
              CC_RARITY[String(lc.rarity ?? "").toLowerCase()] ??
              ((RARITIES as readonly string[]).includes(lc.rarity) ? (lc.rarity as Rarity) : base.card.rarity);
            const autoSoldUsd = lc.autoSoldUsd && lc.autoSoldUsd > 0 ? lc.autoSoldUsd : undefined;
            // HARD string guard: CC's raw nftWon is an OBJECT — rendering one as the name
            // crashed a real reveal once. Never trust the wire blindly.
            const realName = (typeof lc.name === "string" && lc.name) || base.card.name;
            // Grade/year/num come from the REAL pulled card — the worker's explicit grading
            // attrs first (the 32-byte on-chain name can truncate the grade off), the name
            // as fallback. NEVER inherited from the random mock `base.card` (that bug showed
            // a PSA 10 as "PSA 8 · Base Set Unlimited · #4").
            const g = gradedFields(realName, lc);
            const card: Card = {
              ...base.card,
              mint: lc.mint,
              name: realName,
              set: "",
              year: g.year,
              num: g.num,
              gradeCompany: g.gradeCompany,
              gradeNum: g.gradeNum,
              grade: g.grade,
              cert: undefined,
              valueUsd: lc.insuredUsd || base.card.valueUsd,
              image: lc.image ?? base.card.image,
              back: lc.back ?? base.card.back,
              rarity,
              viaRip: true,
              acquiredAt: Date.now(),
              buybackPct: m.buybackPct,
              autoSoldUsd, // set => reveal shows "instantly sold", card not kept
              mirrorTokenId: final.mirror?.tokenId,
            };
            const res: PackResult = { ...base, card, rarity };
            // Swap-funded lanes (a stock or $FLETCHER) replenish USDG in the same flow they
            // spend it, so the displayed USDG balance is net unchanged — don't debit it (the
            // stock/token side moved, which this USD ledger doesn't track). A turbo cash-out
            // still credits real USDG regardless of how the rip was paid.
            const paid = payWith ? 0 : (final.paidUsd ?? m.priceUsd);
            setUser((u) => ({
              ...u,
              // auto-sold: deduct what was paid, credit the buyback back. kept: just deduct.
              balanceUsdc: +(u.balanceUsdc - paid + (autoSoldUsd ?? 0)).toFixed(2),
              // an auto-sold card is NOT kept (it went back to CC) — only add kept cards.
              collection: autoSoldUsd ? u.collection : [card, ...u.collection],
              pulls: [res, ...u.pulls],
              points: u.points + res.points,
            }));
            pendingRes.current = res;
            setResult(res);
            startRevealRef.current(); // boot -> cinematic -> reveal the REAL card
          } else if (final.status === "manual") {
            // Funds are SAFE — the saga escalated to a human (alert fired on the worker).
            if (final.paidUsd && !payWith) setUser((u) => ({ ...u, balanceUsdc: +(u.balanceUsdc - final.paidUsd!).toFixed(2) }));
            setRipError(
              "Your payment went through, but the rip needs a manual check on our side. Nothing is lost — your card or a refund will be processed shortly."
            );
            setPhase("error");
          } else if (final.state === "refunded") {
            // Machine dead at the source — the worker already refunded the deposit on-chain.
            // ($FLETCHER-funded rips deposit USDG after the edge swap, so this copy holds for
            // them too: the USDG comes back.)
            setRipError(
              "That machine is sold out or offline at the source right now — your payment was automatically refunded to your wallet. Try another pack."
            );
            setPhase("error");
          } else {
            if (final.paidUsd && !payWith) setUser((u) => ({ ...u, balanceUsdc: +(u.balanceUsdc - final.paidUsd!).toFixed(2) }));
            setRipError(
              final.error ??
                "The rip is still processing. Your funds are safe — check your inventory in a few minutes."
            );
            setPhase("error");
          }
        } catch (e) {
          ripping.current = false;
          setLiveActive(false);
          const msg = e instanceof Error ? e.message : String(e);
          // User rejected in the wallet = a clean cancel, not an error.
          if (/user rejected|user denied|rejected the request/i.test(msg)) {
            setPhase("idle");
            setResult(null);
            return;
          }
          // Pre-rip availability block (no wallet interaction happened, no funds moved).
          if (/pack is low|isn’t available|isn't available|check back|another pack/i.test(msg)) {
            setRipNoticeOk(false);
            setRipError(msg);
            setPhase("error");
            return;
          }
          // Honest hedge: a late throw can land AFTER the deposit confirmed (the rip then
          // continues server-side) — never promise "nothing was bought".
          setRipError(
            `The rip hit a snag: ${msg}. If your payment went through, your card will appear in your inventory — funds are never lost.`
          );
          setPhase("error");
        }
        return;
      }

      ripping.current = true;
      // Pull a REAL card from this machine's live Collector Crypt pool via /api/rip.
      // Falls back to the local pull if CC is unreachable so a rip never dead-ends.
      let res: PackResult;
      try {
        const r = await fetch(`/api/rip?code=${encodeURIComponent(m.slug)}`, { cache: "no-store" });
        const j = await r.json();
        res = j && j.card ? (j as PackResult) : openPack(m);
      } catch {
        res = openPack(m);
      }
      ripping.current = false;
      if (phase !== "idle") return; // a reset happened while we were fetching
      // stamp the pull so the 72h CC-buyback window can be enforced honestly,
      // and carry the machine's buyback % (85 std / 90 legendary) onto the card
      const won: Card = { ...res.card, viaRip: true, acquiredAt: Date.now(), buybackPct: m.buybackPct };
      res = { ...res, card: won };
      setUser((u) => ({
        ...u,
        balanceUsdc: +(u.balanceUsdc - m.priceUsd).toFixed(2),
        collection: [won, ...u.collection],
        pulls: [res, ...u.pulls],
        points: u.points + res.points,
      }));
      pendingRes.current = res;
      setResult(res);
      setRipMachine(m); // remember which pack was ripped -> drives the foil art
      // Show the engine boot-up sequence first; <RipBoot onDone={startReveal}> rolls into
      // the cinematic when it finishes (in prod it paces to the real backend latency).
      setPhase("booting");
    },
    [phase, user.balanceUsdc, ripLiveReady, ripLive]
  );

  /** GIFT OPEN: the recipient opens a claimed gift. No payment (the buyer paid) — the worker
   *  runs the rip NON-TURBO and we play the SAME reveal cinematic. The card just lands in the
   *  opener's collection. Card-build mirrors the live rip (parseGradedName, never the mock). */
  const openGift = useCallback(
    async (token: string, machineSlug: string) => {
      if (phase !== "idle" || ripping.current) return;
      const m = getMachine(machineSlug);
      if (!m) {
        setRipError("This gift points at a pack we don't recognize. Reach out to support.");
        setRipNoticeOk(false);
        setPhase("error");
        return;
      }
      ripping.current = true;
      setRipMachine(m);
      setRipError(null);
      setRipNoticeOk(false);
      setRipTurbo(false);
      setLiveActive(true);
      setPhase("booting");
      try {
        const final = await Promise.race([
          openGiftLive(token),
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error("this is taking longer than expected — if it went through, your card will appear in your inventory; nothing is lost")), 300_000)
          ),
        ]);
        ripping.current = false;
        setLiveActive(false);
        if (final.found && (final.state === "completed" || final.state === "auto_sold")) {
          setUserRips((r) => [...r, { ...final, at: final.at ?? Date.now() }]);
        }
        if (final.status === "done" && final.card) {
          const base = openPack(m);
          const lc = final.card;
          const rarity: Rarity =
            CC_RARITY[String(lc.rarity ?? "").toLowerCase()] ??
            ((RARITIES as readonly string[]).includes(lc.rarity) ? (lc.rarity as Rarity) : base.card.rarity);
          const autoSoldUsd = lc.autoSoldUsd && lc.autoSoldUsd > 0 ? lc.autoSoldUsd : undefined;
          const realName = (typeof lc.name === "string" && lc.name) || base.card.name;
          const g = gradedFields(realName, lc);
          const card: Card = {
            ...base.card,
            mint: lc.mint,
            name: realName,
            set: "",
            year: g.year,
            num: g.num,
            gradeCompany: g.gradeCompany,
            gradeNum: g.gradeNum,
            grade: g.grade,
            cert: undefined,
            valueUsd: lc.insuredUsd || base.card.valueUsd,
            image: lc.image ?? base.card.image,
            back: lc.back ?? base.card.back,
            rarity,
            viaRip: true,
            acquiredAt: Date.now(),
            buybackPct: m.buybackPct,
            autoSoldUsd,
            mirrorTokenId: final.mirror?.tokenId,
          };
          const res: PackResult = { ...base, card, rarity };
          // NO balance change — the BUYER paid, the opener just receives the card.
          setUser((u) => ({
            ...u,
            collection: autoSoldUsd ? u.collection : [card, ...u.collection],
            pulls: [res, ...u.pulls],
            points: u.points + res.points,
          }));
          pendingRes.current = res;
          setResult(res);
          startRevealRef.current();
        } else if (final.status === "manual") {
          setRipError(final.error ?? "Your gift is opening — the card will land in your inventory shortly. Nothing is lost.");
          setRipNoticeOk(false);
          setPhase("error");
        } else {
          setRipError(final.error ?? "Your gift is still opening. Check your inventory in a few minutes — nothing is lost.");
          setRipNoticeOk(false);
          setPhase("error");
        }
      } catch (e) {
        ripping.current = false;
        setLiveActive(false);
        const msg = e instanceof Error ? e.message : String(e);
        if (/user rejected|user denied|rejected the request/i.test(msg)) {
          setPhase("idle");
          setResult(null);
          return;
        }
        // low-inventory block (worker refuses a non-turbo open) or any open error: friendly notice;
        // the gift stays parked and openable.
        setRipNoticeOk(false);
        setRipError(msg);
        setPhase("error");
      }
    },
    [phase, openGiftLive]
  );

  /** Boot sequence finished → run the pack-opening cinematic, then settle on the card. */
  const startReveal = useCallback(() => {
    const res = pendingRes.current;
    if (!res) return;
    // start the cinematic clock NOW (same tick as charging) so the pack-opening
    // animation plays from frame 0 — not pre-expired from when the card data loaded.
    setRevealStartAt(typeof performance !== "undefined" ? performance.now() : Date.now());
    setPhase("charging");
    timers.current.push(
      setTimeout(() => {
        setPhase("revealed");
        fireConfetti(res.rarity);
        setWinners((w) => [{ winner: user.address, card: res.card, rarity: res.rarity, ts: Date.now() }, ...w].slice(0, 30));
      }, revealAtMs(revealStages(res.card).length)) /* spin -> blast -> back-first landing -> year/grade/tier teasers -> flip */
    );
  }, [user.address, fireConfetti]);
  startRevealRef.current = startReveal; // so the live rip flow can trigger the reveal

  // DEV ONLY: window.__scalpersTestReveal("Epic"?) runs the full reveal cinematic with a
  // sample card (real CC art) — no wallet, no money. Compiled out of production builds.
  useEffect(() => {
    if (process.env.NODE_ENV !== "development") return;
    (window as unknown as Record<string, unknown>).__scalpersTestReveal = (rarity?: Rarity, slug?: string) => {
      const r: Rarity = rarity && (RARITIES as readonly string[]).includes(rarity) ? rarity : "Rare";
      // which machine (=> which foil pack art) the test reveal rips; defaults to elite.
      const testMachine = getMachine(slug ?? "pokemon_50") ?? getMachine("pokemon_50")!;
      // Mirror the LIVE rip mapping exactly: only the worker-provided fields are real
      // (mint/name/value/art); grade/year/num are DERIVED from the name via parseGradedName,
      // never inherited from a mock. Uses the card that exposed the bug (PSA 10, name only).
      const name = "2023 #080 Slowbro PSA 10 Japanese Pokemon Card 151";
      const g = parseGradedName(name);
      const card: Card = {
        ...openPack(testMachine).card, // mock base (cosmetic fields only)
        mint: "JD5XLDoArY61wqFEXw8WMc2SiF273e9v7Y1i4rvFifhs",
        name,
        set: "",
        year: g.year,
        num: g.num,
        gradeCompany: g.gradeCompany,
        gradeNum: g.gradeNum,
        grade: g.grade,
        cert: undefined,
        valueUsd: 101,
        rarity: r,
        image: "https://d1xpxki1g4htqu.cloudfront.net/RfDd3XbxYKGFbifYkV6_qG4-KzfjforKPzB4Q25msY8",
        back: "https://d1xpxki1g4htqu.cloudfront.net/H0AdODhv3QpMn5vEEeoHg7UpzrGVmhG5qUUn9tL8Bj0",
        viaRip: true,
        acquiredAt: Date.now(),
        buybackPct: 85,
        mirrorTokenId: "9",
      };
      const res: PackResult = { memo: "dev-test", card, rarity: r, roll: "dev", points: 0, ts: Date.now() };
      pendingRes.current = res;
      setResult(res);
      setRipMachine(testMachine);
      setRipError(null);
      setPhase("booting"); // terminal -> cinematic -> staged reveal
    };
  }, []);

  // RENDER SERVICE hook: window.__fletcherRenderReveal(card) plays the real reveal cinematic for a
  // SPECIFIC pulled card (no wallet, no money), used by the headless render service to record the
  // rip video for the X bot. Gated to the /render route so it can never be triggered on the live app.
  // Mirrors the live-rip card mapping exactly (grade/year derived from the name), so the recorded
  // video matches what a real pull shows.
  useEffect(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__fletcherRenderReveal = (p: {
      name?: string; image?: string; back?: string; valueUsd?: number; mint?: string; rarity?: string;
      grade?: string; cert?: string; mirrorTokenId?: string; autoSoldUsd?: number; slug?: string;
    }) => {
      if (!window.location.pathname.startsWith("/render")) return; // never on the live app
      const r: Rarity = p?.rarity && (RARITIES as readonly string[]).includes(p.rarity) ? (p.rarity as Rarity) : "Rare";
      const m = getMachine(p?.slug ?? "pokemon_50") ?? getMachine("pokemon_50")!;
      const base = openPack(m);
      const name = String(p?.name ?? "Graded Card");
      const g = parseGradedName(name);
      const card: Card = {
        ...base.card,
        mint: p?.mint ?? "",
        name,
        set: "",
        year: g.year,
        num: g.num,
        gradeCompany: g.gradeCompany,
        gradeNum: g.gradeNum,
        grade: p?.grade ?? g.grade,
        cert: p?.cert,
        valueUsd: Number(p?.valueUsd) || base.card.valueUsd,
        image: p?.image ?? base.card.image,
        back: p?.back ?? base.card.back,
        rarity: r,
        viaRip: true,
        acquiredAt: Date.now(),
        buybackPct: m.buybackPct,
        autoSoldUsd: p?.autoSoldUsd,
        mirrorTokenId: p?.mirrorTokenId,
      };
      const res: PackResult = { ...base, card, rarity: r };
      pendingRes.current = res;
      setResult(res);
      setRipMachine(m);
      setRipError(null);
      // Skip the live-rip BOOT hold: RipBoot parks at "Pack locked — opening" until a live result
      // arrives, which never happens in render mode. Go straight into the pack-opening cinematic.
      startRevealRef.current();
    };
    w.__fletcherRenderReady = true;
    return () => {
      delete w.__fletcherRenderReveal;
      delete w.__fletcherRenderReady;
    };
  }, []);

  const closeReveal = useCallback(() => {
    // Kill any in-flight reveal timer: a stale 2.8s cinematic timer firing after a close
    // would flip phase to "revealed" with no result = invisible overlay + rip buttons dead.
    timers.current.forEach(clearTimeout);
    timers.current = [];
    setPhase("idle");
    setResult(null);
    setRipError(null);
    setRipNoticeOk(false);
    setRipTurbo(false);
  }, []);

  // (the old mock sellCard — fake local credit, no saga — is deleted: a real user got
  // phantom money from it on the reveal screen. Every sell path now goes through sellLive.)

  /** REAL instant sell: escrow the mirror -> CC buyback of the real card -> CC's proceeds
   *  bridged to Robinhood Chain and paid to the user. Returns the paid amount in USD. Throws with an
   *  honest message on failure (nothing is lost — the saga escalates, never strands). */
  const sellLive = useCallback(
    async (card: Card): Promise<number> => {
      const cfg = ripLiveConfig();
      if (!cfg || !user.address) throw new Error("connect your wallet first");
      if (!card.mirrorTokenId) throw new Error("this card has no mirror to sell");
      const q = await fetchSellQuote(cfg.workerUrl, card.mint);
      if (!q.available || q.amountUsdc <= 0n) {
        throw new Error("Instant sell isn't available for this card right now (outside the 72h buyback window).");
      }
      // ONE-TIME APPROVAL (first sale only): the escrow needs the user's setApprovalForAll to
      // the treasury or the on-chain transfer reverts. Prompts a wallet tx; no-ops afterwards.
      try {
        await ensureMirrorApproval();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (/user rejected|user denied|rejected the request/i.test(msg)) {
          throw new Error("Approval cancelled — your first sale needs a one-time wallet approval so the card can be taken into escrow. Nothing moved.");
        }
        throw e;
      }
      const id = genSagaId();
      // AUTH SIGNATURE (gasless): proves to the worker this sell comes from the mirror's
      // owner. The saga id in the message makes a captured signature useless for replays.
      const ts = Date.now();
      let sig: string;
      try {
        sig = await signMessageAsync({ message: sellMessage(card.mint, id, ts) });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (/user rejected|user denied|rejected the request/i.test(msg)) {
          throw new Error("Signature cancelled — nothing was sold.");
        }
        throw e;
      }
      await postSell(cfg.workerUrl, {
        id,
        user: { base: user.address as `0x${string}` },
        mirrorTokenId: card.mirrorTokenId,
        cardMint: card.mint,
        quoteUsdc: q.amountUsdc.toString(),
        cardName: card.name,
        ts,
        sig,
      });
      const final = await waitForSell(cfg.workerUrl, id);
      if (final.status === "done" && final.state === "completed") {
        const paid = Number(q.amountUsdc) / 1e6;
        setUser((u) => ({
          ...u,
          balanceUsdc: +(u.balanceUsdc + paid).toFixed(2),
          collection: u.collection.filter((c) => c.mint !== card.mint),
        }));
        setUserSells((s) => [
          ...s,
          { id, state: "completed", status: "done", at: Date.now(), cardName: card.name, cardMint: card.mint, payoutUsd: paid },
        ]);
        return paid;
      }
      if (final.state === "aborted") {
        // The worker tags the failing step (e.g. "ESCROW_MIRROR: ..."). Be honest about WHICH
        // part failed — an escrow problem on our side is not a CC decline.
        const err = final.error ?? "";
        if (/ESCROW_MIRROR|escrow|transfer|approval/i.test(err)) {
          throw new Error("We couldn't secure the card for the sale — nothing moved and the card is still yours. Try again in a minute.");
        }
        throw new Error("The buyback was declined at the source — your card is untouched and still yours.");
      }
      throw new Error(
        final.error ??
          "The sale needs a manual check on our side. Your card is safe — the payout or the card will be resolved shortly."
      );
    },
    [user.address, ensureMirrorApproval, signMessageAsync]
  );

  // REAL marketplace buy: pay USDG on Robinhood Chain → worker bridges → CC /marketplace/buy → mirror mint.
  // Same no-float rail as a rip. Returns the terminal status; on success the card lands in the
  // collection and the activity feed. Gated by MARKET_LIVE at the call site (the modal).
  const buyListingLive = useCallback(
    async (listing: CcListing, onPhase?: (p: RipLivePhase, s?: RipStatus) => void): Promise<RipStatus & { paidUsd?: number }> => {
      // MEMBER RESALES never go through CC — the card is already in our custody with a live
      // mirror (the CC route double-mirrors; mint-conflict guard caught it live 2026-06-10).
      // They settle INTERNALLY on Robinhood Chain: CC listing cancelled, mirror transfers seller -> buyer,
      // seller paid from this exact deposit. No bridge, no fees, seconds.
      if (listing.source === "scalpers") {
        if (!listing.mirrorTokenId || !listing.sellerBase) {
          throw new Error("This listing can't settle right now — refresh the marketplace and try again.");
        }
        const final = await memberBuyLive(
          {
            mint: listing.mint,
            mirrorTokenId: listing.mirrorTokenId,
            sellerBase: listing.sellerBase as `0x${string}`,
            priceUsd: listing.priceRaw,
            name: listing.name,
            image: listing.image,
          },
          onPhase as (p: RipLivePhase, s?: unknown) => void
        );
        if (final.state === "completed") {
          // CC's 72h buyback follows the ORIGINAL RIP (the real card + rip time are unchanged;
          // only the mirror moved) — so the buyer inherits the remaining window.
          const card: Card = {
            ...listingToCard(listing),
            mirrorTokenId: listing.mirrorTokenId,
            viaRip: true,
            acquiredAt: listing.ripAt ?? Date.now(),
            buybackPct: 85,
          };
          setUser((u) => ({ ...u, balanceUsdc: +(u.balanceUsdc - listing.priceRaw).toFixed(2), collection: [card, ...u.collection] }));
          return { found: true, id: final.id!, state: "completed", status: "done" as const, card: undefined, paidUsd: listing.priceRaw };
        }
        if (final.state === "refunded") {
          throw new Error("The purchase couldn't settle — your USDC was automatically refunded to your wallet. The listing may have just changed.");
        }
        throw new Error(final.error ?? "The purchase needs a manual check on our side — nothing is lost.");
      }
      // EXTERNAL CC cards: only USDC-denominated listings — a SOL ask would make us send a
      // USD number labeled SOL — and only CC-escrowed listings (no Magic Eden escrows).
      if ((listing.currency || "USDC").toUpperCase() !== "USDC") {
        throw new Error("This card is priced in SOL on Collector Crypt — only USDC listings can be bought here for now.");
      }
      const escrow = listing.detail?.marketplace;
      if (escrow && escrow !== "CC") {
        throw new Error("This card is escrowed on an external marketplace — it can't be bought here yet.");
      }
      const arg: BuyListingArg = {
        nftAddress: listing.mint,
        // EXACT ask (priceRaw), not the rounded display price — CC matches on the listed price.
        priceUsd: listing.priceRaw,
        buyUsd: listing.priceRaw,
        currency: "USDC",
        sellerWallet: listing.detail?.ownerWallet,
        card: { name: listing.name, rarity: "Rare", image: listing.image, back: listing.back, insuredUsd: listing.insuredUsd },
      };
      const final = await buyLive(arg, onPhase);
      if (final.found && final.state === "completed") {
        setUserRips((r) => [...r, { ...final, at: final.at ?? Date.now() }]); // live activity update
      }
      if (final.status === "done") {
        const card: Card = { ...listingToCard(listing), mint: final.card?.mint ?? listing.mint, mirrorTokenId: final.mirror?.tokenId };
        const paid = final.paidUsd ?? listing.buyUsd;
        setUser((u) => ({ ...u, balanceUsdc: +(u.balanceUsdc - paid).toFixed(2), collection: [card, ...u.collection] }));
      } else if (final.paidUsd) {
        setUser((u) => ({ ...u, balanceUsdc: +(u.balanceUsdc - final.paidUsd!).toFixed(2) })); // honest debit
      }
      return final;
    },
    [buyLive, memberBuyLive]
  );

  // REAL offer: the user's USDC deposits on Robinhood Chain → bridges → backs an on-chain CC escrow
  // offer at their bid. Open until the seller accepts (mirror mints via the fill crank) or
  // the user cancels (signed → escrow released → refunded). Hard gates mirror the buy's.
  const makeOfferLive = useCallback(
    async (listing: CcListing, bidUsd: number, onPhase?: (p: RipLivePhase, s?: OfferStatus) => void): Promise<OfferStatus> => {
      if (listing.source === "scalpers") throw new Error("Member listings can be bought at ask — offers on them are coming soon.");
      if ((listing.currency || "USDC").toUpperCase() !== "USDC") throw new Error("Offers are USDC-only for now (this card is priced in SOL).");
      const escrow = listing.detail?.marketplace;
      if (escrow && escrow !== "CC") throw new Error("This card is escrowed on an external marketplace — offers can't reach it here yet.");
      if (!listing.ccId) throw new Error("This card can't take offers right now — try refreshing the marketplace.");
      if (!(bidUsd > 0) || bidUsd >= listing.priceRaw) throw new Error("An offer must be above $0 and below the asking price.");
      return offerLive(
        {
          mint: listing.mint,
          ccId: listing.ccId,
          priceRaw: listing.priceRaw,
          sellerWallet: listing.detail?.ownerWallet,
          card: { name: listing.name, image: listing.image, back: listing.back, insuredUsd: listing.insuredUsd },
        },
        bidUsd,
        onPhase
      );
    },
    [offerLive]
  );

  const cancelOfferLive = useCallback(
    async (offer: { id: string; cardMint: string }): Promise<void> => {
      const cfg = ripLiveConfig();
      if (!cfg || !user.address) throw new Error("connect your wallet first");
      const ts = Date.now();
      let sig: string;
      try {
        sig = await signMessageAsync({ message: offerCancelMessage(offer.cardMint, offer.id, ts) });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (/user rejected|user denied|rejected the request/i.test(msg)) throw new Error("Signature cancelled — your offer is unchanged.");
        throw e;
      }
      await postOfferCancel(cfg.workerUrl, { user: user.address as `0x${string}`, id: offer.id, cardMint: offer.cardMint, ts, sig });
    },
    [user.address, signMessageAsync]
  );

  const buyCard = useCallback((card: Card) => {
    if (!LAUNCHED) return; // gated until the contracts are live
    // a marketplace buy is NOT a pack pull — never CC-buyback-eligible
    const bought: Card = { ...card, viaRip: false, acquiredAt: Date.now() };
    setUser((u) =>
      u.balanceUsdc < card.valueUsd
        ? u
        : { ...u, balanceUsdc: +(u.balanceUsdc - card.valueUsd).toFixed(2), collection: [bought, ...u.collection] }
    );
  }, []);

  return (
    <ScalpersCtx.Provider
      value={{ user, winners, mounted, result, ripMachine, phase, revealStartAt, walletConnected: wallet.isConnected, launched: LAUNCHED, bootHold: liveActive, ripError, ripNoticeOk, ripTurbo, userRips, userSells, rip, sellLive, startReveal, closeReveal, buyCard, buyListingLive, makeOfferLive, cancelOfferLive, giftLive, openGift }}
    >
      {children}
    </ScalpersCtx.Provider>
  );
}
