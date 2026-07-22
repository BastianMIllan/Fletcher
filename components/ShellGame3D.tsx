"use client";

// THE SHUFFLE — a 3D shell game. Five foil packs on the floor, our Charizard looming
// behind, watching. Packs drop in, shuffle with fast arced swaps, then present in a
// line; the player picks ONE. Win: it's the real gacha pack (flare + embers). Lose:
// it tips over, empty.
//
// One WebGL context, house pattern (see BattlePacks3D): mount div + rAF + dispose.
// The PAGE owns the game state; this component renders a `phase` and reports clicks.
//
// 3D model credit (CC-BY-4.0, commercial use allowed, credit required):
// "Charizard 006 SV" (https://sketchfab.com/3d-models/charizard-006-sv-661ea62da9b5405fb5b01407dd88bc47)
// by jimmyho905 (https://sketchfab.com/jimmyho905), compressed to meshopt GLB for web.

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { pouchGeometry } from "./HyperCarousel3D";

export type ShellPhase = "loading" | "idle" | "shuffling" | "present" | "picked" | "reveal-win" | "reveal-lose";

// ---- tuning knobs (eyeball these on the live page; the pane can't render rAF) ----
const CHAR_HEIGHT = 2.1; // world height the model is normalized to
const CHAR_POS = new THREE.Vector3(0, 0, -1.9); // back-center, feet on the floor
const CHAR_YAW = Math.PI; // flip if he faces away from the camera
const CAM_POS = new THREE.Vector3(0, 1.55, 3.4);
const CAM_LOOK = new THREE.Vector3(0, 0.62, -0.4);
const PACK_W = 0.5; // pack world width
const SLOT_Z = 1.05; // the presentation line's distance toward the camera
const SLOT_XS = [-1.7, -0.85, 0, 0.85, 1.7]; // 5 presentation slots
const SHUFFLE_SWAPS = 9;
const SWAP_SECS = 0.4;

const SRC = (u: string) => (u.startsWith("/") ? u : `/api/img?u=${encodeURIComponent(u)}`);
const easeInOut = (t: number) => t * t * (3 - 2 * t);

