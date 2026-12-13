import { readFileSync } from "node:fs";
import path from "node:path";
import { getPostSources } from "@/lib/content/posts";
import { parseReadings, type Reading } from "./schema";
import {
  READING_LEVEL_RANK,
  READING_SOURCES,
  type ReadingSourceConfig,
} from "./types";

const readingsFile = path.join(
  process.cwd(),
  "content",
  "readings",
  "readings.json",
);

export type ReadingGroup = {
  source: ReadingSourceConfig;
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
  return READING_SOURCES.map((source) => ({
    source,
    items: sortReadings(items.filter((item) => item.source === source.id)),
  }));
}

export function validateReadingSources(groups: ReadingGroup[]): void {
  for (const group of groups) {
    if (group.items.length < 3 || group.items.length > 8) {
      throw new Error(
        `外部精读来源 ${group.source.id} 的选目必须是 3-8 篇，当前 ${group.items.length} 篇`,
      );
    }
  }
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
  const groups = groupReadings(readings);
  validateReadingLinks(readings, publishedSlugs);
  validateReadingSources(groups);
  return groups;
}
