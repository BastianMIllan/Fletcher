"use client";

// The Grail Break showcase — a full three.js stage: pitch-black room, a circular dais
// with red underglow, a stacked rectangular pedestal with chrome FLETCHER lettering, and
// a smoked-glass display case with warm-lit edges and its own interior ceiling light.
// The slab inside spins slowly (front + back faces, same treatment as Card3D); the case
// and pedestal are STATIC. Drag orbits the camera within limits, the wheel dollies toward
// the card. Crack lines on the glass grow with `damage`; the panes only blow out when
// `broken` flips true — i.e. after the chain has emitted SlabBroken.

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { FontLoader } from "three/examples/jsm/loaders/FontLoader.js";
import { TextGeometry } from "three/examples/jsm/geometries/TextGeometry.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RectAreaLightUniformsLib } from "three/examples/jsm/lights/RectAreaLightUniformsLib.js";
import helvetikerBold from "three/examples/fonts/helvetiker_bold.typeface.json";
import { renderDpr, isMobileViewport } from "@/lib/mobile";

// LTC lookup tables for RectAreaLight — init once per page, not per mount
let rectAreaInit = false;
function ensureRectArea(): void {
  if (!rectAreaInit) {
    RectAreaLightUniformsLib.init();
    rectAreaInit = true;
  }
}

const PROXY = (u: string) => (u.startsWith("http") ? `/api/img?u=${encodeURIComponent(u)}` : u);

// ---- stage dimensions (world units, ground plane at y = 0) ----
const CW = 3.5, CH = 3.6, CD = 2.5; // glass case
const TOP_Y = 2.8; //                  pedestal platform top (case base)
const CASE_Y = TOP_Y + CH / 2; //      case center (≈ 4.6)
// Camera look-at: right of the pedestal so the composition sits LEFT of the floating
// value panel; framed so case + pedestal lettering both stay in view.
const TARGET = new THREE.Vector3(1.9, 3.45, 0);

type Props = {
  front?: string | null; //  prize slab photo (live rounds); null => stylized demo slab
  back?: string | null; //   card back; null => branded FLETCHER back
  demoName?: string;
  demoGrade?: string;
  damage: number; //         0..1 — totalHits / maxHits
  broken: boolean; //        true once SlabBroken has been emitted
  flashKey?: number; //      increment to play a hit-impact shake
  centered?: boolean; //     hub mode: compose the case dead-center (the game page sits it left)
};

