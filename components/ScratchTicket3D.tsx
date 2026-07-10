"use client";

// SCRATCH — the scratcher stage. A pitch-black room (HyperCarousel3D's lighting recipe:
// warm top spot + visible shaft + floor pool, plus a crimson under-glow for the game's
// identity) with ONE oversized rounded scratch ticket floating in the light.
//
// The ticket is canvas-generated and dressed like a real instant ticket: crimson double
// frame over a textured charcoal card, chunky foil SCRATCH header, Pikachu / Charizard
// stickers slapped on the corners, a defined play-area panel holding a 3x3 grid of
// silver-ringed wells, and a match-3 footer. The grid is covered by a FOIL plane whose
// CanvasTexture gets erased (destination-out) where the player scratches — and the
// scratching tool is the FLETCHER logo itself in 3D (layered alpha planes off
// /scalper-logo.png), which replaces the cursor the whole time the pointer is over the
// stage and only gives the cursor back over the action panel.
//
// THE OUTCOME IS NOT DECIDED HERE. A session carries {seed, won} from the chain (or the
// page's preview rig); the seed lays the stickers out deterministically. EVERY cell holds
// a sticker: Pikachu and Charizard are the only symbols that can win (three of a kind);
// the FLETCHER logo is the filler and NEVER a match, no matter how often it shows up.
// A losing board holds at most two of each winnable sticker. Scratching is reveal
// theater over a roll that already happened, like pulling the tab on a real scratcher.
//
// Idle (session == null) the ticket sways slowly with its foil intact — the hub pose.
// Interaction: camera fixed, wheel dollies; pointer only scratches.

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { renderDpr } from "@/lib/mobile";

export type ScratchSession = {
  key: number; //  new key = fresh ticket (foil restored, stickers relaid)
  seed: number; // deterministic grid layout — on-chain roll, or random in preview
  won: boolean; // decided before the first scratch, like a real scratcher
};

type Props = {
  session: ScratchSession | null;
  onOutcome?: (won: boolean) => void; // fires once, when the reveal hits the verdict
  centered?: boolean; //               hub mode: compose dead-center, no offset
};

// ============================ composition constants ============================
const TICKET_Y = 2.78; //  ticket center height
const TICKET_H = 3.3;
const TICKET_W = TICKET_H * 0.7;
const CORNER = 46; //      card corner radius in canvas px
// canvas space (everything maps canvas px -> ticket world units through these)
const CW = 768;
const CH = 1100;
// 3x3 grid in canvas px
const GRID_CX = 384;
const GRID_CY = 596;
const GRID_DX = 196;
const GRID_DY = 192;
const CELL_R = 82;
// the foil sheet covers the play area with a margin
const FOIL_X = GRID_CX - GRID_DX - CELL_R - 26;
const FOIL_Y = GRID_CY - GRID_DY - CELL_R - 26;
const FOIL_W = (GRID_DX + CELL_R + 26) * 2;
const FOIL_H = (GRID_DY + CELL_R + 26) * 2;

const RED = "#c6ff3a";
const RED_DEEP = "#7d0f1c";

type SymbolKind = "pikachu" | "charizard" | "logo";
type Cell = { row: number; col: number; symbol: SymbolKind; revealed: boolean; pop: number };

