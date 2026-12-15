import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SiteFooter } from "@/components/site/site-footer";
import { SiteHeader } from "@/components/site/site-header";
import { ThemeProvider } from "@/components/theme/theme-provider";
import Home from "@/app/page";

describe("site shell", () => {
  it("renders the site title and a single latest-post list", async () => {
    const html = renderToStaticMarkup(await Home());

    expect(html).toContain('class="home-intro"');
    expect(html).toContain("边界笔记");
    expect(html).toContain("最新文章");
    expect(html).toContain('class="home-post-list"');
    expect(html).not.toContain("本期主文");
  }, 15_000);

  it("renders primary navigation, search and theme controls", () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <SiteHeader />
      </ThemeProvider>,
    );

    expect(html).toContain("边界笔记");
    expect(html).toContain('href="/writing"');
    expect(html).toContain('href="/tags"');
    expect(html).toContain('href="/about"');
    expect(html).toContain("搜索");
    expect(html).toContain("外观主题");
    expect(html).not.toContain('href="/pets"');
    expect(html).not.toContain("灵宠");
  });

  it("renders publishing and subscription links in the footer", () => {
    const html = renderToStaticMarkup(<SiteFooter />);

    expect(html).toContain('href="/rss.xml"');
    expect(html).toContain("Markdown");
  });
});
