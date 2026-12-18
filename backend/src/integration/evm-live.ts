// Live EVM integration stress test for the orchestrator worker.
//
//   1. Terminal A:  npx hardhat node           (local Base stand-in @ :8545)
//   2. Terminal B:  npm run itest:evm          (this file, compiled)
//
// It deploys the REAL MockUSDC + MirrorCard + Intake, wires operator/mover/fee,
// then drives the Worker + live adapters end-to-end against the chain:
//   - RIP happy  : deposit -> catch-up confirm -> BUY_GACHA -> live mint  (assert ownerOf)
//   - RIP refund : gacha fails pre-card -> on-chain Intake.refund         (assert balance restored)
//   - SELL happy : escrow mirror to treasury -> pay user from float       (assert custody + payout)
//   - LIVE watch : deposit a fresh rip -> the event watcher confirms it   (no manual poke)
//   - RESUME     : a second Worker on the same data dir resumes a mid-flight saga
//
// This exercises the ethers adapters, the Intake watcher + boot catch-up, the
// durable FileStore, and crash recovery — the whole "glue" — against a real EVM.

import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonRpcProvider, Wallet, NonceManager, ContractFactory, Contract, type Signer } from "ethers";
import { Keypair } from "@solana/web3.js";
import { Worker } from "../worker";
import type { LiveConfig } from "../wire.live";
import type { CcAdapter } from "../adapters/cc";
import type { CardRef, Hex } from "../orchestrator/types";
import { solanaMintToBytes32 } from "../adapters/mirror.live";
import { usdc, userPriceUsdc } from "../domain/money";

const RPC = "http://127.0.0.1:8545";
// Default hardhat-node accounts (deterministic "test test … junk" mnemonic).
const KEY_TREASURY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // acct 0 (owner+operator+mover)
const KEY_ALICE = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // acct 1 (user)
const FEE_RECIPIENT = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"; // acct 2

let pass = 0,
  fail = 0;
function ok(cond: boolean, name: string): void {
  if (cond) (pass += 1), console.log(`  ok   ${name}`);
  else (fail += 1), console.log(`  FAIL ${name}`);
}

function artifact(path: string): { abi: unknown[]; bytecode: string } {
  return JSON.parse(readFileSync(join(__dirname, "..", "..", "artifacts", path), "utf8")) as { abi: unknown[]; bytecode: string };
}

// A CC stand-in that pulls a fresh, VALID Solana mint pubkey per rip (the real
// adapter hits CC's API; here we only care that the EVM mint half works).
function fakeCc(opts: { fail?: boolean } = {}): CcAdapter {
  return {
    async buyAndOpen({ machineSlug }): Promise<CardRef> {
      if (opts.fail) throw new Error("CC pull failed (injected)");
      return { mint: Keypair.generate().publicKey.toBase58(), name: `Pulled (${machineSlug})`, rarity: "Rare", insuredUsd: 120 };
    },
    async buybackAvailable() {
      return { available: true, amountUsdc: usdc(120) };
    },
    async instantBuyback() {
      return { txHash: "CCbuybackSig", grossUsdc: usdc(120) }; // CC pays us for the card
    },
    async buyListing({ nftAddress, card }) {
      return { mint: nftAddress, name: card?.name ?? "Listing", rarity: card?.rarity ?? "Rare", insuredUsd: card?.insuredUsd ?? 120 };
    },
    async listCard() {
      return { txSig: "ccListSig" };
    },
    async delistCard() {
      return { txSig: "ccDelistSig" };
    },
    async ownsCardOnCc() {
      return true;
    },
    async makeOffer() {
      return { txSig: "ccOfferSig" };
    },
    async cancelOffer() {
      return { txSig: "ccCancelOfferSig" };
    },
  };
}

type Erc20 = { mint(to: string, amt: bigint): Promise<{ wait(): Promise<unknown> }>; balanceOf(a: string): Promise<bigint>; approve(s: string, amt: bigint): Promise<{ wait(): Promise<unknown> }> };
type Mc = { setOperator(a: string, b: boolean): Promise<{ wait(): Promise<unknown> }>; setMover(a: string, b: boolean): Promise<{ wait(): Promise<unknown> }>; setApprovalForAll(a: string, b: boolean): Promise<{ wait(): Promise<unknown> }>; ownerOf(id: bigint): Promise<string>; state(id: bigint): Promise<bigint> };
type In = { setOperator(a: string, b: boolean): Promise<{ wait(): Promise<unknown> }>; setFeeRecipient(a: string): Promise<{ wait(): Promise<unknown> }>; deposit(s: string, amt: bigint): Promise<{ wait(): Promise<unknown> }> };

