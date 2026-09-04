// Production entrypoint for the worker host.  `npm run serve`  (after `npm run build`).
//
// Reads config from env, builds the live Worker, and starts the HTTP host + boot recovery.
// Deploy this on a PERSISTENT host with a durable disk for DATA_DIR (the saga FileStore must
// survive restarts). NOT Vercel/serverless.
//
// Required env:
//   ROBINHOOD_RPC, ROBINHOOD_PRIVATE_KEY, MIRROR_ADDR, INTAKE_ADDR, USDC, TREASURY
// Optional:
//   PORT (8080), DATA_DIR (./.saga-state), MIRROR_ABI, INTAKE_ABI (artifact json paths),
//   SOLANA_RPC + SOLANA_TREASURY_SECRET (json byte array) -> enables the real CCTP bridge.

import "dotenv/config"; // load wrapper/.env so all the deployed addresses + keys are present
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { JsonRpcProvider, NonceManager, Wallet, parseEther, parseUnits } from "ethers";
import { Worker } from "./worker";
import { registerKeeperProbe, startServer } from "./server";
import { giveawayEngine, loadPassRarities } from "./giveaway";
import { loadPalsArt, palsArtEngine } from "./pals-art";
import { stakeRaffleEngine } from "./stake-raffle";
import { acpRip } from "./acp-rip";
import { telegramFeed } from "./telegram";
import { gasWatch, telegramAlerter } from "./gas-watch";
import type { XCreds } from "./xbot";
import { grailReader } from "./grail";
import { grailKeeper } from "./grail-keeper";
import { hyperKeeper } from "./hyper-keeper";
import { hyperReader, hyperFulfiller } from "./hyperpack";
import { slabzReader, slabzKeeper } from "./slabz";
import { mirrorThawer } from "./mirror-thaw";
import { xLinkStore, xBot } from "./xbot";
import { profileStore } from "./profiles";
import { postStore } from "./posts";
import { followStore } from "./follows";
import { notificationStore } from "./notifications";
import type { LiveConfig } from "./wire.live";
import { liveCc } from "./adapters/cc.live";
import { LocalKeypairSigner } from "./adapters/signer";
import type { CcAdapter } from "./adapters/cc";

/** The treasury signer, hardened against BOTH real nonce failure modes:
 *
 *  1. CONCURRENT sends colliding ("nonce has already been used"): NonceManager hands out
 *     sequential nonces to simultaneous senders (rip sweep + payout in the same instant).
 *  2. A LYING RPC pending view ("nonce too high: tx 883 state 839" — the live incident that
 *     wedged rips for ~20h): a provider whose mempool queued rejected/dead txs reports a
 *     pending count the sequencer's STATE can't accept, and neither a plain Wallet nor a
 *     bare NonceManager ever recovers (Arbitrum-family sequencers hold no future-nonce
 *     queue). On a nonce rejection we reset the manager AND retry ONCE with the chain's
 *     authoritative "latest" count — the only nonce the sequencer will execute — sent via
 *     the UNDERLYING wallet (NonceManager overrides tx.nonce, so it can't carry a pin).
 *
 *  Pinned nonces (the payout store's exactly-once resends) bypass the manager entirely for
 *  the same reason: a manager-assigned nonce would break the at-most-one-tx-per-idemKey
 *  guarantee the pins exist for. */
class SelfHealingNonceManager extends NonceManager {
  async sendTransaction(tx: Parameters<NonceManager["sendTransaction"]>[0]): ReturnType<NonceManager["sendTransaction"]> {
    // Explicitly pinned nonce -> the underlying wallet, verbatim. NonceManager would
    // silently overwrite tx.nonce with its own counter.
    if (tx.nonce != null) return await this.signer.sendTransaction(tx);
    try {
      return await super.sendTransaction(tx);
    } catch (e) {
      const msg = String((e as { message?: string })?.message ?? e);
      if (/nonce too (high|low)|nonce has already been used|invalid nonce/i.test(msg) && this.provider) {
        const fresh = await this.provider.getTransactionCount(await this.getAddress(), "latest");
        this.reset(); // future sends re-sync from the provider
        console.log(`[${new Date().toISOString()}] signer: nonce rejected (${/nonce [^"}]{0,60}/i.exec(msg)?.[0] ?? "nonce error"}) — healing with state nonce ${fresh}`);
        return await this.signer.sendTransaction({ ...tx, nonce: fresh });
      }
      throw e;
    }
  }
}

// Surface saga failures loudly (the orchestrator routes unrecoverable rips/sells to
// manual_review; without this they'd scroll past silently). Optional ALERT_WEBHOOK gets a
// POST — body carries BOTH `content` (Discord) and `text` (Slack/Mattermost), so one env
// works with either. Support tickets ping too, and every boot sends a ✅ so a silent,
// misconfigured webhook is caught on the next deploy instead of during an incident.
function withAlerts(base: (m: string) => void): (m: string) => void {
  const hook = process.env.ALERT_WEBHOOK;
  const ping = (msg: string) => {
    if (!hook) return;
    const s = msg.slice(0, 1900); // Discord caps content at 2000
    void fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: s, text: s }) }).catch(() => {});
  };
  return (m) => {
    base(m);
    if (/manual_review|FAILED|ABORT|\berror\b|SUPPORT TICKET/i.test(m)) {
      base(`🚨 ALERT — needs a human: ${m}`);
      ping(`🚨 SCALPERS — needs a human:\n${m}`);
    } else if (m.includes("SCALPERS worker host up")) {
      ping(`✅ SCALPERS worker live (deploy ok)`);
    }
  };
}

