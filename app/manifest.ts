import type { MetadataRoute } from "next";

/* Web app manifest — lets phones "Add to Home Screen" and launch FLETCHER as a
   standalone full-screen app (no browser chrome), which is the native-app feel. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "FLETCHER",
    short_name: "FLETCHER",
    description: "Robinhood's first real-asset TCG gacha. Bringing collector liquidity on-chain.",
    start_url: "/gacha",
    display: "standalone",
    orientation: "portrait",
    background_color: "#000000",
    theme_color: "#000000",
    icons: [
      { src: "/icon.png", sizes: "512x512", type: "image/png" },
      { src: "/apple-icon.png", sizes: "180x180", type: "image/png" },
    ],
  };
}
