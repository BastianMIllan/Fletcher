// FLETCHER social signature tier — EIP-191 message templates.
//
// These templates are the byte-exact contract with the worker's signed social tier.
// `ts` is epoch milliseconds and must be within +-10 minutes of server time; the
// recovered signer must equal the claimed wallet. Signed posts return verified:true.
// Unsigned requests still work (wallet-claim; identity unverified).
//
// Templates (do not alter spacing or casing):
//   post:           FLETCHER: post <keccak256-hex-of-content> ts <ts>
//   like/follow/…:  FLETCHER: social <action> <target> ts <ts>
//   notifications:  FLETCHER: notifications <wallet> ts <ts>
//
// ASSUMPTION (documented in README): <keccak256-hex-of-content> is the 0x-prefixed
// lowercase keccak-256 of the UTF-8 post text; a slab-only post hashes the empty string.
//
// SIGNED TEXT MUST BE PRE-SANITIZED: the worker stores and renders cleanPostText(text) and
// REJECTS (400) a signed post whose text sanitization would alter — the verified badge only
// ever attests to the exact displayed bytes. Run post text through cleanPostText() below
// (byte-matches the worker's posts.ts implementation) BEFORE building the sign message.

import { keccak_256 } from "@noble/hashes/sha3";

/** Byte-match of the worker's posts.ts cleanPostText: printable chars only (drops control
 *  chars incl. newlines/tabs), collapse space runs, trim, cap at 280. Sign THIS output. */
export function cleanPostText(v: unknown): string {
  if (typeof v !== "string") return "";
  let out = "";
  for (const ch of v) {
    const c = ch.codePointAt(0) ?? 0;
    if (c >= 0x20 && c !== 0x7f) out += ch;
  }
  return out.replace(/ +/g, " ").trim().slice(0, 280);
}

export function keccakHex(text: string): string {
  const digest = keccak_256(new TextEncoder().encode(text));
  let hex = "0x";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}

export type SocialAction = "like" | "follow" | "unfollow";

export function postSignMessage(text: string, ts: number): string {
  return `FLETCHER: post ${keccakHex(text)} ts ${ts}`;
}

export function socialSignMessage(action: SocialAction, target: string, ts: number): string {
  return `FLETCHER: social ${action} ${target} ts ${ts}`;
}

export function notificationsSignMessage(wallet: string, ts: number): string {
  return `FLETCHER: notifications ${wallet} ts ${ts}`;
}
