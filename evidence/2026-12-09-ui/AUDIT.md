# 前端简化审计（2026-12-09）

范围：`app/` 与 `components/` 下的样式与展示组件。未修改 `content/`、`public/images/`、`package.json`、`out/`；未提交、未暂存、未清理工作区。

本轮只做「先简化、再提案」中的简化与审计。视觉方向见 `DIRECTIONS.md`，未实施。

---

## 0. 结论摘要

| 指标 | 改前（HEAD） | 改后 | 变化 |
| --- | --- | --- | --- |
| 本地样式文件 | 8（含 kami 层） | 7 | −1 层 |
| 本地 CSS 总行数（tracked） | 17,103 | 14,774 | **−2,329（−13.6%）** |
| `!important` | 872 | 850 | −22 |
| `transition: all` | 62 | **0** | −62 |
| 主题色板 | 20 + 自定义 | 20 + 自定义 | 保留 |
| 每主题颜色变量 | 20 | 20（全部主题一致） | 单一来源 |
| 采样路由的页面级横向滚动 | 320px 下文章页 619px | 全部 = 视口宽 | 修复 |

`out/` 未改动；本轮所有结论来自本地 dev server 与源码，不代表线上部署结果。

---

## 1. 样式层清单与职责

改前载入顺序（`app/layout.tsx`）：

```
globals → fonts → design-tokens → kami-global-layer → editorial-ui
        → sandboxes → spirits → reading-system → katex
```

改后：

```
globals → fonts → design-tokens → editorial-ui → sandboxes → spirits
        → reading-system → katex
```

| 文件 | 改前行数 | 改后行数 | 职责（改后） |
| --- | ---: | ---: | --- |
| `app/globals.css` | 687 | 622 | **颜色唯一来源**：默认边界色板、20 套主题块、字体栈、重置、focus、skip-link、sr-only |
| `app/fonts.css` | 813 | 813 | `@font-face` 与 unicode-range，未改 |
| `app/design-tokens.css` | 368 | 445 | **非颜色标尺唯一来源**：页面/正文/目录宽度、间距、圆角、动效曲线、阴影派生、z-index；`ui-*` 原子组件 |
| `app/kami-global-layer.css` | 2,319 | **已删除** | 99% 与后续层重复；仅 `.heading-anchor` 为独占规则，已迁入 reading-system |
| `app/editorial-ui.css` | 6,883 | 6,689 | 历史组件视觉；不再定义全局颜色、布局宽度、圆角标尺 |
| `app/sandboxes.css` | 1,602 | 1,605 | 实验沙盘专属 |
| `app/spirits.css` | 未跟踪 | 1,102 | 灵宠专属（用户未跟踪文件，仅做兼容性检查，未改写其设计） |
| `app/reading-system.css` | 4,431 | 4,600 | **布局与阅读排版最终权威**；补回被删层的结构性 `display` 规则 |
| `components/ui/pixel-mascot.module.css` | 112 | 112 | 组件局部样式，未改 |

> `spirits.css` 与 `lib/spirits/` 为工作区未跟踪文件，不计入 tracked 行数对比。

---

## 2. 实际删除与合并

### 2.1 整层删除

- 删除 `app/kami-global-layer.css`（2,319 行）并从 `layout.tsx` 移除导入。
- 删除前用 CSSOM 比对确认其独占渲染类只有 `.heading-anchor`；结构性 `display` 规则（`.archive-group`、`.page-intro`、`.theme-swatches`、about 网格、`.te-row/.te-actions`、`.code-copy`、`.not-found`、TOC/列表）逐条迁入 reading-system 的「结构基础」段。

### 2.2 重复 token 与色板

- 删除 editorial-ui 顶部 `:root` 与逐主题 `--ui-radius/--ui-motif` 几何块。
- 删除 editorial-ui 内两处重复的 boundary 色板与纹理块。
- 删除 reading-system 顶部 `:root`（重复布局 + boundary 色板）与暗色阴影覆盖。
- 现在 `--page-width`、`--reading-width`、`--gutter` 各只有一处定义（design-tokens.css）。
- 20 套主题全部只覆盖 20 个颜色变量，键集合完全一致（脚本校验：common = union = 20）；`color-scheme: dark` 仅 kamisumi / yoruichi / kenpachi。

### 2.3 装饰噪音

