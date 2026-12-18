// Fletcher rip-cinematic render service.
//
// POST /render { secret, data }  ->  records the frontend's /render/rip cinematic for one card
// (headless Chromium via Playwright records the WHOLE page, so every layer — the Three.js pack,
// the Pixi blast, the particle video, the DOM card + shake — is captured exactly as the site plays
// it), transcodes WebM -> MP4 (H.264, X-compatible), and returns the MP4 bytes.
//
// `data` is base64(JSON(card)) — the exact card the bot pulled. The frontend route decodes it and
// drives the real reveal cinematic, then sets window.__RIP_DONE__ when the card has settled.
//
// Renders are SERIALIZED (one at a time): a single Chromium + a WebGL context + ffmpeg is already
// heavy for a small instance, so we queue rather than risk an OOM under a burst of rips.

import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const PORT = Number(process.env.PORT || 10000);
const SECRET = process.env.RENDER_SECRET || "";
const FRONTEND = (process.env.FRONTEND_URL || "https://fletcher.market").replace(/\/+$/, "");
const W = Number(process.env.RENDER_W || 1080);
const H = Number(process.env.RENDER_H || 1350); // 4:5 — the tall X card format
const NAV_TIMEOUT = Number(process.env.RENDER_NAV_MS || 30_000);
const CINEMA_TIMEOUT = Number(process.env.RENDER_MAX_MS || 30_000); // hard cap on the cinematic
const log = (m) => console.log(`[render] ${new Date().toISOString()} ${m}`);

// ---- one shared browser, launched lazily and reused across renders ----
let browserPromise = null;
async function getBrowser() {
  if (browserPromise) {
    const b = await browserPromise;
    if (b.isConnected()) return b;
    browserPromise = null; // died — relaunch
  }
  browserPromise = chromium.launch({
    headless: true,
    args: [
      // Software WebGL (SwiftShader via ANGLE) — there is no GPU on the box, so this is how the
      // Three.js pack renders at all. Iterate here if WebGL comes back blank.
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
      "--enable-webgl",
      "--disable-dev-shm-usage", // /dev/shm is tiny in containers — use /tmp
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--hide-scrollbars",
      "--mute-audio",
      "--autoplay-policy=no-user-gesture-required", // the particle <video> must autoplay
    ],
  });
  const b = await browserPromise;
  log("chromium launched");
  return b;
}

// ---- serialize renders (protects a small instance from concurrent Chromium contexts) ----
let chain = Promise.resolve();
function enqueue(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => {}, () => {}); // keep the chain alive regardless of outcome
  return run;
}

async function renderCard(dataB64) {
  const b = await getBrowser();
  const dir = mkdtempSync(join(tmpdir(), "rip-"));
  let ctx;
  try {
    ctx = await b.newContext({
      viewport: { width: W, height: H },
      deviceScaleFactor: 1,
      recordVideo: { dir, size: { width: W, height: H } },
    });
    const page = await ctx.newPage();
    const url = `${FRONTEND}/render/rip?data=${encodeURIComponent(dataB64)}`;
    log(`navigating ${url.slice(0, 120)}`);
    await page.goto(url, { waitUntil: "load", timeout: NAV_TIMEOUT });
    // The route signals completion once the reveal has settled. If it never does (a slow chunk,
    // a render bug), the timeout still stops us and we transcode whatever was captured.
    await page.waitForFunction(() => window.__RIP_DONE__ === true, { timeout: CINEMA_TIMEOUT }).catch(() => {
      log("cinematic did not signal __RIP_DONE__ before timeout — capturing what played");
    });
    await page.waitForTimeout(500); // let the final frame hold
    await page.close();
    await ctx.close(); // finalizes the .webm
    ctx = undefined;

    const webm = readdirSync(dir).filter((f) => f.endsWith(".webm")).map((f) => join(dir, f))[0];
    if (!webm) throw new Error("no video was recorded");
    const mp4 = join(dir, "out.mp4");
    await transcode(webm, mp4);
    const bytes = readFileSync(mp4);
    log(`rendered ${bytes.length} bytes`);
    return bytes;
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

function transcode(inp, out) {
  return new Promise((resolve, reject) => {
    // H.264 + yuv420p + faststart = the safe, widely-playable profile X wants. 30fps, no audio.
    const ff = spawn("ffmpeg", [
      "-y", "-i", inp,
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
      "-r", "30", "-movflags", "+faststart", "-an", out,
    ]);
    let err = "";
    ff.stderr.on("data", (d) => (err += d.toString()));
    ff.on("error", reject);
    ff.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}: ${err.slice(-400)}`))));
  });
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/healthz" || req.url === "/")) {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  if (req.method === "POST" && (req.url || "").startsWith("/render")) {
    let body = "";
    req.on("data", (d) => {
      body += d;
      if (body.length > 1_000_000) req.destroy(); // card JSON is tiny; anything huge is abuse
    });
    req.on("end", () => {
      let j;
      try {
        j = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("bad json");
        return;
      }
      if (!SECRET || j.secret !== SECRET) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      if (!j.data || typeof j.data !== "string") {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("data (base64 card) required");
        return;
      }
      enqueue(() => renderCard(j.data))
        .then((mp4) => {
          res.writeHead(200, { "content-type": "video/mp4", "content-length": mp4.length });
          res.end(mp4);
        })
        .catch((e) => {
          log(`render error: ${String(e).slice(0, 300)}`);
          res.writeHead(500, { "content-type": "text/plain" });
          res.end(String(e).slice(0, 300));
        });
    });
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

server.listen(PORT, () => log(`render service listening on :${PORT} (frontend ${FRONTEND}, ${W}x${H})`));
