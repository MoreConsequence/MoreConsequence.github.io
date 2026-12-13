import { describe, expect, it } from "vitest";
import { getPostSources } from "@/lib/content/posts";
import {
  getReadings,
  groupReadings,
  validateReadingLinks,
  validateReadingSources,
} from "@/lib/readings/readings";
import {
  READING_LEVELS,
  READING_LEVEL_RANK,
  READING_SOURCE_IDS,
  READING_TOPIC_IDS,
} from "@/lib/readings/types";

describe("external readings data", () => {
  const readings = getReadings();
  const publishedSlugs = new Set(
    getPostSources("production").map((post) => post.slug),
  );

  it("keeps the original Go batch and adds the new source tabs", () => {
    expect(readings.length).toBeGreaterThanOrEqual(21);

    const groups = groupReadings(readings);
    const goTabs = groups
      .filter(
        (group) =>
          group.source.id === "go-official" || group.source.id === "hn-picks",
      )
      .flatMap((group) => group.items);
    expect(goTabs.length).toBeGreaterThanOrEqual(12);

    for (const sourceId of [
      "engineering-blogs",
      "awesome-distributed-systems",
      "awesome-llm",
    ] as const) {
      const group = groups.find((entry) => entry.source.id === sourceId);
      expect(group?.items.length).toBeGreaterThanOrEqual(3);
    }
  });

  it("keeps every required field non-empty and well-formed", () => {
    for (const reading of readings) {
      expect(reading.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(reading.title.trim()).not.toBe("");
      expect(reading.url.startsWith("https://")).toBe(true);
      expect(reading.author.trim()).not.toBe("");
      expect(reading.site.trim()).not.toBe("");
      expect(reading.publishedAt).toMatch(/^\d{4}-\d{2}(?:-\d{2})?$/);
      expect(["en", "zh"]).toContain(reading.language);
      expect(READING_SOURCE_IDS).toContain(reading.source);
      expect(READING_TOPIC_IDS).toContain(reading.topic);
      expect(READING_LEVELS).toContain(reading.level);
      expect(reading.heat.trim()).not.toBe("");
      expect(reading.summary.trim()).not.toBe("");
      expect(reading.takeaway.trim()).not.toBe("");
    }
  });

  it("uses unique ids, https urls and 2-4 sentence summaries", () => {
    const ids = readings.map((reading) => reading.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const reading of readings) {
      expect(() => new URL(reading.url)).not.toThrow();
      const sentences = reading.summary.split(/[。！？]/).filter(Boolean);
      expect(sentences.length).toBeGreaterThanOrEqual(2);
      expect(sentences.length).toBeLessThanOrEqual(4);
    }
  });

  it("resolves every relateTo slug to a published article", () => {
    for (const reading of readings) {
      for (const slug of reading.relateTo) {
        expect(publishedSlugs.has(slug)).toBe(true);
      }
    }
    expect(() => validateReadingLinks(readings, publishedSlugs)).not.toThrow();
  });

  it("groups readings by source and puts 必读 before 进阶 and 延伸", () => {
    const groups = groupReadings(readings);

    expect(groups.map((group) => group.source.id)).toEqual([
      ...READING_SOURCE_IDS,
    ]);

    for (const group of groups) {
      for (const reading of group.items) {
        expect(reading.source).toBe(group.source.id);
      }

      const ranks = group.items.map(
        (reading) => READING_LEVEL_RANK[reading.level],
      );
      expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
    }
  });

  it("keeps every source between 3 and 8 readings and covers all topics", () => {
    const groups = groupReadings(readings);

    for (const group of groups) {
      expect(group.items.length).toBeGreaterThanOrEqual(3);
      expect(group.items.length).toBeLessThanOrEqual(8);
    }

    expect(() => validateReadingSources(groups)).not.toThrow();
    expect(new Set(readings.map((reading) => reading.topic))).toEqual(
      new Set(READING_TOPIC_IDS),
    );
  });
});
