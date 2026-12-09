import type { SpiritId, SpiritRoamMode } from "./types";

export interface Vec2 {
  x: number;
  y: number;
}

export interface VerletNode {
  x: number;
  y: number;
  ox: number;
  oy: number;
}

export interface SpineJoint {
  x: number;
  y: number;
  angle: number;
}

export interface IKLegState {
  jointIndex: number;
  side: -1 | 1;
  footX: number;
  footY: number;
  startX: number;
  startY: number;
  targetX: number;
  targetY: number;
  progress: number;
}

export interface StarlightSnack {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  rotation: number;
  pulse: number;
  scale: number;
}

export interface SpiritParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
  kind: "spark" | "bubble" | "petal" | "heart";
}

export interface SpiritRipple {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  alpha: number;
  color: string;
}

export interface SpiritActor {
  id: SpiritId;
  x: number;
  y: number;
  vx: number;
  vy: number;
  heading: number;
  turnRate: number;
  scale: number;
  spine: SpineJoint[];
  ribbons: VerletNode[][];
  legs: IKLegState[];
  earAngles: [number, number];
  earVels: [number, number];
  headTilt: number;
  blinkTimer: number;
  purrLevel: number;
  pulseWave: number;
  trickTimer: number;
  jetPhase: number;
  wingPhase: number;
  haloPhase: number;
  wanderTarget: Vec2;
  wanderTimer: number;
  isDragging: boolean;
}

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function normalizeAngle(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export function lerpAngle(current: number, target: number, factor: number): number {
  return current + normalizeAngle(target - current) * clamp(factor, 0, 1);
}

export function createVerletRibbon(
  anchorX: number,
  anchorY: number,
  count: number,
  segLen: number,
  dirAngle = Math.PI,
): VerletNode[] {
  const nodes: VerletNode[] = [];
  for (let i = 0; i < count; i++) {
    const px = anchorX + Math.cos(dirAngle) * segLen * i;
    const py = anchorY + Math.sin(dirAngle) * segLen * i;
    nodes.push({ x: px, y: py, ox: px, oy: py });
  }
  return nodes;
}

export function stepVerletRibbon(
  nodes: VerletNode[],
  anchorX: number,
  anchorY: number,
  segLen: number,
  options: {
    damping?: number;
    gravityX?: number;
    gravityY?: number;
    waveAmp?: number;
    waveFreq?: number;
    time?: number;
    baseAngle?: number;
  } = {},
): void {
  if (!nodes.length) return;
  const damping = options.damping ?? 0.88;
  const gx = options.gravityX ?? 0;
  const gy = options.gravityY ?? 0;
  const waveAmp = options.waveAmp ?? 0;
  const waveFreq = options.waveFreq ?? 4;
  const time = options.time ?? 0;
  const baseAngle = options.baseAngle ?? Math.PI;
  const perpX = -Math.sin(baseAngle);
  const perpY = Math.cos(baseAngle);

  nodes[0]!.x = anchorX;
  nodes[0]!.y = anchorY;
  nodes[0]!.ox = anchorX;
  nodes[0]!.oy = anchorY;

  for (let i = 1; i < nodes.length; i++) {
    const n = nodes[i]!;
    const vx = (n.x - n.ox) * damping;
    const vy = (n.y - n.oy) * damping;
    n.ox = n.x;
    n.oy = n.y;
    const flutter =
      waveAmp * Math.sin(time * waveFreq - i * 0.55) * (i / nodes.length);
    n.x += vx + gx + perpX * flutter;
    n.y += vy + gy + perpY * flutter;
  }

  for (let iter = 0; iter < 3; iter++) {
    nodes[0]!.x = anchorX;
    nodes[0]!.y = anchorY;
    for (let i = 1; i < nodes.length; i++) {
      const prev = nodes[i - 1]!;
      const curr = nodes[i]!;
      const dx = curr.x - prev.x;
      const dy = curr.y - prev.y;
      const dist = Math.hypot(dx, dy) || 0.0001;
      const diff = (dist - segLen) / dist;
      if (i === 1) {
        curr.x -= dx * diff;
        curr.y -= dy * diff;
      } else {
        prev.x += dx * diff * 0.25;
        prev.y += dy * diff * 0.25;
        curr.x -= dx * diff * 0.75;
        curr.y -= dy * diff * 0.75;
      }
    }
  }
}

export function solveTwoBoneIK(
  shoulderX: number,
  shoulderY: number,
  footX: number,
  footY: number,
  len1: number,
  len2: number,
  bendSign: -1 | 1,
): { elbowX: number; elbowY: number } {
  const dx = footX - shoulderX;
  const dy = footY - shoulderY;
  const maxReach = Math.max(2, len1 + len2 - 0.4);
  const d = clamp(Math.hypot(dx, dy), 2, maxReach);
  const baseAngle = Math.atan2(dy, dx);
  const cosTheta = clamp(
    (len1 * len1 + d * d - len2 * len2) / (2 * len1 * d),
    -1,
    1,
  );
  const elbowAngle = baseAngle + bendSign * Math.acos(cosTheta);
  return {
    elbowX: shoulderX + Math.cos(elbowAngle) * len1,
    elbowY: shoulderY + Math.sin(elbowAngle) * len1,
  };
}

/**
 * Sample a smooth Catmull-Rom closed or open polyline for organic curved rendering
 */
export function sampleSmoothSpline(
  points: Vec2[],
  closed = false,
  subdivisions = 3,
): Vec2[] {
  if (points.length < 3) return points;
  const out: Vec2[] = [];
  const n = points.length;
  const getPt = (idx: number): Vec2 => {
    if (closed) {
      return points[((idx % n) + n) % n]!;
    }
    return points[clamp(idx, 0, n - 1)]!;
  };

  const limit = closed ? n : n - 1;
  for (let i = 0; i < limit; i++) {
    const p0 = getPt(i - 1);
    const p1 = getPt(i);
    const p2 = getPt(i + 1);
    const p3 = getPt(i + 2);

    for (let s = 0; s < subdivisions; s++) {
      const t = s / subdivisions;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1.x +
          (-p0.x + p2.x) * t +
          (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
          (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
      const y =
        0.5 *
        (2 * p1.y +
          (-p0.y + p2.y) * t +
          (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
          (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
      out.push({ x, y });
    }
  }
  if (!closed) {
    out.push(points[n - 1]!);
  }
  return out;
}

export function createSpiritActor(
  id: SpiritId,
  x: number,
  y: number,
  scale = 1,
): SpiritActor {
  const spineLen = id === "axolotl" ? 16 : id === "koi" ? 15 : 8;
  const segDist = (id === "koi" ? 6.8 : 7.2) * scale;
  const spine: SpineJoint[] = Array.from({ length: spineLen }, (_, i) => ({
    x: x - i * segDist,
    y,
    angle: 0,
  }));

  const ribbons: VerletNode[][] = [];
  if (id === "chrono-papillon") {
    // 2 mechanical antenna filaments
    ribbons.push(createVerletRibbon(x + 12 * scale, y - 6 * scale, 4, 4.0 * scale, -0.6));
    ribbons.push(createVerletRibbon(x + 12 * scale, y + 6 * scale, 4, 4.0 * scale, 0.6));
  } else if (id === "kitsune") {
    // 3 lush calligraphy spirit tails
    for (let t = 0; t < 3; t++) {
      ribbons.push(createVerletRibbon(x - 16 * scale, y, 11, 7.5 * scale, Math.PI + (t - 1) * 0.35));
    }
  } else if (id === "aurelia") {
    // 8 silk tentacles beneath jellyfish dome
    for (let t = 0; t < 8; t++) {
      const count = t % 2 === 0 ? 11 : 9;
      ribbons.push(createVerletRibbon(x, y + 10 * scale, count, 6.2 * scale, Math.PI * 0.5));
    }
  } else if (id === "koi") {
    // 2 forked gossamer veil tail ribbons + 2 dragon barbels
    ribbons.push(createVerletRibbon(x - 70 * scale, y, 9, 6.8 * scale, Math.PI - 0.22));
    ribbons.push(createVerletRibbon(x - 70 * scale, y, 9, 6.8 * scale, Math.PI + 0.22));
    ribbons.push(createVerletRibbon(x + 14 * scale, y - 5 * scale, 5, 4.2 * scale, -2.4));
    ribbons.push(createVerletRibbon(x + 14 * scale, y + 5 * scale, 5, 4.2 * scale, 2.4));
  } else if (id === "axolotl") {
    // 6 external feathery gill plumes
    for (let g = 0; g < 6; g++) {
      ribbons.push(createVerletRibbon(x, y, 4, 4.8 * scale, Math.PI));
    }
  }

  const legs: IKLegState[] =
    id === "axolotl"
      ? [
          { jointIndex: 3, side: -1, footX: x - 18, footY: y - 22, startX: x - 18, startY: y - 22, targetX: x - 18, targetY: y - 22, progress: 1 },
          { jointIndex: 3, side: 1, footX: x - 18, footY: y + 22, startX: x - 18, startY: y + 22, targetX: x - 18, targetY: y + 22, progress: 1 },
          { jointIndex: 8, side: -1, footX: x - 52, footY: y - 20, startX: x - 52, startY: y - 20, targetX: x - 52, targetY: y - 20, progress: 1 },
          { jointIndex: 8, side: 1, footX: x - 52, footY: y + 20, startX: x - 52, startY: y + 20, targetX: x - 52, targetY: y + 20, progress: 1 },
        ]
      : [];

  return {
    id,
    x,
    y,
    vx: 0,
    vy: 0,
    heading: 0,
    turnRate: 0,
    scale,
    spine,
    ribbons,
    legs,
    earAngles: [-0.45, 0.45],
    earVels: [0, 0],
    headTilt: 0,
    blinkTimer: 1.8 + Math.random() * 2.5,
    purrLevel: 0,
    pulseWave: 0,
    trickTimer: 0,
    jetPhase: Math.random() * Math.PI * 2,
    wingPhase: Math.random() * Math.PI * 2,
    haloPhase: Math.random() * Math.PI * 2,
    wanderTarget: { x, y },
    wanderTimer: 0,
    isDragging: false,
  };
}

function pickViewportSafeWaypoint(width: number, height: number): Vec2 {
  const marginBand = Math.max(110, (width - 820) * 0.5);
  const canUseSides = width > 980;
  const roll = Math.random();

  if (canUseSides && roll < 0.72) {
    // Cruise left or right scenic gutter outside reading prose
    const onLeft = Math.random() < 0.46;
    const x = onLeft
      ? 54 + Math.random() * Math.max(40, marginBand - 72)
      : width - 54 - Math.random() * Math.max(40, marginBand - 72);
    const y = 96 + Math.random() * Math.max(120, height - 210);
    return { x, y };
  }

  // Cruise upper or lower open corridor
  const x = 72 + Math.random() * Math.max(120, width - 144);
  const y =
    Math.random() < 0.65
      ? height - 74 - Math.random() * 58
      : 92 + Math.random() * 54;
  return { x, y };
}

export interface StepEnv {
  dt: number;
  time: number;
  width: number;
  height: number;
  habitat: "viewport" | "stage";
  roamMode: SpiritRoamMode;
  pointer: { x: number; y: number; active: boolean; overInteractive: boolean };
  lure?: { x: number; y: number; active: boolean };
  scrollVelocityY?: number;
  snacks: StarlightSnack[];
  particles: SpiritParticle[];
  ripples: SpiritRipple[];
  accentColor: string;
  onEatSnack?: (snack: StarlightSnack, actor: SpiritActor) => void;
}

export function stepSpiritActor(actor: SpiritActor, env: StepEnv): void {
  const dt = clamp(env.dt, 0.001, 0.045);
  const s = actor.scale;
  const scrollWindY = clamp((env.scrollVelocityY ?? 0) * -0.025, -9, 9);

  // Timers
  actor.blinkTimer -= dt;
  if (actor.blinkTimer < -0.15) {
    actor.blinkTimer = 2.5 + Math.random() * 3.4;
  }
  actor.pulseWave = Math.max(0, actor.pulseWave - dt * 1.4);
  actor.trickTimer = Math.max(0, actor.trickTimer - dt);
  actor.haloPhase += dt * 1.9;

  // Check petting proximity
  const distToPtr = Math.hypot(env.pointer.x - actor.x, env.pointer.y - actor.y);
  const isHoveringPet =
    env.pointer.active &&
    !env.pointer.overInteractive &&
    distToPtr < 42 * s &&
    !actor.isDragging;

  if (isHoveringPet) {
    actor.purrLevel = clamp(actor.purrLevel + dt * 2.4, 0, 1.4);
    if (Math.random() < dt * 5.5) {
      env.ripples.push({
        x: actor.x,
        y: actor.y,
        radius: 8 * s,
        maxRadius: 42 * s,
        alpha: 0.45,
        color: env.accentColor,
      });
    }
  } else {
    actor.purrLevel = Math.max(0, actor.purrLevel - dt * 1.5);
  }

  // Determine navigation target
  let targetX = actor.x;
  let targetY = actor.y;
  let maxSpeed = 128 * (0.85 + 0.15 * s);

  if (actor.isDragging && env.pointer.active) {
    const dx = env.pointer.x - actor.x;
    const dy = env.pointer.y - actor.y;
    actor.vx = dx * 14;
    actor.vy = dy * 14;
    actor.x = env.pointer.x;
    actor.y = env.pointer.y;
  } else {
    // 1. Priority: Hunt nearest Starlight Snack
    let nearestSnack: StarlightSnack | null = null;
    let bestSnackDist = Infinity;
    let bestSnackIdx = -1;
    for (let i = 0; i < env.snacks.length; i++) {
      const sn = env.snacks[i]!;
      const d = Math.hypot(sn.x - actor.x, sn.y - actor.y);
      if (d < bestSnackDist) {
        bestSnackDist = d;
        nearestSnack = sn;
        bestSnackIdx = i;
      }
    }

    if (nearestSnack) {
      targetX = nearestSnack.x;
      targetY = nearestSnack.y;
      maxSpeed = 235 * (0.85 + 0.15 * s);
      if (bestSnackDist < 22 * s && bestSnackIdx >= 0) {
        const eaten = env.snacks.splice(bestSnackIdx, 1)[0]!;
        actor.pulseWave = 1;
        actor.trickTimer = 0.85;
        actor.purrLevel = 1.2;
        for (let k = 0; k < 16; k++) {
          const ang = (Math.PI * 2 * k) / 16 + Math.random() * 0.35;
          const spd = (45 + Math.random() * 95) * s;
          env.particles.push({
            x: eaten.x,
            y: eaten.y,
            vx: Math.cos(ang) * spd,
            vy: Math.sin(ang) * spd,
            life: 0.85,
            maxLife: 0.85,
            size: (2.2 + Math.random() * 2.2) * s,
            color: env.accentColor,
            kind: "spark",
          });
        }
        env.ripples.push({
          x: eaten.x,
          y: eaten.y,
          radius: 5 * s,
          maxRadius: 46 * s,
          alpha: 0.72,
          color: env.accentColor,
        });
        env.onEatSnack?.(eaten, actor);
      }
    } else if (env.lure?.active) {
      // 2. Chase / orbit interactive Spirit Lure on showcase stage
      const angToLure = Math.atan2(env.lure.y - actor.y, env.lure.x - actor.x);
      const dLure = Math.hypot(env.lure.x - actor.x, env.lure.y - actor.y);
      if (dLure > 46 * s) {
        targetX = env.lure.x;
        targetY = env.lure.y;
        maxSpeed = 215 * s;
      } else {
        targetX = env.lure.x + Math.cos(angToLure + 1.35) * 48 * s;
        targetY = env.lure.y + Math.sin(angToLure + 1.35) * 48 * s;
        maxSpeed = 145 * s;
      }
    } else if (env.habitat === "viewport" && env.roamMode === "perch") {
      // 3. Quiet corner perch above dock pill
      targetX = env.width - 88;
      targetY = env.height - 116 + Math.sin(env.time * 1.6) * 6;
      maxSpeed = 155;
    } else if (isHoveringPet) {
      // Hold gentle float while being petted
      targetX = actor.x + Math.cos(env.time * 1.4) * 4;
      targetY = actor.y + Math.sin(env.time * 1.8) * 4;
      maxSpeed = 24;
    } else if (
      env.habitat === "viewport" &&
      env.pointer.active &&
      env.pointer.overInteractive &&
      distToPtr < 140
    ) {
      // Polite Reading Avoidance: glide gently away from clickable text/links
      const pushSide = actor.x < env.width * 0.5 ? 64 : env.width - 64;
      targetX = pushSide;
      targetY = clamp(actor.y + (actor.y < env.pointer.y ? -45 : 45), 84, env.height - 96);
      maxSpeed = 150;
    } else if (
      env.pointer.active &&
      !env.pointer.overInteractive &&
      distToPtr > 56 * s &&
      distToPtr < 210 * s
    ) {
      // Curious companion approach: hover respectfully near user's resting cursor
      const ang = Math.atan2(actor.y - env.pointer.y, actor.x - env.pointer.x);
      targetX = env.pointer.x + Math.cos(ang + 0.18) * (66 * s);
      targetY = env.pointer.y + Math.sin(ang + 0.18) * (66 * s);
      maxSpeed = 118 * s;
    } else {
      // Autonomous wandering
      actor.wanderTimer -= dt;
      const distWay = Math.hypot(
        actor.wanderTarget.x - actor.x,
        actor.wanderTarget.y - actor.y,
      );
      if (actor.wanderTimer <= 0 || distWay < 28 * s) {
        actor.wanderTarget =
          env.habitat === "viewport"
            ? pickViewportSafeWaypoint(env.width, env.height)
            : {
                x: 64 * s + Math.random() * Math.max(80, env.width - 128 * s),
                y: 56 * s + Math.random() * Math.max(60, env.height - 112 * s),
              };
        actor.wanderTimer = 3.2 + Math.random() * 4.2;
      }
      targetX = actor.wanderTarget.x;
      targetY = actor.wanderTarget.y;
      maxSpeed = (actor.id === "aurelia" ? 86 : actor.id === "owl" ? 108 : 116) * (0.85 + 0.15 * s);
    }

    // Species-specific propulsion modulation
    actor.jetPhase += dt * (actor.id === "aurelia" ? 3.1 : 2.2);
    if (actor.id === "aurelia") {
      // Jellyfish bell contraction surge: thrust peaks when sin(jetPhase) > 0.2
      const pulseThrust = 0.52 + 0.68 * Math.pow(0.5 + 0.5 * Math.sin(actor.jetPhase), 1.6);
      maxSpeed *= pulseThrust;
    }

    const dx = targetX - actor.x;
    const dy = targetY - actor.y;
    const dist = Math.hypot(dx, dy);
    const desiredSpd = dist < 6 ? 0 : Math.min(maxSpeed, dist * 2.4);
    let desiredVx = dist > 1 ? (dx / dist) * desiredSpd : 0;
    let desiredVy = dist > 1 ? (dy / dist) * desiredSpd : 0;

    // Joyful spin trick impulse
    if (actor.trickTimer > 0) {
      const spinAng = env.time * 11;
      desiredVx += Math.cos(spinAng) * 110 * s;
      desiredVy += Math.sin(spinAng) * 110 * s;
    }

    const steerRate = actor.id === "aurelia" ? 3.8 : 5.6;
    actor.vx += (desiredVx - actor.vx) * Math.min(1, dt * steerRate);
    actor.vy += (desiredVy - actor.vy) * Math.min(1, dt * steerRate);

    const padX = 34 * s;
    const padY = 34 * s;
    actor.x = clamp(actor.x + actor.vx * dt, padX, Math.max(padX + 10, env.width - padX));
    actor.y = clamp(
      actor.y + actor.vy * dt + scrollWindY * 0.25,
      padY,
      Math.max(padY + 10, env.height - padY),
    );
  }

  const speed = Math.hypot(actor.vx, actor.vy);
  const prevHeading = actor.heading;
  if (speed > 6) {
    const desiredHeading =
      actor.id === "aurelia"
        ? lerpAngle(-Math.PI * 0.5, Math.atan2(actor.vy, actor.vx), clamp(speed / (110 * s), 0.15, 0.78))
        : Math.atan2(actor.vy, actor.vx);
    actor.heading = lerpAngle(actor.heading, desiredHeading, dt * 9.5);
  } else if (actor.id === "aurelia") {
    actor.heading = lerpAngle(actor.heading, -Math.PI * 0.5, dt * 3.5);
  }
  const headingDelta = normalizeAngle(actor.heading - prevHeading) / dt;
  actor.turnRate += (clamp(headingDelta, -6, 6) - actor.turnRate) * Math.min(1, dt * 10);

  // Curious head tilt toward cursor
  const targetTilt =
    env.pointer.active && distToPtr < 200 * s
      ? clamp(Math.sin(Math.atan2(env.pointer.y - actor.y, env.pointer.x - actor.x) - actor.heading) * 0.34, -0.36, 0.36)
      : Math.sin(env.time * 1.1) * 0.08;
  actor.headTilt += (targetTilt - actor.headTilt) * Math.min(1, dt * 6);

  // Wingbeat phase for Owl
  actor.wingPhase += dt * (speed > 26 * s ? 8.8 : 2.2);

  // Ear spring physics for Kitsune
  for (const idx of [0, 1] as const) {
    const sign = idx === 0 ? -1 : 1;
    const twitch =
      Math.sin(env.time * 3.7 + idx * 2.1) > 0.96 ? sign * 0.24 : 0;
    const restEar = sign * 0.52 - clamp(actor.turnRate * 0.06, -0.25, 0.25) + twitch;
    const force = (restEar - actor.earAngles[idx]) * 110 - actor.earVels[idx] * 11;
    actor.earVels[idx] += force * dt;
    actor.earAngles[idx] += actor.earVels[idx] * dt;
  }

  // Spine chain update
  const segDist = (actor.id === "koi" ? 6.6 : 7.0) * s;
  actor.spine[0]!.x = actor.x;
  actor.spine[0]!.y = actor.y;
  actor.spine[0]!.angle = actor.heading;

  for (let i = 1; i < actor.spine.length; i++) {
    const prev = actor.spine[i - 1]!;
    const curr = actor.spine[i]!;
    const swimAmp =
      actor.id === "koi"
        ? (0.045 + clamp(speed / (180 * s), 0, 1) * 0.095) * (i / actor.spine.length)
        : actor.id === "axolotl"
          ? clamp(speed / (220 * s), 0, 1) * 0.075 * Math.max(0, (i - 4) / actor.spine.length)
          : 0;
    const swimWave = Math.sin(env.time * (actor.id === "koi" ? 7.6 : 8.8) - i * 0.58) * swimAmp;
    const rawAng = Math.atan2(prev.y - curr.y, prev.x - curr.x) + swimWave;
    curr.angle = rawAng;
    curr.x = prev.x - Math.cos(rawAng) * segDist;
    curr.y = prev.y - Math.sin(rawAng) * segDist;
  }

  // Species-specific Verlet ribbons & IK limbs
  if (actor.id === "kitsune") {
    const rump = actor.spine[3]!;
    const tailBaseAng = rump.angle + Math.PI;
    actor.ribbons.forEach((ribbon, idx) => {
      const spread = (idx - 1) * 0.42;
      const ax = rump.x + Math.cos(tailBaseAng + spread) * 4 * s;
      const ay = rump.y + Math.sin(tailBaseAng + spread) * 4 * s;
      stepVerletRibbon(ribbon, ax, ay, 7.2 * s, {
        damping: 0.87,
        gravityX: Math.cos(tailBaseAng + spread) * 0.65 * s,
        gravityY: Math.sin(tailBaseAng + spread) * 0.65 * s + scrollWindY * 0.14 - 0.18 * s,
        waveAmp: (0.42 + actor.purrLevel * 0.45) * s,
        waveFreq: 4.4 + idx * 0.5,
        time: env.time + idx * 1.1,
        baseAngle: tailBaseAng + spread,
      });
    });
  } else if (actor.id === "aurelia") {
    const bellDir = actor.heading - Math.PI * 0.5;
    const backDir = actor.heading + Math.PI;
    const bellWidth = (20 + Math.sin(actor.jetPhase) * -3.2) * s;
    actor.ribbons.forEach((ribbon, idx) => {
      const u = (idx / Math.max(1, actor.ribbons.length - 1)) * 2 - 1;
      const ax =
        actor.x +
        Math.cos(backDir) * (8 * s) +
        Math.cos(bellDir) * (u * bellWidth * 0.78);
      const ay =
        actor.y +
        Math.sin(backDir) * (8 * s) +
        Math.sin(bellDir) * (u * bellWidth * 0.78);
      stepVerletRibbon(ribbon, ax, ay, (idx % 2 === 0 ? 6.2 : 5.4) * s, {
        damping: 0.9,
        gravityX: Math.cos(backDir) * 0.52 * s,
        gravityY: Math.sin(backDir) * 0.52 * s + 0.22 * s + scrollWindY * 0.16,
        waveAmp: 0.34 * s,
        waveFreq: 3.4,
        time: env.time + idx * 0.6,
        baseAngle: backDir,
      });
    });
  } else if (actor.id === "koi") {
    const tailAnchor = actor.spine[actor.spine.length - 1]!;
    const tailDir = tailAnchor.angle + Math.PI;
    // 2 swallowtail veil ribbons
    [0, 1].forEach((idx) => {
      const sign = idx === 0 ? -1 : 1;
      const ribbon = actor.ribbons[idx];
      if (!ribbon) return;
      stepVerletRibbon(ribbon, tailAnchor.x, tailAnchor.y, 6.4 * s, {
        damping: 0.88,
        gravityX: Math.cos(tailDir + sign * 0.28) * 0.7 * s,
        gravityY: Math.sin(tailDir + sign * 0.28) * 0.7 * s + scrollWindY * 0.12,
        waveAmp: 0.45 * s,
        waveFreq: 6.2,
        time: env.time + idx * 0.9,
        baseAngle: tailDir + sign * 0.25,
      });
    });
    // 2 dragon barbels at snout
    [2, 3].forEach((idx) => {
      const sign = idx === 2 ? -1 : 1;
      const ribbon = actor.ribbons[idx];
      if (!ribbon) return;
      const snoutX =
        actor.x +
        Math.cos(actor.heading) * (13 * s) +
        Math.cos(actor.heading + sign * Math.PI * 0.5) * (5.5 * s);
      const snoutY =
        actor.y +
        Math.sin(actor.heading) * (13 * s) +
        Math.sin(actor.heading + sign * Math.PI * 0.5) * (5.5 * s);
      stepVerletRibbon(ribbon, snoutX, snoutY, 4.0 * s, {
        damping: 0.84,
        gravityX: Math.cos(actor.heading + Math.PI + sign * 0.55) * 0.55 * s,
        gravityY: Math.sin(actor.heading + Math.PI + sign * 0.55) * 0.55 * s,
        waveAmp: 0.22 * s,
        waveFreq: 5.5,
        time: env.time,
        baseAngle: actor.heading + Math.PI,
      });
    });

    // Occasional water-packet bubble
    if (speed > 45 * s && Math.random() < dt * 2.8) {
      env.particles.push({
        x: tailAnchor.x,
        y: tailAnchor.y,
        vx: (Math.random() - 0.5) * 16,
        vy: -14 - Math.random() * 18,
        life: 1.1,
        maxLife: 1.1,
        size: (1.8 + Math.random() * 2.0) * s,
        color: env.accentColor,
        kind: "bubble",
      });
    }
  } else if (actor.id === "axolotl") {
    // 6 feathery external gills
    const head = actor.spine[0]!;
    for (let g = 0; g < 6; g++) {
      const side = g < 3 ? -1 : 1;
      const idxOnSide = g % 3;
      const baseAng =
        head.angle + side * (Math.PI * 0.58 + idxOnSide * 0.24);
      const ax =
        head.x +
        Math.cos(head.angle - Math.PI) * (3 * s) +
        Math.cos(head.angle + side * Math.PI * 0.5) * (9.5 * s);
      const ay =
        head.y +
        Math.sin(head.angle - Math.PI) * (3 * s) +
        Math.sin(head.angle + side * Math.PI * 0.5) * (9.5 * s);
      const ribbon = actor.ribbons[g];
      if (ribbon) {
        stepVerletRibbon(ribbon, ax, ay, (4.2 - idxOnSide * 0.4) * s, {
          damping: 0.82,
          gravityX: Math.cos(baseAng) * 0.9 * s,
          gravityY: Math.sin(baseAng) * 0.9 * s + scrollWindY * 0.08,
          waveAmp: 0.28 * s,
          waveFreq: 5.8,
          time: env.time + g * 0.7,
          baseAngle: baseAng,
        });
      }
    }

    // 4 IK Legs with diagonal trot gait
    actor.legs.forEach((leg, idx) => {
      const joint = actor.spine[leg.jointIndex]!;
      const perp = joint.angle + leg.side * Math.PI * 0.5;
      const idealX =
        joint.x + Math.cos(perp) * (21 * s) + Math.cos(joint.angle) * (8 * s);
      const idealY =
        joint.y + Math.sin(perp) * (21 * s) + Math.sin(joint.angle) * (8 * s);

      if (actor.isDragging) {
        // Legs dangle playfully when lifted!
        leg.footX += (idealX - leg.footX) * Math.min(1, dt * 8);
        leg.footY += (idealY + 10 * s - leg.footY) * Math.min(1, dt * 8);
        return;
      }

      if (leg.progress < 1) {
        leg.progress = Math.min(1, leg.progress + dt * 7.2);
        const u = leg.progress * (2 - leg.progress);
        leg.footX = leg.startX + (leg.targetX - leg.startX) * u;
        leg.footY = leg.startY + (leg.targetY - leg.startY) * u;
        if (leg.progress >= 1 && speed > 36 * s) {
          env.ripples.push({
            x: leg.footX,
            y: leg.footY,
            radius: 1.5 * s,
            maxRadius: 11 * s,
            alpha: 0.28,
            color: env.accentColor,
          });
        }
      } else {
        const stretch = Math.hypot(idealX - leg.footX, idealY - leg.footY);
        const diagBusy =
          idx === 0 || idx === 3
            ? actor.legs[1]!.progress < 0.65 || actor.legs[2]!.progress < 0.65
            : actor.legs[0]!.progress < 0.65 || actor.legs[3]!.progress < 0.65;
        if (stretch > 25 * s && (!diagBusy || stretch > 42 * s)) {
          leg.startX = leg.footX;
          leg.startY = leg.footY;
          leg.targetX = idealX + actor.vx * 0.065;
          leg.targetY = idealY + actor.vy * 0.065;
          leg.progress = 0;
        }
      }
    });
  }
}

export function stepSpiritEnvironment(
  dt: number,
  snacks: StarlightSnack[],
  particles: SpiritParticle[],
  ripples: SpiritRipple[],
): void {
  for (const sn of snacks) {
    sn.x += sn.vx * dt;
    sn.y += sn.vy * dt;
    sn.vx *= 0.92;
    sn.vy *= 0.92;
    sn.rotation += dt * 2.2;
    sn.pulse += dt * 4.8;
  }

  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i]!;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    if (p.kind === "bubble") {
      p.vx += Math.sin(p.life * 9) * 8 * dt;
    } else {
      p.vx *= 0.94;
      p.vy *= 0.94;
    }
    p.life -= dt;
    if (p.life <= 0) particles.splice(i, 1);
  }

  for (let i = ripples.length - 1; i >= 0; i--) {
    const r = ripples[i]!;
    r.radius += (r.maxRadius - r.radius) * Math.min(1, dt * 5.2);
    r.alpha -= dt * 0.85;
    if (r.alpha <= 0.02) ripples.splice(i, 1);
  }
}
