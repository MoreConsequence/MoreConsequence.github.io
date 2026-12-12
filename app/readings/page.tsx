import type { Metadata } from "next";
import Link from "next/link";
import { getPostSources } from "@/lib/content/posts";
import { getReadingGroups } from "@/lib/readings/readings";
import type { ReadingLevel } from "@/lib/readings/types";
import styles from "./readings.module.css";

export const metadata: Metadata = {
  title: "外部精读",
  description:
    "技术圈公认好文章的中文精读选目：Go 运行时与并发、基础设施、分布式系统、AI 与 LLM 工程。每条都核对过原文、作者与出处。",
};

const levelClass: Record<ReadingLevel, string> = {
  必读: styles.levelMust,
  进阶: styles.levelNext,
  延伸: styles.levelMore,
};

function pad(value: number) {
  return String(value).padStart(2, "0");
}

function formatPublishedAt(value: string) {
  return value.replaceAll("-", ".");
}

export default function ReadingsPage() {
  const groups = getReadingGroups();
  const readings = groups.flatMap((group) => group.items);
  const postTitles = new Map(
    getPostSources("production").map((post) => [post.slug, post.meta.title]),
  );

  return (
    <div className={`fn-home ${styles.page}`}>
      <header className="fn-masthead">
        <div className="fn-masthead-brand">
          <p className="fn-masthead-kicker">
            外部精读 · Outside Reading
          </p>
          <h1 className="fn-masthead-wordmark">外部精读</h1>
          <p className="fn-masthead-tagline">
            不闭门造车：把技术圈公认的好文章读薄，再带回本站。
          </p>
        </div>
        <dl className="fn-masthead-meta">
          <div>
            <dt>选目</dt>
            <dd>{readings.length} 篇</dd>
          </div>
          <div>
            <dt>主题</dt>
            <dd>{groups.length} 组</dd>
          </div>
          <div>
            <dt>编选</dt>
            <dd>2026.12</dd>
          </div>
        </dl>
      </header>

      <p className={styles.standfirst}>
        这里不放链接农场。每条选目都实际打开过原文，核对作者、站点与发布时间，再用中文说清它到底解决了什么问题。热度只写查得到的公开信号；查不到强信号时，就写站点与作者本身的分量。
      </p>

      <nav className={styles.topicNav} aria-label="精读主题">
        {groups.map((group, index) => (
          <a key={group.topic.id} href={`#topic-${group.topic.id}`}>
            <span>{pad(index + 1)}</span>
            {group.topic.name}
            <small>{group.items.length} 篇</small>
          </a>
        ))}
      </nav>

      {groups.map((group, topicIndex) => (
        <section
          key={group.topic.id}
          id={`topic-${group.topic.id}`}
          className={styles.topic}
          aria-labelledby={`topic-${group.topic.id}-title`}
        >
          <div className={`fn-contents-head ${styles.topicHead}`}>
            <h2 id={`topic-${group.topic.id}-title`}>{group.topic.name}</h2>
            <span>
              {pad(topicIndex + 1)} · {group.topic.nameEn} ·{" "}
              {group.items.length} 篇
            </span>
          </div>
          <p className={styles.topicBlurb}>{group.topic.blurb}</p>

          {group.items.length > 0 ? (
            <ol className={styles.list}>
              {group.items.map((item, index) => {
                const related = item.relateTo
                  .map((slug) => ({
                    slug,
                    title: postTitles.get(slug),
                  }))
                  .filter(
                    (entry): entry is { slug: string; title: string } =>
                      Boolean(entry.title),
                  );

                return (
                  <li key={item.id} className={styles.item}>
                    <div className={styles.itemTop}>
                      <span className={styles.num}>{pad(index + 1)}</span>
                      <span
                        className={`${styles.level} ${levelClass[item.level]}`}
                      >
                        {item.level}
                      </span>
                      <span className={styles.meta}>
                        {item.author} · {item.site} ·{" "}
                        <time dateTime={item.publishedAt}>
                          {formatPublishedAt(item.publishedAt)}
                        </time>
                      </span>
                      <span className={styles.heat}>{item.heat}</span>
                    </div>

                    <h3 className={styles.title}>
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {item.title}
                        <span className={styles.titleArrow} aria-hidden="true">
                          ↗
                        </span>
                      </a>
                    </h3>

                    <p className={styles.summary}>{item.summary}</p>

                    <p className={styles.takeaway}>
                      <span>读完得到</span>
                      {item.takeaway}
                    </p>

                    <div className={styles.itemFoot}>
                      <a
                        className={styles.original}
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        原文 →
                      </a>
                      {related.length > 0 ? (
                        <span className={styles.relate}>
                          本站呼应 →
                          {related.map((entry) => (
                            <Link
                              key={entry.slug}
                              href={`/writing/${entry.slug}`}
                            >
                              {entry.title}
                            </Link>
                          ))}
                        </span>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className={styles.empty}>
              <span>待补</span>
              本批次暂未收录，后续批次从这一组继续。
            </p>
          )}
        </section>
      ))}

      <p className={styles.note}>
        选目说明：所有条目均实际抓取原文核对标题、作者与发布时间；heat
        为公开可查的 Hacker News 分数与评论数，查不到强信号的条目标注来源本身的分量。中文提炼由本站完成，不代表原文作者观点。
      </p>
    </div>
  );
}
