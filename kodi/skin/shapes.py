"""Rounded corners, veils and glows: white pictures with a shape in the alpha, tinted by the skin."""

import math

from lib import picture

# The TV's sizes in its dp; a Kodi page is twice as large.
CARD_CORNER, BUTTON_CORNER = 20, 16
SIDE = 64


def _cover(x, y, width, height, corner):
    """How much of the pixel lies inside a rounded rectangle."""
    dx = max(corner - x - 0.5, x + 0.5 - (width - corner), 0)
    dy = max(corner - y - 0.5, y + 0.5 - (height - corner), 0)
    if x < 0 or y < 0 or x >= width or y >= height:
        return 0.0
    return max(0.0, min(1.0, corner - math.hypot(dx, dy) + 0.5)) if dx and dy else 1.0


def _save(media, name, width, height, alpha):
    (media / name).write_bytes(picture.png(width, height, lambda x, y: (255, 255, 255, round(255 * max(0.0, min(1.0, alpha(x, y)))))))


def _ring(corner, thick):
    return lambda x, y: _cover(x, y, SIDE, SIDE, corner) - _cover(x - thick, y - thick, SIDE - 2 * thick, SIDE - 2 * thick, corner - thick)


def write(media, sizes):
    """`sizes` are the cards to cut to shape: name to (width, height)."""
    for name, (width, height) in sizes.items():
        _save(media, "mask-%s.png" % name, width, height, lambda x, y: _cover(x, y, width, height, CARD_CORNER))
        _save(media, "mask-%s-bar.png" % name, width, 8, lambda x, y: _cover(x, y + height - 8, width, height, CARD_CORNER))
    _save(media, "tile-left.png", 264, 328, lambda x, y: _cover(x, y, 264 + 40, 328, BUTTON_CORNER))
    _save(media, "round.png", SIDE, SIDE, lambda x, y: _cover(x, y, SIDE, SIDE, BUTTON_CORNER))
    ring = _ring(BUTTON_CORNER, 3)
    _save(media, "round-soft.png", SIDE, SIDE, lambda x, y: max(ring(x, y), 0.34 * _cover(x, y, SIDE, SIDE, BUTTON_CORNER)))
    _save(media, "round-line.png", SIDE, SIDE, _ring(BUTTON_CORNER, 2))
    _save(media, "round-focus.png", SIDE, SIDE, _ring(BUTTON_CORNER, 3))
    _save(media, "card-focus.png", SIDE, SIDE, _ring(CARD_CORNER + 4, 4))
    _save(media, "card-chosen.png", SIDE, SIDE, _ring(CARD_CORNER, 4))
    _save(media, "circle.png", 128, 128, lambda x, y: _cover(x, y, 128, 128, 64))
    _save(media, "circle-focus.png", 128, 128, lambda x, y: _cover(x, y, 128, 128, 64) - _cover(x - 5, y - 5, 118, 118, 59))
    # The page's own colour over a backdrop: solid under the words, gone at the far side.
    stops = ((0, 1), (0.55, 0.85), (0.8, 0.25), (1, 0))
    _save(media, "veil-side.png", 192, 1, lambda x, y: _between(stops, x / 191))
    _save(media, "veil-down.png", 1, 108, lambda x, y: _between(((0, 0), (0.5, 0.7), (1, 1)), y / 107))
    _save(media, "glow.png", 192, 108, lambda x, y: 1 - math.hypot(x - 150, y + 11) / 29)


def _between(stops, at):
    for (left, low), (right, high) in zip(stops, stops[1:]):
        if at <= right:
            return low + (high - low) * (at - left) / (right - left)
    return stops[-1][1]