function env(k: string, required = true): string {
  const v = process.env[k];
  if (!v && required) throw new Error(`missing required env: ${k}`);
  return v ?? "";
}
/** MIRROR_WRAPPER — the deployed TradableMirror address, or undefined when the wrapper does
 *  not exist yet. Validated here (not at first use) so a typo fails the BOOT rather than
 *  degrading into "every wrapped card is owned by a mystery address". */
function mirrorWrapperAddr(): string | undefined {
  const v = process.env.MIRROR_WRAPPER?.trim();
  if (!v) return undefined;
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`MIRROR_WRAPPER is not an address: ${v}`);
  return v;
}
function abiOf(path: string): ReadonlyArray<unknown> {
  return (JSON.parse(readFileSync(path, "utf8")) as { abi: ReadonlyArray<unknown> }).abi;
}
/** Decode a Solana secret in EITHER format: a JSON byte array [12,34,…] OR a base58 string
 *  (Phantom "export private key"). */
function decodeSolSecret(s: string): Uint8Array {
  const t = s.trim();
  if (t.startsWith("[")) return Uint8Array.from(JSON.parse(t) as number[]);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const bs58 = require("bs58") as { decode: (s: string) => Uint8Array };
  return bs58.decode(t);
}

async function main(): Promise<void> {
  const log = withAlerts((m: string) => console.log(`[${new Date().toISOString()}] ${m}`));

  // RESILIENCE: a transient RPC error (429 rate-limit, timeout, socket reset) inside ethers'
  // event-subscription poller surfaces as an unhandled rejection. With no handler, Node kills the
  // whole process — a single blip crash-loops the worker. Log and keep running: the poller retries
  // on its next tick, and every rip is durable (FileStore) + auto-healed, so surviving a transient
  // fault is always safe. We do NOT exit — Render restarts on true death; we don't want a restart
  // storm on ordinary RPC hiccups. (Root cause of the storm was the rate-limited PUBLIC RPC; the
  // operator RPC should be a paid endpoint — but the worker must never die on one bad response.)
  const onFault = (kind: string) => (e: unknown) =>
    console.log(`[${new Date().toISOString()}] ${kind} (recovered, not exiting): ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  process.on("unhandledRejection", onFault("unhandledRejection"));
  process.on("uncaughtException", onFault("uncaughtException"));

  const provider = new JsonRpcProvider(env("ROBINHOOD_RPC"));
  // Ease the RPC / Alchemy compute-unit burn: poll for new blocks every ~12s instead of ethers'
  // default 4s. Deposits are never missed (getLogs covers the whole gap) — just seen up to ~12s
  // later, negligible next to the Across bridge leg. Cuts the idle watcher cost ~3x. Override POLL_MS.
  provider.pollingInterval = Number(process.env.POLL_MS || "12000");
  // SelfHealingNonceManager wraps the treasury wallet: CONCURRENT sends (rip-deposit + payout
  // at the same instant) get sequential nonces instead of colliding — the "nonce has already
  // been used" failure that dropped rips to manual_review. `wallet` is kept for the sync
  // `.address` reads NonceManager doesn't expose, and for pinned-nonce sends.
  const wallet = new Wallet(env("ROBINHOOD_PRIVATE_KEY"), provider);
  const signer = new SelfHealingNonceManager(wallet);

  // Durable state dir — resolved to an ABSOLUTE path anchored at the package root (dist/..),
  // so running under pm2/systemd/another cwd can't silently fork the saga/bridge/pull state.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { resolve, join } = require("node:path") as typeof import("node:path");
  const dataDir = resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state"));

  // Solana treasury secret (base58 OR JSON byte array) — shared by the CC signer + the bridge.
  const solSecret = process.env.SOLANA_TREASURY_SECRET ? decodeSolSecret(env("SOLANA_TREASURY_SECRET")) : undefined;

  // REAL Collector Crypt gacha adapter. Without it, liveDeps() falls back to mockCc() and a
  // rip buys nothing real. Raw-key signer is OK for the first mainnet test; swap to TurnkeySigner
  // before real users (same call site).
  let cc: CcAdapter | undefined;
  if (solSecret) {
    const ccSigner = new LocalKeypairSigner(Uint8Array.from(solSecret));
    cc = liveCc({
      network: (process.env.CC_NETWORK as "devnet" | "mainnet") || "mainnet",
      player: ccSigner,
      apiKey: process.env.CC_API_KEY,
      vault: process.env.VAULT_ADDRESS,
      buybackRecipient: process.env.BUYBACK_RECIPIENT,
      stateFile: join(dataDir, "cc-pulls.json"), // double-charge guard: pull recovery state
      turbo: process.env.CC_TURBO === "1", // default OFF — give the real card, never auto-sell
      token: process.env.CC_TOKEN || "USDC", // CC charges the player in this token
    });
    log(`CC adapter: LIVE gacha (player ${ccSigner.address}, network ${process.env.CC_NETWORK || "mainnet"})`);
  } else {
    log("⚠️  SOLANA_TREASURY_SECRET unset — CC adapter is MOCK; rips will NOT buy real packs.");
  }

  const cfg: LiveConfig = {
    evm: { signer },
    // MULTICHAIN: which EVM chain this worker settles on. Unset => 4663 (Robinhood), so the live
    // worker is untouched. A Base worker sets EVM_CHAIN_ID=8453; a BSC worker sets 56 + STABLECOIN_DECIMALS=18.
    evmChainId: process.env.EVM_CHAIN_ID ? Number(process.env.EVM_CHAIN_ID) : 4663,
    stablecoinDecimals: process.env.STABLECOIN_DECIMALS ? Number(process.env.STABLECOIN_DECIMALS) : 6,
    mirror: { address: env("MIRROR_ADDR"), abi: abiOf(process.env.MIRROR_ABI || "artifacts/contracts/MirrorCard.sol/MirrorCard.json") },
    intake: { address: env("INTAKE_ADDR"), abi: abiOf(process.env.INTAKE_ABI || "artifacts/contracts/Intake.sol/Intake.json") },
    usdc: env("USDC"),
    treasury: process.env.TREASURY || wallet.address, // default to the deployer (no separate treasury)
    desk: process.env.DESK_ADDR, // SettlementDesk — the approval target users grant (verified contract)
    // TradableMirror — the OpenSea-tradable twin wrapper. UNSET => nothing deployed and every
    // wrapper-aware path in the worker is inert (holders/inventory/auth all behave as before).
    // A malformed value is fatal ON PURPOSE: silently ignoring it would leave a live wrapper
    // invisible to the worker, and an invisible wrapper is exactly the bug this wiring fixes
    // (wrapped cards vanishing from their owner's inventory).
    mirrorWrapper: mirrorWrapperAddr(),
    dataDir,
    cc,
    bridge: solSecret && process.env.SOLANA_RPC
      ? { solanaRpc: env("SOLANA_RPC"), solanaTreasurySecret: solSecret, log }
      : undefined,
  };

  if (cfg.mirrorWrapper) log(`TradableMirror wrapper: ${cfg.mirrorWrapper} — wrapped mirrors resolve to their twin holder`);

  const worker = new Worker(cfg, { log });

  // DEPOSIT CATCH-UP CURSOR — the fix for "money stuck during a deploy". We persist the last block
  // we've processed to the durable disk and, on every boot, replay the whole gap since then (paged
  // in <=10-block getLogs windows by the intake adapter). A deposit that lands while the worker is
  // down — deploy, crash, RPC outage — is therefore always picked up on the next boot instead of
  // being missed by a fixed "head-5" lookback. Re-seeing a processed deposit is a no-op.
  const cursorPath = join(dataDir, "intake-cursor.json");
  const readCursor = (): number | null => {
    try {
      if (existsSync(cursorPath)) {
        const j = JSON.parse(readFileSync(cursorPath, "utf8")) as { block?: number };
        if (typeof j.block === "number" && Number.isFinite(j.block) && j.block >= 0) return j.block;
      }
    } catch {
      /* unreadable cursor -> treat as first boot */
    }
    return null;
  };
  const writeCursor = (block: number): void => {
    try {
      const tmp = `${cursorPath}.tmp`;
      writeFileSync(tmp, JSON.stringify({ block, at: Date.now() }));
      renameSync(tmp, cursorPath);
    } catch (e) {
      log(`intake cursor write failed (non-fatal): ${String(e).slice(0, 100)}`);
    }
  };

  const chainHead = await provider.getBlockNumber();
  const MAX_CATCHUP = Math.max(0, Number(process.env.INTAKE_MAX_CATCHUP || 20000)); // bound a very stale cursor's replay
  const CURSOR_LAG = Math.max(0, Number(process.env.INTAKE_CURSOR_LAG || 20)); // keep the cursor this far behind head, so a re-scan overlap never skips a just-processed deposit
  const savedCursor = readCursor();
  let fromBlock: number;
  if (process.env.FROM_BLOCK) {
    fromBlock = Math.max(0, Number(process.env.FROM_BLOCK)); // explicit operator override (targeted recovery replay)
    log(`intake catch-up: FROM_BLOCK override -> replaying ${fromBlock}..${chainHead}`);
  } else if (savedCursor != null) {
    const floor = Math.max(0, chainHead - MAX_CATCHUP);
    fromBlock = Math.max(savedCursor + 1, floor);
    if (savedCursor + 1 < floor) log(`intake catch-up: cursor ${savedCursor} is stale (> ${MAX_CATCHUP} blocks back) — bounding replay to ${fromBlock}`);
    log(`intake catch-up: resuming from cursor ${savedCursor} -> replaying ${fromBlock}..${chainHead} (${chainHead - fromBlock} blocks)`);
  } else {
    fromBlock = Math.max(0, chainHead - 5); // first ever boot, no cursor yet — small lookback
    log(`intake catch-up: no cursor yet — first-boot lookback ${fromBlock}..${chainHead}`);
  }
  // Grail Break read model — pure on-chain reads, only when the game is deployed.
  const grail = process.env.GRAIL_GAME_ADDR
    ? grailReader(provider, env("GRAIL_GAME_ADDR"), process.env.FLETCHER_TOKEN || process.env.SCALPERS_TOKEN)
    : undefined;
  if (grail) log(`Grail Break reader: ${process.env.GRAIL_GAME_ADDR}`);

  // Grail keeper — delivers commit-reveal randomness for KeeperRandomnessProvider (Robinhood Chain has
  // no Chainlink VRF). Off unless GRAIL_KEEPER_ENABLED=1 + GRAIL_PROVIDER_ADDR set. Arms the on-chain
  // commitment on first boot, then fulfills each hit's randomness request from its hash chain.
  const grailKeep =
    process.env.GRAIL_KEEPER_ENABLED === "1" && process.env.GRAIL_PROVIDER_ADDR
      ? grailKeeper({
          providerAddress: env("GRAIL_PROVIDER_ADDR"),
          signer,
          dataDir,
          chainLen: Number(process.env.GRAIL_CHAIN_LEN || 5000),
          log,
        })
      : undefined;
  if (grailKeep) log(`Grail keeper: live (provider ${process.env.GRAIL_PROVIDER_ADDR})`);

  // HYPER PACK — reader (GET /hyperpack) + the win fulfiller (maintenance tick), only when
  // the game is deployed. The fulfiller turns on-chain wins into real pack rips: it needs the
  // Solana vault (CC altRecipient) — same address user rips deliver to.
  const hyper = process.env.HYPERPACK_ADDR ? hyperReader(provider, env("HYPERPACK_ADDR")) : undefined;
  const hyperFul =
    process.env.HYPERPACK_ADDR && process.env.VAULT_ADDRESS
      ? hyperFulfiller({
          worker,
          signer,
          gameAddress: env("HYPERPACK_ADDR"),
          intakeAddress: env("INTAKE_ADDR"),
          usdcAddress: env("USDC"),
          vaultRecipient: env("VAULT_ADDRESS"),
          dataDir,
          log,
        })
      : undefined;
  if (hyper) log(`HYPER PACK reader: ${process.env.HYPERPACK_ADDR}${hyperFul ? " (+fulfiller)" : " (read-only — set VAULT_ADDRESS to fulfill wins)"}`);

  // Hyper keeper — resolves each entry's randomness on the KeeperRandomnessProvider (Robinhood Chain
  // has no Chainlink VRF). Uses the block-hash `publicResolve` path (grind-proof for Hyper's
  // concurrent entries — see hyper-keeper.ts). Off unless HYPER_KEEPER_ENABLED=1 + HYPER_PROVIDER_ADDR.
  const hyperKeep =
    process.env.HYPER_KEEPER_ENABLED === "1" && process.env.HYPER_PROVIDER_ADDR
      ? hyperKeeper({
          providerAddress: env("HYPER_PROVIDER_ADDR"),
          signer,
          dataDir,
          log,
        })
      : undefined;
  if (hyperKeep) log(`Hyper keeper: live (provider ${process.env.HYPER_PROVIDER_ADDR})`);

  // SLABZ SCRATCH — reader (GET /slabz) + a randomness keeper (maintenance tick), only when
  // the game is deployed. No fulfiller: the prize card is already vaulted on Base and the
  // winner claims it directly — the keeper just retries stuck randomness requests.
  const slabz = process.env.SLABZ_ADDRESS ? slabzReader(provider, env("SLABZ_ADDRESS")) : undefined;
  const slabzKeep = process.env.SLABZ_ADDRESS
    ? slabzKeeper({ signer, gameAddress: env("SLABZ_ADDRESS"), dataDir, log })
    : undefined;
  if (slabz) log(`SLABZ reader: ${process.env.SLABZ_ADDRESS} (+randomness keeper)`);

  // MIRROR THAW KEEPER — the always-on half of the settlement fix. Every gift / marketplace buy /
  // buyback return / RWA-machine win transfers a mirror to a non-mover, setting it to Syncing; this
  // keeper submits a FLETCHER-signed thaw ack to settle() and flips it back to Free within a tick.
  // THAW-ONLY (the verifier rejects burn acks), so the ack key is harmless if leaked. Reads the
  // wired verifier + emitter from chain; the only new secret is ACK_SIGNER_KEY. Off (idle) until
  // that key is set AND the verifier is wired — so it's safe to ship dark.
  const thaw = process.env.ACK_SIGNER_KEY
    ? mirrorThawer({ mirrorAddress: cfg.mirror.address, signer, ackSignerKey: env("ACK_SIGNER_KEY"), dataDir, log })
    : undefined;
  if (thaw) log("Mirror thaw keeper: armed (auto-thaws Syncing cards via the ack verifier)");
  else log("Mirror thaw keeper: OFF (set ACK_SIGNER_KEY to auto-thaw gifted/bought/won cards)");
  // Surface the keeper's own status() at GET /health -> keepers.mirrorThaw. This is the ONLY
  // machine-readable proof that a restarted worker re-armed on the CURRENTLY wired verifier:
  // mirror-thaw latches VERIFIER for its process lifetime, so a worker left running across a
  // setWormhole() swap keeps signing against the old address and every settle() reverts
  // "bad ack signer" while the logs look like an RPC flake. See scripts/deploy-ack-verifier.cjs.
  if (thaw) registerKeeperProbe("mirrorThaw", () => thaw.status());

  // X BOT — tweet-to-rip. The link store (X account <-> wallet) is always on so users can
  // link before the bot itself launches; the bot needs the deployed XBotIntake + X API creds.
  const xlinks = xLinkStore(dataDir);
  const botHandle = process.env.X_BOT_HANDLE || "Fletcher_cards";
  const xEnvOk = ["XBOT_INTAKE_ADDR", "X_BEARER_TOKEN", "X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"].filter((k) => !process.env[k]);
  // X_BOT_USER_ID auto-derives from the bearer + handle when unset — one manual step fewer.
  let botUserId = process.env.X_BOT_USER_ID;
  if (xEnvOk.length === 0 && !botUserId) {
    try {
      const r = await fetch(`https://api.x.com/2/users/by/username/${botHandle}`, { headers: { authorization: `Bearer ${process.env.X_BEARER_TOKEN}` } });
      const j = (await r.json()) as { data?: { id?: string } };
      botUserId = j.data?.id;
      log(botUserId ? `X bot user id resolved: @${botHandle} -> ${botUserId}` : `X bot user id lookup returned no id (HTTP ${r.status}) — set X_BOT_USER_ID manually`);
    } catch (e) {
      log(`X bot user id lookup failed (${String(e).slice(0, 80)}) — set X_BOT_USER_ID manually`);
    }
  }
  // Build the X creds once — the bot AND the holder-giveaway announcer share them.
  const xCreds: XCreds | undefined =
    xEnvOk.length === 0 && botUserId
      ? {
          bearer: env("X_BEARER_TOKEN"),
          apiKey: env("X_API_KEY"),
          apiSecret: env("X_API_SECRET"),
          accessToken: env("X_ACCESS_TOKEN"),
          accessSecret: env("X_ACCESS_SECRET"),
          botUserId,
          botHandle,
        }
      : undefined;
  const bot =
    xCreds && process.env.VAULT_ADDRESS
      ? xBot({
          worker,
          signer,
          botHandle,
          links: xlinks,
          xbotIntakeAddress: env("XBOT_INTAKE_ADDR"),
          usdcAddress: env("USDC"),
          vaultRecipient: env("VAULT_ADDRESS"),
          dataDir,
          siteUrl: process.env.SITE_URL || "https://fletcher.market",
          x: xCreds,
          anthropicKey: process.env.ANTHROPIC_API_KEY,
          pollMs: process.env.XBOT_POLL_MS ? Number(process.env.XBOT_POLL_MS) : undefined,
          maxRipsPerHour: process.env.XBOT_MAX_RIPS_PER_HOUR ? Number(process.env.XBOT_MAX_RIPS_PER_HOUR) : undefined,
          log,
        })
      : undefined;
  if (bot) log(`X BOT: live (@${botHandle}, parser ${process.env.ANTHROPIC_API_KEY ? "Claude Haiku" : "keyword fallback"})`);
  else log(`X BOT: off — missing ${[...xEnvOk, ...(xEnvOk.length === 0 && !botUserId ? ["X_BOT_USER_ID (auto-derive failed)"] : []), ...(process.env.VAULT_ADDRESS ? [] : ["VAULT_ADDRESS"])].join(", ") || "nothing?"} (link endpoints still up)`);

  // HOLDER FLYWHEEL GIVEAWAY — hourly, off unless GIVEAWAY_ENABLED=1 + a funded GIVEAWAY_PRIVATE_KEY
  // wallet + the X creds (for the announce tweet). Delivers a free rip to a random eligible $FLETCHER
  // holder and tweets it. The wallet's balance is the natural spend cap; GIVEAWAY_MAX_PER_DAY bounds it.
  // Winner-Pal art for the giveaway tweet composite. The giveaway engine is constructed before
  // the PALS_ART_FILE loads (further down), so it takes this lazy ref; the loader fills it in.
  const palArtRef: { current?: (id: number) => { image: string; type: string; tickets: number } | undefined } = {};

  const giveaway = (() => {
    // RARITY MISCONFIG gate — GIVEAWAY_PASS_RARITIES without GIVEAWAY_PASS_ADDR can never mean
    // anything, so fail LOUD at boot (even with the giveaway off) rather than run a server whose
    // operator believes rarity weighting is armed when nothing can ever use it.
    if (process.env.GIVEAWAY_PASS_RARITIES && !process.env.GIVEAWAY_PASS_ADDR) {
      throw new Error("GIVEAWAY_PASS_RARITIES is set but GIVEAWAY_PASS_ADDR is not — rarity weighting needs the pass contract; set GIVEAWAY_PASS_ADDR or unset GIVEAWAY_PASS_RARITIES");
    }
    // PROVENANCE PIN — the manifest file alone can't be trusted to be THE committed mapping (a
    // stale/regenerated/swapped file with a valid shape recomputes to a perfectly plausible hash).
    // Weighting only arms when the file recomputes to the PUBLIC pre-mint commitment, pinned here.
    if (process.env.GIVEAWAY_PASS_RARITIES && !/^0x[0-9a-fA-F]{64}$/.test(process.env.GIVEAWAY_PASS_PROVENANCE || "")) {
      throw new Error("GIVEAWAY_PASS_RARITIES needs GIVEAWAY_PASS_PROVENANCE = the public pre-mint commitment hash (0x + 64 hex) — the manifest must be pinned to it, not trusted on its own");
    }
    if (process.env.GIVEAWAY_ENABLED !== "1") { log("GIVEAWAY: off (set GIVEAWAY_ENABLED=1 to arm)"); return undefined; }
    if (!process.env.GIVEAWAY_PRIVATE_KEY) { log("GIVEAWAY: off — GIVEAWAY_PRIVATE_KEY not set"); return undefined; }
    if (!xCreds) { log("GIVEAWAY: off — X creds not set (the announce tweet needs them)"); return undefined; }
    const gwKey = process.env.GIVEAWAY_PRIVATE_KEY.startsWith("0x") ? process.env.GIVEAWAY_PRIVATE_KEY : `0x${process.env.GIVEAWAY_PRIVATE_KEY}`;
    const giveawaySigner = new Wallet(gwKey, provider);
    const fletcherToken = process.env.FLETCHER_TOKEN || "0x5f18b02b8320ef1c5b7d7a5a8bad482a767f4716";
    // NFT MODE — GIVEAWAY_PASS_ADDR (Fletcher Pass ERC-721): eligibility becomes "holds >= 1 pass",
    // 1 pass = 1 ticket, no USD floor. Unset => legacy $FLETCHER holder mode, behavior unchanged.
    const passAddr = process.env.GIVEAWAY_PASS_ADDR || undefined;
    // RARITY-WEIGHTED — GIVEAWAY_PASS_RARITIES = path to the tier manifest (SECRET until reveal;
    // deploying the file IS the reveal, because weighted snapshots publish per-holder ticket
    // counts that would reconstruct the mapping). Unset => flat pass mode above, byte-identical:
    // weighting stays impossible until the manifest is public. Malformed/unreadable => throw here
    // (boot fails) — silently falling back to flat would un-weight every draw unnoticed.
    const rarities = process.env.GIVEAWAY_PASS_RARITIES ? loadPassRarities(process.env.GIVEAWAY_PASS_RARITIES, process.env.GIVEAWAY_PASS_PROVENANCE) : undefined;
    if (rarities) log(`GIVEAWAY: rarity manifest loaded — ${rarities.total} passes, tiers ${Object.entries(rarities.tiers).map(([n, t]) => `${n}=${t.tickets}x${t.count}`).join(" ")}, provenance ${rarities.provenanceHash}`);
    const machine = process.env.GIVEAWAY_MACHINE || "pokemon_25";
    const intervalMs = Number(process.env.GIVEAWAY_INTERVAL_MS || 3_600_000);
    const maxPerDay = Number(process.env.GIVEAWAY_MAX_PER_DAY || 24);
    const e = giveawayEngine({
      worker,
      giveawaySigner,
      intakeAddress: env("INTAKE_ADDR"),
      usdcAddress: env("USDC"),
      vaultRecipient: env("VAULT_ADDRESS"),
      fletcherToken,
      machineSlug: machine,
      minUsd: Number(process.env.GIVEAWAY_MIN_USD || 50),
      minTokensOverride: process.env.GIVEAWAY_MIN_TOKENS ? parseUnits(process.env.GIVEAWAY_MIN_TOKENS, 18) : undefined,
      dexChain: process.env.GIVEAWAY_DEX_CHAIN || "robinhood",
      dexPairAddress: process.env.GIVEAWAY_DEX_PAIR || "0x3859304dB902E3cc529e4418FE200A22B8De027B",
      intervalMs,
      maxPerDay,
      ccGachaUrl: process.env.CC_GACHA || "https://gacha.collectorcrypt.com",
      passAddr,
      rarities,
      palArt: (id) => palArtRef.current?.(id),
      // pass mode snapshots the ERC-721's holders (Blockscout v2 serves the same shape; value = NFT count)
      holdersApi: `https://robinhoodchain.blockscout.com/api/v2/tokens/${passAddr || fletcherToken}/holders`,
      // weighted mode snapshots token INSTANCES instead — tickets hang off individual pass ids
      instancesApi: passAddr ? `https://robinhoodchain.blockscout.com/api/v2/tokens/${passAddr}/instances` : undefined,
      explorerTxBase: "https://robinhoodchain.blockscout.com/tx/",
      x: xCreds,
      links: xlinks,
      siteUrl: process.env.SITE_URL || "https://fletcher.market",
      dataDir,
      exclude: new Set([
        (process.env.TREASURY || wallet.address).toLowerCase(),
        giveawaySigner.address.toLowerCase(),
        "0x0000000000000000000000000000000000000000",
        // the FLETCHER LP pair — belt-and-braces on top of the is_contract check, so the pool's
        // giant balance can never enter the draw even if the holders API changes shape
        (process.env.GIVEAWAY_DEX_PAIR || "0x3859304dB902E3cc529e4418FE200A22B8De027B").toLowerCase(),
      ]),
      log,
    });
    const floorDesc = passAddr
      ? rarities
        ? `1 Fletcher Pass (rarity-weighted tickets, provenance ${rarities.provenanceHash.slice(0, 10)}…)`
        : `1 Fletcher Pass (NFT mode, no USD floor)`
      : process.env.GIVEAWAY_MIN_TOKENS ? `${process.env.GIVEAWAY_MIN_TOKENS} $FLETCHER (pinned)` : `$${Number(process.env.GIVEAWAY_MIN_USD || 50)} of $FLETCHER (live-priced)`;
    log(`GIVEAWAY: armed (wallet ${giveawaySigner.address}, ${machine}, every ${Math.round(intervalMs / 60000)}min, max ${maxPerDay}/day, min ${floorDesc})`);
    return e;
  })();

  // STAKE RAFFLE — "Stake $FLETCHER, win a $100 slab daily." Fully off unless STAKE_ADDR (the
  // deployed FletcherStake) is set. Uses the SAME giveaway wallet + X creds as the flywheel
  // giveaway; event ingestion (getLogs + persisted cursor) runs whenever the engine is armed,
  // the daily draw itself is additionally gated by STAKE_RAFFLE_ENABLED=1.
  const stakeRaffle = (() => {
    if (!process.env.STAKE_ADDR) return undefined;
    if (!process.env.GIVEAWAY_PRIVATE_KEY) { log("STAKE RAFFLE: off — GIVEAWAY_PRIVATE_KEY not set (the raffle funds rips from the giveaway wallet)"); return undefined; }
    if (!xCreds) { log("STAKE RAFFLE: off — X creds not set (the announce tweet needs them)"); return undefined; }
    if (!process.env.VAULT_ADDRESS) { log("STAKE RAFFLE: off — VAULT_ADDRESS not set"); return undefined; }
    const srKey = process.env.GIVEAWAY_PRIVATE_KEY.startsWith("0x") ? process.env.GIVEAWAY_PRIVATE_KEY : `0x${process.env.GIVEAWAY_PRIVATE_KEY}`;
    const raffleSigner = new Wallet(srKey, provider); // the SAME wallet the giveaway uses
    // pokemon_151 — CC has no $100 machine (tiers are 25/50/151/250/1000); the daily prize is a $151 slab.
    const srMachine = process.env.STAKE_RAFFLE_MACHINE || "pokemon_151";
    const srBudget = Number(process.env.STAKE_RAFFLE_BUDGET_USD || 151);
    const srInterval = Number(process.env.STAKE_RAFFLE_INTERVAL_MS || 86_400_000);
    const e = stakeRaffleEngine({
      stakeAddress: env("STAKE_ADDR"),
      provider,
      worker,
      wallet: raffleSigner,
      intakeAddress: env("INTAKE_ADDR"),
      usdcAddress: env("USDC"),
      vaultRecipient: env("VAULT_ADDRESS"),
      fletcherToken: process.env.FLETCHER_TOKEN || "0x5f18b02b8320ef1c5b7d7a5a8bad482a767f4716",
      dexChain: process.env.GIVEAWAY_DEX_CHAIN || "robinhood",
      dexPairAddress: process.env.GIVEAWAY_DEX_PAIR || "0x3859304dB902E3cc529e4418FE200A22B8De027B",
      machineSlug: srMachine,
      budgetUsd: srBudget,
      intervalMs: srInterval,
      ticketUsd: 100,
      ticketCap: 25,
      ccGachaUrl: process.env.CC_GACHA || "https://gacha.collectorcrypt.com",
      explorerTxBase: "https://robinhoodchain.blockscout.com/tx/",
      x: xCreds,
      links: xlinks,
      siteUrl: process.env.SITE_URL || "https://fletcher.market",
      dataDir,
      log,
    });
    log(`STAKE RAFFLE: armed (stake ${process.env.STAKE_ADDR}, wallet ${raffleSigner.address}, ${srMachine}, every ${Math.round(srInterval / 3_600_000)}h, ~$${srBudget} pack${process.env.STAKE_RAFFLE_ENABLED === "1" ? "" : " — draws OFF until STAKE_RAFFLE_ENABLED=1"})`);
    return e;
  })();

  // ACP (Virtuals Agent Commerce Protocol) rip fulfillment. The separate ESM seller service calls
  // POST /acp/fulfill on a funded job; this fronts the pack cost and rips to the buyer, then gets
  // reimbursed when the ACP escrow releases (escrow-then-deliver, so the float is unavoidable).
  // The float wallet DEFAULTS to the treasury (ROBINHOOD_PRIVATE_KEY) — which already fronts every
  // giveaway and paid rip — so no extra wallet or capital is needed. Set ACP_PROVIDER_KEY only if you
  // want a separate, budget-isolated wallet whose balance is a hard spend cap. Gated by ACP_ENABLED=1.
  const acp = (() => {
    if (process.env.ACP_ENABLED !== "1") return undefined;
    const providerSigner = new Wallet(process.env.ACP_PROVIDER_KEY || env("ROBINHOOD_PRIVATE_KEY"), provider);
    // NONCE SAFETY: sends must go through a SelfHealingNonceManager, and when the provider
    // wallet IS the treasury EOA it must be the treasury's OWN manager instance — a second
    // independent signer over the same account races the treasury's sagas (mirror mints,
    // payouts, sweeps) for nonces; the managed side heals, the plain-Wallet side throws, and
    // the failed Intake.deposit strands a funded buyer's rip. A dedicated ACP wallet gets its
    // own healing manager (50 concurrent jobs would otherwise self-collide on one pending nonce).
    const dedicated = providerSigner.address.toLowerCase() !== wallet.address.toLowerCase();
    const acpSendSigner = dedicated ? new SelfHealingNonceManager(providerSigner) : signer;
    const e = acpRip({
      worker,
      providerSigner,
      sendSigner: acpSendSigner,
      intakeAddress: env("INTAKE_ADDR"),
      usdcAddress: env("USDC"),
      vaultRecipient: env("VAULT_ADDRESS"),
      ccGachaUrl: process.env.CC_GACHA || "https://gacha.collectorcrypt.com",
      log,
    });
    log(`ACP: rip fulfillment armed (provider wallet ${providerSigner.address}${dedicated ? " — dedicated, nonce-managed" : " — treasury float, shared nonce manager"})`);
    return e;
  })();

  // LIVE OPENINGS -> TELEGRAM: post every completed pull (giveaways + paid rips) to a channel with the
  // same card composite the X bot uses + the data. Gated by TELEGRAM_BOT_TOKEN + TELEGRAM_CHANNEL_ID.
  const telegram = (() => {
    if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHANNEL_ID) return undefined;
    const e = telegramFeed({
      worker,
      botToken: env("TELEGRAM_BOT_TOKEN"),
      chatId: env("TELEGRAM_CHANNEL_ID"),
      siteUrl: process.env.SITE_URL || "https://fletcher.market",
      dataDir,
      minValueUsd: Number(process.env.TELEGRAM_MIN_USD || 0),
      log,
    });
    log(`TELEGRAM: openings feed armed (channel ${process.env.TELEGRAM_CHANNEL_ID})`);
    return e;
  })();

  // GAS WATCHDOG: the worker signer pays for every mint/sweep/payout. When it empties, rips
  // still take money and buy cards and THEN fail to deliver — silently, until a human notices
  // a quiet giveaway (2026-09-02). Warn while there is still runway. Always armed; the
  // Telegram push is a bonus when the bot is configured, otherwise it is a loud log line.
  const gas = gasWatch({
    provider,
    address: wallet.address,
    minWei: parseEther(process.env.GAS_ALERT_MIN_ETH || "0.005"), // ~36 mints ≈ 3 days of giveaways
    checkEveryMs: Number(process.env.GAS_ALERT_CHECK_MS || 5 * 60_000),
    alertEveryMs: Number(process.env.GAS_ALERT_EVERY_MS || 60 * 60_000),
    log,
    notify:
      process.env.TELEGRAM_BOT_TOKEN && (process.env.TELEGRAM_ALERT_CHAT_ID || process.env.TELEGRAM_CHANNEL_ID)
        ? telegramAlerter(
            env("TELEGRAM_BOT_TOKEN"),
            process.env.TELEGRAM_ALERT_CHAT_ID || env("TELEGRAM_CHANNEL_ID"),
          )
        : undefined,
  });
  log(`GAS WATCH: armed on ${wallet.address} (alert under ${process.env.GAS_ALERT_MIN_ETH || "0.005"} ETH)`);

  // NOTE: the background TreasuryManager (rebalance + settlement cranks) slots in via
  // startServer({ manager }) once its sources are fully wired. The host runs RIP/SELL today.
  // REVEAL-ON-MINT art gate — PALS_ART_FILE (the secret id->art assignment) + the pass contract
  // address. Serves each Pal's true art only once its id exists on-chain (see src/pals-art.ts).
  // Both-or-neither: the file without an address (or vice versa) is a misconfig, fail loud.
  const palsAddr = process.env.PALS_ADDR || process.env.GIVEAWAY_PASS_ADDR;
  const palsArt = process.env.PALS_ART_FILE
    ? (() => {
        if (!palsAddr) throw new Error("PALS_ART_FILE is set but no pass address — set PALS_ADDR (or GIVEAWAY_PASS_ADDR)");
        const f = loadPalsArt(process.env.PALS_ART_FILE);
        log(`PALS ART: reveal-on-mint armed — ${Object.keys(f.byId).length} assignments, images at ${f.imagesBase}`);
        // arm the giveaway tweet's winner-Pal lookup from the same table
        palArtRef.current = (id) => {
          const e = f.byId[String(id)];
          return e ? { image: f.imagesBase + e.img, type: e.type, tickets: e.tickets } : undefined;
        };
        return palsArtEngine({ file: f, passAddr: palsAddr, provider, log });
      })()
    : undefined;

  await startServer({ worker, port: Number(process.env.PORT || "8080"), fromBlock, grail, hyper, slabz, xlinks, giveaway, acp, stakeRaffle, profiles: profileStore(dataDir), posts: postStore(dataDir), follows: followStore(dataDir), notifs: notificationStore(dataDir), palsArt, log });
  writeCursor(chainHead); // boot catch-up is complete through chainHead — record it so a crash now doesn't re-replay from scratch
  log("SCALPERS worker host up");

  // MAINTENANCE TICK (boot + every 45s):
  //  - keep the mirror-metadata cache warm (explorers crawl tokenURI at mint; a cold lookup
  //    can outlast their fetch timeout and they cache "no metadata") — new mints warm in
  //    seconds, cached tokens are skipped (the tick costs one nextId eth_call);
  //  - watch member listings for sales (custody loss -> the member is owed) and AUTO-PAY the
  //    proceeds Solana->Base to the member's wallet (exactly-once legs).
  const tick = () =>
    Promise.allSettled([
      worker.prewarmMeta(),
      worker.healStuckRips(), // auto-resolve any stuck rip: retry the mint OR bridge-back + refund
      worker.reclaimExpiredGifts(), // auto-refund the payer for unopened gifts past their expiry
      worker.battleTick(), // PACK BATTLES: fill → sequential rips → settle all cards to the winner
      worker.payReferralFees(), // pay each completed referral rip's 1% to its creator (idempotent)
      worker.checkListings(),
      worker.payoutSoldListings(), // CC-filled sales pay the member automatically
      worker.checkOffers(),
      worker.syncMemberBuys(),
      hyperFul?.tick() ?? Promise.resolve(), // HYPER PACK wins -> real pack rips
      hyperKeep?.tick() ?? Promise.resolve(), // HYPER KEEPER: resolve entry randomness (block-hash)
      slabzKeep?.tick() ?? Promise.resolve(), // SLABZ: retry stuck randomness requests
      bot?.tick() ?? Promise.resolve(), // X BOT: poll mentions + settle tweet-rips
      giveaway?.tick() ?? Promise.resolve(), // HOLDER GIVEAWAY: hourly pick + rip + tweet
      stakeRaffle?.tick() ?? Promise.resolve(), // STAKE RAFFLE: ingest stake events + daily ticket-weighted draw
      grailKeep?.tick() ?? Promise.resolve(), // GRAIL KEEPER: deliver commit-reveal randomness for hits
      telegram?.tick() ?? Promise.resolve(), // TELEGRAM: post new openings (giveaways + paid rips)
      thaw?.tick() ?? Promise.resolve(), // MIRROR THAW: unfreeze Syncing cards (gift/buy/RWA-win) via the ack verifier
      gas.tick(), // GAS WATCH: shout while the signer still has runway (self-rate-limited)
    ]).then((rs) => {
      for (const r of rs) if (r.status === "rejected") log(`maintenance tick: ${String(r.reason).slice(0, 120)}`);
      // Advance the deposit catch-up cursor to a few blocks behind the chain head. The live watcher
      // has already processed everything up to ~head; keeping the cursor CURSOR_LAG blocks back means
      // the next boot re-scans a small overlap (idempotent) and can never skip a just-seen deposit.
      return provider
        .getBlockNumber()
        .then((h) => writeCursor(Math.max(0, h - CURSOR_LAG)))
        .catch(() => {});
    });
  void tick();
  setInterval(tick, 45_000).unref();

  // FAST HYPER ROLL RESOLUTION: the 45s maintenance tick made players stare at "rolling…" for up to
  // that long before the block-hash roll resolved (long enough that they refresh, losing the result
  // banner). The keeper is cheap and idempotent — busy-guarded, and just one nextId call when idle —
  // so run it on a tight interval too. A roll then lands within a few seconds of the entry block.
  if (hyperKeep) setInterval(() => void hyperKeep.tick(), 4_000).unref();

  // FAST BATTLE PROGRESSION: same reasoning as the hyper keeper — the 45s tick would add up to
  // 45s of dead air between each seat's rip in a battle (players are WATCHING this screen).
  // battleTick is busy-latched and observe-then-act, so a tight interval is safe and idle-cheap.
  setInterval(() => void worker.battleTick().catch(() => {}), 5_000).unref();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