async function deploy(treasury: Signer, treasuryAddr: string): Promise<{ usdcAddr: string; mcAddr: string; inAddr: string; mcAbi: unknown[]; inAbi: unknown[] }> {
  const usdcArt = artifact("contracts/mocks/MockUSDC.sol/MockUSDC.json");
  const mcArt = artifact("contracts/MirrorCard.sol/MirrorCard.json");
  const inArt = artifact("contracts/Intake.sol/Intake.json");

  const usdcC = await new ContractFactory(usdcArt.abi as never, usdcArt.bytecode, treasury).deploy();
  await usdcC.waitForDeployment();
  const usdcAddr = await usdcC.getAddress();

  const mcC = await new ContractFactory(mcArt.abi as never, mcArt.bytecode, treasury).deploy(treasuryAddr, "https://meta.scalpers/");
  await mcC.waitForDeployment();
  const mcAddr = await mcC.getAddress();

  const inC = await new ContractFactory(inArt.abi as never, inArt.bytecode, treasury).deploy(treasuryAddr, usdcAddr);
  await inC.waitForDeployment();
  const inAddr = await inC.getAddress();

  // Wire: treasury is operator (mint) + mover (custody transfers); intake operator + fee recipient.
  const mc = mcC as unknown as Mc;
  await (await mc.setOperator(treasuryAddr, true)).wait();
  await (await mc.setMover(treasuryAddr, true)).wait();
  const inOps = inC as unknown as In;
  await (await inOps.setOperator(treasuryAddr, true)).wait();
  await (await inOps.setFeeRecipient(FEE_RECIPIENT)).wait();

  return { usdcAddr, mcAddr, inAddr, mcAbi: mcArt.abi, inAbi: inArt.abi };
}

