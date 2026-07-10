import { ImageResponse } from "next/og";

// Renders the gacha-reveal look as a static PNG for the X bot to attach to its result tweet:
// the card on the left (tilted, glow + drop shadow over a crimson bokeh field) and the data
// panel on the right (rarity, name, insured value, grade, ownership, mint) — mirroring
// components/RevealOverlay.tsx. Satori (next/og) rasterizes server-side; no headless browser.

export const runtime = "nodejs";

const SIZE = { width: 1200, height: 675 };
const RED = "#c6ff3a";
const GREEN = "#2fe2a0";
const DIM = "#8b93a7";

// Fetch a Google Font once per cold start (Satori needs explicit font data). Cached in-module.
const fontCache = new Map<string, ArrayBuffer>();
async function font(weight: number): Promise<ArrayBuffer> {
  const key = `Inter:${weight}`;
  const hit = fontCache.get(key);
  if (hit) return hit;
  const css = await (await fetch(`https://fonts.googleapis.com/css2?family=Inter:wght@${weight}`, { headers: { "User-Agent": "Mozilla/5.0" } })).text();
  const url = /src: url\((.+?)\) format/.exec(css)?.[1];
  if (!url) throw new Error("font css parse failed");
  const data = await (await fetch(url)).arrayBuffer();
  fontCache.set(key, data);
  return data;
}

const SITE = "fletcher.cards";

export async function GET(req: Request): Promise<Response> {
  const origin = new URL(req.url).origin;
  const p = new URL(req.url).searchParams;
  const name = p.get("name") || "Your pull";
  const sub = p.get("sub") || "Collector Crypt";
  const rarity = (p.get("rarity") || "rare").toLowerCase();
  const insured = p.get("insured"); // dollars, e.g. "56"
  const grade = p.get("grade") || "—";
  const token = p.get("token") || ""; // the Robinhood MirrorCard token id — what the user holds
  const img = p.get("img") || "";
  const soldUsd = p.get("sold"); // set => turbo auto-sold; show the cash-out instead of ownership

  const row = (label: string, value: string, mono = false) => (
    <div key={label} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "14px 0", borderBottom: "1px solid #1b2030" }}>
      <span style={{ color: DIM, fontSize: 22 }}>{label}</span>
      <span style={{ color: "#fff", fontSize: 23, fontWeight: 600, fontFamily: mono ? "monospace" : "Inter" }}>{value}</span>
    </div>
  );

  // Flat list (NOT a React Fragment) — Satori only stacks direct flex children, so a fragment
  // of rows collapses onto one line. Build the rows as an array and render the array.
  const fields: [string, string, boolean][] = [
    ["Insured value", insured ? `$${Number(insured).toLocaleString()}` : "—", false],
    ["Grade", grade, false],
  ];
  if (soldUsd) {
    fields.push(["Sold for", `$${Number(soldUsd).toLocaleString()} USDC`, false]);
  } else {
    fields.push(["You hold", "Robinhood · Mirror NFT", false], ["Backed by", "Collector Crypt Vault", false]);
    if (token) fields.push(["Robinhood token", `#${token}`, true]);
  }

  const [reg, semi, bold] = await Promise.all([font(400), font(600), font(700)]);

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          background: "#070810",
          // crimson bokeh field, like the reveal backdrop
          backgroundImage:
            "radial-gradient(380px 380px at 22% 42%, rgba(198, 255, 58,0.34), transparent 70%), radial-gradient(300px 300px at 70% 78%, rgba(198, 255, 58,0.18), transparent 70%), radial-gradient(220px 220px at 85% 22%, rgba(255,120,60,0.14), transparent 70%)",
          padding: 56,
          fontFamily: "Inter",
        }}
      >
        {/* LEFT — the card, tilted with a drop shadow + glow */}
        <div style={{ width: 470, display: "flex", alignItems: "center", justifyContent: "center" }}>
          {img ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={img}
              width={380}
              height={540}
              style={{
                transform: "rotate(-4deg)",
                filter: "drop-shadow(0 26px 48px rgba(0,0,0,0.6)) drop-shadow(0 0 46px rgba(198, 255, 58,0.22))",
                // contain (not cover) shows the WHOLE slab — label + card — never cropped
                objectFit: "contain",
              }}
            />
          ) : (
            <div style={{ width: 380, height: 540, borderRadius: 16, background: "#121522", display: "flex" }} />
          )}
        </div>

        {/* RIGHT — the data panel */}
        <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center", paddingLeft: 24 }}>
          <div style={{ display: "flex" }}>
            <span
              style={{
                textTransform: "uppercase",
                letterSpacing: 2,
                fontSize: 16,
                fontWeight: 700,
                color: RED,
                border: `1px solid ${RED}`,
                borderRadius: 999,
                padding: "6px 16px",
              }}
            >
              {rarity}
            </span>
          </div>
          <div style={{ display: "flex", fontSize: 46, fontWeight: 700, color: "#fff", marginTop: 18, lineHeight: 1.1 }}>{name}</div>
          <div style={{ display: "flex", color: DIM, fontSize: 24, marginTop: 8 }}>{sub}</div>

          <div style={{ display: "flex", flexDirection: "column", marginTop: 26, borderTop: "1px solid #1b2030" }}>
            {fields.map(([l, v, m]) => row(l, v, m))}
          </div>

          {soldUsd ? (
            <div style={{ display: "flex", marginTop: 22, color: GREEN, fontSize: 20, fontWeight: 600 }}>Instantly sold — paid to your wallet</div>
          ) : (
            <div style={{ display: "flex", alignItems: "center", marginTop: 24 }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`${origin}/scalper-logo.png`} width={30} height={30} style={{ marginRight: 12 }} />
              <span style={{ color: "#fff", fontSize: 23, fontWeight: 600 }}>{SITE}</span>
            </div>
          )}
        </div>
      </div>
    ),
    {
      ...SIZE,
      fonts: [
        { name: "Inter", data: reg, weight: 400, style: "normal" },
        { name: "Inter", data: semi, weight: 600, style: "normal" },
        { name: "Inter", data: bold, weight: 700, style: "normal" },
      ],
      headers: { "cache-control": "public, max-age=86400" }, // immutable per-pull; safe to cache
    }
  );
}
