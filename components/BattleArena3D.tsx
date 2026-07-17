"use client";

// The persistent 3D world behind a pack battle — packs in a ring on a lit floor,
// the hot seat charging center-stage, revealed cards floating as glowing slabs,
// and a settle sequence where every card physically flies to orbit the winner.
//
// ONE WebGL context for the whole battle (the per-seat reveal cinematic still
// plays as the existing PackOpen3D overlay ON TOP — this scene dims under it).
// All prop changes flow through a ref into the RAF loop: the scene inits once
// and never rebuilds mid-battle.

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { pouchGeometry } from "./HyperCarousel3D";

const SRC = (u: string) => (u.startsWith("/") ? u : `/api/img?u=${encodeURIComponent(u)}`);

export type ArenaSeat = {
  wallet: string;
  revealed: boolean; // its card slab belongs in the scene (cinematic already played)
  cardImage?: string;
  cardBack?: string;
  rarity?: string;
};

export type ArenaPhase = "waiting" | "revealing" | "settled" | "void";

const RARITY_GLOW: Record<string, number> = {
  Epic: 0x9aff00,
  Rare: 0xe7e9ef,
  Uncommon: 0x7fd4ff,
  Common: 0x868c97,
};

function glowTexture(inner: string, outer = "rgba(0,0,0,0)"): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const ctx = c.getContext("2d")!;
  const g = ctx.createRadialGradient(128, 128, 8, 128, 128, 128);
  g.addColorStop(0, inner);
  g.addColorStop(1, outer);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export default function BattleArena3D({
  seats,
  seatsTotal,
  packFront,
  phase,
  hotSeat,
  winnerSeat,
}: {
  seats: ArenaSeat[]; // claimed seats, in join order — may be shorter than seatsTotal
  seatsTotal: number; // unclaimed slots render as ghost packs (the lobby isn't an empty box)
  packFront: string;
  phase: ArenaPhase;
  hotSeat: number; // -1 when nothing is ripping/revealing
  winnerSeat?: number;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  // Live prop mirror for the RAF loop — the scene reads this every frame instead of rebuilding.
  const stateRef = useRef({ seats, phase, hotSeat, winnerSeat });
  stateRef.current = { seats, phase, hotSeat, winnerSeat };

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.6));
    renderer.setSize(mount.clientWidth, mount.clientHeight);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    mount.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x04070a, 0.055);
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.05).texture;

    const camera = new THREE.PerspectiveCamera(42, mount.clientWidth / mount.clientHeight, 0.1, 60);
    const camBase = new THREE.Vector3(0, 2.0, 7.2);
    camera.position.copy(camBase);

    // ---- lights ----
    scene.add(new THREE.AmbientLight(0x223028, 1.1));
    const key = new THREE.SpotLight(0xf2fff0, 260, 30, Math.PI / 5, 0.55, 1.6);
    key.position.set(0, 8.5, 3.5);
    scene.add(key);
    const rim = new THREE.PointLight(0x1a6a3a, 40, 22);
    rim.position.set(0, 1.4, -5);
    scene.add(rim);

    // ---- floor: dark disc + center glow pool + receding grid ----
    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(16, 48),
      new THREE.MeshStandardMaterial({ color: 0x05080b, roughness: 0.32, metalness: 0.72 })
    );
    floor.rotation.x = -Math.PI / 2;
    scene.add(floor);
    const pool = new THREE.Mesh(
      new THREE.PlaneGeometry(11, 11),
      new THREE.MeshBasicMaterial({ map: glowTexture("rgba(45,120,60,0.34)"), transparent: true, depthWrite: false })
    );
    pool.rotation.x = -Math.PI / 2;
    pool.position.y = 0.01;
    scene.add(pool);
    const grid = new THREE.GridHelper(34, 46, 0x11331e, 0x0a1a12);
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.5;
    grid.position.y = 0.002;
    scene.add(grid);

    // ---- floating motes ----
    const MOTES = 150;
    const motePos = new Float32Array(MOTES * 3);
    for (let i = 0; i < MOTES; i++) {
      motePos[i * 3] = (Math.random() - 0.5) * 16;
      motePos[i * 3 + 1] = Math.random() * 6;
      motePos[i * 3 + 2] = (Math.random() - 0.5) * 12;
    }
    const moteGeo = new THREE.BufferGeometry();
    moteGeo.setAttribute("position", new THREE.BufferAttribute(motePos, 3));
    const motes = new THREE.Points(
      moteGeo,
      new THREE.PointsMaterial({
        map: glowTexture("rgba(154,255,0,0.85)"),
        color: 0x9aff00,
        size: 0.05,
        transparent: true,
        opacity: 0.5,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      })
    );
    scene.add(motes);

    // ---- seat slots (one per POSSIBLE seat — unclaimed ones render ghosted) ----
    const n = Math.max(seatsTotal, 2);
    const spread = Math.min(1.9, 5.6 / n);
    const slotX = (i: number) => (i - (n - 1) / 2) * spread * 1.6;
    const slots: {
      group: THREE.Group;
      pack: THREE.Group;
      packMats: THREE.MeshBasicMaterial[];
      ring: THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>;
      glow: THREE.PointLight;
      slab?: THREE.Group;
      anim: { mode: "seat" | "flying" | "orbit"; t: number; delay: number };
      seed: number;
    }[] = [];

    const loader = new THREE.TextureLoader();
    const packTexP = new Promise<THREE.Texture>((res) => {
      loader.load(SRC(packFront), (t) => {
        t.colorSpace = THREE.SRGBColorSpace;
        res(t);
      });
    });

    for (let i = 0; i < n; i++) {
      const group = new THREE.Group();
      group.position.set(slotX(i), 0, 0);
      scene.add(group);

      // neon floor ring
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(0.6, 0.016, 12, 64),
        new THREE.MeshBasicMaterial({ color: 0x24402c, transparent: true, opacity: 0.9, toneMapped: false })
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.015;
      group.add(ring);

      // the foil pack (front+back pouch, self-lit); per-slot materials so ghosts can fade
      const pack = new THREE.Group();
      pack.position.y = 1.25;
      group.add(pack);
      const packMats: THREE.MeshBasicMaterial[] = [];
      void packTexP.then((tex) => {
        if (disposed) return;
        const W = 0.92;
        const H = 1.5;
        const mf = new THREE.MeshBasicMaterial({ map: tex, side: THREE.FrontSide, toneMapped: false, transparent: true });
        const mb = mf.clone();
        packMats.push(mf, mb);
        const front = new THREE.Mesh(pouchGeometry(W, H, 0.13), mf);
        const back = new THREE.Mesh(pouchGeometry(W, H, 0.13), mb);
        back.rotation.y = Math.PI;
        pack.add(front, back);
      });

      // per-seat glow light (colored on reveal)
      const glow = new THREE.PointLight(0x9aff00, 0, 4.5);
      glow.position.set(0, 1.35, 0.5);
      group.add(glow);

      slots.push({ group, pack, packMats, ring, glow, anim: { mode: "seat", t: 0, delay: i * 0.28 }, seed: Math.random() * Math.PI * 2 });
    }

    // Build a floating card slab for a revealed seat (called once per seat, lazily).
    const buildSlab = (i: number, img: string, back?: string, rarity?: string) => {
      const slot = slots[i];
      if (!slot || slot.slab) return;
      const slab = new THREE.Group();
      slab.position.set(0, 1.25, 0);
      slot.group.add(slab);
      slot.slab = slab;
      const edge = new THREE.MeshStandardMaterial({ color: 0x0a0c10, roughness: 0.4, metalness: 0.4 });
      const face = (tex: THREE.Texture) =>
        new THREE.MeshPhysicalMaterial({
          color: 0x000000,
          emissive: 0xffffff,
          emissiveMap: tex,
          emissiveIntensity: 1.0,
          roughness: 0.35,
          clearcoat: 1.0,
          clearcoatRoughness: 0.14,
        });
      loader.load(SRC(img), (tex) => {
        if (disposed) return;
        tex.colorSpace = THREE.SRGBColorSpace;
        const geo = new THREE.BoxGeometry(0.98, 1.37, 0.05);
        const backTexUrl = back;
        const mats: THREE.Material[] = [edge, edge, edge, edge, face(tex), face(tex)];
        const mesh = new THREE.Mesh(geo, mats);
        slab.add(mesh);
        if (backTexUrl) {
          loader.load(SRC(backTexUrl), (bt) => {
            if (disposed) return;
            bt.colorSpace = THREE.SRGBColorSpace;
            bt.wrapS = THREE.RepeatWrapping;
            bt.repeat.x = -1; // mirror so the back reads correctly
            mats[5] = face(bt);
            mesh.material = mats;
          });
        }
      });
      // hide the pack, light the seat in rarity color
      slot.pack.visible = false;
      const color = RARITY_GLOW[rarity ?? ""] ?? 0x9aff00;
      slot.glow.color.setHex(color);
      slot.ring.material.color.setHex(color);
    };

    // ---- resize ----
    const ro = new ResizeObserver(() => {
      if (!mount.clientWidth) return;
      renderer.setSize(mount.clientWidth, mount.clientHeight);
      camera.aspect = mount.clientWidth / mount.clientHeight;
      camera.updateProjectionMatrix();
    });
    ro.observe(mount);

    // ---- the loop ----
    const clock = new THREE.Clock();
    let settledAt: number | null = null;
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const dt = Math.min(clock.getDelta(), 0.05);
      const t = clock.elapsedTime;
      const st = stateRef.current;

      // lazily add slabs for newly revealed seats
      st.seats.forEach((s, i) => {
        if (s.revealed && s.cardImage && slots[i] && !slots[i]!.slab) buildSlab(i, s.cardImage, s.cardBack, s.rarity);
      });

      if (st.phase === "settled" && settledAt === null) settledAt = t;
      if (st.phase !== "settled") settledAt = null;

      const dim = st.phase === "revealing" ? 0.32 : st.phase === "void" ? 0.45 : 1;
      key.intensity = 260 * dim;
      (motes.material as THREE.PointsMaterial).opacity = 0.5 * dim;

      // motes drift upward
      const mp = moteGeo.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < MOTES; i++) {
        let y = mp.getY(i) + dt * 0.14;
        if (y > 6) y = 0;
        mp.setY(i, y);
      }
      mp.needsUpdate = true;

      const winnerX = st.winnerSeat !== undefined ? slotX(st.winnerSeat) : 0;

      slots.forEach((slot, i) => {
        const seat = st.seats[i];
        const claimed = !!seat;
        const hot = i === st.hotSeat && (st.phase === "waiting" || st.phase === "revealing");
        const isWinner = st.phase === "settled" && i === st.winnerSeat;

        // ring styling
        const ringMat = slot.ring.material;
        if (st.phase === "void") {
          ringMat.color.setHex(0x333a42);
          ringMat.opacity = 0.5;
        } else if (!claimed) {
          ringMat.color.setHex(0x16241b);
          ringMat.opacity = 0.45;
        } else if (isWinner) {
          ringMat.color.setHex(0x9aff00);
          ringMat.opacity = 0.75 + 0.25 * Math.sin(t * 4);
          slot.ring.scale.setScalar(1 + 0.06 * Math.sin(t * 4));
        } else if (hot && !seat?.revealed) {
          ringMat.color.setHex(0x9aff00);
          ringMat.opacity = 0.6 + 0.4 * Math.sin(t * 6);
        } else if (!seat?.revealed) {
          ringMat.color.setHex(0x24402c);
          ringMat.opacity = 0.9;
        }

        // pack behavior: ghost when unclaimed, idle spin, hot charge-up, hidden while its
        // reveal overlay plays on top
        for (const m of slot.packMats) m.opacity += ((claimed ? 1 : 0.14) - m.opacity) * Math.min(1, dt * 3);
        if (slot.pack.visible) {
          const speed = hot ? 5.5 : claimed ? 0.55 : 0.22;
          slot.pack.rotation.y += dt * speed;
          slot.pack.position.y = 1.25 + Math.sin(t * 1.6 + slot.seed) * 0.06 + (hot ? 0.14 : 0);
          const s = hot ? 1.12 : 1;
          slot.pack.scale.setScalar(slot.pack.scale.x + (s - slot.pack.scale.x) * Math.min(1, dt * 5));
          slot.pack.visible = !(st.phase === "revealing" && i === st.hotSeat);
        } else if (!seat?.revealed && !(st.phase === "revealing" && i === st.hotSeat)) {
          slot.pack.visible = true; // reveal overlay ended without a slab (shouldn't happen) — restore
        }

        // seat glow
        const targetGlow = seat?.revealed ? (isWinner ? 14 : 5.5) : hot ? 7 : 0;
        slot.glow.intensity += (targetGlow * dim - slot.glow.intensity) * Math.min(1, dt * 4);

        // slab behavior: float at seat → fly to the winner → orbit
        const slab = slot.slab;
        if (slab) {
          if (st.phase === "settled" && st.winnerSeat !== undefined) {
            const a = slot.anim;
            const since = settledAt !== null ? t - settledAt : 0;
            if (a.mode === "seat" && since > 0.5 + a.delay) {
              a.mode = "flying";
              a.t = 0;
            }
            if (a.mode === "flying") {
              a.t = Math.min(1, a.t + dt / 1.1);
              const e = 1 - Math.pow(1 - a.t, 3); // easeOutCubic
              const orbitPhase = slot.seed + t * 0.55;
              const target = new THREE.Vector3(
                winnerX - slot.group.position.x + Math.cos(orbitPhase) * 1.25,
                1.5 + Math.sin(orbitPhase * 1.4) * 0.22,
                Math.sin(orbitPhase) * 1.25
              );
              slab.position.lerpVectors(new THREE.Vector3(0, 1.25, 0), target, e);
              if (a.t >= 1) a.mode = "orbit";
            } else if (a.mode === "orbit") {
              const orbitPhase = slot.seed + t * 0.55;
              slab.position.set(
                winnerX - slot.group.position.x + Math.cos(orbitPhase) * 1.25,
                1.5 + Math.sin(orbitPhase * 1.4) * 0.22,
                Math.sin(orbitPhase) * 1.25
              );
            }
            slab.rotation.y += dt * 1.2;
          } else {
            slab.position.y = 1.25 + Math.sin(t * 1.3 + slot.seed) * 0.07;
            slab.rotation.y += dt * (st.phase === "void" ? 0.15 : 0.5);
          }
        }
      });

      // camera: slow drift; pull back for the crown
      const pullback = st.phase === "settled" ? 1.0 : 0;
      camera.position.x += (camBase.x + Math.sin(t * 0.17) * 0.5 - camera.position.x) * Math.min(1, dt * 1.4);
      camera.position.y += (camBase.y + Math.sin(t * 0.11) * 0.14 - camera.position.y) * Math.min(1, dt * 1.4);
      camera.position.z += (camBase.z + pullback - camera.position.z) * Math.min(1, dt * 0.9);
      camera.lookAt(st.phase === "settled" && st.winnerSeat !== undefined ? winnerX * 0.55 : 0, 1.15, 0);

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
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else if (mat) mat.dispose();
      });
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seatsTotal, packFront]); // scene inits once per battle shape; live state flows via stateRef

  return <div ref={mountRef} style={{ position: "absolute", inset: 0 }} />;
}
