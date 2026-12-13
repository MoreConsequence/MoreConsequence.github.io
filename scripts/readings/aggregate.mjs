#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.cwd();
const READINGS_FILE = path.join(ROOT, "content", "readings", "readings.json");
const INBOX_FILE = path.join(ROOT, "content", "readings", "_inbox.json");
const TIMEOUT_MS = 20_000;
const MAX_PER_FEED = 8;
const MAX_INBOX = 500;

const USER_AGENT = "boundary-notes-readings-aggregator/1.0";

const HN_QUERIES = [
  { label: "golang", query: "golang" },
  { label: "go-runtime", query: "Go runtime" },
  { label: "distributed", query: "distributed systems" },
  { label: "kubernetes", query: "kubernetes" },
  { label: "llm-inference", query: "LLM inference" },
  { label: "database", query: "database internals" },
];

const GITHUB_TOPICS = [
  { label: "go", topic: "go" },
  { label: "distributed", topic: "distributed-systems" },
  { label: "llm", topic: "llm" },
  { label: "infra", topic: "infrastructure" },
];

const FEEDS = [
  {
    name: "Go Blog",
    url: "https://go.dev/blog/feed.atom",
    site: "go.dev",
  },
  {
    name: "Cloudflare Blog",
    url: "https://blog.cloudflare.com/rss/",
    site: "blog.cloudflare.com",
  },
  {
    name: "Stripe Blog",
    url: "https://stripe.com/blog/feed.rss",
    site: "stripe.com",
  },
  {
    name: "Discord Blog",
    url: "https://discord.com/blog/rss.xml",
    site: "discord.com",
  },
  {
    name: "Netflix Tech Blog",
    url: "https://netflixtechblog.com/feed",
    site: "netflixtechblog.com",
  },
  {
    name: "fasterthanli.me",
    url: "https://fasterthanli.me/index.xml",
    site: "fasterthanli.me",
  },
  {
    name: "Julia Evans",
    url: "https://jvns.ca/atom.xml",
    site: "jvns.ca",
  },
  {
    name: "rakyll.org",
    url: "https://rakyll.org/index.xml",
    site: "rakyll.org",
  },
  {
    name: "research!rsc",
    url: "https://research.swtch.com/feed.atom",
    site: "research.swtch.com",
  },
  {
    name: "Marc Brooker",
    url: "https://brooker.co.za/blog/rss.xml",
    site: "brooker.co.za",
  },
  {
    name: "Murat Buffalo",
    url: "https://muratbuffalo.blogspot.com/feeds/posts/default",
    site: "muratbuffalo.blogspot.com",
  },
];

const LOBSTERS_TAGS = ["go", "distributed", "databases", "ai"];

const SOURCE_WEIGHTS = {
  hn: 1,
  lobsters: 0.9,
  github: 0.35,
  rss: 0.8,
};

const HEAT_SCALES = {
  hn: 1000,
  lobsters: 200,
  github: 50_000,
  rss: 1,
};

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function safeCodePoint(value) {
  const codePoint = Number(value);
  return Number.isInteger(codePoint) &&
    codePoint >= 0 &&
    codePoint <= 0x10ffff
    ? String.fromCodePoint(codePoint)
    : "";
}

function decodeEntities(value) {
  return String(value ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal) => safeCodePoint(decimal))
    .replace(
      /&([a-z]+);/gi,
      (match, name) => NAMED_ENTITIES[name.toLowerCase()] ?? match,
    );
}

