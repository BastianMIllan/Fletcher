import type { Metadata } from "next";
import type { ReactNode } from "react";
import DocsShell, { type DocSection } from "@/components/DocsShell";
import AgentPrompt from "@/components/AgentPrompt";

export const metadata: Metadata = {
  title: "Partners — build on FLETCHER",
  description:
    "Run your own gacha on FLETCHER's rails: real graded cards, on-chain settlement, marketplace, buyback, and card data. Open API, no keys, built-in referral revenue.",
};

// Left rail = Build, right rail = Reference (DocsShell renders exactly two groups).
const SECTIONS: DocSection[] = [
  { id: "overview", label: "Overview", group: "Build" },
  { id: "ai", label: "Start with AI", group: "Build" },
  { id: "facts", label: "Quick facts", group: "Build" },
  { id: "catalog", label: "The gacha catalog", group: "Build" },
  { id: "rail", label: "The money rail", group: "Build" },
  { id: "rips", label: "Rips", group: "Build" },
  { id: "marketplace", label: "Marketplace", group: "Build" },
  { id: "sell", label: "Instant sell", group: "Build" },
  { id: "more", label: "Gifts, battles, redemption", group: "Reference" },
  { id: "data", label: "Inventory & card data", group: "Reference" },
  { id: "referral", label: "Your revenue", group: "Reference" },
  { id: "auth", label: "Auth models", group: "Reference" },
  { id: "gotchas", label: "Gotchas", group: "Reference" },
  { id: "golive", label: "Going live", group: "Reference" },
];

const CODE_DEPOSIT = `// every paid flow, same rail
1. GET /health                          // gate: 2xx or stop
2. sagaId = 0x + 32 random bytes        // deposit tag AND job key
3. POST the intent (e.g. POST /rip)     // arm the watcher BEFORE money moves
4. USDG.approve(intake) if short        // then RE-POLL allowance
   Intake.deposit(sagaId, amount)       // once per sagaId — reuse reverts
5. poll every 2-5s to terminal          // completed | auto_sold | refunded`;

const CODE_RIP = `// deposit math (6-decimal base units, sent as strings)
ccBase    = round(basePriceUsd * 1e6)   // CC's RAW price from GET /machines
buffer    = 250000 + ccBase / 1000      // $0.25 + 0.10% bridge buffer
gachaCost = ccBase + buffer             // what bridges (gachaCostUsdc)
deposit   = gachaCost + feeUsd * 1e6    // + FLETCHER pack margin (+ 1% referral if attached)

POST /rip
{
  "id": "<sagaId>",
  "user": { "base": "<0xBuyer>" },
  "machineSlug": "pokemon_50",
  "pricePaidUsdc": "<deposit>",
  "gachaCostUsdc": "<ccBase + buffer>",
  "vaultRecipient": "<from GET /config>",
  "turbo": false
}`;

const CODE_REFERRAL = `POST /referral  { "handle": "yourproject", "wallet": "0xYourWallet" }

// then on every rip you route:
"referrer":        "0xYourWallet",
"referralFeeUsdc": "<ccBase / 100>"   // 1% of the pack price, paid by the buyer
// and add that 1% to the deposit`;

type Machine = { name: string; slug: string; price: string; buyback: string; turbo: string };

const POKEMON: Machine[] = [
  { name: "Starter Pokémon Pack", slug: "pokemon_25", price: "$25", buyback: "85%", turbo: "yes" },
  { name: "Elite Pokémon Pack", slug: "pokemon_50", price: "$50", buyback: "85%", turbo: "yes" },
  { name: "Sealed Pokémon Pack", slug: "sealed_80", price: "$80", buyback: "90%", turbo: "yes" },
  { name: "Fire & Grass Pack", slug: "firegrass_100", price: "$100", buyback: "90%", turbo: "yes" },
  { name: "Water Pack", slug: "water_100", price: "$100", buyback: "90%", turbo: "yes" },
  { name: "151 & Friends Pack", slug: "pokemon_151", price: "$151", buyback: "90%", turbo: "yes" },
  { name: "Legendary Pokémon Pack", slug: "pokemon_250", price: "$250", buyback: "90%", turbo: "yes" },
  { name: "Charizard Pack", slug: "echarizard_250", price: "$250", buyback: "90%", turbo: "yes" },
  { name: "Vintage 90s Pack", slug: "ev90s_500", price: "$500", buyback: "—", turbo: "no" },
  { name: "Grail Pokémon Pack", slug: "pokemon_1000", price: "$1000", buyback: "93%", turbo: "yes" },
  { name: "Mythic Pokémon Pack", slug: "pokemon_2500", price: "$2500", buyback: "93%", turbo: "yes" },
];

