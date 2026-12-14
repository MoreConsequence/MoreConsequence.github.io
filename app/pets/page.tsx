import type { Metadata } from "next";
import {
  SpiritShowcaseClient,
  type PillarArticleSummary,
} from "@/components/spirits/spirit-showcase-client";
import { getPostSources } from "@/lib/content/posts";
import { getPostPillarId, type PillarId } from "@/lib/content/taxonomy";

export const metadata: Metadata = {
  title: "灵宠展示柜",
  description:
    "由实时反向运动学与 Verlet 柔体物理引擎驱动的全站技术版图伴读灵宠：可在博客留白间自由巡游，并随每篇文章的主题自动共鸣幻化。",
};

export default function SpiritShowcasePage() {
  const posts = getPostSources();

  const pillarArticles: Record<PillarId, PillarArticleSummary> = {
    "ai-systems": { count: 0, samples: [] },
    "distributed-systems": { count: 0, samples: [] },
    "kernel-performance": { count: 0, samples: [] },
    "network-iot": { count: 0, samples: [] },
    "architecture-practice": { count: 0, samples: [] },
    "template-library": { count: 0, samples: [] },
  };

  for (const post of posts) {
    const pillarId = getPostPillarId(post.slug, post.meta.series, post.meta.tags);
    const bucket = pillarArticles[pillarId];
    bucket.count += 1;
    if (bucket.samples.length < 2) {
      bucket.samples.push({
        slug: post.slug,
        title: post.meta.title,
      });
    }
  }

  return <SpiritShowcaseClient pillarArticles={pillarArticles} />;
}
