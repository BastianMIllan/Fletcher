"use client";

// FLETCHPALS mint cinematic — a three.js overlay that plays ONLY after a mint receipt is
// CONFIRMED on-chain (status "success", token ids parsed from the Transfer logs — never on a
// hope). The sealed Pal card materializes bound in three gold rings, the rings shatter into a
// particle burst, the card flips to its sealed face and the minted ids land on screen.
//
// Design constraints:
//  - Rarity is SECRET until sellout, so the reveal shows the sealed card (the same art the
//    tokenURI placeholder serves) — never a beast, never a tier.
//  - The scene floats over the page on a translucent scrim (house rule: cinematics play over
//    the page, not on a black wall).
//  - Scene metals are artifact-gold to match the sealed card; DOM text/CTAs stay on the app's
//    lime accent. Deliberate two-tone.
//  - three.js is imported dynamically on mount so it never weighs the initial bundle.
//  - Any click before the reveal SKIPS to the reveal (never straight to closed) — the minted-ids
//    frame is the receipt, everyone sees it. prefers-reduced-motion jumps there instantly.
//  - Every GPU resource is disposed on unmount; rAF is cancelled.

import { useEffect, useRef, useState } from "react";
import Link from "next/link";

type Phase = "binding" | "revealed";

const GOLD = 0xf3c554;
const GOLD_DEEP = 0xb8860b;

