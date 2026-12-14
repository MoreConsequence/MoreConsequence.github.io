import Link from "next/link";
import Image from "next/image";
import { getPostSources } from "@/lib/content/posts";
import { getAllPillars, getPostPillarId } from "@/lib/content/taxonomy";
import { estimateReadingMinutes } from "@/components/post/post-card";
import { seriesHref, tagHref } from "@/lib/site-links";

const pillarSummaries = {
  "ai-systems": "从推理引擎到智能体编排，理解计算、上下文与执行的边界。",
  "distributed-systems": "共识、复制与存储引擎：让状态经得起故障。",
  "kernel-performance": "走进调度、内存与 I/O，沿着真实调用路径理解性能。",
  "network-iot": "从协议到设备控制，连接数据平面与云端系统。",
  "architecture-practice": "把机制变成设计判断，把边界落到接口与代码。",
  "template-library": "双盲评审 95+ 放行的范式模板，以及同一范式衍生的深剖长文。",
};

const featuredTags = ["系统设计", "分布式系统", "LLM", "Agent", "Go", "Linux内核", "eBPF", "网络协议", "IoT Platform", "高并发", "数据库", "TypeScript"];

function pad(value: number) {
  return String(value).padStart(2, "0");
}

function formatDate(value: string) {
  return value.replaceAll("-", ".");
}

