"use client";

import { useMemo, useState, useTransition, useRef, useEffect } from "react";
import Link from "next/link";
import { Search, X } from "lucide-react";
import type { CompiledPost, PostSource, PostSummary } from "@/lib/content/types";
import { PILLARS, type PillarId, getPostPillarId } from "@/lib/content/taxonomy";
import { groupPostsByYear } from "./post-list";
import { estimateReadingMinutes } from "./post-card";
import { seriesHref } from "@/lib/site-links";

type ListPost = PostSource | CompiledPost | PostSummary;

const PAGE_SIZE = 24;

const PILLAR_ORDER: { id: "all" | PillarId; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "ai-systems", label: "大模型与智能体" },
  { id: "distributed-systems", label: "分布式与存储" },
  { id: "kernel-performance", label: "内核与底层" },
  { id: "network-iot", label: "网络协议与云网" },
  { id: "architecture-practice", label: "系统设计与架构" },
  { id: "template-library", label: "精品范式文库" },
];

export function WritingArchive({ posts }: { posts: ListPost[] }) {
  const [activePillar, setActivePillar] = useState<"all" | PillarId>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [, startTransition] = useTransition();

  // Topic links from the home page survive the static-export navigation.
  useEffect(() => {
    const pillar = new URLSearchParams(window.location.search).get("pillar");
    if (pillar && Object.hasOwn(PILLARS, pillar)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setActivePillar(pillar as PillarId);
    }
  }, []);

  // 全局 '/' 键快速聚焦搜索栏
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "/" &&
        document.activeElement?.tagName !== "INPUT" &&
        document.activeElement?.tagName !== "TEXTAREA"
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const postPillarMap = useMemo(() => {
    const map = new Map<string, PillarId>();
    for (const post of posts) {
      map.set(
        post.slug,
        getPostPillarId(post.slug, post.meta.series, post.meta.tags),
      );
    }
    return map;
  }, [posts]);

  const pillarCounts = useMemo(() => {
    const counts: Record<string, number> = { all: posts.length };
    for (const pillarId of Object.keys(PILLARS)) {
      counts[pillarId] = 0;
    }
    for (const post of posts) {
      const p = postPillarMap.get(post.slug);
      if (p) counts[p] = (counts[p] || 0) + 1;
    }
    return counts;
  }, [posts, postPillarMap]);

  const filteredPosts = useMemo(() => {
    let result = posts;

    if (activePillar !== "all") {
      result = result.filter(
        (post) => postPillarMap.get(post.slug) === activePillar,
      );
    }

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      result = result.filter((post) => {
        return (
          post.meta.title.toLowerCase().includes(q) ||
          post.meta.description.toLowerCase().includes(q) ||
          (post.meta.series && post.meta.series.toLowerCase().includes(q)) ||
          post.meta.tags.some((t) => t.toLowerCase().includes(q))
        );
      });
    }

    return result;
  }, [posts, activePillar, searchQuery, postPillarMap]);

  const displayedPosts = useMemo(
    () => filteredPosts.slice(0, visibleCount),
    [filteredPosts, visibleCount],
  );

  const groups = useMemo(() => groupPostsByYear(displayedPosts), [displayedPosts]);
  const hasMore = visibleCount < filteredPosts.length;
  const remainingCount = filteredPosts.length - visibleCount;
  const currentPillarInfo = activePillar !== "all" ? PILLARS[activePillar] : null;

  return (
    <div className="listing-page">
      <div className="pillar-filter" role="tablist" aria-label="按技术领域筛选">
        {PILLAR_ORDER.map((tab) => {
          const count = pillarCounts[tab.id] ?? 0;
          const isActive = activePillar === tab.id;
          return (
            <button
              key={tab.id}
              role="tab"
              aria-selected={isActive}
              className={`pillar-filter-btn ${isActive ? "active" : ""}`}
              onClick={() => {
                startTransition(() => {
                  setActivePillar(tab.id);
                  setVisibleCount(PAGE_SIZE);
                });
              }}
            >
              {tab.label}
              <span className="pillar-filter-count">{count}</span>
            </button>
          );
        })}
      </div>

      <div className="listing-toolbar">
        <p className="listing-summary">
          {currentPillarInfo
            ? `${currentPillarInfo.description} 共 ${filteredPosts.length} 篇。`
            : `共 ${posts.length} 篇，按时间由新到旧排列。`}
        </p>
        <div className="listing-search">
          <span className="listing-search-icon" aria-hidden="true">
            <Search size={15} />
          </span>
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setVisibleCount(PAGE_SIZE);
            }}
            placeholder="搜索标题、摘要或标签…"
            aria-label="在当前列表中搜索"
          />
          {searchQuery ? (
            <button
              type="button"
              className="listing-search-clear"
              onClick={() => {
                setSearchQuery("");
                setVisibleCount(PAGE_SIZE);
                searchInputRef.current?.focus();
              }}
              aria-label="清空搜索"
            >
              <X size={14} />
            </button>
          ) : null}
        </div>
      </div>

      {filteredPosts.length === 0 ? (
        <div className="empty-state">
          <p>未找到匹配的文章。</p>
          {searchQuery ? (
            <button
              type="button"
              className="button-primary"
              onClick={() => {
                setSearchQuery("");
                setVisibleCount(PAGE_SIZE);
              }}
            >
              清空搜索
            </button>
          ) : null}
        </div>
      ) : (
        <>
          <div className="year-groups">
            {groups.map((group) => (
              <section className="year-group" key={group.year}>
                <h2 className="year-heading">
                  {group.year}
                  <span>{group.posts.length} 篇</span>
                </h2>
                <ol className="post-rows">
                  {group.posts.map((post) => (
                    <li className="post-row" key={post.slug}>
                      <h3 className="post-row-title">
                        <Link href={`/writing/${post.slug}`}>
                          {post.meta.title}
                        </Link>
                      </h3>
                      <p className="post-row-desc">{post.meta.description}</p>
                      <div className="post-meta-row">
                        <time dateTime={post.meta.publishedAt}>
                          {post.meta.publishedAt.replaceAll("-", ".")}
                        </time>
                        <span>{estimateReadingMinutes(post)} 分钟</span>
                        {post.meta.series ? (
                          <Link href={seriesHref(post.meta.series)}>
                            {post.meta.series}
                          </Link>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ol>
              </section>
            ))}
          </div>

          {hasMore ? (
            <div className="listing-more">
              <button
                type="button"
                className="load-more-btn"
                onClick={() =>
                  setVisibleCount((prev) =>
                    Math.min(filteredPosts.length, prev + PAGE_SIZE),
                  )
                }
              >
                加载更多（剩余 {remainingCount} 篇）
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
