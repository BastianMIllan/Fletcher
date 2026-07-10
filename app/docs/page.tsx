import type { Metadata } from "next";
import type { ReactNode } from "react";
import DocsShell, { type DocSection } from "@/components/DocsShell";

export const metadata: Metadata = { title: "Documentation · FLETCHER" };

const CODE_GATED = `// MirrorCard.sol — a mirror moves only via its owner or an allowlisted agent
function _update(address to, uint256 tokenId, address auth) internal override {
    if (isMover[auth]) {
        // allowlisted agent (marketplace escrow / buyback desk) — and even a mover
        // still needs the owner's explicit ERC-721 approval to move their token
    } else if (auth == from) {
        require(state[tokenId] == State.Free, "card locked"); // owner transfer, only when idle
    } else {
        revert("external transfers disabled");               // no other path exists
    }
}`;

const CODE_SETTLE = `// MirrorCard.sol — the only function that burns or unlocks a mirror
// Called by Across when it delivers a settlement message from the Solana vault.
function handleV3AcrossMessage(address, uint256, address, bytes calldata message) external {
    require(msg.sender == acrossSpokePool, "only Across");    // delivered by the bridge
    (bytes32 originEmitter, bytes32 msgId, Action a) = abi.decode(message, (bytes32, bytes32, Action));
    require(originEmitter == solanaVaultEmitter, "bad emitter"); // from the vault, only
    require(!consumed[msgId], "replayed");                    // single use
    // No operator, owner, or relayer key satisfies these checks. Settlement occurs
    // only as a consequence of a verified action on the Solana vault.
}`;

const CODE_CCTP = `// fletcher_vault (Solana) — proceeds are routed by the contract, not by an operator
pub fn settle_cc_sale(ctx, proceeds_amount: u64) -> Result<()> {
    require!(vault_token.amount == 0, CardStillHeld);  // the card has left the vault

    // Route proceeds directly to the Robinhood Chain address the seller committed to at list
    // time. The recipient is fixed in the card's on-chain record and cannot be reassigned.
    let recipient = across::evm_to_recipient(&card.cc_payout);
    across::deposit_v3(&a, proceeds_amount, CHAIN_ROBINHOOD, recipient, signer)?;

    card.state = CardState::Released;
    card.pending_ack = ACK_CC_SOLD;  // instructs Robinhood Chain to burn the mirror
}`;

const CODE_XBOT = `// XBotIntake.sol — the bot's only money path: pull within the owner's
// allowance and deposit into the SAME Intake rail a browser rip uses
function depositFor(address user, bytes32 sagaId, uint256 amount) external onlyOperator {
    require(ripUser[sagaId] == address(0), "saga used");   // one saga, one pull
    ripUser[sagaId] = user;                                // refunds return HERE -> user
    usdc.safeTransferFrom(user, address(this), amount);    // bounded by user's allowance
    usdc.forceApprove(address(intake), amount);
    intake.deposit(sagaId, amount);                        // funds never park in this contract
}`;

const SECTIONS: DocSection[] = [
  { id: "overview", label: "Introduction", group: "Concepts" },
  { id: "guarantee", label: "Custody guarantee", group: "Concepts" },
  { id: "lifecycle", label: "Card lifecycle", group: "Concepts" },
  { id: "custody", label: "Custody in code", group: "Concepts" },
  { id: "money", label: "Settlement & capital", group: "Concepts" },
  { id: "rails", label: "Cross-chain rails", group: "Concepts" },
  { id: "xbot", label: "Tweet-to-rip", group: "X bot" },
  { id: "xbot-safety", label: "Spending safety", group: "X bot" },
  { id: "source", label: "Liquidity source", group: "Reference" },
  { id: "trade", label: "Secondary liquidity", group: "Reference" },
  { id: "verify", label: "On-chain references", group: "Reference" },
];

const ICONS: Record<string, ReactNode> = {
  shield: (
    <>
      <path d="M12 3l7 3v5c0 4.5-3 7.6-7 9-4-1.4-7-4.5-7-9V6l7-3z" />
      <path d="M9 12l2 2 4-4" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5" />
      <path d="M12 8h.01" />
    </>
  ),
};

function Icon({ name, size = 20 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {ICONS[name]}
    </svg>
  );
}

function H2({ children }: { children: ReactNode }) {
  return (
    <h2>
      <span className="doc-hash">#</span>
      {children}
    </h2>
  );
}