export default function ScratchTicket3D({ session, onOutcome, centered = false }: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  // live knobs the render loop reads every frame (grail's pattern — scene never remounts)
  const k = useRef({ session, onOutcome });
  k.current.session = session;
  k.current.onOutcome = onOutcome;

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;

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

    const loader = new THREE.TextureLoader();
    const maxAniso = renderer.capabilities.getMaxAnisotropy();

    // ============================ the room ============================
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(40, 48),
      new THREE.MeshStandardMaterial({ color: 0x0a0a0d, roughness: 0.9, metalness: 0.15 })
    );
    ground.rotation.x = -Math.PI / 2;
    scene.add(ground);

    scene.add(new THREE.AmbientLight(0xffffff, 0.24));
    const top = new THREE.SpotLight(0xfff2e0, 220, 40, 0.5, 1.0, 1.6);
    top.position.set(0, 15, 1.5);
    top.target.position.set(0, TICKET_Y, 0);
    scene.add(top, top.target);

    const shaft = new THREE.Mesh(
      new THREE.CylinderGeometry(1.5, 5.0, 13, 32, 1, true),
      new THREE.MeshBasicMaterial({ map: makeShaftTexture(), transparent: true, opacity: 0.1, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false })
    );
    shaft.position.set(0, 7.4, 0);
    scene.add(shaft);

    const pool = new THREE.Mesh(
      new THREE.PlaneGeometry(11, 11),
      new THREE.MeshBasicMaterial({ map: makeGlowTexture("rgba(255,238,210,0.5)"), transparent: true, opacity: 0.45, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    pool.rotation.x = -Math.PI / 2;
    pool.position.y = 0.01;
    scene.add(pool);

    // the crimson under-glow — the game's color signature in the room
    const redPool = new THREE.Mesh(
      new THREE.PlaneGeometry(7.5, 7.5),
      new THREE.MeshBasicMaterial({ map: makeGlowTexture("rgba(198, 255, 58,0.55)"), transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    redPool.rotation.x = -Math.PI / 2;
    redPool.position.y = 0.02;
    scene.add(redPool);

    // ============================ the ticket ============================
    const ticket = new THREE.Group();
    ticket.position.y = TICKET_Y;
    scene.add(ticket);

    const px = (x: number) => ((x - CW / 2) / CW) * TICKET_W; //  canvas px -> world x
    const py = (y: number) => ((CH / 2 - y) / CH) * TICKET_H; // canvas px -> world y

    // body — rounded-corner slab (extruded rounded rect, matching the art's corners)
    const DEPTH = 0.05;
    const cornerWorld = (CORNER / CW) * TICKET_W;
    const bodyShape = roundedRectShape(TICKET_W * 0.985, TICKET_H * 0.99, cornerWorld);
    const bodyGeo = new THREE.ExtrudeGeometry(bodyShape, { depth: DEPTH, bevelEnabled: false });
    bodyGeo.translate(0, 0, -DEPTH / 2);
    const body = new THREE.Mesh(
      bodyGeo,
      new THREE.MeshStandardMaterial({ color: 0x141318, roughness: 0.55, metalness: 0.35 })
    );
    ticket.add(body);

    // faces — canvas prints with transparent rounded corners (the card's silhouette).
    // The face draws once immediately, then REDRAWS with the sticker art once the three
    // PNGs are in (corner decorations need real images).
    const faceCanvas = document.createElement("canvas");
    faceCanvas.width = CW;
    faceCanvas.height = CH;
    drawFace(faceCanvas.getContext("2d")!, null);
    const faceTex = new THREE.CanvasTexture(faceCanvas);
    faceTex.colorSpace = THREE.SRGBColorSpace;
    faceTex.anisotropy = maxAniso;
    const face = new THREE.Mesh(
      new THREE.PlaneGeometry(TICKET_W, TICKET_H),
      new THREE.MeshBasicMaterial({ map: faceTex, transparent: true, toneMapped: false })
    );
    face.position.z = DEPTH / 2 + 0.002;
    ticket.add(face);

    const backTex = new THREE.CanvasTexture(makeBackCanvas());
    backTex.colorSpace = THREE.SRGBColorSpace;
    const back = new THREE.Mesh(
      new THREE.PlaneGeometry(TICKET_W, TICKET_H),
      new THREE.MeshBasicMaterial({ map: backTex, transparent: true, toneMapped: false })
    );
    back.rotation.y = Math.PI;
    back.position.z = -DEPTH / 2 - 0.002;
    ticket.add(back);

    // sticker textures — Pikachu / Charizard / the FLETCHER logo filler
    const symTex: Record<SymbolKind, THREE.Texture> = {
      pikachu: loader.load("/scratch-pikachu.png"),
      charizard: loader.load("/scratch-charizard.png"),
      logo: loader.load("/scalper-logo.png"),
    };
    for (const t of Object.values(symTex)) {
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = maxAniso;
    }

    // stickers — one plane per cell, under the foil, so each can pop on reveal.
    // EVERY cell is filled; the logo is visually quieter (it's the filler, not a match).
    const SYM_SIZE = (CELL_R * 1.66 * TICKET_W) / CW;
    const symbolMeshes: THREE.Mesh[] = [];
    const symbolGlows: THREE.Sprite[] = [];
    const glowTex = makeGlowTexture("rgba(198, 255, 58,0.9)");
    const grid = layoutGrid(0, false); // placeholder until a session arrives
    for (let i = 0; i < 9; i++) {
      const c = grid[i];
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(SYM_SIZE, SYM_SIZE),
        new THREE.MeshBasicMaterial({ map: symTex[c.symbol], transparent: true, toneMapped: false })
      );
      mesh.position.set(px(GRID_CX + (c.col - 1) * GRID_DX), py(GRID_CY + (c.row - 1) * GRID_DY), DEPTH / 2 + 0.005);
      ticket.add(mesh);
      symbolMeshes.push(mesh);

      const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
      glow.scale.setScalar((CELL_R * 3.4 * TICKET_W) / CW);
      glow.position.copy(mesh.position);
      glow.position.z -= 0.001;
      ticket.add(glow);
      symbolGlows.push(glow);
    }

    /** Filler logos sit back a little; winnable stickers print at full presence. */
    const dressSymbol = (i: number, sym: SymbolKind) => {
      const m = symbolMeshes[i].material as THREE.MeshBasicMaterial;
      m.map = symTex[sym];
      m.opacity = sym === "logo" ? 0.6 : 1;
      m.needsUpdate = true;
      symbolMeshes[i].scale.setScalar(sym === "logo" ? 0.78 : 1);
      (symbolGlows[i].material as THREE.SpriteMaterial).opacity = 0;
    };

    // the FOIL — a canvas the logo-coin erases; alpha-mapped plane right over the grid
    const foilCanvas = document.createElement("canvas");
    foilCanvas.width = FOIL_W;
    foilCanvas.height = FOIL_H;
    const foilCtx = foilCanvas.getContext("2d", { willReadFrequently: true })!;
    paintFoil(foilCtx);
    const foilTex = new THREE.CanvasTexture(foilCanvas);
    foilTex.colorSpace = THREE.SRGBColorSpace;
    foilTex.generateMipmaps = false;
    foilTex.minFilter = THREE.LinearFilter;
    const foilMat = new THREE.MeshBasicMaterial({ map: foilTex, transparent: true, toneMapped: false });
    const foil = new THREE.Mesh(
      new THREE.PlaneGeometry((FOIL_W / CW) * TICKET_W, (FOIL_H / CH) * TICKET_H),
      foilMat
    );
    foil.position.set(px(FOIL_X + FOIL_W / 2), py(FOIL_Y + FOIL_H / 2), DEPTH / 2 + 0.009);
    ticket.add(foil);

    // ============================ the coin: the logo in 3D ============================
    // /scalper-logo.png as a thin layered object: chrome silhouette slices give it real
    // thickness from the side, the full-color logo rides the front and back faces.
    const coin = new THREE.Group();
    coin.visible = false;
    scene.add(coin);

    // load the three PNGs as raw images: the coin needs the logo, the ticket face needs
    // the stickers for its corner art — redraw the face the moment they're all in.
    const loadImg = (src: string) =>
      new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
      });
    void Promise.all([loadImg("/scalper-logo.png"), loadImg("/scratch-pikachu.png"), loadImg("/scratch-charizard.png")])
      .then(([logoImg, pikaImg, charImg]) => {
        if (disposed) return;
        drawFace(faceCanvas.getContext("2d")!, { logo: logoImg, pikachu: pikaImg, charizard: charImg });
        faceTex.needsUpdate = true;

        const S = 0.52; //          logo height in world units
        const THICK = 0.05;
        const logoTex = new THREE.Texture(logoImg);
        logoTex.needsUpdate = true;
        logoTex.colorSpace = THREE.SRGBColorSpace;
        logoTex.anisotropy = maxAniso;
        const silTex = chromeSilhouette(logoImg, 192, 192);
        const silMat = new THREE.MeshBasicMaterial({ map: silTex, alphaTest: 0.5, alphaToCoverage: true, toneMapped: false, side: THREE.DoubleSide });
        for (let i = 0; i <= 4; i++) {
          const slice = new THREE.Mesh(new THREE.PlaneGeometry(S, S), silMat);
          slice.position.z = -THICK / 2 + (THICK * i) / 4;
          coin.add(slice);
        }
        const faceMat = () => new THREE.MeshBasicMaterial({ map: logoTex, transparent: true, toneMapped: false });
        const fFront = new THREE.Mesh(new THREE.PlaneGeometry(S, S), faceMat());
        fFront.position.z = THICK / 2 + 0.002;
        coin.add(fFront);
        const fBack = new THREE.Mesh(new THREE.PlaneGeometry(S, S), faceMat());
        fBack.rotation.y = Math.PI;
        fBack.position.z = -THICK / 2 - 0.002;
        coin.add(fBack);
      })
      .catch(() => {
        /* art missing — the base face (no corner stickers) and an empty coin remain */
      });

    // scratch shavings — tiny foil flecks kicked off the ticket while scratching
    const flecks: { mesh: THREE.Mesh; vel: THREE.Vector3; life: number }[] = [];
    const fleckGeo = new THREE.PlaneGeometry(0.035, 0.05);
    const fleckMat = new THREE.MeshBasicMaterial({ color: 0xb9bec9, transparent: true, side: THREE.DoubleSide, toneMapped: false });

    // win flash — additive plane in front of the ticket
    const flashMat = new THREE.MeshBasicMaterial({ color: 0xffe8e8, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false });
    const flash = new THREE.Mesh(new THREE.PlaneGeometry(14, 10), flashMat);
    flash.position.set(0, TICKET_Y, 2.2);
    scene.add(flash);

    // ============================ fixed camera ============================
    const target = centered ? new THREE.Vector3(0, TICKET_Y - 0.06, 0) : new THREE.Vector3(1.42, TICKET_Y - 0.06, 0);
    const YAW = -0.1, PITCH = 0.08;
    let dist = centered ? 7.6 : 7.1;
    const applyCamera = () => {
      camera.position.set(
        target.x + Math.sin(YAW) * Math.cos(PITCH) * dist,
        target.y + Math.sin(PITCH) * dist,
        target.z + Math.cos(YAW) * Math.cos(PITCH) * dist
      );
      camera.lookAt(target);
    };
    applyCamera();

    // ============================ session state ============================
    let appliedKey = -1;
    let cells: Cell[] = grid;
    let winnerSymbol: SymbolKind = "pikachu";
    let outcomeFired = false;
    let foilFade = -1; //   >=0: foil dissolving (auto-finish)
    let winFx = -1; //      >=0: win cinematic clock
    let lastCheck = 0;
    let lastCheckMs = 0;
    let dirtySinceCheck = false;

    const resetBoard = (seed: number, won: boolean) => {
      outcomeFired = false;
      foilFade = -1;
      winFx = -1;
      cells = layoutGrid(seed, won);
      if (won) {
        const counts: Partial<Record<SymbolKind, number>> = {};
        for (const c of cells) counts[c.symbol] = (counts[c.symbol] ?? 0) + 1;
        winnerSymbol = (counts.pikachu ?? 0) >= 3 ? "pikachu" : "charizard";
      } else {
        winnerSymbol = "pikachu"; // irrelevant — a losing board never shows 3 of either
      }
      cells.forEach((c, i) => dressSymbol(i, c.symbol));
      paintFoil(foilCtx);
      foilMat.opacity = 1;
      foilTex.needsUpdate = true;
    };

    /** Apply a session change (new ticket / reset). Called from the render loop AND from
     *  the input handlers — rAF pauses in background tabs, and a fresh ticket must be
     *  dealt even if the compositor isn't running. */
    const syncSession = () => {
      const s = k.current.session;
      if (s && s.key !== appliedKey) {
        appliedKey = s.key;
        resetBoard(s.seed, s.won);
      }
      if (!s && appliedKey !== -1) {
        appliedKey = -1;
        resetBoard(0, false);
      }
    };

    // ============================ scratching + the roaming coin ============================
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    // when the pointer isn't over the foil, the coin floats on this plane in front of the ticket
    const hoverPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -1.0);
    const planePoint = new THREE.Vector3();
    let pointerOnCanvas = false;
    let overFoil = false;
    let scratching = false;
    let lastUV: THREE.Vector2 | null = null;
    const coinTargetPos = new THREE.Vector3(0, TICKET_Y, 1.0);

    const BRUSH = 46; // px on the foil canvas

    const stamp = (u: number, v: number) => {
      const x = u * FOIL_W;
      const y = (1 - v) * FOIL_H;
      foilCtx.save();
      foilCtx.globalCompositeOperation = "destination-out";
      const g = foilCtx.createRadialGradient(x, y, BRUSH * 0.25, x, y, BRUSH);
      g.addColorStop(0, "rgba(0,0,0,1)");
      g.addColorStop(0.75, "rgba(0,0,0,0.85)");
      g.addColorStop(1, "rgba(0,0,0,0)");
      foilCtx.fillStyle = g;
      foilCtx.beginPath();
      foilCtx.arc(x, y, BRUSH, 0, Math.PI * 2);
      foilCtx.fill();
      foilCtx.restore();
    };

    const eraseAt = (uv: THREE.Vector2) => {
      if (lastUV) {
        const steps = Math.max(1, Math.ceil(lastUV.distanceTo(uv) * (FOIL_W / 10)));
        for (let i = 1; i <= steps; i++) {
          stamp(lastUV.x + ((uv.x - lastUV.x) * i) / steps, lastUV.y + ((uv.y - lastUV.y) * i) / steps);
        }
      } else {
        stamp(uv.x, uv.y);
      }
      lastUV = uv.clone();
      foilTex.needsUpdate = true;
      dirtySinceCheck = true;
      // run detection off the input stream too — rAF pauses in background tabs, and the
      // verdict must not depend on the compositor running
      const now = performance.now();
      if (now - lastCheckMs > 140) {
        lastCheckMs = now;
        dirtySinceCheck = false;
        checkReveals();
      }
      // kick a fleck or two off the surface
      if (flecks.length < 50 && Math.random() < 0.55) {
        const m = new THREE.Mesh(fleckGeo, fleckMat.clone());
        m.position.copy(coinTargetPos);
        m.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
        scene.add(m);
        flecks.push({
          mesh: m,
          vel: new THREE.Vector3((Math.random() - 0.5) * 0.9, -0.4 - Math.random() * 0.6, 0.5 + Math.random() * 0.7),
          life: 0,
        });
      }
    };

    const castFrom = (e: PointerEvent) => {
      const r = renderer.domElement.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      raycaster.setFromCamera(ndc, camera);
    };

    const scratchable = () => !!k.current.session && foilFade < 0;

    // The coin lives on the WINDOW move handler: over the stage it replaces the cursor
    // (foil-snapped while scratching, floating in front of the ticket otherwise); over
    // the action panel or anything else it disappears and the cursor comes back.
    const onAnyMove = (e: PointerEvent) => {
      if (e.target !== renderer.domElement) {
        pointerOnCanvas = false;
        scratching = false;
        lastUV = null;
        return;
      }
      pointerOnCanvas = true;
      syncSession();
      castFrom(e);
      const hit = scratchable() ? raycaster.intersectObject(foil, false)[0] : undefined;
      overFoil = !!hit;
      if (hit) {
        coinTargetPos.copy(hit.point).add(new THREE.Vector3(0.02, -0.05, 0.16));
        if (scratching && hit.uv) eraseAt(hit.uv as THREE.Vector2);
      } else {
        lastUV = null;
        if (raycaster.ray.intersectPlane(hoverPlane, planePoint)) coinTargetPos.copy(planePoint);
      }
    };
    const onDown = (e: PointerEvent) => {
      syncSession();
      if (!scratchable()) return;
      castFrom(e);
      const hit = raycaster.intersectObject(foil, false)[0];
      if (hit) {
        scratching = true;
        lastUV = null;
        if (hit.uv) eraseAt(hit.uv as THREE.Vector2);
      }
    };
    const onUp = () => {
      scratching = false;
      lastUV = null;
    };
    const onLeave = () => {
      pointerOnCanvas = false;
      scratching = false;
      lastUV = null;
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      dist = THREE.MathUtils.clamp(dist + e.deltaY * 0.008, 5.4, 11);
      applyCamera();
    };
    window.addEventListener("pointermove", onAnyMove);
    renderer.domElement.addEventListener("pointerdown", onDown);
    window.addEventListener("pointerup", onUp);
    renderer.domElement.addEventListener("pointerleave", onLeave);
    renderer.domElement.addEventListener("wheel", onWheel, { passive: false });

    // ============================ reveal detection ============================
    // a cell counts as revealed once most of the foil over it is gone — sampled on a
    // coarse grid inside the cell circle (cheap getImageData on small rects)
    const checkReveals = () => {
      for (let i = 0; i < 9; i++) {
        const c = cells[i];
        if (c.revealed) continue;
        const cx = GRID_CX + (c.col - 1) * GRID_DX - FOIL_X;
        const cy = GRID_CY + (c.row - 1) * GRID_DY - FOIL_Y;
        const R = CELL_R * 0.78;
        const data = foilCtx.getImageData(cx - R, cy - R, R * 2, R * 2).data;
        const N = 7;
        let cleared = 0, total = 0;
        for (let yy = 0; yy < N; yy++) {
          for (let xx = 0; xx < N; xx++) {
            const sx = (xx + 0.5) / N - 0.5, sy = (yy + 0.5) / N - 0.5;
            if (sx * sx + sy * sy > 0.25) continue; // outside the circle
            total++;
            const ix = Math.floor((sx + 0.5) * R * 2), iy = Math.floor((sy + 0.5) * R * 2);
            if (data[(iy * Math.floor(R * 2) + ix) * 4 + 3] < 80) cleared++;
          }
        }
        if (total > 0 && cleared / total >= 0.55) {
          c.revealed = true;
          c.pop = 0.0001; // start the pop animation
        }
      }

      const revealed = cells.filter((c) => c.revealed).length;
      // ONLY the winnable stickers count toward a match — logos never do.
      const winnersUp = cells.filter((c) => c.revealed && c.symbol === winnerSymbol).length;
      const s = k.current.session;
      if (!s || outcomeFired) return;

      const winNow = s.won && winnersUp >= 3;
      const loseNow = !s.won && revealed >= 6; // enough is enough — dissolve the rest
      if (winNow || loseNow || revealed === 9) {
        outcomeFired = true;
        foilFade = 0;
        if (s.won) winFx = 0;
        setTimeout(() => k.current.onOutcome?.(s.won), 450);
      }
    };

    // ============================ resize + loop ============================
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

      // session swap (new ticket / reset) without remounting the scene
      syncSession();
      const s = k.current.session;

      // pose: idle sway vs. scratch-ready (squared up to the camera)
      if (s) {
        ticket.rotation.y += (YAW - 0.04 - ticket.rotation.y) * Math.min(1, dt * 5);
        ticket.rotation.x += (-0.015 - ticket.rotation.x) * Math.min(1, dt * 5);
        ticket.position.y += (TICKET_Y - ticket.position.y) * Math.min(1, dt * 5);
      } else {
        ticket.rotation.y = -0.16 + Math.sin(t * 0.42) * 0.15;
        ticket.rotation.x = -0.03 + Math.sin(t * 0.9) * 0.02;
        ticket.position.y = TICKET_Y + Math.sin(t * 0.8) * 0.05;
      }

      // the logo-coin rides the pointer anywhere over the stage; the cursor comes back
      // the moment the pointer is over the panel (it isn't the canvas anymore)
      coin.visible = pointerOnCanvas;
      renderer.domElement.style.cursor = pointerOnCanvas ? "none" : "default";
      if (coin.visible) {
        coin.position.lerp(coinTargetPos, Math.min(1, dt * 18));
        if (overFoil) {
          coin.rotation.set(-0.62 + (scratching ? Math.sin(t * 26) * 0.05 : 0), YAW, scratching ? Math.sin(t * 21) * 0.07 : 0.08);
        } else {
          coin.rotation.set(-0.12 + Math.sin(t * 1.3) * 0.05, YAW + Math.sin(t * 0.9) * 0.12, Math.sin(t * 1.1) * 0.06);
        }
      }

      // throttled reveal check while the foil is being worked
      if (dirtySinceCheck && t - lastCheck > 0.12) {
        lastCheck = t;
        dirtySinceCheck = false;
        checkReveals();
      }

      // sticker pops — winnable stickers flash their glow as they surface
      for (let i = 0; i < 9; i++) {
        const c = cells[i];
        if (c.pop > 0) {
          c.pop += dt;
          const ph = Math.min(1, c.pop / 0.35);
          const baseScale = c.symbol === "logo" ? 0.78 : 1;
          symbolMeshes[i].scale.setScalar(baseScale * (1 + Math.sin(ph * Math.PI) * 0.3));
          if (c.symbol !== "logo") {
            (symbolGlows[i].material as THREE.SpriteMaterial).opacity = Math.sin(ph * Math.PI) * 0.55;
          }
          if (ph >= 1) c.pop = -1; // done
        }
      }

      // auto-finish: dissolve what's left of the foil once the verdict is in
      if (foilFade >= 0) {
        foilFade += dt;
        foilMat.opacity = Math.max(0, 1 - foilFade / 0.7);
        if (!outcomeFired && foilFade > 0.7) foilFade = -1;
      }

      // win cinema: flash + the three winning stickers pulsing crimson
      if (winFx >= 0) {
        winFx += dt;
        flashMat.opacity = winFx < 0.08 ? (winFx / 0.08) * 0.55 : Math.max(0, 0.55 - (winFx - 0.08) * 1.1);
        cells.forEach((c, i) => {
          if (c.symbol === winnerSymbol) {
            (symbolGlows[i].material as THREE.SpriteMaterial).opacity = 0.35 + Math.sin(winFx * 5 + i) * 0.25;
            symbolMeshes[i].scale.setScalar(1.06 + Math.sin(winFx * 5 + i) * 0.06);
          }
        });
      }

      // flecks fall and fade
      for (let i = flecks.length - 1; i >= 0; i--) {
        const f = flecks[i];
        f.life += dt;
        f.vel.y -= dt * 4.5;
        f.mesh.position.addScaledVector(f.vel, dt);
        f.mesh.rotation.x += dt * 7;
        (f.mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 1 - f.life / 0.9);
        if (f.life > 0.9) {
          scene.remove(f.mesh);
          (f.mesh.material as THREE.Material).dispose();
          flecks.splice(i, 1);
        }
      }

      // crimson pool breathes a little
      (redPool.material as THREE.MeshBasicMaterial).opacity = 0.42 + Math.sin(t * 1.3) * 0.08;

      renderer.render(scene, camera);
    };
    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("pointermove", onAnyMove);
      renderer.domElement.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointerup", onUp);
      renderer.domElement.removeEventListener("pointerleave", onLeave);
      renderer.domElement.removeEventListener("wheel", onWheel);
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
    // the scene is persistent; sessions stream in through the ref
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centered]);

  return <div ref={mountRef} style={{ position: "absolute", inset: 0 }} />;
}

