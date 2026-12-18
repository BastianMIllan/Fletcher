// Runnable end-to-end demo with mock money:
//   npm run demo
// Shows the INSTANT RIP (Base deposit -> pull from Solana float -> mint mirror)
// and INSTANT SELL (lock mirror -> pay from Base float). No bridge on the path.

import { buildRipEngine, buildSellEngine, mockDeps } from "./wire";
import { fmtUsdc, usdc, userPriceUsdc } from "./domain/money";

const USER = "0xUSER00000000000000000000000000000000abcd" as const;

async function main(): Promise<void> {
  const log = (l: string) => console.log("   " + l);

  console.log("\n=== RIP — One Piece pack ($250, no markup), instant ===");
  const rip = buildRipEngine(mockDeps(), { onAudit: log });
  const ri = await rip.start({
    id: "rip-demo-1",
    user: { base: USER },
    machineSlug: "onepiece_250",
    pricePaidUsdc: userPriceUsdc(250),
    gachaCostUsdc: usdc(250),
    vaultRecipient: "Vau1tSo1ana000000000000000000000000000000000",
  });
  console.log(`-> ${ri.status.toUpperCase()} @ ${ri.state}`);
  console.log(`   pulled: ${ri.ctx.card?.name}  (insured $${ri.ctx.card?.insuredUsd})`);
  console.log(`   mirror: #${ri.ctx.mirror?.tokenId} minted to user on Base`);
  console.log(`   (user paid once on Base; pull fronted from Solana float — no bridge wait)`);

  console.log("\n=== SELL — instant buyback via Collector Crypt (no float) ===");
  const sell = buildSellEngine(mockDeps(), { onAudit: log });
  const si = await sell.start({
    id: "sell-demo-1",
    user: { base: USER },
    mirrorTokenId: ri.ctx.mirror?.tokenId ?? 1001n,
    cardMint: ri.ctx.card?.mint ?? "So1aMintOPLuffyMangaRareXXXXXXXXXXXXXXXXXXXX",
    quoteUsdc: usdc(272),
  });
  console.log(`-> ${si.status.toUpperCase()} @ ${si.state}`);
  console.log(`   CC bought the card back: ${si.ctx.proceeds ? fmtUsdc(si.ctx.proceeds.grossUsdc) : "—"} proceeds`);
  console.log(`   paid user: ${fmtUsdc(si.ctx.quoteUsdc)} on Base from CC's proceeds (${si.ctx.payout?.txHash?.slice(0, 14)}…)`);
  console.log(`   (no float — the payout is funded by CC's buyback, bridged in the backend)`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
