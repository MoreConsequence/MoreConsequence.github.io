import Link from "next/link";

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="site-footer-inner">
        <div className="footer-row">
          <span>© {new Date().getFullYear()} 边界笔记</span>
          <nav className="footer-links" aria-label="页脚导航">
            <Link href="/writing">文章</Link>
            <Link href="/series">系列</Link>
            <Link href="/readings">精读</Link>
            <Link href="/rss.xml">RSS</Link>
            <Link href="/about">关于</Link>
            <a href="#top">顶部 ↑</a>
          </nav>
        </div>
        <p className="footer-meta">内容由 Markdown 驱动 · 静态导出</p>
      </div>
    </footer>
  );
}