const ONEPIECE: Machine[] = [
  { name: "One Piece Ocean Blue Pack", slug: "onepiece_50", price: "$50", buyback: "85%", turbo: "yes" },
  { name: "One Piece Gacha Pack", slug: "onepiece_250", price: "$250", buyback: "90%", turbo: "yes" },
  { name: "One Piece Emperor Pack", slug: "onepiece_1000", price: "$1000", buyback: "93%", turbo: "yes" },
];

const SPORTS: Machine[] = [
  { name: "Football Pack", slug: "football_50", price: "$50", buyback: "85%", turbo: "yes" },
  { name: "Soccer Pack", slug: "soccer_50", price: "$50", buyback: "90%", turbo: "yes" },
  { name: "Baseball Pack", slug: "baseball_50", price: "$50", buyback: "85%", turbo: "yes" },
  { name: "Basketball Pack", slug: "basketball_50", price: "$50", buyback: "85%", turbo: "yes" },
  { name: "Sports Pack", slug: "sports_100", price: "$100", buyback: "90%", turbo: "yes" },
  { name: "Football Elite Pack", slug: "football_100", price: "$100", buyback: "90%", turbo: "yes" },
  { name: "Soccer Elite Pack", slug: "soccer_100", price: "$100", buyback: "90%", turbo: "yes" },
  { name: "Baseball Elite Pack", slug: "baseball_100", price: "$100", buyback: "90%", turbo: "yes" },
  { name: "Basketball Elite Pack", slug: "basketball_100", price: "$100", buyback: "90%", turbo: "yes" },
  { name: "Football Legendary Pack", slug: "football_250", price: "$250", buyback: "90%", turbo: "yes" },
  { name: "Soccer Legendary Pack", slug: "soccer_250", price: "$250", buyback: "90%", turbo: "yes" },
  { name: "Baseball Legendary Pack", slug: "baseball_250", price: "$250", buyback: "90%", turbo: "yes" },
  { name: "Basketball Legendary Pack", slug: "basketball_250", price: "$250", buyback: "90%", turbo: "yes" },
];

const MARVEL: Machine[] = [
  { name: "Spider-Man Pack", slug: "espider_25", price: "$25", buyback: "85%", turbo: "yes" },
  { name: "Spider-Man Elite Pack", slug: "espider_50", price: "$50", buyback: "85%", turbo: "yes" },
];

