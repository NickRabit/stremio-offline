"""Turns the web client's small preset SVGs into PNGs Kodi can draw."""

import math
import re
from xml.etree import ElementTree

from lib import picture

from . import icons

SIZE = 96
SOURCES = 32.0
SAMPLES = 4
NUMBER = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?")
COUNT = {"M": 2, "L": 2, "H": 1, "V": 1, "C": 6, "S": 4, "Q": 4, "T": 2, "A": 7}
_CACHE = {}


class _Path:
    def __init__(self, words):
        self.words, self.at = words, 0

    def space(self):
        while self.at < len(self.words) and (self.words[self.at].isspace() or self.words[self.at] == ","):
            self.at += 1

    def number(self):
        self.space()
        found = NUMBER.match(self.words, self.at)
        if not found:
            raise ValueError("bad SVG path number")
        self.at = found.end()
        return float(found.group())

    def flag(self):
        self.space()
        if self.at >= len(self.words) or self.words[self.at] not in "01":
            raise ValueError("bad SVG arc flag")
        value = self.words[self.at] == "1"
        self.at += 1
        return value


def _reflect(control, point):
    return 2 * point[0] - control[0], 2 * point[1] - control[1]


def parse_path(words):
    """Read all SVG path commands as the absolute commands `icons.flatten` understands."""
    source = _Path(words)
    command, current, start, previous = None, (0.0, 0.0), (0.0, 0.0), ""
    last_cubic = last_quadratic = None
    out = []
    while True:
        source.space()
        if source.at >= len(words):
            break
        if words[source.at].isalpha():
            command = words[source.at]
            source.at += 1
            if command.upper() == "Z":
                out.append(["Z"])
                current, previous, last_cubic, last_quadratic = start, "", None, None
                continue
        if command is None:
            raise ValueError("SVG path does not start with a command")
        kind = command.upper()
        if kind not in COUNT:
            raise ValueError("unknown SVG path command: %s" % command)
        source.space()
        if source.at >= len(words) or words[source.at].isalpha():
            continue
        relative = command.islower()
        values = []
        for index in range(COUNT[kind]):
            values.append(source.flag() if kind == "A" and index in (3, 4) else source.number())
        point = lambda x, y: (current[0] + x, current[1] + y) if relative else (x, y)
        if kind == "M":
            current = start = point(values[0], values[1])
            out.append(["M", current[0], current[1]])
            command = "l" if relative else "L"
            previous, last_cubic, last_quadratic = "M", None, None
        elif kind == "L":
            current = point(values[0], values[1])
            out.append(["L", current[0], current[1]])
            previous, last_cubic, last_quadratic = "L", None, None
        elif kind == "H":
            current = (current[0] + values[0] if relative else values[0], current[1])
            out.append(["L", current[0], current[1]])
            previous, last_cubic, last_quadratic = "L", None, None
        elif kind == "V":
            current = (current[0], current[1] + values[0] if relative else values[0])
            out.append(["L", current[0], current[1]])
            previous, last_cubic, last_quadratic = "L", None, None
        elif kind in ("C", "S"):
            if kind == "C":
                first, second = point(values[0], values[1]), point(values[2], values[3])
                end = point(values[4], values[5])
            else:
                first = _reflect(last_cubic, current) if previous in ("C", "S") else current
                second, end = point(values[0], values[1]), point(values[2], values[3])
            out.append(["C", first[0], first[1], second[0], second[1], end[0], end[1]])
            current, previous, last_cubic, last_quadratic = end, "C", second, None
        elif kind in ("Q", "T"):
            if kind == "Q":
                control, end = point(values[0], values[1]), point(values[2], values[3])
            else:
                control = _reflect(last_quadratic, current) if previous in ("Q", "T") else current
                end = point(values[0], values[1])
            first = (current[0] + 2 * (control[0] - current[0]) / 3,
                     current[1] + 2 * (control[1] - current[1]) / 3)
            second = (end[0] + 2 * (control[0] - end[0]) / 3,
                      end[1] + 2 * (control[1] - end[1]) / 3)
            out.append(["C", first[0], first[1], second[0], second[1], end[0], end[1]])
            current, previous, last_quadratic, last_cubic = end, "Q", control, None
        elif kind == "A":
            end = point(values[5], values[6])
            out.append(["A", values[0], values[1], values[2], values[3], values[4], end[0], end[1]])
            current, previous, last_cubic, last_quadratic = end, "A", None, None
    return out


