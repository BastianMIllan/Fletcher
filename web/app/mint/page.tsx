import type { Metadata } from "next";
import MintPanel from "@/components/MintPanel";
import { PASS_TIERS, PASS_RARITY_PROVENANCE } from "@/lib/pass";

// /mint — FLETCHPALS. 2,222 ERC-721s on Robinhood Chain, payable in ETH or $FLETCHER;
// every held Pal is 1–3 standing tickets in every hourly giveaway (rarity tiers —
// Common / Uncommon / Mythic — committed pre-mint, public from launch). Server-component shell
// (hero + explainer are static SEO content); all wallet work lives in <MintPanel/>.
// Styles are page-scoped fp- classes on the app's sc- variables, same convention as /stake,
// so this feature stays inside its own new files.
//
// Layout: hero copy + the mint panel stack in the LEFT column so the panel never floats in
// dead space; the RIGHT column is a pure-CSS FLETCHPALS ticket (the art placeholder until
// the reveal — no image assets needed). The 3-step draw explainer runs full-width below.

export const metadata: Metadata = {
  title: "FLETCHPALS — 2,222 passes to every hourly giveaway",
  description:
    "Mint a FLETCHPAL in ETH or $FLETCHER. 2,222 total across three rarity tiers — Common, Uncommon, Mythic — worth 1–3 tickets in every hourly giveaway. Rarity was committed before mint with a public keccak256 hash and the full mapping is published, so anyone can verify no rarity moved. Every draw is verifiable from a published snapshot and a public block hash.",
};

/** Middle-ellipsized commitment for the fine print; the full hash rides in the title attr. */
const PROV_SHORT = `${PASS_RARITY_PROVENANCE.slice(0, 10)}…${PASS_RARITY_PROVENANCE.slice(-8)}`;

