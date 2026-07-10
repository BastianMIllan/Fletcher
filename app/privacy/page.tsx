import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  description: "What FLETCHER collects, what it never collects, and the controls you keep.",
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

export default function PrivacyPage() {
  return (
    <div style={{ maxWidth: 760, margin: "0 auto", padding: "40px 20px 70px" }}>
      <span
        style={{
          fontSize: 10,
          fontWeight: 800,
          letterSpacing: 1.4,
          textTransform: "uppercase",
          color: "var(--sc-red, #9aff00)",
          border: "1px solid rgba(154, 255, 0,0.38)",
          borderRadius: 999,
          padding: "3px 10px",
        }}
      >
        Legal
      </span>
      <h1 style={{ fontSize: 30, fontWeight: 800, color: "#fff", margin: "14px 0 6px" }}>Privacy Policy</h1>
      <p className="dim" style={{ ...p, marginBottom: 30 }}>
        Effective June 11, 2026 · FLETCHER (fletcher.cards)
      </p>

      <Section title="The short version">
        <p className="dim" style={p}>
          FLETCHER is non-custodial. We never hold your funds, never see your private keys, and never ask for your
          email or identity to use the product. What we process is the minimum needed to run the service: public
          blockchain data, and — only if you opt in to the X bot — your X account&apos;s public identity. We do not
          sell data, run advertising trackers, or use analytics cookies.
        </p>
      </Section>

      <Section title="What we process">
        <ul style={{ paddingLeft: 18, margin: 0 }}>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>Wallet addresses and on-chain activity.</strong> Connecting a wallet
            shares its public address. Rips, sells, listings, points and leaderboard entries are derived from public
            blockchain data and from the orders you place — this data is public by the nature of blockchains.
          </li>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>X account identity (opt-in).</strong> If you link your X account for the
            FLETCHER bot, we store your X numeric user id and @handle, mapped to your wallet address. The X sign-in
            happens on x.com — we never see your X password, and the access token is used once to confirm who you are,
            then discarded.
          </li>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>Public tweets that mention the bot.</strong> The bot reads mentions of
            @Fletcher_cards to detect pack requests. Tweet text may be processed by an AI service (Anthropic) solely to
            classify the request. These are public posts; we do not read private messages.
          </li>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>Support messages.</strong> If you file a support ticket, we keep the
            message and whatever contact detail you choose to include, for as long as needed to resolve the issue.
          </li>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>Functional cookies only.</strong> Two short-lived cookies exist solely
            for the X sign-in flow (an OAuth state cookie, ~10 minutes; a verified-identity cookie, ~15 minutes). There
            are no advertising, profiling, or analytics cookies.
          </li>
        </ul>
      </Section>

      <Section title="What we never collect">
        <ul style={{ paddingLeft: 18, margin: 0 }}>
          <li className="dim" style={li}>Private keys or seed phrases — no FLETCHER surface ever asks for them.</li>
          <li className="dim" style={li}>Custodial balances — your USDC stays in your wallet until the moment a rip you requested executes.</li>
          <li className="dim" style={li}>Names, emails, or government identity for using the product.</li>
          <li className="dim" style={li}>Browsing trackers, fingerprinting, or third-party ad pixels.</li>
        </ul>
      </Section>

      <Section title="How it's used">
        <p className="dim" style={p}>
          To run the product: executing the rips and sells you request, replying to your tweets with results, showing
          your linked @handle on the points leaderboard (you can hide it — see Controls), and enforcing anti-abuse
          limits such as per-user rate caps. Nothing else.
        </p>
      </Section>

      <Section title="Who we share with">
        <p className="dim" style={p}>
          Service providers we use to operate: X (reading mentions and posting the bot&apos;s replies), Anthropic
          (classifying the text of public tweets directed at the bot), Collector Crypt (executing pack purchases and
          buybacks — at the wallet level, on-chain), and our hosting provider. Each receives only what its function
          requires. We do not sell or rent data to anyone.
        </p>
      </Section>

      <Section title="Your controls">
        <ul style={{ paddingLeft: 18, margin: 0 }}>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>Unlink</strong> your X account at any time on the /link page — this
            deletes the handle-to-wallet mapping.
          </li>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>Hide your X tag</strong> from the public leaderboard with the toggle on
            the Points page.
          </li>
          <li className="dim" style={li}>
            <strong style={{ color: "#fff" }}>Revoke the bot&apos;s spending allowance</strong> (set it to zero) on the
            /link page — tweet-rips stop instantly.
          </li>
        </ul>
        <p className="dim" style={{ ...p, marginTop: 10 }}>
          One honest caveat: blockchain records are public and permanent. We can delete the data we hold (like an
          X-to-wallet link), but no one can delete confirmed on-chain transactions.
        </p>
      </Section>

      <Section title="Changes and contact">
        <p className="dim" style={p}>
          If this policy changes materially, the effective date above changes with it. Questions or requests: use the
          Support button in the navigation bar, or reach us on X at @Fletcher_cards.
        </p>
      </Section>
    </div>
  );
}