export default function GrailShowcase3D({ front, back, demoName = "GRAIL SLAB", demoGrade = "GEM-MT 10", damage, broken, flashKey = 0, centered = false }: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  // live-updatable knobs the render loop reads — scene rebuilds only when textures change
  const knobs = useRef({ damage, broken, flashKey });
  knobs.current.damage = damage;
  knobs.current.broken = broken;
  knobs.current.flashKey = flashKey;

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;

    const W0 = () => mount.clientWidth || 800;
    const H0 = () => mount.clientHeight || 640;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x030304);
    scene.fog = new THREE.Fog(0x030304, 16, 34);

    const camera = new THREE.PerspectiveCamera(34, W0() / H0(), 0.1, 100);

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(renderDpr());
    renderer.setSize(W0(), H0());
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    mount.appendChild(renderer.domElement);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    scene.environmentIntensity = 0.22; // just enough for the chrome + glass to live

    // post: subtle bloom — the strips, fixture and chrome highlights get their glow here
    const composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, camera));
    const bloom = new UnrealBloomPass(new THREE.Vector2(W0(), H0()), 0.3, 0.5, 0.8);
    composer.addPass(bloom);
    composer.addPass(new OutputPass());

    // ============================ the room ============================
    const floorTex = makeFloorTexture();
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(40, 48),
      new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.85, metalness: 0.2 })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);

    // a faint warm wall-glow far behind the pedestal — silhouette separation
    const wallGlow = new THREE.Mesh(
      new THREE.PlaneGeometry(34, 20),
      new THREE.MeshBasicMaterial({ map: makeWallGlowTexture(), transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false, fog: false })
    );
    wallGlow.position.set(0, 6, -10);
    scene.add(wallGlow);

    // brushed dark metal — shared by dais + pedestal so the set reads as one machined piece
    const brushed = makeBrushedMetalTextures();

    // round dais under the pedestal + the red halo bleeding onto the floor
    const dais = new THREE.Mesh(
      new THREE.CylinderGeometry(4.1, 4.25, 0.22, 48),
      new THREE.MeshStandardMaterial({ map: brushed.map, roughnessMap: brushed.rough, roughness: 1, metalness: 0.6, envMapIntensity: 0.8 })
    );
    dais.position.y = 0.11;
    dais.receiveShadow = true;
    scene.add(dais);
    const halo = new THREE.Mesh(
      new THREE.PlaneGeometry(13, 13),
      new THREE.MeshBasicMaterial({ map: makeHaloTexture(), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    halo.rotation.x = -Math.PI / 2;
    halo.position.y = 0.012;
    scene.add(halo);

    // ---- lighting: warm overhead key, red pedestal accents, near-black falloff ----
    // Constant intensities — no per-frame randomness (that's what flickered before).
    scene.add(new THREE.AmbientLight(0x34363c, 0.4));
    const key = new THREE.SpotLight(0xffe2bc, 360, 0, 0.36, 0.85, 2);
    key.position.set(3.0, 13.5, 6.0);
    key.target.position.set(0, CASE_Y, 0);
    key.castShadow = true;
    /* phone GPUs choke on a 2048^2 PCF-soft map (16MB + 4x the taps); 1024 is
       visually identical at phone scale */
    const shadowRes = isMobileViewport() ? 1024 : 2048;
    key.shadow.mapSize.set(shadowRes, shadowRes);
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.03; // kills acne banding on the big flat tiers
    scene.add(key, key.target);
    // (no red point lights on the plate — they read as hotspots; the red comes from the
    //  emissive strips + halo, and bloom gives them their glow)
    // back rim — separates the case + pedestal silhouette from the void
    const rim = new THREE.DirectionalLight(0x9fb4dd, 0.55);
    rim.position.set(-4, 9, -9);
    const fill = new THREE.DirectionalLight(0x8fa3c8, 0.16);
    fill.position.set(0, 4, 10);
    scene.add(rim, fill);

    const loader = new THREE.TextureLoader();
    loader.setCrossOrigin("anonymous");
    const maxAniso = renderer.capabilities.getMaxAnisotropy();

    // ============================ pedestal (static, stacked tiers) ============================
    const pedestalMat = new THREE.MeshStandardMaterial({
      map: brushed.map,
      roughnessMap: brushed.rough,
      roughness: 1,
      metalness: 0.62,
      envMapIntensity: 0.85,
    });
    const block = (w: number, h: number, d: number, yBase: number) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), pedestalMat);
      m.position.y = yBase + h / 2;
      m.castShadow = true;
      m.receiveShadow = true;
      scene.add(m);
      return m;
    };
    block(5.4, 1.5, 3.2, 0.22); //  base block (carries the brand)
    block(5.9, 0.24, 3.6, 1.72); // lip
    block(4.9, 0.34, 2.9, 1.96); // step
    block(4.4, 0.5, 2.7, 2.3); //   platform the case sits on

    // red LED underglow — done the right way: RectAreaLights actually LIGHTING the
    // metal surfaces (linear falloff, no sprites, no hotspots). The only visible red
    // "object" is the soft floor halo around the dais.
    ensureRectArea();
    const lipLed = new THREE.RectAreaLight(0xc6ff3a, 7, 5.2, 0.3);
    lipLed.position.set(0, 1.6, 1.78);
    lipLed.lookAt(0, 0.1, 3.4); // washes down over the brand plate
    const baseLed = new THREE.RectAreaLight(0xc6ff3a, 4, 4.8, 0.25);
    baseLed.position.set(0, 0.32, 1.66);
    baseLed.lookAt(0, -0.6, 3.6); // washes the dais in front of the base
    scene.add(lipLed, baseLed);

    // recessed brand plate on the base front (the framed dark panel in the reference)
    const plate = new THREE.Mesh(
      new THREE.BoxGeometry(4.95, 1.18, 0.06),
      new THREE.MeshStandardMaterial({ map: makePlateTexture(), roughness: 0.5, metalness: 0.35 })
    );
    plate.position.set(0, 0.97, 1.63);
    scene.add(plate);

    // chrome FLETCHER + red tagline on the plate
    try {
      const font = new FontLoader().parse(helvetikerBold as unknown as Parameters<FontLoader["parse"]>[0]);
      const textGeo = new TextGeometry("FLETCHER", {
        font,
        size: 0.44,
        depth: 0.1,
        curveSegments: 6,
        bevelEnabled: true,
        bevelThickness: 0.018,
        bevelSize: 0.013,
        bevelSegments: 2,
      });
      textGeo.computeBoundingBox();
      const bb = textGeo.boundingBox!;
      const text = new THREE.Mesh(
        textGeo,
        new THREE.MeshStandardMaterial({ color: 0xd4dae6, roughness: 0.2, metalness: 1.0, envMapIntensity: 1.5 })
      );
      text.position.set(-(bb.max.x - bb.min.x) / 2, 0.95, 1.67);
      text.castShadow = true;
      scene.add(text);
    } catch {
      /* font parse failure — pedestal just stays unbranded */
    }
    const tagline = new THREE.Mesh(
      new THREE.PlaneGeometry(2.6, 0.18),
      new THREE.MeshBasicMaterial({ map: makeTaglineTexture(), transparent: true, fog: false })
    );
    tagline.position.set(0, 0.68, 1.675);
    scene.add(tagline);

    // ============================ glass case (static) ============================
    // dark display box: opaque inner back wall + glossy interior floor, smoked-glass
    // panes in two passes (back faces then front faces — single double-sided transparent
    // boxes self-sort per frame and shimmer; this doesn't), thin warm-metal frame beams.
    const innerBack = new THREE.Mesh(
      new THREE.BoxGeometry(CW - 0.08, CH - 0.08, 0.07),
      new THREE.MeshStandardMaterial({ color: 0x0b0c10, roughness: 0.55, metalness: 0.4 })
    );
    innerBack.position.set(0, CASE_Y, -CD / 2 + 0.1);
    const innerFloor = new THREE.Mesh(
      new THREE.BoxGeometry(CW - 0.08, 0.06, CD - 0.08),
      new THREE.MeshStandardMaterial({ color: 0x0a0b0f, roughness: 0.25, metalness: 0.7, envMapIntensity: 0.6 })
    );
    innerFloor.position.set(0, TOP_Y + 0.03, 0);
    innerFloor.receiveShadow = true;
    scene.add(innerBack, innerFloor);

    const caseGeo = new THREE.BoxGeometry(CW, CH, CD);
    const glassBase = {
      color: 0x39424d, //  smoked tint
      metalness: 0,
      roughness: 0.06,
      transparent: true,
      opacity: 0.16,
      clearcoat: 1,
      clearcoatRoughness: 0.08,
      depthWrite: false,
      fog: false,
    } as const;
    const glassBackMat = new THREE.MeshPhysicalMaterial({ ...glassBase, side: THREE.BackSide });
    const glassFrontMat = new THREE.MeshPhysicalMaterial({ ...glassBase, side: THREE.FrontSide });
    const glassBack = new THREE.Mesh(caseGeo, glassBackMat);
    const glassFront = new THREE.Mesh(caseGeo, glassFrontMat);
    glassBack.renderOrder = 3;
    glassFront.renderOrder = 4;
    glassBack.position.y = glassFront.position.y = CASE_Y;
    scene.add(glassBack, glassFront);

    const beamMat = new THREE.MeshStandardMaterial({ color: 0xb6ac9d, roughness: 0.28, metalness: 1.0, envMapIntensity: 1.1 });
    const beams = new THREE.Group();
    const B = 0.038;
    const beam = (w: number, h: number, d: number, x: number, y: number, z: number) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), beamMat);
      m.position.set(x, y, z);
      beams.add(m);
    };
    for (const sy of [-1, 1]) for (const sz of [-1, 1]) beam(CW + B, B, B, 0, CASE_Y + (sy * CH) / 2, (sz * CD) / 2);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) beam(B, CH + B, B, (sx * CW) / 2, CASE_Y, (sz * CD) / 2);
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) beam(B, B, CD + B, (sx * CW) / 2, CASE_Y + (sy * CH) / 2, 0);
    scene.add(beams);

    // interior ceiling light: visible fixture + a tight warm spot washing the slab
    const fixture = new THREE.Mesh(
      new THREE.CircleGeometry(0.22, 24),
      new THREE.MeshBasicMaterial({ color: 0xfff3df, fog: false })
    );
    fixture.rotation.x = Math.PI / 2;
    fixture.position.set(0, CASE_Y + CH / 2 - 0.06, 0.2);
    scene.add(fixture);
    const caseSpot = new THREE.SpotLight(0xfff0d8, 60, 7, 0.85, 0.9, 2);
    caseSpot.position.copy(fixture.position);
    caseSpot.target.position.set(0, TOP_Y + 0.5, 0.2);
    scene.add(caseSpot, caseSpot.target);

    // crack overlay just inside the front pane (persistent damage web)
    const crackMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
    const crackPane = new THREE.Mesh(new THREE.PlaneGeometry(CW * 0.97, CH * 0.97), crackMat);
    crackPane.position.set(0, CASE_Y, CD / 2 - 0.05);
    crackPane.renderOrder = 2;
    scene.add(crackPane);
    let crackBucket = -1;

    // HIT IMPACT pane — a single bright web that flashes up where the swing lands and
    // heals back out over ~a second (the persistent web above stays as it was)
    const impactMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
    const impactPane = new THREE.Mesh(new THREE.PlaneGeometry(CW * 0.97, CH * 0.97), impactMat);
    impactPane.position.set(0, CASE_Y, CD / 2 - 0.06);
    impactPane.renderOrder = 2;
    scene.add(impactPane);
    let impactT = -1;

    // WHITE FLASH quad pinned to the camera — fires between full-crack and blowout
    scene.add(camera);
    const flashMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthTest: false, depthWrite: false, fog: false });
    const flashQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), flashMat);
    flashQuad.renderOrder = 999;
    flashQuad.frustumCulled = false;
    flashQuad.position.set(0, 0, -0.5);
    camera.add(flashQuad);
    let flashT = -1;

    // ============================ the slab (the only thing that spins) ============================
    const slab = new THREE.Group();
    slab.position.set(0, CASE_Y - 0.15, 0);
    scene.add(slab);

    const faceMaterial = (tex: THREE.Texture) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      return new THREE.MeshPhysicalMaterial({
        color: 0x000000,
        emissive: 0xffffff,
        emissiveMap: tex,
        emissiveIntensity: 0.92,
        roughness: 1.0,
        metalness: 0.0,
        clearcoat: 1.0,
        clearcoatRoughness: 0.12,
      });
    };
    const buildSlab = (frontTex: THREE.Texture, backTex: THREE.Texture) => {
      if (disposed) return;
      const iw = (frontTex.image as { width?: number })?.width || 512;
      const ih = (frontTex.image as { height?: number })?.height || 716;
      const H = 2.1;
      const W = H * (iw / ih);
      const depth = Math.max(W, H) * 0.03;
      const body = new THREE.Mesh(
        new THREE.BoxGeometry(W * 0.99, H * 0.99, depth),
        new THREE.MeshStandardMaterial({ color: 0x0b0b0d, roughness: 0.45, metalness: 0.25 })
      );
      body.castShadow = true;
      const f = new THREE.Mesh(new THREE.PlaneGeometry(W, H), faceMaterial(frontTex));
      f.position.z = depth / 2 + 0.002;
      const b = new THREE.Mesh(new THREE.PlaneGeometry(W, H), faceMaterial(backTex));
      b.rotation.y = Math.PI;
      b.position.z = -depth / 2 - 0.002;
      slab.add(body, f, b);
    };
    const demoBack = () => makeBrandedBackTexture();
    if (front) {
      loader.load(
        PROXY(front),
        (ft) => {
          if (back) loader.load(PROXY(back), (bt) => buildSlab(ft, bt), undefined, () => buildSlab(ft, demoBack()));
          else buildSlab(ft, demoBack());
        },
        undefined,
        () => buildSlab(makeDemoSlabTexture(demoName, demoGrade), demoBack())
      );
    } else {
      buildSlab(makeDemoSlabTexture(demoName, demoGrade), demoBack());
    }

    // ============================ shatter shards ============================
    // REAL GLASS, not confetti: irregular triangles in lots of sizes, glassy physical
    // material that glints off the environment, panes that initially keep their pane's
    // orientation and then tumble under gravity.
    let shards: THREE.InstancedMesh | null = null;
    type Shard = { p: THREE.Vector3; v: THREE.Vector3; base: THREE.Euler; spin: THREE.Vector3; s: THREE.Vector3 };
    let shardData: Shard[] = [];
    let shatterT = -1;
    const triGeo = new THREE.BufferGeometry();
    triGeo.setAttribute("position", new THREE.Float32BufferAttribute([-0.5, -0.35, 0, 0.55, -0.2, 0, -0.05, 0.55, 0], 3));
    triGeo.computeVertexNormals();
    const spawnShards = () => {
      const N = isMobileViewport() ? 60 : 150; // pure visual flourish — fewer shards, same break
      shards = new THREE.InstancedMesh(
        triGeo,
        new THREE.MeshPhysicalMaterial({
          color: 0xcfe0ff,
          transparent: true,
          opacity: 0.5,
          roughness: 0.03,
          metalness: 0,
          clearcoat: 1,
          clearcoatRoughness: 0.05,
          envMapIntensity: 1.7,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
        N
      );
      shardData = [];
      const dummy = new THREE.Object3D();
      for (let i = 0; i < N; i++) {
        const side = Math.floor(Math.random() * 4);
        const u = Math.random() - 0.5;
        const h = CASE_Y + (Math.random() - 0.5) * CH;
        const p =
          side === 0 ? new THREE.Vector3(u * CW, h, CD / 2)
          : side === 1 ? new THREE.Vector3(u * CW, h, -CD / 2)
          : side === 2 ? new THREE.Vector3(CW / 2, h, u * CD)
          : new THREE.Vector3(-CW / 2, h, u * CD);
        const n = side === 0 ? new THREE.Vector3(0, 0, 1) : side === 1 ? new THREE.Vector3(0, 0, -1) : side === 2 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(-1, 0, 0);
        // mostly outward + a touch of up — glass falls, it doesn't fly like streamers
        const v = n.clone().multiplyScalar(0.9 + Math.random() * 2.2).add(new THREE.Vector3((Math.random() - 0.5) * 0.8, 0.2 + Math.random() * 0.9, (Math.random() - 0.5) * 0.8));
        // start in the pane's plane, then tumble
        const base = side < 2 ? new THREE.Euler(0, 0, Math.random() * Math.PI * 2) : new THREE.Euler(0, Math.PI / 2, Math.random() * Math.PI * 2);
        const spin = new THREE.Vector3((Math.random() - 0.5) * 7, (Math.random() - 0.5) * 7, (Math.random() - 0.5) * 9);
        const big = Math.random() < 0.18; // a few large panes among the slivers
        const s = new THREE.Vector3(
          (big ? 0.5 : 0.12) + Math.random() * (big ? 0.55 : 0.22),
          (big ? 0.5 : 0.12) + Math.random() * (big ? 0.55 : 0.22),
          1
        );
        shardData.push({ p, v, base, spin, s });
        dummy.position.copy(p);
        dummy.rotation.copy(base);
        dummy.scale.copy(s);
        dummy.updateMatrix();
        shards.setMatrixAt(i, dummy.matrix);
      }
      scene.add(shards);
      shatterT = 0;
    };

    // ============================ camera: clamped orbit + dolly ============================
    // SLABZ-style: limited freedom. Drag = orbit horizontally, wheel = zoom toward the
    // card. The PITCH IS LOCKED at the low hero angle (slightly below the case, seeing
    // up under the lip) — vertical drag is disabled on purpose. The camera starts fully
    // zoomed out, slightly left of front: the locked hero shot.
    const YAW_MAX = 0.8, PITCH = -0.03, R_MIN = 4.4, R_MAX = 13.6;
    const START = { yaw: -0.28 };
    const fitRadius = () => R_MAX;
    const orbit = { yaw: START.yaw, pitch: PITCH, radius: R_MAX };
    const want = { yaw: START.yaw, pitch: PITCH, radius: R_MAX };

    let dragging = false, lastX = 0, lastY = 0;
    const el = renderer.domElement;
    const onDown = (e: PointerEvent) => {
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
      el.style.cursor = "grabbing";
      try { el.setPointerCapture(e.pointerId); } catch {}
    };
    const onMove = (e: PointerEvent) => {
      if (!dragging) return;
      want.yaw = THREE.MathUtils.clamp(want.yaw - (e.clientX - lastX) * 0.005, -YAW_MAX, YAW_MAX);
      lastX = e.clientX;
      lastY = e.clientY; // pitch is locked — horizontal orbit only
    };
    const onUp = () => {
      dragging = false;
      el.style.cursor = "grab";
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      want.radius = THREE.MathUtils.clamp(want.radius + e.deltaY * 0.004, R_MIN, R_MAX);
    };
    el.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    el.addEventListener("wheel", onWheel, { passive: false });

    const ro = new ResizeObserver(() => {
      const w = W0(), h = H0();
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      composer.setSize(w, h);
      want.radius = Math.max(want.radius, fitRadius() - 0.5); // keep narrow viewports framed
    });
    ro.observe(mount);

    // ============================ render loop ============================
    const clock = new THREE.Clock();
    let raf = 0;
    let wasBroken = knobs.current.broken; // broken on mount => no blowout, just no case
    if (wasBroken) {
      glassBackMat.opacity = glassFrontMat.opacity = 0;
      beams.visible = false;
      crackMat.opacity = 0;
      fixture.visible = false;
      innerBack.visible = false;
      caseSpot.intensity = 110;
    }
    let lastFlash = knobs.current.flashKey;
    let shake = 0;
    let breakT = -1; // the crack-up phase of the break sequence (flash + blowout follow)

    const tick = () => {
      raf = requestAnimationFrame(tick);
      const dt = Math.min(clock.getDelta(), 0.05);
      const t = clock.getElapsedTime();
      const k = knobs.current;

      // slab spin + bob — the showcase's only idle motion
      slab.rotation.y += dt * 0.45;
      slab.position.y = CASE_Y - 0.15 + Math.sin(t * 0.8) * 0.04;

      // damped orbit (zoom dollies toward the slab — the camera target IS the card)
      orbit.yaw += (want.yaw - orbit.yaw) * Math.min(1, dt * 7);
      orbit.pitch += (want.pitch - orbit.pitch) * Math.min(1, dt * 7);
      orbit.radius += (want.radius - orbit.radius) * Math.min(1, dt * 6);
      const zoomIn = 1 - (orbit.radius - R_MIN) / (R_MAX - R_MIN); // 0 far .. 1 close
      const targetX = centered ? 0 : TARGET.x; // hub panels need the case dead-center
      const lookY = THREE.MathUtils.lerp(TARGET.y, CASE_Y - 0.15, zoomIn);
      const lookX = THREE.MathUtils.lerp(targetX, centered ? 0 : 0.25, zoomIn);
      camera.position.set(
        lookX + Math.sin(orbit.yaw) * Math.cos(orbit.pitch) * orbit.radius,
        lookY + Math.sin(orbit.pitch) * orbit.radius,
        Math.cos(orbit.yaw) * Math.cos(orbit.pitch) * orbit.radius
      );
      // HIT: camera shake + a one-off impact web that flashes up and heals back out
      if (k.flashKey !== lastFlash) {
        lastFlash = k.flashKey;
        shake = 0.5;
        impactT = 0;
        impactMat.map?.dispose();
        impactMat.map = makeImpactCrackTexture(k.flashKey);
        impactMat.needsUpdate = true;
      }
      if (impactT >= 0) {
        impactT += dt;
        // snap in fast, hold a beat, heal out
        impactMat.opacity = impactT < 0.1 ? impactT / 0.1 : Math.max(0, 1 - (impactT - 0.25) / 1.0);
        if (impactT > 1.3) {
          impactT = -1;
          impactMat.opacity = 0;
        }
      }
      if (shake > 0) {
        shake = Math.max(0, shake - dt);
        camera.position.x += Math.sin(t * 70) * shake * 0.09;
        camera.position.y += Math.cos(t * 63) * shake * 0.07;
      }
      camera.lookAt(lookX, lookY, 0);

      // cracks track damage (rebucketed — never regenerated per frame)
      const bucket = Math.min(25, Math.floor(k.damage * 25));
      if (!k.broken && bucket !== crackBucket) {
        crackBucket = bucket;
        crackMat.map?.dispose();
        crackMat.map = makeCrackTexture(k.damage);
        crackMat.opacity = Math.min(0.55, 0.05 + k.damage * 0.55);
        crackMat.needsUpdate = true;
      }

      // SlabBroken: the full sequence — dense crack-up, white flash, THEN the blowout
      if (k.broken && !wasBroken) {
        wasBroken = true;
        breakT = 0;
        shake = 0.65; // the killing blow rumbles
        crackMat.map?.dispose();
        crackMat.map = makeCrackTexture(1.6); // the whole pane webs over
        crackMat.needsUpdate = true;
      }
      if (breakT >= 0) {
        breakT += dt;
        if (breakT < 0.6) {
          crackMat.opacity = Math.min(1, breakT / 0.45); // webbing races across the glass
        } else if (shatterT < 0) {
          flashT = 0; //   …the flash…
          spawnShards(); // …and the panes let go
          fixture.visible = false; //  the case's own light fixture goes with the case
          innerBack.visible = false; // …and so does its back wall — nothing left but the slab
          caseSpot.intensity = 110; //  hero light on the freed slab
          breakT = -1;
        }
      }
      if (flashT >= 0) {
        flashT += dt;
        flashMat.opacity = flashT < 0.07 ? flashT / 0.07 : Math.max(0, 1 - (flashT - 0.07) / 0.5);
        bloom.strength = 0.3 + flashMat.opacity * 1.4; // the flash blooms the whole frame
        if (flashT > 0.65) {
          flashT = -1;
          flashMat.opacity = 0;
          bloom.strength = 0.3;
        }
      }
      if (shatterT >= 0 && shards) {
        shatterT += dt;
        glassBackMat.opacity = glassFrontMat.opacity = Math.max(0, 0.16 - shatterT * 0.4);
        crackMat.opacity = Math.max(0, crackMat.opacity - dt * 2.2);
        impactMat.opacity = 0;
        beams.visible = shatterT < 0.2;
        const dummy = new THREE.Object3D();
        for (let i = 0; i < shardData.length; i++) {
          const s = shardData[i];
          s.v.y -= dt * 5.2; //  real gravity — glass drops
          s.v.multiplyScalar(1 - dt * 0.4); // air drag
          s.p.addScaledVector(s.v, dt);
          if (s.p.y < 0.03) {
            // shards land on the floor/dais and stay
            s.p.y = 0.03;
            s.v.set(0, 0, 0);
            s.spin.multiplyScalar(0);
          }
          dummy.position.copy(s.p);
          dummy.rotation.set(s.base.x + s.spin.x * shatterT, s.base.y + s.spin.y * shatterT, s.base.z + s.spin.z * shatterT);
          dummy.scale.copy(s.s);
          dummy.updateMatrix();
          shards.setMatrixAt(i, dummy.matrix);
        }
        shards.instanceMatrix.needsUpdate = true;
        // hold full glassiness while airborne, then fade the debris out on the floor
        (shards.material as THREE.Material & { opacity: number }).opacity = shatterT < 1.6 ? 0.5 : Math.max(0, 0.5 - (shatterT - 1.6) * 0.45);
        if (shatterT > 3.0) {
          scene.remove(shards);
          (shards.material as THREE.Material).dispose();
          shards = null;
          shatterT = -1;
        }
      }

      composer.render();
    };
    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      el.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      el.removeEventListener("wheel", onWheel);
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
      triGeo.dispose();
      composer.dispose();
      renderer.dispose();
      try { renderer.forceContextLoss(); } catch {}
      if (el.parentNode === mount) mount.removeChild(el);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [front, back, demoName, demoGrade, centered]);

  return <div ref={mountRef} style={{ width: "100%", height: "100%", cursor: "grab", touchAction: "none" }} />;
}

