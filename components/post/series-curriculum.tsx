import Link from "next/link";
import type { CompiledPost, PostSource } from "@/lib/content/types";
import { tagHref } from "@/lib/site-links";

type ListPost = PostSource | CompiledPost;

function estimateReadingMinutes(post: ListPost) {
  if ("readingTimeMinutes" in post) {
    return post.readingTimeMinutes;
  }
  return Math.max(1, Math.ceil(post.body.length / 500));
}

export function SeriesCurriculum({
  seriesName,
  posts,
}: {
  seriesName: string;
  posts: ListPost[];
}) {
  if (posts.length === 0) {
    return (
      <div className="empty-state">
        <p>《{seriesName}》暂时还没有文章。</p>
      </div>
    );
  }

  return (
    <ol className="series-curriculum-list">
      {posts.map((post, index) => {
        const chapterNum = String(index + 1).padStart(2, "0");

        return (
          <li key={post.slug} className="series-curriculum-item">
            <span className="series-curriculum-index" aria-hidden="true">
              {chapterNum}
            </span>
            <div className="series-curriculum-body">
              <h2 className="series-curriculum-title">
                <Link href={`/writing/${post.slug}`}>{post.meta.title}</Link>
              </h2>
              <p className="series-curriculum-desc">{post.meta.description}</p>
              <div className="post-meta-row">
                <time dateTime={post.meta.publishedAt}>
                  {post.meta.publishedAt.replaceAll("-", ".")}
                </time>
                <span>{estimateReadingMinutes(post)} 分钟</span>
                {post.meta.tags.slice(0, 4).map((tag) => (
                  <Link key={tag} href={tagHref(tag)}>
                    {tag}
                  </Link>
                ))}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
