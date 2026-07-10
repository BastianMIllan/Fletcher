import type { MetadataRoute } from "next";

/* Web app manifest — lets phones "Add to Home Screen" and launch SCALPERS as a
   standalone full-screen app (no browser chrome), which is the native-app feel. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "SCALPERS",
    short_name: "SCALPERS",
    description: "Rip packs, win real graded cards — backed 1:1 by the slab in the vault.",
    start_url: "/gacha",
    display: "standalone",
    orientation: "portrait",
    background_color: "#06070d",
    theme_color: "#06070d",
    icons: [
      { src: "/icon.png", sizes: "512x512", type: "image/png" },
      { src: "/apple-icon.png", sizes: "180x180", type: "image/png" },
    ],
  };
}
