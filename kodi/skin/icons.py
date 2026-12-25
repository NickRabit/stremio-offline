"""The icons of the buttons, drawn on the spot. Shapes live in a square from 0 to 24."""

import math

from lib import picture

SIDE, FINE = 96, 3
BRIGHT, DARK, PANEL, ACCENT = (242, 244, 248), (24, 10, 5), (29, 36, 48), (255, 138, 76)


def _line(x, y, ax, ay, bx, by, thick):
    dx, dy = bx - ax, by - ay
    at = max(0, min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(x - ax - at * dx, y - ay - at * dy) <= thick / 2


def _inside(x, y, points):
    found = False
    for (ax, ay), (bx, by) in zip(points, points[1:] + points[:1]):
        if (ay > y) != (by > y) and x < (bx - ax) * (y - ay) / (by - ay) + ax:
            found = not found
    return found


def _star(reach):
    return [(12 + math.sin(math.pi * at / 5) * r, 12.8 - math.cos(math.pi * at / 5) * r)
            for at in range(10) for r in (reach if at % 2 == 0 else reach * 0.45,)]


OUTER, INNER = _star(10), _star(6.6)


def _tick(x, y, thick):
    return _line(x, y, 7.5, 12.4, 10.6, 15.4, thick) or _line(x, y, 10.6, 15.4, 16.6, 9, thick)


SHAPES = {
    "restart": lambda x, y: 5 <= x <= 7.4 and 5 <= y <= 19 or _inside(x, y, [(19, 5), (19, 19), (8.6, 12)]),
    "sources": lambda x, y: any(_line(x, y, 9, at, 20, at, 2.2) or math.hypot(x - 4.6, y - at) <= 1.5 for at in (6, 12, 18)),
    "star": lambda x, y: _inside(x, y, OUTER) and not _inside(x, y, INNER),
    "star-on": lambda x, y: _inside(x, y, OUTER),
    "seen": lambda x, y: 7.7 <= math.hypot(x - 12, y - 12) <= 9.7 or _tick(x, y, 2),
    "seen-on": lambda x, y: math.hypot(x - 12, y - 12) <= 9.7 and not _tick(x, y, 2.6),
    "search": lambda x, y: 4.6 <= math.hypot(x - 10, y - 10) <= 6.8 or _line(x, y, 15, 15, 20, 20, 2.6),
    "grid": lambda x, y: any(left <= x <= left + 6.6 and top <= y <= top + 6.6 for left in (4, 13.4) for top in (4, 13.4)),
    "folder": lambda x, y: 3 <= x <= 21 and 7.6 <= y <= 19 or 3 <= x <= 10.6 and 5 <= y <= 9,
    "menu": lambda x, y: any(_line(x, y, 5, at, 19, at, 2.2) for at in (6.5, 12, 17.5)),
}
ON_BUTTONS = ("restart", "sources", "star", "star-on", "seen", "seen-on")
IN_RAIL = ("search", "grid", "folder", "menu")


def _cover(shape, zoom):
    """How much of each pixel the shape covers; `zoom` below 1 leaves a margin."""
    step, spots = 24 / SIDE, [(at + 0.5) / FINE for at in range(FINE)]

    def one(px, py):
        hit = sum(shape((x - 12) / zoom + 12, (y - 12) / zoom + 12)
                  for x in ((px + part) * step for part in spots) for y in ((py + part) * step for part in spots))
        return hit / FINE ** 2

    return [[one(px, py) for px in range(SIDE)] for py in range(SIDE)]


def write(media):
    for name in ON_BUTTONS:
        cover = _cover(SHAPES[name], 0.56)
        for state, ink, ground in (("", BRIGHT, PANEL), ("-focus", DARK, ACCENT)):
            (media / ("icon-%s%s.png" % (name, state))).write_bytes(picture.png(SIDE, SIDE, lambda x, y: tuple(
                round(ground[at] + (ink[at] - ground[at]) * cover[y][x]) for at in range(3)) + (255,)))
    for name in IN_RAIL:
        cover = _cover(SHAPES[name], 1)
        (media / ("icon-%s.png" % name)).write_bytes(picture.png(SIDE, SIDE, lambda x, y: (255, 255, 255, round(255 * cover[y][x]))))
