"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Search, X } from "lucide-react";
import type { TagSummary } from "@/lib/content/tags";
import { tagHref } from "@/lib/site-links";

const COUNT_FILTERS = [
  { label: "全部", val: 0 },
  { label: "≥ 3 篇", val: 3 },
  { label: "≥ 5 篇", val: 5 },
  { label: "≥ 10 篇", val: 10 },
];

export function TagsExplorer({ allTags }: { allTags: TagSummary[] }) {
  const [query, setQuery] = useState("");
  const [minCountFilter, setMinCountFilter] = useState<number>(0);

  const filteredTags = useMemo(() => {
    let result = allTags;

    if (minCountFilter > 0) {
      result = result.filter((t) => t.count >= minCountFilter);
    }

    if (query.trim()) {
      const q = query.toLowerCase().trim();
      result = result.filter((t) => t.name.toLowerCase().includes(q));
    }

    return result;
  }, [allTags, query, minCountFilter]);

  return (
    <div className="tags-explorer">
      <div className="tags-toolbar">
        <div className="listing-search">
          <span className="listing-search-icon" aria-hidden="true">
            <Search size={15} />
          </span>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索标签…"
            aria-label="搜索标签"
          />
          {query ? (
            <button
              type="button"
              className="listing-search-clear"
              onClick={() => setQuery("")}
              aria-label="清除搜索"
            >
              <X size={14} />
            </button>
          ) : null}
        </div>
        <div className="tags-filter">
          {COUNT_FILTERS.map((item) => (
            <button
              key={item.val}
              type="button"
              className={`tag-filter-chip ${minCountFilter === item.val ? "active" : ""}`}
              onClick={() => setMinCountFilter(item.val)}
            >
              {item.label}
              {item.val === 0 ? ` (${allTags.length})` : ""}
            </button>
          ))}
        </div>
      </div>

      <p className="tags-count">共 {filteredTags.length} 个标签</p>

      {filteredTags.length === 0 ? (
        <div className="empty-state">
          <p>未找到匹配的标签。</p>
        </div>
      ) : (
        <ul className="tag-grid">
          {filteredTags.map((tag) => (
            <li key={tag.name}>
              <Link href={tagHref(tag.name)}>
                <span>{tag.name}</span>
                <small>{tag.count}</small>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