// ============================ canvas textures ============================

/** Brushed dark metal — color + roughness maps shared by the dais and pedestal tiers. */
function makeBrushedMetalTextures(): { map: THREE.CanvasTexture; rough: THREE.CanvasTexture } {
  const make = (base: string, streak: (x: CanvasRenderingContext2D, rng: () => number) => void) => {
    const c = document.createElement("canvas");
    c.width = 512;
    c.height = 512;
    const x = c.getContext("2d")!;
    x.fillStyle = base;
    x.fillRect(0, 0, 512, 512);
    streak(x, mulberry(7));
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    return tex;
  };
  const map = make("#101218", (x, rng) => {
    // fine horizontal grain
    for (let i = 0; i < 1600; i++) {
      const y = rng() * 512;
      const w = 30 + rng() * 220;
      const lighter = rng() > 0.5;
      x.strokeStyle = lighter ? `rgba(190,200,220,${0.012 + rng() * 0.03})` : `rgba(0,0,0,${0.04 + rng() * 0.08})`;
      x.lineWidth = 1;
      x.beginPath();
      x.moveTo(rng() * 512, y);
      x.lineTo(rng() * 512 + w, y);
      x.stroke();
    }
    // soft top sheen
    const g = x.createLinearGradient(0, 0, 0, 512);
    g.addColorStop(0, "rgba(150,165,195,0.08)");
    g.addColorStop(0.4, "rgba(0,0,0,0)");
    x.fillStyle = g;
    x.fillRect(0, 0, 512, 512);
  });
  map.colorSpace = THREE.SRGBColorSpace;
  const rough = make("#6e6e6e", (x, rng) => {
    for (let i = 0; i < 1200; i++) {
      const y = rng() * 512;
      x.strokeStyle = rng() > 0.5 ? `rgba(255,255,255,${0.03 + rng() * 0.06})` : `rgba(0,0,0,${0.04 + rng() * 0.08})`;
      x.lineWidth = 1;
      x.beginPath();
      x.moveTo(rng() * 512, y);
      x.lineTo(rng() * 512 + 200, y);
      x.stroke();
    }
  });
  return { map, rough };
}

