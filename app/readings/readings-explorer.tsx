"use client";

import Link from "next/link";
import { useId, useRef, useState } from "react";
import type { Reading } from "@/lib/readings/schema";
import {
  READING_TOPICS,
  type ReadingLevel,
  type ReadingSourceConfig,
  type ReadingSourceId,
  type ReadingTopicId,
} from "@/lib/readings/types";
import styles from "./readings.module.css";

type ReadingGroup = {
  source: ReadingSourceConfig;
  items: Reading[];
};

type ReadingsExplorerProps = {
  groups: ReadingGroup[];
  postTitles: Record<string, string>;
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

export function ReadingsExplorer({
  groups,
  postTitles,
}: ReadingsExplorerProps) {
  const idBase = useId().replaceAll(":", "");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [activeSource, setActiveSource] = useState<ReadingSourceId | null>(
    groups[0]?.source.id ?? null,
  );
  const [activeTopic, setActiveTopic] = useState<ReadingTopicId | "all">(
    "all",
  );

  const tabId = (sourceId: string) => `${idBase}-tab-${sourceId}`;
  const panelId = (sourceId: string) => `${idBase}-panel-${sourceId}`;

  const activeGroup =
    groups.find((group) => group.source.id === activeSource) ?? groups[0];

  if (!activeGroup) {
    return (
      <p className={styles.empty}>
        <span>待补</span>
        暂无精读选目。
      </p>
    );
  }

  function selectSource(sourceId: ReadingSourceId) {
    setActiveSource(sourceId);
    setActiveTopic("all");
  }

  function handleTabKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | null = null;

    switch (event.key) {
      case "ArrowRight":
        nextIndex = (index + 1) % groups.length;
        break;
      case "ArrowLeft":
        nextIndex = (index - 1 + groups.length) % groups.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = groups.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    const nextGroup = groups[nextIndex];
    if (!nextGroup) return;

    selectSource(nextGroup.source.id);
    tabRefs.current[nextIndex]?.focus();
  }

  return (
    <div className={styles.explorer}>
      <div className={styles.tabBar} role="tablist" aria-label="精读来源">
        {groups.map((group, index) => {
          const selected = group.source.id === activeGroup.source.id;

          return (
            <button
              key={group.source.id}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              type="button"
              role="tab"
              id={tabId(group.source.id)}
              aria-selected={selected}
              aria-controls={panelId(group.source.id)}
              tabIndex={selected ? 0 : -1}
              className={`${styles.tab} ${selected ? styles.tabActive : ""}`}
              onClick={() => selectSource(group.source.id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              <span className={styles.tabIndex}>{pad(index + 1)}</span>
              <span className={styles.tabLabel}>{group.source.tabLabel}</span>
              <span className={styles.tabCount}>{group.items.length}</span>
            </button>
          );
        })}
      </div>

      {groups.map((group) => {
        const isActive = group.source.id === activeGroup.source.id;
        const topicIds = new Set(group.items.map((item) => item.topic));
        const panelTopic =
          isActive && activeTopic !== "all" && topicIds.has(activeTopic)
            ? activeTopic
            : "all";
        const topicOptions = READING_TOPICS.filter((topic) =>
          topicIds.has(topic.id),
        ).map((topic) => ({
          topic,
          count: group.items.filter((item) => item.topic === topic.id).length,
        }));
        const visibleItems =
          panelTopic === "all"
            ? group.items
            : group.items.filter((item) => item.topic === panelTopic);

        return (
          <section
            key={group.source.id}
            id={panelId(group.source.id)}
            role="tabpanel"
            aria-labelledby={tabId(group.source.id)}
            hidden={!isActive}
            tabIndex={0}
            className={styles.panel}
          >
            <div className={styles.sourceHead}>
              <div>
                <p className={styles.sourceKicker}>
                  {group.source.kind} · {group.source.nameEn}
                </p>
                <h2 className={styles.sourceTitle}>{group.source.name}</h2>
              </div>
              <a
                className={styles.sourceLink}
                href={group.source.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                来源页 ↗
              </a>
            </div>
            <p className={styles.sourceBlurb}>{group.source.blurb}</p>

            <div
              className={styles.topicFilter}
              role="group"
              aria-label="按主题筛选"
            >
              <span className={styles.topicFilterLabel}>主题</span>
              <div className={styles.topicChips}>
                <button
                  type="button"
                  className={`${styles.topicChip} ${
                    panelTopic === "all" ? styles.topicChipActive : ""
                  }`}
                  aria-pressed={panelTopic === "all"}
                  onClick={() => setActiveTopic("all")}
                >
                  全部
                  <span className={styles.topicChipCount}>
                    {group.items.length}
                  </span>
                </button>
                {topicOptions.map(({ topic, count }) => (
                  <button
                    key={topic.id}
                    type="button"
                    className={`${styles.topicChip} ${
                      panelTopic === topic.id ? styles.topicChipActive : ""
                    }`}
                    aria-pressed={panelTopic === topic.id}
                    title={topic.blurb}
                    onClick={() => setActiveTopic(topic.id)}
                  >
                    {topic.name}
                    <span className={styles.topicChipCount}>{count}</span>
                  </button>
                ))}
              </div>
            </div>

            {visibleItems.length > 0 ? (
              <ol className={styles.list}>
                {visibleItems.map((item, index) => {
                  const related = item.relateTo
                    .map((slug) => ({
                      slug,
                      title: postTitles[slug],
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
                        <span className={styles.topicTag}>
                          #{item.topic}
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
                          <span
                            className={styles.titleArrow}
                            aria-hidden="true"
                          >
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
                这个主题在本来源下暂未收录，切换到“全部”或后续批次继续。
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
}
