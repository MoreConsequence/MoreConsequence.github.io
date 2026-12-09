import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { useSyncExternalStore } from "react";
import type { SpiritId } from "./types";
import { SPIRIT_PROFILES } from "./catalog";

export interface ThreeSpiritOptions {
  spiritId: SpiritId;
  mode?: "showcase" | "perch" | "roam";
  interactive?: boolean;
  onWhisper?: (text: string) => void;
  onPat?: () => void;
}

export interface ThreeSpiritInstance {
  setSpirit: (id: SpiritId) => void;
  setRoamTarget: (x: number, y: number) => void;
  triggerBurst: () => void;
  feedSnack: () => void;
  pat: () => void;
  resize: () => void;
  destroy: () => void;
}

export function isWebGLSupported(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    return !!(
      window.WebGLRenderingContext &&
      (canvas.getContext("webgl") || canvas.getContext("experimental-webgl"))
    );
  } catch {
    return false;
  }
}

const noopSubscribe = () => () => {};
const getWebGLSnapshot = () => isWebGLSupported();
const getWebGLServerSnapshot = () => false;

export function useWebGLSupported(): boolean {
  return useSyncExternalStore(noopSubscribe, getWebGLSnapshot, getWebGLServerSnapshot);
}

export function createThreeSpirit(
  canvas: HTMLCanvasElement,
  options: ThreeSpiritOptions
): ThreeSpiritInstance {
  if (!isWebGLSupported()) {
    return {
      setSpirit: () => {},
      setRoamTarget: () => {},
      triggerBurst: () => {},
      feedSnack: () => {},
      pat: () => {},
      resize: () => {},
      destroy: () => {},
    };
  }

  let currentSpiritId = options.spiritId;
  const mode = options.mode ?? "showcase";
  const interactive = options.interactive ?? true;

  // --- Scene, Camera, Renderer ---
  const scene = new THREE.Scene();
  const width = canvas.clientWidth || 300;
  const height = canvas.clientHeight || 300;

  const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 100);
  camera.position.set(0, mode === "perch" ? 0.4 : 1.2, mode === "perch" ? 4.2 : 5.0);
  camera.lookAt(0, 0, 0);

  let renderer: THREE.WebGLRenderer | null = null;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: "high-performance",
    });
    renderer.setSize(width, height, false);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.3;
  } catch {
    return {
      setSpirit: () => {},
      setRoamTarget: () => {},
      triggerBurst: () => {},
      feedSnack: () => {},
      pat: () => {},
      resize: () => {},
      destroy: () => {},
    };
  }

  // --- Lighting ---
  const ambientLight = new THREE.AmbientLight(0x2a3342, 1.4);
  scene.add(ambientLight);

  const mainLight = new THREE.DirectionalLight(0xfff5ea, 2.8);
  mainLight.position.set(5, 7, 5);
  scene.add(mainLight);

  const rimLight = new THREE.DirectionalLight(0x38bdf8, 2.2);
  rimLight.position.set(-5, 3, -3);
  scene.add(rimLight);

  const coreLight = new THREE.PointLight(0xf59e0b, 3.5, 6);
  scene.add(coreLight);

  // Root group for currently active creature
  let creatureRoot: THREE.Group | null = null;
  let updateCreature: ((time: number, delta: number) => void) | null = null;

  // --- Shared Particle System ---
  const particleCount = 140;
  const particleGeo = new THREE.BufferGeometry();
  const particlePos = new Float32Array(particleCount * 3);
  const particleVelocity: THREE.Vector3[] = [];

  for (let p = 0; p < particleCount; p++) {
    particlePos[p * 3] = 0;
    particlePos[p * 3 + 1] = -100;
    particlePos[p * 3 + 2] = 0;
    particleVelocity.push(new THREE.Vector3());
  }
  particleGeo.setAttribute("position", new THREE.BufferAttribute(particlePos, 3));
  const particleMat = new THREE.PointsMaterial({
    color: 0xdfb15b,
    size: 0.045,
    transparent: true,
    opacity: 0.8,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const particleSystem = new THREE.Points(particleGeo, particleMat);
  scene.add(particleSystem);

  let nextParticle = 0;
  function spawnDust(origin: THREE.Vector3, count = 1) {
    for (let i = 0; i < count; i++) {
      const idx = (nextParticle++) % particleCount;
      particlePos[idx * 3] = origin.x + (Math.random() - 0.5) * 0.15;
      particlePos[idx * 3 + 1] = origin.y + (Math.random() - 0.5) * 0.15;
      particlePos[idx * 3 + 2] = origin.z + (Math.random() - 0.5) * 0.15;
      particleVelocity[idx]!.set(
        (Math.random() - 0.5) * 0.015,
        -0.008 - Math.random() * 0.012,
        -0.015 - Math.random() * 0.015
      );
    }
    particleGeo.attributes.position!.needsUpdate = true;
  }

  // --- Pointer & Interaction State ---
  const mouse = { x: 0, y: 0, targetX: 0, targetY: 0 };
  let isPointerDown = false;
  let prevPointer = { x: 0, y: 0 };
  const orbitRotation = { x: 0, y: 0 };
  let burstActive = false;
  let burstTimer = 0;
  let roamTarget = { x: 0, y: 0 };

  // --- Masterpiece Physical Materials Palette ---
  const goldMat = new THREE.MeshPhysicalMaterial({
    color: 0xdfb15b,
    metalness: 0.92,
    roughness: 0.22,
    clearcoat: 0.6,
    reflectivity: 0.9,
  });
  const brassMat = new THREE.MeshPhysicalMaterial({
    color: 0xd97706,
    metalness: 0.88,
    roughness: 0.28,
    clearcoat: 0.4,
  });
  const bluedSteelMat = new THREE.MeshPhysicalMaterial({
    color: 0x1e293b,
    metalness: 0.95,
    roughness: 0.2,
    clearcoat: 0.8,
  });
  const titaniumMat = new THREE.MeshPhysicalMaterial({
    color: 0x64748b,
    metalness: 0.85,
    roughness: 0.35,
    clearcoat: 0.5,
  });
  const darkObsidianMat = new THREE.MeshPhysicalMaterial({
    color: 0x090b10,
    metalness: 0.2,
    roughness: 0.15,
    clearcoat: 1.0,
    clearcoatRoughness: 0.1,
  });
  const rubyMat = new THREE.MeshPhysicalMaterial({
    color: 0xe11d48,
    metalness: 0.1,
    roughness: 0.08,
    transmission: 0.88,
    opacity: 0.95,
    transparent: true,
    ior: 1.76,
    emissive: 0x881337,
    emissiveIntensity: 0.4,
  });
  const cyanGlowMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x0284c7,
    emissiveIntensity: 0.85,
    roughness: 0.3,
  });
  const goldGlowMat = new THREE.MeshStandardMaterial({
    color: 0xf59e0b,
    emissive: 0xd97706,
    emissiveIntensity: 0.85,
    roughness: 0.3,
  });
  const crimsonGlowMat = new THREE.MeshStandardMaterial({
    color: 0xe11d48,
    emissive: 0xbe123c,
    emissiveIntensity: 0.85,
    roughness: 0.3,
  });
  const emeraldGlowMat = new THREE.MeshStandardMaterial({
    color: 0x34d399,
    emissive: 0x10b981,
    emissiveIntensity: 0.85,
    roughness: 0.3,
  });


  // --- POKÉMON-GRADE PBR FIGURINE MATERIALS ---
  const pokemonVinylWhiteMat = new THREE.MeshPhysicalMaterial({
    color: 0xfcfcfd,
    roughness: 0.25,
    metalness: 0.04,
    clearcoat: 0.65,
    clearcoatRoughness: 0.15,
  });

  const pokemonFireRedMat = new THREE.MeshPhysicalMaterial({
    color: 0xf43f5e,
    emissive: 0xbe123c,
    emissiveIntensity: 0.50,
    roughness: 0.25,
    clearcoat: 0.45,
  });

  const pokemonEmeraldMat = new THREE.MeshPhysicalMaterial({
    color: 0x10b981,
    emissive: 0x059669,
    emissiveIntensity: 0.45,
    roughness: 0.24,
    clearcoat: 0.45,
  });

  // --- SEAMLESS SINGLE-SKIN LOFTED SPLINE MESH GENERATOR (Zero beads, single continuous surface) ---
  function createLoftedSplineMesh(
    curve: THREE.CatmullRomCurve3,
    radiusFunc: (u: number) => number,
    segmentsU = 48,
    segmentsV = 28,
    crossSectionScale?: (u: number) => { sx: number; sy: number }
  ): THREE.BufferGeometry {
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    const frames = curve.computeFrenetFrames(segmentsU, false);

    for (let i = 0; i <= segmentsU; i++) {
      const u = i / segmentsU;
      const pt = curve.getPoint(u);
      const r = Math.max(0.001, radiusFunc(u));
      const N = frames.normals[i];
      const B = frames.binormals[i];

      const scale = crossSectionScale ? crossSectionScale(u) : { sx: 1.0, sy: 1.0 };
      const sx = scale.sx !== undefined ? scale.sx : 1.0;
      const sy = scale.sy !== undefined ? scale.sy : 1.0;

      for (let j = 0; j <= segmentsV; j++) {
        const v = j / segmentsV;
        const theta = v * Math.PI * 2;
        const cos = Math.cos(theta);
        const sin = Math.sin(theta);

        const nx = cos * N.x + sin * B.x;
        const ny = cos * N.y + sin * B.y;
        const nz = cos * N.z + sin * B.z;

        const x = pt.x + (cos * N.x * sx + sin * B.x * sy) * r;
        const y = pt.y + (cos * N.y * sx + sin * B.y * sy) * r;
        const z = pt.z + (cos * N.z * sx + sin * B.z * sy) * r;

        positions.push(x, y, z);
        normals.push(nx, ny, nz);
        uvs.push(u, v);
      }
    }

    for (let i = 0; i < segmentsU; i++) {
      for (let j = 0; j < segmentsV; j++) {
        const a = i * (segmentsV + 1) + j;
        const b = (i + 1) * (segmentsV + 1) + j;
        const c = (i + 1) * (segmentsV + 1) + (j + 1);
        const d = i * (segmentsV + 1) + (j + 1);

        indices.push(a, b, d);
        indices.push(b, c, d);
      }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geom.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
    geom.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geom.setIndex(indices);
    geom.computeVertexNormals();
    return geom;
  }

  // Procedural Extruded Beveled Gear Generator
  function createGear(
    radius: number,
    teethCount: number,
    toothDepth: number,
    holeRadius: number,
    spokeCount: number,
    depth: number,
    mat: THREE.Material
  ): THREE.Mesh {
    const shape = new THREE.Shape();
    const totalSteps = teethCount * 2;
    for (let i = 0; i < totalSteps; i++) {
      const a = (i / totalSteps) * Math.PI * 2;
      const isTooth = i % 2 === 1;
      const r = isTooth ? radius + toothDepth : radius;
      const x = Math.cos(a) * r;
      const y = Math.sin(a) * r;
      if (i === 0) shape.moveTo(x, y);
      else shape.lineTo(x, y);
    }
    shape.closePath();

    if (holeRadius > 0) {
      const hole = new THREE.Path();
      hole.absarc(0, 0, holeRadius, 0, Math.PI * 2, true);
      shape.holes.push(hole);
    }

    if (spokeCount > 1) {
      const innerR = holeRadius * 1.5;
      const outerR = radius * 0.75;
      const span = (Math.PI * 2) / spokeCount;
      const spokeWidth = 0.24;
      for (let s = 0; s < spokeCount; s++) {
        const a1 = s * span + spokeWidth / 2;
        const a2 = (s + 1) * span - spokeWidth / 2;
        const win = new THREE.Path();
        win.moveTo(Math.cos(a1) * innerR, Math.sin(a1) * innerR);
        win.absarc(0, 0, outerR, a1, a2, false);
        win.lineTo(Math.cos(a2) * innerR, Math.sin(a2) * innerR);
        win.absarc(0, 0, innerR, a2, a1, true);
        win.closePath();
        shape.holes.push(win);
      }
    }

    const geom = new THREE.ExtrudeGeometry(shape, {
      depth: depth || 0.035,
      bevelEnabled: true,
      bevelSegments: 2,
      steps: 1,
      bevelSize: 0.006,
      bevelThickness: 0.006,
    });
    geom.center();
    return new THREE.Mesh(geom, mat);
  }

  // =========================================================================
  // 1. 钛金时钟灵蝶 (Chrono Papillon) - Masterpiece Mechanical Butterfly
  // =========================================================================
  function buildChronoPapillon(): { root: THREE.Group; update: (t: number, d?: number) => void } {
    const root = new THREE.Group();
    root.scale.set(0.48, 0.48, 0.48);
    root.rotation.set(0.28, -0.22, 0.05);

    // --- HOROLOGICAL THORAX ---
    const thorax = new THREE.Group();
    root.add(thorax);

    const plateTop = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.022, 16, 48), goldMat);
    plateTop.position.y = 0.09;
    plateTop.rotation.x = Math.PI / 2;
    thorax.add(plateTop);

    const plateBottom = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.022, 16, 48), bluedSteelMat);
    plateBottom.position.y = -0.09;
    plateBottom.rotation.x = Math.PI / 2;
    thorax.add(plateBottom);

    for (let p = 0; p < 4; p++) {
      const pa = (p / 4) * Math.PI * 2 + Math.PI / 4;
      const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.18, 16), goldMat);
      pillar.position.set(Math.cos(pa) * 0.28, 0, Math.sin(pa) * 0.28);
      thorax.add(pillar);

      for (let s = -1; s <= 1; s += 2) {
        const screw = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.01, 8), bluedSteelMat);
        screw.position.set(Math.cos(pa) * 0.28, s * 0.10, Math.sin(pa) * 0.28);
        thorax.add(screw);
      }
    }

    const coreCrystal = new THREE.Mesh(new THREE.OctahedronGeometry(0.12, 0), rubyMat);
    thorax.add(coreCrystal);

    const mainGear = createGear(0.24, 32, 0.024, 0.06, 5, 0.022, goldMat);
    mainGear.rotation.x = Math.PI / 2;
    mainGear.position.y = 0.03;
    thorax.add(mainGear);

    const leftCrankGear = createGear(0.16, 20, 0.02, 0.04, 3, 0.02, brassMat);
    leftCrankGear.rotation.x = Math.PI / 2;
    leftCrankGear.position.set(-0.24, 0.04, -0.05);
    thorax.add(leftCrankGear);

    const rightCrankGear = createGear(0.16, 20, 0.02, 0.04, 3, 0.02, brassMat);
    rightCrankGear.rotation.x = Math.PI / 2;
    rightCrankGear.position.set(0.24, 0.04, -0.05);
    thorax.add(rightCrankGear);

    const escapeWheel = createGear(0.13, 15, 0.03, 0.03, 4, 0.018, bluedSteelMat);
    escapeWheel.rotation.x = Math.PI / 2;
    escapeWheel.position.set(0, 0.05, 0.20);
    thorax.add(escapeWheel);

    const spiralPts: THREE.Vector3[] = [];
    for (let s = 0; s <= 12 * Math.PI; s += 0.25) {
      const r = 0.01 + (s / (12 * Math.PI)) * 0.065;
      spiralPts.push(new THREE.Vector3(Math.cos(s) * r, 0, Math.sin(s) * r));
    }
    const hairspring = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(spiralPts),
      new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.95 })
    );
    hairspring.position.set(0, 0.055, 0.20);
    thorax.add(hairspring);

    [ [0, 0.06, 0], [-0.24, 0.06, -0.05], [0.24, 0.06, -0.05], [0, 0.07, 0.20] ].forEach((pos) => {
      const rubyChaton = new THREE.Mesh(new THREE.TorusGeometry(0.032, 0.007, 12, 16), goldMat);
      rubyChaton.rotation.x = Math.PI / 2;
      rubyChaton.position.set(pos[0], pos[1] + 0.01, pos[2]);
      thorax.add(rubyChaton);

      const ruby = new THREE.Mesh(new THREE.SphereGeometry(0.028, 16, 16), rubyMat);
      ruby.position.set(pos[0], pos[1], pos[2]);
      thorax.add(ruby);
    });

    // Head & Antennae
    const headGroup = new THREE.Group();
    headGroup.position.set(0, 0, 0.38);
    root.add(headGroup);

    const headMesh = new THREE.Mesh(new THREE.SphereGeometry(0.13, 24, 24), titaniumMat);
    headMesh.scale.set(1.1, 0.85, 1.2);
    headGroup.add(headMesh);

    const crown = new THREE.Mesh(new THREE.TorusGeometry(0.13, 0.016, 12, 32, Math.PI), goldMat);
    crown.rotation.x = -Math.PI / 3;
    crown.position.set(0, 0.05, 0.04);
    headGroup.add(crown);

    for (let s = -1; s <= 1; s += 2) {
      const eyeBezel = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.055, 0.035, 16), brassMat);
      eyeBezel.rotation.x = Math.PI / 4;
      eyeBezel.rotation.z = s * 0.35;
      eyeBezel.position.set(s * 0.10, 0.02, 0.09);
      headGroup.add(eyeBezel);

      const eyeLens = new THREE.Mesh(new THREE.SphereGeometry(0.048, 16, 16), cyanGlowMat);
      eyeLens.position.set(s * 0.10, 0.032, 0.11);
      headGroup.add(eyeLens);

      // Antenna with Breguet coiled spiral spring tip
      const antPts: THREE.Vector3[] = [];
      const antSteps = 36;
      for (let i = 0; i <= antSteps; i++) {
        const t = i / antSteps;
        if (t < 0.6) {
          const u = t / 0.6;
          const x = s * (0.06 + Math.sin(u * Math.PI * 0.5) * 0.22);
          const y = 0.08 + Math.sin(u * Math.PI * 0.5) * 0.35;
          const z = 0.08 + u * 0.18;
          antPts.push(new THREE.Vector3(x, y, z));
        } else {
          const theta = ((t - 0.6) / 0.4) * Math.PI * 2.8;
          const r = 0.05 * (1.0 - ((t - 0.6) / 0.4) * 0.4);
          const baseX = s * 0.28;
          const baseY = 0.43;
          const baseZ = 0.26;
          antPts.push(
            new THREE.Vector3(
              baseX + s * Math.cos(theta) * r,
              baseY + Math.sin(theta) * r,
              baseZ + Math.sin(theta * 0.5) * 0.02
            )
          );
        }
      }
      const antCurve = new THREE.CatmullRomCurve3(antPts);
      const antMesh = new THREE.Mesh(new THREE.TubeGeometry(antCurve, 40, 0.007, 8, false), goldMat);
      headGroup.add(antMesh);

      const antTip = new THREE.Mesh(new THREE.SphereGeometry(0.022, 14, 14), cyanGlowMat);
      antTip.position.copy(antPts[antPts.length - 1]);
      headGroup.add(antTip);
    }

    // --- SCULPTED CONTINUOUS S-CURVE DROOPING WASP ABDOMEN ---
    const abPts = [
      new THREE.Vector3(0, 0.02, -0.22),
      new THREE.Vector3(0, -0.01, -0.38),
      new THREE.Vector3(0, -0.08, -0.58),
      new THREE.Vector3(0, -0.19, -0.80),
      new THREE.Vector3(0, -0.32, -1.02),
      new THREE.Vector3(0, -0.46, -1.22),
      new THREE.Vector3(0, -0.56, -1.36),
    ];
    const abCurve = new THREE.CatmullRomCurve3(abPts);
    const abRadiusFn = (u: number) => {
      if (u < 0.25) return 0.09 + u * 0.44;
      if (u < 0.65) return 0.20 + Math.sin(((u - 0.25) / 0.40) * Math.PI) * 0.05;
      const t = (u - 0.65) / 0.35;
      return (1.0 - t * 0.90) * 0.20 + 0.012;
    };
    const abScaleFn = () => ({ sx: 1.08, sy: 1.22 });
    const abGeo = createLoftedSplineMesh(abCurve, abRadiusFn, 48, 24, abScaleFn);
    const abMesh = new THREE.Mesh(abGeo, bluedSteelMat);
    root.add(abMesh);

    // Gold Segment Hoops along the curved spine
    const hoopFractions = [0.18, 0.32, 0.46, 0.60, 0.74, 0.88];
    hoopFractions.forEach((u, idx) => {
      const pt = abCurve.getPoint(u);
      const tangent = abCurve.getTangent(u);
      const rad = abRadiusFn(u) * 1.04;
      const hoopMesh = new THREE.Mesh(new THREE.TorusGeometry(rad, 0.009, 10, 24), goldMat);
      hoopMesh.position.copy(pt);
      hoopMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), tangent);
      root.add(hoopMesh);

      if (idx === 1 || idx === 3) {
        const glowRing = new THREE.Mesh(new THREE.TorusGeometry(rad * 0.75, 0.006, 8, 20), cyanGlowMat);
        glowRing.position.copy(pt);
        glowRing.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), tangent);
        root.add(glowRing);
      }
    });

    // Faceted Ruby Stinger Tip
    const stingerPos = abCurve.getPoint(1.0);
    const stingerTangent = abCurve.getTangent(1.0);
    const stinger = new THREE.Mesh(new THREE.ConeGeometry(0.038, 0.16, 16), rubyMat);
    stinger.position.copy(stingerPos);
    stinger.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), stingerTangent);
    root.add(stinger);

    // Stained Glass Cloisonné Wing Materials (Radiant glowing gemstone enamel)
    const wingCrystalMat = new THREE.MeshPhysicalMaterial({
      color: 0x38bdf8,
      emissive: 0x0284c7,
      emissiveIntensity: 0.55,
      metalness: 0.15,
      roughness: 0.12,
      transparent: true,
      opacity: 0.82,
      clearcoat: 1.0,
      side: THREE.DoubleSide,
    });
    const hindwingCrystalMat = new THREE.MeshPhysicalMaterial({
      color: 0xc084fc,
      emissive: 0x9333ea,
      emissiveIntensity: 0.55,
      metalness: 0.15,
      roughness: 0.12,
      transparent: true,
      opacity: 0.82,
      clearcoat: 1.0,
      side: THREE.DoubleSide,
    });

    // Proportional Swallowtail Wing Silhouettes
    function createForewingShape(): THREE.Shape {
      const shape = new THREE.Shape();
      shape.moveTo(0, 0);
      shape.bezierCurveTo(0.12, 0.28, 0.40, 0.72, 0.78, 0.80);
      shape.bezierCurveTo(0.92, 0.82, 0.98, 0.72, 0.94, 0.60);
      shape.bezierCurveTo(0.90, 0.44, 0.80, 0.28, 0.70, 0.15);
      shape.bezierCurveTo(0.58, 0.05, 0.40, -0.02, 0.25, -0.04);
      shape.bezierCurveTo(0.12, -0.05, 0.04, -0.02, 0, 0);
      return shape;
    }

    function createHindwingShape(): THREE.Shape {
      const shape = new THREE.Shape();
      shape.moveTo(0, 0);
      shape.bezierCurveTo(0.12, -0.02, 0.28, -0.08, 0.40, -0.18);
      shape.bezierCurveTo(0.50, -0.28, 0.48, -0.45, 0.38, -0.56);
      shape.bezierCurveTo(0.42, -0.70, 0.48, -0.86, 0.44, -0.94);
      shape.bezierCurveTo(0.40, -0.98, 0.35, -0.96, 0.32, -0.92);
      shape.bezierCurveTo(0.28, -0.82, 0.25, -0.68, 0.28, -0.58);
      shape.bezierCurveTo(0.18, -0.50, 0.08, -0.32, 0, 0);
      return shape;
    }

    function buildWingAssembly(isFore: boolean): THREE.Group {
      const wingGroup = new THREE.Group();
      const shape = isFore ? createForewingShape() : createHindwingShape();
      const mat = isFore ? wingCrystalMat : hindwingCrystalMat;
      const extrudeSettings = { depth: 0.006, bevelEnabled: true, bevelSegments: 2, steps: 1, bevelSize: 0.004, bevelThickness: 0.003 };
      const geom = new THREE.ExtrudeGeometry(shape, extrudeSettings);
      const paneMesh = new THREE.Mesh(geom, mat);
      wingGroup.add(paneMesh);

      const mainPts = isFore
        ? [
            new THREE.Vector3(0, 0, 0.010),
            new THREE.Vector3(0.22, 0.30, 0.010),
            new THREE.Vector3(0.52, 0.62, 0.010),
            new THREE.Vector3(0.78, 0.78, 0.010),
            new THREE.Vector3(0.93, 0.64, 0.010),
          ]
        : [
            new THREE.Vector3(0, 0, 0.010),
            new THREE.Vector3(0.24, -0.18, 0.010),
            new THREE.Vector3(0.40, -0.45, 0.010),
            new THREE.Vector3(0.44, -0.78, 0.010),
            new THREE.Vector3(0.40, -0.94, 0.010),
          ];
      const mainRib = new THREE.Mesh(
        new THREE.TubeGeometry(new THREE.CatmullRomCurve3(mainPts), 24, 0.009, 8, false),
        goldMat
      );
      wingGroup.add(mainRib);

      const capCounts = isFore ? 4 : 3;
      for (let b = 1; b <= capCounts; b++) {
        const t = b / (capCounts + 1);
        const pt = mainPts[1].clone().lerp(mainPts[2], t);
        const endPt = isFore
          ? new THREE.Vector3(0.35 + t * 0.45, 0.12 + t * 0.25, 0.010)
          : new THREE.Vector3(0.18 + t * 0.22, -0.42 - t * 0.15, 0.010);

        const branchCurve = new THREE.CatmullRomCurve3([pt, endPt]);
        const branchMesh = new THREE.Mesh(
          new THREE.TubeGeometry(branchCurve, 10, 0.005, 6, false),
          brassMat
        );
        wingGroup.add(branchMesh);
      }

      if (!isFore) {
        const pendant = new THREE.Mesh(new THREE.OctahedronGeometry(0.024, 0), rubyMat);
        pendant.position.set(0.40, -0.95, 0.010);
        wingGroup.add(pendant);
      }

      return wingGroup;
    }

    const wingRoots = {
      leftFore: new THREE.Group(),
      rightFore: new THREE.Group(),
      leftHind: new THREE.Group(),
      rightHind: new THREE.Group(),
    };

    wingRoots.leftFore.position.set(-0.20, 0.06, 0.06);
    wingRoots.rightFore.position.set(0.20, 0.06, 0.06);
    wingRoots.leftHind.position.set(-0.16, 0.03, -0.08);
    wingRoots.rightHind.position.set(0.16, 0.03, -0.08);

    root.add(wingRoots.leftFore);
    root.add(wingRoots.rightFore);
    root.add(wingRoots.leftHind);
    root.add(wingRoots.rightHind);

    const rightForeWing = buildWingAssembly(true);
    rightForeWing.rotation.x = -Math.PI / 2;
    rightForeWing.rotation.z = -0.35;
    wingRoots.rightFore.add(rightForeWing);

    const leftForeWing = buildWingAssembly(true);
    leftForeWing.rotation.x = -Math.PI / 2;
    leftForeWing.rotation.z = -0.35;
    leftForeWing.scale.x = -1;
    wingRoots.leftFore.add(leftForeWing);

    const rightHindWing = buildWingAssembly(false);
    rightHindWing.rotation.x = -Math.PI / 2;
    rightHindWing.rotation.z = 0.25;
    wingRoots.rightHind.add(rightHindWing);

    const leftHindWing = buildWingAssembly(false);
    leftHindWing.rotation.x = -Math.PI / 2;
    leftHindWing.rotation.z = 0.25;
    leftHindWing.scale.x = -1;
    wingRoots.leftHind.add(leftHindWing);

    const update = (time: number) => {
      mainGear.rotation.z += 0.025;
      leftCrankGear.rotation.z -= 0.038;
      rightCrankGear.rotation.z -= 0.038;
      escapeWheel.rotation.z += 0.06;

      const hsPulse = 1.0 + Math.sin(time * 16.0) * 0.18;
      hairspring.scale.set(hsPulse, 1, hsPulse);

      const flapFore = Math.sin(time * (burstActive ? 9.0 : 5.5)) * 0.44;
      const flapHind = Math.sin(time * (burstActive ? 9.0 : 5.5) - 0.32) * 0.40;

      wingRoots.leftFore.rotation.z = -0.18 - flapFore;
      wingRoots.rightFore.rotation.z = 0.18 + flapFore;
      wingRoots.leftHind.rotation.z = -0.10 - flapHind;
      wingRoots.rightHind.rotation.z = 0.10 + flapHind;

      rightForeWing.rotation.y = Math.cos(time * 5.5) * 0.14;
      leftForeWing.rotation.y = -Math.cos(time * 5.5) * 0.14;

      rightHindWing.rotation.y = Math.cos(time * 5.5 - 0.25) * 0.18;
      leftHindWing.rotation.y = -Math.cos(time * 5.5 - 0.25) * 0.18;

      abMesh.rotation.x = Math.sin(time * 3.2) * 0.06;

      coreCrystal.rotation.x += 0.03;
      coreCrystal.rotation.y += 0.02;
      root.position.y = Math.sin(time * 2.8) * 0.04;
      spawnDust(root.position, 1);
    };

    return { root, update };
  }

  // =========================================================================
  // 2. 浮光星核水母 (Aurelia) - Refractive Crystal Mushroom Dome
  // =========================================================================
  function buildAurelia(): { root: THREE.Group; update: (t: number) => void } {
    const root = new THREE.Group();
    root.scale.set(0.46, 0.46, 0.46);
    root.position.set(0, 0.12, 0);

    const outerGlassMat = new THREE.MeshPhysicalMaterial({
      color: 0xa855f7,
      emissive: 0x6b21a8,
      emissiveIntensity: 0.40,
      transparent: true,
      opacity: 0.85,
      roughness: 0.08,
      metalness: 0.15,
      clearcoat: 1.0,
      side: THREE.DoubleSide
    });
    const innerGlowMat = new THREE.MeshPhysicalMaterial({
      color: 0x38bdf8,
      emissive: 0x0284c7,
      emissiveIntensity: 0.55,
      transparent: true,
      opacity: 0.90,
      roughness: 0.10,
      metalness: 0.10,
      clearcoat: 1.0,
      side: THREE.DoubleSide
    });

    const bellGeo = new THREE.SphereGeometry(1.05, 36, 28, 0, Math.PI * 2, 0, Math.PI * 0.55);
    bellGeo.scale(1.0, 0.75, 1.0);
    const outerBell = new THREE.Mesh(bellGeo, outerGlassMat);
    root.add(outerBell);

    const innerBellGeo = new THREE.SphereGeometry(0.8, 28, 20, 0, Math.PI * 2, 0, Math.PI * 0.52);
    innerBellGeo.scale(1.0, 0.7, 1.0);
    const innerBell = new THREE.Mesh(innerBellGeo, innerGlowMat);
    root.add(innerBell);

    // Gold Scalloped Hem Margin Ring
    const hemRing = new THREE.Mesh(new THREE.TorusGeometry(0.96, 0.015, 12, 48), goldMat);
    hemRing.rotation.x = Math.PI / 2;
    hemRing.position.y = -0.52;
    root.add(hemRing);

    const nerveRibs = new THREE.Group();
    root.add(nerveRibs);
    for (let r = 0; r < 16; r++) {
      const rAngle = (r / 16) * Math.PI * 2;
      const ribCurve: THREE.Vector3[] = [];
      for (let t = 0; t <= 1; t += 0.1) {
        const rad = Math.sin(t * Math.PI * 0.55) * 1.02;
        const y = (1 - Math.cos(t * Math.PI * 0.55)) * -0.72;
        ribCurve.push(new THREE.Vector3(Math.cos(rAngle) * rad, y, Math.sin(rAngle) * rad));
      }
      const ribLine = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(ribCurve),
        new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.85 })
      );
      nerveRibs.add(ribLine);
    }

    // --- 4 SPIRALING RUFFLED CHIFFON ORAL ARMS ---
    const oralArms: { group: THREE.Group; baseAngle: number }[] = [];
    for (let a = 0; a < 4; a++) {
      const baseAngle = (a / 4) * Math.PI * 2;
      const armGroup = new THREE.Group();
      root.add(armGroup);
      oralArms.push({ group: armGroup, baseAngle });

      const armPts: THREE.Vector3[] = [];
      for (let s = 0; s <= 12; s++) {
        const u = s / 12;
        const y = -0.28 - u * 0.95;
        const spiralAngle = baseAngle + u * Math.PI * 1.4;
        const r = 0.14 + Math.sin(u * Math.PI) * 0.12;
        armPts.push(new THREE.Vector3(Math.cos(spiralAngle) * r, y, Math.sin(spiralAngle) * r));
      }
      const armCurve = new THREE.CatmullRomCurve3(armPts);
      const armGeo = createLoftedSplineMesh(
        armCurve,
        (u) => (1.0 - u * 0.65) * 0.040,
        32,
        10,
        () => ({ sx: 2.2, sy: 0.35 })
      );
      const armMesh = new THREE.Mesh(armGeo, innerGlowMat);
      armGroup.add(armMesh);
    }

    const gyroGroup = new THREE.Group();
    gyroGroup.position.set(0, -0.22, 0);
    root.add(gyroGroup);

    const ringA = new THREE.Mesh(new THREE.TorusGeometry(0.42, 0.022, 16, 48), goldMat);
    gyroGroup.add(ringA);
    const ringB = new THREE.Mesh(new THREE.TorusGeometry(0.35, 0.018, 16, 48), cyanGlowMat);
    ringB.rotation.x = Math.PI / 2;
    gyroGroup.add(ringB);

    const singCore = new THREE.Mesh(new THREE.OctahedronGeometry(0.18, 0), crimsonGlowMat);
    gyroGroup.add(singCore);

    const photophores: THREE.Mesh[] = [];
    for (let p = 0; p < 8; p++) {
      const ph = new THREE.Mesh(new THREE.SphereGeometry(0.045, 12, 12), cyanGlowMat);
      root.add(ph);
      photophores.push(ph);
    }

    // --- 8 CURVED FILAMENT TENTACLES WITH PEARL NODES ---
    const tentacleMat = new THREE.MeshPhysicalMaterial({
      color: 0x67e8f9,
      emissive: 0x0284c7,
      emissiveIntensity: 0.40,
      transparent: true,
      opacity: 0.85,
      roughness: 0.12,
      side: THREE.DoubleSide
    });

    const tentacles: { nodes: THREE.Group[]; angle: number }[] = [];
    for (let i = 0; i < 8; i++) {
      const angle = (i / 8) * Math.PI * 2;
      const segs = 16;
      const tGroup = new THREE.Group();
      tGroup.position.set(Math.cos(angle) * 0.50, -0.45, Math.sin(angle) * 0.50);
      root.add(tGroup);

      const nodes: THREE.Group[] = [];
      let pNode = tGroup;
      for (let s = 0; s < segs; s++) {
        const n = new THREE.Group();
        n.position.y = -0.09;
        pNode.add(n);

        const rWidth = 0.012 * (1.0 - s / segs) + 0.004;
        const nodeGeo = new THREE.CylinderGeometry(rWidth * 0.85, rWidth, 0.09, 8);
        const ribMesh = new THREE.Mesh(nodeGeo, tentacleMat);
        n.add(ribMesh);

        // Glowing Pearl Node every 4 segments
        if (s % 4 === 0) {
          const pearl = new THREE.Mesh(new THREE.SphereGeometry(0.022, 10, 10), cyanGlowMat);
          n.add(pearl);
        }

        nodes.push(n);
        pNode = n;
      }
      tentacles.push({ nodes, angle });
    }

    const update = (time: number) => {
      const pulse = Math.sin(time * 2.2);
      const sy = 1.0 + pulse * 0.15;
      const sxz = 1.0 - pulse * 0.08;
      outerBell.scale.set(sxz, 0.75 * sy, sxz);
      innerBell.scale.set(sxz * 0.95, 0.7 * sy, sxz * 0.95);
      hemRing.scale.set(sxz, sxz, 1.0);

      ringA.rotation.z += 0.02;
      ringB.rotation.x += 0.03;
      singCore.rotation.x += 0.04;
      singCore.rotation.y += 0.03;

      oralArms.forEach((arm, idx) => {
        arm.group.rotation.y = arm.baseAngle + Math.sin(time * 1.8 + idx) * 0.18;
        arm.group.rotation.x = Math.cos(time * 2.2 + idx * 0.5) * 0.12;
      });

      photophores.forEach((ph, idx) => {
        const a = time * 1.5 + (idx / 8) * Math.PI * 2;
        ph.position.set(Math.cos(a) * 0.82, -0.38 + Math.sin(time * 3 + idx) * 0.08, Math.sin(a) * 0.82);
      });

      tentacles.forEach((tent, tIdx) => {
        tent.nodes.forEach((node, sIdx) => {
          const wave = Math.sin(time * 3.5 - sIdx * 0.35 + tIdx) * 0.16;
          node.rotation.z = wave;
          node.rotation.x = Math.cos(time * 2.8 - sIdx * 0.35 + tIdx) * 0.12;
        });
      });

      root.position.y = 0.12 + Math.sin(time * 1.8) * 0.04;
      spawnDust(root.position, 1);
    };

    return { root, update };
  }

  // =========================================================================
  // 3. 星冕共识浑天灵鸮 (Astral Owl) - Plump Chibi Steampunk Owl
  // =========================================================================
  function buildAstralOwl(): { root: THREE.Group; update: (t: number) => void } {
    const root = new THREE.Group();
    root.scale.set(0.48, 0.48, 0.48);
    root.position.set(0, -0.06, 0);

    // --- 1. CONTINUOUS LOFTED PLUMP CUDDLY BODY ---
    const bodyCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.38, 0.02),
      new THREE.Vector3(0, 0.18, 0.06),
      new THREE.Vector3(0, -0.05, 0.04),
      new THREE.Vector3(0, -0.28, -0.02),
      new THREE.Vector3(0, -0.44, -0.10),
    ]);

    const bodyRadiusFn = (u: number) => {
      if (u < 0.45) {
        return 0.28 + Math.sin((u / 0.45) * Math.PI) * 0.08;
      } else {
        const t = (u - 0.45) / 0.55;
        return (1.0 - t * 0.70) * 0.32 + 0.02;
      }
    };
    const bodyScaleFn = () => ({ sx: 1.15, sy: 1.05 });
    const bodyGeo = createLoftedSplineMesh(bodyCurve, bodyRadiusFn, 40, 24, bodyScaleFn);
    const bodyMesh = new THREE.Mesh(bodyGeo, bluedSteelMat);
    root.add(bodyMesh);

    // Soft Feathered Heart Bib on Chest
    const bibCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.32, 0.14),
      new THREE.Vector3(0, 0.16, 0.24),
      new THREE.Vector3(0, -0.04, 0.22),
      new THREE.Vector3(0, -0.20, 0.12),
    ]);
    const bibGeo = createLoftedSplineMesh(bibCurve, (u) => 0.14 * Math.sin(u * Math.PI), 24, 16, () => ({ sx: 1.35, sy: 0.25 }));
    const bibMesh = new THREE.Mesh(bibGeo, pokemonVinylWhiteMat);
    root.add(bibMesh);

    // Astrolabe Pedestal & Armillary Rings
    const chestCage = new THREE.Group();
    chestCage.position.set(0, -0.15, 0);
    root.add(chestCage);

    const ring1 = new THREE.Mesh(new THREE.TorusGeometry(0.44, 0.018, 16, 48), goldMat);
    chestCage.add(ring1);
    const ring2 = new THREE.Mesh(new THREE.TorusGeometry(0.38, 0.015, 16, 48), bluedSteelMat);
    ring2.rotation.x = Math.PI / 2;
    chestCage.add(ring2);
    const ring3 = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.014, 16, 48), brassMat);
    ring3.rotation.y = Math.PI / 2;
    chestCage.add(ring3);

    const coreCrystal = new THREE.Mesh(new THREE.OctahedronGeometry(0.12, 0), cyanGlowMat);
    chestCage.add(coreCrystal);

    // --- 2. CUTE CHUBBY SCULPTED HEAD ---
    const headGroup = new THREE.Group();
    headGroup.position.set(0, 0.50, 0.06);
    root.add(headGroup);

    const skullGeo = new THREE.SphereGeometry(0.32, 32, 32);
    skullGeo.scale(1.22, 0.95, 1.10);
    const skull = new THREE.Mesh(skullGeo, bluedSteelMat);
    headGroup.add(skull);

    const faceRim = new THREE.Mesh(new THREE.TorusGeometry(0.24, 0.014, 12, 36, Math.PI * 1.8), goldMat);
    faceRim.rotation.x = -Math.PI / 3;
    faceRim.rotation.z = Math.PI * 0.1;
    faceRim.position.set(0, 0.08, 0.20);
    headGroup.add(faceRim);

    // Soulful Big Anime Owl Eyes with Watchmaker Monocle
    for (let s = -1; s <= 1; s += 2) {
      const eyeGroup = new THREE.Group();
      eyeGroup.position.set(s * 0.16, 0.04, 0.24);
      eyeGroup.rotation.y = s * 0.16;
      headGroup.add(eyeGroup);

      const bezel = new THREE.Mesh(new THREE.TorusGeometry(0.11, 0.012, 12, 28), goldMat);
      eyeGroup.add(bezel);

      const eyeball = new THREE.Mesh(new THREE.SphereGeometry(0.10, 24, 24), darkObsidianMat);
      eyeball.scale.set(1.0, 1.1, 0.65);
      eyeGroup.add(eyeball);

      const iris = new THREE.Mesh(new THREE.RingGeometry(0.045, 0.09, 28), cyanGlowMat);
      iris.position.z = 0.052;
      eyeGroup.add(iris);

      const pupil = new THREE.Mesh(new THREE.SphereGeometry(0.038, 16, 16), darkObsidianMat);
      pupil.position.z = 0.068;
      eyeGroup.add(pupil);

      const spark1 = new THREE.Mesh(
        new THREE.SphereGeometry(0.016, 10, 10),
        new THREE.MeshBasicMaterial({ color: 0xffffff })
      );
      spark1.position.set(-s * 0.022, 0.024, 0.08);
      eyeGroup.add(spark1);

      const spark2 = new THREE.Mesh(
        new THREE.SphereGeometry(0.008, 8, 8),
        new THREE.MeshBasicMaterial({ color: 0xffffff })
      );
      spark2.position.set(s * 0.024, -0.018, 0.08);
      eyeGroup.add(spark2);

      // Ornate Watchmaker Monocle over left eye (s = -1)
      if (s === -1) {
        const monocleGear = createGear(0.13, 20, 0.015, 0.025, 4, 0.012, brassMat);
        monocleGear.position.z = 0.075;
        eyeGroup.add(monocleGear);

        const chainCurve = new THREE.CatmullRomCurve3([
          new THREE.Vector3(s * 0.14, 0.0, 0.28),
          new THREE.Vector3(s * 0.18, -0.15, 0.25),
          new THREE.Vector3(s * 0.12, -0.32, 0.20),
          new THREE.Vector3(0, -0.38, 0.18),
        ]);
        const chainMesh = new THREE.Mesh(
          new THREE.TubeGeometry(chainCurve, 20, 0.004, 6, false),
          goldMat
        );
        headGroup.add(chainMesh);
      }

      // Curved Feather Ear Tufts (Lofted Plumes)
      const earPlumePts = [
        new THREE.Vector3(s * 0.14, 0.16, 0.08),
        new THREE.Vector3(s * 0.24, 0.32, 0.04),
        new THREE.Vector3(s * 0.32, 0.48, -0.02),
        new THREE.Vector3(s * 0.36, 0.60, -0.08),
      ];
      const earCurve = new THREE.CatmullRomCurve3(earPlumePts);
      const earGeo = createLoftedSplineMesh(earCurve, (u) => (1.0 - u * 0.75) * 0.045, 20, 10, () => ({ sx: 1.6, sy: 0.4 }));
      const earPlume = new THREE.Mesh(earGeo, goldMat);
      headGroup.add(earPlume);
    }

    // Petite Downward-Curved Hooked Beak
    const beakPts = [
      new THREE.Vector3(0, 0.02, 0.30),
      new THREE.Vector3(0, -0.04, 0.34),
      new THREE.Vector3(0, -0.12, 0.33),
      new THREE.Vector3(0, -0.16, 0.29),
    ];
    const beakCurve = new THREE.CatmullRomCurve3(beakPts);
    const beakGeo = createLoftedSplineMesh(beakCurve, (u) => (1.0 - u * 0.85) * 0.05, 16, 10, () => ({ sx: 1.0, sy: 1.4 }));
    const beak = new THREE.Mesh(beakGeo, goldMat);
    headGroup.add(beak);

    // --- 3. LAYERED CURVED FEATHER WING CAPES ---
    const wings: { root: THREE.Group; side: number }[] = [];
    for (let s = -1; s <= 1; s += 2) {
      const wingRoot = new THREE.Group();
      wingRoot.position.set(s * 0.30, 0.18, -0.02);
      root.add(wingRoot);
      wings.push({ root: wingRoot, side: s });

      for (let b = 0; b < 4; b++) {
        const quillPts = [
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(s * (0.04 + b * 0.02), -0.16, b * 0.03),
          new THREE.Vector3(s * (0.08 + b * 0.03), -0.36, b * 0.02 - 0.04),
          new THREE.Vector3(s * (0.05 + b * 0.02), -0.52, -0.08),
        ];
        const quillCurve = new THREE.CatmullRomCurve3(quillPts);
        const quillGeo = createLoftedSplineMesh(
          quillCurve,
          (u) => Math.sin(u * Math.PI) * (0.05 - b * 0.006) + 0.008,
          24,
          12,
          () => ({ sx: 1.8, sy: 0.3 })
        );
        const quillMesh = new THREE.Mesh(quillGeo, b % 2 === 0 ? brassMat : goldMat);
        wingRoot.add(quillMesh);
      }

      const clawGroup = new THREE.Group();
      clawGroup.position.set(s * 0.16, -0.36, 0.14);
      root.add(clawGroup);

      for (let c = -1; c <= 1; c++) {
        const talonPts = [
          new THREE.Vector3(c * 0.025, 0, 0),
          new THREE.Vector3(c * 0.030, -0.04, 0.04),
          new THREE.Vector3(c * 0.025, -0.08, 0.02),
        ];
        const talonCurve = new THREE.CatmullRomCurve3(talonPts);
        const talon = new THREE.Mesh(new THREE.TubeGeometry(talonCurve, 12, 0.009, 8, false), goldMat);
        clawGroup.add(talon);
      }
    }

    const update = (time: number) => {
      headGroup.rotation.y = -mouse.x * 0.65;
      headGroup.rotation.x = -mouse.y * 0.45;

      ring1.rotation.z = time * 0.25;
      ring2.rotation.y = time * 0.32;
      ring3.rotation.x = time * 0.28;
      coreCrystal.rotation.x += 0.03;
      coreCrystal.rotation.y += 0.02;

      wings.forEach((w) => {
        w.root.rotation.z = w.side * (0.08 + Math.sin(time * 2.5) * 0.06);
      });

      root.position.y = -0.06 + Math.sin(time * 2.0) * 0.02;
      spawnDust(root.position, 1);
    };

    return { root, update };
  }

  // =========================================================================
  // 4. 星渊以太晶龙螈 (Aether Axolotl) - Cute Smiling Baby Dragon Axolotl
  // =========================================================================
  function buildAetherAxolotl(): { root: THREE.Group; update: (t: number) => void } {
    const root = new THREE.Group();
    root.scale.set(0.48, 0.48, 0.48);

    const model = new THREE.Group();
    model.rotation.set(0.15, -0.62, 0.05);
    root.add(model);

    // Cute Sculpted Baby Dragon Head
    const head = new THREE.Group();
    head.position.set(0, 0.04, 0.48);
    model.add(head);

    const craniumGeo = new THREE.SphereGeometry(0.33, 48, 48);
    craniumGeo.scale(1.24, 0.88, 1.08);
    const cranium = new THREE.Mesh(craniumGeo, pokemonVinylWhiteMat);
    head.add(cranium);

    // Big Soulful Expressive Anime Eyes with Emerald Iris & Double Catchlights
    for (let s = -1; s <= 1; s += 2) {
      const eyeGroup = new THREE.Group();
      eyeGroup.position.set(s * 0.22, 0.08, 0.26);
      eyeGroup.rotation.y = s * 0.44;
      eyeGroup.rotation.x = -0.10;
      head.add(eyeGroup);

      const eyeRim = new THREE.Mesh(new THREE.TorusGeometry(0.064, 0.007, 10, 24), goldMat);
      eyeGroup.add(eyeRim);

      const eyeball = new THREE.Mesh(new THREE.SphereGeometry(0.062, 20, 20), darkObsidianMat);
      eyeball.scale.set(1.0, 1.15, 0.65);
      eyeGroup.add(eyeball);

      const iris = new THREE.Mesh(new THREE.RingGeometry(0.026, 0.052, 24), pokemonEmeraldMat);
      iris.position.z = 0.038;
      eyeGroup.add(iris);

      const spark1 = new THREE.Mesh(new THREE.SphereGeometry(0.016, 10, 10), new THREE.MeshBasicMaterial({ color: 0xffffff }));
      spark1.position.set(-s * 0.014, 0.022, 0.044);
      eyeGroup.add(spark1);

      const spark2 = new THREE.Mesh(new THREE.SphereGeometry(0.008, 8, 8), new THREE.MeshBasicMaterial({ color: 0xffffff }));
      spark2.position.set(s * 0.016, -0.014, 0.044);
      eyeGroup.add(spark2);

      const blush = new THREE.Mesh(new THREE.SphereGeometry(0.075, 16, 16), pokemonEmeraldMat);
      blush.scale.set(1.3, 0.5, 0.2);
      blush.position.set(s * 0.26, -0.08, 0.20);
      head.add(blush);
    }

    // Permanent Sweet Smiling Mouth (^‿^)
    const mouth = new THREE.Mesh(
      new THREE.TorusGeometry(0.11, 0.011, 8, 24, Math.PI * 0.70),
      darkObsidianMat
    );
    mouth.position.set(0, -0.11, 0.32);
    mouth.rotation.x = Math.PI / 2.3;
    head.add(mouth);

    // 6 Branching Crystalline Coral Gills (3 pairs)
    const gills: { group: THREE.Group; side: number; index: number }[] = [];
    for (let side = -1; side <= 1; side += 2) {
      for (let g = 0; g < 3; g++) {
        const gillBranch = new THREE.Group();
        gillBranch.position.set(side * 0.25, 0.10 - g * 0.07, -0.04 - g * 0.09);
        gillBranch.rotation.z = -side * (0.62 + g * 0.18);
        gillBranch.rotation.y = side * (0.22 - g * 0.10);
        head.add(gillBranch);
        gills.push({ group: gillBranch, side, index: g });

        const stemCurve = new THREE.CatmullRomCurve3([
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(0.08, 0.22, -0.02),
          new THREE.Vector3(0.20, 0.45, -0.05)
        ]);
        const stem = new THREE.Mesh(new THREE.TubeGeometry(stemCurve, 20, 0.022, 10, false), pokemonVinylWhiteMat);
        gillBranch.add(stem);

        // Lush feathery curved coral gill tendrils branching off stem
        for (let f = 0; f < 5; f++) {
          const u = (f + 1) / 6;
          const stemPt = stemCurve.getPoint(u);

          const tendrilPts = [
            stemPt.clone(),
            stemPt.clone().add(new THREE.Vector3(0.04, 0.03 + f * 0.015, -0.02)),
            stemPt.clone().add(new THREE.Vector3(0.09, 0.06, -0.05)),
            stemPt.clone().add(new THREE.Vector3(0.13, 0.08, -0.10)),
          ];
          const tendrilCurve = new THREE.CatmullRomCurve3(tendrilPts);
          const tendrilGeo = createLoftedSplineMesh(
            tendrilCurve,
            (tu) => (1.0 - tu * 0.75) * 0.016,
            16,
            8,
            () => ({ sx: 1.5, sy: 0.4 })
          );
          const tendrilMesh = new THREE.Mesh(tendrilGeo, pokemonEmeraldMat);
          gillBranch.add(tendrilMesh);
        }
      }
    }

    // Single-skin continuous lofted S-curve dragon body & tail
    const bodyCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.02, 0.42),
      new THREE.Vector3(-0.06, 0.00, 0.18),
      new THREE.Vector3(0.08, -0.02, -0.15),
      new THREE.Vector3(-0.10, 0.01, -0.50),
      new THREE.Vector3(0.12, 0.04, -0.88),
      new THREE.Vector3(0.22, 0.06, -1.15),
    ]);

    const bodyRadiusFn = (u: number) => {
      if (u < 0.35) {
        return 0.22 + Math.sin((u / 0.35) * Math.PI) * 0.07;
      } else {
        const t = (u - 0.35) / 0.65;
        return (1.0 - t * 0.85) * 0.24 + 0.015;
      }
    };

    const bodyScaleFn = (u: number) => ({
      sx: 1.15 * (1.0 - u * 0.55),
      sy: 0.90 + u * 1.6,
    });

    const bodyGeo = createLoftedSplineMesh(bodyCurve, bodyRadiusFn, 48, 28, bodyScaleFn);
    const bodyMesh = new THREE.Mesh(bodyGeo, pokemonVinylWhiteMat);
    model.add(bodyMesh);

    const crestCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.02, 0.20, 0.05),
      new THREE.Vector3(0.08, 0.22, -0.35),
      new THREE.Vector3(-0.10, 0.25, -0.75),
      new THREE.Vector3(0.22, 0.22, -1.12),
    ]);
    const crestGeo = createLoftedSplineMesh(crestCurve, (u) => 0.045 * Math.sin(u * Math.PI), 28, 12, () => ({ sx: 0.15, sy: 2.2 }));
    const crestMesh = new THREE.Mesh(crestGeo, pokemonEmeraldMat);
    model.add(crestMesh);

    // 4 Curved Paddling Webbed Dragon Paws
    const paws: { group: THREE.Group; s: number; isFront: boolean }[] = [];
    const pawPositions = [
      { x: -0.20, y: -0.14, z: 0.18, s: -1, isFront: true },
      { x: 0.20, y: -0.14, z: 0.18, s: 1, isFront: true },
      { x: -0.16, y: -0.12, z: -0.26, s: -1, isFront: false },
      { x: 0.16, y: -0.12, z: -0.26, s: 1, isFront: false },
    ];

    pawPositions.forEach((pos) => {
      const pawGroup = new THREE.Group();
      pawGroup.position.set(pos.x, pos.y, pos.z);
      model.add(pawGroup);
      paws.push({ group: pawGroup, s: pos.s, isFront: pos.isFront });

      const armCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(pos.s * 0.04, -0.06, 0.02),
        new THREE.Vector3(pos.s * 0.08, -0.12, 0.04),
      ]);
      const armGeo = createLoftedSplineMesh(armCurve, (u) => (1.0 - u * 0.3) * 0.028, 16, 8);
      const arm = new THREE.Mesh(armGeo, pokemonVinylWhiteMat);
      pawGroup.add(arm);

      const pawFoot = new THREE.Mesh(new THREE.SphereGeometry(0.040, 16, 16), pokemonVinylWhiteMat);
      pawFoot.scale.set(1.2, 0.45, 1.3);
      pawFoot.position.set(pos.s * 0.08, -0.13, 0.05);
      pawGroup.add(pawFoot);

      for (let c = -1; c <= 1; c++) {
        const clawCurve = new THREE.CatmullRomCurve3([
          new THREE.Vector3(pos.s * 0.08 + c * 0.014, -0.13, 0.07),
          new THREE.Vector3(pos.s * 0.08 + c * 0.016, -0.14, 0.09),
        ]);
        const claw = new THREE.Mesh(new THREE.TubeGeometry(clawCurve, 8, 0.005, 6, false), goldMat);
        pawGroup.add(claw);
      }
    });

    const update = (time: number) => {
      head.rotation.y = -mouse.x * 0.55;
      head.rotation.x = -mouse.y * 0.35;

      gills.forEach(g => {
        g.group.rotation.x = Math.sin(time * 3.6 + g.index * 0.4) * 0.14;
        g.group.rotation.z = -g.side * (0.60 + g.index * 0.18 + Math.cos(time * 2.6) * 0.07);
      });

      paws.forEach(p => {
        const phase = p.isFront ? 0 : Math.PI;
        p.group.rotation.x = Math.sin(time * 3.2 + phase) * 0.22;
        p.group.rotation.z = p.s * (0.1 + Math.cos(time * 3.0) * 0.12);
      });

      root.position.y = Math.sin(time * 2.2) * 0.035;
      spawnDust(root.position, 1);
    };

    return { root, update };
  }

  // =========================================================================
  // 5. 幻海流纱锦鲤 (Laminar Koi) - Pokémon-Grade Single-Skin Streamline Koi
  // =========================================================================
  function buildLaminarKoi(): { root: THREE.Group; update: (t: number) => void } {
    const root = new THREE.Group();
    root.scale.set(0.50, 0.50, 0.50);

    const model = new THREE.Group();
    model.rotation.set(0.15, -0.72, 0.06);
    root.add(model);

    // Smooth Porcelain Head with Royal Tancho Crest
    const head = new THREE.Group();
    head.position.set(0, 0.02, 0.50);
    model.add(head);

    const headGeo = new THREE.SphereGeometry(0.31, 48, 48);
    headGeo.scale(1.12, 0.96, 1.25);
    const headMesh = new THREE.Mesh(headGeo, pokemonVinylWhiteMat);
    head.add(headMesh);

    const tancho = new THREE.Mesh(new THREE.SphereGeometry(0.12, 24, 24), pokemonFireRedMat);
    tancho.scale.set(1.1, 0.35, 1.15);
    tancho.position.set(0, 0.26, 0.08);
    head.add(tancho);

    for (let s = -1; s <= 1; s += 2) {
      const eyeGroup = new THREE.Group();
      eyeGroup.position.set(s * 0.23, 0.08, 0.22);
      eyeGroup.rotation.y = s * 0.44;
      head.add(eyeGroup);

      const eyeRim = new THREE.Mesh(new THREE.TorusGeometry(0.060, 0.007, 10, 24), goldMat);
      eyeGroup.add(eyeRim);

      const eyeball = new THREE.Mesh(new THREE.SphereGeometry(0.058, 20, 20), darkObsidianMat);
      eyeball.scale.set(1.0, 1.15, 0.65);
      eyeGroup.add(eyeball);

      const iris = new THREE.Mesh(new THREE.RingGeometry(0.024, 0.048, 24), goldGlowMat);
      iris.position.z = 0.038;
      eyeGroup.add(iris);

      const spark1 = new THREE.Mesh(new THREE.SphereGeometry(0.015, 10, 10), new THREE.MeshBasicMaterial({ color: 0xffffff }));
      spark1.position.set(-s * 0.014, 0.020, 0.042);
      eyeGroup.add(spark1);

      const spark2 = new THREE.Mesh(new THREE.SphereGeometry(0.007, 8, 8), new THREE.MeshBasicMaterial({ color: 0xffffff }));
      spark2.position.set(s * 0.016, -0.014, 0.042);
      eyeGroup.add(spark2);

      const whiskerCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(s * 0.12, -0.10, 0.34),
        new THREE.Vector3(s * 0.22, -0.18, 0.38),
        new THREE.Vector3(s * 0.28, -0.24, 0.26)
      ]);
      const whisker = new THREE.Mesh(new THREE.TubeGeometry(whiskerCurve, 16, 0.008, 8, false), goldMat);
      head.add(whisker);
    }

    // Single-skin continuous lofted S-curve koi body
    const koiSpine = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.02, 0.45),
      new THREE.Vector3(-0.06, 0.01, 0.20),
      new THREE.Vector3(0.08, -0.01, -0.12),
      new THREE.Vector3(-0.10, 0.02, -0.46),
      new THREE.Vector3(0.12, 0.01, -0.82),
      new THREE.Vector3(0.22, -0.01, -1.16)
    ]);

    const koiRadiusFn = (u: number) => {
      if (u < 0.30) {
        return 0.22 + Math.sin((u / 0.30) * Math.PI) * 0.07;
      } else {
        const t = (u - 0.30) / 0.70;
        return (1.0 - t * 0.85) * 0.27 + 0.022;
      }
    };

    const koiScaleFn = (u: number) => ({
      sx: 1.08 * (1.0 - u * 0.4),
      sy: 1.28 * (1.0 - u * 0.15)
    });

    const bodyGeo = createLoftedSplineMesh(koiSpine, koiRadiusFn, 56, 28, koiScaleFn);
    const bodyMesh = new THREE.Mesh(bodyGeo, pokemonVinylWhiteMat);
    model.add(bodyMesh);

    // Vermilion Kohaku Fire-Red Markings on Back
    const kohakuCurve1 = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.04, 0.26, 0.22),
      new THREE.Vector3(0.02, 0.28, 0.05),
      new THREE.Vector3(0.06, 0.26, -0.12)
    ]);
    const kohakuGeo1 = createLoftedSplineMesh(kohakuCurve1, (u: number) => 0.08 * Math.sin(u * Math.PI), 20, 12, () => ({ sx: 1.5, sy: 0.35 }));
    const kohakuMesh1 = new THREE.Mesh(kohakuGeo1, pokemonFireRedMat);
    model.add(kohakuMesh1);

    // Gold Lacquer Saddle Markings along lower spine
    const saddleCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.06, 0.24, -0.32),
      new THREE.Vector3(0.02, 0.22, -0.58),
      new THREE.Vector3(0.08, 0.18, -0.80)
    ]);
    const saddleGeo = createLoftedSplineMesh(saddleCurve, (u: number) => 0.06 * Math.sin(u * Math.PI), 20, 12, () => ({ sx: 1.5, sy: 0.3 }));
    const saddleMesh = new THREE.Mesh(saddleGeo, goldMat);
    model.add(saddleMesh);

    // Flowing silk veil pectoral & caudal fins
    const finSilkMat = new THREE.MeshPhysicalMaterial({
      color: 0xfbbf24,
      emissive: 0xd97706,
      emissiveIntensity: 0.35,
      transmission: 0.82,
      transparent: true,
      opacity: 0.88,
      roughness: 0.14,
      clearcoat: 0.8,
      side: THREE.DoubleSide
    });

    const pecFins: { root: THREE.Group; s: number }[] = [];
    for (let s = -1; s <= 1; s += 2) {
      const finRoot = new THREE.Group();
      finRoot.position.set(s * 0.22, -0.08, 0.15);
      finRoot.rotation.z = -s * 0.45;
      finRoot.rotation.x = 0.25;
      model.add(finRoot);
      pecFins.push({ root: finRoot, s });

      const finShape = new THREE.Shape();
      finShape.moveTo(0, 0);
      finShape.bezierCurveTo(s * 0.28, 0.08, s * 0.52, -0.06, s * 0.64, -0.22);
      finShape.bezierCurveTo(s * 0.55, -0.38, s * 0.36, -0.44, s * 0.28, -0.38);
      finShape.bezierCurveTo(s * 0.22, -0.35, s * 0.10, -0.18, 0, 0);

      const finGeo = new THREE.ExtrudeGeometry(finShape, { depth: 0.006, bevelEnabled: true, bevelSegments: 2, bevelSize: 0.003, bevelThickness: 0.003 });
      const finMesh = new THREE.Mesh(finGeo, finSilkMat);
      finRoot.add(finMesh);

      // Leading golden rib along pectoral fin
      const pRibPts = [
        new THREE.Vector3(0, 0, 0.008),
        new THREE.Vector3(s * 0.25, 0.05, 0.008),
        new THREE.Vector3(s * 0.55, -0.10, 0.008),
        new THREE.Vector3(s * 0.64, -0.22, 0.008)
      ];
      const pRib = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pRibPts), 16, 0.007, 6, false), goldMat);
      finRoot.add(pRib);
    }

    // Caudal Tail Veil
    const tailFinGroup = new THREE.Group();
    tailFinGroup.position.set(0.22, -0.01, -1.16);
    tailFinGroup.rotation.y = -0.32;
    model.add(tailFinGroup);

    const caudalShape = new THREE.Shape();
    caudalShape.moveTo(0, 0.04);
    caudalShape.bezierCurveTo(0.22, 0.32, 0.48, 0.52, 0.68, 0.45);
    caudalShape.bezierCurveTo(0.48, 0.16, 0.22, 0.04, 0.36, -0.18);
    caudalShape.bezierCurveTo(0.48, -0.38, 0.60, -0.56, 0.45, -0.66);
    caudalShape.bezierCurveTo(0.22, -0.48, 0.10, -0.22, 0, -0.04);
    caudalShape.closePath();

    const caudalGeo = new THREE.ExtrudeGeometry(caudalShape, { depth: 0.006, bevelEnabled: true, bevelSegments: 2, bevelSize: 0.003, bevelThickness: 0.003 });
    const caudalMesh = new THREE.Mesh(caudalGeo, finSilkMat);
    tailFinGroup.add(caudalMesh);

    const caudalMesh2 = caudalMesh.clone();
    caudalMesh2.scale.set(-0.85, 0.85, 1.0);
    tailFinGroup.add(caudalMesh2);

    const update = (time: number) => {
      head.rotation.y = -mouse.x * 0.55;
      head.rotation.x = -mouse.y * 0.35;

      pecFins.forEach(f => {
        f.root.rotation.x = 0.25 + Math.sin(time * 3.0) * 0.18;
        f.root.rotation.z = -f.s * (0.45 + Math.cos(time * 3.0) * 0.12);
      });

      tailFinGroup.rotation.y = Math.sin(time * 3.2) * 0.28;
      tailFinGroup.rotation.z = Math.cos(time * 2.8) * 0.14;

      root.position.y = Math.sin(time * 2.2) * 0.035;
      spawnDust(root.position, 1);
    };

    return { root, update };
  }

  // =========================================================================
  // 6. 玄墨朱砂三尾狐 (Calligraphy Kitsune) - Pokémon-Grade Sculpted Kitsune
  // =========================================================================
  function buildKitsune(): { root: THREE.Group; update: (t: number) => void } {
    const root = new THREE.Group();
    root.scale.set(0.48, 0.48, 0.48);
    root.position.set(0, -0.08, 0);

    // Organic Sculpted Head (Single Continuous Mesh)
    const headGroup = new THREE.Group();
    headGroup.position.set(0, 0.44, 0.08);
    root.add(headGroup);

    const skullGeo = new THREE.SphereGeometry(0.33, 48, 48);
    const posAttr = skullGeo.attributes.position;
    for (let i = 0; i < posAttr.count; i++) {
      let x = posAttr.getX(i);
      const y = posAttr.getY(i);
      let z = posAttr.getZ(i);

      if (y < 0.05 && y > -0.25) {
        const cheekFactor = Math.cos((y + 0.1) * Math.PI * 3.5) * 0.11;
        if (Math.abs(x) > 0.08) {
          x += Math.sign(x) * Math.max(0, cheekFactor);
          z += Math.max(0, cheekFactor * 0.6);
        }
      }

      if (Math.abs(x) < 0.16 && y < 0.02 && y > -0.22 && z > 0) {
        const snoutPull = (1.0 - Math.abs(x) / 0.16) * (1.0 - Math.abs(y + 0.10) / 0.12) * 0.13;
        z += Math.max(0, snoutPull);
      }

      posAttr.setXYZ(i, x, y, z);
    }
    skullGeo.computeVertexNormals();

    const cranium = new THREE.Mesh(skullGeo, pokemonVinylWhiteMat);
    headGroup.add(cranium);

    const nose = new THREE.Mesh(new THREE.SphereGeometry(0.026, 16, 16), darkObsidianMat);
    nose.scale.set(1.1, 0.7, 0.9);
    nose.position.set(0, -0.075, 0.44);
    headGroup.add(nose);

    const mouth = new THREE.Mesh(
      new THREE.TorusGeometry(0.065, 0.006, 8, 20, Math.PI * 0.75),
      new THREE.MeshBasicMaterial({ color: 0x9f1239 })
    );
    mouth.rotation.x = Math.PI / 2.2;
    mouth.rotation.z = Math.PI * 0.125;
    mouth.position.set(0, -0.125, 0.41);
    headGroup.add(mouth);

    const foreheadMark = new THREE.Mesh(new THREE.OctahedronGeometry(0.045, 0), pokemonFireRedMat);
    foreheadMark.scale.set(0.65, 1.35, 0.25);
    foreheadMark.position.set(0, 0.17, 0.34);
    foreheadMark.rotation.x = 0.35;
    headGroup.add(foreheadMark);

    // 3D Expressive Cel-Anime Gem Eyes with Double Specular Catchlights
    for (let s = -1; s <= 1; s += 2) {
      const eyeGroup = new THREE.Group();
      eyeGroup.position.set(s * 0.16, 0.05, 0.34);
      eyeGroup.rotation.y = s * 0.38;
      eyeGroup.rotation.x = -0.08;
      eyeGroup.rotation.z = -s * 0.10;
      headGroup.add(eyeGroup);

      const eyeRim = new THREE.Mesh(new THREE.TorusGeometry(0.065, 0.008, 12, 28), goldMat);
      eyeRim.scale.set(1.0, 1.25, 1.0);
      eyeGroup.add(eyeRim);

      const eyeball = new THREE.Mesh(new THREE.SphereGeometry(0.062, 24, 24), darkObsidianMat);
      eyeball.scale.set(0.95, 1.22, 0.65);
      eyeGroup.add(eyeball);

      const irisRing = new THREE.Mesh(new THREE.RingGeometry(0.024, 0.052, 28), pokemonFireRedMat);
      irisRing.scale.set(0.95, 1.2, 1.0);
      irisRing.position.z = 0.034;
      eyeGroup.add(irisRing);

      const innerGold = new THREE.Mesh(new THREE.RingGeometry(0.012, 0.026, 24), goldGlowMat);
      innerGold.scale.set(0.95, 1.2, 1.0);
      innerGold.position.z = 0.036;
      eyeGroup.add(innerGold);

      const spark1 = new THREE.Mesh(new THREE.SphereGeometry(0.016, 12, 12), new THREE.MeshBasicMaterial({ color: 0xffffff }));
      spark1.position.set(-s * 0.014, 0.024, 0.042);
      eyeGroup.add(spark1);

      const spark2 = new THREE.Mesh(new THREE.SphereGeometry(0.008, 10, 10), new THREE.MeshBasicMaterial({ color: 0xffffff }));
      spark2.position.set(s * 0.018, -0.016, 0.042);
      eyeGroup.add(spark2);

      const liner = new THREE.Mesh(new THREE.TorusGeometry(0.072, 0.009, 8, 24, Math.PI * 0.70), pokemonFireRedMat);
      liner.position.set(0, 0.035, 0.032);
      liner.rotation.z = s > 0 ? 0.18 : Math.PI - 0.18;
      eyeGroup.add(liner);
    }

    const blushMat = new THREE.MeshStandardMaterial({
      color: 0xf43f5e,
      emissive: 0xf43f5e,
      emissiveIntensity: 0.35,
      roughness: 0.8,
      transparent: true,
      opacity: 0.45,
    });
    for (let s = -1; s <= 1; s += 2) {
      const blush = new THREE.Mesh(new THREE.SphereGeometry(0.075, 16, 16), blushMat);
      blush.scale.set(1.3, 0.5, 0.2);
      blush.position.set(s * 0.24, -0.07, 0.24);
      blush.rotation.z = s * 0.15;
      headGroup.add(blush);
    }

    // --- 4. ORGANIC CURVED FOX EARS ---
    for (let s = -1; s <= 1; s += 2) {
      const earGroup = new THREE.Group();
      earGroup.position.set(s * 0.18, 0.26, -0.02);
      earGroup.rotation.set(-0.15, s * 0.08, -s * 0.32);
      headGroup.add(earGroup);

      const earCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(s * 0.04, 0.18, -0.02),
        new THREE.Vector3(s * 0.07, 0.40, -0.05)
      ]);
      const earGeo = createLoftedSplineMesh(earCurve, (u) => {
        // Organic curved ear: flared base -> cupped shell -> graceful pointed tip
        return 0.11 * Math.sin((1.0 - u) * (Math.PI / 2)) * (1.0 - u * 0.7) + 0.012;
      }, 32, 24);
      const earMesh = new THREE.Mesh(earGeo, pokemonVinylWhiteMat);
      earMesh.scale.set(1.0, 1.0, 0.35); // flatten Z to create natural cupped ear shell!
      earGroup.add(earMesh);

      // Soft Velvet Peach Inner Ear
      const innerCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, 0.04, 0.02),
        new THREE.Vector3(s * 0.03, 0.18, 0.01),
        new THREE.Vector3(s * 0.05, 0.34, -0.02)
      ]);
      const innerGeo = createLoftedSplineMesh(innerCurve, (u) => 0.065 * (1.0 - u) + 0.008, 20, 16);
      const innerMesh = new THREE.Mesh(innerGeo, new THREE.MeshStandardMaterial({ color: 0xfda4af, roughness: 0.55 }));
      innerMesh.scale.set(0.9, 1.0, 0.32);
      earGroup.add(innerMesh);

      // Cute white fur tufts at ear base
      for (let t = 0; t < 2; t++) {
        const tuftCurve = new THREE.CatmullRomCurve3([
          new THREE.Vector3(0, 0.04 + t * 0.04, 0.03),
          new THREE.Vector3(-s * 0.04, 0.08 + t * 0.04, 0.05),
          new THREE.Vector3(-s * 0.09, 0.06 + t * 0.03, 0.06)
        ]);
        const tuftGeo = createLoftedSplineMesh(tuftCurve, (u) => 0.022 * (1.0 - u) + 0.006, 12, 12);
        const tuftMesh = new THREE.Mesh(tuftGeo, pokemonVinylWhiteMat);
        earGroup.add(tuftMesh);
      }
    }

    // --- 2. CONTINUOUS S-SPINE LOFTED SEATED BODY (NO SPHERES!) ---
    const bodyGroup = new THREE.Group();
    bodyGroup.position.set(0, -0.04, -0.02);
    root.add(bodyGroup);

    const spinePts = [
      new THREE.Vector3(0, -0.28, -0.08), // seated pelvis base
      new THREE.Vector3(0, -0.16, -0.04), // lower belly
      new THREE.Vector3(0, -0.02, 0.04),  // ribcage / chest arch
      new THREE.Vector3(0, 0.14, 0.03),   // graceful neck arch
      new THREE.Vector3(0, 0.28, 0.06)    // throat base connecting seamlessly to head
    ];
    const spineSpline = new THREE.CatmullRomCurve3(spinePts);
    const bodyGeo = createLoftedSplineMesh(spineSpline, (u) => {
      if (u < 0.28) {
        return 0.24 * (1.0 - u * 0.4);
      } else if (u < 0.65) {
        const t = (u - 0.28) / 0.37;
        return 0.18 + Math.sin(t * Math.PI) * 0.05;
      } else {
        const t = (u - 0.65) / 0.35;
        return 0.21 * (1.0 - t * 0.45);
      }
    }, 36, 40);
    const bodyMesh = new THREE.Mesh(bodyGeo, pokemonVinylWhiteMat);
    bodyGroup.add(bodyMesh);

    // Soft Seated Flanks / Thighs
    for (let s = -1; s <= 1; s += 2) {
      const flankCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(s * 0.16, -0.10, -0.04),
        new THREE.Vector3(s * 0.18, -0.22, 0.02),
        new THREE.Vector3(s * 0.15, -0.30, 0.10)
      ]);
      const flankGeo = createLoftedSplineMesh(flankCurve, (u) => 0.11 * Math.sin(u * Math.PI) + 0.05, 24, 20);
      const flankMesh = new THREE.Mesh(flankGeo, pokemonVinylWhiteMat);
      bodyGroup.add(flankMesh);

      // Cute tucked front paw curving gracefully forward
      const pawCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(s * 0.08, -0.04, 0.08),
        new THREE.Vector3(s * 0.09, -0.18, 0.16),
        new THREE.Vector3(s * 0.08, -0.30, 0.22)
      ]);
      const pawLegGeo = createLoftedSplineMesh(pawCurve, (u) => 0.042 * (1.0 - u * 0.3) + 0.015, 18, 16);
      const pawLegMesh = new THREE.Mesh(pawLegGeo, pokemonVinylWhiteMat);
      bodyGroup.add(pawLegMesh);

      // Padded Paw Tip
      const pawTip = new THREE.Mesh(new THREE.SphereGeometry(0.045, 16, 16), pokemonVinylWhiteMat);
      pawTip.scale.set(1.0, 0.55, 1.35);
      pawTip.position.set(s * 0.08, -0.31, 0.24);
      bodyGroup.add(pawTip);

      const goldPad = new THREE.Mesh(new THREE.SphereGeometry(0.016, 10, 10), goldMat);
      goldPad.position.set(s * 0.08, -0.325, 0.26);
      bodyGroup.add(goldPad);
    }

    // --- CASCADING CLOUD-FUR MANE BIB ---
    for (let layer = 0; layer < 3; layer++) {
      const furPts = [
        new THREE.Vector3(-0.16 + layer * 0.025, 0.18 - layer * 0.04, 0.08),
        new THREE.Vector3(-0.08, 0.11 - layer * 0.05, 0.15 + layer * 0.02),
        new THREE.Vector3(0, 0.08 - layer * 0.06, 0.17 + layer * 0.03),
        new THREE.Vector3(0.08, 0.11 - layer * 0.05, 0.15 + layer * 0.02),
        new THREE.Vector3(0.16 - layer * 0.025, 0.18 - layer * 0.04, 0.08)
      ];
      const furCurve = new THREE.CatmullRomCurve3(furPts);
      const furGeo = createLoftedSplineMesh(furCurve, (u) => 0.045 * Math.sin(u * Math.PI) + 0.012, 20, 24);
      const furMesh = new THREE.Mesh(furGeo, pokemonVinylWhiteMat);
      bodyGroup.add(furMesh);
    }

    // Red Silk Shinto Ribbon Cord
    const ribbonPts = [
      new THREE.Vector3(-0.17, 0.18, 0.08),
      new THREE.Vector3(-0.09, 0.12, 0.18),
      new THREE.Vector3(0, 0.11, 0.20),
      new THREE.Vector3(0.09, 0.12, 0.18),
      new THREE.Vector3(0.17, 0.18, 0.08)
    ];
    const ribbonCurve = new THREE.CatmullRomCurve3(ribbonPts);
    const ribbonMesh = new THREE.Mesh(
      new THREE.TubeGeometry(ribbonCurve, 24, 0.015, 10, false),
      pokemonFireRedMat
    );
    bodyGroup.add(ribbonMesh);

    // Golden Chime Bell
    const bell = new THREE.Mesh(new THREE.SphereGeometry(0.058, 20, 20), goldMat);
    bell.position.set(0, 0.10, 0.24);
    bodyGroup.add(bell);

    const bellRim = new THREE.Mesh(new THREE.TorusGeometry(0.057, 0.007, 10, 24), goldMat);
    bellRim.rotation.x = Math.PI / 2;
    bellRim.position.copy(bell.position);
    bodyGroup.add(bellRim);

    // Red silk tassel hanging beneath bell
    const tasselPts = [
      new THREE.Vector3(0, 0.06, 0.24),
      new THREE.Vector3(0, 0.01, 0.25),
      new THREE.Vector3(0, -0.06, 0.26)
    ];
    const tasselGeo = createLoftedSplineMesh(new THREE.CatmullRomCurve3(tasselPts), (u) => 0.014 * (1.0 - u * 0.5) + 0.005, 12, 12);
    const tasselMesh = new THREE.Mesh(tasselGeo, pokemonFireRedMat);
    bodyGroup.add(tasselMesh);

    // Seamless Voluptuous Cloud Tails
    const tails: { tailRoot: THREE.Group; idx: number }[] = [];
    const tailSplines = [
      {
        rootPos: new THREE.Vector3(-0.06, -0.16, -0.14),
        pts: [
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(-0.25, 0.16, -0.06),
          new THREE.Vector3(-0.48, 0.45, 0.02),
          new THREE.Vector3(-0.42, 0.78, 0.12),
          new THREE.Vector3(-0.24, 0.94, 0.16),
        ],
      },
      {
        rootPos: new THREE.Vector3(0, -0.16, -0.16),
        pts: [
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(0.0, 0.25, -0.16),
          new THREE.Vector3(0.0, 0.62, -0.08),
          new THREE.Vector3(0.0, 0.98, 0.08),
          new THREE.Vector3(0.0, 1.12, 0.20),
        ],
      },
      {
        rootPos: new THREE.Vector3(0.06, -0.16, -0.14),
        pts: [
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(0.25, 0.16, -0.06),
          new THREE.Vector3(0.48, 0.45, 0.02),
          new THREE.Vector3(0.42, 0.78, 0.12),
          new THREE.Vector3(0.24, 0.94, 0.16),
        ],
      },
    ];

    tailSplines.forEach((cfg, idx) => {
      const tailRoot = new THREE.Group();
      tailRoot.position.copy(cfg.rootPos);
      root.add(tailRoot);

      const spline = new THREE.CatmullRomCurve3(cfg.pts);
      const radiusFn = (u: number) => {
        if (u < 0.65) {
          return Math.sin((u / 0.65) * (Math.PI / 2)) * 0.19 + 0.035;
        } else {
          const t = (u - 0.65) / 0.35;
          return (1.0 - t) * 0.225 + 0.008;
        }
      };

      const tailGeo = createLoftedSplineMesh(spline, radiusFn, 48, 32);
      const tailMesh = new THREE.Mesh(tailGeo, pokemonVinylWhiteMat);
      tailRoot.add(tailMesh);

      const tipPos = spline.getPoint(1.0);
      const fireTip = new THREE.Mesh(new THREE.OctahedronGeometry(0.055, 0), pokemonFireRedMat);
      fireTip.scale.set(0.7, 1.4, 0.5);
      fireTip.position.copy(tipPos);
      tailRoot.add(fireTip);

      tails.push({ tailRoot, idx });
    });

    const spiritOrbs: THREE.Mesh[] = [];
    for (let k = 0; k < 3; k++) {
      const orb = new THREE.Mesh(new THREE.SphereGeometry(0.038, 20, 20), pokemonFireRedMat);
      root.add(orb);
      spiritOrbs.push(orb);
    }

    const update = (time: number) => {
      headGroup.rotation.y = -mouse.x * 0.65;
      headGroup.rotation.x = -mouse.y * 0.45;
      headGroup.position.y = 0.44 + Math.sin(time * 2.2) * 0.012;

      tails.forEach((t) => {
        t.tailRoot.rotation.z = Math.sin(time * (burstActive ? 4.5 : 2.2) + t.idx * 0.8) * 0.08;
        t.tailRoot.rotation.x = Math.cos(time * 1.8 + t.idx * 0.6) * 0.06;
      });

      spiritOrbs.forEach((orb, idx) => {
        const a = time * 1.6 + (idx / 3) * Math.PI * 2;
        orb.position.set(Math.cos(a) * 0.62, 0.12 + Math.sin(time * 2.8 + idx) * 0.08, Math.sin(a) * 0.62);
      });

      root.position.y = -0.08 + Math.sin(time * 2.0) * 0.025;
      spawnDust(root.position, 1);
    };

    return { root, update };
  }

  // =========================================================================
  // OPEN-SOURCE POKÉMON FUSION BUILDERS (开源宝可梦素体 + 奇幻配件融合)
  // =========================================================================
  const gltfLoader = new GLTFLoader();

  function fitModel(model: THREE.Group, targetScale = 1.6) {
    const box = new THREE.Box3().setFromObject(model);
    const size = new THREE.Vector3();
    box.getSize(size);
    const scale = targetScale / Math.max(size.x, size.y, size.z);
    model.scale.set(scale, scale, scale);
    const center = new THREE.Box3().setFromObject(model).getCenter(new THREE.Vector3());
    model.position.sub(center);
  }

  function buildFusionOwl(): { root: THREE.Group; update: (t: number) => void } {
    const root = new THREE.Group();
    let updateFn = (time: number) => {
      root.position.y = Math.sin(time * 2.0) * 0.035;
    };

    gltfLoader.load(
      "/models/rowlet_standard.glb",
      (gltf) => {
        const model = gltf.scene;
        fitModel(model, 1.6);
        root.add(model);

        const monocleGroup = new THREE.Group();
        monocleGroup.position.set(-0.25, 0.12, 0.60);
        monocleGroup.rotation.set(-0.08, -0.32, 0);
        root.add(monocleGroup);

        const gearRim = new THREE.Mesh(new THREE.TorusGeometry(0.19, 0.024, 12, 32), goldMat);
        monocleGroup.add(gearRim);

        const lensMat = new THREE.MeshPhysicalMaterial({
          color: 0x38bdf8,
          transmission: 0.85,
          roughness: 0.08,
          transparent: true,
          opacity: 0.85,
          emissive: 0x0284c7,
          emissiveIntensity: 0.35,
        });
        const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.015, 32), lensMat);
        lens.rotation.x = Math.PI / 2;
        monocleGroup.add(lens);

        const crossGeo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(-0.14, 0, 0.01),
          new THREE.Vector3(0.14, 0, 0.01),
          new THREE.Vector3(0, -0.14, 0.01),
          new THREE.Vector3(0, 0.14, 0.01),
        ]);
        monocleGroup.add(
          new THREE.LineSegments(
            crossGeo,
            new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.8 }),
          ),
        );

        const chainCurve = new THREE.CatmullRomCurve3([
          new THREE.Vector3(-0.18, 0, 0),
          new THREE.Vector3(-0.35, -0.22, 0.12),
          new THREE.Vector3(-0.28, -0.45, 0.18),
          new THREE.Vector3(-0.08, -0.55, 0.22),
        ]);
        monocleGroup.add(new THREE.Mesh(new THREE.TubeGeometry(chainCurve, 24, 0.012, 8, false), goldMat));

        const astroGroup = new THREE.Group();
        astroGroup.position.set(0, 0.05, 0);
        root.add(astroGroup);

        const ringA = new THREE.Mesh(new THREE.TorusGeometry(1.05, 0.018, 12, 48), goldMat);
        astroGroup.add(ringA);
        const ringB = new THREE.Mesh(new THREE.TorusGeometry(0.92, 0.014, 12, 48), cyanGlowMat);
        ringB.rotation.x = Math.PI / 2.5;
        astroGroup.add(ringB);

        const floatGear = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.025, 12), brassMat);
        floatGear.position.set(0.95, 0.42, 0);
        root.add(floatGear);

        updateFn = (time: number) => {
          root.position.y = Math.sin(time * 2.0) * 0.035;
          ringA.rotation.z += 0.015;
          ringB.rotation.x += 0.02;
          floatGear.rotation.y += 0.025;
          model.rotation.y = -mouse.x * 0.45;
          model.rotation.x = -mouse.y * 0.25;
          spawnDust(root.position, 1);
        };
      },
      undefined,
      () => {
        const fallback = buildAstralOwl();
        root.add(fallback.root);
        updateFn = fallback.update;
      },
    );

    return { root, update: (t) => updateFn(t) };
  }

  function buildFusionAxolotl(): { root: THREE.Group; update: (t: number) => void } {
    const root = new THREE.Group();
    let updateFn = (time: number) => {
      root.position.y = Math.sin(time * 2.2) * 0.035;
    };

    gltfLoader.load(
      "/models/wooper_standard.glb",
      (gltf) => {
        const model = gltf.scene;
        fitModel(model, 1.7);
        root.add(model);

        const emeraldGems: THREE.Mesh[] = [];
        const gillOffsets = [
          [-0.62, 0.32, 0.05],
          [-0.70, 0.15, 0.05],
          [-0.62, -0.02, 0.05],
          [0.62, 0.32, 0.05],
          [0.70, 0.15, 0.05],
          [0.62, -0.02, 0.05],
        ];
        gillOffsets.forEach((pos) => {
          const gem = new THREE.Mesh(new THREE.OctahedronGeometry(0.065, 0), emeraldGlowMat);
          gem.position.set(pos[0], pos[1], pos[2]);
          root.add(gem);
          emeraldGems.push(gem);
        });

        const bubbles: { mesh: THREE.Mesh; baseAngle: number }[] = [];
        for (let b = 0; b < 6; b++) {
          const angle = (b / 6) * Math.PI * 2;
          const bubble = new THREE.Mesh(new THREE.SphereGeometry(0.06, 16, 16), cyanGlowMat);
          bubble.position.set(Math.cos(angle) * 0.95, -0.2 + Math.sin(b * 1.5) * 0.35, Math.sin(angle) * 0.95);
          root.add(bubble);
          bubbles.push({ mesh: bubble, baseAngle: angle });
        }

        const headGem = new THREE.Mesh(new THREE.OctahedronGeometry(0.09, 0), goldMat);
        headGem.scale.set(0.8, 1.4, 0.5);
        headGem.position.set(0, 0.52, 0.12);
        root.add(headGem);

        updateFn = (time: number) => {
          root.position.y = Math.sin(time * 2.2) * 0.035;
          model.rotation.y = -mouse.x * 0.55;
          model.rotation.x = -mouse.y * 0.35;
          headGem.rotation.y += 0.02;

          bubbles.forEach((b) => {
            const a = time * 1.2 + b.baseAngle;
            b.mesh.position.x = Math.cos(a) * 0.95;
            b.mesh.position.z = Math.sin(a) * 0.95;
            b.mesh.position.y = -0.1 + Math.sin(time * 2.5 + b.baseAngle) * 0.25;
          });

          emeraldGems.forEach((g, i) => {
            g.rotation.y += 0.03;
            g.scale.setScalar(1.0 + Math.sin(time * 3.5 + i) * 0.15);
          });
          spawnDust(root.position, 1);
        };
      },
      undefined,
      () => {
        const fallback = buildAetherAxolotl();
        root.add(fallback.root);
        updateFn = fallback.update;
      },
    );

    return { root, update: (t) => updateFn(t) };
  }

  function buildFusionKoi(): { root: THREE.Group; update: (t: number) => void } {
    const root = new THREE.Group();
    let updateFn = (time: number) => {
      root.position.y = Math.sin(time * 2.4) * 0.035;
    };

    gltfLoader.load(
      "/models/goldeen_standard.glb",
      (gltf) => {
        const model = gltf.scene;
        fitModel(model, 1.6);
        root.add(model);

        const saddleCurve = new THREE.CatmullRomCurve3([
          new THREE.Vector3(0, 0.28, 0.12),
          new THREE.Vector3(0, 0.30, -0.18),
          new THREE.Vector3(0, 0.22, -0.48),
        ]);
        const saddle = new THREE.Mesh(new THREE.TubeGeometry(saddleCurve, 20, 0.022, 8, false), goldMat);
        root.add(saddle);

        const tancho = new THREE.Mesh(new THREE.SphereGeometry(0.08, 16, 16), crimsonGlowMat);
        tancho.position.set(0, 0.25, 0.24);
        tancho.scale.set(1.1, 0.35, 1.1);
        root.add(tancho);

        const spiralPts: THREE.Vector3[] = [];
        for (let t = 0; t <= 1; t += 0.02) {
          const angle = t * Math.PI * 3.5;
          const r = 0.65 + Math.sin(t * Math.PI) * 0.25;
          spiralPts.push(new THREE.Vector3(Math.cos(angle) * r, 0.3 - t * 0.7, 0.5 - t * 1.3));
        }
        const ribbon = new THREE.Mesh(
          new THREE.TubeGeometry(new THREE.CatmullRomCurve3(spiralPts), 48, 0.015, 6, false),
          goldGlowMat,
        );
        root.add(ribbon);

        root.rotation.set(0.12, -0.65, 0.08);

        updateFn = (time: number) => {
          root.position.y = Math.sin(time * 2.4) * 0.035;
          model.rotation.y = -0.65 - mouse.x * 0.45;
          model.rotation.x = 0.12 - mouse.y * 0.35;
          ribbon.rotation.z += 0.015;
          spawnDust(root.position, 1);
        };
      },
      undefined,
      () => {
        const fallback = buildLaminarKoi();
        root.add(fallback.root);
        updateFn = fallback.update;
      },
    );

    return { root, update: (t) => updateFn(t) };
  }

  function buildFusionAurelia(): { root: THREE.Group; update: (t: number) => void } {
    const root = new THREE.Group();
    let updateFn = (time: number) => {
      root.position.y = Math.sin(time * 1.8) * 0.04;
    };

    gltfLoader.load(
      "/models/nihilego_standard.glb",
      (gltf) => {
        const model = gltf.scene;
        fitModel(model, 1.6);
        model.rotation.x = Math.PI * 0.45;
        root.add(model);

        model.traverse((child) => {
          if (child instanceof THREE.Mesh && child.material) {
            child.material.transparent = true;
            child.material.opacity = 0.88;
            child.material.roughness = 0.12;
          }
        });

        const gyroGroup = new THREE.Group();
        gyroGroup.position.set(0, 0.15, 0.05);
        root.add(gyroGroup);

        const ringA = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.018, 12, 36), goldMat);
        gyroGroup.add(ringA);
        const ringB = new THREE.Mesh(new THREE.TorusGeometry(0.26, 0.015, 12, 36), cyanGlowMat);
        ringB.rotation.x = Math.PI / 2;
        gyroGroup.add(ringB);
        const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.14, 0), crimsonGlowMat);
        gyroGroup.add(core);

        const photophores: { mesh: THREE.Mesh; baseAngle: number }[] = [];
        for (let p = 0; p < 8; p++) {
          const angle = (p / 8) * Math.PI * 2;
          const ph = new THREE.Mesh(new THREE.SphereGeometry(0.045, 12, 12), cyanGlowMat);
          ph.position.set(Math.cos(angle) * 0.82, -0.25 + Math.sin(p * 1.5) * 0.15, Math.sin(angle) * 0.82);
          root.add(ph);
          photophores.push({ mesh: ph, baseAngle: angle });
        }

        updateFn = (time: number) => {
          root.position.y = 0.12 + Math.sin(time * 1.8) * 0.04;
          ringA.rotation.z += 0.02;
          ringB.rotation.x += 0.03;
          core.rotation.x += 0.04;
          core.rotation.y += 0.03;

          photophores.forEach((p) => {
            const a = time * 1.5 + p.baseAngle;
            p.mesh.position.set(Math.cos(a) * 0.82, -0.25 + Math.sin(time * 3 + p.baseAngle) * 0.12, Math.sin(a) * 0.82);
          });
          spawnDust(root.position, 1);
        };
      },
      undefined,
      () => {
        const fallback = buildAurelia();
        root.add(fallback.root);
        updateFn = fallback.update;
      },
    );

    return { root, update: (t) => updateFn(t) };
  }

  function buildFusionKitsune(): { root: THREE.Group; update: (t: number) => void } {
    const root = new THREE.Group();
    let updateFn = (time: number) => {
      root.position.y = Math.sin(time * 2.0) * 0.025;
    };

    gltfLoader.load(
      "/models/vulpix_standard.glb",
      (gltf) => {
        const model = gltf.scene;
        fitModel(model, 1.6);
        root.add(model);

        const collar = new THREE.Mesh(new THREE.TorusGeometry(0.24, 0.026, 12, 32), crimsonGlowMat);
        collar.position.set(0, 0.08, 0.28);
        collar.rotation.x = Math.PI / 2.5;
        root.add(collar);

        const bell = new THREE.Mesh(new THREE.SphereGeometry(0.065, 20, 20), goldMat);
        bell.position.set(0, -0.02, 0.45);
        root.add(bell);

        const spiritOrbs: { mesh: THREE.Mesh; baseAngle: number }[] = [];
        for (let k = 0; k < 3; k++) {
          const a = (k / 3) * Math.PI * 2;
          const orb = new THREE.Mesh(new THREE.SphereGeometry(0.05, 16, 16), crimsonGlowMat);
          orb.position.set(Math.cos(a) * 0.85, 0.15 + Math.sin(k * 2) * 0.15, Math.sin(a) * 0.85);
          root.add(orb);
          spiritOrbs.push({ mesh: orb, baseAngle: a });
        }

        root.rotation.y = -0.35;

        updateFn = (time: number) => {
          root.position.y = Math.sin(time * 2.0) * 0.025;
          model.rotation.y = -0.35 - mouse.x * 0.45;
          model.rotation.x = -mouse.y * 0.25;
          spiritOrbs.forEach((orb) => {
            const a = time * 1.6 + orb.baseAngle;
            orb.mesh.position.set(Math.cos(a) * 0.85, 0.15 + Math.sin(time * 2.8 + orb.baseAngle) * 0.12, Math.sin(a) * 0.85);
          });
          spawnDust(root.position, 1);
        };
      },
      undefined,
      () => {
        const fallback = buildKitsune();
        root.add(fallback.root);
        updateFn = fallback.update;
      },
    );

    return { root, update: (t) => updateFn(t) };
  }

  function buildFusionPapillon(): { root: THREE.Group; update: (t: number) => void } {
    const root = new THREE.Group();
    let updateFn = (time: number) => {
      root.position.y = Math.sin(time * 2.8) * 0.04;
    };

    gltfLoader.load(
      "/models/butterfree_standard.glb",
      (gltf) => {
        const model = gltf.scene;
        fitModel(model, 1.5);
        root.add(model);

        const gear = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.02, 16), brassMat);
        gear.rotation.x = Math.PI / 2;
        gear.position.set(0, -0.05, 0.25);
        root.add(gear);

        const coreRuby = new THREE.Mesh(new THREE.OctahedronGeometry(0.045, 0), rubyMat);
        coreRuby.position.set(0, -0.05, 0.28);
        root.add(coreRuby);

        const dialRing = new THREE.Mesh(new THREE.RingGeometry(0.75, 0.85, 48), goldGlowMat);
        dialRing.position.set(0, 0, -0.15);
        root.add(dialRing);

        root.rotation.y = -0.25;

        updateFn = (time: number) => {
          root.position.y = Math.sin(time * 2.8) * 0.045;
          gear.rotation.z += 0.03;
          coreRuby.rotation.y += 0.04;
          dialRing.rotation.z -= 0.01;
          model.rotation.y = -0.25 - mouse.x * 0.45;
          model.rotation.x = -mouse.y * 0.25;
          spawnDust(root.position, 1);
        };
      },
      undefined,
      () => {
        const fallback = buildChronoPapillon();
        root.add(fallback.root);
        updateFn = fallback.update;
      },
    );

    return { root, update: (t) => updateFn(t) };
  }

  // --- Switch Active Spirit ---
  function mountSpirit(id: SpiritId) {
    currentSpiritId = id;
    if (creatureRoot) {
      scene.remove(creatureRoot);
      creatureRoot.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        }
      });
      creatureRoot = null;
      updateCreature = null;
    }

    let built: { root: THREE.Group; update: (t: number, d?: number) => void };
    switch (id) {
      case "chrono-papillon":
        built = buildFusionPapillon();
        break;
      case "aurelia":
        built = buildFusionAurelia();
        break;
      case "owl":
        built = buildFusionOwl();
        break;
      case "axolotl":
        built = buildFusionAxolotl();
        break;
      case "koi":
        built = buildFusionKoi();
        break;
      case "kitsune":
      default:
        built = buildFusionKitsune();
        break;
    }

    creatureRoot = built.root;
    updateCreature = built.update;
    scene.add(creatureRoot);

    const profile = SPIRIT_PROFILES[id];
    if (profile) {
      coreLight.color.set(profile.signatureColors.primary);
      rimLight.color.set(profile.signatureColors.secondary);
      particleMat.color.set(profile.signatureColors.primary);
    }
  }

  mountSpirit(currentSpiritId);

  // --- Pointer & Drag Events ---
  const handlePointerMove = (e: MouseEvent | TouchEvent) => {
    const clientX = "touches" in e ? e.touches[0]!.clientX : e.clientX;
    const clientY = "touches" in e ? e.touches[0]!.clientY : e.clientY;
    const rect = canvas.getBoundingClientRect();

    mouse.targetX = ((clientX - rect.left) / rect.width) * 2 - 1;
    mouse.targetY = -(((clientY - rect.top) / rect.height) * 2 - 1);

    if (isPointerDown && mode === "showcase") {
      const deltaX = clientX - prevPointer.x;
      const deltaY = clientY - prevPointer.y;
      orbitRotation.y += deltaX * 0.008;
      orbitRotation.x += deltaY * 0.008;
      prevPointer = { x: clientX, y: clientY };
    }
  };

  const handlePointerDown = (e: MouseEvent | TouchEvent) => {
    isPointerDown = true;
    const clientX = "touches" in e ? e.touches[0]!.clientX : e.clientX;
    const clientY = "touches" in e ? e.touches[0]!.clientY : e.clientY;
    prevPointer = { x: clientX, y: clientY };
  };

  const handlePointerUp = () => {
    isPointerDown = false;
  };

  if (interactive) {
    canvas.addEventListener("mousemove", handlePointerMove);
    canvas.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("mouseup", handlePointerUp);
    canvas.addEventListener("touchmove", handlePointerMove, { passive: true });
    canvas.addEventListener("touchstart", handlePointerDown, { passive: true });
    window.addEventListener("touchend", handlePointerUp);
  }

  // --- Animation Loop ---
  let animId = 0;
  const clock = new THREE.Clock();

  function animate() {
    animId = requestAnimationFrame(animate);

    const delta = clock.getDelta();
    const time = clock.getElapsedTime();

    if (burstActive) {
      burstTimer -= delta;
      if (burstTimer <= 0) burstActive = false;
    }

    mouse.x += (mouse.targetX - mouse.x) * 0.08;
    mouse.y += (mouse.targetY - mouse.y) * 0.08;

    if (updateCreature) {
      updateCreature(time, delta);
    }

    if (creatureRoot) {
      if (mode === "showcase") {
        const hoverX = Math.sin(time * 1.5) * 0.15;
        const hoverY = Math.cos(time * 2.1) * 0.12;

        creatureRoot.position.x = mouse.x * 0.4 + hoverX;
        creatureRoot.position.y = mouse.y * 0.3 + hoverY;
        creatureRoot.position.z = 0;

        const basePitch = currentSpiritId === "chrono-papillon" ? 0.42 : 0;
        creatureRoot.rotation.y = orbitRotation.y - mouse.x * 0.4;
        creatureRoot.rotation.x = basePitch + orbitRotation.x - mouse.y * 0.3;
        creatureRoot.rotation.z = (mouse.targetX - mouse.x) * -0.8;
      } else if (mode === "perch") {
        const hoverY = Math.sin(time * 2.0) * 0.08;
        const basePitch = currentSpiritId === "chrono-papillon" ? 0.42 : 0;
        creatureRoot.position.set(0, hoverY, 0);
        creatureRoot.rotation.y = -mouse.x * 0.5;
        creatureRoot.rotation.x = basePitch - mouse.y * 0.3;
      } else if (mode === "roam") {
        creatureRoot.position.x += (roamTarget.x - creatureRoot.position.x) * 0.05;
        creatureRoot.position.y += (roamTarget.y - creatureRoot.position.y) * 0.05;
        creatureRoot.rotation.y = -mouse.x * 0.7;
      }
      coreLight.position.copy(creatureRoot.position);
    }

    // Update Particles
    const positions = particleGeo.attributes.position!.array as Float32Array;
    for (let p = 0; p < particleCount; p++) {
      if (positions[p * 3 + 1]! > -50) {
        positions[p * 3] += particleVelocity[p]!.x;
        positions[p * 3 + 1] += particleVelocity[p]!.y;
        positions[p * 3 + 2] += particleVelocity[p]!.z;
        particleVelocity[p]!.y -= 0.0004;
      }
    }
    particleGeo.attributes.position!.needsUpdate = true;

    if (renderer) {
      renderer.render(scene, camera);
    }
  }

  animate();

  const handleResize = () => {
    if (!renderer) return;
    const w = canvas.clientWidth || 300;
    const h = canvas.clientHeight || 300;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  };

  return {
    setSpirit: (id: SpiritId) => {
      currentSpiritId = id;
      mountSpirit(id);
    },
    setRoamTarget: (x: number, y: number) => {
      roamTarget = { x, y };
    },
    triggerBurst: () => {
      burstActive = true;
      burstTimer = 2.0;
    },
    feedSnack: () => {
      coreLight.intensity = 8.0;
      setTimeout(() => {
        coreLight.intensity = 3.5;
      }, 700);
    },
    pat: () => {
      if (creatureRoot) {
        creatureRoot.scale.set(1.15, 0.85, 1.15);
        setTimeout(() => {
          if (creatureRoot) creatureRoot.scale.set(1, 1, 1);
        }, 220);
      }
    },
    resize: handleResize,
    destroy: () => {
      cancelAnimationFrame(animId);
      if (interactive) {
        canvas.removeEventListener("mousemove", handlePointerMove);
        canvas.removeEventListener("mousedown", handlePointerDown);
        window.removeEventListener("mouseup", handlePointerUp);
        canvas.removeEventListener("touchmove", handlePointerMove);
        canvas.removeEventListener("touchstart", handlePointerDown);
        window.removeEventListener("touchend", handlePointerUp);
      }
      if (creatureRoot) {
        scene.remove(creatureRoot);
      }
      particleGeo.dispose();
      particleMat.dispose();
      if (renderer) {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    },
  };
}
