import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SeriesCurriculum } from "@/components/post/series-curriculum";
import { getPostSources } from "@/lib/content/posts";
import { collectSeries, decodeSeries, getPostsForSeries } from "@/lib/content/series";
import { encodeRouteSegment } from "@/lib/site-links";

type PageProps = {
  params: Promise<{ series: string }>;
};

export async function generateStaticParams() {
  const series = collectSeries(getPostSources());
  return series.map((item) => ({ series: encodeRouteSegment(item.name) }));
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const name = decodeSeries((await params).series);
  return {
    title: `${name} 系列`,
    description: `按阅读顺序浏览「${name}」系列的全部文章。`,
  };
}

export default async function SeriesDetailPage({ params }: PageProps) {
  const name = decodeSeries((await params).series);
  const posts = getPostsForSeries(getPostSources(), name);

  if (!posts.length) notFound();

  return (
    <div className="archive-page series-detail-page">
      <header className="page-intro">
        <p className="eyebrow">系列 · {posts.length} 篇</p>
        <h1>{name}</h1>
        <p>按阅读顺序排列的完整目录。</p>
      </header>
      <SeriesCurriculum seriesName={name} posts={posts} />
    </div>
  );
}