- 删除 `globals.css` 中全部 `--tex-*` SVG data URI 纹理与 `body::before/after` 纹理层。
- 删除 reading-system 的 `body::after` 径向/波浪背景场、`.hero-journal-ambient` 光晕、`.playground-card::before` 渐变条、卡片 `::after` shimmer 与 `@keyframes card-shimmer`。
- 删除首页 3,145 字符的 `hero-math-bg` 装饰 SVG（波浪曲线 + 点阵）。
- 顶栏、搜索面板、主题菜单、终端胶囊去掉 `backdrop-filter`，改为实色表面 + 1px 分隔线；滚动状态只改表面色，不再叠模糊。
- 统一卡片 hover 为 `translateY(-2px)` + 单一阴影；移除多层描边/发光。

### 2.4 动效

- 62 处 `transition: all` → 0，全部改为显式属性 + `--motion-fast/normal` 曲线。
- 保留文件末尾的全局 `prefers-reduced-motion` 规则。

### 2.5 页面级重复文案与英文 eyebrow

删除/中文化以下装饰性标签（不改变信息量）：

- 首页：无（保留主视觉与数据条）
- `/writing`：`Archive / {n} essays across 5 pillars`
- `/tags`：`Taxonomy / {n} subjects`
- `/series`：`Series / {n} tracks across 5 pillars`
- `/about`：`About / A working note`；`Principles` → `写作原则`
- `/playground`：`Interactive Engineering Labs`
- `/not-found`：`Lost in the archive`
- 文章页：`Continue reading` → `继续阅读`
- 系列/标签详情 eyebrow 改为「系列 · n 篇」「主题 · n 篇」

---

## 3. 级联与重复规则

- 194 个类选择器同时在 `editorial-ui.css` 与 `reading-system.css` 中定义（脚本统计）。这是当前最大的维护成本：同一样式需在两处同步。
- `!important` 仍集中在 editorial-ui（309）与 reading-system（540）。本轮只删除了随重复块/死规则一起消失的部分，没有为了数字强行剥离；无条件去 `!important` 会改变层间胜负，属于方向确定后的工作。
- 主题块在 DOM 中只会命中一个，因此任何「未渲染即死规则」的扫描都会把另外 19 套主题误判为死代码。

### 死规则扫描的边界

`evidence/2026-12-09-ui/css-dead-scan.json` 是对 9 条路由做 CSSOM + 渲染类比对的结果（1,770 个选择器，1,006 个未在采样 DOM 命中）。该方法**不可直接当作死代码结论**：

- 20 个主题块、`:hover/:focus-visible/::selection/滚动条` 必然不在静态 DOM 中；
- 条件渲染（菜单展开、错误态、文章侧栏）与动态类名会漏采；
- 抽样结果中甚至把 `.site-header`、`.primary-nav` 标为未命中，说明采集口径存在偏差。

因此本报告只把「删除后经计算样式与截图复核」的规则计为已删死代码（kami 层、纹理层、shimmer、hero SVG、重复 `:root`），不引用 1,006 这个数字作为成果。

---

## 4. 内联样式

- `app/` + `components/` 中 `style={{ ... }}` 共 **96 处**，`style="..."` 1 处。
- 绝大多数位于 `components/sandboxes/*`：状态色（`#059669`、`#dc2626`、`#ea580c` 等）与动态宽度/进度。
- 本轮未新增内联样式；未批量改写，避免把 20 套主题的颜色语义压成固定 hex。
- 建议（未实施）：把成功/警告/危险状态抽成主题感知 token（如 `--success-ink`），再替换沙盘内联色。

---

## 5. 响应式与局部滚动（本轮修复）

在 320 / 390 / 768 / 1440 四档实测，`document.scrollWidth === clientWidth` 视为通过。

| 问题 | 位置 | 处理 |
| --- | --- | --- |
| 768px 顶栏导航被压成竖排单字，搜索/主题文案换行 | `.nav-link`、`.command-trigger`、`.theme-switcher-trigger` | 标签 `white-space: nowrap`；≤900px 收起搜索文案、压缩导航内边距；≤760px 维持两行网格 |
| 320px 沙盘按钮组溢出 24px | `.sandbox-btn-group` | `flex-wrap: wrap; min-width: 0`，按钮 `flex: 1 1 auto; min-width: 0` |
| 320px 文章表格把页面撑到 619px | `.article-prose table` | 表格 `display:block; overflow-x:auto`；≤760px 单元格 `nowrap`，保持列宽语义并局部横滚 |
| 320px 长公式溢出 | `.katex-display` | `overflow-x:auto; overflow-y:hidden` |
| 320px 卡片内系列标签被裁切 | `.post-meta .ui-badge` | 允许换行，`overflow-wrap:anywhere` |

复核结果（clientWidth 312 / 382 / 760 / 1440）：

