#!/usr/bin/env python3
"""Generate the three engineering-clean diagrams for the parallel tool call article.

Layout is deterministic and asserted while writing: every text run is measured
with the same conservative metrics as scripts/diagram_self_check.py, and the
generator refuses to emit a file when a run leaves the canvas, exceeds its card
budget, or overlaps another run.

Usage:
  python3 scripts/gen-parallel-tool-ledger-diagrams.py
"""

from __future__ import annotations

import html
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from diagram_self_check import bbox as estimate_bbox  # noqa: E402
from diagram_self_check import text_width  # noqa: E402

SANS = ("-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, "
        "'PingFang SC', 'Microsoft YaHei', sans-serif")
MONO = ("ui-monospace, 'Cascadia Code', 'Segoe UI Mono', Menlo, "
        "Consolas, monospace")

INK = "#0f172a"
MUTED = "#334155"
SOFT = "#64748b"
RULE = "#cbd5e1"
RULE_SOLID = "#94a3b8"
PAPER = "#ffffff"
PAPER2 = "#f8fafc"
ACCENT = "#d9531e"
ACCENT_TINT = "#fff7ed"
LINK = "#0284c7"
DANGER = "#b91c1c"

OUT = (SCRIPT_DIR.parent / "blog-template" / "articles"
       / "agent-parallel-tool-rwlock-and-call-ledger" / "assets")


def attr_escape(value: str) -> str:
    return (value.replace("&", "&amp;").replace('"', "&quot;")
            .replace("<", "&lt;").replace(">", "&gt;"))


