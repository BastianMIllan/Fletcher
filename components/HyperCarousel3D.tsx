"use client";

// The HYPER PACK showroom — a pitch-black room with the five tier packs orbiting in a
// slow carousel under a soft cinematic top light. No platform, no glow, no bloom: just
// the foils in the dark, each with a floating name + price tag.
//
// Interaction: the CAMERA IS FIXED. Dragging spins the carousel itself (with momentum),
// the wheel dollies in/out. Packs are billboarded — they counter-rotate against the ring
// so every pack faces the viewer the whole way around; the foil back never flashes by.
//
// PACK ASSEMBLY IS THE RIP PACK's (PackOpen3D): gently BULGED pouch faces (subdivided
// plane pushed out at the center) over a gold-foil silhouette body rendered DoubleSide —
// the gold core gives the pouch a real edge from any angle. Faces are unlit
// MeshBasicMaterial (toneMapped off) so the art reads exactly like the rip cinema.

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { renderDpr } from "@/lib/mobile";

export type CarouselPack = {
  front: string; // /pack-*-front.png (transparent cutout)
  back: string;
  name: string; //  machine name ("Starter Pokémon Pack") — tag line 1
  deal: string; //  "WORTH $25 · PLAY $5" — tag line 2
};

type Props = { packs: CarouselPack[]; centered?: boolean };

// Camera look-at sits RIGHT of the ring so the carousel composes left of the panel.
const TARGET = new THREE.Vector3(1.7, 2.7, 0);
const RING_RADIUS = 3.1;
const RING_Y = 2.9; // pack centers float in the dark
const PACK_H = 2.7;