- `/`、`/writing/`、`/tags/`、`/series/`、`/about/`、`/playground/`：无页面级横向滚动。
- 文章页：页面 `scrollWidth = clientWidth`；`pre`、表格、`.katex-display` 各自 `overflow-x:auto`（示例：表格 967px 内容 / 238px 容器）。
- 390px 表格截图：`after/article-table-390.png`，列宽保持，底部出现表格自身滚动条。

## 6. 对比度

对文章页正文、侧栏、顶栏做 WCAG 计算（排除代码 token 与公式内部）：

- 修复 `.diagram-spec-sep`：原用 `--border` 作文字色（1.38:1），改为 `--muted`。
- 剩余唯一低于 4.5:1 的非代码文本：沙盘激活按钮的成功绿 `#059669` / 白底 = **3.77:1**，来自 `components/sandboxes/*` 的内联状态色，属改前既有问题；已记录为质量债，未在本轮批量改动。
- Shiki 代码 token（橙 `#e36209` ≈ 3.28:1）属既有代码高亮主题，不随本轮样式层变化。

---

## 7. 截图清单与命令

设备像素比 1，视口高度 900；`scale: css`。改前一套在 `before/`，改后一套在 `after/`。

核心矩阵（两套同名）：

| 页面 | URL | 宽度 |
| --- | --- | --- |
| 首页 | `/` | 1440 / 768 / 390 |
| 文章 | `/writing/ai-backend-02-streaming-gateway-sse-backpressure/` | 1440 / 768 / 390 |
| 列表 | `/writing/` | 1440 / 768 / 390 |
| 实验室 | `/playground/` | 1440 / 768 / 390 |

改后补充：`tags-1440`、`series-1440`、`about-1440`、`theme-menu-1440`、`404-1440`、`article-body-1440`、`article-code-1440`、`article-code-go-1440`、`article-table-390`。

复现方式（Playwright MCP）：

```
browser_resize({ width: <1440|768|390>, height: 900 })
browser_navigate("<http://localhost:3000><path>")
browser_take_screenshot({ path: "evidence/2026-12-09-ui/after/<name>.png", scale: "css" })
```

改前截图于简化前采集；改后截图在本轮最后一次 CSS 修改后重采（首页、文章、列表、实验室四页核心矩阵均为最终状态）。

---

## 8. 验证结果

| 命令 | 结果 |
| --- | --- |
| `npm test` | **14 files / 66 tests passed** |
| `npx eslint app components` | **0 error / 0 warning** |
| `npm run build` | **失败，阻塞点不在本轮改动** |

构建输出：

```
✓ Compiled successfully in 6.2s
Running TypeScript ...
Failed to type check.
./lib/spirits/three-spirit-engine.ts:2047:78
Type error: Cannot find name 'emeraldGlowMat'.
```

`lib/spirits/` 是工作区**未跟踪**目录，`emeraldGlowMat` 在该文件中没有任何定义；本轮未修改 `lib/`，按仓库合同不覆盖用户未跟踪文件。因此静态导出未完成，需在该文件修复后重跑 `npm run build` 才能确认全量构建。Turbopack 已成功编译全部样式与页面代码，失败发生在 TypeScript 检查阶段。

另：文章页控制台有 1 条 `THREE.WebGLRenderer ... 'precision'` 错误，来自无 GPU 的无头浏览器环境，改前同样存在，与样式层无关。

---

## 9. 功能保留核对

- 搜索（⌘K 命令面板）、主题切换（20 套 + 自定义颜色编辑器）、RSS、灵宠拖拽/耳语、Playground 全部沙盘、代码复制/运行、阅读进度、侧栏目录、键盘快捷键：均保留。
- 未删除任何页面、路由或用户可见入口；仅删除英文装饰 eyebrow 与不必要的纹理/模糊。
- 20 套主题未合并、未删除；「收敛为 6 套精选 + 自定义」只作为方向提案写在 `DIRECTIONS.md`。

## 10. 遗留质量债（提案，不在本轮实施）

1. editorial-ui 与 reading-system 的 194 个重复选择器需要一次「按页面归属拆层」，否则每次改版仍要双写。
2. 850 处 `!important` 需要按层逐步拆除，并配合逐页视觉回归。
3. 沙盘状态色内联 96 处，应抽成主题感知 token。
4. 20 套主题的维护成本高于内容站需要，建议收敛到 6 套并保留自定义编辑器。
5. `lib/spirits/three-spirit-engine.ts` 的未定义变量需由该功能作者修复后才能恢复全量构建。
