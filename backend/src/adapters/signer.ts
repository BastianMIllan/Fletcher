// Solana signer abstraction. The CC buy flow returns a partially-signed
// transaction (USDC transfer from the player); our treasury must add its
// signature. This interface lets a throwaway keypair sign on devnet today and
// Turnkey's policy-gated MPC key sign in production — same call site.

import { Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";

export interface Signer {
  /** base58 public key of the signing wallet (the CC `playerAddress`). */
  readonly address: string;
  /** Sign a base64 transaction (versioned or legacy) and return it base64. */
  signBase64Transaction(b64: string): Promise<string>;
}

/** Devnet/testing signer backed by a local keypair. NEVER use for mainnet funds. */
export class LocalKeypairSigner implements Signer {
  readonly address: string;
  private readonly kp: Keypair;

  constructor(secretKey: Uint8Array) {
    this.kp = Keypair.fromSecretKey(secretKey);
    this.address = this.kp.publicKey.toBase58();
  }

  async signBase64Transaction(b64: string): Promise<string> {
    const raw = Buffer.from(b64, "base64");
    try {
      const vt = VersionedTransaction.deserialize(raw);
      vt.sign([this.kp]);
      return Buffer.from(vt.serialize()).toString("base64");
    } catch {
      const t = Transaction.from(raw);
      t.partialSign(this.kp);
      return t.serialize({ requireAllSignatures: false }).toString("base64");
    }
  }
}

/**
 * Stamps a Turnkey request body with the P-256 API key (the `X-Stamp` header).
 * This is the only credential-dependent part — in production pass
 * `new ApiKeyStamper({ apiPublicKey, apiPrivateKey }).stamp` from
 * `@turnkey/api-key-stamper`; the rest of the signer is provider-agnostic.
 */
export type TurnkeyStamper = (body: string) => Promise<{ stampHeaderName: string; stampHeaderValue: string }>;

export type TurnkeyConfig = {
  /** Turnkey organization id. */
  organizationId: string;
  /** The wallet account to sign with — its Solana address (base58) + Turnkey key id. */
  address: string; // base58 Solana pubkey of the treasury account
  signWith: string; // Turnkey private-key / wallet-account id that holds it
  /** Request stamper (policy-gated P-256 API key). */
  stamp: TurnkeyStamper;
  baseUrl?: string; // defaults to Turnkey's API
};

/**
 * Production signer: Turnkey policy-gated MPC. Adds the treasury's ed25519 signature
 * to a CC buy transaction via Turnkey's `sign_raw_payload` (the per-tx / daily caps +
 * allow-list live in the Turnkey policy, not in this process). Same call site as
 * {@link LocalKeypairSigner}; swap one for the other in `wire.live.ts`.
 *
 * ⚠️ Untested end-to-end here (needs Turnkey creds). The flow is: serialize the tx
 * message → Turnkey signs the raw bytes (ed25519, no hashing) → splice the 64-byte
 * signature back onto the tx for our pubkey. Validate against a Turnkey sandbox org
 * before mainnet.
 */
export class TurnkeySigner implements Signer {
  readonly address: string;
  private readonly cfg: TurnkeyConfig;
  private readonly base: string;

  constructor(cfg: TurnkeyConfig) {
    this.cfg = cfg;
    this.address = cfg.address;
    this.base = cfg.baseUrl ?? "https://api.turnkey.com";
  }

  async signBase64Transaction(b64: string): Promise<string> {
    const raw = Buffer.from(b64, "base64");
    const pubkey = new PublicKey(this.address);
    try {
      const vt = VersionedTransaction.deserialize(raw);
      const sig = await this.signRaw(vt.message.serialize());
      vt.addSignature(pubkey, sig);
      return Buffer.from(vt.serialize()).toString("base64");
    } catch {
      const t = Transaction.from(raw);
      const sig = await this.signRaw(t.serializeMessage());
      t.addSignature(pubkey, Buffer.from(sig));
      return t.serialize({ requireAllSignatures: false }).toString("base64");
    }
  }

  /** Sign raw message bytes with the Turnkey-held ed25519 key; returns the 64-byte sig. */
  private async signRaw(message: Uint8Array): Promise<Uint8Array> {
    const body = JSON.stringify({
      type: "ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2",
      organizationId: this.cfg.organizationId,
      parameters: {
        signWith: this.cfg.signWith,
        payload: Buffer.from(message).toString("hex"),
        encoding: "PAYLOAD_ENCODING_HEXADECIMAL",
        hashFunction: "HASH_FUNCTION_NOT_APPLICABLE", // ed25519 signs the raw bytes
      },
      timestampMs: `${Date.now()}`,
    });
    const stamp = await this.cfg.stamp(body);
    const res = await fetch(`${this.base}/public/v1/submit/sign_raw_payload`, {
      method: "POST",
      headers: { "content-type": "application/json", [stamp.stampHeaderName]: stamp.stampHeaderValue },
      body,
    });
    if (!res.ok) throw new Error(`Turnkey sign failed ${res.status}: ${await res.text()}`);
    const j = (await res.json()) as { activity: { result: { signRawPayloadResult: { r: string; s: string } } } };
    const { r, s } = j.activity.result.signRawPayloadResult;
    return Buffer.from(r + s, "hex"); // ed25519 signature = r||s (64 bytes)
  }
}
