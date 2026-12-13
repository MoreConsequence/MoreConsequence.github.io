#!/usr/bin/env node
/**
 * 把 blog-template/articles/<slug>/draft.md 迁移为站内正式文章。
 *
 * 用法：
 *   node scripts/publish-template-articles.mjs [--dry-run] [--force]
 *
 * 规则：
 * - slug 取模板目录名，输出到 content/posts/<category>/<slug>.md。
 * - frontmatter 只保留站点 schema 字段（title/description/publishedAt/
 *   updatedAt/tags/draft/featured/series），模板专有字段 mode/theme/
 *   deductive_exemption 不进入站点文章（schema 虽会 strip，但不写入脏字段）。
 * - draft 统一为 false，featured 沿用模板值，series 按下方映射补齐。
 * - 正文不改写，只有图片路径归一为 /images/<basename>.svg；若模板引用
 *   ./assets/<file> 而 public/images 里没有同名文件，则从模板 assets 复制
 *   （只读模板，不修改模板源）。
 * - 幂等：目标文件内容与本次生成完全一致时记为 unchanged；内容不同且未传
 *   --force 时视为 slug 冲突跳过并列出。重复执行不会产生重复文件。
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

const ROOT = process.cwd();
const TEMPLATE_DIR = path.join(ROOT, "blog-template", "articles");
const POSTS_DIR = path.join(ROOT, "content", "posts");
const IMAGES_DIR = path.join(ROOT, "public", "images");

const DEFAULT_CATEGORY = "agent-internals";
const DEFAULT_SERIES = "Agent 内核解剖";

/**
 * 分类映射：只把与现有分类主题重复的篇目归入现有目录，其余 Agent 内核 /
 * 工具协议 / 运行时篇目统一进新目录 agent-internals。
 */
const CATEGORY_BY_SLUG = {
  // 多 Agent 运行时：与 multi-agent 现有 A2A / 拓扑主题重合
  "subagent-fork-and-message-routing-internals": "multi-agent",
  // MCP 协议、Code Mode、推理系统：与 llm-systems 现有 MCP / 推理主题重合
  "mcp-call-latency-teardown": "llm-systems",
  "mcp-process-sandbox-boundary": "llm-systems",
  "mcp-tool-result-channel-poisoning": "llm-systems",
  "stateless-mcp-and-webmcp-edge": "llm-systems",
  "codemode-sandbox-isolation": "llm-systems",
  "inference-kv-cache-tenant-isolation": "llm-systems",
  // AI 辅助研发可靠性：与 ai-infrastructure 的评测 / 基准主题重合
  "ai-code-reliability-jepsen-particledb": "ai-infrastructure",
};

/**
 * 系列映射：默认收进「Agent 内核解剖」；已有系列更贴切的篇目沿用现有系列。
 */
const SERIES_BY_SLUG = {
  "subagent-fork-and-message-routing-internals":
    "多智能体协同协议与 A2A 分布式编排",
  "inference-kv-cache-tenant-isolation": "大模型后端架构与推理加速",
  "ai-code-reliability-jepsen-particledb": "AI 工程",
};

const TEMPLATE_ONLY_KEYS = ["mode", "theme", "deductive_exemption"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value) {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function splitFrontmatter(source, filename) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error(`${filename} 缺少 Frontmatter`);
  let data;
  try {
    data = parseYaml(match[1]);
  } catch (error) {
    throw new Error(`${filename} 的 Frontmatter 无法解析：${error.message}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${filename} 的 Frontmatter 不是对象`);
  }
  return { data, body: source.slice(match[0].length) };
}

function validateMeta(meta, filename) {
  const problems = [];
  if (typeof meta.title !== "string" || !meta.title.trim()) {
    problems.push("title 为空");
  }
  if (typeof meta.description !== "string" || !meta.description.trim()) {
    problems.push("description 为空");
  }
  if (!isCalendarDate(meta.publishedAt)) {
    problems.push(`publishedAt 不是合法日历日期：${meta.publishedAt}`);
  }
  if (meta.updatedAt !== undefined && !isCalendarDate(meta.updatedAt)) {
    problems.push(`updatedAt 不是合法日历日期：${meta.updatedAt}`);
  }
  if (!Array.isArray(meta.tags) || meta.tags.length === 0) {
    problems.push("tags 为空");
  } else if (meta.tags.some((tag) => typeof tag !== "string" || !tag.trim())) {
    problems.push("tags 含空值");
  }
  if (problems.length) {
    throw new Error(`${filename} Frontmatter 无效：${problems.join("；")}`);
  }
}

function resolveImages(body, articleDir, slug, options, copied) {
  return body.replace(
    /(!\[[^\]]*\]\()([^)]+)(\))/g,
    (whole, prefix, rawSrc, suffix) => {
      const src = rawSrc.trim();
      let basename;

      if (src.includes("public/images/")) {
        basename = path.basename(src);
      } else if (src.startsWith("./assets/")) {
        basename = path.basename(src);
      } else {
        throw new Error(`${slug} 含无法识别的图片路径：${src}`);
      }

      const publicPath = path.join(IMAGES_DIR, basename);
      if (!existsSync(publicPath)) {
        if (!src.startsWith("./assets/")) {
          throw new Error(`${slug} 引用的 public/images/${basename} 不存在`);
        }
        const assetPath = path.join(articleDir, src);
        if (!existsSync(assetPath)) {
          throw new Error(
            `${slug} 的图片既不在 public/images 也不在模板 assets：${src}`,
          );
        }
        if (!options.dryRun) {
          copyFileSync(assetPath, publicPath);
        }
        copied.add(basename);
      }

      return `${prefix}/images/${basename}${suffix}`;
    },
  );
}

