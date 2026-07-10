import type { Metadata, Viewport } from "next";
import { Space_Grotesk, Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import "./collector.css";
import { Providers } from "@/components/providers";
import WalletProvider from "@/components/WalletProvider";
import Nav from "@/components/Nav";
import Footer from "@/components/Footer";
import MobileTabBar from "@/components/MobileTabBar";
import RevealOverlay from "@/components/RevealOverlay";
import XLinkPrompt from "@/components/XLinkPrompt";

/* Phone-app viewport: edge-to-edge behind the notch (viewport-fit=cover, safe
   areas are handled in CSS), no accidental pinch/double-tap zoom, dark chrome. */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#06070d",
};

const display = Space_Grotesk({ subsets: ["latin"], variable: "--font-display", display: "swap" });
const body = Inter({ subsets: ["latin"], variable: "--font-body", display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], variable: "--font-mono", display: "swap" });

export const metadata: Metadata = {
  title: "SCALPERS — Rip packs, win real graded cards",
  description:
    "Open digital packs and win authentic PSA & CGC graded cards — each one backed 1:1 by the real slab held in the vault. Pay in USDC, hold your card as an NFT, or instant-sell it back for cash in minutes.",
  metadataBase: new URL("https://scalpers.rip"),
  openGraph: {
    title: "SCALPERS — Rip packs, win real graded cards",
    description:
      "Win authentic PSA & CGC graded cards, backed 1:1 by the real slab. Pay in USDC, keep it or instant-sell back for cash.",
    url: "/",
    siteName: "SCALPERS",
    type: "website",
    images: [{ url: "/og.png", width: 1536, height: 1024, alt: "SCALPERS — authentic PSA & CGC graded cards and sealed packs" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "SCALPERS — Rip packs, win real graded cards",
    description:
      "Win authentic PSA & CGC graded cards, backed 1:1 by the real slab. Pay in USDC, keep it or instant-sell back for cash.",
    images: ["/og.png"],
  },
  /* installed-to-home-screen behavior (iOS reads these, Android reads the manifest) */
  appleWebApp: { capable: true, statusBarStyle: "black-translucent", title: "SCALPERS" },
  formatDetection: { telephone: false },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className={`${display.variable} ${body.variable} ${mono.variable}`}>
        <div className="sc-bg-fx" />
        <div className="sc-bg-grid" />
        <WalletProvider>
          <Providers>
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
