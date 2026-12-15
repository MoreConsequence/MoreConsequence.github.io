import type { Metadata } from "next";
import { getPostSources } from "@/lib/content/posts";
import { collectTags } from "@/lib/content/tags";
import { TagsExplorer } from "@/components/tags/tags-explorer";

export const metadata: Metadata = {
  title: "主题标签",
  description: "沿着技术主题与核心领域浏览全部长文，支持即时搜索与频次过滤。",
};

export default function TagsPage() {
  const posts = getPostSources();
  const allTags = collectTags(posts);

  return (
    <div className="tags-page">
      <header className="page-intro">
        <h1>标签</h1>
        <p>从技术主题切入，跨越单一时间线浏览全部文章。</p>
      </header>
      <TagsExplorer allTags={allTags} />
    </div>
  );
}
