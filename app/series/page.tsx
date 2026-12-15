import type { Metadata } from "next";
import Link from "next/link";
import { getPostSources } from "@/lib/content/posts";
import { collectSeriesByPillar } from "@/lib/content/series";
import { seriesHref } from "@/lib/site-links";

export const metadata: Metadata = {
  title: "文章系列",
  description: "按技术领域浏览循序渐进的系统化系列专栏。",
};

export default function SeriesPage() {
  const posts = getPostSources();
  const pillarGroups = collectSeriesByPillar(posts);

  return (
    <div className="series-hub-page">
      <header className="page-intro">
        <h1>系列</h1>
        <p>
          一篇文章解决一个具体问题，一个系列穿透一个工程领域。
        </p>
      </header>

      <div className="series-groups">
        {pillarGroups.map((group) => (
          <section key={group.pillar.id} id={group.pillar.id} className="series-group">
            <h2 className="series-group-title">
              {group.pillar.name}
              <span>{group.series.length} 个系列 · {group.totalPosts} 篇</span>
            </h2>
            <ul className="series-list">
              {group.series.map((item) => (
                <li key={item.name}>
                  <Link href={seriesHref(item.name)}>
                    <span className="series-name">{item.name}</span>
                    <span className="series-meta">
                      {item.count} 篇 · {item.latestPublishedAt.replaceAll("-", ".")}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