/** Dark floor with a pool of light around the dais — subtle speckle so it isn't flat. */
function makeFloorTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 1024;
  c.height = 1024;
  const x = c.getContext("2d")!;
  x.fillStyle = "#060709";
  x.fillRect(0, 0, 1024, 1024);
  const pool = x.createRadialGradient(512, 512, 60, 512, 512, 470);
  pool.addColorStop(0, "rgba(150,150,170,0.16)");
  pool.addColorStop(0.45, "rgba(90,90,110,0.07)");
  pool.addColorStop(1, "rgba(0,0,0,0)");
  x.fillStyle = pool;
  x.fillRect(0, 0, 1024, 1024);
  const rng = mulberry(11);
  for (let i = 0; i < 9000; i++) {
    const px = rng() * 1024;
    const py = rng() * 1024;
    x.fillStyle = rng() > 0.5 ? `rgba(255,255,255,${rng() * 0.025})` : `rgba(0,0,0,${rng() * 0.08})`;
    x.fillRect(px, py, 1.4, 1.4);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Faint warm glow on the far wall — lifts the silhouette out of the void. */
function makeWallGlowTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 320;
  const x = c.getContext("2d")!;
  const g = x.createRadialGradient(256, 200, 20, 256, 200, 260);
  g.addColorStop(0, "rgba(120,110,130,0.20)");
  g.addColorStop(0.5, "rgba(80,60,80,0.08)");
  g.addColorStop(1, "rgba(0,0,0,0)");
  x.fillStyle = g;
  x.fillRect(0, 0, 512, 320);
  return new THREE.CanvasTexture(c);
}

