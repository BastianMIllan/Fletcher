"use client";

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { renderDpr } from "@/lib/mobile";

const SRC = (u: string) => (u.startsWith("/") ? u : `/api/img?u=${encodeURIComponent(u)}`);

// branded dark slab-back (fallback only)
function cardBackTexture(w: number, h: number): THREE.Texture {
  const cv = document.createElement("canvas");
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext("2d")!;
  ctx.fillStyle = "#0e0f13";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  ctx.font = `bold ${Math.round(w * 0.36)}px Georgia`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("S", w / 2, h / 2);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// green foil-edge silhouette (alpha shape, no art) — the glowing pack edge (was gold)
function goldSilhouette(img: HTMLImageElement, w: number, h: number): THREE.Texture {
  const cv = document.createElement("canvas");
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext("2d")!;
  ctx.drawImage(img, 0, 0, w, h);
  ctx.globalCompositeOperation = "source-in";
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, "#beff5a");
  g.addColorStop(0.5, "#6fb800");
  g.addColorStop(1, "#2c4a00");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// pack silhouette filled with one solid colour (for the white-hot charge flash)
function solidSilhouette(img: HTMLImageElement, w: number, h: number, col: string): THREE.Texture {
  const cv = document.createElement("canvas");
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext("2d")!;
  ctx.drawImage(img, 0, 0, w, h);
  ctx.globalCompositeOperation = "source-in";
  ctx.fillStyle = col;
  ctx.fillRect(0, 0, w, h);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// soft radial aura that radiates from behind the pack as it supercharges
function radialHaloTex(size: number): THREE.Texture {
  const cv = document.createElement("canvas");
  cv.width = cv.height = size;
  const ctx = cv.getContext("2d")!;
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, "rgba(255,228,160,0.95)");
  g.addColorStop(0.4, "rgba(255,190,95,0.45)");
  g.addColorStop(1, "rgba(255,170,70,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// gently bulged pouch face
function pouchGeometry(w: number, h: number, bulge: number): THREE.PlaneGeometry {
  const geo = new THREE.PlaneGeometry(w, h, 16, 22);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const bx = Math.max(0, 1 - Math.pow((2 * pos.getX(i)) / w, 2));
    const by = Math.max(0, 1 - Math.pow((2 * pos.getY(i)) / h, 2));
    pos.setZ(i, bulge * bx * Math.sqrt(by));
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const easeOut = (x: number) => 1 - Math.pow(1 - x, 3);
const easeOutBack = (x: number) => {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
};

// The 3D side of the reveal: the foil pack winds up (spin + grow), snaps small
// and fast, vanishes — then the real 3D card slab flips in. The BLAST itself is
// a separate PixiJS layer behind this canvas (see PixiBlast). Timings here must
// match PixiBlast (EXPLODE_AT) since both mount together.
export default function PackOpen3D({
  cardFront,
  cardBack,
  startAt,
  front = "/pack-grail-front.png",
  back = "/pack-grail-back.png",
  flipAt,
}: {
  cardFront: string;
  cardBack?: string;
  startAt: number;
  front?: string;
  back?: string;
  /** STAGED REVEAL: the card lands BACK to the viewer, dimmed, and flips at this
   *  second on the cinematic clock (see lib/reveal-stages). Omit for the legacy
   *  front-facing landing. */
  flipAt?: number;
}) {
  const mountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;

    const W0 = () => mount.clientWidth || 800;
    const H0 = () => mount.clientHeight || 600;
    // pull the camera back with the canvas height so card + pack keep a constant
    // on-screen size as the wrapper goes fullscreen (z=11 at a 600px box).
    const camDist = () => H0() * (11 / 600);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(30, W0() / H0(), 0.1, 100);
    camera.position.set(0, 0, camDist());

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(renderDpr());
    renderer.setSize(W0(), H0());
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    mount.appendChild(renderer.domElement);

    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    const loader = new THREE.TextureLoader();

    // ---------------- PACK ----------------
    const pack = new THREE.Group();
    pack.rotation.x = -0.05;
    scene.add(pack);

    const packFaceMat = (tex: THREE.Texture) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      return new THREE.MeshBasicMaterial({ map: tex, alphaTest: 0.5, alphaToCoverage: true, toneMapped: false, side: THREE.FrontSide });
    };

    let packReady = false;
    // charge-glow layers — opacities ramp with the charge so the WHOLE pack
    // lights up brighter + hotter as particles pour in (driven in tick).
    const glowMats: THREE.MeshBasicMaterial[] = []; // gold base glow
    const whiteMats: THREE.MeshBasicMaterial[] = []; // white-hot climax overlay
    let halo: THREE.Mesh | null = null; // radiant aura behind the pack
    let haloMat: THREE.MeshBasicMaterial | null = null;
    loader.load(front, (frontTex) => {
      if (disposed) return;
      frontTex.colorSpace = THREE.SRGBColorSpace;
      frontTex.anisotropy = maxAniso;
      const img = frontTex.image as HTMLImageElement;
      const iw = img?.width || 570;
      const ih = img?.height || 988;
      const H = 4.2;
      const W = H * (iw / ih);
      const bulge = W * 0.07;
      const artGap = W * 0.012;

      const goldTex = goldSilhouette(img, 256, Math.max(1, Math.round(256 * (ih / iw))));
      const goldMat = () => new THREE.MeshBasicMaterial({ map: goldTex, alphaTest: 0.5, alphaToCoverage: true, toneMapped: false, side: THREE.DoubleSide });
      const gf = new THREE.Mesh(pouchGeometry(W, H, bulge), goldMat());
      pack.add(gf);
      const gb = new THREE.Mesh(pouchGeometry(W, H, bulge), goldMat());
      gb.rotation.y = Math.PI;
      pack.add(gb);

      const glowH = Math.max(1, Math.round(256 * (ih / iw)));
      // additive gold glow shells (sit just in front of the art on each side);
      // opacity driven by the charge in tick -> the pack "lights up".
      const glowMat = () =>
        new THREE.MeshBasicMaterial({ map: goldTex, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, side: THREE.FrontSide });
      const glF = new THREE.Mesh(pouchGeometry(W, H, bulge + artGap * 2.2), glowMat());
      pack.add(glF);
      glowMats.push(glF.material as THREE.MeshBasicMaterial);
      const glB = new THREE.Mesh(pouchGeometry(W, H, bulge + artGap * 2.2), glowMat());
      glB.rotation.y = Math.PI;
      pack.add(glB);
      glowMats.push(glB.material as THREE.MeshBasicMaterial);

      // white-hot overlay — kicks in LATE so the pack flashes white at the climax
      const whiteTex = solidSilhouette(img, 256, glowH, "#fff4dc");
      const whiteMat = () =>
        new THREE.MeshBasicMaterial({ map: whiteTex, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, side: THREE.FrontSide });
      const whF = new THREE.Mesh(pouchGeometry(W, H, bulge + artGap * 2.6), whiteMat());
      pack.add(whF);
      whiteMats.push(whF.material as THREE.MeshBasicMaterial);
      const whB = new THREE.Mesh(pouchGeometry(W, H, bulge + artGap * 2.6), whiteMat());
      whB.rotation.y = Math.PI;
      pack.add(whB);
      whiteMats.push(whB.material as THREE.MeshBasicMaterial);

      // radiant aura behind the pack — energy spilling out as it supercharges
      haloMat = new THREE.MeshBasicMaterial({ map: radialHaloTex(256), transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
      halo = new THREE.Mesh(new THREE.PlaneGeometry(H * 1.7, H * 1.7), haloMat);
      halo.position.z = -1.0;
      scene.add(halo);

      const af = new THREE.Mesh(pouchGeometry(W, H, bulge + artGap), packFaceMat(frontTex));
      pack.add(af);
      const addBack = (bt: THREE.Texture) => {
        const m = new THREE.Mesh(pouchGeometry(W, H, bulge + artGap), packFaceMat(bt));
        m.rotation.y = Math.PI;
        pack.add(m);
        packReady = true;
      };
      if (back) loader.load(back, (bt) => !disposed && addBack(bt));
      else addBack(frontTex);
    });

    // ---------------- CARD (3D slab) ----------------
    const card = new THREE.Group();
    card.visible = false;
    card.rotation.x = -0.05;
    scene.add(card);
    // every card material — the staged reveal dims the whole slab while the
    // teaser badges play, then brightens it through the flip
    const dimMats: THREE.MeshBasicMaterial[] = [];
    const setDim = (d: number) => {
      for (const m of dimMats) m.color.setScalar(d);
    };
    const cardFaceMat = (tex: THREE.Texture) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      const m = new THREE.MeshBasicMaterial({ map: tex, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, side: THREE.FrontSide });
      dimMats.push(m);
      return m;
    };
    // If the front art can't load (dead url, proxy blip) the reveal must still land a slab —
    // fall back to the branded card-back texture rather than silently building nothing.
    const buildCard = (frontTex: THREE.Texture) => {
      if (disposed) return;
      const img = frontTex.image as HTMLImageElement | HTMLCanvasElement | undefined;
      const iw = img?.width || 600;
      const ih = img?.height || 840;
      const H = 3.7;
      const W = H * (iw / ih);
      const depth = Math.max(W, H) * 0.02;
      // near-white slab core so the 3D thickness reads as a plastic-case edge
      // (a near-black edge vanished into the dark bg and looked flat / 2D)
      const bodyMat = new THREE.MeshBasicMaterial({ color: 0xf4f4f6, toneMapped: false });
      dimMats.push(bodyMat);
      const body = new THREE.Mesh(new THREE.BoxGeometry(W * 0.99, H * 0.99, depth), bodyMat);
      card.add(body);
      const fM = new THREE.Mesh(new THREE.PlaneGeometry(W, H), cardFaceMat(frontTex));
      fM.position.z = depth / 2 + 0.002;
      card.add(fM);
      const addBack = (bt: THREE.Texture) => {
        const m = new THREE.Mesh(new THREE.PlaneGeometry(W, H), cardFaceMat(bt));
        m.rotation.y = Math.PI;
        m.position.z = -depth / 2 - 0.002;
        card.add(m);
      };
      if (cardBack) loader.load(SRC(cardBack), (bt) => !disposed && addBack(bt), undefined, () => !disposed && addBack(cardBackTexture(512, Math.max(1, Math.round(512 * (ih / iw))))));
      else addBack(cardBackTexture(512, Math.max(1, Math.round(512 * (ih / iw)))));
    };
    if (cardFront) loader.load(SRC(cardFront), buildCard, undefined, () => !disposed && buildCard(cardBackTexture(600, 840)));
    else buildCard(cardBackTexture(600, 840));

    // ---------------- TIMELINE (must match PixiBlast) ----------------
    const CHARGE_START = 1.4;
    const EXPLODE_AT = 2.25;
    const CARD_IN = 2.3;
    const spinSpeed = (t: number) => 2 + 40 * Math.pow(Math.min(1, t / EXPLODE_AT), 2.2); // ramps hard at the end
    const packScale = (t: number) => {
      if (t < CHARGE_START) return 0.7 + 0.55 * smoothstep(0, CHARGE_START, t); // grow
      const k = (t - CHARGE_START) / (EXPLODE_AT - CHARGE_START);
      return 1.25 - 0.65 * (k * k); // snap small
    };

    const ro = new ResizeObserver(() => {
      const w = W0();
      const h = H0();
      camera.aspect = w / h;
      camera.position.z = camDist();
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    ro.observe(mount);

    let exploded = false;
    const clock = new THREE.Clock();
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const dt = Math.min(clock.getDelta(), 0.05);
      // absolute clock shared with PixiBlast so detonation lines up exactly.
      const t = (performance.now() - startAt) / 1000;

      if (!exploded) {
        if (packReady) pack.rotation.y += spinSpeed(t) * dt;
        pack.scale.setScalar(packScale(t));
        // the pack charges up — gradual, but it SLAMS toward white-hot as the
        // spin accelerates (more particles in = more charge), peaking at detonation.
        const cp = Math.min(1, t / EXPLODE_AT);
        const flick = 0.82 + 0.18 * Math.sin(t * (8 + cp * 30));
        const gGold = Math.pow(cp, 1.5) * flick; // gold base -> full additive
        for (const m of glowMats) m.opacity = gGold;
        const gWhite = Math.pow(smoothstep(0.5, 1, cp), 1.3) * flick; // white-hot climax
        for (const m of whiteMats) m.opacity = gWhite;
        if (halo && haloMat) {
          halo.scale.setScalar(packScale(t) * (1.3 + 0.5 * cp)); // aura hugs the pack
          haloMat.opacity = Math.pow(cp, 1.8) * 0.8 * flick;
        }
        if (t >= EXPLODE_AT && packReady) {
          exploded = true;
          pack.visible = false;
          if (halo) halo.visible = false; // scene child — hide with the pack
        }
      }

      if (t >= CARD_IN) {
        card.visible = true;
        const p = Math.min(1, (t - CARD_IN) / 0.45);
        card.scale.setScalar(0.25 + 0.9 * easeOutBack(p)); // settles ~15% bigger
        if (flipAt == null) {
          // legacy: land front-facing and idle-spin
          if (p < 1) {
            card.rotation.y = (1 - easeOut(p)) * -1.4;
          } else {
            card.rotation.y += 0.6 * dt;
            card.position.y = Math.sin((t - CARD_IN - 0.45) * 0.9) * 0.05;
          }
        } else if (t < flipAt) {
          // STAGED: land BACK to the viewer, dimmed, floating — teasers play over this
          const settled = t - CARD_IN - 0.45;
          card.rotation.y = Math.PI - (1 - easeOut(p)) * 1.4 + (p >= 1 ? Math.sin(settled * 0.8) * 0.05 : 0);
          card.position.y = p >= 1 ? Math.sin(settled * 0.9) * 0.05 : 0;
          setDim(0.42);
        } else {
          // the FLIP: back -> front with an ease, brightening as it turns
          const f = Math.min(1, (t - flipAt) / 0.7);
          const e = f < 0.5 ? 4 * f * f * f : 1 - Math.pow(-2 * f + 2, 3) / 2; // easeInOutCubic
          setDim(0.42 + 0.58 * e);
          if (f < 1) {
            card.rotation.y = Math.PI + e * Math.PI;
            card.position.y = 0;
          } else {
            const idle = t - flipAt - 0.7;
            card.rotation.y = idle * 0.6; // 2π ≡ 0 — continue the idle spin from the front
            card.position.y = Math.sin(idle * 0.9) * 0.05;
          }
        }
      }

      renderer.render(scene, camera);
    };
    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
        const kill = (m: THREE.Material) => {
          (m as THREE.MeshBasicMaterial).map?.dispose();
          m.dispose();
        };
        if (Array.isArray(mat)) mat.forEach(kill);
        else if (mat) kill(mat);
      });
      renderer.dispose();
      try {
        renderer.forceContextLoss();
      } catch {}
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
    };
  }, [cardFront, cardBack, front, back, startAt, flipAt]);

  return <div ref={mountRef} className="packopen3d" />;
}
