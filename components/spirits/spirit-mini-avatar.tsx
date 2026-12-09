"use client";

import { useEffect, useRef } from "react";
import { useWebGLSupported } from "@/lib/spirits/three-spirit-engine";
import { ThreeSpiritStage } from "./three-spirit-stage";
import {
  createSpiritActor,
  stepSpiritActor,
  type SpiritParticle,
  type SpiritRipple,
  type StarlightSnack,
} from "@/lib/spirits/kinematics";
import {
  drawSpiritActor,
  readSpiritThemePalette,
} from "@/lib/spirits/renderers";
import type { SpiritId } from "@/lib/spirits/types";

interface SpiritMiniAvatarProps {
  spiritId: SpiritId;
  width?: number;
  height?: number;
  scale?: number;
  className?: string;
}

export function SpiritMiniAvatar({
  spiritId,
  width = 128,
  height = 96,
  scale = 0.88,
  className = "",
}: SpiritMiniAvatarProps) {
  const canWebGL = useWebGLSupported();
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (canWebGL) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const actor = createSpiritActor(spiritId, width * 0.52, height * 0.52, scale);
    const snacks: StarlightSnack[] = [];
    const particles: SpiritParticle[] = [];
    const ripples: SpiritRipple[] = [];

    // Pre-settle posture so first frame looks organic and curved
    const initialTheme = readSpiritThemePalette();
    for (let i = 0; i < 24; i++) {
      const t = i * 0.03;
      actor.wanderTarget = {
        x: width * 0.5 + Math.cos(t * 1.4) * (width * 0.22),
        y: height * 0.5 + Math.sin(t * 1.8) * (height * 0.18),
      };
      stepSpiritActor(actor, {
        dt: 0.03,
        time: t,
        width,
        height,
        habitat: "stage",
        roamMode: "roam",
        pointer: { x: width * 0.75, y: height * 0.38, active: false, overInteractive: false },
        snacks,
        particles,
        ripples,
        accentColor: initialTheme.accent,
      });
    }

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let inView = true;
    let rafId = 0;
    let lastTs = performance.now();

    const paintOnce = (timeSec: number) => {
      const theme = readSpiritThemePalette();
      ctx.clearRect(0, 0, width, height);
      drawSpiritActor(
        ctx,
        actor,
        theme,
        { x: width * 0.78, y: height * 0.36 },
        timeSec,
      );
    };

    if (reducedMotion) {
      paintOnce(1.2);
      return;
    }

    const animate = (now: number) => {
      if (!inView || document.hidden) {
        rafId = 0;
        return;
      }
      const dt = Math.min(0.04, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      const t = now / 1000;
      const theme = readSpiritThemePalette();

      // Gentle figure-eight hover orbit inside portrait frame
      actor.wanderTimer = 10;
      actor.wanderTarget = {
        x: width * 0.5 + Math.cos(t * 0.85) * (width * 0.24),
        y: height * 0.52 + Math.sin(t * 1.35) * (height * 0.18),
      };

      stepSpiritActor(actor, {
        dt,
        time: t,
        width,
        height,
        habitat: "stage",
        roamMode: "roam",
        pointer: { x: width * 0.8, y: height * 0.35, active: false, overInteractive: false },
        snacks,
        particles,
        ripples,
        accentColor: theme.accent,
      });

      ctx.clearRect(0, 0, width, height);
      drawSpiritActor(ctx, actor, theme, { x: width * 0.78, y: height * 0.36 }, t);
      rafId = window.requestAnimationFrame(animate);
    };

    const startLoop = () => {
      if (!rafId && inView && !document.hidden) {
        lastTs = performance.now();
        rafId = window.requestAnimationFrame(animate);
      }
    };

    const observer = new IntersectionObserver(([entry]) => {
      inView = Boolean(entry?.isIntersecting);
      if (inView) startLoop();
    });
    observer.observe(canvas);

    const onVis = () => {
      if (!document.hidden) startLoop();
    };
    document.addEventListener("visibilitychange", onVis);
    startLoop();

    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVis);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [spiritId, width, height, scale, canWebGL]);

  if (canWebGL) {
    return (
      <div
        style={{ width: `${width}px`, height: `${height}px` }}
        className={`spirit-mini-3d-wrap relative overflow-hidden pointer-events-none ${className}`}
        aria-hidden="true"
      >
        <ThreeSpiritStage
          spiritId={spiritId}
          mode="perch"
          interactive={false}
          className="w-full h-full"
        />
      </div>
    );
  }

  return (
    <canvas
      ref={canvasRef}
      style={{ width: `${width}px`, height: `${height}px` }}
      className={`spirit-mini-canvas ${className}`}
      aria-hidden="true"
    />
  );
}
