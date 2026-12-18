import type { Metadata, Viewport } from "next";
import { Archivo_Black, Inter, JetBrains_Mono, Orbitron } from "next/font/google";
import "./globals.css";
import "./collector.css";
import { Providers } from "@/components/providers";
import WalletProvider from "@/components/WalletProvider";
import Nav from "@/components/Nav";
import MaintenanceBanner from "@/components/MaintenanceBanner";
import Footer from "@/components/Footer";
import MobileTabBar from "@/components/MobileTabBar";
import RevealOverlay from "@/components/RevealOverlay";
import XLinkPrompt from "@/components/XLinkPrompt";
import BackgroundParticles from "@/components/BackgroundParticles";

/* Phone-app viewport: edge-to-edge behind the notch (viewport-fit=cover, safe
   areas are handled in CSS), no accidental pinch/double-tap zoom, dark chrome. */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#000000",
};

/* Heavy black grotesque wordmark (Robinhood-chain look) for display + logo; clean
   Inter for body; JetBrains for tabular/mono. Archivo Black is single-weight (400)
   but reads as a 900 — every --font-display heading inherits that heft. */
const display = Archivo_Black({ subsets: ["latin"], weight: "400", variable: "--font-display", display: "swap" });
const body = Inter({ subsets: ["latin"], variable: "--font-body", display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], variable: "--font-mono", display: "swap" });
/* sci-fi HUD numerals — the battle arena's price readout */
const tech = Orbitron({ subsets: ["latin"], weight: ["700", "900"], variable: "--font-tech", display: "swap" });

export const metadata: Metadata = {
  title: "FLETCHER | Robinhood's first real-asset TCG gacha",
  description:
    "Fletcher brings collector liquidity on-chain — the first real-asset trading-card gacha on Robinhood Chain. Rip packs and win authentic graded cards, each backed 1:1 by the real slab in the vault.",
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL || "https://fletcher.market"),
  openGraph: {
    title: "FLETCHER | Robinhood's first real-asset TCG gacha",
    description:
      "The first real-asset TCG gacha on Robinhood Chain, bringing collector liquidity on-chain. Win authentic graded cards, backed 1:1 by the real slab.",
    url: "/",
    siteName: "FLETCHER",
    type: "website",
    images: [{ url: "/og-v2.jpg", width: 1200, height: 600, alt: "FLETCHER — real-asset TCG gacha on Robinhood Chain" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "FLETCHER | Robinhood's first real-asset TCG gacha",
    description:
      "The first real-asset TCG gacha on Robinhood Chain, bringing collector liquidity on-chain. Win authentic graded cards, backed 1:1 by the real slab.",
    images: ["/og-v2.jpg"],
  },
  /* installed-to-home-screen behavior (iOS reads these, Android reads the manifest) */
  appleWebApp: { capable: true, statusBarStyle: "black-translucent", title: "FLETCHER" },
  formatDetection: { telephone: false },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className={`${display.variable} ${body.variable} ${mono.variable} ${tech.variable}`}>
        <div className="sc-bg-fx" />
        <div className="sc-bg-grid" />
        <BackgroundParticles />
        <WalletProvider>
          <Providers>
            <MaintenanceBanner />
            <div className="sc-shell">
              <Nav />
              <main>{children}</main>
              <Footer />
            </div>
            <MobileTabBar />
            <RevealOverlay />
            <XLinkPrompt />
          </Providers>
        </WalletProvider>
      </body>
    </html>
  );
}
