// SECURITY — the page we point people to when a wallet shows a warning. Server-rendered,
// plain and factual: what the app asks of a wallet and when, every contract verified and
// linked, real settlement proof. No marketing. This page exists because automated wallet
// scanners can misread our settlement mechanics (blanket-approval + operator transfer IS
// what a drainer does mechanically — ours is disclosed, verified, and purpose-limited).

import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Security | FLETCHER",
  description:
    "How FLETCHER interacts with your wallet: verified contracts, when approvals are requested, and how settlement works on Robinhood Chain.",
};

const EXPLORER = "https://robinhoodchain.blockscout.com";

const CONTRACTS = [
  {
    name: "MirrorCard",
    address: "0x95f075bEcc129c1f410D8221fe4855d13Bf20dBB",
    role: "The ERC-721 that mirrors each physical graded slab 1:1. Minted only against cards held in the Collector Crypt vault.",
  },
  {
    name: "Intake",
    address: "0xCC432512373985831AaD7A6799a9fe12883b7977",
    role: "Where your USDG deposit goes when you rip a pack or join a battle. Escrowed per purchase; each deposit can be swept forward or refunded exactly once — never both.",
  },
  {
    name: "SettlementDesk",
    address: "0x9A52FC71339009591b92Ffa81fa8e1bDEaE85244",
    role: "The only contract you ever grant an NFT approval to. Its verified source shows it can execute single-token settlement transfers requested by an allowlisted operator — no batch operations, no arbitrary calls, no payable functions.",
  },
];

export default function SecurityPage() {
  return (
    <div className="sc-container hd-page" style={{ maxWidth: 860 }}>
      <h1 className="hd-title">Security</h1>
      <p className="hd-sub" style={{ maxWidth: 640 }}>
        Everything FLETCHER asks of your wallet, and the verified code behind it.
      </p>

      <section className="sec-block">
        <h2 className="sec-h">Seeing a wallet warning?</h2>
        <p>
          Some wallet security scanners currently show an automated warning for fletcher.market. We believe this is a
          false positive triggered by how our settlement works (explained below), and a review is underway with the
          wallet security providers. Nothing about the warning changes what the contracts on this page can or cannot
          do — that is defined by their verified source code, which anyone can read.
        </p>
      </section>

      <section className="sec-block">
        <h2 className="sec-h">What we ask of your wallet — and when</h2>
        <ul className="sec-list">
          <li>
            <b>Connecting</b> requests nothing. No approvals, no signatures, no permissions — connecting only shares
            your public address.
          </li>
          <li>
            <b>Ripping a pack / joining a battle</b> sends a USDG deposit to the verified Intake contract. The amount
            shown is the amount moved.
          </li>
          <li>
            <b>Selling or listing a card</b> is the only time we request an NFT approval — to the verified
            SettlementDesk contract, at the moment you sell, never at connect. That approval lets the desk execute the
            settlement you asked for, one token at a time.
          </li>
          <li>
            <b>We never</b> ask for your seed phrase, private key, or token allowances to any unverified address.
          </li>
        </ul>
      </section>

      <section className="sec-block">
        <h2 className="sec-h">Every contract, verified</h2>
        <p>
          All contracts users interact with are source-verified on Robinhood Chain&apos;s explorer. Don&apos;t trust
          this page — read the code:
        </p>
        <div className="sec-contracts">
          {CONTRACTS.map((c) => (
            <div key={c.address} className="sec-contract">
              <div className="sec-contract-head">
                <span className="sec-contract-name">{c.name}</span>
                <a
                  className="sec-contract-link"
                  href={`${EXPLORER}/address/${c.address}?tab=contract`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Verified source ↗
                </a>
              </div>
              <code className="sec-contract-addr">{c.address}</code>
              <p className="sec-contract-role">{c.role}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="sec-block">
        <h2 className="sec-h">Why a scanner can misread this</h2>
        <p>
          When a battle or sale settles, the SettlementDesk moves a mirror NFT out of a wallet that granted it
          approval. Mechanically, that pattern — approval plus operator-initiated transfer — is also how wallet
          drainers behave, and automated scanners score the pattern, not the intent. The difference is verifiable:
          drainers hide behind unverified contracts and take everything; the desk&apos;s public source shows it can
          only settle the specific trades users initiate. Custody during a battle is the product working as designed
          — cards are locked so nobody can move them mid-game, then transferred to the winner on-chain.
        </p>
      </section>

      <section className="sec-block">
        <h2 className="sec-h">Real settlement, on the public record</h2>
        <p>
          Example — the first slab battle, settled end to end in under two minutes:
        </p>
        <ul className="sec-list">
          <li>
            <a className="sec-tx" href={`${EXPLORER}/tx/0x99c0ab40e793f9c22707ba7ecb2466a9adbf6cc96d6711959ebf26860ea6c84a`} target="_blank" rel="noopener noreferrer">
              Slab #121 → winner
            </a>
          </li>
          <li>
            <a className="sec-tx" href={`${EXPLORER}/tx/0x31d2a9c6cb3e01475464472e00ed3a92bc021e47049461129930218d9adac7f6`} target="_blank" rel="noopener noreferrer">
              Slab #122 → winner
            </a>
          </li>
        </ul>
      </section>

      <section className="sec-block">
        <h2 className="sec-h">Questions</h2>
        <p>
          Reach us through the Support tab, or on X at{" "}
          <a className="sec-tx" href="https://x.com/Fletcher_cards" target="_blank" rel="noopener noreferrer">
            @Fletcher_cards
          </a>
          . Backed by Collector Crypt; running on Robinhood Chain.
        </p>
      </section>
    </div>
  );
}
