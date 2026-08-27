// FLETCHPALS — point the collection at its metadata. Owner-only, and reversible until
// freezeMetadata() is called (which this script never calls).
//
//   PASS=0x... BASE_URI="ipfs://<cid>/" npx hardhat run scripts/set-uris-pass.cjs --network robinhood
//
// Env:
//   PASS         — the Fletchpals contract (required)
//   BASE_URI     — tokenURI root; tokenURI(id) = BASE_URI + id, NO ".json" suffix, so the pinned
//                  directory must hold extensionless files named 1..2222 (required)
//   CONTRACT_URI — collection card for marketplaces (optional; skipped when unset)
//
// After setting, it reads tokenURI(1) back off chain and, for an ipfs:// or https:// root, fetches
// it through a public gateway so you see the actual JSON a marketplace would — a base URI that
// looks right but 404s is the whole failure mode this guards against.

const { ethers } = require("hardhat");

const ABI = [
  "function owner() view returns (address)",
  "function metadataFrozen() view returns (bool)",
  "function baseURI() view returns (string)",
  "function contractURI() view returns (string)",
  "function setBaseURI(string)",
  "function setContractURI(string)",
  "function tokenURI(uint256) view returns (string)",
  "function totalSupply() view returns (uint256)",
];

const gateway = (uri) => (uri.startsWith("ipfs://") ? "https://ipfs.io/ipfs/" + uri.slice(7) : uri);

async function main() {
  const passAddr = ethers.getAddress(process.env.PASS || "");
  const baseURI = process.env.BASE_URI;
  const contractURI = process.env.CONTRACT_URI;
  if (!baseURI) throw new Error("BASE_URI not set");
  if (!baseURI.endsWith("/")) throw new Error(`BASE_URI must end with "/" — tokenURI is a plain concatenation, so "${baseURI}" would produce "${baseURI}1"`);

  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("no signer — set ROBINHOOD_PRIVATE_KEY in .env (never commit that file)");
  const pass = new ethers.Contract(passAddr, ABI, signer);

  const owner = await pass.owner();
  console.log(`\n  contract               ${passAddr}`);
  console.log(`  minted                 ${await pass.totalSupply()}`);
  console.log(`  owner                  ${owner}`);
  if (owner.toLowerCase() !== signer.address.toLowerCase()) throw new Error("the loaded key is not the owner — setBaseURI would revert");
  if (await pass.metadataFrozen()) throw new Error("metadata is FROZEN on this contract — nothing can point it anywhere now");

  console.log(`\n  baseURI      was       ${await pass.baseURI()}`);
  let rc = await (await pass.setBaseURI(baseURI)).wait();
  console.log(`               now       ${await pass.baseURI()}   tx ${rc.hash}`);

  if (contractURI) {
    console.log(`\n  contractURI  was       ${await pass.contractURI()}`);
    rc = await (await pass.setContractURI(contractURI)).wait();
    console.log(`               now       ${await pass.contractURI()}   tx ${rc.hash}`);
  }

  // ---- read it back the way a marketplace would ----
  // Right after a deploy nothing is minted yet, and ERC721.tokenURI reverts for a token that does
  // not exist. That is correct, not a failure — fall back to the URI id 1 WILL have, so the
  // gateway check below still runs on the day it matters most.
  const supply = await pass.totalSupply();
  const uri1 = supply > 0n ? await pass.tokenURI(1) : (await pass.baseURI()) + "1";
  console.log(`\n  tokenURI(1)            ${uri1}${supply > 0n ? "" : "   (computed — nothing minted yet)"}`);
  try {
    const res = await fetch(gateway(uri1));
    console.log(`  gateway                HTTP ${res.status}`);
    if (res.ok) {
      const meta = await res.json();
      console.log(`  name                   ${meta.name}`);
      console.log(`  image                  ${meta.image}`);
      // Ranged GET, not HEAD: IPFS gateways routinely 504 a HEAD on a block they have not cached
      // yet while serving the same GET fine, and a false alarm here is worse than a slow check.
      const img = await fetch(gateway(meta.image ?? ""), { headers: { Range: "bytes=0-1023" } });
      console.log(`  image reachable        HTTP ${img.status} ${img.headers.get("content-type") ?? ""}${img.ok ? "" : "   <-- the art will not render"}`);
    } else {
      console.log(`  *** tokenURI(1) does not resolve — check the pinned directory holds a file named "1" with no extension`);
    }
  } catch (e) {
    console.log(`  gateway check failed   ${String(e).slice(0, 120)}`);
  }
  console.log("");
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
