"use client";

import { useEffect, useRef } from "react";
import type { SpiritId } from "@/lib/spirits/types";
import {
  createThreeSpirit,
  isWebGLSupported,
  type ThreeSpiritInstance,
} from "@/lib/spirits/three-spirit-engine";

export interface ThreeSpiritStageProps {
  spiritId: SpiritId;
  mode?: "showcase" | "perch" | "roam";
  interactive?: boolean;
  className?: string;
  onWhisper?: (text: string) => void;
  onPat?: () => void;
}

export function ThreeSpiritStage({
  spiritId,
  mode = "showcase",
  interactive = true,
  className = "",
  onWhisper,
  onPat,
}: ThreeSpiritStageProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const instanceRef = useRef<ThreeSpiritInstance | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !isWebGLSupported()) return;

    const instance = createThreeSpirit(canvas, {
      spiritId,
      mode,
      interactive,
      onWhisper,
      onPat,
    });
    instanceRef.current = instance;

    const ro = new ResizeObserver(() => {
      instance.resize();
    });
    ro.observe(canvas);

    return () => {
      ro.disconnect();
      instance.destroy();
      instanceRef.current = null;
    };
  }, [spiritId, mode, interactive, onWhisper, onPat]);

  return (
    <div className={`relative w-full h-full flex items-center justify-center overflow-hidden ${className}`}>
      <canvas
        ref={canvasRef}
        className="w-full h-full block touch-none cursor-grab active:cursor-grabbing"
      />
    </div>
  );
}
