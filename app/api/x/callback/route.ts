import { NextResponse } from "next/server";
import { exchangeCodeForIdentity, publicOrigin, signVerified } from "@/lib/x-oauth";

// Step 2 of "Sign in with X": verify state, swap the code for a token, resolve @handle via
// users/me, and hand the VERIFIED identity to the /link page in a short-lived signed cookie.
// No X token is stored — we only needed it for one users/me call.
export async function GET(req: Request): Promise<NextResponse> {
  const url = new URL(req.url);
  const origin = publicOrigin(req); // must byte-match the redirect_uri /api/x/start sent to X
  const fail = (why: string) => {
    const r = NextResponse.redirect(`${origin}/link?x=error`);
    r.cookies.delete("x_oauth");
    console.error(`x oauth callback failed: ${why}`);
    return r;
  };

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookie = req.headers.get("cookie") ?? "";
  const stash = /(?:^|;\s*)x_oauth=([^;]+)/.exec(cookie)?.[1];
  if (!code || !state || !stash) return fail("missing code/state/cookie");
  const [expectedState, verifier] = decodeURIComponent(stash).split(".");
  if (state !== expectedState || !verifier) return fail("state mismatch");

  try {
    const id = await exchangeCodeForIdentity(code, `${origin}/api/x/callback`, verifier);
    const res = NextResponse.redirect(`${origin}/link?x=ok`);
    res.cookies.delete("x_oauth");
    // 15 minutes to click "Link wallet" — plenty, and a stolen cookie alone can't link
    // anything (the wallet signature is still required).
    res.cookies.set("x_verified", signVerified({ ...id, exp: Date.now() + 15 * 60_000 }), {
      httpOnly: true,
      secure: origin.startsWith("https"),
      sameSite: "lax",
      maxAge: 900,
      path: "/api/x",
    });
    return res;
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}