export function canonicalizeUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";

  let url;
  try {
    url = new URL(value);
  } catch {
    return value;
  }

  url.hash = "";
  url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (url.hostname === "github.com") {
    url.pathname = url.pathname.replace(/\.git$/, "");
  }

  if (url.hostname === "arxiv.org") {
    url.pathname = url.pathname
      .replace(/^\/pdf\//, "/abs/")
      .replace(/\.pdf$/, "")
      .replace(/v\d+$/, "");
  }

  for (const key of [...url.searchParams.keys()]) {
    if (
      /^(utm_|ref$|ref_|source$|fbclid$|gclid$|mc_cid$|mc_eid$|igshid$)/i.test(
        key,
      )
    ) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.sort();

  if (url.protocol === "http:") {
    url.protocol = "https:";
  }

  return url.toString();
}

function isHttpUrl(raw) {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function hostOf(raw) {
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function isoDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function cleanText(value) {
  return decodeEntities(String(value ?? ""))
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatNumber(value) {
  return new Intl.NumberFormat("en-US").format(value);
}

function firstMatch(xml, tag) {
  if (!xml) return "";
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(
    `<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`,
    "i",
  ).exec(xml);
  return match ? decodeEntities(match[1]).trim() : "";
}

function atomLink(block) {
  const links = [...block.matchAll(/<link\b([^>]*?)\/?>/gi)];
  let fallback = "";

  for (const [, attrs] of links) {
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (!hrefMatch) continue;

    const href = decodeEntities(hrefMatch[1]).trim();
    if (!isHttpUrl(href)) continue;

    const relMatch = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const rel = relMatch?.[1]?.toLowerCase() ?? "alternate";

    if (rel === "alternate") return href;
    if (!fallback) fallback = href;
  }

  return fallback;
}

function feedAuthor(block) {
  const creator = firstMatch(block, "dc:creator");
  if (creator) return cleanText(creator);

  const authorBlock = firstMatch(block, "author");
  if (!authorBlock) return "";

  const name = firstMatch(authorBlock, "name");
  return cleanText(name || authorBlock);
}

function normalizeFeedEntry(block, feed) {
  const title = cleanText(firstMatch(block, "title"));
  const link = firstMatch(block, "link") || firstMatch(block, "guid");
  const url = link || atomLink(block);

  if (!title || !isHttpUrl(url)) return null;

  const published = isoDate(
    firstMatch(block, "pubDate") ||
      firstMatch(block, "published") ||
      firstMatch(block, "updated") ||
      firstMatch(block, "dc:date"),
  );
  const rawExcerpt =
    firstMatch(block, "description") ||
    firstMatch(block, "summary") ||
    firstMatch(block, "content:encoded") ||
    firstMatch(block, "content");

  return {
    title,
    url,
    author: feedAuthor(block) || feed.name,
    site: feed.site || hostOf(url),
    published,
    heat: `${feed.name} · RSS 最新`,
    heatValue: 0,
    source: "rss",
    sourceDetail: feed.name,
    excerpt: cleanText(rawExcerpt).slice(0, 240),
  };
}

export function parseFeed(xml, feed) {
  const items = [...xml.matchAll(/<item\b[\s\S]*?<\/item>/gi)].map(
    (match) => match[0],
  );
  const entries = [...xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi)].map(
    (match) => match[0],
  );
  const blocks = items.length > 0 ? items : entries;

  return blocks
    .slice(0, MAX_PER_FEED)
    .map((block) => normalizeFeedEntry(block, feed))
    .filter(Boolean);
}

async function fetchText(url, accept = "*/*") {
  const response = await fetch(url, {
    headers: {
      accept,
      "user-agent": USER_AGENT,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }

  return response.text();
}

async function fetchJson(url, accept = "application/json") {
  return JSON.parse(await fetchText(url, accept));
}

function normalizeHnHit(hit, query) {
  if (!hit?.url || !hit?.title) return null;

  const points = Number(hit.points ?? 0);
  const url = String(hit.url);

  return {
    title: cleanText(hit.title),
    url,
    author: String(hit.author ?? ""),
    site: hostOf(url) || "news.ycombinator.com",
    published: isoDate(hit.created_at),
    heat: `HN ${formatNumber(points)} 分 · ${formatNumber(Number(hit.num_comments ?? 0))} 评论`,
    heatValue: points,
    source: "hn",
    sourceDetail: query.label,
    discussionUrl: `https://news.ycombinator.com/item?id=${hit.objectID}`,
  };
}

async function fetchHnQuery(query) {
  const params = new URLSearchParams({
    query: query.query,
    tags: "story",
    numericFilters: "points>100",
    hitsPerPage: "15",
  });
  const data = await fetchJson(
    `https://hn.algolia.com/api/v1/search?${params.toString()}`,
  );

  return (data.hits ?? [])
    .map((hit) => normalizeHnHit(hit, query))
    .filter(Boolean);
}

async function fetchLobstersTag(tag) {
  const stories = await fetchJson(`https://lobste.rs/t/${tag}.json`);

  if (!Array.isArray(stories)) {
    throw new Error(`/t/${tag}.json 不是数组`);
  }

  return stories
    .map((story) => {
      if (!story?.url || !story?.title) return null;

      const score = Number(story.score ?? 0);
      const url = String(story.url);

      return {
        title: cleanText(story.title),
        url,
        author: String(story.submitter_user ?? ""),
        site: hostOf(url) || "lobste.rs",
        published: isoDate(story.created_at),
        heat: `Lobsters ${formatNumber(score)} 分 · ${formatNumber(Number(story.comment_count ?? 0))} 评论`,
        heatValue: score,
        source: "lobsters",
        sourceDetail: tag,
        tags: Array.isArray(story.tags) ? story.tags : [],
      };
    })
    .filter(Boolean);
}

function recentPushDate() {
  const date = new Date(Date.now() - 730 * 86_400_000);
  return date.toISOString().slice(0, 10);
}

async function fetchGithubQuery(topic) {
  const query = `topic:${topic.topic} stars:>1000 pushed:>${recentPushDate()}`;
  const params = new URLSearchParams({
    q: query,
    sort: "stars",
    order: "desc",
    per_page: "10",
  });
  const data = await fetchJson(
    `https://api.github.com/search/repositories?${params.toString()}`,
    "application/vnd.github+json",
  );

  return (data.items ?? [])
    .filter((repo) => repo && !repo.archived && !repo.disabled)
    .map((repo) => {
      const stars = Number(repo.stargazers_count ?? 0);

      return {
        title: String(repo.full_name ?? ""),
        url: String(repo.html_url ?? ""),
        author: String(repo.owner?.login ?? ""),
        site: "github.com",
        published: isoDate(repo.pushed_at),
        heat: `GitHub ${formatNumber(stars)} stars`,
        heatValue: stars,
        source: "github",
        sourceDetail: topic.label,
        description: repo.description ? cleanText(repo.description) : "",
      };
    })
    .filter((candidate) => candidate.title && isHttpUrl(candidate.url));
}

async function fetchFeed(feed) {
  const xml = await fetchText(
    feed.url,
    "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
  );
  const entries = parseFeed(xml, feed);

  if (entries.length === 0) {
    throw new Error("没有解析到任何条目");
  }

  return entries;
}

async function collect(name, loader) {
  try {
    const items = await loader();
    return {
      report: { name, status: "ok", count: items.length },
      items,
    };
  } catch (error) {
    return {
      report: {
        name,
        status: "failed",
        count: 0,
        error: error instanceof Error ? error.message : String(error),
      },
      items: [],
    };
  }
}

export function scoreCandidate(candidate, now = Date.now()) {
  const scale = HEAT_SCALES[candidate.source] ?? 1;
  const heatValue = Math.max(0, Number(candidate.heatValue) || 0);
  const heat = Math.min(1, Math.log1p(heatValue) / Math.log1p(scale));

  const published = candidate.published
    ? new Date(candidate.published).getTime()
    : Number.NaN;
  const ageDays = Number.isFinite(published)
    ? Math.max(0, (now - published) / 86_400_000)
    : 3650;
  const freshness = Math.max(0, 1 - ageDays / 730);

  const sourceWeight = SOURCE_WEIGHTS[candidate.source] ?? 0.5;
  // GitHub 返回的是仓库而不是文章，给一个格式折扣，避免 top 10 被仓库占满。
  const formatPenalty = candidate.source === "github" ? 0.75 : 1;
  const score =
    (heat * 0.55 + freshness * 0.3 + sourceWeight * 0.15) * formatPenalty;

  return Number(score.toFixed(4));
}

function loadExistingUrls() {
  const items = JSON.parse(readFileSync(READINGS_FILE, "utf8"));
  if (!Array.isArray(items)) {
    throw new Error("content/readings/readings.json 必须是数组");
  }
  return new Set(
    items.map((item) => canonicalizeUrl(item.url)).filter(Boolean),
  );
}

function dedupe(candidates, existingUrls) {
  const seen = new Set(existingUrls);
  const unique = [];

  for (const candidate of candidates) {
    if (!candidate || !isHttpUrl(candidate.url)) continue;
    const canonicalUrl = canonicalizeUrl(candidate.url);
    if (!canonicalUrl || seen.has(canonicalUrl)) continue;

    seen.add(canonicalUrl);
    unique.push({ ...candidate, canonicalUrl });
  }

  return unique;
}

function printCandidate(candidate, index) {
  console.log(
    `${String(index + 1).padStart(2, "0")}. [${candidate.source}] ${candidate.title}`,
  );
  console.log(
    `    ${candidate.heat} · ${candidate.published ?? "日期未知"} · score ${candidate.score}`,
  );
  console.log(`    ${candidate.url}`);
}

async function main() {
  const existingUrls = loadExistingUrls();

  const hnResults = await Promise.all(
    HN_QUERIES.map((query) =>
      collect(`hn:${query.label}`, () => fetchHnQuery(query)),
    ),
  );
  const lobsterResults = await Promise.all(
    LOBSTERS_TAGS.map((tag) =>
      collect(`lobsters:${tag}`, () => fetchLobstersTag(tag)),
    ),
  );

  const githubResults = [];
  for (const topic of GITHUB_TOPICS) {
    githubResults.push(
      await collect(`github:${topic.label}`, () => fetchGithubQuery(topic)),
    );
  }

  const rssResults = await Promise.all(
    FEEDS.map((feed) => collect(`rss:${feed.name}`, () => fetchFeed(feed))),
  );

  const allResults = [
    ...hnResults,
    ...lobsterResults,
    ...githubResults,
    ...rssResults,
  ];
  const reports = allResults.map((result) => result.report);
  const rawCandidates = allResults.flatMap((result) => result.items);
  const candidates = dedupe(rawCandidates, existingUrls)
    .map((candidate) => ({
      ...candidate,
      score: scoreCandidate(candidate),
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.heatValue - a.heatValue ||
        a.title.localeCompare(b.title),
    );

  const failed = reports.filter((report) => report.status === "failed");
  const succeeded = reports.filter((report) => report.status === "ok");

  console.log(`readings:aggregate — ${new Date().toISOString()}`);
  console.log(`已发布选目：${existingUrls.size} 条 URL 参与去重`);
  console.log(`来源：${succeeded.length} 个成功，${failed.length} 个失败`);
  console.log(`候选：${rawCandidates.length} 条原始，${candidates.length} 条去重后`);

  const bySource = Object.fromEntries(
    ["hn", "lobsters", "github", "rss"].map((source) => [
      source,
      candidates.filter((candidate) => candidate.source === source).length,
    ]),
  );
  console.log(
    `去重后来源分布：HN ${bySource.hn} · Lobsters ${bySource.lobsters} · GitHub ${bySource.github} · RSS ${bySource.rss}`,
  );

  if (failed.length > 0) {
    console.log("\n失败来源：");
    for (const report of failed) {
      console.log(`  - ${report.name}: ${report.error}`);
    }
  }

  if (candidates.length === 0) {
    console.error("\n没有可写入的候选；未生成 _inbox.json。");
    process.exitCode = 1;
    return;
  }

  const inbox = {
    generatedAt: new Date().toISOString(),
    existingCount: existingUrls.size,
    rawCandidateCount: rawCandidates.length,
    candidateCount: candidates.length,
    returnedCount: Math.min(candidates.length, MAX_INBOX),
    sources: reports,
    candidates: candidates.slice(0, MAX_INBOX),
  };

  mkdirSync(path.dirname(INBOX_FILE), { recursive: true });
  writeFileSync(INBOX_FILE, `${JSON.stringify(inbox, null, 2)}\n`, "utf8");

  console.log(`\n前 10 条候选：`);
  candidates.slice(0, 10).forEach(printCandidate);
  console.log(
    `\n已写入 ${path.relative(ROOT, INBOX_FILE)}（前 ${inbox.returnedCount} 条，共 ${candidates.length} 条去重候选）`,
  );
  console.log(
    `失败来源：${failed.length > 0 ? failed.map((report) => report.name).join(", ") : "无"}`,
  );
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
