import { SPIRIT_PROFILES } from "./catalog";
import {
  clamp,
  sampleSmoothSpline,
  solveTwoBoneIK,
  type SpiritActor,
  type SpiritParticle,
  type SpiritRipple,
  type StarlightSnack,
  type Vec2,
  type VerletNode,
} from "./kinematics";
import type { SpiritThemePalette } from "./types";

export function readSpiritThemePalette(): SpiritThemePalette {
  if (typeof document === "undefined") {
    return {
      isLight: true,
      accent: "#1e52c8",
      accentSecondary: "#0f3996",
      foreground: "#112032",
      surface: "#ffffff",
      muted: "#55677d",
      themeId: "boundary",
    };
  }

  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const themeId = root.dataset.theme || "boundary";
  const bg = (styles.getPropertyValue("--background").trim() || "#f6f8fb").toLowerCase();
  const accent = styles.getPropertyValue("--accent").trim() || "#1e52c8";
  const accentSecondary =
    styles.getPropertyValue("--accent-secondary").trim() || accent;
  const foreground = styles.getPropertyValue("--foreground").trim() || "#112032";
  const surface = styles.getPropertyValue("--surface").trim() || "#ffffff";
  const muted = styles.getPropertyValue("--muted").trim() || "#55677d";

  let isLight = !["yoruichi", "kenpachi", "kamisumi", "dark"].includes(themeId);
  if (bg.startsWith("#")) {
    const raw = bg.slice(1);
    const hex =
      raw.length === 3
        ? raw
            .split("")
            .map((c) => c + c)
            .join("")
        : raw;
    if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        isLight = r * 0.299 + g * 0.587 + b * 0.114 > 125;
      }
    }
  }

  return {
    isLight,
    accent,
    accentSecondary,
    foreground,
    surface,
    muted,
    themeId,
  };
}

interface CreatureInk {
  bodyCore: string;
  bodyEdge: string;
  belly: string;
  primary: string;
  secondary: string;
  eyeIris: string;
  outline: string;
}

function resolveCreatureInk(
  actor: SpiritActor,
  theme: SpiritThemePalette,
): CreatureInk {
  const sig = SPIRIT_PROFILES[actor.id].signatureColors;
  // Blend species signature with special role themes when active
  const useRoleOverride = !["boundary", "kami", "kamisha"].includes(theme.themeId);
  const primary = useRoleOverride ? theme.accent : sig.primary;
  const secondary = sig.secondary;

  if (theme.isLight) {
    return {
      bodyCore: "#17253b",
      bodyEdge: "#243b5c",
      belly: "#f8fafc",
      primary,
      secondary,
      eyeIris: sig.eye,
      outline: primary,
    };
  }
  return {
    bodyCore: "#e8eef8",
    bodyEdge: "#cbd8ec",
    belly: "#1e293b",
    primary,
    secondary,
    eyeIris: sig.eye,
    outline: primary,
  };
}

function tracePoints(ctx: CanvasRenderingContext2D, pts: Vec2[], closed = false): void {
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i]!.x, pts[i]!.y);
  }
  if (closed) ctx.closePath();
}

