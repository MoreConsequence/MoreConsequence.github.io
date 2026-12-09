import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SpiritShowcasePage from "@/app/pets/page";
import { SiteHeader } from "@/components/site/site-header";
import { ArticleSpiritPerch } from "@/components/spirits/article-spirit-bridge";
import { SpiritCompanionRoot } from "@/components/spirits/spirit-companion-root";
import { ThemeProvider } from "@/components/theme/theme-provider";
import {
  matchSpiritForArticle,
  SPIRIT_ORDER,
  SPIRIT_PROFILES,
} from "@/lib/spirits/catalog";
import {
  createSpiritActor,
  sampleSmoothSpline,
  solveTwoBoneIK,
  stepSpiritActor,
  type SpiritParticle,
  type SpiritRipple,
  type StarlightSnack,
} from "@/lib/spirits/kinematics";
import {
  getSpiritSnapshot,
  selectSpiritCompanion,
  setArticleSpiritContext,
  setSpiritRoamMode,
  setSpiritSelectionMode,
} from "@/lib/spirits/store";

describe("spirit familiar matching & kinematics", () => {
  it("matches every blog technical domain to its dedicated guardian spirit", () => {
    const llmCtx = matchSpiritForArticle({
      slug: "llm-01-kv-cache-paged-attention",
      title: "KV Cache 与 PagedAttention",
      tags: ["LLM", "vLLM"],
    });
    expect(llmCtx.matchedSpiritId).toBe("aurelia");
    expect(llmCtx.resonanceWhisper).toContain("KV");

    const raftCtx = matchSpiritForArticle({
      slug: "consensus-01-raft-state-machine-replication",
      title: "深入 Raft 共识内核",
      tags: ["Raft", "分布式系统"],
    });
    expect(raftCtx.matchedSpiritId).toBe("owl");
    expect(raftCtx.resonanceWhisper).toContain("Quorum");

    const ebpfCtx = matchSpiritForArticle({
      slug: "ebpf-01-verifier-and-jit",
      title: "eBPF 验证器与内核态探针",
      tags: ["Linux内核", "eBPF"],
    });
    expect(ebpfCtx.matchedSpiritId).toBe("axolotl");

    const sseCtx = matchSpiritForArticle({
      slug: "sse-streaming-gateway-and-backpressure-engineering",
      title: "百万级流式长连接与反压实战",
      tags: ["网络协议"],
    });
    expect(sseCtx.matchedSpiritId).toBe("koi");

    const goCtx = matchSpiritForArticle({
      slug: "go-channel-hchan-cost",
      title: "Go Channel 与 hchan 并发边界",
      tags: ["Go", "系统设计"],
    });
    expect(goCtx.matchedSpiritId).toBe("kitsune");
  });

  it("advances all 5 procedural creatures smoothly without NaN or broken IK", () => {
    for (const id of SPIRIT_ORDER) {
      const actor = createSpiritActor(id, 260, 180, 1);
      const snacks: StarlightSnack[] = [
        {
          id: 1,
          x: 272,
          y: 185,
          vx: 0,
          vy: 0,
          rotation: 0,
          pulse: 0,
          scale: 1,
        },
      ];
      const particles: SpiritParticle[] = [];
      const ripples: SpiritRipple[] = [];
      let ateCount = 0;

      for (let step = 0; step < 30; step++) {
        stepSpiritActor(actor, {
          dt: 0.016,
          time: step * 0.016,
          width: 800,
          height: 500,
          habitat: "viewport",
          roamMode: "roam",
          pointer: { x: 420, y: 240, active: true, overInteractive: false },
          scrollVelocityY: 18,
          snacks,
          particles,
          ripples,
          accentColor: SPIRIT_PROFILES[id].signatureColors.primary,
          onEatSnack: () => {
            ateCount += 1;
          },
        });
      }

      expect(Number.isFinite(actor.x)).toBe(true);
      expect(Number.isFinite(actor.y)).toBe(true);
      expect(ateCount).toBe(1);
      expect(particles.length).toBeGreaterThan(0);

      for (const joint of actor.spine) {
        expect(Number.isFinite(joint.x)).toBe(true);
        expect(Number.isFinite(joint.y)).toBe(true);
      }
      for (const ribbon of actor.ribbons) {
        for (const node of ribbon) {
          expect(Number.isFinite(node.x)).toBe(true);
          expect(Number.isFinite(node.y)).toBe(true);
        }
      }
    }

    const ik = solveTwoBoneIK(100, 100, 118, 114, 14, 14, 1);
    expect(Number.isFinite(ik.elbowX)).toBe(true);
    expect(Number.isFinite(ik.elbowY)).toBe(true);

    const spline = sampleSmoothSpline(
      [
        { x: 0, y: 0 },
        { x: 20, y: 10 },
        { x: 40, y: 0 },
        { x: 20, y: -10 },
      ],
      true,
      3,
    );
    expect(spline.length).toBe(12);
  });

  it("supports per-article auto-resonance, temporary override, and global lock", () => {
    setSpiritSelectionMode("auto");
    setSpiritRoamMode("roam");
    selectSpiritCompanion("kitsune");

    const ctx = matchSpiritForArticle({
      slug: "consensus-01-raft-state-machine-replication",
      title: "Raft 共识",
      tags: ["Raft"],
    });
    setArticleSpiritContext(ctx);
    expect(getSpiritSnapshot().activeSpiritId).toBe("owl");

    // Zero-FOUC SSR pre-renders the exact matched Spirit Familiar for the article
    const perchAutoHtml = renderToStaticMarkup(
      <ArticleSpiritPerch readingProgress={45} defaultContext={ctx} />,
    );
    expect(perchAutoHtml).toContain("星冕共识灵鸮");
    expect(perchAutoHtml).toContain("本篇共鸣灵宠");

    // Manual quick-switch on the current article overrides cleanly
    selectSpiritCompanion("koi");
    expect(getSpiritSnapshot().activeSpiritId).toBe("koi");

    // Global lock keeps chosen spirit even when moving to another article
    selectSpiritCompanion("aurelia", { lockGlobal: true });
    expect(getSpiritSnapshot().selectionMode).toBe("manual");
    expect(getSpiritSnapshot().activeSpiritId).toBe("aurelia");

    // Reset clean state
    setArticleSpiritContext(null);
    setSpiritSelectionMode("auto");
    selectSpiritCompanion("kitsune");
  });

  it("renders the top navigation tab, global dock, and /pets showcase cleanly in SSR", () => {
    const headerHtml = renderToStaticMarkup(
      <ThemeProvider>
        <SiteHeader />
      </ThemeProvider>,
    );
    expect(headerHtml).toContain('href="/pets"');
    expect(headerHtml).toContain("灵宠");

    const rootHtml = renderToStaticMarkup(<SpiritCompanionRoot />);
    expect(rootHtml).toContain("伴读灵宠契约匣");

    const pageHtml = renderToStaticMarkup(<SpiritShowcasePage />);
    expect(pageHtml).toContain("灵宠展示柜");
    expect(pageHtml).toContain("玄墨三尾狐");
    expect(pageHtml).toContain("浮光星核水母");
    expect(pageHtml).toContain("星冕共识灵鸮");
    expect(pageHtml).toContain("星渊六羽龙螈");
    expect(pageHtml).toContain("幻海流纱锦鲤");
  });
});