/** The framed brand plate the wordmark sits on. */
function makePlateTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 1024;
  c.height = 256;
  const x = c.getContext("2d")!;
  const g = x.createLinearGradient(0, 0, 0, 256);
  g.addColorStop(0, "#0e0f13");
  g.addColorStop(0.5, "#080a0e");
  g.addColorStop(1, "#0d0e12");
  x.fillStyle = g;
  x.fillRect(0, 0, 1024, 256);
  // hairline frame + corner sheen, like a machined inset panel
  x.strokeStyle = "rgba(200,210,230,0.18)";
  x.lineWidth = 3;
  x.strokeRect(10, 10, 1004, 236);
  x.strokeStyle = "rgba(198, 255, 58,0.22)";
  x.lineWidth = 1.5;
  x.strokeRect(18, 18, 988, 220);
  const rng = mulberry(23);
  for (let i = 0; i < 700; i++) {
    const y = rng() * 256;
    x.strokeStyle = rng() > 0.5 ? `rgba(190,200,220,${0.008 + rng() * 0.02})` : `rgba(0,0,0,${0.03 + rng() * 0.06})`;
    x.lineWidth = 1;
    x.beginPath();
    x.moveTo(rng() * 1024, y);
    x.lineTo(rng() * 1024 + 160, y);
    x.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Soft red halo that bleeds from under the dais onto the floor. */
function makeHaloTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 512;
  const x = c.getContext("2d")!;
  const ring = x.createRadialGradient(256, 256, 120, 256, 256, 250);
  ring.addColorStop(0, "rgba(0,0,0,0)");
  ring.addColorStop(0.62, "rgba(198, 255, 58,0.28)");
  ring.addColorStop(0.78, "rgba(198, 255, 58,0.1)");
  ring.addColorStop(1, "rgba(0,0,0,0)");
  x.fillStyle = ring;
  x.fillRect(0, 0, 512, 512);
  return new THREE.CanvasTexture(c);
}