export default function MintRevealFX({ ids, onClose }: { ids: number[]; onClose: () => void }) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const skipRef = useRef<() => void>(() => {});
  const [phase, setPhase] = useState<Phase>("binding");
  const [flash, setFlash] = useState(false);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;
    let raf = 0;
    let cleanupScene: (() => void) | null = null;

    void (async () => {
      const THREE = await import("three");
      if (disposed || !mountRef.current) return;

      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const W = () => mount.clientWidth;
      const H = () => mount.clientHeight;

      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(W(), H());
      renderer.domElement.style.position = "absolute";
      renderer.domElement.style.inset = "0";
      mount.appendChild(renderer.domElement);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(45, W() / H(), 0.1, 50);
      camera.position.set(0, 0, 7.2);

      scene.add(new THREE.AmbientLight(0xffffff, 0.55));
      const key = new THREE.PointLight(GOLD, 60, 30);
      key.position.set(3, 2.5, 4);
      scene.add(key);
      const rim = new THREE.PointLight(0x6a7cff, 25, 30);
      rim.position.set(-4, -2, 3);
      scene.add(rim);

      // ---- the sealed card: SQUARE (the art is 1:1) and both faces wear the SEAL — the
      // cracked-stone Fletcher F. The montage spins REAL art from the public pool across the
      // front during the reveal, then locks back onto the seal (the id->art assignment doesn't
      // exist until sellout — that's the committed-provenance promise).
      const loader = new THREE.TextureLoader();
      const srgb = (t: InstanceType<typeof THREE.Texture>) => {
        t.colorSpace = THREE.SRGBColorSpace;
        return t;
      };
      const seal = srgb(loader.load("/mint/pal-sealed.jpg"));
      const previews = Array.from({ length: 10 }, (_, i) =>
        srgb(loader.load(`/mint/preview/p${String(i + 1).padStart(2, "0")}.jpg`)),
      );

      const sideMat = new THREE.MeshStandardMaterial({ color: GOLD_DEEP, metalness: 0.8, roughness: 0.35 });
      // the FRONT face swaps maps during the montage; the back stays sealed
      const frontMat = new THREE.MeshStandardMaterial({ map: seal, metalness: 0.25, roughness: 0.5 });
      const backMat = new THREE.MeshStandardMaterial({ map: seal, metalness: 0.25, roughness: 0.5 });
      const cardGeo = new THREE.BoxGeometry(2.55, 2.55, 0.07);
      const cardMats = [sideMat, sideMat, sideMat, sideMat, frontMat, backMat];

      // 1 card solo, 2–3 fanned, more = one card + a DOM x-count badge
      const cardCount = Math.min(ids.length, 3);
      const cards: InstanceType<typeof THREE.Mesh>[] = [];
      const cardRoot = new THREE.Group();
      for (let i = 0; i < cardCount; i++) {
        const m = new THREE.Mesh(cardGeo, cardMats);
        const off = cardCount === 1 ? 0 : i - (cardCount - 1) / 2;
        m.position.set(off * 1.35, 0, -Math.abs(off) * 0.4);
        m.userData.baseRotZ = off * -0.12;
        m.rotation.y = Math.PI; // back to camera until the reveal flip
        cardRoot.add(m);
        cards.push(m);
      }
      cardRoot.scale.setScalar(0.001);
      scene.add(cardRoot);

      // ---- binding rings ----
      const ringGeo = new THREE.TorusGeometry(2.35, 0.035, 12, 96);
      const ringMat = new THREE.MeshStandardMaterial({
        color: GOLD,
        emissive: GOLD,
        emissiveIntensity: 0.9,
        metalness: 0.9,
        roughness: 0.2,
        transparent: true,
      });
      const rings = [0, 1, 2].map((i) => {
        const r = new THREE.Mesh(ringGeo, ringMat.clone());
        r.rotation.set((i * Math.PI) / 3.2, (i * Math.PI) / 2.4, 0);
        scene.add(r);
        return r;
      });

      // ---- particles: rising embers (always) + the shatter burst (fired once) ----
      const emberN = 320;
      const emberPos = new Float32Array(emberN * 3);
      for (let i = 0; i < emberN; i++) {
        emberPos[i * 3] = (Math.random() - 0.5) * 12;
        emberPos[i * 3 + 1] = -4 + Math.random() * 9;
        emberPos[i * 3 + 2] = -2 + Math.random() * 3;
      }
      const emberGeo = new THREE.BufferGeometry();
      emberGeo.setAttribute("position", new THREE.BufferAttribute(emberPos, 3));
      const emberMat = new THREE.PointsMaterial({
        color: GOLD,
        size: 0.035,
        transparent: true,
        opacity: 0.75,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const embers = new THREE.Points(emberGeo, emberMat);
      scene.add(embers);

      const burstN = 650;
      const burstPos = new Float32Array(burstN * 3);
      const burstVel = new Float32Array(burstN * 3);
      for (let i = 0; i < burstN; i++) {
        const th = Math.random() * Math.PI * 2;
        const ph = Math.acos(2 * Math.random() - 1);
        const sp = 2.4 + Math.random() * 4.5;
        burstVel[i * 3] = Math.sin(ph) * Math.cos(th) * sp;
        burstVel[i * 3 + 1] = Math.sin(ph) * Math.sin(th) * sp;
        burstVel[i * 3 + 2] = Math.cos(ph) * sp * 0.6;
      }
      const burstGeo = new THREE.BufferGeometry();
      burstGeo.setAttribute("position", new THREE.BufferAttribute(burstPos, 3));
      const burstMat = new THREE.PointsMaterial({
        color: 0xffe9a8,
        size: 0.05,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const burst = new THREE.Points(burstGeo, burstMat);
      scene.add(burst);

      // ---- timeline ----
      // 0–1.0 materialize · 1.0–2.4 bound · 2.4–2.9 shatter · 2.4–3.4 flip ·
      // 3.4–5.2 art montage (slot machine over real pool art) · 5.2 lock on the seal · settled
      const SHATTER = 2.4;
      const FLIP_DONE = 3.4;
      const MONTAGE_END = 5.2;
      const REVEAL_DONE = MONTAGE_END;
      // swap moments ease from frantic to deliberate across the montage window
      const SWAPS = 14;
      const swapTimes = Array.from({ length: SWAPS }, (_, i) => {
        const x = (i + 1) / SWAPS;
        return SHATTER + 1.0 + (MONTAGE_END - SHATTER - 1.0) * (1 - Math.pow(1 - x, 2.2));
      });
      const clock = new THREE.Clock();
      let skewed = 0; // added to the clock so "skip" fast-forwards deterministically
      let burstAt = -1;
      let flashed = false;
      let revealedFlag = false;

      const easeOut = (x: number) => 1 - Math.pow(1 - x, 3);

      skipRef.current = () => {
        const t = clock.getElapsedTime() + skewed;
        if (t < SHATTER) skewed += SHATTER - t; // land exactly on the shatter beat
        else if (t < MONTAGE_END) skewed += MONTAGE_END - t; // second click skips the montage
      };
      if (reduced) skewed = REVEAL_DONE; // straight to the settled reveal frame

      const tick = () => {
        if (disposed) return;
        const t = clock.getElapsedTime() + skewed;

        // materialize
        const s = easeOut(Math.min(t / 1.0, 1));
        cardRoot.scale.setScalar(Math.max(s, 0.001));
        camera.position.z = 7.2 - 0.9 * s;

        // bound idle
        cardRoot.position.y = Math.sin(t * 1.7) * 0.08;
        key.intensity = 60 + Math.sin(t * 5.2) * 18;

        if (t < SHATTER + 0.5) {
          for (const [i, r] of rings.entries()) {
            r.rotation.x += 0.004 * (i + 1);
            r.rotation.y -= 0.006 * (3 - i);
            const rs = easeOut(Math.min(Math.max((t - 0.15 * i) / 0.9, 0.001), 1));
            r.scale.setScalar(rs);
          }
        }

        // shatter
        if (t >= SHATTER && burstAt < 0) {
          burstAt = t;
          burst.position.copy(cardRoot.position);
          if (!flashed) {
            flashed = true;
            setFlash(true);
            window.setTimeout(() => setFlash(false), 240);
          }
        }
        if (burstAt >= 0) {
          const bt = t - burstAt;
          const p = burstGeo.getAttribute("position") as InstanceType<typeof THREE.BufferAttribute>;
          for (let i = 0; i < burstN; i++) {
            p.setXYZ(i, burstVel[i * 3] * bt, burstVel[i * 3 + 1] * bt - 1.2 * bt * bt, burstVel[i * 3 + 2] * bt);
          }
          p.needsUpdate = true;
          burstMat.opacity = Math.max(0, 1 - bt / 1.4);
          for (const r of rings) {
            const rm = r.material as InstanceType<typeof THREE.MeshStandardMaterial>;
            rm.opacity = Math.max(0, 1 - bt * 2.2);
            r.scale.addScalar(0.05);
            r.visible = rm.opacity > 0;
          }
        }

        // flip forward, then the montage spins real art across the face before locking on the seal
        if (t >= SHATTER) {
          const ft = easeOut(Math.min((t - SHATTER) / (FLIP_DONE - SHATTER), 1));
          for (const card of cards) {
            card.rotation.y = Math.PI * (1 - ft);
            card.rotation.z = (card.userData.baseRotZ as number) * ft;
          }
          cardRoot.rotation.y = Math.sin(t * 0.5) * 0.1 * ft;
          cardRoot.rotation.x = -0.06 * ft;

          if (t < MONTAGE_END) {
            // slot machine: count how many swap moments have passed; odd steps show pool art,
            // the sequence naturally slows into the lock
            let step = 0;
            for (const st of swapTimes) if (t >= st) step++;
            const want = step === 0 || step >= SWAPS ? seal : previews[step % previews.length];
            if (frontMat.map !== want && (want === seal || want.image)) {
              frontMat.map = want;
              frontMat.needsUpdate = true;
            }
          } else {
            if (frontMat.map !== seal) {
              frontMat.map = seal;
              frontMat.needsUpdate = true;
              setFlash(true); // the lock beat gets its own pulse
              window.setTimeout(() => setFlash(false), 200);
            }
            if (!revealedFlag) {
              revealedFlag = true;
              setPhase("revealed");
            }
          }
        }

        // embers drift upward forever
        const ep = emberGeo.getAttribute("position") as InstanceType<typeof THREE.BufferAttribute>;
        for (let i = 0; i < emberN; i++) {
          let y = ep.getY(i) + 0.0045 + (i % 5) * 0.0006;
          if (y > 5) y = -4;
          ep.setY(i, y);
        }
        ep.needsUpdate = true;

        renderer.render(scene, camera);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);

      const onResize = () => {
        camera.aspect = W() / H();
        camera.updateProjectionMatrix();
        renderer.setSize(W(), H());
      };
      window.addEventListener("resize", onResize);

      cleanupScene = () => {
        window.removeEventListener("resize", onResize);
        cancelAnimationFrame(raf);
        [cardGeo, ringGeo, emberGeo, burstGeo].forEach((g) => g.dispose());
        [sideMat, emberMat, burstMat, ringMat, ...cardMats, ...rings.map((r) => r.material as InstanceType<typeof THREE.Material>)].forEach((m) => m.dispose());
        seal.dispose();
        previews.forEach((p) => p.dispose());
        renderer.dispose();
        renderer.domElement.remove();
      };
    })();

    return () => {
      disposed = true;
      cleanupScene?.();
    };
    // ids is stable for the lifetime of one overlay instance
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const many = ids.length > 3;
  const shown = ids.slice(0, 8);

  return (
    <div
      className="fx-overlay"
      onClick={() => (phase === "revealed" ? onClose() : skipRef.current())}
      role="dialog"
      aria-label="Mint successful"
    >
      <style>{`
        .fx-overlay { position: fixed; inset: 0; z-index: 300; background: rgba(4,6,12,0.86); cursor: pointer; }
        .fx-canvas { position: absolute; inset: 0; }
        .fx-flash { position: absolute; inset: 0; background: radial-gradient(circle at 50% 46%, rgba(255,236,170,0.95), rgba(255,220,120,0.35) 45%, transparent 75%); animation: fxFlash 0.24s ease-out forwards; pointer-events: none; }
        @keyframes fxFlash { from { opacity: 1; } to { opacity: 0; } }
        .fx-hud { position: absolute; inset: auto 0 7vh 0; display: flex; flex-direction: column; align-items: center; gap: 10px; text-align: center; pointer-events: none; padding: 0 20px; }
        .fx-title { font-family: var(--font-display), system-ui, sans-serif; font-weight: 700; font-size: clamp(24px, 4vw, 40px); letter-spacing: 1px; color: var(--sc-text-hi); text-shadow: 0 0 40px rgba(154,255,0,0.35); opacity: 0; transform: translateY(14px); transition: opacity .5s ease, transform .5s ease; }
        .fx-ids { font-family: var(--font-mono), ui-monospace, monospace; font-size: 13px; color: var(--sc-gold); opacity: 0; transition: opacity .6s ease .15s; overflow-wrap: anywhere; max-width: 640px; }
        .fx-sub { font-size: 12px; color: var(--sc-text-dim); opacity: 0; transition: opacity .6s ease .25s; }
        .fx-on .fx-title { opacity: 1; transform: none; }
        .fx-on .fx-ids, .fx-on .fx-sub { opacity: 1; }
        .fx-ctas { display: flex; gap: 10px; margin-top: 8px; pointer-events: auto; opacity: 0; transition: opacity .5s ease .35s; }
        .fx-on .fx-ctas { opacity: 1; }
        .fx-count { position: absolute; top: 12vh; right: 12vw; font-family: var(--font-display), system-ui, sans-serif; font-size: clamp(38px, 7vw, 84px); font-weight: 700; color: #f3c554; text-shadow: 0 0 50px rgba(243,197,84,0.55); pointer-events: none; }
        .fx-skip { position: absolute; top: 18px; right: 22px; font-size: 11px; letter-spacing: 1.6px; text-transform: uppercase; color: var(--sc-text-mute); pointer-events: none; }
      `}</style>

      <div ref={mountRef} className="fx-canvas" />
      {flash && <div className="fx-flash" />}
      {many && phase === "revealed" && <div className="fx-count">×{ids.length}</div>}
      {phase === "binding" && <div className="fx-skip">click to skip</div>}

      <div className={`fx-hud${phase === "revealed" ? " fx-on" : ""}`}>
        <div className="fx-title">
          {ids.length === 1 ? `PAL #${ids[0]} SECURED` : `${ids.length} PALS SECURED`}
        </div>
        <div className="fx-ids">
          {shown.map((i) => `#${i}`).join("  ")}
          {ids.length > shown.length ? `  +${ids.length - shown.length} more` : ""}
        </div>
        <div className="fx-sub">
          Your Pal&apos;s art is one of the 2,222 already committed — sealed until sellout. Every Pal is a ticket in
          every hourly giveaway right now.
        </div>
        <div className="fx-ctas" onClick={(e) => e.stopPropagation()}>
          <Link href="/inventory" className="sc-btn sc-btn-primary" style={{ padding: "10px 18px", fontSize: 13 }}>
            View in Inventory
          </Link>
          <button className="sc-btn" style={{ padding: "10px 18px", fontSize: 13 }} onClick={onClose}>
            Keep minting
          </button>
        </div>
      </div>
    </div>
  );
}
