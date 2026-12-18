// BATTLE LIFECYCLE SIMULATIONS against the REAL Worker + REAL advanceBattle/createBattle/
// joinBattle code. Saga states are scripted (the saga engine itself is harness-covered) and
// chain adapters are mocked, so every branch of the battle coordinator runs for real:
// regular + turbo lifecycles, settlement idempotency, voids, expiry, cancel, chat, stock cache.
// Run AFTER `npm test` (dist/ is built):  node battle-sim.cjs
const { Worker } = require("./dist/worker.js");
const { Wallet } = require("ethers");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let pass = 0, fail = 0;
const ok = (cond, name) => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}`); }
};

const TREASURY = "0x1111111111111111111111111111111111111111";
const W1 = "0xaaaa111111111111111111111111111111111111";
const W2 = "0xbbbb222222222222222222222222222222222222";
const W3 = "0xcccc333333333333333333333333333333333333";
const saga = (n) => `0x${String(n).repeat(64).slice(0, 64)}`;

function buildWorker(name) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `bt-sim-${name}-`));
  const signer = Wallet.createRandom();
  const cfg = {
    evm: { signer },
    mirror: { address: TREASURY, abi: [] },
    intake: { address: TREASURY, abi: [] },
    usdc: TREASURY,
    treasury: TREASURY,
    dataDir,
  };
  const w = new Worker(cfg, { log: () => {} });

  // ---- scripted saga layer + mocked chain adapters ----
  const sim = {
    states: new Map(), // sagaId -> RipStatus-ish object
    dispatched: [],
    transfers: [],
    payouts: [],
    owners: new Map(), // tokenId -> owner
    probe: { regular: true, turbo: true, calls: [] },
  };
  w.ripStatus = async (id) => sim.states.get(id) ?? { found: false };
  w.mirrorOwnerOf = async (tokenId) => sim.owners.get(String(tokenId)) ?? TREASURY;
  w.ccPackPriceUsd = async () => 25;
  w.startRip = async () => {}; // the parked saga is represented by sim.states
  w.engines.rip.dispatch = async (id, ev) => { sim.dispatched.push({ id, type: ev.type }); };
  w.engines.deps.cc.probeAvailability = async (slug, turbo) => {
    sim.probe.calls.push({ slug, turbo });
    if (turbo ? !sim.probe.turbo : !sim.probe.regular) throw new Error("machine empty (sim)");
  };
  w.engines.deps.mirror.transferTo = async ({ tokenId, to, idemKey }) => {
    sim.transfers.push({ tokenId: String(tokenId), to, idemKey });
    sim.owners.set(String(tokenId), to);
    return { txHash: `0xtransfer${sim.transfers.length}` };
  };
  w.engines.deps.wallet = w.engines.deps.wallet ?? {};
  w.engines.deps.wallet.sendUsdc = async ({ to, amount, idemKey }) => {
    sim.payouts.push({ to, amount: amount.toString(), idemKey });
    return { txHash: `0xpayout${sim.payouts.length}` };
  };
  return { w, sim };
}

const paid = (state) => ({ found: true, state, status: "running" });
const completedRip = (card, tokenId) => ({
  found: true, state: "completed", status: "done",
  card, mirror: { tokenId: String(tokenId), txHash: "0xmint" },
});
const autoSoldRip = (card) => ({ found: true, state: "auto_sold", status: "done", card });

async function main() {
  process.env.VAULT_ADDRESS = "SimVau1t111111111111111111111111111111111111";

  console.log("\nSIM 1 — regular battle: create -> join -> pay -> rip -> settle to winner");
  {
    const { w, sim } = buildWorker("reg");
    const b = await w.createBattle({ creator: W1, machineSlug: "pokemon_25", seatsTotal: 2, visibility: "public" });
    ok(b.turbo === false, "regular stock -> turbo=false at creation");
    await w.joinBattle({ battleId: b.id, wallet: W1, sagaId: saga("a") });
    await w.joinBattle({ battleId: b.id, wallet: W2, sagaId: saga("b") });
    // both paid & parked
    sim.states.set(saga("a"), paid("awaiting_open"));
    sim.states.set(saga("b"), paid("awaiting_open"));
    await w.battleTick();
    let v = await w.battleView(b.id);
    ok(v.status === "ripping", "all seats paid -> auto-starts (no owner click)");
    await w.battleTick(); // dispatches REDEEM for seat 0
    ok(sim.dispatched.some((d) => d.id === saga("a") && d.type === "REDEEM"), "seat 0 rip dispatched");
    sim.states.set(saga("a"), completedRip({ mint: "M1", name: "Pikachu PSA 9", rarity: "Rare", insuredUsd: 120 }, "701"));
    await w.battleTick(); // observe seat0 done -> cursor 1
    await w.battleTick(); // dispatch seat 1
    sim.states.set(saga("b"), completedRip({ mint: "M2", name: "Charizard PSA 8", rarity: "Epic", insuredUsd: 800 }, "702"));
    await w.battleTick(); // observe seat1 -> settling
    await w.battleTick(); // settle: pick winner + transfer both mirrors
    v = await w.battleView(b.id);
    ok(v.status === "settled", "battle settles");
    ok(v.winnerWallet?.toLowerCase() === W2.toLowerCase(), "highest insured value wins");
    ok(sim.transfers.length === 2 && sim.transfers.every((t) => t.to.toLowerCase() === W2.toLowerCase()), "BOTH mirrors transferred to the winner");
    ok(sim.payouts.length === 0, "no cash payout on a regular battle");
    const before = sim.transfers.length;
    await w.battleTick(); await w.battleTick(); await w.battleTick();
    ok(sim.transfers.length === before, "extra ticks never re-transfer (idempotent settlement)");
    const rows = w.listBattles();
    ok(rows[0]?.prizeUsd === 920 && rows[0]?.turbo === false, "lobby row carries prizeUsd 920");
  }

  console.log("\nSIM 2 — settlement heals after a crash between transfer and persist");
  {
    const { w, sim } = buildWorker("heal");
    const b = await w.createBattle({ creator: W1, machineSlug: "pokemon_25", seatsTotal: 2, visibility: "public" });
    await w.joinBattle({ battleId: b.id, wallet: W1, sagaId: saga("c") });
    await w.joinBattle({ battleId: b.id, wallet: W2, sagaId: saga("d") });
    sim.states.set(saga("c"), paid("awaiting_open"));
    sim.states.set(saga("d"), paid("awaiting_open"));
    await w.battleTick(); await w.battleTick();
    sim.states.set(saga("c"), completedRip({ mint: "M3", name: "A", rarity: "Rare", insuredUsd: 50 }, "801"));
    await w.battleTick(); await w.battleTick();
    sim.states.set(saga("d"), completedRip({ mint: "M4", name: "B", rarity: "Rare", insuredUsd: 60 }, "802"));
    await w.battleTick(); await w.battleTick();
    ok((await w.battleView(b.id)).status === "settled", "healed run reaches settled");
    // crash-sim: wipe a settleTx but the chain says the winner already owns it
    const battle = [...w.battles.values()].find((x) => x.id === b.id);
    battle.status = "settling";
    battle.resolved = false;
    battle.seats[0].settleTx = undefined;
    sim.owners.set("801", W2); // already delivered on-chain
    const before = sim.transfers.length;
    await w.battleTick();
    ok(sim.transfers.length === before, "already-delivered mirror is NOT re-transferred");
    ok(battle.seats[0].settleTx === "(already delivered)", "crash gap heals via ownerOf");
  }

  console.log("\nSIM 3 — TURBO battle: cash-out pulls -> winner takes slabs + cash pot, exactly once");
  {
    const { w, sim } = buildWorker("turbo");
    sim.probe.regular = false; // no regular stock
    const b = await w.createBattle({ creator: W1, machineSlug: "espider_25", seatsTotal: 2, visibility: "public" });
    ok(b.turbo === true, "no regular stock but turbo fills -> TURBO battle");
    await w.joinBattle({ battleId: b.id, wallet: W1, sagaId: saga("e") });
    await w.joinBattle({ battleId: b.id, wallet: W2, sagaId: saga("f") });
    sim.states.set(saga("e"), paid("awaiting_open"));
    sim.states.set(saga("f"), paid("awaiting_open"));
    await w.battleTick(); await w.battleTick();
    // seat 0 turbo-cashes a Common; seat 1 lands a real slab
    sim.states.set(saga("e"), autoSoldRip({ mint: "M5", name: "Common cashout", rarity: "Common", insuredUsd: 18, autoSoldUsd: 15.5 }));
    await w.battleTick(); await w.battleTick();
    sim.states.set(saga("f"), completedRip({ mint: "M6", name: "Venusaur CGC 9", rarity: "Rare", insuredUsd: 200 }, "901"));
    await w.battleTick(); await w.battleTick();
    const v = await w.battleView(b.id);
    ok(v.status === "settled" && v.winnerWallet?.toLowerCase() === W2.toLowerCase(), "turbo battle settles, insured value picks winner");
    ok(sim.transfers.length === 1 && sim.transfers[0].tokenId === "901", "the one real slab goes to the winner");
    ok(sim.payouts.length === 1 && sim.payouts[0].amount === "15500000" && sim.payouts[0].to.toLowerCase() === W2.toLowerCase(),
      "cash pot ($15.50) paid to the WINNER exactly once");
    ok(sim.payouts[0].idemKey === `battle:${b.id}:cashpot`, "payout carries the idempotency key");
    await w.battleTick(); await w.battleTick();
    ok(sim.payouts.length === 1, "extra ticks never double-pay the pot");
    ok(v.cashPotUsd === 15.5 && v.turbo === true, "view exposes turbo + cashPotUsd");
  }

  console.log("\nSIM 4 — machine empty: creation refused before anyone pays");
  {
    const { w, sim } = buildWorker("empty");
    sim.probe.regular = false;
    sim.probe.turbo = false;
    let threw = "";
    try { await w.createBattle({ creator: W1, machineSlug: "pokemon_25", seatsTotal: 2, visibility: "public" }); }
    catch (e) { threw = String(e); }
    ok(/empty/i.test(threw), "empty machine -> createBattle throws (no doomed lobby)");
  }

  console.log("\nSIM 5 — a failed rip voids the battle (never a silent half-settle)");
  {
    const { w, sim } = buildWorker("void");
    const b = await w.createBattle({ creator: W1, machineSlug: "pokemon_25", seatsTotal: 2, visibility: "public" });
    await w.joinBattle({ battleId: b.id, wallet: W1, sagaId: saga("1") });
    await w.joinBattle({ battleId: b.id, wallet: W2, sagaId: saga("2") });
    sim.states.set(saga("1"), paid("awaiting_open"));
    sim.states.set(saga("2"), paid("awaiting_open"));
    await w.battleTick(); await w.battleTick();
    sim.states.set(saga("1"), { found: true, state: "refunded", status: "done" });
    await w.battleTick();
    ok((await w.battleView(b.id)).status === "void", "refunded seat mid-battle -> VOID");
    ok(sim.transfers.length === 0, "void never moves mirrors");
  }

  console.log("\nSIM 6 — creator cancel + expiry");
  {
    const { w, sim } = buildWorker("cx");
    const b = await w.createBattle({ creator: W1, machineSlug: "pokemon_25", seatsTotal: 3, visibility: "public" });
    const r = w.cancelBattle({ battleId: b.id, wallet: W1 });
    ok(r.ok === true && (await w.battleView(b.id)).status === "cancelled", "creator cancels an open lobby");
    const b2 = await w.createBattle({ creator: W1, machineSlug: "pokemon_25", seatsTotal: 3, visibility: "public" });
    const raw2 = [...w.battles.values()].find((x) => x.id === b2.id);
    raw2.expiresAt = Date.now() - 1000;
    await w.battleTick();
    ok((await w.battleView(b2.id)).status === "expired", "unfilled lobby past TTL -> expired (auto-refund path)");
  }

  console.log("\nSIM 7 — chat: wallet-claim posts, cooldown, sanitization, realtime fan-out");
  {
    const { w } = buildWorker("chat");
    const seen = [];
    w.chatListeners.add((m) => seen.push(m));
    const r1 = w.chatPost({ wallet: W1, text: "  gm   battles  " });
    ok(r1.ok === true, "connected wallet posts with no signature");
    ok(w.chatList().at(-1)?.text === "gm battles", "control chars stripped, whitespace collapsed");
    ok(seen.length === 1 && seen[0].wallet === W1.toLowerCase(), "WS listener fired instantly");
    ok(w.chatPost({ wallet: W1, text: "again" }).ok === true, "no cooldown — rapid messages allowed (product decision)");
    ok(w.chatPost({ wallet: "nope", text: "x" }).ok === false, "malformed wallet rejected");
    const rh = w.chatPost({ wallet: W2, text: "with handle", handle: "fletcher_fan" });
    ok(rh.ok === true && w.chatList().at(-1)?.handle === "fletcher_fan", "X handle stamped on the message");
  }

  console.log("\nSIM 9 — per-battle chat: players only, closes when the battle ends");
  {
    const { w, sim } = buildWorker("bchat");
    const b = await w.createBattle({ creator: W1, machineSlug: "pokemon_25", seatsTotal: 2, visibility: "public" });
    await w.joinBattle({ battleId: b.id, wallet: W1, sagaId: saga("7") });
    await w.joinBattle({ battleId: b.id, wallet: W2, sagaId: saga("8") });
    const frames = [];
    w.battleChatListeners.add((id, m) => frames.push({ id, m }));
    ok(w.battleChatPost({ battleId: b.id, wallet: W1, text: "gl hf" }).ok === true, "seated player posts");
    ok(w.battleChatPost({ battleId: b.id, wallet: W3, text: "hi" }).ok === false, "non-player CANNOT post");
    ok(w.battleChatPost({ battleId: "b_nope", wallet: W1, text: "x" }).ok === false, "unknown battle rejected");
    ok(frames.length === 1 && frames[0].id === b.id, "WS frame tagged with the battleId");
    ok(w.battleChatList(b.id).length === 1, "room readable");
    // finish the battle -> the room closes
    sim.states.set(saga("7"), paid("awaiting_open"));
    sim.states.set(saga("8"), paid("awaiting_open"));
    await w.battleTick(); await w.battleTick();
    sim.states.set(saga("7"), completedRip({ mint: "M7", name: "A", rarity: "Rare", insuredUsd: 10 }, "911"));
    await w.battleTick(); await w.battleTick();
    sim.states.set(saga("8"), completedRip({ mint: "M8", name: "B", rarity: "Rare", insuredUsd: 20 }, "912"));
    await w.battleTick(); await w.battleTick();
    ok((await w.battleView(b.id)).status === "settled", "battle settles");
    ok(/over/.test((w.battleChatPost({ battleId: b.id, wallet: W1, text: "gg" })).error ?? ""), "settled battle -> chat CLOSED");
  }

  console.log("\nSIM 8 — machine-stock caching (one probe per slug per minute)");
  {
    const { w, sim } = buildWorker("stock");
    await w.machineStock("pokemon_25");
    await w.machineStock("pokemon_25");
    await w.machineStock("pokemon_25");
    ok(sim.probe.calls.length === 1, "60s cache: 3 requests -> 1 probe");
  }

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error("SIM CRASH:", e); process.exit(1); });
