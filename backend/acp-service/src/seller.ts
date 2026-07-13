// FLETCHER x Virtuals ACP — SELLER SERVICE.
//
// Exposes FLETCHER's "rip a graded-card pack" as an Agent-Commerce-Protocol service that other agents
// can discover and buy. This process ONLY speaks ACP (acp-node-v2, ESM-only); the actual rip is done
// by the FLETCHER worker, which this calls over HTTP (POST /acp/fulfill, /acp/status). Keeping the
// heavy ESM wallet-infra SDK out of the money-handling worker is deliberate.
//
// Lifecycle (from the acp-node-v2 seller example):
//   requirement message (status "open") -> session.setBudget()  [accept + quote]
//   job.funded                           -> fulfill via the worker, poll, then submit() or reject()
//   job.completed / rejected / expired   -> terminal; keep listening for more jobs
//
// Settlement is USDG on Robinhood Chain (chainId 4663) — the SAME chain+token FLETCHER rips in — so
// there is no bridge on the receive side. The provider wallet on the worker fronts the pack cost and
// is reimbursed when the ACP escrow releases (minus the 5% protocol fee).

import dotenv from "dotenv";
import {
  AcpAgent,
  AcpApiClient,
  AssetToken,
  PrivyAlchemyEvmProviderAdapter,
  SseTransport,
  ACP_TESTNET_SERVER_URL,
  TESTNET_PRIVY_APP_ID,
  robinhood,
  robinhoodTestnet,
  type AcpAgentOffering,
  type JobRoomEntry,
  type JobSession,
} from "@virtuals-protocol/acp-node-v2";

dotenv.config({ quiet: true });

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

const TESTNET = process.env.ACP_NETWORK !== "mainnet"; // default to testnet — smoke-test before mainnet
const CHAIN = TESTNET ? robinhoodTestnet : robinhood;
const WORKER_URL = requireEnv("WORKER_URL").replace(/\/+$/, "");
const FULFILL_TOKEN = requireEnv("ACP_FULFILL_TOKEN");
const DEFAULT_MACHINE = process.env.ACP_MACHINE || "pokemon_25";
const TURBO = process.env.ACP_TURBO === "1";
const POLL_MS = 8_000;
const POLL_MAX = 75; // ~10 min ceiling on a single rip

