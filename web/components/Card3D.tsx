"use client";

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { renderDpr } from "@/lib/mobile";

const PROXY = (u: string) => `/api/img?u=${encodeURIComponent(u)}`;

// A thin 3D card-slab: front texture on the front face, back on the back,
// dark beveled edge, glossy clearcoat. Auto-spins; drag to rotate.
export default function Card3D({ front, back }: { front: string; back?: string }) {
  const mountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;

    const W0 = () => mount.clientWidth || 600;
    const H0 = () => mount.clientHeight || 460;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(30, W0() / H0(), 0.1, 100);
    camera.position.set(0, 0, 8);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(renderDpr());
    renderer.setSize(W0(), H0());
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    mount.appendChild(renderer.domElement);

    // soft studio environment for the glossy clearcoat reflections
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;

    scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const key = new THREE.DirectionalLight(0xffffff, 1.0);
    key.position.set(2, 3, 4);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0xffffff, 0.4);
    fill.position.set(-3, -1, 2);
    scene.add(fill);

    const group = new THREE.Group();
    group.rotation.x = -0.04;
    scene.add(group);

    const loader = new THREE.TextureLoader();
    loader.setCrossOrigin("anonymous");
    const maxAniso = renderer.capabilities.getMaxAnisotropy();

    // self-lit image (emissiveMap = always bright/accurate) + glossy clearcoat
    const faceMaterial = (tex: THREE.Texture) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      return new THREE.MeshPhysicalMaterial({
        color: 0x000000,
        emissive: 0xffffff,
        emissiveMap: tex,
        emissiveIntensity: 1.0,
        roughness: 1.0,
        metalness: 0.0,
        clearcoat: 1.0,
        clearcoatRoughness: 0.12,
      });
    };

    loader.load(PROXY(front), (frontTex) => {
      if (disposed) return;
      const iw = (frontTex.image && frontTex.image.width) || 63;
      const ih = (frontTex.image && frontTex.image.height) || 88;
      const aspect = iw / ih;
      const H = 4.2;
      const W = H * aspect;
      const depth = Math.max(W, H) * 0.02;

      const body = new THREE.Mesh(
        new THREE.BoxGeometry(W * 0.99, H * 0.99, depth),
        new THREE.MeshStandardMaterial({ color: 0x0b0b0d, roughness: 0.45, metalness: 0.25 })
      );
      group.add(body);

      const fMesh = new THREE.Mesh(new THREE.PlaneGeometry(W, H), faceMaterial(frontTex));
      fMesh.position.z = depth / 2 + 0.002;
      group.add(fMesh);

      const addBack = (bt: THREE.Texture) => {
        const bMesh = new THREE.Mesh(new THREE.PlaneGeometry(W, H), faceMaterial(bt));
        bMesh.rotation.y = Math.PI;
        bMesh.position.z = -depth / 2 - 0.002;
        group.add(bMesh);
      };
      // Real back image when CC provides one (files[1]); otherwise a branded FLETCHER card-back —
      // NEVER the front texture again (that made the card look identical on both sides).
      if (back) loader.load(PROXY(back), (bt) => !disposed && addBack(bt), undefined, () => !disposed && loader.load("/card-back.svg", (bt) => !disposed && addBack(bt)));
      else loader.load("/card-back.svg", (bt) => !disposed && addBack(bt), undefined, () => !disposed && addBack(frontTex));

      camera.position.z = H * 2.4;
    });

    // --- interaction: drag to rotate, auto-spin otherwise ---
    let autoRot = true;
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    let vel = 0;
    let resumeTimer: ReturnType<typeof setTimeout> | null = null;
    const el = renderer.domElement;

    const onDown = (e: PointerEvent) => {
      dragging = true;
      autoRot = false;
      if (resumeTimer) clearTimeout(resumeTimer);
      lastX = e.clientX;
      lastY = e.clientY;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {}
    };
    const onMove = (e: PointerEvent) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      group.rotation.y += dx * 0.009;
      group.rotation.x = THREE.MathUtils.clamp(group.rotation.x + dy * 0.009, -0.7, 0.7);
      vel = dx * 0.009;
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      resumeTimer = setTimeout(() => {
        autoRot = true;
      }, 1500);
    };
    el.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);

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
      if (!dragging) {
        if (autoRot) {
          group.rotation.y += 0.006;
          group.rotation.x += (-0.04 - group.rotation.x) * 0.04;
        } else {
          group.rotation.y += vel;
          vel *= 0.94;
        }
      }
      group.position.y = Math.sin(t * 0.9) * 0.05;
      renderer.render(scene, camera);
    };
    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      if (resumeTimer) clearTimeout(resumeTimer);
      ro.disconnect();
      el.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
        const killMat = (m: THREE.Material) => {
          const pm = m as THREE.MeshPhysicalMaterial;
          pm.map?.dispose();
          pm.emissiveMap?.dispose();
          m.dispose();
        };
        if (Array.isArray(mat)) mat.forEach(killMat);
        else if (mat) killMat(mat);
      });
      envTex.dispose();
      pmrem.dispose();
      renderer.dispose();
      try {
        renderer.forceContextLoss();
      } catch {}
      if (el.parentNode === mount) mount.removeChild(el);
    };
  }, [front, back]);

  return <div ref={mountRef} className="card3d" />;
}
