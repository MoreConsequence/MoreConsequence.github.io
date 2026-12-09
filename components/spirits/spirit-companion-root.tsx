"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Compass, EyeOff, MapPin, Sparkles, Wand2 } from "lucide-react";
import { SPIRIT_ORDER, SPIRIT_PROFILES } from "@/lib/spirits/catalog";
import {
  createSpiritActor,
  stepSpiritActor,
  stepSpiritEnvironment,
  type SpiritActor,
  type SpiritParticle,
  type SpiritRipple,
  type StarlightSnack,
} from "@/lib/spirits/kinematics";
import {
  drawSpiritActor,
  drawSpiritEnvironment,
  readSpiritThemePalette,
} from "@/lib/spirits/renderers";
import {
  dispatchSpiritCommand,
  hydrateSpiritStore,
  recordSpiritInteraction,
  selectSpiritCompanion,
  setSpiritRoamMode,
  setSpiritSelectionMode,
  subscribeSpiritCommands,
  useSpiritStore,
} from "@/lib/spirits/store";
import type { SpiritId } from "@/lib/spirits/types";

function isInteractiveElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'a, button, input, textarea, select, summary, pre, code, [role="button"], .spirit-dock-root',
    ),
  );
}

export function SpiritCompanionRoot() {
  const pathname = usePathname() ?? "";
  const isOnShowcasePage = pathname === "/pets" || pathname.startsWith("/pets/");
  const snapshot = useSpiritStore();
  const activeProfile = SPIRIT_PROFILES[snapshot.activeSpiritId];

  const [panelOpen, setPanelOpen] = useState(false);
  const [whisper, setWhisper] = useState<string | null>(null);
  const panelId = useId();

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hitboxRef = useRef<HTMLButtonElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const actorRef = useRef<SpiritActor | null>(null);
  const snacksRef = useRef<StarlightSnack[]>([]);
  const particlesRef = useRef<SpiritParticle[]>([]);
  const ripplesRef = useRef<SpiritRipple[]>([]);
  const snackSeqRef = useRef(1);
  const whisperTimerRef = useRef<number>(0);

  const showWhisper = (text: string, durationMs = 3800) => {
    setWhisper(text);
    if (whisperTimerRef.current) {
      window.clearTimeout(whisperTimerRef.current);
    }
    whisperTimerRef.current = window.setTimeout(() => {
      setWhisper(null);
    }, durationMs);
  };

  useEffect(() => {
    hydrateSpiritStore();
    return () => {
      if (whisperTimerRef.current) {
        window.clearTimeout(whisperTimerRef.current);
      }
    };
  }, []);

  // Announce resonance whisper when switching articles or morphing spirits
  const prevResonanceKeyRef = useRef<string>("");
  useEffect(() => {
    if (isOnShowcasePage || snapshot.roamMode === "hidden") return;
    const key = `${snapshot.activeSpiritId}::${snapshot.articleContext?.slug ?? "global"}`;
    if (prevResonanceKeyRef.current && prevResonanceKeyRef.current !== key) {
      const msg =
        snapshot.articleContext &&
        snapshot.articleContext.matchedSpiritId === snapshot.activeSpiritId
          ? snapshot.articleContext.resonanceWhisper
          : `${activeProfile.name}前来伴读：${activeProfile.idleWhispers[0]}`;
      const timer = window.setTimeout(() => showWhisper(msg, 4200), 120);
      prevResonanceKeyRef.current = key;
      return () => window.clearTimeout(timer);
    }
    prevResonanceKeyRef.current = key;
  }, [
    snapshot.activeSpiritId,
    snapshot.articleContext,
    snapshot.roamMode,
    isOnShowcasePage,
    activeProfile,
  ]);

  // Native Popover sync + Escape / Outside click dismiss fallback
  useEffect(() => {
    const el = popoverRef.current;
    if (el && "showPopover" in el && typeof el.showPopover === "function") {
      try {
        if (panelOpen && !el.matches(":popover-open")) {
          el.showPopover();
        } else if (!panelOpen && el.matches(":popover-open")) {
          el.hidePopover();
        }
      } catch {
        // Fallback to data-open attribute styling
      }
    }

    if (!panelOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (dockRef.current && !dockRef.current.contains(e.target as Node)) {
        setPanelOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPanelOpen(false);
    };
    const onToggle = (e: Event) => {
      const toggleEvt = e as Event & { newState?: string };
      if (toggleEvt.newState === "closed") {
        setPanelOpen(false);
      }
    };

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    el?.addEventListener("toggle", onToggle);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      el?.removeEventListener("toggle", onToggle);
    };
  }, [panelOpen]);

  // Subscribe to global Spirit commands (snack drops, beckon, 100% article celebrate)
  useEffect(() => {
    return subscribeSpiritCommands((cmd) => {
      if (isOnShowcasePage) return;
      const actor = actorRef.current;
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      if (cmd.type === "drop-snacks") {
        const count = cmd.count ?? 2;
        for (let i = 0; i < count; i++) {
          const sx =
            cmd.x !== undefined
              ? cmd.x + (i === 0 ? 0 : (Math.random() - 0.5) * 64)
              : Math.max(80, Math.min(vw - 80, (actor?.x ?? vw * 0.7) + (Math.random() - 0.5) * 260));
          const sy =
            cmd.y !== undefined
              ? cmd.y + (i === 0 ? 0 : (Math.random() - 0.5) * 54)
              : Math.max(90, Math.min(vh - 110, (actor?.y ?? vh * 0.5) + (Math.random() - 0.5) * 200));
          snacksRef.current.push({
            id: snackSeqRef.current++,
            x: sx,
            y: sy,
            vx: (Math.random() - 0.5) * 35,
            vy: -18 + Math.random() * 36,
            rotation: Math.random() * Math.PI * 2,
            pulse: 0,
            scale: 0.95,
          });
        }
      } else if (cmd.type === "beckon" && actor) {
        actor.wanderTarget = {
          x: Math.min(vw - 110, Math.max(110, vw * 0.22)),
          y: Math.min(vh - 120, Math.max(120, vh * 0.42)),
        };
        actor.wanderTimer = 6;
        actor.trickTimer = 0.7;
        showWhisper(`${SPIRIT_PROFILES[actor.id].name}听到呼唤飞奔过来啦 ✦`);
      } else if (cmd.type === "celebrate" && actor) {
        actor.trickTimer = 1.6;
        actor.purrLevel = 1.4;
        const theme = readSpiritThemePalette();
        for (let k = 0; k < 24; k++) {
          const a = (Math.PI * 2 * k) / 24;
          const sp = 55 + Math.random() * 110;
          particlesRef.current.push({
            x: actor.x,
            y: actor.y,
            vx: Math.cos(a) * sp,
            vy: Math.sin(a) * sp,
            life: 1.2,
            maxLife: 1.2,
            size: 2.5 + Math.random() * 2.2,
            color: k % 2 === 0 ? theme.accent : "#f59e0b",
            kind: "spark",
          });
        }
        showWhisper(SPIRIT_PROFILES[actor.id].celebrateWhisper, 5200);
      } else if (cmd.type === "whisper") {
        showWhisper(cmd.text);
      }
    });
  }, [isOnShowcasePage]);

  // Main Full-Viewport Roaming Canvas Loop
  useEffect(() => {
    if (isOnShowcasePage || snapshot.roamMode === "hidden") {
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const readRoamInset = () => {
      const raw = getComputedStyle(document.documentElement).getPropertyValue(
        "--spirit-roam-right-inset",
      );
      const value = Number.parseFloat(raw);
      return Number.isFinite(value) ? value : 0;
    };
    const roamWidth = () => Math.max(360, window.innerWidth - readRoamInset());

    let width = roamWidth();
    let height = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      width = roamWidth();
      height = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    // Morph or initialize actor preserving position across species switches!
    const prev = actorRef.current;
    const startX = prev ? prev.x : Math.max(120, width - 110);
    const startY = prev ? prev.y : Math.max(140, height - 150);
    if (!prev || prev.id !== snapshot.activeSpiritId) {
      const nextActor = createSpiritActor(
        snapshot.activeSpiritId,
        startX,
        startY,
        0.92,
      );
      if (prev) {
        nextActor.vx = prev.vx;
        nextActor.vy = prev.vy;
        nextActor.heading = prev.heading;
        const theme = readSpiritThemePalette();
        for (let i = 0; i < 18; i++) {
          const a = (Math.PI * 2 * i) / 18;
          const sp = 42 + Math.random() * 75;
          particlesRef.current.push({
            x: startX,
            y: startY,
            vx: Math.cos(a) * sp,
            vy: Math.sin(a) * sp,
            life: 0.85,
            maxLife: 0.85,
            size: 2.4,
            color: theme.accent,
            kind: "spark",
          });
        }
        ripplesRef.current.push({
          x: startX,
          y: startY,
          radius: 8,
          maxRadius: 48,
          alpha: 0.65,
          color: theme.accent,
        });
      }
      actorRef.current = nextActor;
    }

    const pointer = {
      x: width * 0.5,
      y: height * 0.5,
      active: false,
      overInteractive: false,
    };

    let lastScrollY = window.scrollY;
    let scrollVelY = 0;

    const onPointerMove = (e: PointerEvent) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      pointer.active = true;
      const hitSelf =
        e.target instanceof Element && Boolean(e.target.closest(".spirit-hitbox"));
      pointer.overInteractive = !hitSelf && isInteractiveElement(e.target);
    };

    const onPointerUp = () => {
      if (actorRef.current) {
        actorRef.current.isDragging = false;
      }
    };

    const onScroll = () => {
      const curr = window.scrollY;
      scrollVelY = Math.max(-420, Math.min(420, (curr - lastScrollY) * 10));
      lastScrollY = curr;
    };

    // Double-click empty margin space to drop a Starlight Crystal right there!
    const onDblClick = (e: MouseEvent) => {
      if (isInteractiveElement(e.target)) return;
      const sel = window.getSelection();
      if (sel && sel.toString().trim().length > 0) return;
      dispatchSpiritCommand({
        type: "drop-snacks",
        count: 1,
        x: e.clientX,
        y: e.clientY,
      });
    };

    window.addEventListener("resize", resize);
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("dblclick", onDblClick);

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let rafId = 0;
    let lastTs = performance.now();

    const syncFloatingOverlays = (actor: SpiritActor) => {
      if (hitboxRef.current) {
        hitboxRef.current.style.transform = `translate3d(${Math.round(actor.x - 28)}px, ${Math.round(actor.y - 28)}px, 0)`;
        // Never capture pointer events when user is hovering prose/links
        hitboxRef.current.style.pointerEvents = pointer.overInteractive
          ? "none"
          : "auto";
      }
      if (bubbleRef.current) {
        const bx = Math.max(16, Math.min(width - 250, actor.x - 110));
        const by = actor.y < 96 ? actor.y + 38 : actor.y - 68;
        bubbleRef.current.style.transform = `translate3d(${Math.round(bx)}px, ${Math.round(by)}px, 0)`;
      }
    };

    const frame = (now: number) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }
      const dt = Math.min(0.04, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      const timeSec = now / 1000;
      scrollVelY *= 0.9;

      const actor = actorRef.current;
      if (actor) {
        const theme = readSpiritThemePalette();
        if (!reducedMotion) {
          stepSpiritActor(actor, {
            dt,
            time: timeSec,
            width,
            height,
            habitat: "viewport",
            roamMode: snapshot.roamMode,
            pointer,
            scrollVelocityY: scrollVelY,
            snacks: snacksRef.current,
            particles: particlesRef.current,
            ripples: ripplesRef.current,
            accentColor: theme.accent,
            onEatSnack: (_, eatenActor) => {
              recordSpiritInteraction(eatenActor.id, "feed");
              const pool = SPIRIT_PROFILES[eatenActor.id].feedWhispers;
              showWhisper(pool[Math.floor(Math.random() * pool.length)]!);
            },
          });
          stepSpiritEnvironment(
            dt,
            snacksRef.current,
            particlesRef.current,
            ripplesRef.current,
          );
        } else {
          actor.x = width - 88;
          actor.y = height - 116;
        }

        ctx.clearRect(0, 0, width, height);
        drawSpiritEnvironment(
          ctx,
          snacksRef.current,
          particlesRef.current,
          ripplesRef.current,
          theme,
        );
        const lookAt = snacksRef.current[0]
          ? { x: snacksRef.current[0].x, y: snacksRef.current[0].y }
          : pointer.active
            ? { x: pointer.x, y: pointer.y }
            : null;
        drawSpiritActor(ctx, actor, theme, lookAt, timeSec);
        syncFloatingOverlays(actor);
      }

      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(frame);
      }
    };

    const startLoop = () => {
      if (!rafId && !document.hidden) {
        lastTs = performance.now();
        rafId = window.requestAnimationFrame(frame);
      }
    };

    const onVis = () => {
      if (!document.hidden) startLoop();
    };
    document.addEventListener("visibilitychange", onVis);
    startLoop();

    return () => {
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("dblclick", onDblClick);
      document.removeEventListener("visibilitychange", onVis);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [isOnShowcasePage, snapshot.activeSpiritId, snapshot.roamMode]);

  const handleDirectPetOrDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    const actor = actorRef.current;
    if (!actor) return;
    const startX = e.clientX;
    const startY = e.clientY;
    actor.isDragging = true;

    const handleUp = (upEvt: PointerEvent) => {
      window.removeEventListener("pointerup", handleUp);
      actor.isDragging = false;
      const moved = Math.hypot(upEvt.clientX - startX, upEvt.clientY - startY);
      if (moved < 10) {
        // Gentle click-pet!
        actor.purrLevel = 1.35;
        actor.trickTimer = 0.55;
        recordSpiritInteraction(actor.id, "pat");
        const pool = SPIRIT_PROFILES[actor.id].petWhispers;
        showWhisper(pool[Math.floor(Math.random() * pool.length)]!);
      }
    };
    window.addEventListener("pointerup", handleUp);
  };

  const isResonantWithArticle =
    snapshot.articleContext !== null &&
    snapshot.articleContext.matchedSpiritId === snapshot.activeSpiritId;

  return (
    <>
      {!isOnShowcasePage && snapshot.roamMode !== "hidden" && (
        <div className="spirit-roam-layer" aria-hidden="false">
          <canvas ref={canvasRef} className="spirit-roam-canvas" aria-hidden="true" />

          <button
            ref={hitboxRef}
            type="button"
            className="spirit-hitbox"
            onPointerDown={handleDirectPetOrDrag}
            aria-label={`抚摸或拖动伴读灵宠：${activeProfile.name}`}
            title={`${activeProfile.name}（点击抚摸 · 按住可拎起挪动 · 双击页边留白投喂星芒）`}
          />

          {whisper ? (
            <div
              ref={bubbleRef}
              className="spirit-whisper-bubble"
              role="status"
              aria-live="polite"
            >
              <span
                className="spirit-whisper-dot"
                style={{ backgroundColor: activeProfile.signatureColors.primary }}
                aria-hidden="true"
              />
              <span>{whisper}</span>
            </div>
          ) : null}
        </div>
      )}

      {/* Sleek Bottom-Right Spirit Companion Quick-Switch Dock */}
      {!isOnShowcasePage && (
        <div ref={dockRef} className="spirit-dock-root">
          <div className="spirit-dock-bar">
            <button
              type="button"
              className="spirit-dock-trigger"
              onClick={() => setPanelOpen((v) => !v)}
              aria-expanded={panelOpen}
              aria-controls={panelId}
            >
              <span
                className="spirit-dock-orb"
                style={{
                  backgroundColor: activeProfile.signatureColors.primary,
                  boxShadow: `0 0 10px ${activeProfile.signatureColors.glow}`,
                }}
                aria-hidden="true"
              />
              <span className="spirit-dock-name">
                {snapshot.roamMode === "hidden" ? "灵宠休眠" : activeProfile.name}
              </span>
              {snapshot.roamMode !== "hidden" && isResonantWithArticle ? (
                <span className="spirit-dock-tag">篇目共鸣</span>
              ) : null}
            </button>

            {snapshot.roamMode !== "hidden" ? (
              <button
                type="button"
                className="spirit-dock-feed-btn"
                onClick={() => dispatchSpiritCommand({ type: "drop-snacks", count: 2 })}
                title="投喂星芒晶块"
                aria-label="向灵宠投喂星芒晶块"
              >
                <Sparkles size={14} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <div
            ref={popoverRef}
            id={panelId}
            popover="auto"
            data-open={panelOpen}
            className="spirit-dock-panel"
          >
            <div className="spirit-panel-head">
              <div>
                <strong>伴读灵宠契约匣</strong>
                <p>
                  {snapshot.articleContext
                    ? snapshot.articleContext.resonanceReason
                    : "在文字与系统边界间自由巡游"}
                </p>
              </div>
              <Link
                href="/pets"
                className="spirit-panel-cabinet-link"
                onClick={() => setPanelOpen(false)}
              >
                展示柜 ↗
              </Link>
            </div>

            <div className="spirit-panel-grid">
              {SPIRIT_ORDER.map((id: SpiritId) => {
                const sp = SPIRIT_PROFILES[id];
                const isSelected = snapshot.activeSpiritId === id;
                const isArticleMatch = snapshot.articleContext?.matchedSpiritId === id;
                return (
                  <button
                    key={id}
                    type="button"
                    className={`spirit-switch-chip ${isSelected ? "is-active" : ""}`}
                    onClick={() => selectSpiritCompanion(id)}
                  >
                    <span
                      className="spirit-chip-dot"
                      style={{ backgroundColor: sp.signatureColors.primary }}
                      aria-hidden="true"
                    />
                    <span className="spirit-chip-copy">
                      <span className="spirit-chip-title">
                        {sp.name}
                        {isArticleMatch ? <em>本篇契约</em> : null}
                      </span>
                      <small>{sp.domainLabel}</small>
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="spirit-panel-controls">
              <div className="spirit-mode-row">
                <button
                  type="button"
                  className={`spirit-seg-btn ${snapshot.selectionMode === "auto" ? "on" : ""}`}
                  onClick={() => setSpiritSelectionMode("auto")}
                  title="阅读不同领域文章时自动幻化对应守护灵宠"
                >
                  <Wand2 size={13} aria-hidden="true" />
                  <span>随篇共鸣</span>
                </button>
                <button
                  type="button"
                  className={`spirit-seg-btn ${snapshot.selectionMode === "manual" ? "on" : ""}`}
                  onClick={() => setSpiritSelectionMode("manual")}
                  title="所有页面固定使用我当前选中的本命灵宠"
                >
                  <span>锁定本命</span>
                </button>
              </div>

              <div className="spirit-mode-row">
                <button
                  type="button"
                  className={`spirit-seg-btn ${snapshot.roamMode === "roam" ? "on" : ""}`}
                  onClick={() => setSpiritRoamMode("roam")}
                >
                  <Compass size={13} aria-hidden="true" />
                  <span>自由移动</span>
                </button>
                <button
                  type="button"
                  className={`spirit-seg-btn ${snapshot.roamMode === "perch" ? "on" : ""}`}
                  onClick={() => setSpiritRoamMode("perch")}
                >
                  <MapPin size={13} aria-hidden="true" />
                  <span>角落驻留</span>
                </button>
                <button
                  type="button"
                  className={`spirit-seg-btn ${snapshot.roamMode === "hidden" ? "on" : ""}`}
                  onClick={() => setSpiritRoamMode("hidden")}
                >
                  <EyeOff size={13} aria-hidden="true" />
                  <span>休眠</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