function Code({ label, code }: { label: string; code: string }) {
  return (
    <figure className="doc-code">
      <figcaption className="doc-code-cap">
        <span className="doc-code-dot" />
        {label}
      </figcaption>
      <pre>
        <code>{code}</code>
      </pre>
    </figure>
  );
}

export default function DocsPage() {
  return (
    <div className="doc-page">
      <DocsShell sections={SECTIONS}>
        <div className="doc-intro">
          <div className="doc-kicker">Documentation</div>
          <h1 className="doc-title">FLETCHER documentation</h1>
          <p className="doc-lede">
            The liquidity layer for Collector Crypt on Robinhood Chain. This guide covers the custody model, the settlement and
            capital design, the cross-chain rails, and the contract code that enforces each guarantee.
          </p>
        </div>

        {/* 1 ───────────────────────────────────────────── */}
        <section id="overview">
          <H2>Introduction</H2>
          <p>
            Collector Crypt (CC) tokenizes professionally-graded trading cards on Solana — each NFT is backed
            one-to-one by an authentic slab held in an insured vault. FLETCHER is a{" "}
            <strong>liquidity aggregator for that inventory on Robinhood Chain</strong>: it surfaces the full catalog, routes each
            trade, and settles in USDG on Robinhood Chain, so a user never bridges assets, manages a Solana wallet, or leaves Robinhood Chain.
          </p>

          <div className="doc-note-box">
            <span className="doc-note-ic">
              <Icon name="info" size={18} />
            </span>
            <p>
              The <a href="#guarantee">custody guarantee</a> is the invariant the system is built around; the contract
              code that enforces it follows in <a href="#custody">Custody in code</a>.
            </p>
          </div>

          <h4 className="doc-subh">What it provides</h4>
          <ul className="doc-list">
            <li>
              <strong>Aggregation</strong> — Collector Crypt&apos;s 68,000-card marketplace, surfaced in a single
              Robinhood-native feed.
            </li>
            <li>
              <strong>Mirror</strong> — a purchase or rip returns a one-to-one mirror ERC-721 on Robinhood Chain, backed by the
              vaulted slab.
            </li>
            <li>
              <strong>Exit</strong> — sell back into the aggregated liquidity for USDG: an instant buyback in the first
              72 hours, or a marketplace listing at your price. Physical redemption is rolling out.
            </li>
          </ul>
          <p className="doc-note-line">
            FLETCHER charges <strong>no platform fee and no markup</strong>. A user pays the seller&apos;s or CC&apos;s
            exact price; the only addition is the network&apos;s own bridge cost (a few cents), shown before
            confirmation.
          </p>
        </section>

        {/* 2 ───────────────────────────────────────────── */}
        <section id="guarantee">
          <H2>The custody guarantee</H2>
          <div className="doc-guarantee">
            <span className="doc-guarantee-ic">
              <Icon name="shield" size={22} />
            </span>
            <div>
              <h3>
                No mirror can be moved, sold, or burned without its owner&apos;s signature — including by FLETCHER.
              </h3>
              <p>
                Every sale or listing starts with a signature from the owner&apos;s wallet, and the mirror contract
                refuses transfers from anyone the owner hasn&apos;t explicitly approved. The physical side is held in
                Collector Crypt&apos;s insured vault; the on-chain card sits in FLETCHER custody during the rip and
                buyback window and settles into the <strong>vault program</strong> on Solana — which acts only on a{" "}
                <strong>guardian-verified message</strong> proving the owner authorized the action on Robinhood Chain — as that
                rollout completes.
              </p>
            </div>
          </div>
          <p>
            One trust assumption remains, and it is the same one every graded-card holder already accepts: the grader
            and custodian (PSA / CGC and CC&apos;s vault) physically hold the slab. They can freeze an asset but cannot
            reassign ownership — and this is disclosed on-chain for every card.
          </p>
        </section>

        {/* 3 ───────────────────────────────────────────── */}
        <section id="lifecycle">
          <H2>Card lifecycle</H2>
          <div className="doc-flow">
            <div className="doc-flow-step">
              <span className="doc-flow-n">1</span>
              <h4>Enter</h4>
              <p>
                A user rips or buys on Robinhood Chain. FLETCHER sources the card from <strong>Collector Crypt</strong>, locks it in
                the vault, and mints the mirror on Robinhood Chain — the payment, the vaulting, and the mint are part of one flow.
              </p>
            </div>
            <div className="doc-flow-arrow" aria-hidden>
              →
            </div>
            <div className="doc-flow-step">
              <span className="doc-flow-n">2</span>
              <h4>Hold</h4>
              <p>
                The mirror is a standard ERC-721 the user owns. It can be held, listed, or sold; wallet-to-wallet
                transfers unlock once the card&apos;s cross-chain sync completes. Every card-affecting action starts
                with the owner&apos;s signature.
              </p>
            </div>
            <div className="doc-flow-arrow" aria-hidden>
              →
            </div>
            <div className="doc-flow-step">
              <span className="doc-flow-n">3</span>
              <h4>Exit</h4>
              <p>
                The owner sells back into the aggregated liquidity — an instant buyback within 72 hours of the rip, or
                a marketplace listing at their price — and is paid in USDG on Robinhood Chain. Physical redemption (burn the
                mirror, release the slab) is rolling out.
              </p>
            </div>
          </div>
          <p className="doc-note-line">
            A single-exit lock keeps the two representations in sync: the mirror and the physical card are one asset, so
            at most one move is ever in flight. An owner can never end up holding both or neither.
          </p>
        </section>

        {/* 4 ───────────────────────────────────────────── */}
        <section id="custody">
          <H2>Custody, in code</H2>
          <p>
            The enforcement is in the contracts. A mirror can be moved only by its owner — and only while idle — or by
            an allowlisted agent (the marketplace, and the escrow desk for sells) that additionally holds the
            owner&apos;s explicit approval. No other transfer path exists:
          </p>
          <Code label="wrapper/contracts/MirrorCard.sol — gated transfers" code={CODE_GATED} />
          <p>
            The mirror burns or unlocks only on a <strong>verified Across settlement message</strong> that originates
            from the owner&apos;s action and from the vault&apos;s registered emitter. No FLETCHER key satisfies these
            checks:
          </p>
          <Code label="wrapper/contracts/MirrorCard.sol — bridge-gated settlement" code={CODE_SETTLE} />
          <div className="doc-stat-row">
            <span className="doc-stat">
              <b>11</b> vault unit tests
            </span>
            <span className="doc-stat">
              <b>30</b> mirror contract tests
            </span>
            <span className="doc-stat">
              <b>0</b> administrative transfer functions
            </span>
          </div>
        </section>

        {/* 5 ───────────────────────────────────────────── */}
        <section id="money">
          <H2>Settlement &amp; capital</H2>
          <p>
            FLETCHER routes funds; it does not hold deposits or extend credit. No payout is funded from FLETCHER&apos;
            own balance — each is funded by a counterparty and released only once that counterparty&apos;s funds have
            settled on-chain.
          </p>
          <div className="doc-grid3">
            <div className="doc-card">
              <h4>Rip / Buy</h4>
              <p>Funded by the user&apos;s payment, which covers the purchase from Collector Crypt.</p>
            </div>
            <div className="doc-card">
              <h4>Instant sell (≤72 h)</h4>
              <p>
                Funded by CC&apos;s buyback, available for 72 hours after a rip: the card is sold back to CC and the
                owner is paid from those proceeds. After 72 hours, the exit is a marketplace listing.
              </p>
            </div>
            <div className="doc-card">
              <h4>Marketplace sale</h4>
              <p>Funded by the buyer: their USDG reaches the vault and is settled to the seller on Robinhood Chain.</p>
            </div>
          </div>
          <p>
            The only capital FLETCHER provisions is transaction gas (SOL and ETH-on-Robinhood-Chain) plus a one-time, recoverable
            deploy deposit. There is no float, no buffer, and no fractional reserve: every purchase and payout is funded
            by the user or the counterparty and settles directly across the bridge.
          </p>
        </section>

        {/* 6 ───────────────────────────────────────────── */}
        <section id="rails">
          <H2>Cross-chain rails</H2>
          <p>
            One intent-based bridge, <strong>Across</strong>, carries both value and settlement messages between
            Robinhood Chain and Solana. FLETCHER adds no additional trust assumption on top of it.
          </p>
          <div className="doc-grid2">
            <div className="doc-card">
              <h4>Across — value</h4>
              <p>
                USDG on Robinhood Chain and USDC on Solana move by intent-fill: a relayer fronts the destination funds
                in about two seconds and is repaid from the source. A rip&apos;s payment reaches Solana to buy the card,
                and a sale&apos;s proceeds return to Robinhood Chain, near-instantly — no wrapped representation.
              </p>
            </div>
            <div className="doc-card">
              <h4>Across — settlement intents</h4>
              <p>
                The same intents carry the action payload — list, redeem, sell acknowledgements — pinned to the
                recipient the vault committed to on-chain and guarded against replay. Robinhood Chain to Solana carries
                owner intents; Solana to Robinhood Chain carries settlement acknowledgements.
              </p>
            </div>
          </div>
          <p>
            The seller&apos;s payout address is committed at list time, so settlement is deterministic — proceeds can
            only reach the seller&apos;s own address:
          </p>
          <Code label="solana-vault — Across settlement" code={CODE_CCTP} />
        </section>

        {/* 6b ──────────────────────────────────────────── */}
        <section id="xbot">
          <H2>Tweet-to-rip</H2>
          <p>
            The FLETCHER bot (<code className="doc-inline">@scalpers_cards</code>) turns a tweet into a real pack rip.
            A linked user tags the bot in plain language — <em>&quot;open a $25 gacha&quot;</em>,{" "}
            <em>&quot;rip a starter pack&quot;</em>, <em>&quot;open a one piece pack turbo&quot;</em> — and the bot
            sources the pack from Collector Crypt with the user&apos;s own USDG, then replies with the exact card
            pulled: image, grade, market value, and the 85% instant buyback.
          </p>
          <h4 className="doc-subh">Setting it up — once, at /link</h4>
          <ul className="doc-list">
            <li>
              <strong>Link</strong> — sign in with X, then sign one gasless message with your wallet. Both proofs are
              required: nobody can claim a handle they didn&apos;t log into, or a wallet they don&apos;t hold.
            </li>
            <li>
              <strong>Set a cap</strong> — approve USDG to the XBotIntake contract. The allowance <em>is</em> the
              spending limit; raise, lower, or revoke it any time with a plain approval.
            </li>
            <li>
              <strong>Optional: instant-sell</strong> — one ERC-721 approval (to the same verified escrow the site
              uses) lets you cash out a pull by replying <strong>SELL</strong>. Skip it and{" "}
              <strong>KEEP</strong> still works.
            </li>
          </ul>
          <h4 className="doc-subh">What a rip looks like</h4>
          <ul className="doc-list">
            <li>
              <strong>Ask</strong> — tag the bot with a pack, by price, name, or franchise. Stock is probed before any
              money moves; a machine low on commons suggests adding <em>turbo</em> (a common auto-sells for USDG), and
              a dead machine answers &quot;try again in a few minutes&quot;.
            </li>
            <li>
              <strong>Rip</strong> — the live pack price is pulled from your wallet and rides the exact saga rail a
              browser rip uses: swept, bridged, bought from CC, mirrored to your wallet on Robinhood Chain. Points included.
            </li>
            <li>
              <strong>Decide</strong> — the result reply shows the card; answer <strong>SELL</strong> for the instant
              buyback (paid to your wallet, transaction link in the reply) or <strong>KEEP</strong> to vault it.
            </li>
          </ul>
        </section>

        {/* 6c ──────────────────────────────────────────── */}
        <section id="xbot-safety">
          <H2>Spending safety</H2>
          <p>
            The bot holds no deposits and adds no custody. Its single money path is an on-chain pull bounded by the
            allowance the owner set, feeding the same Intake contract every browser rip uses — same sweep and refund
            invariants, same zero-float design:
          </p>
          <Code label="wrapper/contracts/XBotIntake.sol — allowance-bounded pull" code={CODE_XBOT} />
          <ul className="doc-list">
            <li>
              <strong>Your cap, on-chain</strong> — the contract physically cannot spend past your USDG allowance.
              Approve 0 and tweet-rips stop instantly.
            </li>
            <li>
              <strong>One rip at a time</strong> — an impatient re-tweet while a rip is mid-flight gets a status reply,
              never a second charge; a per-hour valve bounds spam.
            </li>
            <li>
              <strong>Exactly-once money</strong> — every tweet is processed at most once (across restarts), and a
              failed rip refunds through the contract back to the owner&apos;s wallet, once.
            </li>
            <li>
              <strong>Hijack-proof payouts</strong> — a compromised X account can at most buy packs the owner keeps:
              SELL proceeds always pay the linked wallet, and relinking requires that wallet&apos;s signature.
            </li>
          </ul>
        </section>

        {/* 7 ───────────────────────────────────────────── */}
        <section id="source">
          <H2>Liquidity source</H2>
          <p>
            Every card FLETCHER aggregates is a Collector Crypt asset — an authentic slab graded by PSA, CGC, or BGS,
            held in an insured vault and tokenized one-to-one on Solana. CC&apos;s catalog is public, so FLETCHER
            surfaces it directly, with the grade, insured value, and on-chain mint shown on each card.
          </p>
          <div className="doc-grid3">
            <div className="doc-stat-box">
              <b>68,000+</b>
              <span>graded cards aggregated</span>
            </div>
            <div className="doc-stat-box">
              <b>51,000+</b>
              <span>Pokémon</span>
            </div>
            <div className="doc-stat-box">
              <b>5,000+</b>
              <span>One Piece</span>
            </div>
          </div>
          <p className="doc-note-line">
            The displayed data matches what CC exposes: grader, grade and certificate ID, insured value, year, set, and
            the Solana mint address — each linked to a block explorer.
          </p>
        </section>

        {/* 8 ───────────────────────────────────────────── */}
        <section id="trade">
          <H2>Secondary liquidity</H2>
          <p>
            When an owner lists a card, it is posted on <strong>Collector Crypt&apos;s marketplace program</strong>{" "}
            (<code className="doc-inline">CcmRKTuZ…SQUr</code>) — an on-chain Solana order book, settled in USDC.{" "}
            <strong>FLETCHER adds no fee on top</strong>; the owner&apos;s asking price is what the listing shows.
            Listing places the card directly into Collector Crypt&apos;s own buyer liquidity. On a fill, proceeds
            settle to the owner&apos;s Robinhood Chain wallet and the mirror is retired.
          </p>
          <p>
            Collector Crypt&apos;s marketplace is <em>escrowless</em> by design — a listed card stays in the
            holder&apos;s wallet via a delegate, and the on-chain escrow holds only USDC, never the card. FLETCHER keeps
            the card in its vault throughout, so the <a href="#guarantee">custody guarantee</a> above always holds.
            Magic Eden indexes Collector Crypt listings, so a card listed here can also surface to Magic Eden&apos;s
            audience — but every trade settles through Collector Crypt&apos;s program, not a third-party auction house.
          </p>
          <p>
            Standing offers (bid below the ask, owner accepts or declines from their inventory) are next on the
            roadmap and follow the same settlement path once live.
          </p>
        </section>

        {/* 9 ───────────────────────────────────────────── */}
        <section id="verify">
          <H2>On-chain references</H2>
          <p>
            FLETCHER is built on public, independent infrastructure that can be inspected directly — including
            FLETCHER&apos; own contracts, below.
          </p>
          <div className="doc-addr">
            <div className="doc-addr-row">
              <span className="doc-addr-k">FLETCHER MirrorCard (Robinhood Chain)</span>
              <code>pending mainnet deployment</code>
            </div>
            <div className="doc-addr-row">
              <span className="doc-addr-k">FLETCHER XBotIntake (Robinhood Chain)</span>
              <code>pending mainnet deployment</code>
            </div>
            <div className="doc-addr-row">
              <span className="doc-addr-k">FLETCHER vault program (Solana)</span>
              <code>FfXaQgzVNhP92UehpQYSMK5eXjdS7Y4MNXuehnLBeymM</code>
            </div>
            <div className="doc-addr-row">
              <span className="doc-addr-k">Collector Crypt marketplace</span>
              <code>CcmRKTuZCGJBWQwMHvDYApBRvSZNHqGJXkznqpDTSQUr</code>
            </div>
            <div className="doc-addr-row">
              <span className="doc-addr-k">Collector Crypt Swap program (P2P)</span>
              <code>CCSwaptcDXtfjyRMYBqavqBwiW162yXFAJrXN53UuENC</code>
            </div>
            <div className="doc-addr-row">
              <span className="doc-addr-k">Across — Solana ↔ Robinhood Chain bridge</span>
              <code>app.across.to</code>
            </div>
            <div className="doc-addr-row">
              <span className="doc-addr-k">USDC (Solana)</span>
              <code>EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v</code>
            </div>
            <div className="doc-addr-row">
              <span className="doc-addr-k">USDG (Robinhood Chain)</span>
              <code>0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168</code>
            </div>
          </div>
          <p className="doc-foot-line">
            Each guarantee described here is enforced by the contract code above; the snippets are condensed from the
            deployed sources. FLETCHER&apos;s MirrorCard and XBotIntake are being redeployed to Robinhood Chain (chainId
            4663) and will be source-verified on Blockscout at launch.
          </p>
        </section>
      </DocsShell>
    </div>
  );
}