function MachineTable({ title, rows }: { title: string; rows: Machine[] }) {
  return (
    <div className="doc-table-wrap">
      <h4 className="doc-subh">{title}</h4>
      <table className="doc-table">
        <thead>
          <tr>
            <th>Machine</th>
            <th>Slug</th>
            <th>Price</th>
            <th>Buyback</th>
            <th>Turbo</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => (
            <tr key={m.slug}>
              <td>{m.name}</td>
              <td>
                <code>{m.slug}</code>
              </td>
              <td>{m.price}</td>
              <td>{m.buyback}</td>
              <td>{m.turbo}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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
      <pre>{code}</pre>
    </figure>
  );
}

export default function PartnersPage() {
  return (
    <div className="doc-page">
      <DocsShell sections={SECTIONS}>
        <div className="doc-intro">
          <div className="doc-kicker">Partners</div>
          <h1 className="doc-title">Build your gacha on FLETCHER</h1>
          <p className="doc-lede">
            Your storefront, your brand — our machines, custody, settlement, and card data underneath. The same API
            fletcher.market itself runs on, open to any builder: no API keys, no contracts to sign, and a built-in 1%
            referral revenue stream on every pack you route.
          </p>
        </div>

        {/* ───────────────────────────────────────────── */}
        <section id="overview">
          <H2>Overview</H2>
          <p>
            Every card on FLETCHER is a physical, professionally graded slab (PSA / CGC / BGS) held in insured custody
            and represented on-chain as a <strong>MirrorCard ERC-721 backed 1:1</strong> by the physical card. Users rip
            gacha packs, trade on the marketplace, sell back instantly, battle, and redeem the physical slab to their
            door. All settlement is on-chain in USDG on Robinhood Chain.
          </p>
          <ul className="doc-list">
            <li>
              <strong>Rips</strong> — 29 live machines across Pokémon, One Piece, Sports, and Marvel, from $25 to
              $2,500 a pack.
            </li>
            <li>
              <strong>Marketplace</strong> — member resales settled entirely on Robinhood Chain, plus buys and
              escrow-backed offers on the 68,000-card custodied catalog.
            </li>
            <li>
              <strong>Exits</strong> — instant buyback in the first 72 hours (85–93% by machine), marketplace listings,
              or physical redemption shipped worldwide.
            </li>
          </ul>
          <p className="doc-note-line">
            <strong>The core guarantee:</strong> every paid rip terminates in exactly one of two states — a MirrorCard
            in the buyer&apos;s wallet, or a full refund. There is no third state. Stuck flows resolve automatically.
          </p>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="ai">
          <H2>Start with AI</H2>
          <p>
            The fastest way in: paste this prompt into your coding agent (Claude, Cursor, or any LLM assistant). It
            carries every constant, flow, and rule your agent needs to scaffold a working integration — written for
            machines, not humans.
          </p>
          <AgentPrompt />
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="facts">
          <H2>Quick facts</H2>
          <div className="doc-table-wrap">
            <table className="doc-table">
              <tbody>
                <tr>
                  <td>Chain</td>
                  <td>
                    Robinhood Chain, chainId <code>4663</code>
                  </td>
                </tr>
                <tr>
                  <td>Settlement token</td>
                  <td>
                    USDG <code>0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168</code> (6 decimals)
                  </td>
                </tr>
                <tr>
                  <td>Worker API base</td>
                  <td>
                    <code>https://fletcher-worker.onrender.com</code>
                  </td>
                </tr>
                <tr>
                  <td>Contract discovery</td>
                  <td>
                    <code>GET /config</code> → intake, mirror, mover, treasury, usdg, vaultRecipient
                  </td>
                </tr>
                <tr>
                  <td>API keys</td>
                  <td>None. Reads are public; money moves are authorized on-chain or by wallet signature</td>
                </tr>
                <tr>
                  <td>Live API reference</td>
                  <td>
                    <a href="https://fletcher-worker.onrender.com/agents.md" target="_blank" rel="noopener noreferrer">
                      <code>GET /agents.md</code>
                    </a>{" "}
                    — always current, raw markdown
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="doc-note-line">
            Discover contract addresses from <code>/config</code> at runtime. The only address safe to pin is USDG.
            FLETCHER adds <strong>no markup</strong> on packs — <code>priceUsd</code> is the live pack price.
          </p>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="catalog">
          <H2>The gacha catalog</H2>
          <p>
            29 machines, live right now. <code>GET /machines</code> is the authoritative list (prices, odds, and stock
            move; machines get added and retired) — poll it rather than pinning this snapshot.
          </p>
          <MachineTable title="Pokémon" rows={POKEMON} />
          <MachineTable title="One Piece" rows={ONEPIECE} />
          <MachineTable title="Sports" rows={SPORTS} />
          <MachineTable title="Marvel" rows={MARVEL} />
          <p className="doc-note-line">
            The Vintage 90s Pack is the special case: every pull is a real 1990s card ($250–$50k range), no turbo, no
            instant buyback — exits are the marketplace or physical redemption.
          </p>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="rail">
          <H2>The money rail</H2>
          <p>
            Every paid flow — rips, marketplace buys, offers, gifts, battles, redemption — follows the same five steps.
            Only the deposit math and endpoints differ.
          </p>
          <Code label="the shared rail" code={CODE_DEPOSIT} />
          <p className="doc-note-line">
            The <code>sagaId</code> is the idempotency guarantee: it tags the on-chain deposit AND keys the worker
            job, and the Intake contract rejects a second deposit under the same id. All amounts cross the wire as
            6-decimal base-unit <strong>strings</strong>.
          </p>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="rips">
          <H2>Rips</H2>
          <Code label="rip a pack" code={CODE_RIP} />
          <ul className="doc-list">
            <li>
              <strong>Turbo</strong> — <code>&quot;turbo&quot;: true</code> auto-sells a Common pull instantly and pays
              the buyer USDG cash instead of the card.
            </li>
            <li>
              <strong>Price safety</strong> — fetch the live price at rip time and abort if it exceeds what your user
              saw (we abort at +$0.01). Never charge more than displayed.
            </li>
            <li>
              <strong>Terminal states</strong> — <code>completed</code> (mirror minted), <code>auto_sold</code> (turbo
              cash-out), <code>refunded</code> (deposit returned).
            </li>
          </ul>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="marketplace">
          <H2>Marketplace</H2>
          <h4 className="doc-subh">Member resales — Robinhood-only, exact amounts, no buffer</h4>
          <ul className="doc-list">
            <li>
              Browse <code>GET /member-listings</code>; one seller via <code>GET /listings/&lt;addr&gt;</code>.
            </li>
            <li>
              Buy: <code>POST /member-buy</code> with the listing&apos;s exact <code>priceUsdc</code>, then deposit{" "}
              <strong>exactly that</strong> — nothing bridges, a buffer here would overcharge. Poll{" "}
              <code>GET /member-buy/&lt;id&gt;</code>.
            </li>
            <li>
              List / delist: gasless signed messages to <code>POST /list</code> and <code>POST /delist</code>.
            </li>
          </ul>
          <h4 className="doc-subh">Custodied-catalog buys and offers — bridge buffer applies</h4>
          <ul className="doc-list">
            <li>
              Buy a specific listed card: same <code>POST /rip</code> with <code>machineSlug: &quot;&quot;</code> and a{" "}
              <code>listing</code> object; deposit = ask + buffer.
            </li>
            <li>
              Offers: <code>POST /offer</code>, deposit = bid + buffer. Placement is terminal at state{" "}
              <code>open</code> (1–2 min); the <em>fill</em> can take days — track <code>GET /offers-mine</code>,
              cancel via signed <code>POST /offer-cancel</code> (escrow refunds).
            </li>
          </ul>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="sell">
          <H2>Instant sell</H2>
          <ul className="doc-list">
            <li>
              Window: <strong>72 hours from the rip</strong> (not from listing). Rates are per-machine, 85–93%.
            </li>
            <li>
              <code>GET /sell-quote/&lt;mint&gt;</code> → signed <code>POST /sell</code> at exactly the quote → poll{" "}
              <code>GET /sell/&lt;id&gt;</code> (~3 min). Gasless for the user.
            </li>
            <li>
              Requires a one-time ERC-721 <code>setApprovalForAll</code> to the <code>mover</code> address from{" "}
              <code>/config</code> (a verified contract, never an EOA).
            </li>
          </ul>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="more">
          <H2>Gifts, battles, redemption</H2>
          <ul className="doc-list">
            <li>
              <strong>Gifts</strong> — pay now, a friend opens later. <code>POST /gift/create</code> (rip-style
              deposit) returns a bearer claim token; treat the link as money. Claim, open, and poll like a normal rip.
            </li>
            <li>
              <strong>Battles</strong> — multiplayer pack battles, winner takes all cards.{" "}
              <code>GET /battles</code>, signed create/join; the join response&apos;s <code>depositUsdc</code> is
              authoritative. Seats hold 10 minutes.
            </li>
            <li>
              <strong>Physical redemption</strong> — <code>POST /redeem-quote</code>, signed <code>POST /redeem</code>{" "}
              with shipping details, deposit the worker&apos;s quote exactly. Fees are the custodian&apos;s bill passed
              through, no markup.
            </li>
          </ul>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="data">
          <H2>Inventory &amp; card data</H2>
          <div className="doc-table-wrap">
            <table className="doc-table">
              <tbody>
                <tr>
                  <td>
                    <code>GET /rips/&lt;addr&gt;</code>
                  </td>
                  <td>A wallet&apos;s terminal rips + sells — the durable inventory source</td>
                </tr>
                <tr>
                  <td>
                    <code>GET /card-by-token/&lt;id&gt;</code>
                  </td>
                  <td>Normalized card for a mirror token: mint, grade, set, year, image, insured value, live owner</td>
                </tr>
                <tr>
                  <td>
                    <code>GET /value/&lt;id&gt;</code>
                  </td>
                  <td>Live USD value: insured value + live buyback quote</td>
                </tr>
                <tr>
                  <td>
                    <code>GET /card/&lt;mint&gt;</code>
                  </td>
                  <td>Full card metadata by mint</td>
                </tr>
                <tr>
                  <td>
                    <code>GET /holders</code>
                  </td>
                  <td>Every mirror-holding wallet, biggest bags first, with profile info</td>
                </tr>
                <tr>
                  <td>
                    <code>GET /recent-openings</code>
                  </td>
                  <td>Every real pull since launch — live-ticker material</td>
                </tr>
                <tr>
                  <td>
                    <code>wss://…/ws</code>
                  </td>
                  <td>
                    Read-only realtime: <code>pull</code> (new openings), <code>chat</code>, <code>bchat</code>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="doc-note-line">
            The on-chain mirror <code>name</code> is capped at 32 bytes and may truncate — read grade fields from the
            API, never parse the NFT name. Card/metadata endpoints are CORS <code>*</code>.
          </p>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="referral">
          <H2>Your revenue</H2>
          <p>
            Partner monetization is built into the rip path. Register a referral handle bound to your payout wallet,
            attach it to every rip you route, and the buyer&apos;s +1% is wired to your wallet automatically after each
            rip completes — on-chain, per rip, no invoicing.
          </p>
          <Code label="referral setup" code={CODE_REFERRAL} />
          <p className="doc-note-line">
            The 1% is the only fee in the FLETCHER rip path and is paid by the buyer on top of the pack price. Be
            transparent about it in your UI.
          </p>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="auth">
          <H2>Auth models</H2>
          <div className="doc-table-wrap">
            <table className="doc-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Used by</th>
                  <th>How</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Public</td>
                  <td>All reads</td>
                  <td>Nothing</td>
                </tr>
                <tr>
                  <td>Deposit-is-auth</td>
                  <td>
                    <code>/rip</code>, <code>/member-buy</code>, <code>/offer</code>, <code>/gift/create</code>
                  </td>
                  <td>The tagged on-chain deposit IS the authorization — no signature</td>
                </tr>
                <tr>
                  <td>Wallet signature</td>
                  <td>
                    <code>/sell</code>, <code>/list</code>, <code>/delist</code>, <code>/offer-cancel</code>,{" "}
                    <code>/redeem</code>, battles
                  </td>
                  <td>EIP-191 over byte-exact templates, ts within ±10 min (full list in the AI prompt above)</td>
                </tr>
                <tr>
                  <td>Wallet claim</td>
                  <td>Unsigned social, chat, profile edits</td>
                  <td>Spoofable by design — display as unverified</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="gotchas">
          <H2>Gotchas that will save you a week</H2>
          <ul className="doc-list">
            <li>
              <strong>Buffered vs exact deposits.</strong> Rips, catalog buys, offers, gifts add the bridge buffer;
              member-buys and redemptions deposit the exact amount. Getting this backwards strands funds or overcharges.
            </li>
            <li>
              <strong>Order of operations is load-bearing.</strong> Health gate → POST the saga → approve → deposit →
              poll.
            </li>
            <li>
              <strong>Fresh sagaId per money attempt.</strong> Reuse reverts on-chain (the idempotency working). Only
              sanctioned reuse: battle payment retry.
            </li>
            <li>
              <strong>Money moves only on user gestures.</strong> Never initiate payment from a render effect — React
              StrictMode double-invokes effects and will double-charge in dev.
            </li>
            <li>
              <strong>Re-poll allowance after approving</strong> before depositing — stale RPC nodes cause spurious
              reverts.
            </li>
            <li>
              <strong>Never retry a wallet rejection.</strong> Retry stale-node simulation reverts up to 3×; a user
              rejection rethrows immediately.
            </li>
            <li>
              <strong>Poll timeouts are not failures.</strong> The saga finishes server-side — re-hydrate from{" "}
              <code>/rips/&lt;wallet&gt;</code>.
            </li>
            <li>
              <strong>Quotes are live.</strong> Sell and redeem at exactly the quoted amount; never cache a quote.
            </li>
          </ul>
        </section>

        {/* ───────────────────────────────────────────── */}
        <section id="golive">
          <H2>Going live</H2>
          <h4 className="doc-subh">From us</h4>
          <ul className="doc-list">
            <li>This page, plus the always-current reference at <code>GET /agents.md</code>.</li>
            <li>CORS allowlisting for your web origin(s) — server-side calls need nothing.</li>
            <li>A referral handle so you earn 1% on every rip you route.</li>
            <li>
              A direct line:{" "}
              <a href="https://t.me/fletchercards" target="_blank" rel="noopener noreferrer">
                t.me/fletchercards
              </a>{" "}
              — include the sagaId in any money question.
            </li>
          </ul>
          <h4 className="doc-subh">From you</h4>
          <ul className="doc-list">
            <li>Your web origin(s) for CORS.</li>
            <li>Your referral payout wallet.</li>
            <li>A heads-up before launch so we can watch the first transactions land.</li>
          </ul>
          <p className="doc-note-line">
            No keys, no contracts to sign, no revenue share owed to us — the buyer pays the pack price, the bridge
            buffer, and (if you attach one) your 1%.
          </p>
        </section>
      </DocsShell>
    </div>
  );
}
