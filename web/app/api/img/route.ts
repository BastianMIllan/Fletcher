// Image proxy — serves card images from our origin so three.js WebGL textures
// load without cross-origin tainting. Allowlisted to the card CDNs only.
const ALLOWED = ["d1xpxki1g4htqu.cloudfront.net", "cdn.helius-rpc.com", "arweave.net"];

export async function GET(req: Request) {
  const u = new URL(req.url).searchParams.get("u");
  if (!u) return new Response("missing u", { status: 400 });

  let host = "";
  try {
    host = new URL(u).hostname;
  } catch {
    return new Response("bad url", { status: 400 });
  }
  if (!ALLOWED.some((h) => host === h || host.endsWith("." + h))) {
    return new Response("forbidden", { status: 403 });
  }

  try {
    const upstream = await fetch(u, { next: { revalidate: 86400 } });
    if (!upstream.ok) return new Response(`upstream ${upstream.status}`, { status: 502 });
    const buf = await upstream.arrayBuffer();
    return new Response(buf, {
      status: 200,
      headers: {
        "content-type": upstream.headers.get("content-type") ?? "image/png",
        "cache-control": "public, max-age=86400, immutable",
        "access-control-allow-origin": "*",
      },
    });
  } catch {
    return new Response("fetch error", { status: 502 });
  }
}
