import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Terms of Service · SCALPERS",
  description: "The rules of using SCALPERS — the gacha, the marketplace, and the X bot.",
};

// Legal pages share one quiet layout: narrow column, plain sections, no decoration.
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ marginBottom: 28 }}>
      <h2 style={{ fontSize: 17, fontWeight: 800, color: "#fff", margin: "0 0 10px" }}>{title}</h2>
      {children}
    </section>
  );
}

const p: React.CSSProperties = { fontSize: 13.5, lineHeight: 1.7, margin: "0 0 10px" };
const li: React.CSSProperties = { fontSize: 13.5, lineHeight: 1.7, marginBottom: 8 };

export default function TermsPage() {
  return (
    <div style={{ maxWidth: 760, margin: "0 auto", padding: "40px 20px 70px" }}>
      <span
        style={{
          fontSize: 10,
          fontWeight: 800,
          letterSpacing: 1.4,
          textTransform: "uppercase",
          color: "var(--sc-red, #ee1c2e)",
          border: "1px solid rgba(238,28,46,0.38)",
          borderRadius: 999,
          padding: "3px 10px",
        }}
      >
        Legal
      </span>
      <h1 style={{ fontSize: 30, fontWeight: 800, color: "#fff", margin: "14px 0 6px" }}>Terms of Service</h1>
      <p className="dim" style={{ ...p, marginBottom: 30 }}>
        Effective June 11, 2026 · SCALPERS (scalpers.cards)
      </p>

      <Section title="Agreement and eligibility">
        <p className="dim" style={p}>
          Using SCALPERS — the site, the gacha, the marketplace, or the @scalpers_cards X bot — means you accept these
          terms. You must be at least 18 years old and legally permitted to use the service where you live. If your
          local law restricts products like this, do not use it.
        </p>
      </Section>

      <Section title="What SCALPERS is">
        <p className="dim" style={p}>
          SCALPERS is a non-custodial liquidity layer for Collector Crypt on Base. Packs are Collector Crypt gacha
          machines; cards are authentic graded slabs held in Collector Crypt&apos;s insured vault and tokenized
          one-to-one. SCALPERS routes your orders and mints a mirror NFT on Base — it charges no platform fee and no
          markup: you pay Collector Crypt&apos;s exact live price plus the network&apos;s own bridge cost (a few
          cents). The custody model, settlement design, and the contracts enforcing them are documented on the{" "}
          <a href="/docs" style={{ color: "var(--sc-red, #ee1c2e)" }}>Docs page</a>.
        </p>
      </Section>

      <Section title="Randomness and value">
        <p className="dim" style={p}>
          Gacha packs are randomized: which card you pull is determined by Collector Crypt&apos;s machines, not by
          SCALPERS, and the posted odds are Collector Crypt&apos;s. Insured values are the custodian&apos;s estimates,
          not a promise of resale price — collectible prices move, and a pull can be worth less than the pack cost.
          Open packs for the cards and the fun, with money you can afford to spend. Nothing here is financial advice.
        </p>
      </Section>

      <Section title="The X bot">
        <ul style={{ paddingLeft: 18, margin: 0 }}>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>A tweet is an instruction.</strong> Once you link your X account and set
            a USDC allowance, a tweet asking the bot for a pack authorizes it to pull that pack&apos;s live price from
            your wallet and execute the rip. Replying SELL to a result authorizes the instant buyback at the live
            quote, paid to your linked wallet.
          </li>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>Your allowance is your limit.</strong> The bot&apos;s contract cannot
            spend past the allowance you set, and you can change or revoke it at any time on the /link page. Choose a
            cap you are comfortable with.
          </li>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>Secure your X account.</strong> Anyone who controls your linked X account
            can request rips with your allowance (proceeds and cards always go to your own wallet, never theirs). Use
            strong authentication on X, and unlink or revoke if you lose control of the account.
          </li>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>Best-effort delivery.</strong> The bot depends on X&apos;s platform;
            replies can be delayed or occasionally fail to post even when your rip succeeds. Your cards and funds are
            never affected by a missing tweet — your inventory on the site is the source of truth.
          </li>
        </ul>
      </Section>

      <Section title="Instant buyback and listings">
        <p className="dim" style={p}>
          Collector Crypt&apos;s instant buyback (85% of insured value) is available for 72 hours after a rip; after
          that, the exit is a marketplace listing at your price. Buyback quotes are live and can change between the
          offer shown and your confirmation — the amount paid is always the quote at execution time.
        </p>
      </Section>

      <Section title="Points">
        <p className="dim" style={p}>
          SCALPERS POINTS are a loyalty score with no cash value — they cannot be bought, sold, or transferred, and
          they are not a deposit, security, or investment. Botted, exploitative, or self-dealing activity can be
          disqualified from the leaderboard, and the points rules may change before any snapshot.
        </p>
      </Section>

      <Section title="Acceptable use">
        <p className="dim" style={p}>
          Do not use SCALPERS to break the law, launder funds, evade sanctions, exploit bugs, or interfere with the
          service or other users. We may decline service, rate-limit, or disqualify accounts that abuse the platform —
          this never touches assets you already hold in your own wallet.
        </p>
      </Section>

      <Section title="Disclaimers">
        <p className="dim" style={p}>
          The service is provided as-is, without warranties. SCALPERS depends on third parties it does not control —
          Collector Crypt&apos;s machines, marketplace and vault, the X platform, Circle&apos;s CCTP, Wormhole, and
          public blockchain networks — and an outage or change on their side can delay or interrupt features. To the
          maximum extent permitted by law, SCALPERS&apos; liability is limited to the amount you paid for the
          transaction giving rise to the claim. Blockchain transactions are irreversible; review every order before
          you sign it.
        </p>
      </Section>

      <Section title="Company and governing law">
        <p className="dim" style={p}>
          SCALPERS is operated by Scalpers Cards LLC, a limited liability company organized in the State of Wyoming,
          United States (entity ID 2026-002004441, formed June 12, 2026, and in good standing). Official notices may be
          served on its registered agent, Northwest Registered Agent Service Inc, 30 N Gould St, Ste N, Sheridan, WY
          82801, or sent to{" "}
          <a href="mailto:team@scalpers.cards" style={{ color: "var(--sc-red, #ee1c2e)" }}>team@scalpers.cards</a>. These
          Terms are governed by the laws of the State of Wyoming, without regard to its conflict-of-laws principles. The
          company&apos;s formation and status can be verified on the{" "}
          <a
            href="https://wyobiz.wyo.gov/business/FilingDetails.aspx?eFNum=053169221185076051038216217044162215214181084177"
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: "var(--sc-red, #ee1c2e)" }}
          >
            Wyoming Secretary of State&apos;s records
          </a>
          .
        </p>
      </Section>

      <Section title="Changes and contact">
        <p className="dim" style={p}>
          We may update these terms; material changes move the effective date above, and continuing to use the service
          means you accept the updated terms. Questions: the Support button in the navigation bar, or @scalpers_cards
          on X.
        </p>
      </Section>
    </div>
  );
}