export default function HyperCarousel3D({ packs, centered = false }: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const packsRef = useRef(packs);
  packsRef.current = packs;

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;
    const list = packsRef.current;

    const W0 = () => mount.clientWidth || 800;
    const H0 = () => mount.clientHeight || 640;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x030304);
    scene.fog = new THREE.Fog(0x030304, 18, 38);

    const camera = new THREE.PerspectiveCamera(34, W0() / H0(), 0.1, 100);

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(renderDpr());
    renderer.setSize(W0(), H0());
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    mount.appendChild(renderer.domElement);

    // ============================ the room ============================
    // bare dark floor — no platform; it exists to catch the top light's soft pool
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(40, 48),
      new THREE.MeshStandardMaterial({ color: 0x0a0a0d, roughness: 0.9, metalness: 0.15 })
    );
    ground.rotation.x = -Math.PI / 2;
    scene.add(ground);

    // soft cinematic light from above — a warm spot pooling on the floor under the ring
    scene.add(new THREE.AmbientLight(0xffffff, 0.22));
    const top = new THREE.SpotLight(0xfff2e0, 220, 40, 0.55, 1.0, 1.6);
    top.position.set(0, 15, 1.5);
    top.target.position.set(0, 0, 0);
    scene.add(top, top.target);

    // a faint visible shaft so the light reads in the black room (additive cone, no bloom)
    const shaft = new THREE.Mesh(
      new THREE.CylinderGeometry(1.6, 5.4, 13, 32, 1, true),
      new THREE.MeshBasicMaterial({ map: makeShaftTexture(), transparent: true, opacity: 0.10, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false })
    );
    shaft.position.set(0, 7.4, 0);
    scene.add(shaft);
    const pool = new THREE.Mesh(
      new THREE.PlaneGeometry(12, 12),
      new THREE.MeshBasicMaterial({ map: makeGlowTexture("rgba(255,238,210,0.5)"), transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    pool.rotation.x = -Math.PI / 2;
    pool.position.y = 0.01;
    scene.add(pool);

    // ============================ the pack ring ============================
    const ring = new THREE.Group();
    ring.position.y = RING_Y;
    scene.add(ring);

    const loader = new THREE.TextureLoader();
    const maxAniso = renderer.capabilities.getMaxAnisotropy();

    // unlit art face — the exact PackOpen3D recipe (crisp foil, no lighting mush)
    const packFaceMat = (tex: THREE.Texture) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      return new THREE.MeshBasicMaterial({ map: tex, alphaTest: 0.5, alphaToCoverage: true, toneMapped: false, side: THREE.FrontSide });
    };

    const spinners: { group: THREE.Group; phase: number }[] = [];
    list.forEach((p, i) => {
      const angle = (i / list.length) * Math.PI * 2;
      const slot = new THREE.Group(); // carries the ring placement
      slot.position.set(Math.sin(angle) * RING_RADIUS, 0, Math.cos(angle) * RING_RADIUS);
      ring.add(slot);
      const spin = new THREE.Group(); // counter-rotates so the pack always faces the viewer
      slot.add(spin);
      spinners.push({ group: spin, phase: angle });

      loader.load(p.front, (frontTex) => {
        if (disposed) return;
        frontTex.colorSpace = THREE.SRGBColorSpace;
        frontTex.anisotropy = maxAniso;
        const img = frontTex.image as HTMLImageElement;
        const iw = img?.width || 570;
        const ih = img?.height || 988;
        const W = PACK_H * (iw / ih);
        const bulge = W * 0.07;
        const artGap = W * 0.012;

        // gold-foil silhouette body (DoubleSide, front + back) — the pouch's edge/depth
        const goldTex = goldSilhouette(img, 256, Math.max(1, Math.round(256 * (ih / iw))));
        const goldMat = () =>
          new THREE.MeshBasicMaterial({ map: goldTex, alphaTest: 0.5, alphaToCoverage: true, toneMapped: false, side: THREE.DoubleSide });
        const gf = new THREE.Mesh(pouchGeometry(W, PACK_H, bulge), goldMat());
        spin.add(gf);
        const gb = new THREE.Mesh(pouchGeometry(W, PACK_H, bulge), goldMat());
        gb.rotation.y = Math.PI;
        spin.add(gb);

        // art faces ride just proud of the gold body
        const af = new THREE.Mesh(pouchGeometry(W, PACK_H, bulge + artGap), packFaceMat(frontTex));
        spin.add(af);
        loader.load(p.back, (bt) => {
          if (disposed) return;
          const m = new THREE.Mesh(pouchGeometry(W, PACK_H, bulge + artGap), packFaceMat(bt));
          m.rotation.y = Math.PI;
          spin.add(m);
        });
      });

      // floating name + price under the pack — minimal text, no box (sprite, faces camera)
      const tag = new THREE.Sprite(new THREE.SpriteMaterial({ map: makeTagTexture(p.name, p.deal), transparent: true, depthWrite: false, toneMapped: false }));
      tag.scale.set(2.1, 0.525, 1);
      tag.position.y = -PACK_H / 2 - 0.48;
      slot.add(tag);
    });

    // hub mode composes the ring dead-center; the game page offsets it left of its panel
    const target = centered ? new THREE.Vector3(0, TARGET.y, 0) : TARGET;
    // ============================ fixed camera ============================
    const YAW = -0.12, PITCH = 0.15;
    let dist = 13.4; // zoomed out; wheel dollies
    const applyCamera = () => {
      camera.position.set(
        target.x + Math.sin(YAW) * Math.cos(PITCH) * dist,
        target.y + Math.sin(PITCH) * dist,
        target.z + Math.cos(YAW) * Math.cos(PITCH) * dist
      );
      camera.lookAt(target);
    };
    applyCamera();

    // ============================ drag spins the CAROUSEL ============================
    let ringRot = 0; //   the carousel's rotation, driven by auto-spin + drag + momentum
    let spinVel = 0; //   rad/s momentum left over from a drag
    let dragging = false, lastX = 0, lastT = 0;
    const onDown = (e: PointerEvent) => { dragging = true; lastX = e.clientX; lastT = performance.now(); spinVel = 0; };
    const onMove = (e: PointerEvent) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const now = performance.now();
      const dtMs = Math.max(8, now - lastT);
      ringRot += dx * 0.006;
      spinVel = (dx * 0.006) / (dtMs / 1000); // rad/s at release
      lastX = e.clientX;
      lastT = now;
    };
    const onUp = () => { dragging = false; };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      dist = THREE.MathUtils.clamp(dist + e.deltaY * 0.01, 9.5, 18);
      applyCamera();
    };
    renderer.domElement.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    renderer.domElement.addEventListener("wheel", onWheel, { passive: false });

    const ro = new ResizeObserver(() => {
      const w = W0(), h = H0();
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    ro.observe(mount);

    const clock = new THREE.Clock();
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const dt = Math.min(clock.getDelta(), 0.05);
      const t = clock.getElapsedTime();

      if (!dragging) {
        ringRot += (0.14 + spinVel) * dt; // idle drift + drag momentum
        spinVel *= Math.pow(0.12, dt); //    momentum decays in ~a second
        if (Math.abs(spinVel) < 0.01) spinVel = 0;
      }
      ring.rotation.y = ringRot;

      for (const s of spinners) {
        // exact counter-rotation = billboard: the pack faces the viewer all the way
        // around the ring, so the foil back never shows as it passes the front.
        s.group.rotation.y = -ringRot + YAW;
        s.group.position.y = Math.sin(t * 0.9 + s.phase * 2.3) * 0.1; // gentle float
      }

      renderer.render(scene, camera);
    };
    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      renderer.domElement.removeEventListener("wheel", onWheel);
      scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
        const kill = (m: THREE.Material) => {
          const pm = m as THREE.MeshBasicMaterial;
          pm.map?.dispose();
          m.dispose();
        };
        if (Array.isArray(mat)) mat.forEach(kill);
        else if (mat) kill(mat);
      });
      renderer.dispose();
      try { renderer.forceContextLoss(); } catch {}
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
    };
    // The pack list is launch-static (5 tiers) — rebuild only on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centered]);

  return <div ref={mountRef} style={{ position: "absolute", inset: 0, cursor: "grab" }} />;
}