class Diagram:
    def __init__(self, slug: str, width: int, height: int,
                 title: str, desc: str) -> None:
        self.slug = slug
        self.width = width
        self.height = height
        self.title = title
        self.desc = desc
        self.body: list[str] = []
        self.texts: list[dict[str, object]] = []

    def add(self, markup: str) -> None:
        self.body.append(markup)

    def rect(self, x: float, y: float, w: float, h: float, fill: str,
             stroke: str, sw: float = 1.5, rx: float = 8,
             dash: str | None = None) -> None:
        extra = f' stroke-dasharray="{dash}"' if dash else ""
        self.add(
            f'<rect x="{x:g}" y="{y:g}" width="{w:g}" height="{h:g}" '
            f'rx="{rx:g}" fill="{fill}" stroke="{stroke}" '
            f'stroke-width="{sw:g}"{extra}/>'
        )

    def line(self, x1: float, y1: float, x2: float, y2: float,
             stroke: str = MUTED, sw: float = 1.5,
             marker: str | None = None, dash: str | None = None) -> None:
        extra = f' stroke-dasharray="{dash}"' if dash else ""
        mark = f' marker-end="url(#{marker})"' if marker else ""
        self.add(
            f'<line x1="{x1:g}" y1="{y1:g}" x2="{x2:g}" y2="{y2:g}" '
            f'stroke="{stroke}" stroke-width="{sw:g}"{extra}{mark}/>'
        )

    def path(self, d: str, stroke: str = MUTED, sw: float = 1.5,
             marker: str | None = None, dash: str | None = None) -> None:
        extra = f' stroke-dasharray="{dash}"' if dash else ""
        mark = f' marker-end="url(#{marker})"' if marker else ""
        self.add(
            f'<path d="{d}" fill="none" stroke="{stroke}" '
            f'stroke-width="{sw:g}"{extra}{mark}/>'
        )

    def text(self, x: float, y: float, value: str, size: float = 12,
             weight: int = 400, family: str = SANS,
             anchor: str = "start", fill: str = INK,
             max_w: float | None = None) -> None:
        mono = "monospace" in family
        bold = weight >= 600
        box = estimate_bbox(value, x, y, size, mono, bold, anchor)
        width = box[2] - box[0]
        if max_w is not None and width > max_w:
            raise ValueError(
                f"{self.slug}: text {value!r} is {width:.1f}px wide, "
                f"over budget {max_w:.1f}px"
            )
        for other in self.texts:
            other_box = other["box"]
            assert isinstance(other_box, tuple)
            area = (max(0.0, min(box[2], other_box[2]) - max(box[0], other_box[0]))
                    * max(0.0, min(box[3], other_box[3]) - max(box[1], other_box[1])))
            if area > 1.0:
                raise ValueError(
                    f"{self.slug}: text overlap {value!r} <-> {other['value']!r}"
                )
        if box[0] < 0 or box[1] < 0 or box[2] > self.width or box[3] > self.height:
            raise ValueError(f"{self.slug}: text {value!r} leaves the canvas")
        self.texts.append({"value": value, "box": box})
        self.add(
            f'<text x="{x:g}" y="{y:g}" fill="{fill}" font-size="{size:g}" '
            f'font-weight="{weight}" font-family="{attr_escape(family)}"'
            + (f' text-anchor="{anchor}"' if anchor != "start" else "")
            + f'>{html.escape(value)}</text>'
        )

    def label(self, cx: float, baseline: float, value: str, size: float = 11,
              weight: int = 600, color: str = MUTED, family: str = SANS,
              pad: float = 8) -> None:
        mono = "monospace" in family
        width = text_width(value, size, mono, weight >= 600)
        top = baseline - size * 0.82 - 3
        height = size * 1.04 + 6
        self.rect(cx - width / 2 - pad, top, width + pad * 2, height,
                  PAPER, PAPER, 0, rx=4)
        self.text(cx, baseline, value, size, weight, family, "middle", color)

    def card(self, x: float, y: float, w: float, h: float, heading: str,
             lines: list[tuple[str, str, str]], heading_size: float = 15,
             focal: bool = False) -> None:
        """lines are (text, family, color) triples."""
        self.rect(x, y, w, h, ACCENT_TINT if focal else PAPER,
                  ACCENT if focal else INK, 2 if focal else 1.5)
        pad = 16
        self.text(x + pad, y + 28, heading, heading_size, 700, SANS, "start",
                  ACCENT if focal else INK, max_w=w - pad * 2)
        baseline = y + 54
        for value, family, color in lines:
            self.text(x + pad, baseline, value, 12, 500, family, "start",
                      color, max_w=w - pad * 2)
            baseline += 23

    def write(self) -> Path:
        OUT.mkdir(parents=True, exist_ok=True)
        path = OUT / f"{self.slug}.svg"
        content = "\n".join([
            '<?xml version="1.0" encoding="UTF-8"?>',
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {self.width} {self.height}" '
            f'role="img" aria-labelledby="{self.slug}-title {self.slug}-desc">',
            f'  <title id="{self.slug}-title">{html.escape(self.title)}</title>',
            f'  <desc id="{self.slug}-desc">{html.escape(self.desc)}</desc>',
            "  <defs>",
            '    <marker id="arrow" markerWidth="9" markerHeight="7" refX="8" refY="3.5" orient="auto">',
            '      <polygon points="0 0, 9 3.5, 0 7" fill="#334155"/>',
            "    </marker>",
            '    <marker id="arrow-link" markerWidth="9" markerHeight="7" refX="8" refY="3.5" orient="auto">',
            '      <polygon points="0 0, 9 3.5, 0 7" fill="#0284c7"/>',
            "    </marker>",
            '    <marker id="arrow-accent" markerWidth="9" markerHeight="7" refX="8" refY="3.5" orient="auto">',
            '      <polygon points="0 0, 9 3.5, 0 7" fill="#d9531e"/>',
            "    </marker>",
            "  </defs>",
            f'  <rect x="0" y="0" width="{self.width}" height="{self.height}" fill="#ffffff"/>',
            *[f"  {line}" for line in self.body],
            "</svg>",
            "",
        ])
        path.write_text(content, encoding="utf-8")
        print(f"wrote {path} ({len(self.texts)} text runs)")
        return path


