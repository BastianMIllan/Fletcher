import { ImageResponse } from "next/og";

// Renders the gacha-reveal look as a static PNG for the X bot to attach to its result tweet:
// the card on the left (tilted, glow + drop shadow over a green ambient field) and the data
// panel on the right (rarity, name, insured value, grade, ownership, mint) — mirroring
// components/RevealOverlay.tsx and the site's black + #9aff00 theme (Archivo Black display).
// Satori (next/og) rasterizes server-side; no headless browser.

export const runtime = "nodejs";

const SIZE = { width: 1200, height: 675 };
const ACCENT = "#9aff00"; // the FLETCHER green — the ONLY accent (per the UI rules)
const DIM = "#8b93a7";
const HAIRLINE = "#1c2413"; // green-tinted divider, reads as the app's dark panel borders

// Fetch a Google Font once per cold start (Satori needs explicit font data). Cached in-module.
const fontCache = new Map<string, ArrayBuffer>();
async function font(family: string, weight: number): Promise<ArrayBuffer> {
  const key = `${family}:${weight}`;
  const hit = fontCache.get(key);
  if (hit) return hit;
  const css = await (
    await fetch(`https://fonts.googleapis.com/css2?family=${family.replace(/ /g, "+")}:wght@${weight}`, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(6000),
    })
  ).text();
  const url = /src: url\((.+?)\) format/.exec(css)?.[1];
  if (!url) throw new Error("font css parse failed");
  const data = await (await fetch(url, { signal: AbortSignal.timeout(6000) })).arrayBuffer();
  fontCache.set(key, data);
  return data;
}

