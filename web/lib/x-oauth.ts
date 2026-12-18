// Server-only helpers for "Sign in with X" (OAuth 2.0 + PKCE) and the short-lived signed
// cookie that carries the VERIFIED X identity between the callback and the link POST.
//
// Identity model: X login proves "this browser owns @handle"; the wallet signature (made on
// the /link page) proves "this browser owns the wallet". Only the combination — forwarded
// server-side with XBOT_LINK_SECRET — may write a link into the worker's store.

import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const X_AUTHORIZE = "https://x.com/i/oauth2/authorize";
export const X_TOKEN = "https://api.x.com/2/oauth2/token";
export const X_ME = "https://api.x.com/2/users/me";

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The PUBLIC origin of this request. Behind Render's proxy the raw req.url host is the
 *  internal one (localhost:10000) — X would reject that redirect_uri — so trust the
 *  forwarded headers first and fall back to the URL only in local dev. */
export function publicOrigin(req: Request): string {
  const first = (v: string | null) => v?.split(",")[0]?.trim();
  const host = first(req.headers.get("x-forwarded-host")) ?? first(req.headers.get("host"));
  if (host && !/^localhost:10000$/.test(host)) {
    const proto = first(req.headers.get("x-forwarded-proto")) ?? (host.startsWith("localhost") ? "http" : "https");
    return `${proto}://${host}`;
  }
  return new URL(req.url).origin;
}

function secret(): string {
  const s = process.env.XBOT_LINK_SECRET;
  if (!s) throw new Error("XBOT_LINK_SECRET unset — X linking is not configured");
  return s;
}

/** PKCE pair: the verifier rides an httpOnly cookie, the challenge goes to X. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(48));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

export type XVerified = { xUserId: string; handle: string; exp: number };

/** HMAC-signed cookie payload — the callback writes it, /api/x/me and /api/x/link read it. */
export function signVerified(v: XVerified): string {
  const payload = b64url(Buffer.from(JSON.stringify(v)));
  const mac = createHmac("sha256", secret()).update(payload).digest("hex");
  return `${payload}.${mac}`;
}

export function readVerified(cookie: string | undefined): XVerified | null {
  if (!cookie) return null;
  const [payload, mac] = cookie.split(".");
  if (!payload || !mac) return null;
  const expected = createHmac("sha256", secret()).update(payload).digest("hex");
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const v = JSON.parse(Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString()) as XVerified;
    return v.exp > Date.now() ? v : null;
  } catch {
    return null;
  }
}

/** Exchange the OAuth code for a token and resolve the verified X identity. */
export async function exchangeCodeForIdentity(code: string, redirectUri: string, verifier: string): Promise<{ xUserId: string; handle: string }> {
  const clientId = process.env.X_OAUTH_CLIENT_ID;
  if (!clientId) throw new Error("X_OAUTH_CLIENT_ID unset");
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  // Confidential clients ("Web App" type in the X dev portal) must ALSO send Basic auth.
  if (process.env.X_OAUTH_CLIENT_SECRET) {
    headers.authorization = "Basic " + Buffer.from(`${clientId}:${process.env.X_OAUTH_CLIENT_SECRET}`).toString("base64");
  }
  const tr = await fetch(X_TOKEN, { method: "POST", headers, body: form });
  if (!tr.ok) throw new Error(`X token exchange ${tr.status}: ${(await tr.text()).slice(0, 200)}`);
  const tok = (await tr.json()) as { access_token?: string };
  if (!tok.access_token) throw new Error("X token exchange returned no access token");

  const mr = await fetch(X_ME, { headers: { authorization: `Bearer ${tok.access_token}` } });
  if (!mr.ok) throw new Error(`X users/me ${mr.status}`);
  const me = (await mr.json()) as { data?: { id?: string; username?: string } };
  if (!me.data?.id || !me.data.username) throw new Error("X users/me returned no identity");
  return { xUserId: me.data.id, handle: me.data.username };
}

// Canonical wallet-auth messages — MUST byte-match fletcher-backend/src/xbot.ts.
export const xLinkMessage = (handle: string, wallet: string, ts: number) =>
  `FLETCHER: link X @${handle} to ${wallet.toLowerCase()} ts ${ts}`;
export const xUnlinkMessage = (wallet: string, ts: number) => `FLETCHER: unlink X from ${wallet.toLowerCase()} ts ${ts}`;
