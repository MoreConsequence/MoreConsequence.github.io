#!/usr/bin/env python3
"""Validate engineering SVG diagrams used by the blog.

Checks, per AGENTS.md section 五 and the engineering-clean profile:

  1. accessible SVG contract: role="img", diagram-prefixed <title>/<desc>,
     aria-labelledby naming title then desc, title as the first child;
  2. every text run uses the native font stack (no remote fonts, no url());
  3. every font size is >= 11px;
  4. estimated text boxes never overlap each other;
  5. every text box stays inside the viewBox;
  6. no script, image, foreignObject or external reference.

The text-box estimate is deliberately conservative (wide glyphs, bold text
wider still). Zero reported overlap therefore means a real zero-overlap
layout with margin, not an exact glyph-metrics measurement.

Usage:
  python3 scripts/diagram_self_check.py public/images/a.svg [b.svg ...]
Exits non-zero when any file fails.
"""

from __future__ import annotations

import argparse
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

NS = "{http://www.w3.org/2000/svg}"
MIN_FONT_SIZE = 11.0
ALLOWED_FAMILY_TOKENS = ("sans-serif", "monospace")
FORBIDDEN_TAGS = {"script", "image", "foreignObject"}


def char_width(ch: str, size: float, mono: bool, bold: bool) -> float:
    """Conservative advance width for one character."""
    code = ord(ch)
    if code >= 0x2E80 or ch in "→←↔✕":
        width = size * 1.02
    elif ch == " ":
        width = size * 0.34
    elif mono:
        width = size * 0.63
    elif ch in "il.,:;|!'`":
        width = size * 0.30
    elif ch in "mwMW@%":
        width = size * 0.90
    elif ch.isupper() or ch.isdigit():
        width = size * 0.68
    else:
        width = size * 0.56
    return width * (1.05 if bold else 1.0)


def text_width(value: str, size: float, mono: bool, bold: bool) -> float:
    return sum(char_width(ch, size, mono, bold) for ch in value)


def is_bold(weight: str) -> bool:
    try:
        return int(weight) >= 600
    except ValueError:
        return weight.strip().lower() in {"bold", "bolder"}


def font_size(node: ET.Element, inherited: float) -> float:
    raw = node.get("font-size")
    if raw is None:
        return inherited
    try:
        return float(raw.replace("px", ""))
    except ValueError:
        return inherited


def font_family(node: ET.Element, inherited: str) -> str:
    return node.get("font-family", inherited)


def font_weight(node: ET.Element, inherited: str) -> str:
    return node.get("font-weight", inherited)


def text_anchor(node: ET.Element, inherited: str) -> str:
    return node.get("text-anchor", inherited)


def bbox(value: str, x: float, y: float, size: float, mono: bool,
         bold: bool, anchor: str) -> tuple[float, float, float, float]:
    width = text_width(value, size, mono, bold)
    if anchor == "middle":
        left = x - width / 2
    elif anchor == "end":
        left = x - width
    else:
        left = x
    return (left, y - size * 0.82, left + width, y + size * 0.22)


def overlap(a: tuple[float, float, float, float],
            b: tuple[float, float, float, float]) -> float:
    width = min(a[2], b[2]) - max(a[0], b[0])
    height = min(a[3], b[3]) - max(a[1], b[1])
    return max(0.0, width) * max(0.0, height)


def parse_viewbox(root: ET.Element) -> tuple[float, float]:
    raw = root.get("viewBox", "")
    try:
        _, _, width, height = (float(part) for part in raw.replace(",", " ").split())
        return width, height
    except ValueError:
        raise ValueError(f"invalid or missing viewBox: {raw!r}")


def walk(node: ET.Element, size: float, family: str, weight: str,
         anchor: str, out: list[dict[str, object]]) -> None:
    size = font_size(node, size)
    family = font_family(node, family)
    weight = font_weight(node, weight)
    anchor = text_anchor(node, anchor)
    if node.tag == f"{NS}text":
        value = "".join(node.itertext()).strip()
        if value:
            x = float(node.get("x", "0").replace("px", ""))
            y = float(node.get("y", "0").replace("px", ""))
            mono = "monospace" in family
            bold = is_bold(weight)
            out.append({
                "value": value,
                "size": size,
                "family": family,
                "x": x,
                "y": y,
                "box": bbox(value, x, y, size, mono, bold, anchor),
            })
    for child in node:
        walk(child, size, family, weight, anchor, out)


def validate(path: Path) -> list[str]:
    errors: list[str] = []
    try:
        root = ET.parse(path).getroot()
    except (OSError, ET.ParseError) as exc:
        return [f"cannot parse SVG: {exc}"]

    width, height = parse_viewbox(root)
    if root.get("role") != "img":
        errors.append('root svg needs role="img"')
    children = list(root)
    first = children[0].tag if children else ""
    if first != f"{NS}title":
        errors.append("<title> must be the first child of the root svg")

    title = root.find(f"{NS}title")
    desc = root.find(f"{NS}desc")
    if title is None or not "".join(title.itertext()).strip():
        errors.append("missing or empty <title>")
    if desc is None or not "".join(desc.itertext()).strip():
        errors.append("missing or empty <desc>")
    if title is not None and desc is not None:
        title_id = title.get("id", "")
        desc_id = desc.get("id", "")
        if title_id in {"", "title"} or desc_id in {"", "desc"}:
            errors.append("title/desc ids must be diagram-prefixed")
        labelled = root.get("aria-labelledby", "").split()
        if labelled != [title_id, desc_id]:
            errors.append("aria-labelledby must name title then desc")

    for node in root.iter():
        local = node.tag.replace(NS, "")
        if local in FORBIDDEN_TAGS:
            errors.append(f"forbidden <{local}> element")
        for attr in ("href", "src", "xlink:href"):
            value = node.get(attr)
            if value and not value.strip().startswith("#"):
                errors.append(f"external reference on <{local}>: {value[:60]}")

    runs: list[dict[str, object]] = []
    walk(root, 14.0, "", "400", "start", runs)

    for run in runs:
        value = str(run["value"])
        size = float(run["size"])
        family = str(run["family"])
        if size < MIN_FONT_SIZE:
            errors.append(f"font-size {size:g}px < 11px on text {value[:30]!r}")
        if not any(token in family for token in ALLOWED_FAMILY_TOKENS):
            errors.append(f"non-native font family on text {value[:30]!r}: {family[:60]}")
        for forbidden in ("http", "url(", "fonts.googleapis", "@import"):
            if forbidden in family.lower():
                errors.append(f"remote font token {forbidden!r} on text {value[:30]!r}")
        box = run["box"]
        assert isinstance(box, tuple)
        if box[0] < -1 or box[1] < -1 or box[2] > width + 1 or box[3] > height + 1:
            errors.append(f"text outside viewBox: {value[:30]!r}")

    for index, left in enumerate(runs):
        for right in runs[index + 1:]:
            area = overlap(left["box"], right["box"])  # type: ignore[arg-type]
            if area > 1.0:
                errors.append(
                    "text overlap: "
                    f"{str(left['value'])[:24]!r} <-> {str(right['value'])[:24]!r}"
                )

    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs="+", type=Path)
    args = parser.parse_args()
    failed = False
    for path in args.files:
        errors = validate(path)
        if errors:
            failed = True
            print(f"FAIL {path}")
            for error in errors:
                print(f"  - {error}")
        else:
            print(f"OK {path}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