// Pre-fetch the card image OURSELVES (bounded timeout) and inline it as a data URL, so Satori never
// does an uncontrolled fetch that can 500 the ENTIRE composite when a CC/Solana image URL is slow or
// down. On any failure we return "" and the render falls back to the placeholder slab — the tweet
// still gets a valid branded composite instead of degrading to a text-only post (the bug this fixes).
async function inlineImage(url: string, timeoutMs = 5000): Promise<string> {
  if (!url) return "";
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) return "";
    const ct = r.headers.get("content-type") || "image/png";
    if (!ct.startsWith("image/")) return "";
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 4_500_000 || buf.length === 0) return ""; // keep the composite light / skip empties
    return `data:${ct};base64,${buf.toString("base64")}`;
  } catch {
    return ""; // timeout / network / abort — fall back to the placeholder, never 500 the composite
  }
}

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
  // SLAB DRAW extras: the winner's FLETCHPAL, pinned over the slab corner (id + art required,
  // type/multiplier optional). Absent for ordinary (non-giveaway) result tweets.
  const palId = p.get("pal") || "";
  const palImg = p.get("palimg") || "";
  const palType = p.get("paltype") || "";
  const palMult = p.get("palmult") || "";

  const row = (label: string, value: string, opts: { mono?: boolean; accent?: boolean } = {}) => (
    <div key={label} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "14px 0", borderBottom: `1px solid ${HAIRLINE}` }}>
      <span style={{ color: DIM, fontSize: 22 }}>{label}</span>
      <span style={{ color: opts.accent ? ACCENT : "#fff", fontSize: 23, fontWeight: 600, fontFamily: opts.mono ? "monospace" : "Inter" }}>{value}</span>
    </div>
  );

  // Flat list (NOT a React Fragment) — Satori only stacks direct flex children, so a fragment
  // of rows collapses onto one line. Build the rows as an array and render the array.
  const fields: [string, string, { mono?: boolean; accent?: boolean }][] = [
    ["Insured value", insured ? `$${Number(insured).toLocaleString()}` : "—", { accent: true }],
    ["Grade", grade, {}],
  ];
  if (soldUsd) {
    fields.push(["Sold for", `$${Number(soldUsd).toLocaleString()} USDC`, { accent: true }]);
  } else {
    fields.push(["You hold", "Robinhood · Mirror NFT", {}], ["Backed by", "Collector Crypt Vault", {}]);
    if (token) fields.push(["Robinhood token", `#${token}`, { mono: true }]);
  }

  const [reg, semi, bold, display, imgData, palImgData] = await Promise.all([
    font("Inter", 400),
    font("Inter", 600),
    font("Inter", 700),
    font("Archivo Black", 400),
    inlineImage(img),
    // a cold IPFS gateway measures ~4-5s — give the Pal art real headroom so the inset never
    // silently drops off a tweet (the composite as a whole still renders without it)
    palId && palImg ? inlineImage(palImg, 9000) : Promise.resolve(""),
  ]);

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          background: "#050505",
          // the app's backdrop: faint green grid + ambient green glow pools on black
          backgroundImage:
            "linear-gradient(rgba(154,255,0,0.045) 1px, transparent 1px), linear-gradient(90deg, rgba(154,255,0,0.045) 1px, transparent 1px), " +
            "radial-gradient(420px 420px at 20% 40%, rgba(154,255,0,0.30), transparent 70%), " +
            "radial-gradient(320px 320px at 72% 80%, rgba(154,255,0,0.16), transparent 70%), " +
            "radial-gradient(240px 240px at 88% 18%, rgba(154,255,0,0.10), transparent 70%)",
          backgroundSize: "44px 44px, 44px 44px, 100% 100%, 100% 100%, 100% 100%",
          padding: 56,
          fontFamily: "Inter",
        }}
      >
        {/* LEFT — the card, tilted with a drop shadow + green glow */}
        <div style={{ width: 470, display: "flex", alignItems: "center", justifyContent: "center" }}>
          {imgData ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={imgData}
              width={380}
              height={540}
              style={{
                transform: "rotate(-4deg)",
                filter: "drop-shadow(0 26px 48px rgba(0,0,0,0.65)) drop-shadow(0 0 46px rgba(154,255,0,0.28))",
                // contain (not cover) shows the WHOLE slab — label + card — never cropped
                objectFit: "contain",
              }}
            />
          ) : (
            <div style={{ width: 380, height: 540, borderRadius: 16, background: "#0d1206", display: "flex" }} />
          )}
        </div>

        {/* WINNER'S PAL — pinned over the slab's lower-right corner on slab-draw tweets. The
            same lime frame as the mint ticket's art window; label carries id, type and the
            rarity multiplier so the image alone tells the whole story. */}
        {palImgData ? (
          <div
            style={{
              position: "absolute",
              left: 322,
              top: 402,
              width: 204,
              display: "flex",
              flexDirection: "column",
              borderRadius: 18,
              border: `4px solid ${ACCENT}`,
              overflow: "hidden",
              background: "#0a0d17",
              boxShadow: "0 20px 44px rgba(0,0,0,0.75), 0 0 34px rgba(154,255,0,0.30)",
            }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={palImgData} width={196} height={158} style={{ objectFit: "cover", objectPosition: "top" }} />
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", padding: "7px 8px 9px" }}>
              <span style={{ color: ACCENT, fontSize: 17, fontWeight: 700, letterSpacing: 0.5 }}>
                WINNER&apos;S PAL #{palId}
              </span>
              {(palType || palMult) && (
                <span style={{ color: DIM, fontSize: 14, fontWeight: 600, letterSpacing: 1.5, textTransform: "uppercase", marginTop: 2 }}>
                  {[palType, palMult ? `×${palMult}` : ""].filter(Boolean).join(" · ")}
                </span>
              )}
            </div>
          </div>
        ) : null}

        {/* RIGHT — the data panel */}
        <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center", paddingLeft: 24 }}>
          <div style={{ display: "flex" }}>
            <span
              style={{
                textTransform: "uppercase",
                letterSpacing: 2,
                fontSize: 16,
                fontWeight: 700,
                color: ACCENT,
                border: `1px solid ${ACCENT}`,
                background: "rgba(154,255,0,0.10)",
                borderRadius: 999,
                padding: "6px 16px",
              }}
            >
              {rarity}
            </span>
          </div>
          {/* Archivo Black — the site's display face (single-weight, reads as a 900) */}
          <div style={{ display: "flex", fontSize: 42, fontFamily: "Archivo Black", color: "#fff", marginTop: 18, lineHeight: 1.12, textTransform: "uppercase" }}>{name}</div>
          <div style={{ display: "flex", color: DIM, fontSize: 24, marginTop: 8 }}>{sub}</div>

          <div style={{ display: "flex", flexDirection: "column", marginTop: 26, borderTop: `1px solid ${HAIRLINE}` }}>
            {fields.map(([l, v, o]) => row(l, v, o))}
          </div>

          {/* Footer: the FLETCHER wordmark (1257x209 source — keep the ~6:1 ratio) */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 26 }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`${origin}/fletcher-wordmark.png`} width={217} height={36} />
            {soldUsd ? (
              <span style={{ color: ACCENT, fontSize: 20, fontWeight: 600 }}>Instantly sold — paid to your wallet</span>
            ) : (
              <span style={{ color: DIM, fontSize: 19 }}>fletcher.market</span>
            )}
          </div>
        </div>
      </div>
    ),
    {
      ...SIZE,
      fonts: [
        { name: "Inter", data: reg, weight: 400, style: "normal" },
        { name: "Inter", data: semi, weight: 600, style: "normal" },
        { name: "Inter", data: bold, weight: 700, style: "normal" },
        { name: "Archivo Black", data: display, weight: 400, style: "normal" },
      ],
      headers: { "cache-control": "public, max-age=86400" }, // immutable per-pull; safe to cache
    }
  );
}
