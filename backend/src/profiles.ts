// PUBLIC PROFILE MEDIA — user-owned banner + avatar, pinned to IPFS via Pinata.
// The image NEVER touches our disk: browser -> this worker (base64, hard-capped) ->
// Pinata pinFileToIPFS -> we store ONLY the gateway URL, keyed by wallet (atomic JSON,
// same tmp+rename pattern as every other store). Updates are owner-signed at the route.
//
// Config (worker env): PINATA_JWT (preferred — Pinata dashboard -> API Keys -> JWT),
// or legacy PINATA_API_KEY + PINATA_API_SECRET. Optional PINATA_GATEWAY (defaults to
// gateway.pinata.cloud) for a dedicated gateway domain.

export type ProfileMedia = { banner?: string; avatar?: string; name?: string; bio?: string; updatedAt?: number };

/** Display-text hygiene: strip control chars, collapse whitespace, hard caps. Empty -> undefined
 *  (an empty save CLEARS the field). */
export function cleanProfileText(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return s || undefined;
}

export type ProfileStore = {
  get(wallet: string): ProfileMedia | undefined;
  set(wallet: string, patch: Partial<ProfileMedia>): void;
};

export function profileStore(dataDir: string): ProfileStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const path = `${dataDir}/profiles.json`;
  let m: Record<string, ProfileMedia> = {};
  try {
    if (fs.existsSync(path)) m = JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, ProfileMedia>;
  } catch {
    m = {}; // unreadable -> start clean; media URLs are recoverable (users re-upload)
  }
  const persist = () => {
    const tmp = `${path}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(m, null, 1));
    fs.renameSync(tmp, path);
  };
  return {
    get: (w) => m[w.toLowerCase()],
    set: (w, patch) => {
      const k = w.toLowerCase();
      m[k] = { ...m[k], ...patch, updatedAt: Date.now() };
      persist();
    },
  };
}

// Decoded-size caps: a banner is a wide hero (client downscales before upload), an
// avatar is a small square. Base64 inflates ~33%, so the JSON body stays well under 8MB.
const MAX_BYTES: Record<"banner" | "avatar", number> = { banner: 4 * 1024 * 1024, avatar: 1_500_000 };

const MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** The decoded bytes must LOOK like the claimed image type — magic-number sniff, so the
 *  route can never pin arbitrary files under an image mime. */
function sniffOk(buf: Buffer, mime: string): boolean {
  if (buf.length < 12) return false;
  switch (mime) {
    case "image/jpeg":
      return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case "image/png":
      return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    case "image/gif":
      return buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38;
    case "image/webp":
      return buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
    default:
      return false;
  }
}

export function pinataConfigured(): boolean {
  return !!(process.env.PINATA_JWT || (process.env.PINATA_API_KEY && process.env.PINATA_API_SECRET));
}

/** Pin one profile image to Pinata. Throws with a human message on any refusal —
 *  the route surfaces it as a 400. */
export async function pinProfileImage(input: {
  wallet: string;
  kind: "banner" | "avatar";
  data: string; // base64, no data: prefix
  mime: string;
}): Promise<{ url: string }> {
  if (!pinataConfigured()) throw new Error("profile media isn't configured yet (PINATA_JWT missing on the worker)");
  const ext = MIME_EXT[input.mime];
  if (!ext) throw new Error("unsupported image type — use JPEG, PNG, WebP or GIF");
  if (typeof input.data !== "string" || input.data.length > MAX_BYTES[input.kind] * 1.45) {
    throw new Error(`image too large — ${input.kind} cap is ${Math.round(MAX_BYTES[input.kind] / 1024 / 1024 * 10) / 10}MB`);
  }
  const buf = Buffer.from(input.data, "base64");
  if (buf.length === 0) throw new Error("empty image");
  if (buf.length > MAX_BYTES[input.kind]) {
    throw new Error(`image too large — ${input.kind} cap is ${Math.round(MAX_BYTES[input.kind] / 1024 / 1024 * 10) / 10}MB`);
  }
  if (!sniffOk(buf, input.mime)) throw new Error("file content doesn't match its image type");

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buf)], { type: input.mime }), `${input.kind}.${ext}`);
  form.append("pinataMetadata", JSON.stringify({ name: `fletcher-${input.kind}-${input.wallet.toLowerCase()}` }));
  const jwt = process.env.PINATA_JWT;
  const headers: Record<string, string> = jwt
    ? { Authorization: `Bearer ${jwt}` }
    : { pinata_api_key: process.env.PINATA_API_KEY!, pinata_secret_api_key: process.env.PINATA_API_SECRET! };
  const res = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
    method: "POST",
    headers,
    body: form,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 120);
    throw new Error(`Pinata refused the upload (${res.status}): ${detail}`);
  }
  const j = (await res.json()) as { IpfsHash?: string };
  if (!j.IpfsHash) throw new Error("Pinata returned no hash");
  const gw = process.env.PINATA_GATEWAY || "gateway.pinata.cloud";
  return { url: `https://${gw}/ipfs/${j.IpfsHash}` };
}
