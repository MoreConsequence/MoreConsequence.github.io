#!/usr/bin/env python3
"""Generate the three ACP boundary-contract diagrams.

The layout is deterministic and asserted at generation time: every visible
text box is estimated with the same conservative metrics as
scripts/diagram_self_check.py, and the generator refuses to emit an SVG when
two boxes overlap, a run exceeds its card width, or a run leaves the canvas.

Usage:
  python3 scripts/gen-acp-diagrams.py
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
PAPER2 = "#f8fafc"
ACCENT = "#d9531e"
ACCENT_TINT = "#fff7ed"
LINK = "#0284c7"

OUT = SCRIPT_DIR.parent / "public" / "images"


def attr_escape(value: str) -> str:
    """Escape XML attribute content without turning native font quotes into entities."""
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
             stroke: str, sw: float = 1.5, marker: str | None = None,
             dash: str | None = None) -> None:
        extra = f' stroke-dasharray="{dash}"' if dash else ""
        mark = f' marker-end="url(#{marker})"' if marker else ""
        self.add(
            f'<line x1="{x1:g}" y1="{y1:g}" x2="{x2:g}" y2="{y2:g}" '
            f'stroke="{stroke}" stroke-width="{sw:g}"{extra}{mark}/>'
        )

    def path(self, d: str, stroke: str, sw: float = 1.5,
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
                f"over card budget {max_w:.1f}px"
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

    def label(self, cx: float, baseline: float, value: str, size: float = 12,
              weight: int = 600, color: str = MUTED, family: str = SANS,
              pad: float = 10) -> None:
        mono = "monospace" in family
        width = text_width(value, size, mono, weight >= 600)
        top = baseline - size * 0.82 - 4
        height = size * 1.04 + 8
        self.rect(cx - width / 2 - pad, top, width + pad * 2, height,
                  "#ffffff", "#ffffff", 0, rx=4)
        self.text(cx, baseline, value, size, weight, family, "middle", color)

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
            '    <marker id="arrow" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">',
            '      <polygon points="0 0, 8 3, 0 6" fill="#334155"/>',
            "    </marker>",
            '    <marker id="arrow-link" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">',
            '      <polygon points="0 0, 8 3, 0 6" fill="#0284c7"/>',
            "    </marker>",
            '    <marker id="arrow-accent" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">',
            '      <polygon points="0 0, 8 3, 0 6" fill="#d9531e"/>',
            "    </marker>",
            '    <marker id="arrow-danger" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">',
            '      <polygon points="0 0, 8 3, 0 6" fill="#dc2626"/>',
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


def diagram_boundary_normalization() -> Diagram:
    d = Diagram(
        "acp-boundary-normalization",
        1200, 780,
        "ACP 边界契约把动态协议形状收敛为类型化访问",
        "左侧是 RootModel 包装、configOptions、UNSTABLE models 与动态错误载荷等原始 ACP 对象；"
        "中部是 acp_contracts.py 的 Protocol 与 normalize/extract 边界；右侧是 ACPAgent "
        "直接属性访问的 ACPAuthMethod、ACPMcpCapabilities 与 ACPSessionModelState。",
    )
    d.text(40, 44, "ACP 边界契约把动态协议形状收敛为类型化访问", 22, 700, SANS)
    d.text(40, 70, "openhands-sdk · acp_contracts.py → ACPAgent", 12, 500, MONO, fill=SOFT)

    headers = [
        (40, 320, "#f1f5f9", RULE_SOLID, 1.2, "原始 ACP 对象 · 动态形状", MUTED),
        (404, 392, ACCENT_TINT, ACCENT, 1.5, "归一化边界 · Protocol + normalize/extract", "#b45309"),
        (840, 320, "#f1f5f9", RULE_SOLID, 1.2, "ACPAgent 消费端 · 类型化 dataclass", MUTED),
    ]
    for x, w, fill, stroke, sw, label, color in headers:
        d.rect(x, 104, w, 32, fill, stroke, sw, rx=6)
        d.text(x + w / 2, 126, label, 13, 700, SANS, "middle", color, max_w=w - 24)

    rows = [
        {
            "left": ("auth method 原始对象", "ACPAuthMethodProtocol", "type 字段可能缺席"),
            "mid": ("normalize_auth_method(raw)", "Protocol 探测 type 字段", "返回冻结 dataclass"),
            "right": ("ACPAuthMethod", "id: str", "type: str | None = None"),
            "focal": False,
        },
        {
            "left": ("MCP capabilities", "raw: Any", "http / sse 能力位"),
            "mid": ("normalize_mcp_capabilities(raw)", "缺省值 http=False · sse=False", "把缺失能力收敛为布尔"),
            "right": ("ACPMcpCapabilities", "http: bool = False", "sse: bool = False"),
            "focal": False,
        },
        {
            "left": ("configOptions", "ACPRootModelProtocol.root", "首选路径 · 0.8.x"),
            "mid": ("extract_model_config_option(response)", "从 RootModel 取出 options", "产出 via_config_option=True"),
            "right": ("ACPSessionModelState", "via_config_option=True", "下游直接读状态字段"),
            "focal": False,
        },
        {
            "left": ("UNSTABLE legacy models", "ACPSessionModelsResponseProtocol", "current_model_id + available_models"),
            "mid": ("extract_session_models", "configOptions 缺席时回退", "ACPCurrentModelIdProtocol 等"),
            "right": ("ACPSessionModelState", "via_config_option=False", "同一返回类型 · 不同来源"),
            "focal": True,
        },
        {
            "left": ("错误载荷", "raw error info", "字段随版本变化"),
            "mid": ("normalize_acp_error", "在边界内完成字段探测", "下游不触碰 raw"),
            "right": ("归一化错误信息", "稳定字段集合", "ACPAgent 不再解析 raw"),
            "focal": False,
        },
    ]

    for index, row in enumerate(rows):
        y = 160 + index * 108
        d.rect(40, y, 320, 88, "#ffffff", SOFT, 1.5)
        left = row["left"]
        d.text(56, y + 26, left[0], 14, 700, SANS, max_w=288)
        d.text(56, y + 50, left[1], 12, 500, MONO, fill=MUTED, max_w=288)
        d.text(56, y + 70, left[2], 12, 500, SANS, fill=SOFT, max_w=288)

        focal = bool(row["focal"])
        d.rect(404, y, 392, 88, ACCENT_TINT if focal else "#ffffff",
               ACCENT if focal else INK, 2 if focal else 1.5)
        mid = row["mid"]
        d.text(420, y + 27, mid[0], 13, 700, MONO,
               fill="#b45309" if focal else INK, max_w=360)
        d.text(420, y + 51, mid[1], 12, 500, SANS, fill=MUTED, max_w=360)
        d.text(420, y + 71, mid[2], 12, 500, SANS, fill=SOFT, max_w=360)

        d.rect(840, y, 320, 88, "#ffffff", INK, 1.5)
        right = row["right"]
        d.text(856, y + 27, right[0], 14, 700, MONO, max_w=288)
        d.text(856, y + 51, right[1], 12, 500, MONO, fill=MUTED, max_w=288)
        d.text(856, y + 71, right[2], 12, 500, SANS, fill=SOFT, max_w=288)

        cy = y + 44
        d.line(360, cy, 400, cy, MUTED, 1.5, "arrow")
        d.line(796, cy, 836, cy, MUTED, 1.5, "arrow")

    d.line(40, 708, 1160, 708, RULE, 1.2)
    d.text(40, 736,
           "边界内允许动态属性探测与 RootModel 解包；边界外只允许直接属性访问。",
           12, 500, SANS, fill=MUTED)
    d.text(40, 758,
           "commit f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35 · acp_contracts.py L1-12, L300-366",
           11, 500, MONO, fill=SOFT)
    return d


def diagram_bridge_concurrency_redaction() -> Diagram:
    d = Diagram(
        "acp-bridge-concurrency-redaction",
        1200, 860,
        "桥接层双锁两阶段把回调重入变成可判定的死锁边界",
        "Caller Thread 持有 ConversationState FIFOLock 并停泊在 portal.call(_prompt)，"
        "Portal Thread 在 session_update 中执行 _mask_tool_call_entry 与 on_event；"
        "若 on_event 再次获取线程绑定的 FIFOLock 就会死锁。",
    )
    d.text(40, 44, "桥接层双锁两阶段把回调重入变成可判定的死锁边界", 22, 700, SANS)
    d.text(40, 70,
           "_OpenHandsACPBridge · LocalConversation.run ↔ AsyncExecutor portal",
           12, 500, MONO, fill=SOFT)

    # Lifelines first, then activation bars, then messages, then labels.
    d.line(300, 170, 300, 768, RULE_SOLID, 1.2, dash="5,5")
    d.line(900, 170, 900, 768, RULE_SOLID, 1.2, dash="5,5")

    d.rect(290, 232, 20, 488, "#f1f5f9", INK, 1.2, rx=4)
    d.rect(890, 320, 20, 360, "#f1f5f9", INK, 1.2, rx=4)

    # Caller holds the reentrant, thread-bound state lock.
    d.rect(110, 220, 180, 48, ACCENT_TINT, ACCENT, 1.5, rx=6)
    d.text(126, 240, "ConversationState", 12, 700, SANS, max_w=148)
    d.text(126, 256, "FIFOLock · reentrant", 11, 500, MONO, fill="#b45309", max_w=148)

    # Message 1: caller parks inside portal.call.
    d.line(310, 330, 890, 330, LINK, 1.5, "arrow-link")
    d.label(600, 316, "portal.call(_prompt) · 线程停泊", 12, 600, INK, MONO)

    # Portal-side synchronous callback chain.
    d.path("M 910,390 H 960 V 410 H 910", MUTED, 1.5, "arrow")
    d.text(976, 404, "session_update 到达", 12, 500, MONO, fill=MUTED)
    d.path("M 910,470 H 960 V 490 H 910", MUTED, 1.5, "arrow")
    d.text(976, 466, "_mask_tool_call_entry(entry)", 12, 500, MONO, fill=MUTED)
    d.text(976, 490, "→ on_event() 同步", 12, 500, MONO, fill=MUTED)

    # Hazard: re-entering the thread-bound lock from the portal thread.
    d.line(890, 592, 310, 592, "#dc2626", 1.5, "arrow-danger", dash="6,4")
    d.rect(390, 534, 430, 46, "#ffffff", "#ffffff", 0, rx=4)
    d.text(605, 552, "违规：on_event 内 with conversation.state",
           12, 700, SANS, "middle", "#dc2626")
    d.text(605, 572, "FIFOLock 线程绑定 · 跨线程二次加锁会死锁",
           12, 500, SANS, "middle", "#dc2626")

    # Response only returns after notifications are drained.
    d.line(890, 660, 310, 660, MUTED, 1.5, "arrow")
    d.label(600, 646, "prompt response · session_update 已排空", 12, 600, MUTED, SANS)

    # Caller releases the lock after the prompt returns.
    d.text(120, 716, "释放 FIFOLock", 12, 700, SANS, fill=MUTED)
    d.line(236, 708, 290, 708, SOFT, 1.2)

    # Participant boxes on top.
    d.rect(120, 104, 360, 64, "#ffffff", INK, 1.5)
    d.text(140, 132, "Caller Thread", 15, 700, SANS)
    d.text(140, 152, "LocalConversation.run()", 12, 500, MONO, fill=MUTED)
    d.rect(720, 104, 360, 64, "#ffffff", INK, 1.5)
    d.text(740, 132, "Portal Thread", 15, 700, SANS)
    d.text(740, 152, "AsyncExecutor portal", 12, 500, MONO, fill=MUTED)

    d.line(40, 780, 1160, 780, RULE, 1.2)
    d.text(40, 808,
           "脱敏字段：title / raw_input / raw_output / content（在 session_update 入口遮蔽，累加器不持有明文）",
           12, 500, SANS, fill=MUTED)
    d.text(40, 832,
           "commit f0d5a3e · acp_agent.py L1374-1567, L1549-1563",
           11, 500, MONO, fill=SOFT)
    return d


def diagram_cancel_drain_restart() -> Diagram:
    d = Diagram(
        "acp-cancel-drain-restart",
        1400, 700,
        "取消排空超时后会话重启保留身份并重建状态",
        "_drain_cancelled_prompt 用 shield 包装 future 等待排空；TimeoutError 时置 drained=False "
        "并调度 _restart_session_after_drain_timeout 保留会话 ID，再由 "
        "_arestart_session_after_drain_timeout 通过 asyncio.to_thread 执行 init_state 并调用 "
        "load_session 恢复会话记忆。",
    )
    d.text(40, 44, "取消排空超时后会话重启保留身份并重建状态", 22, 700, SANS)
    d.text(40, 70,
           "_drain_cancelled_prompt → _restart_session_after_drain_timeout → _arestart_session_after_drain_timeout",
           12, 500, MONO, fill=SOFT)

    # Main drain row.
    d.rect(48, 170, 200, 100, "#ffffff", INK, 1.5)
    d.text(64, 196, "取消 prompt", 14, 700, SANS, max_w=168)
    d.text(64, 220, "future 已取消", 12, 500, MONO, fill=MUTED, max_w=168)
    d.text(64, 240, "触发排空与重启判定", 12, 500, SANS, fill=SOFT, max_w=168)

    d.rect(296, 150, 300, 140, ACCENT_TINT, ACCENT, 2)
    d.text(312, 176, "_drain_cancelled_prompt(future)", 13, 700, MONO,
           fill="#b45309", max_w=268)
    d.text(312, 202, "asyncio.wait_for(", 11, 500, MONO, fill=MUTED, max_w=268)
    d.text(312, 222, "  asyncio.shield(", 11, 500, MONO, fill=MUTED, max_w=268)
    d.text(312, 242, "    asyncio.wrap_future(future)", 11, 500, MONO, fill=MUTED, max_w=268)
    d.text(312, 262, "  timeout=_ACP_CANCEL_DRAIN_TIMEOUT)", 11, 500, MONO, fill=SOFT, max_w=268)

    d.rect(644, 180, 160, 100, "#ffffff", INK, 1.5)
    d.text(724, 226, "TimeoutError?", 15, 700, SANS, "middle", max_w=128)
    d.text(724, 250, "超时分支", 12, 500, SANS, "middle", fill=MUTED, max_w=128)

    d.rect(852, 176, 210, 100, "#ffffff", INK, 1.5)
    d.text(868, 204, "drained = True", 13, 700, MONO, max_w=178)
    d.text(868, 228, "不调度重启", 12, 500, SANS, fill=MUTED, max_w=178)
    d.text(868, 248, "继续原会话", 12, 500, SANS, fill=SOFT, max_w=178)

    d.rect(1100, 176, 250, 100, "#ffffff", INK, 1.5)
    d.text(1116, 204, "原会话继续", 14, 700, SANS, max_w=218)
    d.text(1116, 228, "无 session 迁移", 12, 500, SANS, fill=MUTED, max_w=218)
    d.text(1116, 248, "无 init_state 重放", 12, 500, SANS, fill=SOFT, max_w=218)

    d.line(248, 220, 296, 220, MUTED, 1.5, "arrow")
    d.line(596, 220, 644, 220, MUTED, 1.5, "arrow")
    d.line(804, 226, 852, 226, MUTED, 1.5, "arrow")
    d.line(1062, 226, 1100, 226, MUTED, 1.5, "arrow")

    # Timeout branch descends, runs left, then enters the restart row.
    d.path("M 724,280 V 350 H 466 V 400", ACCENT, 1.5, "arrow-accent")
    d.rect(500, 314, 200, 20, "#ffffff", "#ffffff", 0, rx=4)
    d.text(600, 328, "是 · TimeoutError", 11, 700, SANS, "middle", "#b45309")

    # Restart row.
    d.rect(296, 400, 340, 110, "#ffffff", INK, 1.5)
    d.text(312, 426, "_restart_session_after_drain_timeout",
           12, 700, MONO, max_w=308)
    d.text(312, 452, "保留会话 ID", 12, 500, SANS, fill=MUTED, max_w=308)
    d.text(312, 472, "交给重启协程复用", 12, 500, SANS, fill=SOFT, max_w=308)

    d.rect(680, 400, 340, 110, "#ffffff", INK, 1.5)
    d.text(696, 426, "_arestart_session_after_drain_timeout",
           12, 700, MONO, max_w=308)
    d.text(696, 450, "await asyncio.to_thread(init_state)",
           12, 500, MONO, fill=MUTED, max_w=308)
    d.text(696, 470, "同步 LookupSecret 回环", 12, 500, SANS, fill=SOFT, max_w=308)
    d.text(696, 490, "不阻塞 server 事件循环", 12, 500, SANS, fill=SOFT, max_w=308)

    d.rect(1064, 400, 300, 110, "#ffffff", INK, 1.5)
    d.text(1080, 426, "load_session()", 14, 700, MONO, max_w=268)
    d.text(1080, 452, "用保留的会话 ID", 12, 500, SANS, fill=MUTED, max_w=268)
    d.text(1080, 472, "恢复会话记忆", 12, 500, SANS, fill=SOFT, max_w=268)
    d.text(1080, 492, "重启后仍可续聊", 12, 500, SANS, fill=SOFT, max_w=268)

    d.line(636, 455, 680, 455, MUTED, 1.5, "arrow")
    d.line(1020, 455, 1064, 455, MUTED, 1.5, "arrow")

    d.line(40, 545, 1360, 545, RULE, 1.2)
    d.text(40, 573,
           "超时分支先保留会话 ID，再在后台重建状态，最后用 load_session() 恢复会话记忆。",
           12, 500, SANS, fill=MUTED)
    d.text(40, 597,
           "init_state() 通过 asyncio.to_thread 卸载，避免同步 LookupSecret HTTP 回环阻塞 server 事件循环。",
           12, 500, SANS, fill=MUTED)
    d.text(40, 625,
           "commit f0d5a3e · acp_agent.py L3811-3890",
           11, 500, MONO, fill=SOFT)
    return d


def main() -> int:
    for diagram in (
        diagram_boundary_normalization(),
        diagram_bridge_concurrency_redaction(),
        diagram_cancel_drain_restart(),
    ):
        diagram.write()
    return 0


if __name__ == "__main__":
    sys.exit(main())