// ============================ pack build helpers (from PackOpen3D) ============================

/** Gently bulged pouch face — a flat plane reads 2D; this is the rip pack's puff. */
export function pouchGeometry(w: number, h: number, bulge: number): THREE.PlaneGeometry {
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

/** Solid-gold pack silhouette (alpha shape, no art) — the foil body behind the faces. */
export function goldSilhouette(img: HTMLImageElement, w: number, h: number): THREE.Texture {
  const cv = document.createElement("canvas");
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext("2d")!;
  ctx.drawImage(img, 0, 0, w, h);
  ctx.globalCompositeOperation = "source-in";
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, "#d8b35e");
  g.addColorStop(0.5, "#a87f34");
  g.addColorStop(1, "#6e5320");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// ============================ stage textures ============================

function makeGlowTexture(color: string): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const x = c.getContext("2d")!;
  const g = x.createRadialGradient(128, 128, 8, 128, 128, 128);
  g.addColorStop(0, color);
  g.addColorStop(1, "transparent");
  x.fillStyle = g;
  x.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Vertical falloff for the visible light shaft — bright at the lamp, fading down. */
function makeShaftTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 256;
  const x = c.getContext("2d")!;
  const g = x.createLinearGradient(0, 0, 0, 256);
  g.addColorStop(0, "rgba(255,240,214,0.9)");
  g.addColorStop(0.55, "rgba(255,240,214,0.28)");
  g.addColorStop(1, "rgba(255,240,214,0)");
  x.fillStyle = g;
  x.fillRect(0, 0, 64, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Minimal label: no box — small letter-spaced name over a dimmer price line, with a
 *  soft shadow so it stays readable over the foils behind it. */
function makeTagTexture(name: string, deal: string): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 768;
  c.height = 192;
  const x = c.getContext("2d")!;
  x.textAlign = "center";
  x.textBaseline = "alphabetic";
  x.shadowColor = "rgba(0,0,0,0.85)";
  x.shadowBlur = 14;
  try {
    (x as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = "7px";
  } catch {
    /* older canvas — tracking is cosmetic */
  }
  x.fillStyle = "rgba(255,255,255,0.92)";
  x.font = "700 34px Arial, sans-serif";
  x.fillText(name.toUpperCase(), 384, 86, 720);
  x.fillStyle = "rgba(255,255,255,0.5)";
  x.font = "600 28px Arial, sans-serif";
  x.fillText(deal, 384, 140, 720);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
