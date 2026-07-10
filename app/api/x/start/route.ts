import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { pkcePair, publicOrigin, X_AUTHORIZE } from "@/lib/x-oauth";

// Step 1 of "Sign in with X": stash the PKCE verifier + CSRF state in an httpOnly cookie and
// bounce the browser to X's consent screen. Scopes are read-only identity (tweet.read is
// required by X for users/me); the app never tweets as the user — the BOT account replies.
export async function GET(req: Request): Promise<NextResponse> {
  const clientId = process.env.X_OAUTH_CLIENT_ID;
  if (!clientId) return NextResponse.json({ error: "X linking not configured (X_OAUTH_CLIENT_ID unset)" }, { status: 503 });

  const origin = publicOrigin(req); // proxy-aware: fletcher.cards, never Render's localhost:10000
  const redirectUri = `${origin}/api/x/callback`;
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(16).toString("hex");

  const url = new URL(X_AUTHORIZE);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", "tweet.read users.read");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");

  const res = NextResponse.redirect(url);
  res.cookies.set("x_oauth", `${state}.${verifier}`, { httpOnly: true, secure: origin.startsWith("https"), sameSite: "lax", maxAge: 600, path: "/api/x" });
  return res;
}