function renderFrontmatter(meta) {
  const lines = [
    `title: ${JSON.stringify(meta.title)}`,
    `description: ${JSON.stringify(meta.description)}`,
    `publishedAt: ${JSON.stringify(meta.publishedAt)}`,
  ];
  if (meta.updatedAt) lines.push(`updatedAt: ${JSON.stringify(meta.updatedAt)}`);
  lines.push(`tags: [${meta.tags.map((tag) => JSON.stringify(tag)).join(", ")}]`);
  lines.push(`draft: false`);
  lines.push(`featured: ${meta.featured === true}`);
  if (meta.series) lines.push(`series: ${JSON.stringify(meta.series)}`);
  return `---\n${lines.join("\n")}\n---\n\n`;
}

function main() {
  const args = new Set(process.argv.slice(2));
  const options = {
    dryRun: args.has("--dry-run"),
    force: args.has("--force"),
  };

  if (!existsSync(TEMPLATE_DIR)) {
    throw new Error(`模板目录不存在：${TEMPLATE_DIR}`);
  }

  const articles = readdirSync(TEMPLATE_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((slug) => existsSync(path.join(TEMPLATE_DIR, slug, "draft.md")))
    .sort();

  const migrated = [];
  const unchanged = [];
  const conflicts = [];
  const failed = [];
  const copiedImages = new Set();
  const categoryCounts = new Map();
  const seriesCounts = new Map();

  for (const slug of articles) {
    const articleDir = path.join(TEMPLATE_DIR, slug);
    const sourcePath = path.join(articleDir, "draft.md");
    const category = CATEGORY_BY_SLUG[slug] ?? DEFAULT_CATEGORY;
    const series = SERIES_BY_SLUG[slug] ?? DEFAULT_SERIES;
    const targetPath = path.join(POSTS_DIR, category, `${slug}.md`);

    try {
      const source = readFileSync(sourcePath, "utf8");
      const { data, body } = splitFrontmatter(source, sourcePath);
      validateMeta(data, sourcePath);

      const rewrittenBody = resolveImages(
        body.trim(),
        articleDir,
        slug,
        options,
        copiedImages,
      );

      const meta = {
        title: data.title,
        description: data.description,
        publishedAt: data.publishedAt,
        updatedAt: data.updatedAt,
        tags: data.tags,
        featured: data.featured,
        series,
      };
      const output = `${renderFrontmatter(meta)}${rewrittenBody}\n`;

      const removed = TEMPLATE_ONLY_KEYS.filter((key) => key in data);

      if (existsSync(targetPath)) {
        const current = readFileSync(targetPath, "utf8");
        if (current === output) {
          unchanged.push({ slug, category, series, targetPath, removed });
          categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
          seriesCounts.set(series, (seriesCounts.get(series) ?? 0) + 1);
          continue;
        }
        if (!options.force) {
          conflicts.push({ slug, category, targetPath });
          continue;
        }
      }

      if (!options.dryRun) {
        mkdirSync(path.dirname(targetPath), { recursive: true });
        writeFileSync(targetPath, output, "utf8");
      }

      migrated.push({ slug, category, series, targetPath, removed });
      categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
      seriesCounts.set(series, (seriesCounts.get(series) ?? 0) + 1);
    } catch (error) {
      failed.push({ slug, message: error.message });
    }
  }

  console.log(
    `${options.dryRun ? "[dry-run] " : ""}模板文章 ${articles.length} 篇`,
  );
  console.log(
    `迁移 ${migrated.length} 篇，未变更 ${unchanged.length} 篇，冲突跳过 ${conflicts.length} 篇，失败 ${failed.length} 篇`,
  );
  console.log(`复制到 public/images 的图片：${copiedImages.size} 个`);

  console.log("\n分类映射表");
  console.log("| 分类 | 篇数 |");
  console.log("| --- | --- |");
  for (const [category, count] of [...categoryCounts.entries()].sort()) {
    console.log(`| ${category} | ${count} |`);
  }

  console.log("\n系列映射表");
  console.log("| 系列 | 篇数 |");
  console.log("| --- | --- |");
  for (const [name, count] of [...seriesCounts.entries()].sort()) {
    console.log(`| ${name} | ${count} |`);
  }

  console.log("\n逐篇映射");
  console.log("| slug | 分类 | 系列 | 移除的模板字段 |");
  console.log("| --- | --- | --- | --- |");
  for (const item of [...migrated, ...unchanged]) {
    console.log(
      `| ${item.slug} | ${item.category} | ${item.series ?? "(已存在)"} | ${item.removed.join(", ") || "-"} |`,
    );
  }

  if (conflicts.length) {
    console.log("\n冲突跳过（目标 slug 已被占用，未覆盖）");
    for (const item of conflicts) {
      console.log(`- ${item.slug} -> ${path.relative(ROOT, item.targetPath)}`);
    }
  }

  if (failed.length) {
    console.log("\n失败");
    for (const item of failed) {
      console.log(`- ${item.slug}: ${item.message}`);
    }
    process.exitCode = 1;
  }
}

main();