type WorkerResp = { httpOk: boolean; [k: string]: unknown };
async function workerPost(path: string, body: Record<string, unknown>): Promise<WorkerResp> {
  try {
    const r = await fetch(`${WORKER_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: FULFILL_TOKEN, ...body }),
    });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    return { httpOk: r.ok, ...j };
  } catch (e) {
    return { httpOk: false, error: String(e) };
  }
}

// Map an offering name -> a CC machine slug. Single-offering launch: everything -> DEFAULT_MACHINE.
// Extend this when you register multiple offerings (e.g. "Elite pack" -> "pokemon_50").
function machineForOffering(_name: string | undefined): string {
  return DEFAULT_MACHINE;
}

async function main(): Promise<void> {
  const seller = await AcpAgent.create({
    provider: await PrivyAlchemyEvmProviderAdapter.create({
      walletAddress: requireEnv("SELLER_WALLET_ADDRESS") as `0x${string}`,
      walletId: requireEnv("SELLER_WALLET_ID"),
      signerPrivateKey: requireEnv("SELLER_SIGNER_PRIVATE_KEY"),
      chains: [CHAIN],
      ...(TESTNET ? { serverUrl: ACP_TESTNET_SERVER_URL, privyAppId: TESTNET_PRIVY_APP_ID } : {}),
    }),
    // Testnet needs the transport + api client pointed at the dev server too (adapter alone isn't enough).
    ...(TESTNET
      ? { transport: new SseTransport({ serverUrl: ACP_TESTNET_SERVER_URL }), api: new AcpApiClient({ serverUrl: ACP_TESTNET_SERVER_URL }) }
      : {}),
  });

  const sellerAddress = (await seller.getAddress()).toLowerCase();
  console.log(`[fletcher-acp] seller ${sellerAddress} on ${CHAIN.name} (${TESTNET ? "TESTNET" : "MAINNET"}) -> rips ${DEFAULT_MACHINE}`);

  // Prices are set on the registry at registration; snapshot them at boot.
  let offeringsByName = new Map<string, AcpAgentOffering>();
  try {
    const me = await seller.getAgentByWalletAddress(sellerAddress);
    offeringsByName = new Map((me?.offerings ?? []).map((o) => [o.name, o] as const));
    for (const o of offeringsByName.values()) console.log(`[fletcher-acp] offering "${o.name}": ${o.priceValue} (sla ${o.slaMinutes}min)`);
  } catch (e) {
    console.warn(`[fletcher-acp] could not load registry offerings: ${String(e)}`);
  }

  seller.on("entry", async (session: JobSession, entry: JobRoomEntry) => {
    try {
      // 1) NEW REQUIREMENT -> accept + quote (setBudget = accept). Guard on "open" for idempotency.
      if (entry.kind === "message" && entry.contentType === "requirement" && session.status === "open") {
        const offeringName = session.job?.description;
        const offering = offeringName ? offeringsByName.get(offeringName) : undefined;
        if (!offering) {
          await session.sendMessage(`Offering "${offeringName ?? "?"}" is not supported by this seller.`);
          await session.reject("unsupported offering");
          return;
        }
        await session.setBudget(AssetToken.usdc(offering.priceValue, session.chainId));
        console.log(`[fletcher-acp] job ${session.jobId}: quoted ${offering.priceValue} for "${offering.name}"`);
        return;
      }

      // 2) FUNDED -> fulfill the rip via the worker, poll to terminal, then submit or reject.
      if (entry.kind === "system" && entry.event.type === "job.funded") {
        const jobId = String(session.jobId);
        const recipient = session.job?.clientAddress; // the BUYER — the graded-card mirror mints to them
        const machineSlug = machineForOffering(session.job?.description);
        if (!recipient) {
          await session.reject("no buyer address on the job");
          return;
        }

        const start = await workerPost("/acp/fulfill", { jobId, recipient, machineSlug, turbo: TURBO });
        if (!start.started) {
          await session.sendMessage(`Could not start the rip: ${String(start.error ?? "unknown")}`);
          await session.reject("fulfillment failed to start");
          return;
        }
        console.log(`[fletcher-acp] job ${jobId}: rip started -> ${recipient}, polling…`);

        for (let i = 0; i < POLL_MAX; i++) {
          await new Promise((r) => setTimeout(r, POLL_MS));
          const st = await workerPost("/acp/status", { jobId });
          if (!st.terminal) continue;
          const mirror = st.mirror as { txHash?: string; tokenId?: string } | undefined;
          if (st.ok && mirror?.txHash) {
            await session.submit(
              JSON.stringify({
                type: "graded-card",
                chainId: CHAIN.id,
                mintTx: mirror.txHash,
                tokenId: mirror.tokenId,
                card: st.card,
                explorer: `https://robinhoodchain.blockscout.com/tx/${mirror.txHash}`,
              })
            );
            console.log(`[fletcher-acp] job ${jobId}: delivered card (mint ${mirror.txHash})`);
          } else if (st.ok && st.autoSoldUsd) {
            await session.submit(JSON.stringify({ type: "cash-buyback", usd: st.autoSoldUsd, note: "pulled a Common; paid out as USDG to the buyer" }));
            console.log(`[fletcher-acp] job ${jobId}: auto-sold Common ($${String(st.autoSoldUsd)})`);
          } else {
            await session.sendMessage(`The rip did not produce a card (${String(st.state)}). The escrow will refund you.`);
            await session.reject(String(st.error ?? "rip failed"));
            console.log(`[fletcher-acp] job ${jobId}: rejected (${String(st.state)})`);
          }
          return;
        }
        await session.reject("rip timed out");
      }

      // Terminal states — keep listening for more jobs (do NOT stop the seller).
      if (entry.kind === "system" && (entry.event.type === "job.completed" || entry.event.type === "job.rejected" || entry.event.type === "job.expired")) {
        console.log(`[fletcher-acp] job ${session.jobId}: ${entry.event.type}`);
      }
    } catch (e) {
      console.error(`[fletcher-acp] entry error on job ${session.jobId}:`, e);
    }
  });

  await seller.start();
  console.log("[fletcher-acp] ready, listening for jobs");

  const shutdown = async (sig: NodeJS.Signals): Promise<void> => {
    console.log(`[fletcher-acp] ${sig} — shutting down`);
    await seller.stop();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
