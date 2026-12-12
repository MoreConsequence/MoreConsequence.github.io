import { readFileSync } from "node:fs";
import path from "node:path";
import { getPostSources } from "@/lib/content/posts";
import { parseReadings, type Reading } from "./schema";
import {
  READING_LEVEL_RANK,
  READING_TOPICS,
  type ReadingTopicConfig,
} from "./types";

const readingsFile = path.join(
  process.cwd(),
  "content",
  "readings",
  "readings.json",
);

export type ReadingGroup = {
  topic: ReadingTopicConfig;
  items: Reading[];
};

export function getReadings(): Reading[] {
  return parseReadings(JSON.parse(readFileSync(readingsFile, "utf8")));
}

export function sortReadings(items: Reading[]): Reading[] {
  return [...items].sort(
    (a, b) =>
      READING_LEVEL_RANK[a.level] - READING_LEVEL_RANK[b.level] ||
      b.publishedAt.localeCompare(a.publishedAt) ||
      a.id.localeCompare(b.id),
  );
}

export function groupReadings(items: Reading[]): ReadingGroup[] {
  return READING_TOPICS.map((topic) => ({
    topic,
    items: sortReadings(items.filter((item) => item.topic === topic.id)),
  }));
}

export function validateReadingLinks(
  items: Reading[],
  postSlugs: Iterable<string>,
): void {
  const knownSlugs = new Set(postSlugs);
  const seenIds = new Set<string>();

  for (const item of items) {
    if (seenIds.has(item.id)) {
      throw new Error(`外部精读条目 id 重复：${item.id}`);
    }
    seenIds.add(item.id);

    for (const slug of item.relateTo) {
      if (!knownSlugs.has(slug)) {
        throw new Error(
          `外部精读条目 ${item.id} 的 relateTo 指向不存在的文章：${slug}`,
        );
      }
    }
  }
}

export function getReadingGroups(): ReadingGroup[] {
  const readings = getReadings();
  const publishedSlugs = getPostSources("production").map((post) => post.slug);
  validateReadingLinks(readings, publishedSlugs);
  return groupReadings(readings);
}