// ============================ grid layout (seeded) ============================

/** mulberry32 — tiny seeded PRNG so a ticket's grid is reproducible from its roll. */
function rng(seed: number): () => number {
  let a = (seed >>> 0) || 0x9e3779b9;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deal the 9 cells — every cell gets a sticker, no empties. Winner: exactly three of
 *  ONE winnable sticker (Pikachu or Charizard, seeded pick) plus 1–2 near-miss stickers
 *  of the other kind; the FLETCHER logo fills the rest and is NEVER a match. Loser: one
 *  or two of each winnable sticker (never three), logos everywhere else. */
function layoutGrid(seed: number, won: boolean): Cell[] {
  const rand = rng(seed);
  const order = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const symbols: SymbolKind[] = new Array(9).fill("logo");
  let slot = 0;
  const take = (sym: SymbolKind, n: number) => {
    for (let i = 0; i < n && slot < 9; i++) symbols[order[slot++]] = sym;
  };
  if (won) {
    const winner: SymbolKind = rand() < 0.5 ? "pikachu" : "charizard";
    const loserSym: SymbolKind = winner === "pikachu" ? "charizard" : "pikachu";
    take(winner, 3);
    take(loserSym, 1 + Math.floor(rand() * 2)); // 1..2 near-misses of the other kind
  } else {
    take("pikachu", 1 + Math.floor(rand() * 2)); //   1..2 — teases, never three
    take("charizard", 1 + Math.floor(rand() * 2)); // 1..2
  }
  const cells: Cell[] = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      cells.push({ row: r, col: c, symbol: symbols[r * 3 + c], revealed: false, pop: 0 });
    }
  }
  return cells;
}