const STYLES = `
/* padding-top/bottom ONLY — shorthand would clobber .sc-container's horizontal 24px
   padding (same element, later stylesheet), slamming the hero into the viewport edge.
   max-width tightens the site shell's wide --maxw (1720) to a landing-page measure so the
   hero copy and the ticket sit close enough to read as one composition. */
.fp-page { padding-top: 34px; padding-bottom: 72px; max-width: 1240px; }

/* ---------- hero: copy + mint left, ticket visual right ---------- */
.fp-hero-grid { display: grid; grid-template-columns: minmax(0, 13fr) minmax(0, 11fr); gap: clamp(28px, 4vw, 64px); align-items: center; }
.fp-eyebrow { display: inline-flex; align-items: center; gap: 10px; font-size: 10.5px; font-weight: 800; letter-spacing: 2.2px; text-transform: uppercase; color: var(--sc-gold); }
.fp-eyebrow::before { content: ""; width: 22px; height: 1px; background: var(--sc-gold); }
.fp-hero-copy h1 { font-size: clamp(30px, 4.6vw, 46px); line-height: 1.08; margin: 12px 0 14px; letter-spacing: -0.01em; }
.fp-hero-copy h1 b { color: var(--sc-gold); text-shadow: 0 0 34px rgba(154,255,0,0.35); }
.fp-hero-copy > p { color: var(--sc-text-dim); font-size: 13.5px; line-height: 1.65; margin: 0; max-width: 560px; }
.fp-stats { display: flex; flex-wrap: wrap; margin-top: 22px; }
.fp-stat { padding: 2px 22px; border-left: 1px solid var(--sc-border); }
.fp-stat:first-child { padding-left: 0; border-left: 0; }
.fp-stat b { display: block; font-size: 21px; font-weight: 700; color: var(--sc-gold); text-shadow: 0 0 20px rgba(154,255,0,0.3); }
.fp-stat span { display: block; margin-top: 3px; font-size: 10px; font-weight: 700; letter-spacing: 1.4px; text-transform: uppercase; color: var(--sc-text-mute); }

/* ---------- rarity tier chips — deliberately small so the left column keeps its height ---------- */
.fp-tiers { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
.fp-tier { display: inline-flex; align-items: baseline; gap: 8px; padding: 6px 12px; border-radius: 999px; border: 1px solid var(--sc-border-hi); background: var(--sc-surface); }
.fp-tier b { font-size: 10px; font-weight: 800; letter-spacing: 1.4px; text-transform: uppercase; }
.fp-tier-count { font-size: 10.5px; color: var(--sc-text-mute); }
.fp-tier-tk { font-size: 10.5px; font-weight: 700; letter-spacing: 0.4px; color: var(--sc-text-dim); }
.fp-tier-common { border-color: rgba(154,255,0,0.35); }
.fp-tier-common b { color: var(--sc-gold); }
.fp-tier-uncommon { border-color: rgba(56,224,255,0.35); }
.fp-tier-uncommon b { color: var(--sc-cyan); }
/* holo border = the .sc-balance two-layer trick: opaque fill in padding-box, gradient in border-box */
.fp-tier-mythic { border: 1px solid transparent; background: linear-gradient(var(--sc-surface-solid), var(--sc-surface-solid)) padding-box, var(--sc-holo) border-box; }
.fp-tier-mythic b { background: var(--sc-holo); background-size: 220% auto; -webkit-background-clip: text; background-clip: text; -webkit-text-fill-color: transparent; color: transparent; animation: holoShift 8s linear infinite; }

/* ---------- the ticket (pure CSS art placeholder) ---------- */
.fp-visual { display: flex; flex-direction: column; align-items: center; gap: 18px; min-width: 0; }
.fp-ticket-wrap { position: relative; width: min(330px, 78vw); }
/* the back ghost wears a faint holo border — the Mythic tease (167 of 2,222 hit the gradient) */
.fp-ticket-ghost { position: absolute; inset: 0; border-radius: 20px; border: 1px solid transparent;
  background: linear-gradient(var(--sc-surface-solid), var(--sc-surface-solid)) padding-box, var(--sc-holo) border-box;
  transform: rotate(4.5deg) translate(16px, 12px); opacity: 0.55; }
.fp-tk-art { position: relative; margin: 14px 18px 0; aspect-ratio: 1; border-radius: 14px; overflow: hidden; border: 1px solid rgba(154,255,0,0.32); }
.fp-tk-art img { width: 100%; height: 100%; object-fit: cover; display: block; }
.fp-ticket-ghost img { position: absolute; inset: 14px; width: calc(100% - 28px); height: auto; border-radius: 12px; object-fit: cover; }
.fp-ticket { position: relative; aspect-ratio: 0.62; border-radius: 20px; display: flex; flex-direction: column; overflow: hidden; transform: rotate(-3.5deg);
  background: linear-gradient(160deg, #141a2c 0%, #0a0d17 52%, #0e1322 100%);
  border: 1px solid rgba(154,255,0,0.42);
  box-shadow: 0 1px 0 rgba(255,255,255,0.06) inset, 0 26px 60px rgba(0,0,0,0.62), 0 0 90px rgba(154,255,0,0.14); }
.fp-tk-sheen { position: absolute; inset: 0; border-radius: inherit; pointer-events: none;
  background: linear-gradient(115deg, transparent 32%, rgba(154,255,0,0.09) 44%, rgba(96,190,255,0.08) 54%, transparent 68%);
  background-size: 240% 240%; animation: fp-sheen 7s ease-in-out infinite alternate; }
@keyframes fp-sheen { from { background-position: 0% 0%; } to { background-position: 100% 100%; } }
.fp-tk-head { display: flex; align-items: center; justify-content: space-between; padding: 20px 22px 0; }
.fp-tk-brand { font-family: var(--font-display), system-ui, sans-serif; font-weight: 700; font-size: 19px; letter-spacing: 4px; color: var(--sc-text-hi); }
.fp-tk-mult { font-size: 19px; font-weight: 900; letter-spacing: 1px; color: var(--sc-gold); text-shadow: 0 0 18px rgba(154,255,0,0.5); }
.fp-tk-mid { position: relative; flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; text-align: center; padding: 0 18px; }
.fp-tk-mid::before { content: "2222"; position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-family: var(--font-mono), ui-monospace, monospace; font-size: 118px; font-weight: 700; letter-spacing: -4px; color: rgba(255,255,255,0.035); pointer-events: none; }
.fp-tk-admit { position: relative; font-family: var(--font-display), system-ui, sans-serif; font-weight: 900; font-style: italic; transform: skewX(-8deg); font-size: 30px; line-height: 1.05; letter-spacing: 0.5px; color: var(--sc-gold); text-shadow: 0 0 32px rgba(154,255,0,0.5), 0 2px 0 rgba(10,14,6,0.9); }
.fp-tk-sub { position: relative; font-size: 9.5px; font-weight: 800; letter-spacing: 2.8px; text-transform: uppercase; color: var(--sc-text-dim); }
.fp-tk-perf { position: relative; margin: 0 22px; border-top: 2px dashed rgba(154,255,0,0.28); }
.fp-tk-perf i { position: absolute; top: -12px; width: 22px; height: 22px; border-radius: 50%; background: var(--sc-bg); border: 1px solid rgba(154,255,0,0.3); }
.fp-tk-perf i:first-child { left: -34px; }
.fp-tk-perf i:last-child { right: -34px; }
.fp-tk-stub { display: flex; flex-direction: column; align-items: center; gap: 7px; padding: 13px 22px 18px; }
.fp-tk-serial { font-size: 11.5px; color: var(--sc-text-dim); letter-spacing: 2px; }
.fp-tk-barcode { width: 120px; height: 18px; border-radius: 2px; opacity: 0.65;
  background: repeating-linear-gradient(90deg, var(--sc-text-dim) 0 1.5px, transparent 1.5px 3.5px, var(--sc-text-dim) 3.5px 6px, transparent 6px 7px); }
.fp-visual-cap { margin: 0; font-size: 11.5px; color: var(--sc-text-mute); text-align: center; }

/* ---------- mint panel (rendered by MintPanel inside the left column) ---------- */
.fp-panel { margin-top: 28px; background: radial-gradient(120% 90% at 50% 0%, rgba(154,255,0,0.07), rgba(154,255,0,0) 60%), var(--sc-surface); border: 1px solid var(--sc-border); border-radius: 16px; padding: 18px 20px 20px; min-width: 0; max-width: 560px; }
.fp-panel-title { display: flex; align-items: center; gap: 8px; font-size: 10px; font-weight: 800; letter-spacing: 1.8px; text-transform: uppercase; color: var(--sc-gold); margin-bottom: 12px; }
.fp-pulse { width: 7px; height: 7px; border-radius: 50%; background: var(--sc-gold); box-shadow: 0 0 10px rgba(154,255,0,0.8); animation: fp-pulse 1.6s ease-in-out infinite; }
@keyframes fp-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }
.fp-dim { color: var(--sc-text-dim); font-size: 13px; line-height: 1.55; margin: 0; }
.fp-supply { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
.fp-supply-n { font-size: clamp(24px, 4vw, 32px); font-weight: 700; color: var(--sc-gold); text-shadow: 0 0 22px rgba(154,255,0,0.35); }
.fp-supply-k { font-size: 11px; font-weight: 800; letter-spacing: 1.2px; text-transform: uppercase; color: var(--sc-text-dim); }
.fp-cap { color: var(--sc-text-mute); font-size: 15px; font-weight: 600; }
.fp-bar { height: 8px; border-radius: 999px; background: var(--sc-surface-row); border: 1px solid var(--sc-border); margin: 10px 0 14px; overflow: hidden; }
.fp-bar-fill { height: 100%; border-radius: 999px; background: var(--sc-gold); box-shadow: 0 0 12px rgba(154,255,0,0.5); transition: width 0.6s ease; }

/* ---------- pay-with lanes: two tiles, each carrying its own LIVE price ---------- */
/* Deliberately two tiles rather than a toggle: both prices have to be readable at once, or the
   "$FLETCHER is cheaper" pitch only lands after the user clicks around to compare. */
.fp-lanes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-bottom: 12px; }
.fp-lane { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 10px 12px; border-radius: 12px; cursor: pointer; text-align: left;
  border: 1px solid var(--sc-border-hi); background: var(--sc-surface-row); color: var(--sc-text-dim); transition: border-color 0.15s ease, background 0.15s ease; }
.fp-lane:hover:not(:disabled) { border-color: var(--sc-gold); }
.fp-lane-on { border-color: var(--sc-gold); background: var(--sc-surface-solid); color: var(--sc-text-hi); box-shadow: 0 0 0 1px var(--sc-gold) inset; }
.fp-lane:disabled { opacity: 0.4; cursor: not-allowed; }
.fp-lane-k { display: flex; align-items: center; gap: 6px; font-size: 10px; font-weight: 800; letter-spacing: 1.1px; text-transform: uppercase; }
.fp-lane-p { font-size: 14px; font-weight: 700; color: var(--sc-gold); overflow-wrap: anywhere; }
.fp-lane-tag { font-size: 8.5px; font-weight: 800; letter-spacing: 0.8px; color: var(--sc-bg); background: var(--sc-gold); border-radius: 3px; padding: 1px 4px; }
.fp-steprow { display: flex; gap: 8px; align-items: stretch; margin-bottom: 4px; }
.fp-stepbtn { width: 44px; border-radius: 11px; border: 1px solid var(--sc-border-hi); background: var(--sc-surface-solid); color: var(--sc-text-hi); font-size: 18px; font-weight: 700; cursor: pointer; }
.fp-stepbtn:hover:not(:disabled) { border-color: var(--sc-gold); }
.fp-stepbtn:disabled, .fp-stepmax:disabled { opacity: 0.45; cursor: not-allowed; }
.fp-qty { flex: 1; min-width: 0; display: flex; align-items: center; justify-content: center; background: var(--sc-surface-row); border: 1px solid var(--sc-border-hi); border-radius: 11px; padding: 10px; font-size: 18px; font-weight: 700; color: var(--sc-text-hi); }
.fp-stepmax { flex-shrink: 0; padding: 0 14px; border-radius: 11px; border: 1px solid var(--sc-border-hi); background: var(--sc-surface-solid); color: var(--sc-gold); font-size: 11px; font-weight: 800; letter-spacing: 0.8px; cursor: pointer; }
.fp-kv { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; font-size: 12.5px; color: var(--sc-text-dim); padding: 3px 0; }
.fp-kv b { color: var(--sc-text); font-weight: 600; }
.fp-green { color: var(--sc-gold); }
.fp-mintbtn { width: 100%; margin-top: 12px; padding: 12px 14px; font-size: 13px; }
.fp-err { margin-top: 10px; color: var(--sc-red); font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
.fp-note { margin-top: 10px; color: var(--sc-gold); font-size: 12.5px; line-height: 1.5; }
.fp-invlink { color: var(--sc-text-hi); text-decoration: underline; text-underline-offset: 3px; }
.fp-invlink:hover { color: var(--sc-gold); }
.fp-fine { margin: 6px 0 10px; color: var(--sc-text-mute); font-size: 11.5px; line-height: 1.5; }

/* ---------- how the draw works: full-width 3-card strip ---------- */
.fp-how-sec { margin-top: clamp(44px, 6vw, 64px); }
.fp-sec-head { display: flex; align-items: center; gap: 16px; margin-bottom: 16px; }
.fp-sec-head h2 { margin: 0; font-size: 13px; font-weight: 800; letter-spacing: 2.2px; text-transform: uppercase; color: var(--sc-gold); }
.fp-sec-rule { flex: 1; height: 1px; background: linear-gradient(90deg, var(--sc-border-hi), transparent); }
.fp-how-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
.fp-step { background: var(--sc-surface); border: 1px solid var(--sc-border); border-radius: 14px; padding: 18px; }
.fp-step-n { width: 28px; height: 28px; border-radius: 999px; border: 1px solid rgba(154,255,0,0.38); color: var(--sc-gold); font-size: 12px; font-weight: 800; display: flex; align-items: center; justify-content: center; margin-bottom: 12px; }
.fp-step h3 { margin: 0 0 6px; font-size: 14px; font-weight: 700; color: var(--sc-text-hi); }
.fp-step p { margin: 0; font-size: 12.5px; line-height: 1.6; color: var(--sc-text-dim); overflow-wrap: anywhere; }
.fp-step code { color: var(--sc-text); font-size: 11.5px; }

/* ---------- provenance fine print — a quiet receipt, not a hero element ---------- */
.fp-prov { margin: 14px 0 0; padding: 10px 16px; border: 1px dashed var(--sc-border); border-radius: 12px; color: var(--sc-text-mute); font-size: 11.5px; line-height: 1.7; overflow-wrap: anywhere; }
.fp-prov code { color: var(--sc-text-dim); font-size: 11px; }

@media (max-width: 940px) {
  .fp-hero-grid { grid-template-columns: minmax(0, 1fr); gap: 34px; }
  .fp-hero-copy > p, .fp-panel { max-width: none; }
  .fp-visual { padding-top: 6px; }
  .fp-ticket-wrap { width: min(280px, 78vw); }
  .fp-how-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 720px) {
  .fp-page { padding-top: 22px; padding-bottom: 96px; }
  /* grid, not wrap: a wrapped flex row leaves the overflow stat with a stray left border */
  .fp-stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); margin-top: 18px; }
  .fp-stat { padding: 0 10px; }
  .fp-stat:first-child { padding-left: 0; }
  .fp-stat b { font-size: 17px; }
  .fp-stat span { font-size: 9px; letter-spacing: 1px; }
}
`;