def diagram_rwlock_barrier() -> Diagram:
    d = Diagram(
        "rwlock-barrier-flow",
        1480, 660,
        "工具调用的读写锁屏障把准入与执行压进同一临界区",
        "调用先在前置记录后进入 tokio::spawn，检查 work_budget 并等待工具就绪；"
        "supports_parallel 为真时取 lock.read()，否则取 lock.write()，两者都包在 "
        "or_cancel_tool 内。持锁后复查 tool_start_denial，dispatch 在 guard 内 await；"
        "工具返回后释放 timing 与 guard，再写结果账本。",
    )
    d.text(40, 44, "工具调用的读写锁屏障把准入与执行压进同一临界区", 22, 700)
    d.text(40, 72,
           "codex-rs/core/src/tools/parallel.rs · ToolCallRuntime",
           12, 500, MONO, fill=SOFT)

    # Stage 1: entry and pre-record.
    d.card(40, 150, 200, 180, "调用进入", [
        ("handle_tool_call", MONO, INK),
        ("prepare_direct_call", MONO, MUTED),
        ("record_tool_call(...)", MONO, MUTED),
        ("先记账，再竞争", SANS, SOFT),
    ])

    # Stage 2: the spawned admission prelude.
    d.card(280, 150, 270, 180, "spawn 内的准入前置", [
        ("AbortOnDropHandle::new(", MONO, MUTED),
        ("  tokio::spawn(async { … }))", MONO, MUTED),
        ("work_budget().is_exhausted()", MONO, INK),
        ("wait_until_ready(&session)", MONO, INK),
    ])

    # Stage 3: the parallel capability fork.
    d.rect(590, 185, 180, 110, PAPER, INK, 1.5)
    d.text(680, 215, "supports_parallel?", 14, 700, SANS, "middle")
    d.text(680, 240, "router 判定", 12, 500, SANS, "middle", SOFT)
    d.text(680, 262, "只看工具语义", 12, 500, SANS, "middle", SOFT)

    # Stage 4: two lock shapes.
    d.card(820, 110, 260, 110, "共享读锁", [
        ("lock.read().await", MONO, INK),
        (".or_cancel_tool(token)", MONO, MUTED),
        ("多个只读调用可重叠执行", SANS, SOFT),
    ], heading_size=14)
    d.card(820, 350, 260, 110, "独占写锁", [
        ("lock.write().await", MONO, INK),
        (".or_cancel_tool(token)", MONO, MUTED),
        ("非并行工具独占执行", SANS, SOFT),
    ], heading_size=14, focal=True)

    # Stage 5: post-lock recheck, dispatch, then evidence.
    d.card(1130, 150, 300, 180, "持锁后的二次准入", [
        ("① tool_start_denial() 复查", SANS, INK),
        ("② dispatch…await（持锁执行）", SANS, INK),
        ("③ 工具返回", SANS, INK),
        ("④ drop(timing / guard)", MONO, MUTED),
        ("⑤ record_result_ready(...)", MONO, MUTED),
    ], heading_size=15, focal=True)

    d.line(240, 240, 280, 240, MUTED, 1.5, "arrow")
    d.line(550, 240, 590, 240, MUTED, 1.5, "arrow")
    d.path("M 770,232 H 795 V 165 H 820", MUTED, 1.5, "arrow")
    d.path("M 770,248 H 795 V 405 H 820", MUTED, 1.5, "arrow")
    d.path("M 1080,165 H 1105 V 240 H 1130", MUTED, 1.5, "arrow")
    d.path("M 1080,405 H 1105 V 300 H 1130", MUTED, 1.5, "arrow")
    d.label(795, 214, "是", 11)
    d.label(795, 300, "否", 11)

    # Invariant band.
    d.rect(40, 500, 1400, 100, PAPER2, RULE, 1.5, rx=8)
    d.text(60, 532, "不变量：RwLock 保护的是工具执行窗口，不是数据本身。",
           14, 700, SANS)
    d.text(60, 560,
           "读锁让只读工具共享执行窗口；写锁让非并行工具独占执行。guard 必须覆盖工具执行的全程。",
           12, 500, SANS, fill=MUTED)
    d.text(60, 582,
           "工具返回后立即释放 guard，再写结果账本；账本写入不得延长执行屏障。",
           12, 500, SANS, fill=SOFT)
    return d


