import type { Metadata } from "next";
import { getPostSources } from "@/lib/content/posts";
import { getReadingGroups } from "@/lib/readings/readings";
import { ReadingsExplorer } from "./readings-explorer";
import styles from "./readings.module.css";

export const metadata: Metadata = {
  title: "外部精读",
  description:
    "按来源分栏的技术精读选目：Go 官方、Hacker News 精选、工程博客、分布式系统经典与 LLM 论文。每条都核对过原文、作者与出处。",
};

export default function ReadingsPage() {
  const groups = getReadingGroups();
  const readings = groups.flatMap((group) => group.items);
  const postTitles = Object.fromEntries(
    getPostSources("production").map((post) => [post.slug, post.meta.title]),
  );

  return (
    <div className={`readings-page ${styles.page}`}>
      <header className="page-intro">
        <h1>外部精读</h1>
        <p>
          把技术圈公认的好文章读薄，再带回本站。共 {readings.length} 篇，来自 {groups.length} 个来源。
        </p>
      </header>

      <p className={styles.standfirst}>
        这里不放链接农场。先按来源分栏：Go 官方、HN 精选、工程博客、分布式经典与 LLM
        论文；每个来源 3–8 篇，主题标签只在栏内做二次筛选。每条选目都实际打开过原文，核对作者、站点与发布时间，再用中文说清它到底解决了什么问题。
      </p>

      <ReadingsExplorer groups={groups} postTitles={postTitles} />

      <p className={styles.note}>
        选目说明：来源栏表示这批文章从哪里被筛出；同一篇文章可能同时有 HN
        热度，但只归入一个来源，避免重复。所有条目均实际抓取原文核对标题、作者与发布时间；heat
        为公开可查的 Hacker News / Lobsters 分数与评论数，查不到强信号的条目标注来源本身的分量。候选聚合脚本只写入
        content/readings/_inbox.json，不自动发布。中文提炼由本站完成，不代表原文作者观点。
      </p>
    </div>
  );
}
