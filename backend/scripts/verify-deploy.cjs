// Post-deploy on-chain verification. Reads the LIVE state on Robinhood Chain and
// confirms the contracts exist + the wiring the deploy script applied actually took.
//   node scripts/verify-deploy.cjs
require("dotenv").config();
const { JsonRpcProvider, Contract } = require("ethers");

const RPC = process.env.ROBINHOOD_RPC;
const TREASURY = process.env.TREASURY;
const A = {
  MirrorCard: process.env.MIRROR_ADDR,
  Marketplace: process.env.MARKET_ADDR,
  Intake: process.env.INTAKE_ADDR,
  SettlementDesk: process.env.DESK_ADDR,
};
const MIRROR_ABI = [
  "function marketplace() view returns (address)",
  "function wormhole() view returns (address)",
  "function isOperator(address) view returns (bool)",
  "function isMover(address) view returns (bool)",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
];

const ok = (m) => console.log(`  \x1b[32mOK\x1b[0m  ${m}`);
const bad = (m) => console.log(`  \x1b[31m!!\x1b[0m  ${m}`);

(async () => {
  console.log("\n══════════ FLETCHER deploy verification (Robinhood mainnet) ══════════\n");
  const p = new JsonRpcProvider(RPC);
  const net = await p.getNetwork();
  console.log(`  chainId ${net.chainId} (expect 4663)\n`);
  let problems = 0;

  // 1) every contract has bytecode
  for (const [name, addr] of Object.entries(A)) {
    const code = await p.getCode(addr);
    if (code && code !== "0x") ok(`${name.padEnd(15)} live  (${code.length} bytes)  ${addr}`);
    else { bad(`${name.padEnd(15)} NO CODE at ${addr}`); problems++; }
  }

  // 2) MirrorCard wiring
  console.log("");
  const mirror = new Contract(A.MirrorCard, MIRROR_ABI, p);
  console.log(`  token: ${await mirror.name()} (${await mirror.symbol()})`);
  const checks = [
    ["marketplace == Marketplace", (await mirror.marketplace()).toLowerCase() === A.Marketplace.toLowerCase()],
    ["treasury is operator", await mirror.isOperator(TREASURY)],
    ["treasury is mover", await mirror.isMover(TREASURY)],
    ["SettlementDesk is mover", await mirror.isMover(A.SettlementDesk)],
    ["Marketplace is mover", await mirror.isMover(A.Marketplace)],
    ["wormhole NOT wired (programless)", (await mirror.wormhole()) === "0x0000000000000000000000000000000000000000"],
  ];
  for (const [label, pass] of checks) { if (pass) ok(label); else { bad(label); problems++; } }

  console.log("\n──────────────────────────────────────────────");
  console.log(problems === 0 ? "  \x1b[32mALL GREEN — contracts live + wired.\x1b[0m" : `  \x1b[31m${problems} problem(s).\x1b[0m`);
  console.log("──────────────────────────────────────────────\n");
  process.exit(problems === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
