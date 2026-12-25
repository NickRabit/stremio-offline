"""The icons of the buttons, drawn on the spot. Shapes live in a square from 0 to 24."""

import math

from lib import picture

from . import tv

SIDE, FINE = 96, 3
BRIGHT, DARK, PANEL, ACCENT = (242, 244, 248), (24, 10, 5), (29, 36, 48), (255, 138, 76)
WIDTH, HEIGHT = 24.0, 24.0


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


def _cubic(start, first, second, end, steps=16):
    points = []
    for step in range(1, steps + 1):
        t = step / steps
        left = 1 - t
        points.append((left ** 3 * start[0] + 3 * left ** 2 * t * first[0] + 3 * left * t ** 2 * second[0] + t ** 3 * end[0],
                       left ** 3 * start[1] + 3 * left ** 2 * t * first[1] + 3 * left * t ** 2 * second[1] + t ** 3 * end[1]))
    points[-1] = end
    return points


def _arc(start, radius, large, sweep, end):
    """The points between two arc ends, excluding the start."""
    rx, ry, degrees = abs(radius[0]), abs(radius[1]), radius[2] % 360
    x, y = start
    if rx == 0 or ry == 0 or start == end:
        return [] if start == end else [end]
    angle = math.radians(degrees)
    cos, sin = math.cos(angle), math.sin(angle)
    half_x, half_y = (x - end[0]) / 2, (y - end[1]) / 2
    turned_x = cos * half_x + sin * half_y
    turned_y = -sin * half_x + cos * half_y
    scale = turned_x ** 2 / rx ** 2 + turned_y ** 2 / ry ** 2
    if scale > 1:
        scale = math.sqrt(scale)
        rx, ry = rx * scale, ry * scale
    top = rx ** 2 * ry ** 2 - rx ** 2 * turned_y ** 2 - ry ** 2 * turned_x ** 2
    bottom = rx ** 2 * turned_y ** 2 + ry ** 2 * turned_x ** 2
    factor = math.sqrt(max(0.0, top / bottom)) if bottom else 0.0
    if bool(large) == bool(sweep):
        factor = -factor
    centre_x = factor * rx * turned_y / ry
    centre_y = -factor * ry * turned_x / rx
    middle_x = cos * centre_x - sin * centre_y + (x + end[0]) / 2
    middle_y = sin * centre_x + cos * centre_y + (y + end[1]) / 2

    def direction(ax, ay, bx, by):
        angle = math.atan2(ax * by - ay * bx, ax * bx + ay * by)
        return angle

    ux, uy = (turned_x - centre_x) / rx, (turned_y - centre_y) / ry
    vx, vy = (-turned_x - centre_x) / rx, (-turned_y - centre_y) / ry
    first = direction(1, 0, ux, uy)
    turn_angle = direction(ux, uy, vx, vy)
    if not sweep and turn_angle > 0:
        turn_angle -= 2 * math.pi
    elif sweep and turn_angle < 0:
        turn_angle += 2 * math.pi
    steps = max(4, int(math.ceil(abs(turn_angle) / (math.pi / 30))))
    points = []
    for step in range(1, steps + 1):
        at = first + turn_angle * step / steps
        ellipse_x, ellipse_y = rx * math.cos(at), ry * math.sin(at)
        points.append((cos * ellipse_x - sin * ellipse_y + middle_x,
                       sin * ellipse_x + cos * ellipse_y + middle_y))
    points[-1] = end
    return points


def flatten(commands):
    """Flatten absolute path commands into connected polylines."""
    paths, current, start = [], None, None
    for command in commands:
        if not isinstance(command, (list, tuple)) or not command:
            raise ValueError("empty path command")
        kind = command[0]
        if kind in ("M", "L"):
            if len(command) != 3:
                raise ValueError("bad %s command" % kind)
            point = (float(command[1]), float(command[2]))
            if kind == "M":
                current = [point]
                paths.append(current)
                start = point
            else:
                if current is None:
                    raise ValueError("line before move")
                current.append(point)
        elif kind == "C":
            if len(command) != 7 or current is None:
                raise ValueError("bad C command")
            current.extend(_cubic(current[-1], (float(command[1]), float(command[2])),
                                  (float(command[3]), float(command[4])),
                                  (float(command[5]), float(command[6]))))
        elif kind == "A":
            if len(command) != 8 or current is None:
                raise ValueError("bad A command")
            current.extend(_arc(current[-1], tuple(float(value) for value in command[1:4]),
                                command[4], command[5], (float(command[6]), float(command[7]))))
        elif kind == "Z":
            if len(command) != 1 or current is None or start is None:
                raise ValueError("bad Z command")
            if current[-1] != start:
                current.append(start)
        else:
            raise ValueError("unknown path command: %s" % kind)
    return paths


