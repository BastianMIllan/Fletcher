import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // three.quarks + quarks.core are ESM-only; transpile so the client bundle is happy.
  transpilePackages: ["three.quarks", "quarks.core", "pixi.js", "pixi-filters"],
  // Pin the workspace root (a stray lockfile in the home dir confuses inference).
  turbopack: { root: __dirname },
  // Card images in production come from Helius CDN / Arweave (Collector Crypt).
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "cdn.helius-rpc.com" },
      { protocol: "https", hostname: "arweave.net" },
    ],
  },
  // POKEMUSEUM — the museum hide-and-seek game lives on its own service (it's a
  // zero-dep Node server with its own WebSocket at /ws and X-login cookies, so it
  // can't be proxied under a Next path: rewrites don't carry WS upgrades and the
  // OAuth callback is origin-bound). fletcher.cards/Pokemuseum therefore REDIRECTS.
  // When the pokemuseum.fletcher.cards subdomain is attached on Render + DNS, point
  // these at that instead — one-line change. temporary (307) on purpose so the
  // retarget isn't fought by browser-cached permanent redirects.
  async redirects() {
    const GAME = "https://pokemuseum.fletcher.market"; // moved off fletcher.cards (2026-08-30 domain switch); needs pokemuseum.fletcher.market DNS + Render cert
    return ["/Pokemuseum", "/pokemuseum", "/museum"].map((source) => ({
      source,
      destination: GAME,
      permanent: false,
    }));
  },
  // Clean, shareable gacha URLs (e.g. /gacha_pokemon_sealed) that internally
  // resolve to the existing /gacha?cat=&machine= page. Old query URLs still work.
  async rewrites() {
    const map = [
      ["/gacha_pokemon_starter",   "Pokemon",   "pokemon_25"],
      ["/gacha_pokemon_elite",     "Pokemon",   "pokemon_50"],
      ["/gacha_pokemon_sealed",    "Pokemon",   "sealed_80"],
      ["/gacha_pokemon_firegrass", "Pokemon",   "firegrass_100"],
      ["/gacha_pokemon_water",     "Pokemon",   "water_100"],
      ["/gacha_pokemon_legendary", "Pokemon",   "pokemon_250"],
      ["/gacha_pokemon_grail",     "Pokemon",   "pokemon_1000"],
      ["/gacha_onepiece_ocean",    "One Piece", "onepiece_50"],
      ["/gacha_onepiece_gacha",    "One Piece", "onepiece_250"],
    ];
    return map.map(([source, cat, machine]) => ({
      source,
      destination: `/gacha?cat=${encodeURIComponent(cat)}&machine=${machine}`,
    }));
  },
};

export default nextConfig;