// ============================ ticket art (canvas) ============================

function roundRect(x: CanvasRenderingContext2D, x0: number, y0: number, w: number, h: number, r: number) {
  x.beginPath();
  x.moveTo(x0 + r, y0);
  x.arcTo(x0 + w, y0, x0 + w, y0 + h, r);
  x.arcTo(x0 + w, y0 + h, x0, y0 + h, r);
  x.arcTo(x0, y0 + h, x0, y0, r);
  x.arcTo(x0, y0, x0 + w, y0, r);
  x.closePath();
}

/** Rounded-rect THREE.Shape for the extruded card body. */
function roundedRectShape(w: number, h: number, r: number): THREE.Shape {
  const s = new THREE.Shape();
  const x0 = -w / 2, y0 = -h / 2;
  s.moveTo(x0 + r, y0);
  s.lineTo(x0 + w - r, y0);
  s.quadraticCurveTo(x0 + w, y0, x0 + w, y0 + r);
  s.lineTo(x0 + w, y0 + h - r);
  s.quadraticCurveTo(x0 + w, y0 + h, x0 + w - r, y0 + h);
  s.lineTo(x0 + r, y0 + h);
  s.quadraticCurveTo(x0, y0 + h, x0, y0 + h - r);
  s.lineTo(x0, y0 + r);
  s.quadraticCurveTo(x0, y0, x0 + r, y0);
  return s;
}

