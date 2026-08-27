// FLETCHPALS — wind down a test instance: pull the money OUT of the contract and the NFTs OUT
// of the wallet that minted them, into one destination. Run this before swapping .env over to
// the launch key, so nothing of value is left behind on a wallet you are about to abandon.
//
//   TO=0x... PASS=0x... npx hardhat run scripts/rescue-pass.cjs --network robinhood
//
// Env:
//   PASS          — the Fletchpals contract (required)
//   TO            — where everything goes: your real wallet (required)
//   SWEEP_WALLET  — 1 to ALSO forward the signer's leftover ETH after the transfers, keeping a
//                   small buffer. Off by default: it empties the wallet you are standing on.
//   DRY_RUN       — 1 to print the plan and send nothing.
//
// Three moves, in this order:
//   1. contract ETH        -> TO   (withdrawETH, owner only)
//   2. contract $FLETCHER   -> TO   (withdrawERC20, owner only)
//   3. every Pal the signer holds -> TO   (safeTransferFrom, one tx per token)
//
// Money first, on purpose: it is one transaction per asset and the largest value at risk, so a
// failure halfway through the NFT loop never leaves funds behind.

const { ethers, network } = require("hardhat");

const FLETCHER = "0x5f18b02B8320Ef1C5B7d7a5A8BAd482a767f4716";
const EXPLORER = "https://robinhoodchain.blockscout.com";
const GAS_BUFFER = ethers.parseEther("0.002"); // left behind when SWEEP_WALLET=1

const PASS_ABI = [
  "function owner() view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function withdrawETH(address to)",
  "function withdrawERC20(address token, address to)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
];
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function symbol() view returns (string)"];

const eth = (v) => ethers.formatEther(v);
const tok = (v) => Number(ethers.formatEther(v)).toLocaleString("en-US");