def _stroke(paths):
    """Rasterise round, two-unit strokes into white coverage."""
    pixels = bytearray(SIDE * SIDE)
    scale, radius = SIDE / WIDTH, 1.0
    pixel = WIDTH / SIDE
    reach = radius + pixel / 2
    for path in paths:
        for (ax, ay), (bx, by) in zip(path, path[1:]):
            dx, dy = bx - ax, by - ay
            length = dx * dx + dy * dy
            left = max(0, int(math.floor((min(ax, bx) - reach) * scale - 0.5)))
            right = min(SIDE - 1, int(math.ceil((max(ax, bx) + reach) * scale - 0.5)))
            top = max(0, int(math.floor((min(ay, by) - reach) * (SIDE / HEIGHT) - 0.5)))
            bottom = min(SIDE - 1, int(math.ceil((max(ay, by) + reach) * (SIDE / HEIGHT) - 0.5)))
            for py in range(top, bottom + 1):
                y = (py + 0.5) / (SIDE / HEIGHT)
                row = py * SIDE
                for px in range(left, right + 1):
                    x = (px + 0.5) / scale
                    at = 0.0 if not length else max(0.0, min(1.0, ((x - ax) * dx + (y - ay) * dy) / length))
                    distance = (x - ax - at * dx) ** 2 + (y - ay - at * dy) ** 2
                    if distance < reach * reach:
                        cover = (radius - math.sqrt(distance)) / pixel + 0.5
                        value = round(255 * max(0.0, min(1.0, cover)))
                        if value > pixels[row + px]:
                            pixels[row + px] = value
    return [pixels[py * SIDE:(py + 1) * SIDE] for py in range(SIDE)]


def _fill(points):
    """Rasterise a filled polygon into white coverage."""
    pixels = bytearray(SIDE * SIDE)
    scale, samples = SIDE / WIDTH, 4
    left = max(0, int(math.floor(min(x for x, _ in points) * scale)))
    right = min(SIDE - 1, int(math.ceil(max(x for x, _ in points) * scale)) - 1)
    top = max(0, int(math.floor(min(y for _, y in points) * (SIDE / HEIGHT))))
    bottom = min(SIDE - 1, int(math.ceil(max(y for _, y in points) * (SIDE / HEIGHT))) - 1)
    for py in range(top, bottom + 1):
        for px in range(left, right + 1):
            hits = 0
            for sy in range(samples):
                y = (py + (sy + 0.5) / samples) / (SIDE / HEIGHT)
                for sx in range(samples):
                    x = (px + (sx + 0.5) / samples) / scale
                    hits += _inside(x, y, points)
            pixels[py * SIDE + px] = round(255 * hits / samples ** 2)
    return [pixels[py * SIDE:(py + 1) * SIDE] for py in range(SIDE)]


def _write(media, name, cover):
    (media / name).write_bytes(picture.png(SIDE, SIDE, lambda x, y: (255, 255, 255, cover[y][x])))


def _cover(shape, zoom):
    """How much of each pixel the shape covers; `zoom` below 1 leaves a margin."""
    step, spots = 24 / SIDE, [(at + 0.5) / FINE for at in range(FINE)]

    def one(px, py):
        hit = sum(shape((x - 12) / zoom + 12, (y - 12) / zoom + 12)
                  for x in ((px + part) * step for part in spots) for y in ((py + part) * step for part in spots))
        return hit / FINE ** 2

    return [[one(px, py) for px in range(SIDE)] for py in range(SIDE)]


def write(media):
    for name, commands in tv.ICONS.items():
        _write(media, "icon-%s.png" % name, _stroke(flatten(commands)))
    _write(media, "play.png", _fill([(8, 5), (19, 12), (8, 19)]))
    _write(media, "icon-show-all.png", _stroke(flatten([["M", 5, 12], ["L", 19, 12], ["M", 13, 6], ["L", 19, 12], ["L", 13, 18]])))
    _write(media, "chevron-down.png", _stroke(flatten([["M", 6, 9], ["L", 12, 15], ["L", 18, 9]])))

    # Existing skin windows use the older icon set, including folder, which keeps its name.
    for name in ON_BUTTONS:
        cover = _cover(SHAPES[name], 0.56)
        for state, ink, ground in (("", BRIGHT, PANEL), ("-focus", DARK, ACCENT)):
            (media / ("icon-%s%s.png" % (name, state))).write_bytes(picture.png(SIDE, SIDE, lambda x, y: tuple(
                round(ground[at] + (ink[at] - ground[at]) * cover[y][x]) for at in range(3)) + (255,)))
    for name in IN_RAIL:
        cover = _cover(SHAPES[name], 1)
        (media / ("icon-%s.png" % name)).write_bytes(picture.png(SIDE, SIDE, lambda x, y: (255, 255, 255, round(255 * cover[y][x]))))
