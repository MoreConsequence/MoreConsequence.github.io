import Link from "next/link";
import type { TocItem } from "@/lib/content/types";

export type MarginFigure = { n: number; alt: string };

export function collectMarginNotes(html: string, toc: TocItem[]) {
  const figures: MarginFigure[] = [];
  const imageRe = /<img\b[^>]*>/g;
  let match: RegExpExecArray | null;
  let n = 0;
  while ((match = imageRe.exec(html))) {
    const tag = match[0];
    const src = /src="([^"]+)"/.exec(tag)?.[1] ?? "";
    if (!/\.svg(?:$|\?)/i.test(src)) continue;
    const alt = (/alt="([^"]*)"/.exec(tag)?.[1] ?? "").trim();
    n += 1;
    figures.push({ n, alt });
  }
  const reference = toc.find((item) => /参考|来源|延伸阅读|文献/.test(item.title));
  return { figures, reference };
}

function pad(value: number) {
  return String(value).padStart(2, "0");
}

function MarginBody({
  figures,
  reference,
  series,
  seriesHrefUrl,
}: {
  figures: MarginFigure[];
  reference?: TocItem;
  series?: string;
  seriesHrefUrl?: string;
}) {
  return (
    <>
      {figures.length ? (
        <section className="am-block">
          <h2 className="am-title">图版</h2>
          <ol className="am-figures">
            {figures.map((figure) => (
              <li key={figure.n}>
                <a href={`#fig-${figure.n}`}>
                  <span className="am-fig-num">图 {pad(figure.n)}</span>
                  <span className="am-fig-alt">{figure.alt || "系统图"}</span>
                </a>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {reference ? (
        <section className="am-block">
          <h2 className="am-title">来源</h2>
          <a className="am-link" href={`#${reference.id}`}>
            {reference.title} →
          </a>
        </section>
      ) : null}

      {series && seriesHrefUrl ? (
        <section className="am-block">
          <h2 className="am-title">栏目</h2>
          <Link className="am-link" href={seriesHrefUrl}>
            {series} →
          </Link>
        </section>
      ) : null}
    </>
  );
}

export function ArticleMargin({
  html,
  toc,
  series,
  seriesHrefUrl,
}: {
  html: string;
  toc: TocItem[];
  series?: string;
  seriesHrefUrl?: string;
}) {
  const { figures, reference } = collectMarginNotes(html, toc);
  if (!figures.length && !reference && !series) return null;

  return (
    <aside className="article-margin" aria-label="边注：图版与来源">
      <p className="am-label">边注 / Marginalia</p>
      <MarginBody
        figures={figures}
        reference={reference}
        series={series}
        seriesHrefUrl={seriesHrefUrl}
      />
    </aside>
  );
}

export function ArticleMarginInline({
  html,
  toc,
  series,
  seriesHrefUrl,
}: {
  html: string;
  toc: TocItem[];
  series?: string;
  seriesHrefUrl?: string;
}) {
  const { figures, reference } = collectMarginNotes(html, toc);
  if (!figures.length && !reference && !series) return null;

  return (
    <details className="article-margin-inline">
      <summary>图版与来源索引</summary>
      <div className="article-margin-inline-body">
        <MarginBody
          figures={figures}
          reference={reference}
          series={series}
          seriesHrefUrl={seriesHrefUrl}
        />
      </div>
    </details>
  );
}
