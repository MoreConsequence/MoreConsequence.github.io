"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Activity,
  Compass,
  EyeOff,
  Flame,
  Layers,
  MapPin,
  Orbit,
  Sparkles,
  Wand2,
} from "lucide-react";
import type { PillarId } from "@/lib/content/taxonomy";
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
  hydrateSpiritStore,
  recordSpiritInteraction,
  selectSpiritCompanion,
  setSpiritRoamMode,
  setSpiritSelectionMode,
  useSpiritStore,
} from "@/lib/spirits/store";
import type { SpiritId } from "@/lib/spirits/types";
import { SpiritMiniAvatar } from "./spirit-mini-avatar";
import { ThreeSpiritStage } from "./three-spirit-stage";
import { useWebGLSupported } from "@/lib/spirits/three-spirit-engine";

export interface PillarArticleSummary {
  count: number;
  samples: { slug: string; title: string }[];
}

interface SpiritShowcaseClientProps {
  pillarArticles: Record<PillarId, PillarArticleSummary>;
}

export function SpiritShowcaseClient({
  pillarArticles,
}: SpiritShowcaseClientProps) {
  const snapshot = useSpiritStore();
  const [inspectedId, setInspectedId] = useState<SpiritId>("chrono-papillon");
  const [stageMode, setStageMode] = useState<"solo" | "sanctuary">("solo");
  const [lureActive, setLureActive] = useState(false);
  const [xrayMode, setXrayMode] = useState(false);
  const canWebGL = useWebGLSupported();
  const [stageWhisper, setStageWhisper] = useState<string>(
    "3D WebGL 原生渲染已就绪 · 按住鼠标左键可 360° 旋转检视机体构造 · 移动光标观察 3D 姿态与视线追踪",
  );

  const stageWrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const actorsRef = useRef<SpiritActor[]>([]);
  const snacksRef = useRef<StarlightSnack[]>([]);
  const particlesRef = useRef<SpiritParticle[]>([]);
  const ripplesRef = useRef<SpiritRipple[]>([]);
  const snackIdRef = useRef(1);

  useEffect(() => {
    hydrateSpiritStore();
  }, []);

  const inspected = SPIRIT_PROFILES[inspectedId];
  const inspectedRecord = snapshot.records[inspectedId];
  const isEquipped =
    snapshot.roamMode !== "hidden" &&
    snapshot.manualSpiritId === inspectedId;

  const scatterStageSnacks = (count = 3, cx?: number, cy?: number) => {
    const wrap = stageWrapRef.current;
    const w = wrap?.clientWidth ?? 720;
    const h = wrap?.clientHeight ?? 400;
    for (let i = 0; i < count; i++) {
      const x =
        cx !== undefined
          ? Math.max(36, Math.min(w - 36, cx + (i === 0 ? 0 : (Math.random() - 0.5) * 68)))
          : 56 + Math.random() * Math.max(100, w - 112);
      const y =
        cy !== undefined
          ? Math.max(36, Math.min(h - 36, cy + (i === 0 ? 0 : (Math.random() - 0.5) * 68)))
          : 56 + Math.random() * Math.max(100, h - 112);
      snacksRef.current.push({
        id: snackIdRef.current++,
        x,
        y,
        vx: (Math.random() - 0.5) * 40,
        vy: (Math.random() - 0.5) * 40,
        rotation: Math.random() * Math.PI * 2,
        pulse: 0,
        scale: 1.15,
      });
    }
  };

  const triggerSignaturePulse = () => {
    const theme = readSpiritThemePalette();
    actorsRef.current.forEach((actor) => {
      actor.trickTimer = 1.1;
      actor.pulseWave = 1.2;
      actor.purrLevel = 1.3;
      for (let i = 0; i < 18; i++) {
        const a = (Math.PI * 2 * i) / 18;
        const sp = 55 + Math.random() * 100;
        particlesRef.current.push({
          x: actor.x,
          y: actor.y,
          vx: Math.cos(a) * sp,
          vy: Math.sin(a) * sp,
          life: 1.0,
          maxLife: 1.0,
          size: 2.6,
          color: i % 2 === 0 ? SPIRIT_PROFILES[actor.id].signatureColors.primary : theme.accent,
          kind: "spark",
        });
      }
      ripplesRef.current.push({
        x: actor.x,
        y: actor.y,
        radius: 8,
        maxRadius: 68,
        alpha: 0.78,
        color: SPIRIT_PROFILES[actor.id].signatureColors.primary,
      });
    });
    setStageWhisper(`${inspected.name}释放灵脉共鸣脉冲 ✦`);
  };

  // Interactive Sanctuary Habitat Canvas Loop
  useEffect(() => {
    const wrap = stageWrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let width = Math.max(300, wrap.clientWidth);
    let height = Math.max(280, wrap.clientHeight);
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      width = Math.max(300, rect.width);
      height = Math.max(280, rect.height);
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    resize();

    // Initialize either Solo Magnified Creature (1.46x) or All-5 Sanctuary Ecosystem (1.05x)
    if (stageMode === "solo") {
      actorsRef.current = [
        createSpiritActor(inspectedId, width * 0.48, height * 0.52, 1.46),
      ];
    } else {
      actorsRef.current = SPIRIT_ORDER.map((id, idx) => {
        const angle = (idx / SPIRIT_ORDER.length) * Math.PI * 2;
        return createSpiritActor(
          id,
          width * 0.5 + Math.cos(angle) * (width * 0.26),
          height * 0.5 + Math.sin(angle) * (height * 0.24),
          1.06,
        );
      });
    }

    // Seed 2 welcoming crystals
    snacksRef.current = [
      {
        id: snackIdRef.current++,
        x: width * 0.72,
        y: height * 0.36,
        vx: 0,
        vy: 0,
        rotation: 0.3,
        pulse: 0,
        scale: 1.15,
      },
      {
        id: snackIdRef.current++,
        x: width * 0.28,
        y: height * 0.66,
        vx: 0,
        vy: 0,
        rotation: 1.1,
        pulse: 1,
        scale: 1.15,
      },
    ];

    const pointer = {
      x: width * 0.62,
      y: height * 0.45,
      active: false,
      overInteractive: false,
    };
    let draggedActor: SpiritActor | null = null;

    const getPos = (e: PointerEvent) => {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    const onPointerMove = (e: PointerEvent) => {
      const pos = getPos(e);
      pointer.x = pos.x;
      pointer.y = pos.y;
      pointer.active = true;
    };

    const onPointerLeave = () => {
      pointer.active = false;
      if (draggedActor) {
        draggedActor.isDragging = false;
        draggedActor = null;
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      const pos = getPos(e);
      pointer.x = pos.x;
      pointer.y = pos.y;
      pointer.active = true;

      // Check if clicking directly on a creature to pet / drag it!
      let hit: SpiritActor | null = null;
      let bestD = Infinity;
      for (const ac of actorsRef.current) {
        const d = Math.hypot(ac.x - pos.x, ac.y - pos.y);
        if (d < 42 * ac.scale && d < bestD) {
          bestD = d;
          hit = ac;
        }
      }

      if (hit) {
        draggedActor = hit;
        hit.isDragging = true;
        hit.purrLevel = 1.35;
        recordSpiritInteraction(hit.id, "pat");
        const whispers = SPIRIT_PROFILES[hit.id].petWhispers;
        setStageWhisper(
          `${SPIRIT_PROFILES[hit.id].name}：${whispers[Math.floor(Math.random() * whispers.length)]}`,
        );
      } else {
        scatterStageSnacks(1, pos.x, pos.y);
      }
    };

    const onPointerUp = () => {
      if (draggedActor) {
        draggedActor.isDragging = false;
        draggedActor = null;
      }
    };

    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerleave", onPointerLeave);
    canvas.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);

    let rafId = 0;
    let lastTs = performance.now();

    const drawStageBackdrop = (
      theme: ReturnType<typeof readSpiritThemePalette>,
      timeSec: number,
    ) => {
      // Subtle astronomical coordinate rings & grid lines
      ctx.save();
      ctx.strokeStyle = theme.isLight
        ? "rgba(17, 32, 50, 0.055)"
        : "rgba(226, 232, 240, 0.06)";
      ctx.lineWidth = 1;

      const step = 44;
      for (let x = step; x < width; x += step) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
      for (let y = step; y < height; y += step) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }

      // Center sanctuary astrolabe circle
      ctx.beginPath();
      ctx.arc(width * 0.5, height * 0.5, Math.min(width, height) * 0.34, 0, Math.PI * 2);
      ctx.stroke();

      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.arc(width * 0.5, height * 0.5, Math.min(width, height) * 0.44, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Spirit Lure glowing pearl if active
      if (lureActive && pointer.active) {
        const r = 7 + Math.sin(timeSec * 8) * 1.8;
        const grad = ctx.createRadialGradient(
          pointer.x,
          pointer.y,
          1,
          pointer.x,
          pointer.y,
          r * 3.5,
        );
        grad.addColorStop(0, theme.accent);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(pointer.x, pointer.y, r * 3.5, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = "#ffffff";
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(pointer.x, pointer.y, r * 0.7, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      ctx.restore();
    };

    const animate = (now: number) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }
      const dt = Math.min(0.04, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      const timeSec = now / 1000;
      const theme = readSpiritThemePalette();

      ctx.clearRect(0, 0, width, height);
      drawStageBackdrop(theme, timeSec);

      for (const actor of actorsRef.current) {
        stepSpiritActor(actor, {
          dt,
          time: timeSec,
          width,
          height,
          habitat: "stage",
          roamMode: "roam",
          pointer,
          lure: {
            x: pointer.x,
            y: pointer.y,
            active: lureActive && pointer.active,
          },
          snacks: snacksRef.current,
          particles: particlesRef.current,
          ripples: ripplesRef.current,
          accentColor: SPIRIT_PROFILES[actor.id].signatureColors.primary,
          onEatSnack: (_, eater) => {
            recordSpiritInteraction(eater.id, "feed");
            const pool = SPIRIT_PROFILES[eater.id].feedWhispers;
            setStageWhisper(
              `${SPIRIT_PROFILES[eater.id].name}：${pool[Math.floor(Math.random() * pool.length)]}`,
            );
          },
        });
      }

      stepSpiritEnvironment(
        dt,
        snacksRef.current,
        particlesRef.current,
        ripplesRef.current,
      );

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

      for (const actor of actorsRef.current) {
        drawSpiritActor(ctx, actor, theme, lookAt, timeSec, { xray: xrayMode });
      }

      rafId = window.requestAnimationFrame(animate);
    };

    const startLoop = () => {
      if (!rafId && !document.hidden) {
        lastTs = performance.now();
        rafId = window.requestAnimationFrame(animate);
      }
    };
    const onVis = () => {
      if (!document.hidden) startLoop();
    };
    document.addEventListener("visibilitychange", onVis);
    startLoop();

    return () => {
      ro.disconnect();
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("visibilitychange", onVis);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [inspectedId, stageMode, lureActive, xrayMode]);

  return (
    <div className="spirit-sanctuary-page">
      {/* Section 1: Sanctuary Hero & Split Header */}
      <header className="spirit-hero">
        <div className="spirit-hero-kicker">
          <span className="spirit-hero-dot" aria-hidden="true" />
          <span>程序化仿生造物 · 五大技术版图契约伴读</span>
        </div>
        <h1>灵宠展示柜</h1>
        <p>
          每一只灵宠均由实时物理引擎驱动——没有死板的预渲染 GIF 或静态贴图，只有
          Verlet 柔体绸带、样条脊椎与反向运动学步态。选定契约后，它会在整座博客的留白之间自由游走，并在你阅读不同领域的文章时产生共鸣幻化。
        </p>
      </header>

      {/* Section 2: Interactive Habitat Stage + Active Spirit Inspector */}
      <section className="spirit-stage-shell" aria-label="灵宠实时生态庭院">
        <div className="spirit-stage-main">
          <div className="spirit-stage-toolbar">
            <div className="spirit-view-tabs" role="group" aria-label="庭院检视模式">
              <button
                type="button"
                className={`spirit-tab-btn ${stageMode === "solo" ? "on" : ""}`}
                onClick={() => setStageMode("solo")}
              >
                <span>单宠微距精鉴</span>
              </button>
              <button
                type="button"
                className={`spirit-tab-btn ${stageMode === "sanctuary" ? "on" : ""}`}
                onClick={() => setStageMode("sanctuary")}
              >
                <Layers size={14} aria-hidden="true" />
                <span>五灵同游生态缸</span>
              </button>
            </div>

            <div className="spirit-stage-actions">
              <button
                type="button"
                className="spirit-tool-btn"
                onClick={() => scatterStageSnacks(3)}
              >
                <Sparkles size={14} aria-hidden="true" />
                <span>洒下星芒 (+3)</span>
              </button>
              <button
                type="button"
                className={`spirit-tool-btn ${lureActive ? "is-on" : ""}`}
                onClick={() => setLureActive((v) => !v)}
              >
                <Orbit size={14} aria-hidden="true" />
                <span>引灵光球：{lureActive ? "开" : "关"}</span>
              </button>
              <button
                type="button"
                className="spirit-tool-btn"
                onClick={triggerSignaturePulse}
              >
                <Flame size={14} aria-hidden="true" />
                <span>共鸣灵技</span>
              </button>
              <button
                type="button"
                className={`spirit-tool-btn ${xrayMode ? "is-on" : ""}`}
                onClick={() => setXrayMode((v) => !v)}
                title="显示实时 IK 骨骼关节、样条节点与 Verlet 质点链"
              >
                <Activity size={14} aria-hidden="true" />
                <span>骨骼透视</span>
              </button>
            </div>
          </div>

          <div ref={stageWrapRef} className="spirit-canvas-stage">
            {stageMode === "solo" && canWebGL ? (
              <ThreeSpiritStage
                spiritId={inspectedId}
                mode="showcase"
                className="w-full h-full"
                onWhisper={(txt) => setStageWhisper(txt)}
              />
            ) : (
              <canvas ref={canvasRef} className="spirit-stage-canvas" />
            )}
            <div className="spirit-stage-caption" role="status" aria-live="polite">
              <span>{stageWhisper}</span>
            </div>
          </div>

          {/* Quick Species Selector Strip below Canvas */}
          <div className="spirit-selector-strip" role="group" aria-label="切换检视灵宠">
            {SPIRIT_ORDER.map((id) => {
              const sp = SPIRIT_PROFILES[id];
              const active = inspectedId === id;
              return (
                <button
                  key={id}
                  type="button"
                  className={`spirit-strip-pill ${active ? "on" : ""}`}
                  onClick={() => {
                    setInspectedId(id);
                    if (stageMode === "sanctuary") setStageMode("solo");
                  }}
                >
                  <span
                    className="spirit-strip-dot"
                    style={{ backgroundColor: sp.signatureColors.primary }}
                    aria-hidden="true"
                  />
                  <span>{sp.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Right Inspector & Global Blog Roaming Contract Panel */}
        <aside className="spirit-inspector-card">
          <div className="spirit-inspector-header">
            <div className="spirit-inspector-titles">
              <span
                className="spirit-domain-pill"
                style={{
                  borderColor: inspected.signatureColors.primary,
                  color: inspected.signatureColors.primary,
                }}
              >
                {inspected.domainLabel}
              </span>
              <h2>{inspected.name}</h2>
              <p className="spirit-inspector-sub">
                {inspected.title} · <span>{inspected.nameEn}</span>
              </p>
            </div>
          </div>

          <p className="spirit-inspector-lore">{inspected.lore}</p>

          <div className="spirit-kinematics-box">
            <div className="spirit-kinematics-head">程序化运动学构造</div>
            <div className="spirit-kinematics-tag">{inspected.kinematicsTag}</div>
            <ul>
              {inspected.anatomyNotes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>

          <div className="spirit-affinity-bar-wrap">
            <div className="spirit-affinity-meta">
              <span>契约亲密度 · {inspectedRecord.affinity}%</span>
              <span>
                已投喂 {inspectedRecord.snacksFed} · 抚摸 {inspectedRecord.pats}
              </span>
            </div>
            <div className="spirit-affinity-track">
              <div
                className="spirit-affinity-fill"
                style={{
                  width: `${inspectedRecord.affinity}%`,
                  backgroundColor: inspected.signatureColors.primary,
                }}
              />
            </div>
          </div>

          <div className="spirit-contract-actions">
            <button
              type="button"
              className={`ui-button ui-button-md ${
                isEquipped ? "ui-button-secondary" : "ui-button-primary"
              } spirit-summon-btn`}
              onClick={() => {
                selectSpiritCompanion(inspectedId);
                setStageWhisper(
                  `已与「${inspected.name}」缔结伴读契约！切回任意博客页面即可见它自由巡游 ✦`,
                );
              }}
            >
              <Sparkles size={15} aria-hidden="true" />
              <span>
                {isEquipped
                  ? `已设为本命伴读（${inspected.name}）`
                  : `召唤「${inspected.name}」伴读博客`}
              </span>
            </button>

            {/* Global Blog Behavior Controls */}
            <div className="spirit-global-settings">
              <div className="spirit-setting-group">
                <span className="spirit-setting-label">博客篇目匹配策略</span>
                <div className="spirit-setting-pills">
                  <button
                    type="button"
                    className={snapshot.selectionMode === "auto" ? "on" : ""}
                    onClick={() => setSpiritSelectionMode("auto")}
                  >
                    <Wand2 size={13} aria-hidden="true" />
                    <span>随篇自动共鸣</span>
                  </button>
                  <button
                    type="button"
                    className={snapshot.selectionMode === "manual" ? "on" : ""}
                    onClick={() => {
                      selectSpiritCompanion(inspectedId, { lockGlobal: true });
                    }}
                  >
                    <span>全局锁定此灵宠</span>
                  </button>
                </div>
              </div>

              <div className="spirit-setting-group">
                <span className="spirit-setting-label">全站移动方式</span>
                <div className="spirit-setting-pills">
                  <button
                    type="button"
                    className={snapshot.roamMode === "roam" ? "on" : ""}
                    onClick={() => setSpiritRoamMode("roam")}
                  >
                    <Compass size={13} aria-hidden="true" />
                    <span>自由巡游</span>
                  </button>
                  <button
                    type="button"
                    className={snapshot.roamMode === "perch" ? "on" : ""}
                    onClick={() => setSpiritRoamMode("perch")}
                  >
                    <MapPin size={13} aria-hidden="true" />
                    <span>角落驻留</span>
                  </button>
                  <button
                    type="button"
                    className={snapshot.roamMode === "hidden" ? "on" : ""}
                    onClick={() => setSpiritRoamMode("hidden")}
                  >
                    <EyeOff size={13} aria-hidden="true" />
                    <span>休眠</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </aside>
      </section>

      {/* Section 3: Curated Display Cabinet of All 5 Domain Guardians */}
      <section className="spirit-cabinet-section" aria-label="五大领域守护灵宠图鉴柜">
        <div className="spirit-cabinet-heading">
          <h2>五大技术版图 · 契约灵宠典藏柜</h2>
          <p>
            开启「随篇自动共鸣」后，进入任意一篇技术文章，博客会自动感知该文的领域脉络并唤出对应的守护灵宠；你也可以在页面右下角的契约匣里随时一键切换。
          </p>
        </div>

        <div className="spirit-cabinet-grid">
          {SPIRIT_ORDER.map((id) => {
            const sp = SPIRIT_PROFILES[id];
            const summary = pillarArticles[sp.pillarId] ?? {
              count: 0,
              samples: [],
            };
            const isCurrentDefault = snapshot.manualSpiritId === id;

            return (
              <article
                key={id}
                className={`spirit-cabinet-card ${inspectedId === id ? "is-inspected" : ""}`}
              >
                <div className="spirit-cabinet-top">
                  <div
                    className="spirit-cabinet-portrait"
                    onClick={() => {
                      setInspectedId(id);
                      setStageMode("solo");
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setInspectedId(id);
                        setStageMode("solo");
                        window.scrollTo({ top: 0, behavior: "smooth" });
                      }
                    }}
                    title={`在上方大庭院微距检视 ${sp.name}`}
                  >
                    <SpiritMiniAvatar
                      spiritId={id}
                      width={136}
                      height={102}
                      scale={0.94}
                    />
                  </div>

                  <div className="spirit-cabinet-info">
                    <div className="spirit-cabinet-badges">
                      <span
                        className="spirit-cabinet-pillar"
                        style={{ color: sp.signatureColors.primary }}
                      >
                        {sp.domainLabel}
                      </span>
                      <span className="spirit-cabinet-count">
                        守护 {summary.count} 篇
                      </span>
                    </div>
                    <h3>{sp.name}</h3>
                    <p className="spirit-cabinet-temperament">
                      {sp.title} · {sp.temperament}
                    </p>
                  </div>
                </div>

                <p className="spirit-cabinet-desc">{sp.lore}</p>

                {summary.samples.length > 0 ? (
                  <div className="spirit-cabinet-articles">
                    <span className="spirit-cabinet-articles-label">
                      前往共鸣篇目实测伴读：
                    </span>
                    <div className="spirit-cabinet-links">
                      {summary.samples.map((post) => (
                        <Link
                          key={post.slug}
                          href={`/writing/${post.slug}`}
                          className="spirit-article-link"
                        >
                          <span>↗</span>
                          <span>{post.title}</span>
                        </Link>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="spirit-cabinet-footer">
                  <button
                    type="button"
                    className="ui-button ui-button-sm ui-button-outline"
                    onClick={() => {
                      setInspectedId(id);
                      setStageMode("solo");
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                  >
                    微距鉴赏
                  </button>
                  <button
                    type="button"
                    className={`ui-button ui-button-sm ${
                      isCurrentDefault ? "ui-button-secondary" : "ui-button-primary"
                    }`}
                    onClick={() => selectSpiritCompanion(id)}
                  >
                    {isCurrentDefault ? "当前默认伴读 ✦" : "选为伴读灵宠"}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>
    </div>
  );
}