export default function MintPage() {
  return (
    <div className="fp-page sc-container">
      <style>{STYLES}</style>

      <div className="fp-hero-grid">
        {/* ---- left: the pitch + the mint ---- */}
        <div className="fp-hero-copy">
          <span className="fp-eyebrow">Hourly giveaway · Robinhood Chain</span>
          <h1>
            Every hour,
            <br />
            <b>somebody wins.</b>
          </h1>
          <p>
            A FLETCHPAL is your standing ticket into the one-hour <b className="fp-green">SLAB DRAW</b> — every
            hour, one holder wins a graded-slab pack rip, free. A rarer Pal counts double or triple in every
            draw, and Pals unlock extra abilities in <b className="fp-green">POKEMUSEUM</b> plus perks across the
            whole FLETCHER ecosystem. No staking, no lockups — if it sits in your wallet at snapshot time, it
            counts.
          </p>
          <div className="fp-stats">
            <div className="fp-stat">
              <b className="mono">2,222</b>
              <span>Total supply</span>
            </div>
            {/* No price here on purpose: both prices are owner-settable on-chain, and this is a
                cached server component — a number baked in here would go stale the first time we
                reprice. The live quote lives in <MintPanel/>, right below, where it is paid. */}
            <div className="fp-stat">
              <b className="mono">2 ways</b>
              <span>ETH or $FLETCHER</span>
            </div>
            <div className="fp-stat">
              <b className="mono">x1–x3</b>
              <span>Tickets by rarity</span>
            </div>
          </div>

          {/* ---- rarity tiers: same price for all, tickets scale with the sellout reveal ---- */}
          <div className="fp-tiers" aria-label="Rarity tiers">
            {PASS_TIERS.map((t) => (
              <span key={t.name} className={`fp-tier fp-tier-${t.name.toLowerCase()}`}>
                <b>{t.name}</b>
                <span className="fp-tier-count mono">{t.count.toLocaleString("en-US")}</span>
                <span className="fp-tier-tk">
                  x{t.tickets} ticket{t.tickets === 1 ? "" : "s"}
                </span>
              </span>
            ))}
          </div>

          <MintPanel />
        </div>

        {/* ---- right: the Pass itself — CSS ticket, stands in until the art reveal ---- */}
        <div className="fp-visual">
          <div className="fp-ticket-wrap" aria-hidden>
            <div className="fp-ticket-ghost">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/mint/preview/p07.jpg" alt="" loading="lazy" decoding="async" />
            </div>
            <div className="fp-ticket">
              <div className="fp-tk-head">
                <span className="fp-tk-brand">FLETCHPALS</span>
                <span className="fp-tk-mult">×2</span>
              </div>
              <div className="fp-tk-art">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/mint/preview/p04.jpg" alt="A FLETCHPAL" decoding="async" />
              </div>
              <div className="fp-tk-mid">
                <span className="fp-tk-admit">FLETCHPALS</span>
                <span className="fp-tk-sub">Slab draw ticket</span>
              </div>
              <div className="fp-tk-perf">
                <i />
                <i />
              </div>
              <div className="fp-tk-stub">
                <span className="mono fp-tk-serial">Nº 0001–2222</span>
                <span className="fp-tk-barcode" />
              </div>
              <div className="fp-tk-sheen" />
            </div>
          </div>
          <p className="fp-visual-cap">Your Pal&apos;s art reveals the moment you mint it.</p>
        </div>
      </div>

      {/* ---- how the hourly draw works — honest description of the giveaway rails ---- */}
      <section className="fp-how-sec">
        <div className="fp-sec-head">
          <h2>How the hourly draw works</h2>
          <span className="fp-sec-rule" />
        </div>
        <div className="fp-how-grid">
          <div className="fp-step">
            <span className="fp-step-n">1</span>
            <h3>Snapshot</h3>
            <p>
              Each round, the backend snapshots who holds what and publishes the full eligible
              list. Every Pal in your wallet is 1–3 entries by rarity — Common 1, Uncommon 2,
              Mythic 3.
            </p>
          </div>
          <div className="fp-step">
            <span className="fp-step-n">2</span>
            <h3>Public randomness</h3>
            <p>
              The winner is a pure function of public inputs — a Robinhood Chain block hash, the
              hash of the published snapshot, and the round number:{" "}
              <code>winner = keccak256(blockHash | snapshotHash | round) mod entries</code>. No
              hidden dice.
            </p>
          </div>
          <div className="fp-step">
            <span className="fp-step-n">3</span>
            <h3>Anyone can check</h3>
            <p>
              Rounds are numbered and every snapshot is published, so anyone can recompute any
              draw from the snapshot plus the public block hash — a skipped round would leave a
              visible gap. The prize is a free pack rip, delivered on the same rails as any paid
              rip.
            </p>
          </div>
        </div>

        {/* full hash lives in the title attr; PROV_SHORT keeps the bar to one quiet line */}
        <p className="fp-prov">
          Rarity assignment was committed before mint — keccak256 provenance{" "}
          <code className="mono" title={PASS_RARITY_PROVENANCE}>
            {PROV_SHORT}
          </code>
          . The full mapping and salt are published, so anyone can recompute this hash and confirm no rarity moved after the fact.
        </p>
      </section>
    </div>
  );
}