/** "FIND. GRADE. OWN LEGENDS." — the red tagline under the chrome wordmark. */
function makeTaglineTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 1024;
  c.height = 72;
  const x = c.getContext("2d")!;
  x.clearRect(0, 0, 1024, 72);
  x.textAlign = "center";
  x.textBaseline = "middle";
  x.fillStyle = "rgba(198, 255, 58,0.95)";
  x.font = "700 34px system-ui, sans-serif";
  // letter-spaced by hand — canvas has no letterSpacing in all browsers
  x.fillText("F I N D .   G R A D E .   O W N   L E G E N D S .", 512, 38);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Stylized stand-in slab for preview mode — a live round shows the real CC slab photo. */
function makeDemoSlabTexture(name: string, grade: string): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 716;
  const x = c.getContext("2d")!;
  const body = x.createLinearGradient(0, 0, 512, 716);
  body.addColorStop(0, "#262b3a");
  body.addColorStop(0.5, "#171b27");
  body.addColorStop(1, "#20252f");
  x.fillStyle = body;
  x.fillRect(0, 0, 512, 716);
  x.strokeStyle = "rgba(255,255,255,0.5)";
  x.lineWidth = 6;
  x.strokeRect(8, 8, 496, 700);
  x.fillStyle = "#f3f4f6";
  x.fillRect(26, 26, 460, 96);
  x.fillStyle = "#c40b1e";
  x.fillRect(26, 26, 8, 96);
  x.fillStyle = "#14181f";
  x.font = "700 26px system-ui, sans-serif";
  x.fillText(name.slice(0, 30), 50, 64);
  x.fillStyle = "#c40b1e";
  x.font = "900 34px system-ui, sans-serif";
  x.fillText(grade, 50, 104);
  const art = x.createRadialGradient(256, 420, 40, 256, 420, 300);
  art.addColorStop(0, "#232a4a");
  art.addColorStop(0.5, "#161b33");
  art.addColorStop(1, "#0c0f1c");
  x.fillStyle = art;
  x.fillRect(26, 146, 460, 544);
  for (let i = 0; i < 2; i++) {
    const g = x.createRadialGradient(150 + i * 210, 320 + i * 160, 10, 150 + i * 210, 320 + i * 160, 150);
    g.addColorStop(0, ["rgba(198, 255, 58,0.55)", "rgba(80,90,255,0.5)"][i]);
    g.addColorStop(1, "transparent");
    x.fillStyle = g;
    x.fillRect(26, 146, 460, 544);
  }
  x.fillStyle = "rgba(255,255,255,0.92)";
  x.font = "900 44px system-ui, sans-serif";
  x.textAlign = "center";
  x.fillText("THE GRAIL", 256, 430);
  x.font = "600 20px system-ui, sans-serif";
  x.fillStyle = "rgba(255,255,255,0.55)";
  x.fillText("revealed when the round opens", 256, 466);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Branded back used when a round has no dedicated card-back image. */
function makeBrandedBackTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 716;
  const x = c.getContext("2d")!;
  const g = x.createLinearGradient(0, 0, 512, 716);
  g.addColorStop(0, "#13161f");
  g.addColorStop(1, "#0a0c12");
  x.fillStyle = g;
  x.fillRect(0, 0, 512, 716);
  x.strokeStyle = "rgba(198, 255, 58,0.55)";
  x.lineWidth = 5;
  x.strokeRect(22, 22, 468, 672);
  x.textAlign = "center";
  x.fillStyle = "#a2e000";
  x.font = "900 58px system-ui, sans-serif";
  x.fillText("FLETCHER", 256, 350);
  x.fillStyle = "rgba(255,255,255,0.45)";
  x.font = "700 22px system-ui, sans-serif";
  x.fillText("GRAIL BREAK", 256, 392);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** One bright impact web for the hit animation — bigger, hotter, single strike. */
function makeImpactCrackTexture(seed: number): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 512;
  const x = c.getContext("2d")!;
  x.clearRect(0, 0, 512, 512);
  const rng = mulberry(seed * 7919 + 13);
  const cx = 130 + rng() * 252;
  const cy = 130 + rng() * 252;
  const rays = 9 + Math.floor(rng() * 4);
  const maxR = 90 + rng() * 60;
  const angles: number[] = [];
  for (let rIdx = 0; rIdx < rays; rIdx++) {
    const a = (rIdx / rays) * Math.PI * 2 + (rng() - 0.5) * 0.4;
    angles.push(a);
    const r1 = maxR * (0.6 + rng() * 0.4);
    const mid = r1 * (0.35 + rng() * 0.3);
    const kink = (rng() - 0.5) * 0.3;
    x.beginPath();
    x.moveTo(cx, cy);
    x.lineTo(cx + Math.cos(a) * mid, cy + Math.sin(a) * mid);
    x.lineTo(cx + Math.cos(a + kink) * r1, cy + Math.sin(a + kink) * r1);
    x.strokeStyle = `rgba(235,245,255,${0.5 + rng() * 0.4})`;
    x.lineWidth = 1.2 + rng() * 1.2;
    x.stroke();
  }
  for (let g = 1; g <= 3; g++) {
    const rr = (maxR * g) / 3.4;
    x.beginPath();
    for (let aIdx = 0; aIdx <= angles.length; aIdx++) {
      const a = angles[aIdx % angles.length] + (rng() - 0.5) * 0.1;
      const wob = rr * (0.92 + rng() * 0.16);
      const px = cx + Math.cos(a) * wob;
      const py = cy + Math.sin(a) * wob;
      if (aIdx === 0) x.moveTo(px, py);
      else x.lineTo(px, py);
    }
    x.strokeStyle = `rgba(235,245,255,${0.25 + rng() * 0.2})`;
    x.lineWidth = 0.9;
    x.stroke();
  }
  // hot impact core
  const core = x.createRadialGradient(cx, cy, 0, cx, cy, 22);
  core.addColorStop(0, "rgba(255,255,255,0.95)");
  core.addColorStop(0.4, "rgba(240,248,255,0.35)");
  core.addColorStop(1, "rgba(240,248,255,0)");
  x.fillStyle = core;
  x.fillRect(cx - 24, cy - 24, 48, 48);
  return new THREE.CanvasTexture(c);
}

