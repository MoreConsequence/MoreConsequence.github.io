import Link from "next/link";

export function SiteLogo() {
  return (
    <Link className="site-logo" href="/" aria-label="边界笔记首页">
      边界笔记
    </Link>
  );
}
