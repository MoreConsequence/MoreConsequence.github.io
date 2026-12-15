import Link from "next/link";
import { getPostSources } from "@/lib/content/posts";
import { estimateReadingMinutes } from "@/components/post/post-card";
import { seriesHref } from "@/lib/site-links";

function formatDate(value: string) {
  return value.replaceAll("-", ".");
}

export default function Home() {
  const posts = getPostSources();
  const latest = posts.slice(0, 20);

  return (
    <div className="home-page">
      <header className="home-intro">
        <h1>边界笔记</h1>
        <p>在复杂系统里，寻找清晰的边界。</p>
      </header>

      <section className="home-latest" aria-labelledby="latest-title">
        <div className="section-head">
          <h2 id="latest-title">最新文章</h2>
          <Link href="/writing">全部文章 →</Link>
        </div>
        <ol className="home-post-list">
          {latest.map((post) => (
            <li key={post.slug} className="home-post-item">
              <h3 className="home-post-title">
                <Link href={`/writing/${post.slug}`}>{post.meta.title}</Link>
              </h3>
              <p className="home-post-desc">{post.meta.description}</p>
              <div className="post-meta-row">
                <time dateTime={post.meta.publishedAt}>
                  {formatDate(post.meta.publishedAt)}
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
    </div>
  );
}