function drawTaperedRibbon(
  ctx: CanvasRenderingContext2D,
  nodes: VerletNode[],
  radii: number[],
  fillStyle: string | CanvasGradient,
  strokeStyle?: string,
  lineWidth = 1,
): void {
  if (nodes.length < 3) return;
  const left: Vec2[] = [];
  const right: Vec2[] = [];

  for (let i = 0; i < nodes.length; i++) {
    const curr = nodes[i]!;
    const prev = nodes[Math.max(0, i - 1)]!;
    const next = nodes[Math.min(nodes.length - 1, i + 1)]!;
    const ang = Math.atan2(next.y - prev.y, next.x - prev.x);
    const r = radii[Math.min(i, radii.length - 1)] ?? 1;
    left.push({
      x: curr.x + Math.cos(ang - Math.PI * 0.5) * r,
      y: curr.y + Math.sin(ang - Math.PI * 0.5) * r,
    });
    right.push({
      x: curr.x + Math.cos(ang + Math.PI * 0.5) * r,
      y: curr.y + Math.sin(ang + Math.PI * 0.5) * r,
    });
  }

  const tip = nodes[nodes.length - 1]!;
  const prevTip = nodes[nodes.length - 2]!;
  const tipAng = Math.atan2(tip.y - prevTip.y, tip.x - prevTip.x);
  const tipPt = {
    x: tip.x + Math.cos(tipAng) * ((radii[radii.length - 1] ?? 1) * 1.6),
    y: tip.y + Math.sin(tipAng) * ((radii[radii.length - 1] ?? 1) * 1.6),
  };

  const contour: Vec2[] = [...right, tipPt, ...left.reverse()];
  const smooth = sampleSmoothSpline(contour, true, 2);
  tracePoints(ctx, smooth, true);
  ctx.fillStyle = fillStyle;
  ctx.fill();
  if (strokeStyle) {
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function drawSoulEye(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  lookAngle: number,
  irisColor: string,
  state: "open" | "blink" | "happy",
  headAngle: number,
): void {
  ctx.save();
  ctx.translate(x, y);

  if (state === "happy" || state === "blink") {
    ctx.rotate(headAngle);
    ctx.strokeStyle = irisColor;
    ctx.lineWidth = Math.max(1.5, radius * 0.52);
    ctx.lineCap = "round";
    ctx.beginPath();
    if (state === "happy") {
      ctx.arc(0, radius * 0.3, radius * 0.85, -Math.PI * 0.85, -Math.PI * 0.15);
    } else {
      ctx.moveTo(-radius * 0.85, 0);
      ctx.lineTo(radius * 0.85, 0);
    }
    ctx.stroke();
    ctx.restore();
    return;
  }

  // Dark socket rim
  ctx.fillStyle = "#0b1322";
  ctx.beginPath();
  ctx.arc(0, 0, radius * 1.08, 0, Math.PI * 2);
  ctx.fill();

  // Luminous iris
  const lookOffset = radius * 0.24;
  const ix = Math.cos(lookAngle) * lookOffset;
  const iy = Math.sin(lookAngle) * lookOffset;
  ctx.fillStyle = irisColor;
  ctx.beginPath();
  ctx.arc(ix, iy, radius * 0.82, 0, Math.PI * 2);
  ctx.fill();

  // Deep pupil
  ctx.fillStyle = "#090d16";
  ctx.beginPath();
  ctx.arc(ix * 1.15, iy * 1.15, radius * 0.44, 0, Math.PI * 2);
  ctx.fill();

  // Dual starlight specular catchlights (Ghibli life!)
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.arc(-radius * 0.28, -radius * 0.3, radius * 0.3, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(radius * 0.26, radius * 0.26, radius * 0.14, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

function getEyeState(actor: SpiritActor): "open" | "blink" | "happy" {
  if (actor.purrLevel > 0.35 || actor.trickTimer > 0.1) return "happy";
  if (actor.blinkTimer < 0 && actor.blinkTimer > -0.15) return "blink";
  return "open";
}

function drawAmbientHalo(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  color: string,
  alpha = 0.2,
): void {
  ctx.save();
  ctx.globalAlpha = alpha;
  const grad = ctx.createRadialGradient(x, y, radius * 0.08, x, y, radius);
  grad.addColorStop(0, color);
  grad.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

// ============================================================================
// 1. 玄墨三尾狐 (Calligraphy Kitsune)
// ============================================================================
function drawKitsune(
  ctx: CanvasRenderingContext2D,
  actor: SpiritActor,
  ink: CreatureInk,
  lookTarget: Vec2 | null,
  time: number,
): void {
  const s = actor.scale;
  const eyeState = getEyeState(actor);
  drawAmbientHalo(ctx, actor.x, actor.y, 44 * s, ink.primary, 0.18 + actor.purrLevel * 0.08);

  // 1. Three Lush Calligraphy Brush Spirit Tails
  const tailProfile = [3.2, 5.8, 8.2, 9.4, 9.0, 7.8, 6.2, 4.5, 3.0, 1.8, 0.9].map(
    (r) => r * s,
  );
  actor.ribbons.forEach((ribbon, idx) => {
    if (ribbon.length < 3) return;
    const tip = ribbon[ribbon.length - 1]!;
    const root = ribbon[0]!;
    const grad = ctx.createLinearGradient(root.x, root.y, tip.x, tip.y);
    grad.addColorStop(0, ink.bodyCore);
    grad.addColorStop(0.62, ink.bodyEdge);
    grad.addColorStop(1, idx === 1 ? ink.primary : ink.secondary);

    // Outer translucent flame-mist aura
    ctx.save();
    ctx.globalAlpha = 0.24;
    drawTaperedRibbon(
      ctx,
      ribbon,
      tailProfile.map((r) => r * 1.32),
      ink.primary,
    );
    ctx.restore();

    // Core brush-stroke tail
    drawTaperedRibbon(ctx, ribbon, tailProfile, grad, ink.primary, 1.15 * s);

    // Glowing starlight ember at tail tip
    ctx.save();
    ctx.fillStyle = idx === 1 ? ink.secondary : ink.primary;
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    ctx.arc(tip.x, tip.y, (2.2 + Math.sin(time * 5 + idx) * 0.5) * s, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  });

  // 2. Sculpted Spirit Fox Body along short curved spine
  const bodyRadii = [11.5, 10.5, 11.2, 9.6, 6.8].map((r) => r * s);
  const bodyNodes: VerletNode[] = actor.spine.slice(0, 5).map((j) => ({
    x: j.x,
    y: j.y,
    ox: j.x,
    oy: j.y,
  }));
  const bodyGrad = ctx.createLinearGradient(
    actor.x + 14 * s,
    actor.y - 14 * s,
    actor.x - 28 * s,
    actor.y + 14 * s,
  );
  bodyGrad.addColorStop(0, ink.bodyCore);
  bodyGrad.addColorStop(1, ink.bodyEdge);
  drawTaperedRibbon(ctx, bodyNodes, bodyRadii, bodyGrad, ink.primary, 1.35 * s);

  // Dainty tucked bounding paws
  const speed = Math.hypot(actor.vx, actor.vy);
  const stride = Math.sin(time * 10) * clamp(speed / (140 * s), 0.1, 1) * 3.5 * s;
  [-1, 1].forEach((side) => {
    const sh = actor.spine[1]!;
    const px =
      sh.x +
      Math.cos(sh.angle + side * Math.PI * 0.5) * (9.2 * s) +
      Math.cos(sh.angle) * (side * stride);
    const py =
      sh.y +
      Math.sin(sh.angle + side * Math.PI * 0.5) * (9.2 * s) +
      Math.sin(sh.angle) * (side * stride);
    ctx.fillStyle = ink.primary;
    ctx.beginPath();
    ctx.arc(px, py, 2.7 * s, 0, Math.PI * 2);
    ctx.fill();
  });

  // 3. Sculpted Fox Head + Chest Fluff Ruff + Articulated Pointed Ears
  ctx.save();
  ctx.translate(actor.x, actor.y);
  ctx.rotate(actor.heading + actor.headTilt * 0.45);

  // Fluffy chest ruff crescent
  ctx.fillStyle = ink.belly;
  ctx.globalAlpha = 0.9;
  ctx.beginPath();
  ctx.ellipse(-4 * s, 0, 7.5 * s, 9.5 * s, 0, Math.PI * 0.55, Math.PI * 1.45);
  ctx.fill();
  ctx.globalAlpha = 1;

  // Articulated Fox Ears (back-to-front)
  for (const idx of [0, 1] as const) {
    const side = idx === 0 ? -1 : 1;
    const earAng = actor.earAngles[idx];
    ctx.save();
    ctx.translate(-3 * s, side * 8.2 * s);
    ctx.rotate(side * 1.18 + earAng * 0.35);

    // Outer ear
    ctx.fillStyle = ink.bodyCore;
    ctx.strokeStyle = ink.primary;
    ctx.lineWidth = 1.25 * s;
    ctx.beginPath();
    ctx.moveTo(0, -4.4 * s);
    ctx.quadraticCurveTo(11 * s, -2.5 * s, 16.5 * s, 0);
    ctx.quadraticCurveTo(11 * s, 2.5 * s, 0, 4.4 * s);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Inner glowing ear
    ctx.fillStyle = ink.primary;
    ctx.globalAlpha = 0.72;
    ctx.beginPath();
    ctx.moveTo(2.2 * s, -2.2 * s);
    ctx.lineTo(12.2 * s, 0);
    ctx.lineTo(2.2 * s, 2.2 * s);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // Sculpted Fox Cheek & Pointed Muzzle Contour
  ctx.fillStyle = ink.bodyCore;
  ctx.strokeStyle = ink.primary;
  ctx.lineWidth = 1.4 * s;
  ctx.beginPath();
  ctx.moveTo(15.5 * s, 0); // Snout tip
  ctx.quadraticCurveTo(8 * s, 9.5 * s, -1 * s, 11.8 * s); // Right cheek fluff
  ctx.quadraticCurveTo(-11 * s, 10.5 * s, -12 * s, 0); // Back skull
  ctx.quadraticCurveTo(-11 * s, -10.5 * s, -1 * s, -11.8 * s); // Left cheek fluff
  ctx.quadraticCurveTo(8 * s, -9.5 * s, 15.5 * s, 0);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Forehead Diamond Spirit Sigil
  ctx.fillStyle = ink.secondary;
  ctx.beginPath();
  ctx.moveTo(1.5 * s, 0);
  ctx.lineTo(-2 * s, 2.2 * s);
  ctx.lineTo(-5.5 * s, 0);
  ctx.lineTo(-2 * s, -2.2 * s);
  ctx.closePath();
  ctx.fill();

  // Tiny nose gem
  ctx.fillStyle = ink.primary;
  ctx.beginPath();
  ctx.arc(14.6 * s, 0, 1.7 * s, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();

  // Soulful Fox Eyes in world coordinates for accurate cursor tracking
  const headRot = actor.heading + actor.headTilt * 0.45;
  [-1, 1].forEach((side) => {
    const ex =
      actor.x +
      Math.cos(headRot) * (4.2 * s) +
      Math.cos(headRot + side * Math.PI * 0.5) * (5.6 * s);
    const ey =
      actor.y +
      Math.sin(headRot) * (4.2 * s) +
      Math.sin(headRot + side * Math.PI * 0.5) * (5.6 * s);
    const lookAng = lookTarget
      ? Math.atan2(lookTarget.y - ey, lookTarget.x - ex)
      : headRot;
    drawSoulEye(ctx, ex, ey, 3.2 * s, lookAng, ink.eyeIris, eyeState, headRot);
  });
}

// ============================================================================
// 2. 浮光星核水母 (Nebula Aurelia)
// ============================================================================
function drawAurelia(
  ctx: CanvasRenderingContext2D,
  actor: SpiritActor,
  ink: CreatureInk,
  lookTarget: Vec2 | null,
  time: number,
): void {
  const s = actor.scale;
  const eyeState = getEyeState(actor);
  const contract = Math.sin(actor.jetPhase); // -1 (wide) .. +1 (contracted jet)
  const bellW = (21.5 - contract * 3.2) * s;
  const bellH = (16.5 + contract * 2.8) * s;

  drawAmbientHalo(ctx, actor.x, actor.y, 50 * s, ink.primary, 0.22 + actor.pulseWave * 0.14);

  // 1. 8 Verlet Silk Tentacles + Traveling Synaptic Pulse Dots
  actor.ribbons.forEach((ribbon, idx) => {
    if (ribbon.length < 3) return;
    const isOralArm = idx === 2 || idx === 3 || idx === 4 || idx === 5;
    const profile = ribbon.map(
      (_, i) =>
        Math.max(0.5, (isOralArm ? 2.6 : 1.7) * (1 - i / ribbon.length)) * s,
    );
    const root = ribbon[0]!;
    const tip = ribbon[ribbon.length - 1]!;
    const grad = ctx.createLinearGradient(root.x, root.y, tip.x, tip.y);
    grad.addColorStop(0, ink.primary);
    grad.addColorStop(0.6, ink.secondary);
    grad.addColorStop(1, "rgba(0,0,0,0)");

    ctx.save();
    ctx.globalAlpha = isOralArm ? 0.58 : 0.42;
    drawTaperedRibbon(ctx, ribbon, profile, grad);

    // Synaptic light pulse traveling along tentacle
    const pulseIdx = Math.floor(((time * 4.5 + idx * 0.7) % 1) * ribbon.length);
    const pNode = ribbon[clamp(pulseIdx, 1, ribbon.length - 1)];
    if (pNode) {
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = ink.secondary;
      ctx.beginPath();
      ctx.arc(pNode.x, pNode.y, (1.6 + actor.pulseWave * 1.4) * s, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  });

  // 2. Translucent Dual-Layer Harmonic Bell Dome
  ctx.save();
  ctx.translate(actor.x, actor.y);
  ctx.rotate(actor.heading + Math.PI * 0.5);

  // Inner Mesoglea Glow Core
  const domeGrad = ctx.createRadialGradient(0, -3 * s, 2 * s, 0, 0, bellW * 1.1);
  domeGrad.addColorStop(0, ink.secondary);
  domeGrad.addColorStop(0.52, ink.primary);
  domeGrad.addColorStop(1, ink.bodyCore);

  ctx.globalAlpha = 0.86;
  ctx.fillStyle = domeGrad;
  ctx.strokeStyle = ink.primary;
  ctx.lineWidth = 1.5 * s;
  ctx.beginPath();
  ctx.moveTo(-bellW, 6 * s);
  ctx.bezierCurveTo(-bellW * 1.04, -bellH * 1.05, bellW * 1.04, -bellH * 1.05, bellW, 6 * s);
  // Scalloped bell skirt (4 harmonic lobes)
  const lobeW = (bellW * 2) / 4;
  for (let l = 0; l < 4; l++) {
    const xStart = bellW - l * lobeW;
    const xEnd = xStart - lobeW;
    const xMid = (xStart + xEnd) * 0.5;
    const waveY = (9.2 + Math.sin(time * 5 + l) * 1.6) * s;
    ctx.quadraticCurveTo(xMid, waveY, xEnd, 6 * s);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Delicate Radial Bell Veins
  ctx.globalAlpha = 0.32;
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 0.9 * s;
  [-0.58, -0.22, 0.22, 0.58].forEach((u) => {
    ctx.beginPath();
    ctx.moveTo(0, -bellH * 0.72);
    ctx.quadraticCurveTo(bellW * u * 0.9, -bellH * 0.2, bellW * u, 6.5 * s);
    ctx.stroke();
  });

  // Orbiting Multi-Head Attention Star Core inside the Dome
  ctx.globalAlpha = 0.95;
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 0.85 * s;
  for (const tilt of [-0.42, 0.42]) {
    ctx.save();
    ctx.translate(0, -2.5 * s);
    ctx.rotate(tilt + time * 0.8);
    ctx.beginPath();
    ctx.ellipse(0, 0, 8.5 * s, 3.2 * s, 0, 0, Math.PI * 2);
    ctx.stroke();
    const orbAng = time * 3.4 + tilt * 3;
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(Math.cos(orbAng) * 8.5 * s, Math.sin(orbAng) * 3.2 * s, 1.6 * s, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Central Star Nucleus
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.arc(0, -2.5 * s, (3.1 + Math.sin(time * 6) * 0.5) * s, 0, Math.PI * 2);
  ctx.fill();

  // Glossy Glass Highlight Crescent on Upper Left Dome
  ctx.globalAlpha = 0.42;
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.ellipse(-bellW * 0.42, -bellH * 0.44, bellW * 0.26, bellH * 0.13, -0.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();

  // Luminous Spirit Eyes peering gently from lower bell rim
  const upAng = actor.heading + Math.PI * 0.5;
  [-1, 1].forEach((side) => {
    const localX = side * 7.2 * s;
    const localY = 2.8 * s;
    const ex = actor.x + localX * Math.cos(upAng) - localY * Math.sin(upAng);
    const ey = actor.y + localX * Math.sin(upAng) + localY * Math.cos(upAng);
    const lookAng = lookTarget
      ? Math.atan2(lookTarget.y - ey, lookTarget.x - ex)
      : actor.heading;
    drawSoulEye(ctx, ex, ey, 2.9 * s, lookAng, ink.eyeIris, eyeState, upAng);
  });
}

// ============================================================================
// 3. 星冕共识灵鸮 (Quorum Astral Owl)
// ============================================================================
function drawQuorumOwl(
  ctx: CanvasRenderingContext2D,
  actor: SpiritActor,
  ink: CreatureInk,
  lookTarget: Vec2 | null,
  time: number,
): void {
  const s = actor.scale;
  const eyeState = getEyeState(actor);
  const speed = Math.hypot(actor.vx, actor.vy);
  const flyBlend = clamp((speed - 14 * s) / (85 * s), 0, 1);
  const flap = Math.sin(actor.wingPhase);
  const bobY = Math.sin(time * 2.8) * 2.2 * s;

  drawAmbientHalo(ctx, actor.x, actor.y + bobY, 44 * s, ink.primary, 0.19);

  ctx.save();
  ctx.translate(actor.x, actor.y + bobY);
  const bankTilt = clamp(actor.vx * 0.0018, -0.24, 0.24);
  ctx.rotate(bankTilt);

  // Helper to compute 3 Quorum Halo star positions around crown
  const haloStars = [0, 1, 2].map((i) => {
    const a = actor.haloPhase + (i * Math.PI * 2) / 3;
    return {
      x: Math.cos(a) * 16.5 * s,
      y: -21.5 * s + Math.sin(a) * 4.2 * s,
      z: Math.sin(a),
    };
  });

  // Back Quorum stars (z < 0)
  haloStars
    .filter((st) => st.z < 0)
    .forEach((st) => {
      ctx.fillStyle = ink.secondary;
      ctx.globalAlpha = 0.65;
      ctx.beginPath();
      ctx.arc(st.x, st.y, 2.1 * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    });

  // Tail Feathers
  ctx.fillStyle = ink.bodyEdge;
  ctx.strokeStyle = ink.primary;
  ctx.lineWidth = 1.1 * s;
  ctx.beginPath();
  ctx.moveTo(-6 * s, 14 * s);
  ctx.lineTo(0, 22.5 * s);
  ctx.lineTo(6 * s, 14 * s);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Articulated Feathered Wings (spread & flap when flying, fold neatly when perching)
  [-1, 1].forEach((side) => {
    ctx.save();
    ctx.translate(side * 10.5 * s, -1 * s);
    const spreadAngle =
      side * (0.18 + flyBlend * (0.78 + flap * 0.46));
    ctx.rotate(spreadAngle);

    const wingLen = (15.5 + flyBlend * 9.5) * s;
    const wingW = (7.2 + flyBlend * 2.5) * s;
    ctx.fillStyle = ink.bodyCore;
    ctx.strokeStyle = ink.primary;
    ctx.lineWidth = 1.3 * s;
    ctx.beginPath();
    ctx.moveTo(0, -4 * s);
    ctx.quadraticCurveTo(side * wingW * 1.25, wingLen * 0.35, side * wingW * 0.55, wingLen);
    ctx.quadraticCurveTo(0, wingLen * 0.78, -side * 2 * s, 7 * s);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Primary feather accent lines
    ctx.strokeStyle = ink.secondary;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 0.9 * s;
    ctx.beginPath();
    ctx.moveTo(side * 2 * s, 2 * s);
    ctx.lineTo(side * wingW * 0.5, wingLen * 0.78);
    ctx.stroke();
    ctx.restore();
  });

  // Plump Owl Torso
  ctx.fillStyle = ink.bodyCore;
  ctx.strokeStyle = ink.primary;
  ctx.lineWidth = 1.45 * s;
  ctx.beginPath();
  ctx.ellipse(0, 3.5 * s, 13.5 * s, 15.2 * s, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Soft Belly Patch + Scalloped Plumage Marks
  ctx.fillStyle = ink.belly;
  ctx.globalAlpha = 0.92;
  ctx.beginPath();
  ctx.ellipse(0, 6.5 * s, 8.8 * s, 9.6 * s, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 0.55;
  ctx.strokeStyle = ink.primary;
  ctx.lineWidth = 1.0 * s;
  for (const row of [
    { y: 4 * s, xs: [-3.6, 0, 3.6] },
    { y: 8.2 * s, xs: [-2.2, 2.2] },
  ]) {
    row.xs.forEach((ox) => {
      ctx.beginPath();
      ctx.arc(ox * s, row.y, 1.7 * s, 0.15 * Math.PI, 0.85 * Math.PI);
      ctx.stroke();
    });
  }
  ctx.globalAlpha = 1;

  // Tiny Golden Talons
  [-4.2, 4.2].forEach((tx) => {
    ctx.fillStyle = ink.secondary;
    ctx.beginPath();
    ctx.arc(tx * s, 18.2 * s, 2.1 * s, 0, Math.PI * 2);
    ctx.fill();
  });

  // Tilting Owl Head
  ctx.save();
  ctx.translate(0, -8.5 * s);
  ctx.rotate(actor.headTilt * 0.85);

  // Round Owl Head + Ear Plume Horns
  ctx.fillStyle = ink.bodyCore;
  ctx.strokeStyle = ink.primary;
  ctx.lineWidth = 1.4 * s;
  ctx.beginPath();
  ctx.ellipse(0, 0, 13.2 * s, 10.6 * s, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Tufted Ear-Horn Plumes
  [-1, 1].forEach((side) => {
    ctx.fillStyle = ink.primary;
    ctx.beginPath();
    ctx.moveTo(side * 6.5 * s, -7.8 * s);
    ctx.lineTo(side * 13.5 * s, -13.2 * s);
    ctx.lineTo(side * 10.8 * s, -4.5 * s);
    ctx.closePath();
    ctx.fill();
  });

  // Facial Disc Brow Rim
  ctx.strokeStyle = ink.secondary;
  ctx.lineWidth = 1.15 * s;
  ctx.globalAlpha = 0.8;
  ctx.beginPath();
  ctx.moveTo(-9.5 * s, -3.5 * s);
  ctx.quadraticCurveTo(-4.5 * s, -6.5 * s, 0, -2.2 * s);
  ctx.quadraticCurveTo(4.5 * s, -6.5 * s, 9.5 * s, -3.5 * s);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Golden Diamond Beak
  ctx.fillStyle = ink.secondary;
  ctx.beginPath();
  ctx.moveTo(0, -0.5 * s);
  ctx.lineTo(2.1 * s, 2.2 * s);
  ctx.lineTo(0, 4.6 * s);
  ctx.lineTo(-2.1 * s, 2.2 * s);
  ctx.closePath();
  ctx.fill();

  // Oversized Luminous Owl Eyes
  [-5.4, 5.4].forEach((exOffset) => {
    const worldEx = actor.x + exOffset * s;
    const worldEy = actor.y + bobY - 8.5 * s;
    const lookAng = lookTarget
      ? Math.atan2(lookTarget.y - worldEy, lookTarget.x - worldEx) -
        (bankTilt + actor.headTilt * 0.85)
      : 0;
    // Outer golden ring
    ctx.strokeStyle = ink.secondary;
    ctx.lineWidth = 1.1 * s;
    ctx.beginPath();
    ctx.arc(exOffset * s, -0.4 * s, 4.6 * s, 0, Math.PI * 2);
    ctx.stroke();
    drawSoulEye(ctx, exOffset * s, -0.4 * s, 3.8 * s, lookAng, ink.eyeIris, eyeState, 0);
  });

  ctx.restore();

  // Consensus Orbit Dotted Ring + Front Quorum Stars (z >= 0)
  ctx.strokeStyle = ink.secondary;
  ctx.globalAlpha = 0.4;
  ctx.setLineDash([2.5 * s, 2.5 * s]);
  ctx.lineWidth = 1.0 * s;
  ctx.beginPath();
  ctx.ellipse(0, -21.5 * s, 16.5 * s, 4.2 * s, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;

  haloStars
    .filter((st) => st.z >= 0)
    .forEach((st) => {
      ctx.fillStyle = ink.secondary;
      ctx.beginPath();
      ctx.arc(st.x, st.y, 2.7 * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(st.x - 0.6 * s, st.y - 0.6 * s, 0.9 * s, 0, Math.PI * 2);
      ctx.fill();
    });

  ctx.restore();
}

// ============================================================================
// 4. 星渊六羽龙螈 (Aether Axolotl)
// ============================================================================
function drawAxolotl(
  ctx: CanvasRenderingContext2D,
  actor: SpiritActor,
  ink: CreatureInk,
  lookTarget: Vec2 | null,
): void {
  const s = actor.scale;
  const eyeState = getEyeState(actor);
  const radii = [
    11.5, 12.6, 9.2, 11.4, 11.2, 10.4, 9.4, 8.3, 7.2, 5.9, 4.7, 3.6, 2.7, 1.9,
    1.3, 0.8,
  ].map((r) => r * s);

  drawAmbientHalo(ctx, actor.x, actor.y, 46 * s, ink.primary, 0.18);

  // 1. 4 Articulated 2-Bone IK Limbs + 3 Glowing Toes
  actor.legs.forEach((leg) => {
    const joint = actor.spine[leg.jointIndex]!;
    const r = radii[leg.jointIndex] ?? 8 * s;
    const sx = joint.x + Math.cos(joint.angle + leg.side * Math.PI * 0.5) * (r * 0.72);
    const sy = joint.y + Math.sin(joint.angle + leg.side * Math.PI * 0.5) * (r * 0.72);
    const lift = leg.progress < 1 ? Math.sin(leg.progress * Math.PI) * 5.5 * s : 0;
    const fx = leg.footX;
    const fy = leg.footY - lift;
    const { elbowX, elbowY } = solveTwoBoneIK(
      sx,
      sy,
      fx,
      fy,
      13.5 * s,
      13.5 * s,
      (-leg.side as -1 | 1),
    );

    ctx.strokeStyle = ink.bodyCore;
    ctx.lineWidth = 3.2 * s;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(elbowX, elbowY);
    ctx.lineTo(fx, fy);
    ctx.stroke();

    // 3 Tiny Splayed Toes
    const footDir = Math.atan2(fy - elbowY, fx - elbowX);
    [-0.45, 0, 0.45].forEach((spread) => {
      const tx = fx + Math.cos(footDir + spread) * 4.2 * s;
      const ty = fy + Math.sin(footDir + spread) * 4.2 * s;
      ctx.strokeStyle = ink.primary;
      ctx.lineWidth = 1.4 * s;
      ctx.beginPath();
      ctx.moveTo(fx, fy);
      ctx.lineTo(tx, ty);
      ctx.stroke();
    });

    ctx.fillStyle = ink.secondary;
    ctx.beginPath();
    ctx.arc(elbowX, elbowY, 1.8 * s, 0, Math.PI * 2);
    ctx.fill();
  });

  // 2. 6 Feathery External Gill Plumes (with delicate lateral filaments!)
  actor.ribbons.forEach((gill) => {
    if (gill.length < 3) return;
    ctx.strokeStyle = ink.primary;
    ctx.lineWidth = 2.0 * s;
    ctx.lineCap = "round";
    tracePoints(ctx, gill, false);
    ctx.stroke();

    // Feather filaments along gill stalk
    ctx.lineWidth = 1.0 * s;
    ctx.globalAlpha = 0.75;
    for (let i = 1; i < gill.length; i++) {
      const prev = gill[i - 1]!;
      const curr = gill[i]!;
      const ang = Math.atan2(curr.y - prev.y, curr.x - prev.x);
      [-1, 1].forEach((side) => {
        ctx.beginPath();
        ctx.moveTo(curr.x, curr.y);
        ctx.lineTo(
          curr.x + Math.cos(ang + side * 1.1) * 3.4 * s,
          curr.y + Math.sin(ang + side * 1.1) * 3.4 * s,
        );
        ctx.stroke();
      });
    }
    const tip = gill[gill.length - 1]!;
    ctx.globalAlpha = 1;
    ctx.fillStyle = ink.secondary;
    ctx.beginPath();
    ctx.arc(tip.x, tip.y, 1.6 * s, 0, Math.PI * 2);
    ctx.fill();
  });

  // 3. Translucent Tail Fin Membrane
  const tailSlice = actor.spine.slice(5);
  if (tailSlice.length > 3) {
    ctx.save();
    ctx.globalAlpha = 0.28;
    const finNodes: VerletNode[] = tailSlice.map((j) => ({
      x: j.x,
      y: j.y,
      ox: j.x,
      oy: j.y,
    }));
    const finRadii = tailSlice.map((_, i) => (10.5 - i * 0.72) * s);
    drawTaperedRibbon(ctx, finNodes, finRadii, ink.secondary);
    ctx.restore();
  }

  // 4. Smooth Closed Catmull-Rom Spline Body Silhouette
  const bodyNodes: VerletNode[] = actor.spine.map((j) => ({
    x: j.x,
    y: j.y,
    ox: j.x,
    oy: j.y,
  }));
  const tailEnd = actor.spine[actor.spine.length - 1]!;
  const bodyGrad = ctx.createLinearGradient(actor.x, actor.y, tailEnd.x, tailEnd.y);
  bodyGrad.addColorStop(0, ink.bodyCore);
  bodyGrad.addColorStop(0.75, ink.bodyEdge);
  bodyGrad.addColorStop(1, ink.primary);
  drawTaperedRibbon(ctx, bodyNodes, radii, bodyGrad, ink.primary, 1.45 * s);

  // Bioluminescent Dorsal Spine Gems
  for (let i = 2; i < actor.spine.length - 3; i++) {
    const sp = actor.spine[i]!;
    ctx.fillStyle = i % 2 === 0 ? ink.primary : ink.secondary;
    ctx.beginPath();
    ctx.arc(sp.x, sp.y, Math.max(1.1 * s, (radii[i] ?? 2) * 0.21), 0, Math.PI * 2);
    ctx.fill();
  }

  // Expressive Eyes
  const head = actor.spine[0]!;
  [-1, 1].forEach((side) => {
    const ex =
      head.x +
      Math.cos(head.angle) * (4.4 * s) +
      Math.cos(head.angle + side * Math.PI * 0.5) * (6.2 * s);
    const ey =
      head.y +
      Math.sin(head.angle) * (4.4 * s) +
      Math.sin(head.angle + side * Math.PI * 0.5) * (6.2 * s);
    const lookAng = lookTarget
      ? Math.atan2(lookTarget.y - ey, lookTarget.x - ex)
      : head.angle;
    drawSoulEye(ctx, ex, ey, 3.1 * s, lookAng, ink.eyeIris, eyeState, head.angle);
  });
}

// ============================================================================
// 5. 幻海流纱锦鲤 (Laminar Veil Koi)
// ============================================================================
function drawVeilKoi(
  ctx: CanvasRenderingContext2D,
  actor: SpiritActor,
  ink: CreatureInk,
  lookTarget: Vec2 | null,
  time: number,
): void {
  const s = actor.scale;
  const eyeState = getEyeState(actor);
  const koiRadii = [
    9.5, 11.8, 12.6, 12.2, 11.2, 9.8, 8.4, 7.1, 5.8, 4.6, 3.6, 2.8, 2.2, 1.7, 1.3,
  ].map((r) => r * s);

  drawAmbientHalo(ctx, actor.x, actor.y, 48 * s, ink.primary, 0.18);

  // 1. Translucent Butterfly Pectoral & Pelvic Veil Fins
  const sh = actor.spine[2]!;
  const hip = actor.spine[7]!;
  const finFlutter = Math.sin(time * 5.2) * 0.18;

  [-1, 1].forEach((side) => {
    // Large Butterfly Pectoral Fins
    ctx.save();
    ctx.translate(sh.x, sh.y);
    ctx.rotate(sh.angle + side * (1.15 + finFlutter));
    const pGrad = ctx.createLinearGradient(0, 0, 24 * s, 0);
    pGrad.addColorStop(0, ink.primary);
    pGrad.addColorStop(0.65, ink.secondary);
    pGrad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.globalAlpha = 0.48;
    ctx.fillStyle = pGrad;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(16 * s, -side * 11 * s, 25 * s, -side * 3 * s);
    ctx.quadraticCurveTo(18 * s, side * 8 * s, 0, side * 3 * s);
    ctx.closePath();
    ctx.fill();

    // Delicate Fin Rays
    ctx.strokeStyle = ink.primary;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 0.85 * s;
    [-0.25, 0.05, 0.32].forEach((rayAng) => {
      ctx.beginPath();
      ctx.moveTo(2 * s, 0);
      ctx.lineTo(Math.cos(rayAng) * 20 * s, Math.sin(rayAng) * 20 * s);
      ctx.stroke();
    });
    ctx.restore();

    // Smaller Pelvic Fins
    ctx.save();
    ctx.translate(hip.x, hip.y);
    ctx.rotate(hip.angle + side * (1.28 - finFlutter * 0.7));
    ctx.globalAlpha = 0.36;
    ctx.fillStyle = ink.secondary;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(10 * s, -side * 5 * s, 14 * s, 0);
    ctx.quadraticCurveTo(9 * s, side * 4 * s, 0, 0);
    ctx.fill();
    ctx.restore();
  });

  // 2. Forked Gossamer Swallowtail Veil Fin (Ribbons 0 & 1)
  [0, 1].forEach((idx) => {
    const ribbon = actor.ribbons[idx];
    if (!ribbon || ribbon.length < 3) return;
    const veilRadii = [2.6, 5.2, 7.4, 8.2, 7.6, 6.2, 4.4, 2.5, 1.0].map(
      (r) => r * s,
    );
    const root = ribbon[0]!;
    const tip = ribbon[ribbon.length - 1]!;
    const vGrad = ctx.createLinearGradient(root.x, root.y, tip.x, tip.y);
    vGrad.addColorStop(0, ink.primary);
    vGrad.addColorStop(0.55, ink.secondary);
    vGrad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.save();
    ctx.globalAlpha = 0.56;
    drawTaperedRibbon(ctx, ribbon, veilRadii, vGrad, ink.primary, 0.8 * s);
    ctx.restore();
  });

  // 3. Dragon Barbels at Snout (Ribbons 2 & 3)
  [2, 3].forEach((idx) => {
    const barbel = actor.ribbons[idx];
    if (!barbel || barbel.length < 2) return;
    ctx.save();
    ctx.strokeStyle = ink.primary;
    ctx.lineWidth = 1.4 * s;
    ctx.lineCap = "round";
    tracePoints(ctx, barbel, false);
    ctx.stroke();
    ctx.restore();
  });

  // 4. Hydrodynamic Smooth Catmull-Rom Koi Body
  const bodyNodes: VerletNode[] = actor.spine.map((j) => ({
    x: j.x,
    y: j.y,
    ox: j.x,
    oy: j.y,
  }));
  const tailJoint = actor.spine[actor.spine.length - 1]!;
  const koiGrad = ctx.createLinearGradient(
    actor.x,
    actor.y,
    tailJoint.x,
    tailJoint.y,
  );
  koiGrad.addColorStop(0, ink.bodyCore);
  koiGrad.addColorStop(0.65, ink.bodyEdge);
  koiGrad.addColorStop(1, ink.primary);
  drawTaperedRibbon(ctx, bodyNodes, koiRadii, koiGrad, ink.primary, 1.4 * s);

  // Iridescent Koi Dorsal Scale Markings & Flowing Dorsal Ridge Ribbon
  for (let i = 1; i < actor.spine.length - 3; i += 2) {
    const j = actor.spine[i]!;
    ctx.save();
    ctx.translate(j.x, j.y);
    ctx.rotate(j.angle);
    ctx.fillStyle = i % 4 === 1 ? ink.primary : ink.secondary;
    ctx.globalAlpha = 0.82;
    const d = Math.max(1.8 * s, (koiRadii[i] ?? 4) * 0.34);
    ctx.beginPath();
    ctx.moveTo(d, 0);
    ctx.lineTo(0, d * 0.65);
    ctx.lineTo(-d, 0);
    ctx.lineTo(0, -d * 0.65);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // Flowing Dorsal Fin Line
  ctx.save();
  ctx.strokeStyle = ink.secondary;
  ctx.lineWidth = 2.0 * s;
  ctx.lineCap = "round";
  ctx.globalAlpha = 0.88;
  tracePoints(
    ctx,
    actor.spine.slice(2, 10).map((j, idx) => ({
      x: j.x + Math.cos(j.angle + Math.PI * 0.5) * Math.sin(time * 6 - idx * 0.5) * 2.2 * s,
      y: j.y + Math.sin(j.angle + Math.PI * 0.5) * Math.sin(time * 6 - idx * 0.5) * 2.2 * s,
    })),
    false,
  );
  ctx.stroke();
  ctx.restore();

  // Luminous Lateral Koi Eyes
  const head = actor.spine[0]!;
  [-1, 1].forEach((side) => {
    const ex =
      head.x +
      Math.cos(head.angle) * (4.2 * s) +
      Math.cos(head.angle + side * Math.PI * 0.5) * (7.2 * s);
    const ey =
      head.y +
      Math.sin(head.angle) * (4.2 * s) +
      Math.sin(head.angle + side * Math.PI * 0.5) * (7.2 * s);
    const lookAng = lookTarget
      ? Math.atan2(lookTarget.y - ey, lookTarget.x - ex)
      : head.angle;
    drawSoulEye(ctx, ex, ey, 2.8 * s, lookAng, ink.eyeIris, eyeState, head.angle);
  });
}

// ============================================================================
// Engineering X-Ray Overlay (IK / Verlet Blueprint Mode for /pets Stage)
// ============================================================================
export function drawSpiritXRay(
  ctx: CanvasRenderingContext2D,
  actor: SpiritActor,
  color: string,
): void {
  const s = actor.scale;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1;
  ctx.globalAlpha = 0.82;

  // Spine chain
  tracePoints(ctx, actor.spine, false);
  ctx.stroke();
  actor.spine.forEach((j, idx) => {
    ctx.beginPath();
    ctx.arc(j.x, j.y, idx === 0 ? 3.5 : 2.1, 0, Math.PI * 2);
    ctx.fill();
  });

  // Verlet ribbons
  ctx.setLineDash([2, 2]);
  actor.ribbons.forEach((ribbon) => {
    tracePoints(ctx, ribbon, false);
    ctx.stroke();
    ribbon.forEach((n) => {
      ctx.beginPath();
      ctx.arc(n.x, n.y, 1.5, 0, Math.PI * 2);
      ctx.fill();
    });
  });
  ctx.setLineDash([]);

  // IK triangles
  actor.legs.forEach((leg) => {
    const joint = actor.spine[leg.jointIndex]!;
    const { elbowX, elbowY } = solveTwoBoneIK(
      joint.x,
      joint.y,
      leg.footX,
      leg.footY,
      13.5 * s,
      13.5 * s,
      (-leg.side as -1 | 1),
    );
    ctx.beginPath();
    ctx.moveTo(joint.x, joint.y);
    ctx.lineTo(elbowX, elbowY);
    ctx.lineTo(leg.footX, leg.footY);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(leg.footX, leg.footY, 3, 0, Math.PI * 2);
    ctx.stroke();
  });

  // Velocity vector
  ctx.beginPath();
  ctx.moveTo(actor.x, actor.y);
  ctx.lineTo(actor.x + actor.vx * 0.25, actor.y + actor.vy * 0.25);
  ctx.stroke();

  ctx.restore();
}

export function drawSpiritActor(
  ctx: CanvasRenderingContext2D,
  actor: SpiritActor,
  theme: SpiritThemePalette,
  lookTarget: Vec2 | null,
  time: number,
  options: { xray?: boolean } = {},
): void {
  const ink = resolveCreatureInk(actor, theme);
  switch (actor.id) {
    case "chrono-papillon":
      drawQuorumOwl(ctx, actor, ink, lookTarget, time);
      break;
    case "kitsune":
      drawKitsune(ctx, actor, ink, lookTarget, time);
      break;
    case "aurelia":
      drawAurelia(ctx, actor, ink, lookTarget, time);
      break;
    case "owl":
      drawQuorumOwl(ctx, actor, ink, lookTarget, time);
      break;
    case "axolotl":
      drawAxolotl(ctx, actor, ink, lookTarget);
      break;
    case "koi":
      drawVeilKoi(ctx, actor, ink, lookTarget, time);
      break;
  }

  if (options.xray) {
    drawSpiritXRay(ctx, actor, theme.isLight ? "#0284c7" : "#38bdf8");
  }
}

export function drawSpiritEnvironment(
  ctx: CanvasRenderingContext2D,
  snacks: StarlightSnack[],
  particles: SpiritParticle[],
  ripples: SpiritRipple[],
  theme: SpiritThemePalette,
): void {
  // Ripples
  for (const r of ripples) {
    ctx.save();
    ctx.globalAlpha = clamp(r.alpha, 0, 1);
    ctx.strokeStyle = r.color;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.arc(r.x, r.y, r.radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // Starlight Crystal Snacks (4-point astral star gem!)
  for (const sn of snacks) {
    ctx.save();
    ctx.translate(sn.x, sn.y);
    ctx.rotate(sn.rotation);
    const sz = (7.2 + Math.sin(sn.pulse) * 1.3) * sn.scale;
    drawAmbientHalo(ctx, 0, 0, sz * 2.8, theme.accent, 0.34);

    ctx.fillStyle = "#f59e0b";
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const rad = i % 2 === 0 ? sz : sz * 0.42;
      const a = (i * Math.PI) / 4;
      if (i === 0) ctx.moveTo(Math.cos(a) * rad, Math.sin(a) * rad);
      else ctx.lineTo(Math.cos(a) * rad, Math.sin(a) * rad);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // Particles
  for (const p of particles) {
    ctx.save();
    ctx.globalAlpha = clamp(p.life / p.maxLife, 0, 1);
    if (p.kind === "bubble") {
      ctx.strokeStyle = p.color;
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}
