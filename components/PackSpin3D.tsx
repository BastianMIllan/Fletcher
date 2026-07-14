"use client";

// A single tier pack spinning softly — the HYPER PACK confirm modal's left side.
// EXACTLY the carousel's pack assembly (bulged pouch faces over a gold-foil silhouette
// body, unlit MeshBasicMaterial) so it can never read 2D or pick up lighting glow:
// no environment map, no clearcoat, no lights at all — the foil art as printed.

import { useEffect, useRef, type MutableRefObject } from "react";
import * as THREE from "three";
import { pouchGeometry, goldSilhouette } from "./HyperCarousel3D";
import { renderDpr } from "@/lib/mobile";

const PACK_H = 4.2;

export default function PackSpin3D({ front, back, spinRef }: { front: string; back: string; spinRef?: MutableRefObject<number> }) {
  const mountRef = useRef<HTMLDivElement>(null);
  // The parent animates spinRef.current (1 = idle soft spin; ramps up while a roll resolves). Reading
  // a ref each frame means the speed change never re-renders React or re-inits the three.js scene.

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;

    const W0 = () => mount.clientWidth || 360;
    const H0 = () => mount.clientHeight || 420;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(28, W0() / H0(), 0.1, 100);
    camera.position.set(0, 0, PACK_H * 2.2);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(renderDpr());
    renderer.setSize(W0(), H0());
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    mount.appendChild(renderer.domElement);

    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    const loader = new THREE.TextureLoader();

    const pack = new THREE.Group();
    pack.rotation.x = -0.05;
    scene.add(pack);

    const faceMat = (tex: THREE.Texture) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      return new THREE.MeshBasicMaterial({ map: tex, alphaTest: 0.5, alphaToCoverage: true, toneMapped: false, side: THREE.FrontSide });
    };

    loader.load(front, (frontTex) => {
      if (disposed) return;
      frontTex.colorSpace = THREE.SRGBColorSpace;
      frontTex.anisotropy = maxAniso;
      const img = frontTex.image as HTMLImageElement;
      const iw = img?.width || 570;
      const ih = img?.height || 988;
      const W = PACK_H * (iw / ih);
      const bulge = W * 0.07;
      const artGap = W * 0.012;

      const goldTex = goldSilhouette(img, 256, Math.max(1, Math.round(256 * (ih / iw))));
      const goldMat = () =>
        new THREE.MeshBasicMaterial({ map: goldTex, alphaTest: 0.5, alphaToCoverage: true, toneMapped: false, side: THREE.DoubleSide });
      const gf = new THREE.Mesh(pouchGeometry(W, PACK_H, bulge), goldMat());
      pack.add(gf);
      const gb = new THREE.Mesh(pouchGeometry(W, PACK_H, bulge), goldMat());
      gb.rotation.y = Math.PI;
      pack.add(gb);

      const af = new THREE.Mesh(pouchGeometry(W, PACK_H, bulge + artGap), faceMat(frontTex));
      pack.add(af);
      loader.load(back, (bt) => {
        if (disposed) return;
        const m = new THREE.Mesh(pouchGeometry(W, PACK_H, bulge + artGap), faceMat(bt));
        m.rotation.y = Math.PI;
        pack.add(m);
      });
    });

    const ro = new ResizeObserver(() => {
      const w = W0();
      const h = H0();
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    ro.observe(mount);

    const clock = new THREE.Clock();
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const t = clock.getElapsedTime();
      const s = spinRef?.current ?? 1; // 1 = idle soft spin; ramps up while a roll is resolving
      pack.rotation.y += 0.011 * s; // spin speed scales with the multiplier
      // Ease the idle wobble/float out as the spin accelerates, so a fast roll reads as a clean blur.
      const calm = Math.max(0, 1 - (s - 1) / 12);
      pack.rotation.x = -0.05 + Math.sin(t * 1.1) * 0.05 * calm;
      pack.position.y = Math.sin(t * 0.95) * 0.07 * calm; // gentle float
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

  return <div ref={mountRef} style={{ position: "absolute", inset: 0 }} />;
}
