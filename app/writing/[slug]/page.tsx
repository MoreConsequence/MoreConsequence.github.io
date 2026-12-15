import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArticleBody } from "@/components/post/article-body";
import { ReadingProgress } from "@/components/post/reading-progress";
import { KeyboardNavigation } from "@/components/post/keyboard-navigation";
import { getPostBySlug, getPostSources } from "@/lib/content/posts";
import { getPostsForSeries } from "@/lib/content/series";
import { getPostPillar } from "@/lib/content/taxonomy";
import { seriesHref } from "@/lib/site-links";
import {
  getArticleNeighbors,
  getRelatedPosts,
} from "@/lib/content/related";

type PageProps = {
  params: Promise<{ slug: string }>;
};

export async function generateStaticParams() {
  return getPostSources().map((post) => ({ slug: post.slug }));
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const post = getPostSources().find((item) => item.slug === slug);
  if (!post) return {};

  return {
    title: post.meta.title,
    description: post.meta.description,
    alternates: {
      canonical: `/writing/${post.slug}`,
    },
    openGraph: {
      type: "article",
      title: post.meta.title,
      description: post.meta.description,
      publishedTime: post.meta.publishedAt,
      modifiedTime: post.meta.updatedAt,
      tags: post.meta.tags,
      images: ["/og.png"],
    },
  };
}

export default async function ArticlePage({ params }: PageProps) {
  const { slug } = await params;
  const post = await getPostBySlug(slug);

  if (!post) notFound();

  const allPosts = getPostSources();
  const pillar = getPostPillar(post);
  const seriesPosts = post.meta.series
    ? getPostsForSeries(allPosts, post.meta.series)
    : [];
  const isSeries = seriesPosts.length > 1;
  const currentSeriesIndex = isSeries
    ? seriesPosts.findIndex((item) => item.slug === slug)
    : -1;
  const prevChapter = isSeries && currentSeriesIndex > 0
    ? seriesPosts[currentSeriesIndex - 1]
    : undefined;
  const nextChapter = isSeries && currentSeriesIndex >= 0 && currentSeriesIndex < seriesPosts.length - 1
    ? seriesPosts[currentSeriesIndex + 1]
    : undefined;

  // 非系列文章走通用按发布时间翻页
  const neighbors = !isSeries ? getArticleNeighbors(allPosts, slug) : { newer: undefined, older: undefined };
  const related = getRelatedPosts(allPosts, post, 3);

  return (
    <>
      <ReadingProgress />
      <KeyboardNavigation />
      <article className="article-page">
        <header className="article-head">
          <Link href="/writing" className="back-link">
            ← 文章列表
          </Link>
          <div className="article-kicker">
            <Link href={`/writing?pillar=${pillar.id}`}>{pillar.name}</Link>
            {post.meta.series ? (
              <>
                <span aria-hidden="true">/</span>
                <Link href={seriesHref(post.meta.series)}>
                  {post.meta.series}
                  {isSeries ? ` · ${currentSeriesIndex + 1}/${seriesPosts.length}` : ""}
                </Link>
              </>
            ) : null}
          </div>
          <h1 className="article-title">{post.meta.title}</h1>
          <p className="article-deck">{post.meta.description}</p>
          <div className="article-meta">
            <time dateTime={post.meta.publishedAt}>
              {post.meta.publishedAt.replaceAll("-", ".")}
            </time>
            <span aria-hidden="true">·</span>
            <span>{post.readingTimeMinutes} 分钟阅读</span>
            {post.meta.updatedAt ? (
              <>
                <span aria-hidden="true">·</span>
                <span>更新于 {post.meta.updatedAt.replaceAll("-", ".")}</span>
              </>
            ) : null}
          </div>
        </header>

        {post.toc.length > 0 ? (
          <details className="article-toc">
            <summary>本文目录</summary>
            <ol>
              {post.toc.map((item) => (
                <li key={item.id} data-depth={item.depth}>
                  <a href={`#${item.id}`}>{item.title}</a>
                </li>
              ))}
            </ol>
          </details>
        ) : null}

        <div className="article-content">
          <ArticleBody html={post.html} />
        </div>

        <nav className="article-neighbors" aria-label="相邻文章">
          <div className="neighbor-cell">
            {isSeries ? (
              prevChapter ? (
                <Link href={`/writing/${prevChapter.slug}`}>
                  <small>上一章 · 第 {String(currentSeriesIndex).padStart(2, "0")} 篇</small>
                  <span>{prevChapter.meta.title}</span>
                  <time>{prevChapter.meta.publishedAt.replaceAll("-", ".")}</time>
                </Link>
              ) : null
            ) : neighbors.newer ? (
              <Link href={`/writing/${neighbors.newer.slug}`}>
                <small>上一篇</small>
                <span>{neighbors.newer.meta.title}</span>
                <time>{neighbors.newer.meta.publishedAt.replaceAll("-", ".")}</time>
              </Link>
            ) : null}
          </div>
          <div className="neighbor-cell">
            {isSeries ? (
              nextChapter ? (
                <Link href={`/writing/${nextChapter.slug}`}>
                  <small>下一章 · 第 {String(currentSeriesIndex + 2).padStart(2, "0")} 篇</small>
                  <span>{nextChapter.meta.title}</span>
                  <time>{nextChapter.meta.publishedAt.replaceAll("-", ".")}</time>
                </Link>
              ) : null
            ) : neighbors.older ? (
              <Link href={`/writing/${neighbors.older.slug}`}>
                <small>下一篇</small>
                <span>{neighbors.older.meta.title}</span>
                <time>{neighbors.older.meta.publishedAt.replaceAll("-", ".")}</time>
              </Link>
            ) : null}
          </div>
        </nav>

        {related.length ? (
          <section className="related-posts">
            <h2>继续阅读</h2>
            <ul>
              {related.map((item) => (
                <li key={item.slug}>
                  <Link href={`/writing/${item.slug}`}>{item.meta.title}</Link>
                  <time>{item.meta.publishedAt.replaceAll("-", ".")}</time>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </article>
    </>
  );
}