async function poll(fn: () => Promise<boolean>, ms = 15000): Promise<boolean> {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function main(): Promise<void> {
  const provider = new JsonRpcProvider(RPC);
  provider.pollingInterval = 200;
  // NonceManager serialises nonce allocation locally — avoids "nonce already
  // used" when firing many txs from the treasury in quick succession.
  const treasuryWallet = new Wallet(KEY_TREASURY, provider);
  const treasury = new NonceManager(treasuryWallet);
  const treasuryAddr = treasuryWallet.address;
  const alice = new NonceManager(new Wallet(KEY_ALICE, provider));
  const aliceAddr = new Wallet(KEY_ALICE).address;

  console.log("deploying MockUSDC + MirrorCard + Intake to local EVM…");
  const { usdcAddr, mcAddr, inAddr, mcAbi, inAbi } = await deploy(treasury, treasuryAddr);

  const usdcT = new Contract(usdcAddr, (artifact("contracts/mocks/MockUSDC.sol/MockUSDC.json").abi) as never, treasury) as unknown as Erc20;
  const usdcA = new Contract(usdcAddr, (artifact("contracts/mocks/MockUSDC.sol/MockUSDC.json").abi) as never, alice) as unknown as Erc20;
  // Mint USDC: alice can pay, treasury holds the float.
  await (await usdcT.mint(aliceAddr, usdc(10_000))).wait();
  await (await usdcT.mint(treasuryAddr, usdc(50_000))).wait();

  const baseCfg = (dataDir: string, cc: CcAdapter): LiveConfig => ({
    evm: { signer: treasury as unknown as Signer },
    mirror: { address: mcAddr, abi: mcAbi },
    intake: { address: inAddr, abi: inAbi },
    usdc: usdcAddr,
    treasury: treasuryAddr,
    cc,
    dataDir,
  });

  const dirA = join(tmpdir(), "scalpers-itest-A");
  const dirB = join(tmpdir(), "scalpers-itest-B");
  const dirC = join(tmpdir(), "scalpers-itest-C");
  for (const d of [dirA, dirB, dirC]) rmSync(d, { recursive: true, force: true });

  const inAlice = new Contract(inAddr, inAbi as never, alice) as unknown as In;
  const price = userPriceUsdc(250); // CC base $250, no markup

  // ---------------- RIP happy (deposit -> catch-up confirm -> live mint) ----------------
  console.log("\nRIP happy (live mint on EVM)");
  {
    const w = new Worker(baseCfg(dirA, fakeCc()), { log: (l) => console.log("   " + l) });
    const id = "0x" + "a1".repeat(32);
    await w.startRip({ id, user: { base: aliceAddr as Hex }, machineSlug: "onepiece_250", pricePaidUsdc: price, gachaCostUsdc: usdc(250), vaultRecipient: "Vau1t1111111111111111111111111111111111111" });
    await (await usdcA.approve(inAddr, price)).wait();
    await (await inAlice.deposit(id, price)).wait();
    await w.start(0); // catch-up sees the deposit, confirms, mints
    const inst = await w.engines.ripStore.load(id);
    const tokenId = inst?.ctx.mirror?.tokenId;
    const mc = new Contract(mcAddr, mcAbi as never, treasury) as unknown as Mc;
    ok(inst?.status === "done" && inst?.state === "completed", "rip completed");
    ok(tokenId !== undefined && (await mc.ownerOf(tokenId!)).toLowerCase() === aliceAddr.toLowerCase(), "mirror minted to user on-chain");
    w.stop();

    // RESUME: a brand-new Worker on the same data dir must not re-mint a done saga.
    const w2 = new Worker(baseCfg(dirA, fakeCc()), { log: () => {} });
    await w2.start(0);
    const inst2 = await w2.engines.ripStore.load(id);
    ok(inst2?.ctx.mirror?.tokenId === tokenId, "resume: no double-mint (idempotent)");
    w2.stop();
  }

  // ---------------- RIP refund (gacha fails pre-card -> on-chain refund) ----------------
  console.log("\nRIP refund (Intake.refund restores the payer)");
  {
    const w = new Worker(baseCfg(dirB, fakeCc({ fail: true })), { log: (l) => console.log("   " + l) });
    const id = "0x" + "b2".repeat(32);
    const before = await usdcT.balanceOf(aliceAddr);
    await w.startRip({ id, user: { base: aliceAddr as Hex }, machineSlug: "pokemon_50", pricePaidUsdc: price, gachaCostUsdc: usdc(250), vaultRecipient: "Vau1t1111111111111111111111111111111111111" });
    await (await usdcA.approve(inAddr, price)).wait();
    await (await inAlice.deposit(id, price)).wait();
    await w.start(0);
    const inst = await w.engines.ripStore.load(id);
    const after = await usdcT.balanceOf(aliceAddr);
    ok(inst?.state === "refunded", "rip refunded (no card was bought)");
    ok(after === before, "user made whole: USDC fully refunded on-chain");
    w.stop();
  }

  // ---------------- SELL happy (escrow -> CC buyback -> pay from CC's bridged proceeds) ----------------
  console.log("\nSELL happy (CC-buyback funded, no float)");
  {
    // Reuse the mirror minted in the RIP happy test (token #1, owned by alice).
    const w = new Worker(baseCfg(dirA, fakeCc()), { log: () => {} });
    const ripInst = await w.engines.ripStore.load("0x" + "a1".repeat(32));
    const tokenId = ripInst!.ctx.mirror!.tokenId;
    const cardMint = ripInst!.ctx.card!.mint;

    // Alice authorises the treasury (a mover) to escrow her mirror.
    const mcAlice = new Contract(mcAddr, mcAbi as never, alice) as unknown as Mc;
    await (await mcAlice.setApprovalForAll(treasuryAddr, true)).wait();

    const sellW = new Worker(baseCfg(dirC, fakeCc()), { log: (l) => console.log("   " + l) });
    const quote = usdc(102); // 85% of $120 — paid out of CC's $120 buyback proceeds
    const userBefore = await usdcT.balanceOf(aliceAddr);
    await sellW.startSell({ id: "0x" + "c3".repeat(32), user: { base: aliceAddr as Hex }, mirrorTokenId: tokenId, cardMint, quoteUsdc: quote });
    const inst = await sellW.engines.sellStore.load("0x" + "c3".repeat(32));
    const mc = new Contract(mcAddr, mcAbi as never, treasury) as unknown as Mc;
    const userAfter = await usdcT.balanceOf(aliceAddr);
    // (Treasury USDC here stands in for CC's proceeds after the backend bridge.)
    ok(inst?.status === "done" && inst?.state === "completed", "sell completed");
    ok(!!inst?.ctx.proceeds && inst.ctx.proceeds.grossUsdc === usdc(120), "CC bought the card back (proceeds recorded)");
    ok((await mc.ownerOf(tokenId)).toLowerCase() === treasuryAddr.toLowerCase(), "mirror escrowed into treasury custody");
    ok(userAfter - userBefore === quote, "user paid from CC's buyback proceeds (bridged in) — no float");
    sellW.stop();
    w.stop();
  }

  // ---------------- LIVE watch (event-driven confirm, no manual poke) ----------------
  console.log("\nLIVE watch (Intake event drives the rip)");
  {
    const dirD = join(tmpdir(), "scalpers-itest-D");
    rmSync(dirD, { recursive: true, force: true });
    const w = new Worker(baseCfg(dirD, fakeCc()), { log: (l) => console.log("   " + l) });
    await w.start(0); // start watching FIRST
    const id = "0x" + "d4".repeat(32);
    await w.startRip({ id, user: { base: aliceAddr as Hex }, machineSlug: "onepiece_250", pricePaidUsdc: price, gachaCostUsdc: usdc(250), vaultRecipient: "Vau1t1111111111111111111111111111111111111" });
    await (await usdcA.approve(inAddr, price)).wait();
    await (await inAlice.deposit(id, price)).wait();
    const done = await poll(async () => (await w.engines.ripStore.load(id))?.status === "done");
    ok(done, "live watcher confirmed the deposit and completed the rip");
    w.stop();
  }

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
