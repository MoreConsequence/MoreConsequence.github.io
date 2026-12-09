#!/usr/bin/env python3
"""Generate the three diagrams for agent-secret-registry-and-tool-redaction.

Writes HTML sources to diagrams/llm-systems/; scripts/export-diagrams.py derives
the public/images SVG. Every text run is checked at generation time with the
same conservative metrics as scripts/diagram_self_check.py, so an overlapping
or out-of-canvas layout refuses to emit.

Usage:
  python3 scripts/gen-secret-registry-diagrams.py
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
ACCENT_DARK = "#b45309"
ACCENT_TINT = "#fff7ed"
LINK = "#0284c7"

OUT_DIR = SCRIPT_DIR.parent / "diagrams" / "llm-systems"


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
        self.add(
            f'<rect x="{cx - width / 2 - pad:g}" y="{top:g}" '
            f'width="{width + pad * 2:g}" height="{height:g}" '
            f'rx="4" fill="#ffffff"/>'
        )
        self.text(cx, baseline, value, size, weight, family, "middle", color)

    def card(self, x: float, y: float, w: float, h: float, tag: str,
             name: str, lines: list[tuple[str, str, str, int]],
             focal: bool = False, name_size: float = 14,
             name_family: str = MONO) -> None:
        self.rect(x, y, w, h, ACCENT_TINT if focal else "#ffffff",
                  ACCENT if focal else INK, 1.5)
        self.text(x + 20, y + 30, tag, 12, 700, MONO, fill=SOFT,
                  max_w=w - 40)
        self.text(x + 20, y + 62, name, name_size, 700, name_family,
                  fill=ACCENT_DARK if focal else INK, max_w=w - 40)
        if lines:
            last_baseline = y + 94 + (len(lines) - 1) * 24
            if last_baseline + 12 > y + h:
                raise ValueError(
                    f"{self.slug}: card {name!r} has {len(lines)} lines, "
                    f"last baseline {last_baseline:g} exceeds card bottom {y + h:g}"
                )
        for index, (value, family, color, weight) in enumerate(lines):
            self.text(x + 20, y + 94 + index * 24, value, 12, weight,
                      family, fill=color, max_w=w - 40)

    def arrow(self, x1: float, y1: float, x2: float, y2: float,
              color: str = MUTED, accent: bool = False) -> None:
        self.line(x1, y1, x2, y2, color, 1.5,
                  "arrow-accent" if accent else "arrow")

    def svg(self) -> str:
        return "\n".join([
            f'<svg viewBox="0 0 {self.width} {self.height}" '
            f'role="img" aria-labelledby="{self.slug}-title {self.slug}-desc" '
            'xmlns="http://www.w3.org/2000/svg">',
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
        ])

    def write(self) -> Path:
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        path = OUT_DIR / f"{self.slug}.html"
        content = "\n".join([
            "<!DOCTYPE html>",
            '<html lang="zh-CN">',
            "<head>",
            '<meta charset="utf-8">',
            f"<title>{html.escape(self.title)}</title>",
            "<style>",
            "  body { margin: 0; background: #ffffff; }",
            "  svg { display: block; margin: 0 auto; max-width: 100%; height: auto; }",
            "</style>",
            "</head>",
            "<body>",
            self.svg(),
            "</body>",
            "</html>",
            "",
        ])
        path.write_text(content, encoding="utf-8")
        print(f"wrote {path} ({len(self.texts)} text runs)")
        return path


def diagram_secret_registry_flow() -> Diagram:
    d = Diagram(
        "openhands-secret-registry-flow",
        1400, 740,
        "密钥从引用到输出要经过识别、注入、记账与保形遮蔽四道关口",
        "SecretRegistry.find_secrets_in_text 先找出被文本提到的 key，"
        "get_secrets_as_env_vars 只把被引用的密钥注入环境变量，"
        "track_exported_values 把已导出的值记入 _exported_values 供后续遮蔽复用，"
        "FAILED_LOOKUP_RETRY_SECONDS 为 60.0；_mask_value 保留 Enum、data URL 与 "
        "NamedTuple，_mask_model 用 model_copy 保留私有属性并跳过 SkipSecretMasking 字段。",
    )
    d.text(40, 44, "密钥从引用到输出要经过识别、注入、记账与保形遮蔽四道关口",
           22, 700, SANS)
    d.text(40, 72,
           "SecretRegistry · find_secrets_in_text → get_secrets_as_env_vars → "
           "track_exported_values → _mask_value / _mask_model",
           12, 500, MONO, fill=SOFT)

    xs = [40, 380, 720, 1060]
    cards = [
        ("① 识别引用", "find_secrets_in_text", [
            ("key.lower() in text.lower()", MONO, MUTED, 500),
            ("大小写不敏感的子串匹配", SANS, SOFT, 400),
            ("只回答哪些 key 被提及", SANS, SOFT, 400),
            ("不负责取值与解密", SANS, SOFT, 400),
        ]),
        ("② 最小注入", "get_secrets_as_env_vars", [
            ("只注入命令实际引用的密钥", SANS, MUTED, 500),
            ("_failed_lookups: dict[str, float]", MONO, MUTED, 500),
            ("FAILED_LOOKUP_RETRY_SECONDS = 60.0", MONO, MUTED, 500),
            ("失败源 60 秒内不再重试", SANS, SOFT, 400),
        ]),
        ("③ 记账", "track_exported_values", [
            ("_exported_values: dict[str, str]", MONO, MUTED, 500),
            ("_exported_values_lock: RLock", MONO, MUTED, 500),
            ("被导出的值进入遮蔽表", SANS, SOFT, 400),
            ("来源后续失败仍保持一致替换", SANS, SOFT, 400),
        ]),
        ("④ 输出遮蔽", "_mask_value / _mask_model", [
            ("按运行时类型递归处理", SANS, MUTED, 500),
            ("Enum / NamedTuple / BaseModel", MONO, MUTED, 500),
            ("保形，不降级为 str", SANS, SOFT, 400),
            ("规则见下方两条说明", SANS, SOFT, 400),
        ]),
    ]
    for x, (tag, name, lines) in zip(xs, cards):
        d.card(x, 120, 300, 180, tag, name, lines, focal=(x == 1060))
    for x in xs[:-1]:
        d.arrow(x + 300, 210, x + 336, 210)

    d.text(40, 352, "两条保形规则让脱敏穿过类型系统，而不是把结构压平",
           16, 700, SANS)

    d.rect(40, 376, 640, 220, "#ffffff", INK, 1.5)
    d.text(60, 414, "_mask_value(value, mask, *,", 13, 700, MONO,
           max_w=600)
    d.text(60, 438, "skip_secret_masking=False, preserve_data_urls=False)", 13,
           700, MONO, max_w=600)
    d.text(60, 462, "L29-95 · 逐类型保形", 12, 500, MONO, fill=SOFT, max_w=600)
    left_bullets = [
        ("Enum 成员原样返回，不降级为 str（L38-42）", SANS, MUTED),
        ("preserve_data_urls=True 时保留 data URL（L46-47）", MONO, MUTED),
        ('hasattr(value, "_fields") → type(value)(*items)（L71-73）', MONO, MUTED),
        ("其余容器与标量递归应用同一 mask", SANS, SOFT),
    ]
    for index, (value, family, color) in enumerate(left_bullets):
        d.text(60, 492 + index * 28, "·", 12, 700, SANS, fill=ACCENT, max_w=20)
        d.text(76, 492 + index * 28, value, 12, 500, family, fill=color,
               max_w=580)

    d.rect(720, 376, 640, 220, "#ffffff", INK, 1.5)
    d.text(740, 414, "_mask_model(model, mask)", 14, 700, MONO, max_w=600)
    d.text(740, 440, "L98-115 · BaseModel 专用", 12, 500, MONO, fill=SOFT,
           max_w=600)
    right_bullets = [
        ("model_copy 而非 validate 回环，私有属性保留", SANS, MUTED),
        ("跳过带 SkipSecretMasking 标记的字段", SANS, MUTED),
        ("跳过 field_is_literal(field) 为真的字段", SANS, MUTED),
        ("类型不变，序列化与校验契约保持", SANS, SOFT),
    ]
    for index, (value, family, color) in enumerate(right_bullets):
        d.text(740, 492 + index * 28, "·", 12, 700, SANS, fill=ACCENT, max_w=20)
        d.text(756, 492 + index * 28, value, 12, 500, family, fill=color,
               max_w=580)

    d.line(40, 630, 1360, 630, RULE, 1.2)
    d.text(40, 658,
           "注入最小化与遮蔽完备性是两条独立约束：前者缩小暴露面，后者保证已导出的值在输出中仍被替换。",
           12, 500, SANS, fill=MUTED)
    d.text(40, 682,
           "遮蔽依赖 track_exported_values 的记账：来源后续调用失败，已导出的值仍能一致替换。",
           12, 500, SANS, fill=MUTED)
    d.text(40, 712,
           "OpenHands software-agent-sdk @ f0d5a3e · secret_registry.py L26, L29-115, L130-233",
           11, 500, MONO, fill=SOFT)
    return d


def diagram_streaming_lookahead_masker() -> Diagram:
    d = Diagram(
        "openhands-streaming-lookahead-masker",
        1400, 750,
        "跨块密钥必须留在回看窗口里，正则才有机会看到完整匹配",
        "同一密钥被切成 chunk N 与 chunk N+1 两段；feed(text) 把分块并入 _held，"
        "计算 cut = max(len(_held) - _max_len + 1, 0)，_release(pattern, cut) 只替换 "
        "start < cut 的匹配为 <secret-hidden>，cut 右侧继续保留最多 _max_len - 1 个字符，"
        "流结束时由 flush() 释放尾部。",
    )
    d.text(40, 44, "跨块密钥必须留在回看窗口里，正则才有机会看到完整匹配",
           22, 700, SANS)
    d.text(40, 72,
           "Streaming Lookahead Masker · feed(text) → _release(pattern, cut) → flush() · "
           "secret_registry.py L130-160",
           12, 500, MONO, fill=SOFT)

    # Chunk stream.
    chunks = [
        (40, 280, "chunk N-1", "已消费并下发", SANS),
        (360, 420, "chunk N", "尾部：api_key=ABC", MONO),
        (820, 420, "chunk N+1", "开头：DEF", MONO),
    ]
    for x, w, name, sample, family in chunks:
        d.rect(x, 120, w, 80, "#ffffff", SOFT, 1.5)
        d.text(x + 20, 152, name, 14, 700, MONO, fill=INK, max_w=w - 40)
        d.text(x + 20, 178, sample, 12, 500, family, fill=SOFT, max_w=w - 40)
    d.arrow(320, 160, 356, 160)
    d.arrow(780, 160, 816, 160)
    d.text(780, 106, "同一密钥被分块切开", 12, 700, SANS, fill=ACCENT_DARK)

    # Buffer strip.
    d.rect(80, 240, 1240, 120, PAPER2, RULE_SOLID, 1.2)
    d.line(940, 224, 940, 360, RULE_SOLID, 1.2, dash="5,5")
    d.text(952, 234, "cut", 11, 700, MONO, fill=MUTED)
    d.text(100, 272, "start < cut · 已替换并下发", 12, 600, SANS, fill=MUTED)
    d.text(980, 272, "滞留区 _held · 最多 _max_len - 1 个字符", 12, 600, SANS,
           fill=ACCENT_DARK)
    d.rect(850, 306, 170, 40, ACCENT_TINT, ACCENT, 1.5, rx=6)
    d.text(935, 332, "SECRET 跨块", 12, 700, SANS, "middle", ACCENT_DARK)

    d.arrow(570, 204, 570, 240)
    d.label(632, 220, "feed(text)", 11, 600, MUTED, MONO)

    # Four steps of one feed/release cycle.
    steps = [
        ("① 输入", "feed(text)", [
            ("_held += text", MONO, MUTED, 500),
            ("新分块先并入缓冲", SANS, SOFT, 400),
            ("不立即整段下发", SANS, SOFT, 400),
            ("等待切点判定", SANS, SOFT, 400),
        ]),
        ("② 切点", "计算 cut", [
            ("len(_held) - _max_len + 1", MONO, MUTED, 500),
            ("取 max(x, 0) 作为切点", SANS, MUTED, 500),
            ("右侧最多保留", SANS, SOFT, 400),
            ("_max_len - 1 个字符", MONO, SOFT, 400),
        ]),
        ("③ 替换", "_release(pattern, cut)", [
            ("只处理 start < cut 的匹配", MONO, MUTED, 500),
            ("替换为 <secret-hidden>", MONO, MUTED, 500),
            ("跨 cut 的完整匹配同样替换", SANS, SOFT, 400),
            ("未命中前缀继续滞留", SANS, SOFT, 400),
        ]),
        ("④ 收尾", "flush()", [
            ("流结束时释放剩余 _held", SANS, MUTED, 500),
            ("不 flush 会丢尾部字符", SANS, MUTED, 500),
            ("只在 EOF 调用一次", SANS, SOFT, 400),
            ("随后结束本次脱敏", SANS, SOFT, 400),
        ]),
    ]
    for x, (tag, name, lines) in zip([40, 380, 720, 1060], steps):
        d.card(x, 430, 300, 180, tag, name, lines, focal=(x == 1060))
    for x in [40, 380, 720]:
        d.arrow(x + 300, 520, x + 336, 520)

    d.line(40, 650, 1360, 650, RULE, 1.2)
    d.text(40, 678,
           "回看窗口把输出滞后控制在 _max_len - 1 个字符以内，代价是流结束必须调用 flush() 收尾。",
           12, 500, SANS, fill=MUTED)
    d.text(40, 702,
           "没有这层回看，密钥被切在两次 feed 之间时，任何一侧的局部文本都无法命中完整正则。",
           12, 500, SANS, fill=MUTED)
    d.text(40, 730,
           "commit f0d5a3e · secret_registry.py L130-160（feed / _release / flush）",
           11, 500, MONO, fill=SOFT)
    return d


def diagram_secret_exposure_trajectory() -> Diagram:
    d = Diagram(
        "openhands-secret-exposure-trajectory",
        1400, 900,
        "同一份密钥在入站解密与出站清洗两侧都要被重新识别",
        "X-Expose-Secrets 的 legacy true 被映射为 encrypted，parse_expose_secrets_header "
        "拒绝非法值并返回 400；decrypt_incoming_llm_secrets 只解密 LLM_SECRET_FIELDS 中"
        "以 FERNET_TOKEN_PREFIX 开头的字段，缺少 OH_SECRET_KEY 时返回 503；"
        "redacted_json_bytes 在 .json 与 .jsonl 导出中同时擦除明文与 Fernet 密文。",
    )
    d.text(40, 44, "同一份密钥在入站解密与出站清洗两侧都要被重新识别",
           22, 700, SANS)
    d.text(40, 72,
           "_secrets_exposure.py · _secret_redaction.py · X-Expose-Secrets → LLM → "
           "trajectory export",
           12, 500, MONO, fill=SOFT)

    d.text(40, 110, "入站解密边界", 13, 700, SANS, fill=INK)
    d.text(480, 110, "运行时内存", 13, 700, SANS, fill=INK)
    d.text(960, 110, "出站清洗边界", 13, 700, SANS, fill=INK)

    d.card(40, 130, 340, 156, "请求头", "X-Expose-Secrets", [
        ("encrypted · plaintext · 缺省", MONO, MUTED, 500),
        ('legacy "true" → encrypted（L41-44）', MONO, MUTED, 500),
        ("非法值 → Invalid（400）", SANS, SOFT, 400),
    ])
    d.card(40, 310, 340, 156, "解析", "parse_expose_secrets_header", [
        ("(request) → ExposeSecretsMode | None", MONO, MUTED, 500),
        ("L30-52 · 归一化为三值", MONO, SOFT, 400),
        ("缺省与非法值分开处理", SANS, SOFT, 400),
    ])
    d.card(40, 490, 340, 180, "解密", "decrypt_incoming_llm_secrets", [
        ("仅 LLM_SECRET_FIELDS 中的字段", SANS, MUTED, 500),
        ("仅 FERNET_TOKEN_PREFIX 开头", MONO, MUTED, 500),
        ("model_copy(update=updates)", MONO, MUTED, 500),
        ("密文不二次加密，也不原样转发", SANS, SOFT, 400),
    ])

    d.arrow(210, 290, 210, 306)
    d.arrow(210, 470, 210, 486)

    d.card(480, 490, 440, 180, "运行时", "LLM 客户端持有明文", [
        ("api_key 在进程内是可读字符串", SANS, MUTED, 500),
        ("只有进入内存的字段才需要解密", SANS, MUTED, 500),
        ("MissingCipherError → 503（L97-108）", MONO, MUTED, 500),
        ("缺 OH_SECRET_KEY 时拒绝服务而不是降级", SANS, SOFT, 400),
    ], focal=True, name_size=15, name_family=SANS)

    d.arrow(380, 580, 476, 580, accent=True)

    d.card(960, 130, 400, 156, "导出", "轨迹 .json / .jsonl", [
        ("对话事件与 LLM 配置", SANS, MUTED, 500),
        ("落盘前必须经过清洗层", SANS, SOFT, 400),
        ("同一份轨迹有两种序列化形态", SANS, SOFT, 400),
    ], name_size=14, name_family=MONO)
    d.card(960, 310, 400, 180, "判定", "_is_secret_value(key, value)", [
        ("key ∈ TRAJECTORY_SECRET_FIELDS", MONO, MUTED, 500),
        ("或 value 以 FERNET 前缀开头", SANS, MUTED, 500),
        ("TRAJECTORY_SECRET_FIELDS =", MONO, MUTED, 500),
        ('LLM_SECRET_FIELDS + "llm_api_key"', MONO, MUTED, 500),
    ])
    d.card(960, 510, 400, 160, "清洗", "redacted_json_bytes(data, path)", [
        ("写回 REDACTED_SECRET_VALUE", MONO, MUTED, 500),
        (".json 与 .jsonl 共用同一入口", SANS, MUTED, 500),
        ("非 UTF-8 / 非 JSON 字节不动", SANS, SOFT, 400),
    ])

    d.arrow(1160, 290, 1160, 306)
    d.arrow(1160, 494, 1160, 506)

    # Runtime hands the trajectory to the export boundary.
    d.path("M 700,490 V 203 Q 700,195 708,195 H 960", MUTED, 1.5, "arrow")
    d.label(820, 181, "轨迹落盘", 11, 600, MUTED, SANS)

    d.rect(40, 710, 1320, 140, PAPER2, RULE, 1.2)
    d.text(60, 744, "密文不是安全终点，字段名也不是唯一判据",
           14, 700, SANS, fill=INK)
    d.text(60, 774,
           "持有 OH_SECRET_KEY 的一方可以还原以 gAAAAA 开头的 Fernet 密文，因此清洗同时扫描明文与密文形态。",
           12, 500, SANS, fill=MUTED)
    d.text(60, 800,
           "清洗只接管可解析的 .json/.jsonl；非 UTF-8 或非 JSON 字节按原样保留（L41-116）。",
           12, 500, SANS, fill=MUTED)
    d.text(60, 826,
           "commit f0d5a3e · _secrets_exposure.py L30-108 · _secret_redaction.py L21-116",
           11, 500, MONO, fill=SOFT)
    return d


def main() -> int:
    for diagram in (
        diagram_secret_registry_flow(),
        diagram_streaming_lookahead_masker(),
        diagram_secret_exposure_trajectory(),
    ):
        diagram.write()
    return 0


if __name__ == "__main__":
    sys.exit(main())
