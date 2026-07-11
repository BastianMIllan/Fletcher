// Allowlist the treasury as a MirrorCard mover — required for the instant-sell escrow
// (transferFrom user -> treasury). Without this, escrow reverts for ANY real third-party
// owner (it only ever no-op'd in tests because owner == treasury).
//   node scripts/set-mover.cjs            (mover = the treasury/signer itself)
//   MOVER=0x... node scripts/set-mover.cjs
try { require("dotenv").config(); } catch {}
const { JsonRpcProvider, Wallet, Contract } = require("ethers");

(async () => {
  const provider = new JsonRpcProvider(process.env.ROBINHOOD_RPC);
  const signer = new Wallet(process.env.ROBINHOOD_PRIVATE_KEY, provider);
  const mover = process.env.MOVER || signer.address;
  const mc = new Contract(
    process.env.MIRROR_ADDR,
    ["function setMover(address m, bool allowed)", "function isMover(address) view returns (bool)"],
    signer
  );
  if (await mc.isMover(mover)) {
    console.log(`already a mover ✓ (${mover})`);
    return;
  }
  console.log(`setMover(${mover}, true) on MirrorCard ${process.env.MIRROR_ADDR} ...`);
  const tx = await mc.setMover(mover, true);
  const r = await tx.wait();
  console.log("done ✓ tx:", r.hash);
  console.log("isMover now:", await mc.isMover(mover));
})().catch((e) => { console.error("failed:", (e.message || String(e)).slice(0, 300)); process.exit(1); });