/** Crack web for the front pane — proper spider-web impacts (radial rays joined by
 *  concentric arcs), not random scribbles. Impact count scales with damage (0..1). */
function makeCrackTexture(damage: number): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 512;
  const x = c.getContext("2d")!;
  x.clearRect(0, 0, c.width, c.height);
  const impacts = Math.max(1, Math.round(damage * 6));
  const rng = mulberry(Math.floor(damage * 25) + 1); // stable web per damage bucket
  for (let i = 0; i < impacts; i++) {
    const cx = 80 + rng() * 352;
    const cy = 80 + rng() * 352;
    const rays = 6 + Math.floor(rng() * 4);
    const maxR = 30 + rng() * 55 * (0.6 + damage);
    // radial rays with a slight kink each
    const angles: number[] = [];
    for (let rIdx = 0; rIdx < rays; rIdx++) {
      const a = (rIdx / rays) * Math.PI * 2 + (rng() - 0.5) * 0.5;
      angles.push(a);
      const r1 = maxR * (0.5 + rng() * 0.5);
      const mid = r1 * (0.4 + rng() * 0.25);
      const kink = (rng() - 0.5) * 0.35;
      x.beginPath();
      x.moveTo(cx, cy);
      x.lineTo(cx + Math.cos(a) * mid, cy + Math.sin(a) * mid);
      x.lineTo(cx + Math.cos(a + kink) * r1, cy + Math.sin(a + kink) * r1);
      x.strokeStyle = `rgba(225,238,255,${0.28 + rng() * 0.3})`;
      x.lineWidth = 0.8 + rng() * 0.7;
      x.stroke();
    }
    // 2-3 concentric arcs connecting neighbouring rays (the web rings)
    const rings = 2 + Math.floor(rng() * 2);
    for (let g = 1; g <= rings; g++) {
      const rr = (maxR * g) / (rings + 0.6);
      x.beginPath();
      for (let aIdx = 0; aIdx <= angles.length; aIdx++) {
        const a = angles[aIdx % angles.length] + (rng() - 0.5) * 0.12;
        const wob = rr * (0.92 + rng() * 0.16);
        const px = cx + Math.cos(a) * wob;
        const py = cy + Math.sin(a) * wob;
        if (aIdx === 0) x.moveTo(px, py);
        else x.lineTo(px, py);
      }
      x.strokeStyle = `rgba(225,238,255,${0.14 + rng() * 0.18})`;
      x.lineWidth = 0.7;
      x.stroke();
    }
    // bright core at the impact point
    const core = x.createRadialGradient(cx, cy, 0, cx, cy, 7);
    core.addColorStop(0, "rgba(240,248,255,0.55)");
    core.addColorStop(1, "rgba(240,248,255,0)");
    x.fillStyle = core;
    x.fillRect(cx - 8, cy - 8, 16, 16);
  }
  return new THREE.CanvasTexture(c);
}

/** Tiny deterministic PRNG so the crack web is stable for a given damage bucket. */
function mulberry(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
