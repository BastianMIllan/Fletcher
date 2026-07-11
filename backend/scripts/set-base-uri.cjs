// Point MirrorCard.tokenURI at the live metadata endpoint, so explorers/wallets render the
// REAL card behind each mirror (name + art) instead of a blank NFT.
//   BASE_URI=https://scalpers-worker.onrender.com/meta/ node scripts/set-base-uri.cjs
try { require("dotenv").config(); } catch {}
const { JsonRpcProvider, Wallet, Contract } = require("ethers");

(async () => {
  const uri = process.env.NEW_BASE_URI || "https://scalpers-worker.onrender.com/meta/";
  const provider = new JsonRpcProvider(process.env.ROBINHOOD_RPC);
  const signer = new Wallet(process.env.ROBINHOOD_PRIVATE_KEY, provider);
  const mc = new Contract(
    process.env.MIRROR_ADDR,
    ["function setBaseURI(string baseURI_)", "function tokenURI(uint256) view returns (string)"],
    signer
  );
  console.log(`setBaseURI(${uri}) on MirrorCard ${process.env.MIRROR_ADDR} ...`);
  const tx = await mc.setBaseURI(uri);
  const r = await tx.wait();
  console.log("done ✓ tx:", r.hash);
  console.log("tokenURI(1) now:", await mc.tokenURI(1));
})().catch((e) => { console.error("failed:", (e.message || String(e)).slice(0, 300)); process.exit(1); });