async function main() {
  const passAddr = ethers.getAddress(process.env.PASS || "");
  // getAddress rejects a bad mixed-case checksum, which is the cheap guard against a mistyped
  // destination. Everything below is irreversible once sent.
  const to = ethers.getAddress(process.env.TO || "");
  const dry = process.env.DRY_RUN === "1";
  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("no signer — set ROBINHOOD_PRIVATE_KEY in .env (never commit that file)");
  // TO === signer is legitimate: the contract still has to be emptied into it, and the Pals
  // are simply already home. Only the NFT loop becomes a no-op, which the id scan handles.
  const toSelf = to.toLowerCase() === signer.address.toLowerCase();
  if (to === ethers.ZeroAddress) throw new Error("TO is the zero address");

  const pass = new ethers.Contract(passAddr, PASS_ABI, signer);
  const fletcher = new ethers.Contract(FLETCHER, ERC20, ethers.provider);

  const owner = await pass.owner();
  const supply = Number(await pass.totalSupply());
  const ethIn = await ethers.provider.getBalance(passAddr);
  const tokIn = await fletcher.balanceOf(passAddr);
  const held = Number(await pass.balanceOf(signer.address));
  const isOwner = owner.toLowerCase() === signer.address.toLowerCase();

  console.log(`\n  network                ${network.name}`);
  console.log(`  contract               ${passAddr}`);
  console.log(`  signer                 ${signer.address}`);
  console.log(`  destination            ${to}`);
  console.log(`  contract owner         ${owner}${isOwner ? "  (that is the signer)" : "  *** NOT the signer ***"}`);
  console.log(`\n  minted so far          ${supply}`);
  console.log(`  contract holds         ${eth(ethIn)} ETH + ${tok(tokIn)} $FLETCHER`);
  console.log(`  signer holds           ${held} Pal${held === 1 ? "" : "s"}`);

  // ---- find the signer's token ids -------------------------------------------------------
  // Fletchpals is not ERC721Enumerable, so there is no tokenOfOwnerByIndex to lean on. Ids are
  // sequential 1..totalSupply, so a bounded ownerOf scan is exact — no indexer, no log replay,
  // nothing that can lag. Chunked so a full 2,222 collection is a few dozen batched calls.
  const ids = [];
  for (let i = 1; i <= supply; i += 40) {
    const batch = [];
    for (let id = i; id < i + 40 && id <= supply; id++) batch.push(id);
    const owners = await Promise.all(batch.map((id) => pass.ownerOf(id).catch(() => ethers.ZeroAddress)));
    batch.forEach((id, k) => {
      // Skip when the destination is the signer: the token is already where it is going.
      if (!toSelf && owners[k].toLowerCase() === signer.address.toLowerCase()) ids.push(id);
    });
  }
  if (!toSelf && ids.length !== held) {
    console.log(`\n  *** scan found ${ids.length} ids but balanceOf says ${held} — refusing to guess ***`);
    throw new Error("ownership scan disagrees with balanceOf; re-run when the RPC is healthy");
  }
  console.log(`  ids to move            ${toSelf ? `(none - destination already holds all ${held})` : ids.length ? ids.join(", ") : "(none)"}`);

  if (dry) {
    console.log("\n  DRY_RUN=1 — nothing sent.\n");
    return;
  }
  if (ethIn === 0n && tokIn === 0n && ids.length === 0) {
    console.log("\n  nothing to rescue — already empty.\n");
    return;
  }

  // ---- 1 + 2: the money ------------------------------------------------------------------
  console.log("");
  if (ethIn > 0n || tokIn > 0n) {
    if (!isOwner) throw new Error("the contract holds funds but the signer is not the owner — withdrawals would revert");
    if (ethIn > 0n) {
      const rc = await (await pass.withdrawETH(to)).wait();
      console.log(`  ETH        ${eth(ethIn).padEnd(12)} -> ${to}   tx ${rc.hash}`);
    }
    if (tokIn > 0n) {
      const rc = await (await pass.withdrawERC20(FLETCHER, to)).wait();
      console.log(`  $FLETCHER  ${tok(tokIn).padEnd(12)} -> ${to}   tx ${rc.hash}`);
    }
  }

  // ---- 3: the NFTs -----------------------------------------------------------------------
  // safeTransferFrom, not transferFrom: if TO turns out to be a contract that cannot receive
  // ERC-721s, this reverts and the Pal stays put. transferFrom would send it anyway and it
  // would be stuck there forever. A revert is recoverable; a stuck NFT is not.
  for (const id of ids) {
    const rc = await (await pass["safeTransferFrom(address,address,uint256)"](signer.address, to, id)).wait();
    console.log(`  Pal #${String(id).padEnd(6)}            -> ${to}   tx ${rc.hash}`);
  }

  // ---- optional: the signer's own leftover ETH --------------------------------------------
  if (process.env.SWEEP_WALLET === "1") {
    const bal = await ethers.provider.getBalance(signer.address);
    const fee = (await ethers.provider.getFeeData()).gasPrice ?? 0n;
    const cost = 21000n * fee;
    const send = bal - cost - GAS_BUFFER;
    if (send > 0n) {
      const rc = await (await signer.sendTransaction({ to, value: send })).wait();
      console.log(`  wallet ETH ${eth(send).padEnd(12)} -> ${to}   tx ${rc.hash}`);
    } else {
      console.log(`  wallet ETH  nothing left worth sending after gas`);
    }
  }

  // ---- verify, do not assume -------------------------------------------------------------
  const leftEth = await ethers.provider.getBalance(passAddr);
  const leftTok = await fletcher.balanceOf(passAddr);
  const leftPals = Number(await pass.balanceOf(signer.address));
  const gotPals = Number(await pass.balanceOf(to));
  console.log(`\n  contract now           ${eth(leftEth)} ETH + ${tok(leftTok)} $FLETCHER`);
  console.log(`  signer now holds       ${leftPals} Pal(s)`);
  console.log(`  destination holds      ${gotPals} Pal(s)`);
  console.log(`  ${EXPLORER}/address/${to}`);

  const bad = [];
  if (leftEth !== 0n) bad.push(`contract still holds ${eth(leftEth)} ETH`);
  if (leftTok !== 0n) bad.push(`contract still holds ${tok(leftTok)} $FLETCHER`);
  if (!toSelf && leftPals !== 0) bad.push(`signer still holds ${leftPals} Pal(s)`);
  console.log("");
  if (bad.length) {
    console.error("RESCUE INCOMPLETE:");
    for (const b of bad) console.error("  - " + b);
    process.exit(1);
  }
  console.log("RESCUE COMPLETE — contract emptied, Pals moved.\n");
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