type FaceArt = { logo: HTMLImageElement; pikachu: HTMLImageElement; charizard: HTMLImageElement };

/** A die-cut sticker: soft shadow + thin white border ring (a blown-up white silhouette
 *  behind the art), rotated like it was slapped on by hand. */
function drawSticker(x: CanvasRenderingContext2D, img: HTMLImageElement, cx: number, cy: number, size: number, rot: number) {
  x.save();
  x.translate(cx, cy);
  x.rotate(rot);
  x.shadowColor = "rgba(0,0,0,0.55)";
  x.shadowBlur = 18;
  x.shadowOffsetY = 6;
  // white die-cut edge: the image's own silhouette, dilated and filled white
  const pad = size * 1.08;
  const sil = document.createElement("canvas");
  sil.width = sil.height = 128;
  const sx = sil.getContext("2d")!;
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      sx.drawImage(img, 14 + dx * 3, 14 + dy * 3, 100, 100);
    }
  }
  sx.globalCompositeOperation = "source-in";
  sx.fillStyle = "#f2f3f6";
  sx.fillRect(0, 0, 128, 128);
  x.drawImage(sil, -pad / 2, -pad / 2, pad, pad);
  x.shadowColor = "transparent";
  x.drawImage(img, -size / 2, -size / 2, size, size);
  x.restore();
}