def _circle(cx, cy, radius):
    bend = radius * 0.5522847498307936
    return [
        ["M", cx + radius, cy],
        ["C", cx + radius, cy + bend, cx + bend, cy + radius, cx, cy + radius],
        ["C", cx - bend, cy + radius, cx - radius, cy + bend, cx - radius, cy],
        ["C", cx - radius, cy - bend, cx - bend, cy - radius, cx, cy - radius],
        ["C", cx + bend, cy - radius, cx + radius, cy - bend, cx + radius, cy],
        ["Z"],
    ]


def _color(value):
    value = str(value or "").strip()
    if len(value) == 4:
        value = "#" + "".join(one * 2 for one in value[1:])
    if not re.fullmatch(r"#[0-9a-fA-F]{6}", value):
        raise ValueError("unsupported SVG fill: %s" % value)
    return int(value[1:3], 16), int(value[3:5], 16), int(value[5:7], 16)


def _events(paths, y, evenodd):
    found = []
    for points in paths:
        if len(points) < 3:
            continue
        for (x1, y1), (x2, y2) in zip(points, points[1:] + points[:1]):
            if y1 == y2 or y < min(y1, y2) or y >= max(y1, y2):
                continue
            found.append((x1 + (y - y1) * (x2 - x1) / (y2 - y1), 1 if y2 > y1 else -1))
    found.sort()
    spans, winding, left = [], 0, None
    for x, direction in found:
        before = winding
        winding = (winding + 1) & 1 if evenodd else winding + direction
        if not before and winding:
            left = x
        elif before and not winding:
            spans.append((left, x))
            left = None
    return spans


def _layer(paths, color, evenodd, pixels):
    scale = SIZE / SOURCES
    coverage = [0.0] * (SIZE * SIZE)
    for py in range(SIZE):
        for sample in range(SAMPLES):
            y = (py + (sample + 0.5) / SAMPLES) / scale
            for left, right in _events(paths, y, evenodd):
                first = max(0, int(math.floor(left * scale)))
                last = min(SIZE - 1, int(math.ceil(right * scale)) - 1)
                for px in range(first, last + 1):
                    overlap = min(right, (px + 1) / scale) - max(left, px / scale)
                    coverage[py * SIZE + px] += max(0.0, overlap * scale) / SAMPLES
    red, green, blue = color
    for at, cover in enumerate(coverage):
        if cover <= 0:
            continue
        old = pixels[at]
        alpha = cover + old[3] / 255 * (1 - cover)
        pixels[at] = (
            round((red * cover + old[0] * old[3] / 255 * (1 - cover)) / alpha),
            round((green * cover + old[1] * old[3] / 255 * (1 - cover)) / alpha),
            round((blue * cover + old[2] * old[3] / 255 * (1 - cover)) / alpha),
            alpha * 255,
        )


def render(svg):
    root = ElementTree.fromstring(svg)
    pixels = [(0, 0, 0, 0.0)] * (SIZE * SIZE)
    for item in root.iter():
        tag = item.tag.rsplit("}", 1)[-1]
        fill = item.attrib.get("fill", "none")
        if fill == "none":
            continue
        if tag == "path":
            commands = parse_path(item.attrib.get("d", ""))
        elif tag == "circle":
            commands = _circle(float(item.attrib.get("cx", 0)), float(item.attrib.get("cy", 0)),
                               float(item.attrib.get("r", 0)))
        else:
            continue
        paths = icons.flatten(commands)
        _layer(paths, _color(fill), item.attrib.get("fill-rule") == "evenodd", pixels)
    flat = [tuple(max(0, min(255, round(one))) for one in pixel) for pixel in pixels]
    return picture.png(SIZE, SIZE, lambda x, y: flat[y * SIZE + x])


def write(source, target):
    """Write one small PNG for every preset SVG in `source`."""
    target.mkdir(parents=True, exist_ok=True)
    for path in sorted(source.glob("*.svg")):
        stat = path.stat()
        key = (str(path), stat.st_mtime_ns, stat.st_size)
        data = _CACHE.get(key)
        if data is None:
            data = render(path.read_bytes())
            _CACHE[key] = data
        (target / (path.stem + ".png")).write_bytes(data)