export default async function Home() {
  const posts = getPostSources();
  const lead = posts[0];
  const contents = posts.slice(0, 8);
  const pillars = getAllPillars();
  const pillarCounts = posts.reduce((acc, post) => {
    const id = getPostPillarId(post.slug, post.meta.series, post.meta.tags);
    acc[id] = (acc[id] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  const seriesIndex = Array.from(
    posts.reduce((map, post) => {
      const name = post.meta.series;
      if (!name) return map;
      const entry = map.get(name) ?? { name, count: 0, latest: post.meta.publishedAt };
      entry.count += 1;
      if (post.meta.publishedAt > entry.latest) entry.latest = post.meta.publishedAt;
      map.set(name, entry);
      return map;
    }, new Map<string, { name: string; count: number; latest: string }>()),
  )
    .map(([, value]) => value)
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  const issue = posts.length;
  const totalSeries = new Set(posts.map((post) => post.meta.series).filter(Boolean)).size;
  const issueDate = lead ? formatDate(lead.meta.publishedAt) : "";
  const leadReading = lead ? estimateReadingMinutes(lead) : 0;

  return (
    <div className="fn-home">
      <header className="fn-masthead">
        <div className="fn-masthead-brand">
          <p className="fn-masthead-kicker">工程手记 · Engineering Field Notes</p>
          <p className="fn-masthead-wordmark">边界笔记</p>
          <p className="fn-masthead-tagline">在复杂系统里，寻找清晰的边界。</p>
        </div>
        <dl className="fn-masthead-meta">
          <div>
            <dt>期号</dt>
            <dd>NO.{issue}</dd>
          </div>
          <div>
            <dt>出版日期</dt>
            <dd>{issueDate}</dd>
          </div>
          <div>
            <dt>订阅</dt>
            <dd>
              <Link href="/rss.xml">RSS</Link>
            </dd>
          </div>
        </dl>
      </header>

      {lead ? (
        <div className="fn-front">
          <section className="fn-lead" aria-labelledby="fn-lead-title">
            <p className="fn-lead-kicker">
              本期主文{lead.meta.series ? ` · ${lead.meta.series}` : lead.meta.tags[0] ? ` · ${lead.meta.tags[0]}` : ""}
            </p>
            <h1 id="fn-lead-title" className="fn-lead-title">
              <Link href={`/writing/${lead.slug}`}>{lead.meta.title}</Link>
            </h1>
            <p className="fn-lead-standfirst">{lead.meta.description}</p>
            <div className="fn-lead-meta">
              <span>边界笔记</span>
              <span>{formatDate(lead.meta.publishedAt)}</span>
              <span>{leadReading} 分钟精读</span>
            </div>
            <Link className="fn-lead-cta" href={`/writing/${lead.slug}`}>
              阅读全文<span aria-hidden="true">→</span>
            </Link>
          </section>

          <aside className="fn-brief" aria-label="本期速览">
            <figure className="fn-plate">
              <Image
                src="/images/boundary-journal-hero.webp"
                alt="边界笔记的工程手记封面"
                width={880}
                height={880}
                priority
                className="fn-plate-image"
              />
              <figcaption>图版 · 工程手记封面</figcaption>
            </figure>

            <div className="fn-brief-block">
              <h2 className="fn-brief-title">系列索引</h2>
              <ul className="fn-series-index">
                {seriesIndex.map((item) => (
                  <li key={item.name}>
                    <Link href={seriesHref(item.name)}>
                      <span>{item.name}</span>
                      <small>{item.count} 篇</small>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>

            <div className="fn-brief-foot">
              <p>
                <strong>{posts.length}</strong> 篇长文 · <strong>{totalSeries}</strong> 个在更系列
              </p>
              <Link href="/writing">全部文章 →</Link>
            </div>
          </aside>
        </div>
      ) : null}

      <section className="fn-contents" aria-labelledby="fn-contents-title">
        <div className="fn-contents-head">
          <h2 id="fn-contents-title">本期目录</h2>
          <span>NO.{issue} · 最近 {contents.length} 篇</span>
        </div>
        <ol className="fn-index">
          {contents.map((post, index) => (
            <li key={post.slug}>
              <Link className="fn-index-row" href={`/writing/${post.slug}`}>
                <span className="fn-index-num">{pad(index + 1)}</span>
                <span className="fn-index-main">
                  <span className="fn-index-title">{post.meta.title}</span>
                  {post.meta.series ? (
                    <span className="fn-index-series">{post.meta.series}</span>
                  ) : null}
                </span>
                <span className="fn-index-time">{estimateReadingMinutes(post)} 分钟</span>
                <span className="fn-index-date">{formatDate(post.meta.publishedAt)}</span>
                <span className="fn-index-arrow" aria-hidden="true">→</span>
              </Link>
            </li>
          ))}
        </ol>
      </section>

      <section className="fn-atlas" aria-labelledby="fn-atlas-title">
        <div className="fn-contents-head">
          <h2 id="fn-atlas-title">技术版图</h2>
          <span>{pillars.length} 个方向 · {posts.length} 篇</span>
        </div>
        <div className="fn-atlas-list">
          {pillars.map((pillar, index) => (
            <Link
              key={pillar.id}
              href={"/writing?pillar=" + pillar.id}
              className="fn-atlas-row"
              data-pillar={pillar.id}
            >
              <span className="fn-atlas-num">{pad(index + 1)}</span>
              <span className="fn-atlas-body">
                <span className="fn-atlas-name">{pillar.name}</span>
                <span className="fn-atlas-desc">{pillarSummaries[pillar.id]}</span>
              </span>
              <span className="fn-atlas-topics">
                {pillar.keyTopics.slice(0, 3).map((topic) => (
                  <span key={topic}>{topic}</span>
                ))}
              </span>
              <span className="fn-atlas-count">{pillarCounts[pillar.id] ?? 0} 篇</span>
              <span className="fn-atlas-arrow" aria-hidden="true">→</span>
            </Link>
          ))}
        </div>
      </section>

      <section className="fn-topics" aria-labelledby="fn-topics-title">
        <div className="fn-contents-head">
          <h2 id="fn-topics-title">从一个主题开始</h2>
        </div>
        <div className="fn-topic-links">
          {featuredTags.map((tag) => (
            <Link key={tag} href={tagHref(tag)}>
              {tag}
            </Link>
          ))}
        </div>
      </section>
    </div>
  );
}