/** The ticket front: textured charcoal card in a crimson double frame, foil SCRATCH
 *  header, corner stickers, a defined play-area panel with silver-ringed wells, and the
 *  match-3 footer. Corners outside the rounded silhouette stay transparent. */
function drawFace(x: CanvasRenderingContext2D, art: FaceArt | null) {
  x.clearRect(0, 0, CW, CH);
  roundRect(x, 0, 0, CW, CH, CORNER);
  x.save();
  x.clip();

  // ---- base: charcoal with depth, not flat black ----
  const bg = x.createLinearGradient(0, 0, 0, CH);
  bg.addColorStop(0, "#1a191f");
  bg.addColorStop(0.45, "#101014");
  bg.addColorStop(1, "#16131a");
  x.fillStyle = bg;
  x.fillRect(0, 0, CW, CH);

  // fine diagonal weave so the surface reads as printed card stock
  x.save();
  x.globalAlpha = 0.05;
  x.strokeStyle = "#ffffff";
  x.lineWidth = 1;
  for (let d = -CH; d < CW + CH; d += 14) {
    x.beginPath();
    x.moveTo(d, 0);
    x.lineTo(d - CH, CH);
    x.stroke();
  }
  x.restore();

  // crimson wash pooling from the bottom + soft top sheen
  const wash = x.createRadialGradient(CW / 2, CH + 150, 80, CW / 2, CH + 150, 900);
  wash.addColorStop(0, "rgba(198, 255, 58,0.30)");
  wash.addColorStop(1, "rgba(198, 255, 58,0)");
  x.fillStyle = wash;
  x.fillRect(0, 0, CW, CH);
  const sheen = x.createLinearGradient(0, 0, 0, 240);
  sheen.addColorStop(0, "rgba(255,255,255,0.07)");
  sheen.addColorStop(1, "rgba(255,255,255,0)");
  x.fillStyle = sheen;
  x.fillRect(0, 0, CW, 240);

  // sparse holo glints
  for (let i = 0; i < 70; i++) {
    const gx = Math.random() * CW, gy = Math.random() * CH;
    x.fillStyle = `rgba(255,255,255,${0.04 + Math.random() * 0.1})`;
    x.fillRect(gx, gy, 2, 2);
  }

  // ---- crimson double frame ----
  const frame = x.createLinearGradient(0, 0, CW, CH);
  frame.addColorStop(0, "#ff4456");
  frame.addColorStop(0.5, RED);
  frame.addColorStop(1, RED_DEEP);
  x.strokeStyle = frame;
  x.lineWidth = 16;
  roundRect(x, 24, 24, CW - 48, CH - 48, 38);
  x.stroke();
  x.strokeStyle = "rgba(255,255,255,0.85)";
  x.lineWidth = 2;
  roundRect(x, 36, 36, CW - 72, CH - 72, 30);
  x.stroke();
  x.strokeStyle = "rgba(198, 255, 58,0.3)";
  x.lineWidth = 2;
  roundRect(x, 56, 56, CW - 112, CH - 112, 24);
  x.stroke();

  // ---- header: SCRATCH in chrome-crimson foil ----
  x.textAlign = "center";
  x.save();
  try { (x as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = "4px"; } catch { /* cosmetic */ }
  const title = x.createLinearGradient(0, 86, 0, 196);
  title.addColorStop(0, "#ffffff");
  title.addColorStop(0.38, "#ffc9cf");
  title.addColorStop(0.62, RED);
  title.addColorStop(1, RED_DEEP);
  x.font = "900 96px 'Arial Black', Arial, sans-serif";
  x.shadowColor = "rgba(198, 255, 58,0.6)";
  x.shadowBlur = 30;
  x.fillStyle = title;
  x.fillText("SCRATCH", CW / 2, 178);
  x.shadowBlur = 0;
  x.strokeStyle = "rgba(255,255,255,0.3)";
  x.lineWidth = 2.5;
  x.strokeText("SCRATCH", CW / 2, 178);
  x.restore();

  // sub-brand with flanking rules
  x.fillStyle = "rgba(255,255,255,0.55)";
  try { (x as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = "7px"; } catch { /* cosmetic */ }
  x.font = "800 23px Arial, sans-serif";
  x.fillText("FLETCHER SCRATCHER", CW / 2, 232);
  x.fillStyle = "rgba(198, 255, 58,0.65)";
  x.fillRect(CW / 2 - 270, 224, 70, 2.5);
  x.fillRect(CW / 2 + 200, 224, 70, 2.5);

  // ---- the play area: a recessed panel that holds the 9 wells ----
  const pa = { x: FOIL_X - 10, y: FOIL_Y - 10, w: FOIL_W + 20, h: FOIL_H + 20 };
  const paBg = x.createLinearGradient(0, pa.y, 0, pa.y + pa.h);
  paBg.addColorStop(0, "rgba(255,255,255,0.05)");
  paBg.addColorStop(1, "rgba(255,255,255,0.02)");
  x.fillStyle = paBg;
  roundRect(x, pa.x, pa.y, pa.w, pa.h, 30);
  x.fill();
  x.strokeStyle = "rgba(255,255,255,0.14)";
  x.lineWidth = 2;
  roundRect(x, pa.x, pa.y, pa.w, pa.h, 30);
  x.stroke();
  x.strokeStyle = "rgba(198, 255, 58,0.35)";
  x.lineWidth = 1.5;
  roundRect(x, pa.x + 7, pa.y + 7, pa.w - 14, pa.h - 14, 24);
  x.stroke();

  // wells — silver-ringed sockets, clearly visible, one per cell
  for (let r = 0; r < 3; r++) {
    for (let col = 0; col < 3; col++) {
      const cx = GRID_CX + (col - 1) * GRID_DX;
      const cy = GRID_CY + (r - 1) * GRID_DY;
      const well = x.createRadialGradient(cx, cy - 18, 10, cx, cy, CELL_R + 4);
      well.addColorStop(0, "#2c2b33");
      well.addColorStop(0.8, "#101013");
      well.addColorStop(1, "#0a0a0c");
      x.fillStyle = well;
      x.beginPath();
      x.arc(cx, cy, CELL_R + 2, 0, Math.PI * 2);
      x.fill();
      // silver ring with a light top edge
      const ring = x.createLinearGradient(cx, cy - CELL_R, cx, cy + CELL_R);
      ring.addColorStop(0, "#d7dbe2");
      ring.addColorStop(0.5, "#7d828c");
      ring.addColorStop(1, "#4a4e57");
      x.strokeStyle = ring;
      x.lineWidth = 5;
      x.beginPath();
      x.arc(cx, cy, CELL_R + 2, 0, Math.PI * 2);
      x.stroke();
      x.strokeStyle = "rgba(198, 255, 58,0.4)";
      x.lineWidth = 2;
      x.beginPath();
      x.arc(cx, cy, CELL_R - 6, 0, Math.PI * 2);
      x.stroke();
    }
  }

  // ---- footer ----
  x.fillStyle = "rgba(255,255,255,0.14)";
  x.fillRect(96, 928, CW - 192, 2);
  try { (x as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = "3px"; } catch { /* cosmetic */ }
  x.font = "900 27px Arial, sans-serif";
  x.fillStyle = "#fff";
  x.fillText("MATCH 3 PIKACHU OR 3 CHARIZARD", CW / 2, 974);
  try { (x as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = "6px"; } catch { /* cosmetic */ }
  x.font = "900 23px Arial, sans-serif";
  x.fillStyle = RED;
  x.shadowColor = "rgba(198, 255, 58,0.5)";
  x.shadowBlur = 16;
  x.fillText("WIN THE SLAB", CW / 2, 1012);
  x.shadowBlur = 0;
  try { (x as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = "4px"; } catch { /* cosmetic */ }
  x.font = "700 15px Arial, sans-serif";
  x.fillStyle = "rgba(255,255,255,0.35)";
  x.fillText("FIND. GRADE. OWN LEGENDS.", CW / 2, 1048);

  // ---- corner stickers (drawn last so they sit ON the frame like real stickers) ----
  if (art) {
    drawSticker(x, art.pikachu, 96, 150, 132, -0.24);
    drawSticker(x, art.charizard, 672, 320, 148, 0.2);
    drawSticker(x, art.logo, 678, 116, 104, 0.16);
    drawSticker(x, art.pikachu, 88, 880, 110, 0.22);
    drawSticker(x, art.charizard, 100, 420, 120, -0.18);
    drawSticker(x, art.logo, 668, 884, 100, -0.2);
  }

  x.restore();
}

/** Branded back — dark, big S mark, fine print band. Same rounded silhouette. */
function makeBackCanvas(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = CW;
  c.height = CH;
  const x = c.getContext("2d")!;
  roundRect(x, 0, 0, CW, CH, CORNER);
  x.save();
  x.clip();
  x.fillStyle = "#0c0b10";
  x.fillRect(0, 0, CW, CH);
  x.strokeStyle = "rgba(198, 255, 58,0.55)";
  x.lineWidth = 12;
  roundRect(x, 24, 24, CW - 48, CH - 48, 38);
  x.stroke();
  x.textAlign = "center";
  x.font = "900 360px 'Arial Black', Arial, sans-serif";
  x.fillStyle = "rgba(198, 255, 58,0.14)";
  x.fillText("S", CW / 2, CH / 2 + 130);
  x.font = "900 44px Arial, sans-serif";
  try { (x as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = "8px"; } catch { /* cosmetic */ }
  x.fillStyle = "rgba(255,255,255,0.85)";
  x.fillText("SCRATCH", CW / 2, CH / 2 - 10);
  x.font = "700 20px Arial, sans-serif";
  x.fillStyle = "rgba(255,255,255,0.35)";
  x.fillText("EVERY TICKET PLAYS FOR A VAULTED SLAB", CW / 2, CH - 96);
  x.restore();
  return c;
}

/** The scratch foil: bright brushed silver with diagonal sheen bands, an embossed
 *  diamond texture, a SCRATCH watermark and a "SCRATCH HERE" pill. */
function paintFoil(x: CanvasRenderingContext2D) {
  x.save();
  x.globalCompositeOperation = "source-over";
  x.clearRect(0, 0, FOIL_W, FOIL_H);

  const base = x.createLinearGradient(0, 0, FOIL_W, FOIL_H);
  base.addColorStop(0, "#e6e9ef");
  base.addColorStop(0.22, "#b3b8c2");
  base.addColorStop(0.48, "#f2f4f8");
  base.addColorStop(0.72, "#a6abb6");
  base.addColorStop(1, "#d3d7de");
  x.fillStyle = base;
  roundRect(x, 0, 0, FOIL_W, FOIL_H, 24);
  x.fill();

  // clip everything else to the sheet
  roundRect(x, 0, 0, FOIL_W, FOIL_H, 24);
  x.clip();

  // diagonal sheen bands (the "freshly minted" look)
  x.save();
  x.translate(FOIL_W / 2, FOIL_H / 2);
  x.rotate(-Math.PI / 5);
  for (let i = -4; i <= 4; i++) {
    const g = x.createLinearGradient(0, i * 150 - 40, 0, i * 150 + 40);
    g.addColorStop(0, "rgba(255,255,255,0)");
    g.addColorStop(0.5, `rgba(255,255,255,${i % 2 === 0 ? 0.34 : 0.16})`);
    g.addColorStop(1, "rgba(255,255,255,0)");
    x.fillStyle = g;
    x.fillRect(-FOIL_W, i * 150 - 40, FOIL_W * 2, 80);
  }
  x.restore();

  // embossed diamond texture
  x.save();
  x.globalAlpha = 0.1;
  x.strokeStyle = "#5d626c";
  x.lineWidth = 1;
  for (let d = -FOIL_H; d < FOIL_W + FOIL_H; d += 18) {
    x.beginPath();
    x.moveTo(d, 0);
    x.lineTo(d - FOIL_H, FOIL_H);
    x.stroke();
    x.beginPath();
    x.moveTo(d - FOIL_H, 0);
    x.lineTo(d, FOIL_H);
    x.stroke();
  }
  x.restore();

  // brushed streaks
  x.globalAlpha = 0.12;
  for (let i = 0; i < 110; i++) {
    const y0 = Math.random() * FOIL_H;
    x.strokeStyle = Math.random() > 0.5 ? "#ffffff" : "#6f747e";
    x.lineWidth = 0.8 + Math.random() * 1.2;
    x.beginPath();
    x.moveTo(-20, y0);
    x.lineTo(FOIL_W + 20, y0 + (Math.random() - 0.5) * 50);
    x.stroke();
  }
  x.globalAlpha = 1;

  // crimson tint hugging the edges (the brand on the foil)
  const edge = x.createRadialGradient(FOIL_W / 2, FOIL_H / 2, FOIL_H * 0.36, FOIL_W / 2, FOIL_H / 2, FOIL_H * 0.74);
  edge.addColorStop(0, "rgba(198, 255, 58,0)");
  edge.addColorStop(1, "rgba(173,16,33,0.30)");
  x.fillStyle = edge;
  x.fillRect(0, 0, FOIL_W, FOIL_H);

  // diagonal watermark
  x.save();
  x.translate(FOIL_W / 2, FOIL_H / 2);
  x.rotate(-Math.PI / 7);
  x.textAlign = "center";
  x.font = "900 40px Arial, sans-serif";
  x.fillStyle = "rgba(74,78,87,0.22)";
  for (let row = -3; row <= 3; row++) {
    if (row === 0) continue; // keep the center clear for the pill
    x.fillText("SCRATCH  ·  FLETCHER  ·  SCRATCH", (row % 2) * 110, row * 100);
  }
  x.restore();

  // center pill: SCRATCH HERE
  x.textAlign = "center";
  const pw = 300, ph = 56;
  x.fillStyle = "rgba(16,16,20,0.82)";
  roundRect(x, FOIL_W / 2 - pw / 2, FOIL_H / 2 - ph / 2, pw, ph, 28);
  x.fill();
  x.strokeStyle = "rgba(198, 255, 58,0.75)";
  x.lineWidth = 2.5;
  roundRect(x, FOIL_W / 2 - pw / 2, FOIL_H / 2 - ph / 2, pw, ph, 28);
  x.stroke();
  try { (x as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = "4px"; } catch { /* cosmetic */ }
  x.font = "900 25px Arial, sans-serif";
  x.fillStyle = "#fff";
  x.fillText("SCRATCH HERE", FOIL_W / 2, FOIL_H / 2 + 9);

  x.restore();
}

/** Chrome-filled alpha silhouette of the logo — the coin's "edge" slices. */
function chromeSilhouette(img: HTMLImageElement, w: number, h: number): THREE.Texture {
  const cv = document.createElement("canvas");
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext("2d")!;
  ctx.drawImage(img, 0, 0, w, h);
  ctx.globalCompositeOperation = "source-in";
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, "#e8ebf1");
  g.addColorStop(0.5, "#9aa0ab");
  g.addColorStop(1, "#5d626c");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// ============================ stage textures (carousel recipes) ============================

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