export default function ShellGame3D({
  phase,
  front,
  back,
  pickedIndex,
  onReady,
  onShuffleDone,
  onPick,
}: {
  phase: ShellPhase;
  front: string; // pack art urls (the $25 machine's foil)
  back: string;
  pickedIndex: number | null; // which pack the player chose (drives picked/reveal phases)
  onReady: () => void;
  onShuffleDone: () => void;
  onPick: (i: number) => void;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  const phaseRef = useRef<ShellPhase>(phase);
  const pickedRef = useRef<number | null>(pickedIndex);
  const cbRef = useRef({ onReady, onShuffleDone, onPick });
  phaseRef.current = phase;
  pickedRef.current = pickedIndex;
  cbRef.current = { onReady, onShuffleDone, onPick };

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;

    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0x030503, 6.5, 12);
    const camera = new THREE.PerspectiveCamera(42, mount.clientWidth / Math.max(1, mount.clientHeight), 0.1, 40);
    camera.position.copy(CAM_POS);
    camera.lookAt(CAM_LOOK);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
    renderer.setSize(mount.clientWidth, mount.clientHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    mount.appendChild(renderer.domElement);

    // ---- lighting: dim ambient, warm flare on the beast, lime rim from behind ----
    scene.add(new THREE.AmbientLight(0x8a93a0, 0.55));
    const warm = new THREE.PointLight(0xffa24d, 18, 9, 1.8);
    warm.position.set(0.6, 2.3, -1.1);
    scene.add(warm);
    const rim = new THREE.DirectionalLight(0x9aff00, 1.1);
    rim.position.set(-2.4, 3.2, -3.5);
    scene.add(rim);
    const key = new THREE.DirectionalLight(0xffffff, 0.85);
    key.position.set(1.6, 3.4, 2.8);
    scene.add(key);

    // ---- floor: dark disc with a lime radial wash (canvas texture) ----
    const fc = document.createElement("canvas");
    fc.width = fc.height = 512;
    const fg = fc.getContext("2d")!;
    const grad = fg.createRadialGradient(256, 256, 30, 256, 256, 256);
    grad.addColorStop(0, "#0b130a");
    grad.addColorStop(0.55, "#060a05");
    grad.addColorStop(1, "#020402");
    fg.fillStyle = grad;
    fg.fillRect(0, 0, 512, 512);
    fg.strokeStyle = "rgba(154,255,0,0.10)";
    fg.lineWidth = 2;
    fg.beginPath();
    fg.arc(256, 256, 210, 0, Math.PI * 2);
    fg.stroke();
    const floorTex = new THREE.CanvasTexture(fc);
    floorTex.colorSpace = THREE.SRGBColorSpace;
    const floor = new THREE.Mesh(new THREE.CircleGeometry(7, 48), new THREE.MeshBasicMaterial({ map: floorTex, toneMapped: false }));
    floor.rotation.x = -Math.PI / 2;
    scene.add(floor);

    // ---- the watcher: Charizard, normalized to CHAR_HEIGHT with feet on the floor ----
    const charGroup = new THREE.Group();
    charGroup.position.copy(CHAR_POS);
    charGroup.rotation.y = CHAR_YAW;
    scene.add(charGroup);
    let charBase = 1; // captured scale for the breathe animation
    const gltfLoader = new GLTFLoader();
    gltfLoader.setMeshoptDecoder(MeshoptDecoder);
    let modelReady = false;
    gltfLoader.load(
      "/models/charizard.glb",
      (gltf) => {
        if (disposed) return;
        const model = gltf.scene;
        const box = new THREE.Box3().setFromObject(model);
        const size = box.getSize(new THREE.Vector3());
        const s = CHAR_HEIGHT / Math.max(0.001, size.y);
        model.scale.setScalar(s);
        const scaled = new THREE.Box3().setFromObject(model);
        model.position.y -= scaled.min.y; // feet exactly on the floor
        model.position.x -= (scaled.min.x + scaled.max.x) / 2;
        charGroup.add(model);
        charBase = 1;
        modelReady = true;
        maybeReady();
      },
      undefined,
      () => {
        // model failing must never brick the game — the packs still play
        modelReady = true;
        maybeReady();
      }
    );

    // ---- 5 packs (shared foil assembly) ----
    const packs: THREE.Group[] = [];
    const packMats: THREE.MeshBasicMaterial[] = [];
    let packsReady = false;
    const texLoader = new THREE.TextureLoader();
    const mkFace = (tex: THREE.Texture) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
      return new THREE.MeshBasicMaterial({ map: tex, alphaTest: 0.5, transparent: true, toneMapped: false, side: THREE.FrontSide });
    };
    texLoader.load(SRC(front), (frontTex) => {
      if (disposed) return;
      texLoader.load(SRC(back), (backTex) => {
        if (disposed) return;
        const img = frontTex.image as HTMLImageElement;
        const H = PACK_W * ((img?.height || 975) / (img?.width || 540));
        for (let i = 0; i < 5; i++) {
          const g = new THREE.Group();
          const fm = mkFace(frontTex.clone());
          const bm = mkFace(backTex.clone());
          const frontMesh = new THREE.Mesh(pouchGeometry(PACK_W, H, 0.07), fm);
          const backMesh = new THREE.Mesh(pouchGeometry(PACK_W, H, 0.07), bm);
          backMesh.rotation.y = Math.PI;
          g.add(frontMesh, backMesh);
          g.position.set(SLOT_XS[i]!, H / 2 + 0.02, SLOT_Z);
          g.rotation.x = -0.1; // leant back a touch, standing on the floor
          g.userData.homeY = H / 2 + 0.02;
          g.userData.index = i;
          scene.add(g);
          packs.push(g);
          packMats.push(fm, bm);
        }
        packsReady = true;
        maybeReady();
      });
    });

    const maybeReady = () => {
      if (modelReady && packsReady && !disposed) cbRef.current.onReady();
    };

    // ---- shuffle choreography: logical slot per pack + timed arced swaps ----
    let slotOf = [0, 1, 2, 3, 4]; // pack i currently sits in slot slotOf[i]
    type Swap = { a: number; b: number; start: number };
    let swaps: Swap[] = [];
    let shuffleT0 = 0;
    let shuffleFired = false;
    const startShuffle = (now: number) => {
      swaps = [];
      slotOf = [0, 1, 2, 3, 4];
      let t = 0.35;
      for (let k = 0; k < SHUFFLE_SWAPS; k++) {
        const a = Math.floor(Math.random() * 5);
        let b = Math.floor(Math.random() * 5);
        if (b === a) b = (b + 1 + Math.floor(Math.random() * 4)) % 5;
        swaps.push({ a, b, start: t });
        t += SWAP_SECS * (0.72 + Math.random() * 0.4);
      }
      shuffleT0 = now;
      shuffleFired = false;
    };
    let lastPhase: ShellPhase = "loading";

    // ---- pick raycasting ----
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let hovered = -1;
    const toNdc = (e: PointerEvent) => {
      const r = mount.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    };
    const packAt = (e: PointerEvent): number => {
      toNdc(e);
      ray.setFromCamera(ndc, camera);
      const hits = ray.intersectObjects(packs, true);
      let g: THREE.Object3D | null = hits[0]?.object ?? null;
      while (g && g.userData.index === undefined) g = g.parent;
      return g ? (g.userData.index as number) : -1;
    };
    const onMove = (e: PointerEvent) => {
      if (phaseRef.current !== "present") {
        hovered = -1;
        mount.style.cursor = "default";
        return;
      }
      hovered = packAt(e);
      mount.style.cursor = hovered >= 0 ? "pointer" : "default";
    };
    const onClick = (e: PointerEvent) => {
      if (phaseRef.current !== "present") return;
      const i = packAt(e);
      if (i >= 0) cbRef.current.onPick(i);
    };
    mount.addEventListener("pointermove", onMove);
    mount.addEventListener("pointerdown", onClick);

    // ---- embers for the win (simple additive points, recycled) ----
    const emberGeo = new THREE.BufferGeometry();
    const EMBERS = 90;
    const emberPos = new Float32Array(EMBERS * 3);
    const emberVel: number[] = [];
    for (let i = 0; i < EMBERS; i++) {
      emberPos.set([0, -99, 0], i * 3);
      emberVel.push(0.4 + Math.random() * 1.1);
    }
    emberGeo.setAttribute("position", new THREE.BufferAttribute(emberPos, 3));
    const embers = new THREE.Points(
      emberGeo,
      new THREE.PointsMaterial({ color: 0xffb050, size: 0.045, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    embers.visible = false;
    scene.add(embers);
    let revealT0 = 0;

    // ---- resize ----
    const onResize = () => {
      camera.aspect = mount.clientWidth / Math.max(1, mount.clientHeight);
      camera.updateProjectionMatrix();
      renderer.setSize(mount.clientWidth, mount.clientHeight);
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(mount);

    // ---- the loop ----
    let raf = 0;
    const clock = new THREE.Clock();
    let sizeCheck = 0;
    const tick = () => {
      if (disposed) return;
      raf = requestAnimationFrame(tick);
      const t = clock.getElapsedTime();
      const ph = phaseRef.current;

      // belt-and-braces sizing: if the mount was 0x0 at init (hidden tab, streaming CSS),
      // the ResizeObserver may have missed it — re-sync cheaply every ~30 frames
      if (++sizeCheck % 30 === 0) {
        const w = mount.clientWidth;
        const h = mount.clientHeight;
        const cur = renderer.getSize(new THREE.Vector2());
        if (w > 0 && h > 0 && (Math.abs(cur.x - w) > 1 || Math.abs(cur.y - h) > 1)) onResize();
      }

      // phase transitions detected here so choreography state initializes exactly once
      if (ph !== lastPhase) {
        if (ph === "shuffling") startShuffle(t);
        if (ph === "reveal-win" || ph === "reveal-lose") revealT0 = t;
        lastPhase = ph;
      }

      // Charizard: breathe + slow sway; lean in while the packs shuffle — he's WATCHING
      charGroup.scale.setScalar(charBase * (1 + Math.sin(t * 1.7) * 0.012));
      charGroup.rotation.y = CHAR_YAW + Math.sin(t * 0.45) * 0.07;
      const lean = ph === "shuffling" ? 0.085 : ph === "present" ? 0.05 : 0;
      charGroup.rotation.x += (lean - charGroup.rotation.x) * 0.06;
      warm.intensity = 18 + Math.sin(t * 6.3) * 2.4 + (ph === "reveal-win" ? Math.max(0, 34 - (t - revealT0) * 26) : 0);

      // packs by phase
      for (const g of packs) {
        const i = g.userData.index as number;
        const homeY = g.userData.homeY as number;
        if (ph === "idle" || ph === "loading") {
          g.visible = true;
          g.position.x += (SLOT_XS[i]! - g.position.x) * 0.08;
          g.position.z += (SLOT_Z - g.position.z) * 0.08;
          g.position.y = homeY + Math.sin(t * 1.4 + i * 1.3) * 0.02;
          g.rotation.y *= 0.92;
          g.rotation.z *= 0.92;
          const m = packMats[i * 2];
          if (m && m.opacity < 1) packMats[i * 2]!.opacity = packMats[i * 2 + 1]!.opacity = Math.min(1, m.opacity + 0.05);
        } else if (ph === "shuffling") {
          // play the swap timeline: packs trade slots along shallow z-arcs
          const local = t - shuffleT0;
          let x = SLOT_XS[slotOf[i]!]!;
          let z = SLOT_Z;
          for (const s of swaps) {
            const involved = i === s.a || i === s.b;
            const p = (local - s.start) / SWAP_SECS;
            if (p >= 1 && involved && (i === s.a || i === s.b)) {
              // completed swaps are applied once by mutating slotOf when p crosses 1 —
              // handled below to keep this loop pure; nothing to do here
            } else if (p > 0 && p < 1 && involved) {
              const from = SLOT_XS[slotOf[i]!]!;
              const other = i === s.a ? s.b : s.a;
              const to = SLOT_XS[slotOf[other]!]!;
              const e = easeInOut(p);
              x = from + (to - from) * e;
              z = SLOT_Z + Math.sin(p * Math.PI) * (i === s.a ? 0.34 : -0.34);
            }
          }
          g.position.x += (x - g.position.x) * 0.55;
          g.position.z += (z - g.position.z) * 0.55;
          g.position.y = homeY + Math.abs(Math.sin(t * 9 + i)) * 0.015;
          g.rotation.y = Math.sin(t * 5 + i * 2) * 0.09;
        } else if (ph === "present") {
          g.visible = true;
          const lift = i === hovered ? 0.16 : 0;
          g.position.x += (SLOT_XS[slotOf[i]!]! - g.position.x) * 0.14;
          g.position.z += (SLOT_Z - g.position.z) * 0.14;
          g.position.y += (homeY + lift + Math.sin(t * 1.6 + i) * 0.015 - g.position.y) * 0.2;
          g.rotation.y *= 0.9;
          g.rotation.x += (-0.1 + (i === hovered ? -0.08 : 0) - g.rotation.x) * 0.15;
        } else if (ph === "picked" || ph === "reveal-win" || ph === "reveal-lose") {
          const chosen = pickedRef.current;
          if (i === chosen) {
            if (ph === "picked" || ph === "reveal-win") {
              // the chosen pack rises to center stage
              g.position.x += (0 - g.position.x) * 0.12;
              g.position.z += (1.6 - g.position.z) * 0.12;
              g.position.y += (1.05 - g.position.y) * 0.12;
              g.rotation.y += ph === "reveal-win" ? 0.16 : 0.05;
              if (ph === "reveal-win") {
                const s = 1 + Math.min(0.25, (t - revealT0) * 0.35);
                g.scale.setScalar(s);
              }
            } else {
              // LOSE: it tips forward and drains out
              g.rotation.x += (-Math.PI / 2.2 - g.rotation.x) * 0.07;
              g.position.y += (0.06 - g.position.y) * 0.08;
              const m0 = packMats[i * 2]!;
              const m1 = packMats[i * 2 + 1]!;
              m0.opacity = m1.opacity = Math.max(0.25, m0.opacity - 0.006);
            }
          } else {
            // the others sink away
            g.position.y += (homeY - 0.5 - g.position.y) * 0.05;
            const m0 = packMats[i * 2]!;
            const m1 = packMats[i * 2 + 1]!;
            m0.opacity = m1.opacity = Math.max(0, m0.opacity - 0.03);
            if (m0.opacity <= 0.01) g.visible = false;
          }
        }
      }

      // apply completed swaps exactly once (mutates the logical slots)
      if (ph === "shuffling") {
        const local = t - shuffleT0;
        while (swaps.length && local >= swaps[0]!.start + SWAP_SECS) {
          const s = swaps.shift()!;
          const tmp = slotOf[s.a]!;
          slotOf[s.a] = slotOf[s.b]!;
          slotOf[s.b] = tmp;
        }
        if (!swaps.length && !shuffleFired && local > 0.4 + SHUFFLE_SWAPS * SWAP_SECS * 0.5) {
          shuffleFired = true;
          cbRef.current.onShuffleDone();
        }
      }

      // embers on a win
      if (ph === "reveal-win") {
        embers.visible = true;
        const arr = emberGeo.attributes.position as THREE.BufferAttribute;
        for (let i = 0; i < EMBERS; i++) {
          let y = arr.getY(i);
          if (y < -50 || y > 2.6) {
            arr.setXYZ(i, (Math.random() - 0.5) * 1.1, 0.9 + Math.random() * 0.3, 1.5 + (Math.random() - 0.5) * 0.5);
          } else {
            arr.setY(i, y + emberVel[i]! * 0.016);
            arr.setX(i, arr.getX(i) + Math.sin(t * 3 + i) * 0.002);
          }
        }
        arr.needsUpdate = true;
      } else {
        embers.visible = false;
      }

      renderer.render(scene, camera);
    };
    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      mount.removeEventListener("pointermove", onMove);
      mount.removeEventListener("pointerdown", onClick);
      scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else mat?.dispose();
      });
      renderer.dispose();
      mount.removeChild(renderer.domElement);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // build once; phase/picked flow through refs

  return <div ref={mountRef} style={{ position: "absolute", inset: 0 }} />;
}
