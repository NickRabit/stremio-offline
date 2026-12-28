"""The phone code over the name-and-password way in, on a card like the TV's sign-in."""

from .base import ACCENT, ADDON, LINE, MUTED, TEXT, backdrop, button, image, label, scan, tint, window, words
from .tv import COLORS

SIGN_IN = 20
RED = COLORS["Red"]
LEFT, TOP, WIDTH, HEIGHT = 530, 50, 860, 980
INNER, ROOM = LEFT + 64, WIDTH - 128
NAMES = {"picture": "qr", "code": "code"}


def _line(top, height, color, prop, shown):
    return ('<control type="textbox"><left>%d</left><top>%d</top><width>%d</width><height>%d</height><font>font12</font><textcolor>%s</textcolor>'
            '<align>center</align><label>$INFO[Window.Property(%s)]</label><visible>%s</visible></control>') % (INNER, top, ROOM, height, color, prop, shown)


def xml():
    parts = backdrop()
    parts += image(LEFT, TOP, WIDTH, HEIGHT, "round.png", attributes=tint("FF141A23", 16)) + image(LEFT, TOP, WIDTH, HEIGHT, "round-line.png", attributes=tint(LINE, 16))
    parts += image(INNER, 90, 76, 76, "special://home/addons/%s/resources/media/icon.png" % ADDON)
    parts += label(INNER, 178, ROOM, 28, "font10", ACCENT, "[UPPERCASE]%s[/UPPERCASE]" % words("auth_brand_eyebrow"))
    parts += label(INNER, 206, ROOM, 60, "font36_title", TEXT, "$INFO[Window.Property(title)]")
    parts += label(INNER, 268, ROOM, 32, "font10", MUTED, "%s: $INFO[Window.Property(server)]" % words("tv_server_address"))
    code, at = scan(INNER, 316, ROOM, words("pair_instructions"), 3, NAMES.get)
    parts += code + _line(at, 40, MUTED, "expires", "true")
    empty, some = "String.IsEmpty(Window.Property(%s))", "!String.IsEmpty(Window.Property(%s))"
    parts += _line(at + 44, 72, RED, "error", some % "error")
    parts += _line(at + 44, 72, MUTED, "status", " + ".join((some % "status", empty % "error")))
    parts += _line(at + 44, 72, MUTED, "hint", " + ".join((some % "hint", empty % "error", empty % "status")))
    parts += button(SIGN_IN, LEFT + (WIDTH - 420) // 2, 926, 420, 78, words("auth_sign_in"))
    return window(parts, SIGN_IN)