def diagram_cancellation_race() -> Diagram:
    d = Diagram(
        "cancellation-race-state",
        1460, 620,
        "取消竞态只在没有第二个终态写者时才允许 abort",
        "dispatch_handle 与 cancellation_token 在 select! 中竞争。只要 "
        "finishes_on_cancellation、terminal_outcome 已存在或 handle 已完成任一成立，"
        "就等待 handle 自然结束；否则 abort 并写入 Aborted 终态、通知账本并返回 stopped_response。",
    )
    d.text(40, 44, "取消竞态只在没有第二个终态写者时才允许 abort", 22, 700)
    d.text(40, 72,
           "parallel.rs · tokio::select! 外层仲裁", 12, 500, MONO, fill=SOFT)

    d.card(40, 220, 200, 120, "dispatch 已启动", [
        ("dispatch_handle", MONO, INK),
        ("terminal_outcome 未定", MONO, MUTED),
        ("工具可能已产生副作用", SANS, SOFT),
    ], heading_size=14)

    d.card(300, 220, 240, 120, "取消信号到达", [
        ("cancellation_token", MONO, INK),
        (".cancelled()", MONO, MUTED),
        ("select! 另一分支完成", SANS, SOFT),
    ], heading_size=14)

    d.rect(600, 185, 230, 190, PAPER, INK, 1.5)
    d.text(615, 214, "三条件任一成立?", 15, 700, SANS)
    d.text(615, 245, "finishes_on_cancellation", 11, 500, MONO, fill=INK,
           max_w=202)
    d.text(615, 271, "terminal_outcome.is_some()", 11, 500, MONO, fill=INK,
           max_w=202)
    d.text(615, 297, "dispatch_handle.is_finished()", 11, 500, MONO, fill=INK,
           max_w=202)
    d.text(615, 336, "不是“用户取消”就算可抛弃", 12, 600, SANS, fill=ACCENT,
           max_w=202)
    d.text(615, 356, "而是“是否已有终态归属”", 12, 500, SANS, fill=SOFT,
           max_w=202)

    d.card(900, 85, 270, 135, "await dispatch_handle", [
        ("不 abort，等它收尾", SANS, INK),
        ("终态由工具或既有 outcome 持有", SANS, MUTED),
        ("结果账本不出现双写", SANS, SOFT),
    ], heading_size=14)

    d.card(900, 360, 270, 135, "dispatch_handle.abort()", [
        ("terminal_outcome.set(Aborted)", MONO, INK),
        ("notify_tool_aborted(...)", MONO, MUTED),
        ("Self::stopped_response", MONO, MUTED),
    ], heading_size=14, focal=True)

    d.card(1240, 100, 180, 105, "工具自有终态", [
        ("Completed / Failed", MONO, MUTED),
        ("单写者保持", SANS, SOFT),
    ], heading_size=14)
    d.card(1240, 375, 180, 105, "Aborted 终态", [
        ("abort + 显式赋值", MONO, MUTED),
        ("单写者保持", SANS, SOFT),
    ], heading_size=14, focal=True)

    d.line(240, 280, 300, 280, MUTED, 1.5, "arrow")
    d.line(540, 280, 600, 280, MUTED, 1.5, "arrow")
    d.path("M 830,250 H 865 V 152 H 900", MUTED, 1.5, "arrow")
    d.path("M 830,310 H 865 V 428 H 900", MUTED, 1.5, "arrow")
    d.line(1170, 152, 1240, 152, MUTED, 1.5, "arrow")
    d.line(1170, 428, 1240, 428, MUTED, 1.5, "arrow")
    d.label(863, 232, "是", 11)
    d.label(863, 333, "否", 11)

    d.rect(40, 520, 1400, 74, PAPER2, RULE, 1.5, rx=8)
    d.text(60, 550,
           "判定顺序把 finishes_on_cancellation 放在最前：工具若承诺取消后自行收尾，abort 会制造第二个终态写者。",
           12, 500, SANS, fill=MUTED)
    d.text(60, 574,
           "abort 之后必须立即写 Aborted 并通知账本，否则调用方会看到“已取消但无终态”的悬空记录。",
           12, 500, SANS, fill=SOFT)
    return d


