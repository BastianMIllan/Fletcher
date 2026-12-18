"use client";

// The battle packs as REAL three.js meshes — one WebGL context for all N slots (not one
// per pack). Each pack is the same bulged-pouch foil assembly as PackSpin3D, positioned
// on an ORTHOGRAPHIC camera whose frame maps 1:1 to the mat box: pack.x/y are mat
// fractions (0..1), so a pack sits exactly where the tuner puts it, and rx/ry rotate the
// real mesh (genuine 3D, not a CSS fake). Live placement flows in through a ref so the
// scene builds once and never rebuilds while you drag the sliders.

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { pouchGeometry, goldSilhouette } from "./HyperCarousel3D";

export type PackPlacement = {
  x: number; // mat fraction 0..1 (left→right)
  y: number; // mat fraction 0..1 (top→bottom)
  w: number; // pack width as a fraction of mat width
  rx: number; // tilt about X (pitch), degrees
  ry: number; // tilt about Y (yaw), degrees
  rz: number; // roll about Z (lean to the sides), degrees
  spin: boolean; // true → auto-spin (a pack ripping); false → hold the tuned orientation
  launch?: boolean; // true → fly to centre + grow big (the pre-rip flight)
  hidden?: boolean; // its reveal cinematic is playing on top
};

const SRC = (u: string) => (u.startsWith("/") ? u : `/api/img?u=${encodeURIComponent(u)}`);
const MAT_AR = 6688 / 3760; // the ortho frame matches the mat's aspect

export default function BattlePacks3D({ front, back, placements }: { front: string; back: string; placements: PackPlacement[] }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const placeRef = useRef(placements);
  placeRef.current = placements;

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;

    const scene = new THREE.Scene();
    // Orthographic frame: x in [-AR, AR], y in [-1, 1] (top=+1). A pack at mat (fx,fy)
    // maps to worldX = (fx-0.5)*2*AR, worldY = (0.5-fy)*2.
    const AR = MAT_AR;
    const camera = new THREE.OrthographicCamera(-AR, AR, 1, -1, 0.01, 100);
    camera.position.z = 10;

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
    renderer.setSize(mount.clientWidth, mount.clientHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    mount.appendChild(renderer.domElement);
    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    const loader = new THREE.TextureLoader();

    // build N pack groups (max slots we ever show is 4)
    const N = 4;
    const packs: THREE.Group[] = [];
    for (let i = 0; i < N; i++) {
      const g = new THREE.Group();
      g.visible = false;
      scene.add(g);
      packs.push(g);
    }
    // the pack mesh's built width in world units (set after the texture loads); the per-frame
    // scale is (desired world width) / builtW so placement.w maps exactly to a mat fraction.
    let builtW = 0.55;

    const faceMat = (tex: THREE.Texture) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      return new THREE.MeshBasicMaterial({ map: tex, alphaTest: 0.5, alphaToCoverage: true, toneMapped: false, side: THREE.FrontSide });
    };

    loader.load(SRC(front), (frontTex) => {
      if (disposed) return;
      const img = frontTex.image as HTMLImageElement;
      const iw = img?.width || 540;
      const ih = img?.height || 975;
      // build each pack at unit height H=1 (we scale per-frame by placement.w); width from art aspect
      const H = 1;
      const W = H * (iw / ih);
      builtW = W;
      const bulge = W * 0.07;
      const artGap = W * 0.012;
      const goldTex = goldSilhouette(img, 256, Math.max(1, Math.round(256 * (ih / iw))));
      const goldMat = () => new THREE.MeshBasicMaterial({ map: goldTex, alphaTest: 0.5, alphaToCoverage: true, toneMapped: false, side: THREE.DoubleSide });

      const build = (g: THREE.Group, frontM: THREE.Material, backM: THREE.Material) => {
        const gf = new THREE.Mesh(pouchGeometry(W, H, bulge), goldMat());
        const gb = new THREE.Mesh(pouchGeometry(W, H, bulge), goldMat());
        gb.rotation.y = Math.PI;
        const af = new THREE.Mesh(pouchGeometry(W, H, bulge + artGap), frontM);
        const ab = new THREE.Mesh(pouchGeometry(W, H, bulge + artGap), backM);
        ab.rotation.y = Math.PI;
        g.add(gf, gb, af, ab);
      };

      loader.load(SRC(back), (backTex) => {
        if (disposed) return;
        for (const g of packs) build(g, faceMat(frontTex.clone()), faceMat(backTex.clone()));
      });
    });

    const ro = new ResizeObserver(() => {
      renderer.setSize(mount.clientWidth, mount.clientHeight);
    });
    ro.observe(mount);

    // LAUNCH: when a pack is about to rip it flies from its slot to CENTER and grows big,
    // then the full-screen rip cinematic takes over (just like a solo rip). Tracked per-pack.
    const LAUNCH_MS = 700;
    const CENTER_W = 0.26; // pack width at centre, as a fraction of mat width
    const launchStart: number[] = new Array(N).fill(0);
    const easeOutCubic = (x: number) => 1 - Math.pow(1 - x, 3);

    const clock = new THREE.Clock();
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const t = clock.getElapsedTime();
      const now = performance.now();
      const list = placeRef.current;
      for (let i = 0; i < N; i++) {
        const g = packs[i]!;
        const p = list[i];
        if (!p || p.hidden) {
          g.visible = false;
          launchStart[i] = 0;
          continue;
        }
        g.visible = true;
        const restScale = (p.w * 2 * AR) / builtW;
        const slotX = (p.x - 0.5) * 2 * AR;
        const slotY = (0.5 - p.y) * 2;

        if (p.launch) {
          // fly slot → centre (world origin) + grow, easing out; spin ramps up
          if (!launchStart[i]) launchStart[i] = now;
          const e = easeOutCubic(Math.min(1, (now - launchStart[i]) / LAUNCH_MS));
          const bigScale = (CENTER_W * 2 * AR) / builtW;
          g.position.x = slotX * (1 - e);
          g.position.y = slotY * (1 - e);
          g.scale.setScalar(restScale + (bigScale - restScale) * e);
          g.rotation.x = ((p.rx * Math.PI) / 180) * (1 - e);
          g.rotation.z = ((p.rz * Math.PI) / 180) * (1 - e);
          g.rotation.y += 0.04 + e * 0.16; // spins faster as it reaches centre
          continue;
        }
        launchStart[i] = 0;

        // resting placement (with a whisper of float)
        g.position.x = slotX;
        g.position.y = slotY + Math.sin(t * 0.9 + i) * 0.007;
        g.scale.setScalar(restScale);
        g.rotation.x = (p.rx * Math.PI) / 180 + Math.sin(t * 0.9 + i) * 0.006;
        g.rotation.z = (p.rz * Math.PI) / 180; // roll — lean to the sides
        if (p.spin) {
          g.rotation.y += 0.06; // ripping (pre-launch): spin
        } else {
          g.rotation.y = (p.ry * Math.PI) / 180;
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
      try { renderer.forceContextLoss(); } catch {}
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
    };
  }, [front, back]);

  return <div ref={mountRef} style={{ position: "absolute", inset: 0, zIndex: 6, pointerEvents: "none" }} />;
}
