"use client";

import { useEffect } from "react";
import Link from "next/link";
import { Sparkles } from "lucide-react";
import {
  matchSpiritForArticle,
  SPIRIT_ORDER,
  SPIRIT_PROFILES,
} from "@/lib/spirits/catalog";
import type { ArticleSpiritContext } from "@/lib/spirits/types";
import {
  dispatchSpiritCommand,
  selectSpiritCompanion,
  setArticleSpiritContext,
  setSpiritReadingProgress,
  useSpiritStore,
} from "@/lib/spirits/store";
import { SpiritMiniAvatar } from "./spirit-mini-avatar";

interface ArticleSpiritBridgeProps {
  slug: string;
  title: string;
  series?: string;
  tags: string[];
}

/**
 * Mounted on every ArticlePage (/writing/[slug]) to bind the post's technical pillar & topic
 * to its matched Spirit Familiar in the global roaming companion system.
 */
export function ArticleSpiritBridge({
  slug,
  title,
  series,
  tags,
}: ArticleSpiritBridgeProps) {
  useEffect(() => {
    const ctx = matchSpiritForArticle({ slug, title, series, tags });
    setArticleSpiritContext(ctx);
    return () => {
      setArticleSpiritContext(null);
    };
  }, [slug, title, series, tags]);

  return null;
}

/**
 * Sidebar companion card inside ArticleSidebar (.rail-mascot-perch):
 * Shows the active Spirit Familiar portrait, article resonance reason, reading progress sync,
 * and 1-click spirit switcher right in the article rail.
 */
export function ArticleSpiritPerch({
  readingProgress = 0,
  defaultContext,
}: {
  readingProgress?: number;
  defaultContext?: ArticleSpiritContext;
}) {
  const snapshot = useSpiritStore();
  const effectiveContext = snapshot.articleContext ?? defaultContext ?? null;
  const resolvedId =
    snapshot.selectionMode === "manual"
      ? snapshot.manualSpiritId
      : snapshot.articleOverrideId ??
        effectiveContext?.matchedSpiritId ??
        snapshot.activeSpiritId;
  const activeSpirit = SPIRIT_PROFILES[resolvedId];
  const matchedId = effectiveContext?.matchedSpiritId;
  const isMatched = matchedId === resolvedId;

  useEffect(() => {
    setSpiritReadingProgress(readingProgress);
  }, [readingProgress]);

  return (
    <div className="article-spirit-card" aria-label="本文伴读灵宠栖息台">
      <div className="article-spirit-top">
        <span className="article-spirit-badge">
          <span
            className="article-spirit-dot"
            style={{ backgroundColor: activeSpirit.signatureColors.primary }}
            aria-hidden="true"
          />
          <span>{isMatched ? "本篇共鸣灵宠" : "当前伴读灵宠"}</span>
        </span>
        <Link href="/pets" className="article-spirit-more" title="打开灵宠展示柜">
          展示柜 ↗
        </Link>
      </div>

      <div className="article-spirit-stage-row">
        <button
          type="button"
          className="article-spirit-portrait-btn"
          onClick={() => dispatchSpiritCommand({ type: "beckon" })}
          title="点击呼唤全屏巡游灵宠飞到身旁"
          aria-label={`呼唤${activeSpirit.name}到身旁`}
        >
          <SpiritMiniAvatar
            spiritId={activeSpirit.id}
            width={92}
            height={68}
            scale={0.76}
          />
        </button>

        <div className="article-spirit-meta">
          <strong>{activeSpirit.name}</strong>
          <small>
            {isMatched && effectiveContext
              ? effectiveContext.resonanceReason
              : activeSpirit.title}
          </small>
        </div>
      </div>

      <div className="article-spirit-bar">
        <div
          className="article-spirit-dots"
          role="group"
          aria-label="切换本篇伴读灵宠"
        >
          {SPIRIT_ORDER.map((id) => {
            const sp = SPIRIT_PROFILES[id];
            const on = id === resolvedId;
            return (
              <button
                key={id}
                type="button"
                className={`article-spirit-swatch ${on ? "on" : ""}`}
                onClick={() => selectSpiritCompanion(id)}
                title={`切换为：${sp.name}（${sp.domainLabel}）`}
                aria-label={`切换伴读灵宠为${sp.name}`}
                aria-pressed={on}
              >
                <span
                  style={{ backgroundColor: sp.signatureColors.primary }}
                  aria-hidden="true"
                />
              </button>
            );
          })}
        </div>

        <button
          type="button"
          className="article-spirit-feed"
          onClick={() => dispatchSpiritCommand({ type: "drop-snacks", count: 2 })}
          title="在页面洒下星芒晶块投喂灵宠"
        >
          <Sparkles size={12} aria-hidden="true" />
          <span>投喂</span>
        </button>
      </div>
    </div>
  );
}