def diagram_result_body_bounds() -> Diagram:
    d = Diagram(
        "result-body-ledger-bounds",
        1420, 710,
        "有界账本把审计证据与 Turn 生命周期解耦",
        "ExecutedToolCalls 用 256 个待执行槽位、1 MiB 直接元数据预算和单 Turn 1 MiB 结果体预算约束记录；"
        "ResultBodyCapture 通过 Weak<ResultBodyTurn> 捕获，依次检查 turn 是否仍存活、owner.is_current()、"
        "槽位与剩余字节，任一失败即丢弃，绝不为审计延长 Turn 生命周期。",
    )
    d.text(40, 44, "有界账本把审计证据与 Turn 生命周期解耦", 22, 700)
    d.text(40, 72,
           "codex-rs/core/src/tools/executed_tool_calls.rs · 三道上限",
           12, 500, MONO, fill=SOFT)

    rows = [
        (115, "待执行调用槽位", "MAX_PENDING_EXECUTED_TOOL_CALLS = 256",
         "封顶后丢弃，不排队", False),
        (205, "直接元数据预算", "MAX_RETAINED_DIRECT_METADATA_BYTES = 1 MiB",
         "只约束元数据额度", False),
        (295, "单 Turn 结果体预算", "MAX_TURN_RESULT_BODY_BYTES = 1 MiB",
         "retained.bytes 逐次累计", True),
    ]
    for y, label, cap, note, focal in rows:
        d.text(40, y + 28, label, 14, 700, SANS, max_w=270)
        d.rect(330, y, 680, 44, ACCENT_TINT if focal else PAPER2,
               ACCENT if focal else RULE_SOLID, 1.5, rx=6)
        d.text(670, y + 28, cap, 12, 600, MONO, "middle",
               ACCENT if focal else INK, max_w=640)
        d.text(1040, y + 28, note, 12, 500, SANS, fill=SOFT, max_w=340)
        # Capacity cap marker: a hard right edge, not a measured fill ratio.
        d.line(1010, y - 4, 1010, y + 48, MUTED, 1.5)

    d.line(40, 380, 1380, 380, RULE, 1.5)
    d.text(40, 408,
           "捕获路径：任一条件失败即丢弃，best-effort 记录不反压主执行路径。",
           13, 700, SANS)

    steps = [
        ("ResultBodyCapture", ["Weak<ResultBodyTurn>", "不延长 Turn 生命周期"]),
        ("Weak::upgrade()", ["turn 已释放", "→ 直接丢弃"]),
        ("owner.is_current()", ["旧鉴权代际", "→ 拒绝落账"]),
        ("pending < 256", ["槽位已满", "→ 丢弃"]),
        ("bytes + new ≤ 1 MiB", ["超出结果体预算", "→ 丢弃"]),
    ]
    xs = [40, 270, 500, 730, 960]
    for x, (heading, lines) in zip(xs, steps):
        d.rect(x, 430, 200, 110, PAPER, INK, 1.5)
        d.text(x + 16, 458, heading, 13, 700, MONO, max_w=168)
        d.text(x + 16, 484, lines[0], 12, 500, SANS, fill=MUTED, max_w=168)
        d.text(x + 16, 508, lines[1], 12, 500, SANS, fill=SOFT, max_w=168)

    for x in xs[:-1]:
        d.line(x + 200, 485, x + 230, 485, MUTED, 1.5, "arrow")

    # Final retained body card.
    d.rect(1190, 430, 200, 110, ACCENT_TINT, ACCENT, 2)
    d.text(1206, 458, "retain(ToolResultBody)", 11, 700, MONO, fill=ACCENT,
           max_w=168)
    d.text(1206, 484, "结果体落入有界账本", 12, 500, SANS, fill=INK,
           max_w=168)
    d.text(1206, 508, "证据可查，生命周期不绑", 12, 500, SANS, fill=SOFT,
           max_w=168)
    d.line(1160, 485, 1190, 485, MUTED, 1.5, "arrow")

    d.rect(40, 590, 1340, 90, PAPER2, RULE, 1.5, rx=8)
    d.text(60, 620,
           "Weak 让“捕获”不等于“持有”：Turn 一旦释放，capture 升级失败并静默丢弃，审计不会把会话钉在内存里。",
           12, 500, SANS, fill=MUTED)
    d.text(60, 644,
           "三道上限分别管并发槽位、直接元数据与单 Turn 结果体；任何一道触顶都只损失证据，不改变工具执行结果。",
           12, 500, SANS, fill=SOFT)
    d.text(60, 666,
           "若把 256 或 1 MiB 当成完整审计承诺，就会在最需要证据的长 Turn 里先丢掉尾部记录。",
           12, 500, SANS, fill=ACCENT)
    return d


def main() -> int:
    for diagram in (diagram_rwlock_barrier(), diagram_cancellation_race(),
                    diagram_result_body_bounds()):
        diagram.write()
    return 0


if __name__ == "__main__":
    sys.exit(main())
