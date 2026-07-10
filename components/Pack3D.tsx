"use client";

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { renderDpr } from "@/lib/mobile";

// A thin foil-plastic booster pack in 3D. The art PNGs are transparent cutouts,
// so the silhouette is alpha-clipped (not a rectangle). Build = front + back
// alpha-clipped faces with a dark foil "core" sandwiched between them for the
// edge, plus a satin clearcoat for the plastic/foil sheen. It's deliberately
// THIN — a flexible pouch with a card inside, not a chunky box. Slowly tumbles
// and floats for the "pulling from the vault" moment.
export default function Pack3D({
  front = "/pack-grail-front.png",
  back = "/pack-grail-back.png",
}: {
  front?: string;
  back?: string;
}) {
  const mountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;

    const W0 = () => mount.clientWidth || 360;
    const H0 = () => mount.clientHeight || 520;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(28, W0() / H0(), 0.1, 100);
    camera.position.set(0, 0, 9);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(renderDpr());
    renderer.setSize(W0(), H0());
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    mount.appendChild(renderer.domElement);

    // soft studio env so the clearcoat catches a moving glint as it turns
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;

    // neutral lighting only — light reads naturally off the surface, no tints,
    // no rim, no glow.
    scene.add(new THREE.AmbientLight(0xffffff, 0.62));
    const keyLight = new THREE.DirectionalLight(0xffffff, 0.85);
    keyLight.position.set(1.5, 2.5, 4);
    scene.add(keyLight);
    const fill = new THREE.DirectionalLight(0xffffff, 0.3);
    fill.position.set(-3, -1, 2);
    scene.add(fill);

    const group = new THREE.Group();
    group.rotation.x = -0.05;
    group.scale.setScalar(0.85);
    scene.add(group);

    const loader = new THREE.TextureLoader();
    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    const prep = (tex: THREE.Texture) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      return tex;
    };

    // printed plastic film: the art as plain albedo (NO self-lit glow), lit only
    // by the scene; a light laminate sheen so it reads as plastic, not cardboard.
    const faceMaterial = (tex: THREE.Texture) =>
      new THREE.MeshPhysicalMaterial({
        map: tex,
        roughness: 0.4,
        metalness: 0.0,
        clearcoat: 0.45,
        clearcoatRoughness: 0.26,
        envMapIntensity: 0.55,
        alphaTest: 0.5,
        alphaToCoverage: true,
        side: THREE.FrontSide,
      });

    // dark foil edge between the faces (art alpha gives the silhouette; colour
    // crushes the art to near-black so it reads as the pack's thin edge).
    const coreMaterial = (tex: THREE.Texture) =>
      new THREE.MeshPhysicalMaterial({
        map: tex,
        color: 0x0b0b0e,
        roughness: 0.7,
        metalness: 0.0,
        clearcoat: 0.2,
        envMapIntensity: 0.35,
        alphaTest: 0.5,
        alphaToCoverage: true,
        side: THREE.FrontSide,
      });

    loader.load(front, (frontTex) => {
      if (disposed) return;
      prep(frontTex);
      const iw = frontTex.image?.width || 570;
      const ih = frontTex.image?.height || 988;
      const H = 4.4;
      const W = H * (iw / ih);
      const gap = W * 0.06; // thin pouch

      const geo = new THREE.PlaneGeometry(W, H);

      const core = new THREE.Mesh(geo, coreMaterial(frontTex));
      core.scale.setScalar(0.99);
      group.add(core);

      const fMesh = new THREE.Mesh(geo, faceMaterial(frontTex));
      fMesh.position.z = gap / 2;
      group.add(fMesh);

      const addBack = (bt: THREE.Texture) => {
        const bMesh = new THREE.Mesh(geo, faceMaterial(prep(bt)));
        bMesh.rotation.y = Math.PI;
        bMesh.position.z = -gap / 2;
        group.add(bMesh);
      };
      if (back) loader.load(back, (bt) => !disposed && addBack(bt));
      else addBack(frontTex);

      camera.position.z = H * 2.1;
    });

    const ro = new ResizeObserver(() => {
      const w = W0();
      const h = H0();
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    ro.observe(mount);

    const easeOut = (x: number) => 1 - Math.pow(1 - x, 3);
    const clock = new THREE.Clock();
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const t = clock.getElapsedTime();
      group.scale.setScalar(0.85 + 0.15 * easeOut(Math.min(1, t / 0.55)));
      group.rotation.y += 0.014;
      group.rotation.x = -0.05 + Math.sin(t * 1.25) * 0.07;
      group.position.y = Math.sin(t * 1.05) * 0.07;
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
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
    };
  }, [front, back]);

  return <div ref={mountRef} className="pack3d" />;
}
