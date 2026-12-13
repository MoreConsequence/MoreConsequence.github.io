import { z } from "zod";
import {
  READING_LEVELS,
  READING_SOURCE_IDS,
  READING_TOPIC_IDS,
} from "./types";

const monthOrDay = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/;

function isReadingDate(value: string) {
  const match = monthOrDay.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return false;
  if (match[3] === undefined) return true;

  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function isHttpsUrl(value: string) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export const readingSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "id 必须是 kebab-case"),
  title: z.string().trim().min(1),
  url: z.string().refine(isHttpsUrl, "url 必须是可解析的 https 原文链接"),
  author: z.string().trim().min(1),
  site: z.string().trim().min(1),
  publishedAt: z
    .string()
    .refine(isReadingDate, "publishedAt 必须是真实的 YYYY-MM 或 YYYY-MM-DD 日期"),
  language: z.enum(["en", "zh"]),
  source: z.enum(READING_SOURCE_IDS),
  topic: z.enum(READING_TOPIC_IDS),
  level: z.enum(READING_LEVELS),
  heat: z.string().trim().min(1),
  summary: z.string().trim().min(1),
  takeaway: z.string().trim().min(1),
  relateTo: z.array(z.string().trim().min(1)).default([]),
});

export type Reading = z.infer<typeof readingSchema>;

export function parseReadings(data: unknown): Reading[] {
  const parsed = z.array(readingSchema).safeParse(data);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`外部精读数据无效：${details}`);
  }
  return parsed.data;
}
