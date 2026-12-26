"""The Downloads screen, the TV's queue row by row."""

from . import base
from .base import ACCENT2, LINE, MUTED, PANEL, TEXT, backdrop, image, label, rail, states, tint, to_rail, window, words
from .tv import COLORS

LEFT, LIST, WIDE = 184, 100, 1660
ROW, GAP = 164, 20
RED, GREEN, GOLD = COLORS["Red"], COLORS["Green"], COLORS["Gold"]


def _row(focused):
    prop, here = "$INFO[ListItem.Property(%s)]", "Control.HasFocus(%d)" % LIST
    tone = "String.IsEqual(ListItem.Property(tone),%s)"
    out = image(0, 0, WIDE, ROW, "round.png", attributes=tint(COLORS["Panel"], 16))
    if focused:
        out += image(0, 0, WIDE, ROW, "round.png", "<visible>%s</visible>" % here, tint(PANEL, 16)) + image(
            0, 0, WIDE, ROW, "round-focus.png", "<visible>%s</visible>" % here, tint(ACCENT2, 20))
    out += image(20, 20, 82, 124, "round.png", attributes=tint(LINE, 12)) + image(44, 65, 34, 34, "icon-film.png", "<visible>String.IsEmpty(ListItem.Art(poster))</visible>", tint(MUTED))
    out += image(20, 20, 82, 124, "$INFO[ListItem.Art(poster)]", '<aspectratio scalediffuse="false">scale</aspectratio>')
    out += label(130, 22, 860, 40, "font13", TEXT, "[B]$INFO[ListItem.Label][/B]")
    known = " | ".join(tone % name for name in ("downloading", "waiting", "failed"))
    for name, color, left in (("downloading", GREEN, 1010), ("waiting", GOLD, 1010), ("failed", RED, 1320)):
        out += label(left, 26, 300, 34, "font12", color, "[B]%s[/B]" % prop % "status", "<align>right</align><visible>%s</visible>" % tone % name)
    out += label(1010, 26, 300, 34, "font12", MUTED, prop % "status", "<align>right</align><visible>![%s]</visible>" % known)
    moving = "<visible>!String.IsEmpty(ListItem.Property(moving))</visible>"
    out += label(130, 68, 1180, 34, "font12", MUTED, "$INFO[ListItem.Label2]", moving) + label(
        130, 68, 1490, 34, "font12", MUTED, "$INFO[ListItem.Label2]", "<visible>String.IsEmpty(ListItem.Property(moving))</visible>")
    out += image(130, 122, 1180, 10, "white.png", moving, tint(LINE)) + image(130, 122, 1180, 10, prop % "bar", moving)
    out += label(1340, 34, 296, 50, "font30_title", TEXT, prop % "percent", "<align>right</align>" + moving)
    return out + label(1340, 96, 296, 32, "font10", MUTED, prop % "numbers", "<align>right</align>" + moving)


def _listing():
    return ('<control type="list" id="%d"><left>%d</left><top>178</top><width>%d</width><height>%d</height><orientation>vertical</orientation>'
            '%s<scrolltime tween="quadratic">180</scrolltime><itemlayout width="%d" height="%d">%s</itemlayout><focusedlayout width="%d" height="%d">%s</focusedlayout></control>') % (
        LIST, LEFT, WIDE, 4 * (ROW + GAP) + ROW // 4, base.to_rail(), WIDE, ROW + GAP, _row(False), WIDE, ROW + GAP, _row(True))


def xml():
    empty = "<align>center</align><visible>String.IsEqual(Window.Property(state),empty)</visible>"
    head = label(LEFT, 62, 460, 70, "font45_title", TEXT, "$INFO[Window.Property(heading)]") + label(
        LEFT + 470, 86, 700, 40, "font13", MUTED, "$INFO[Window.Property(running)]") + label(
        1344, 82, 500, 44, "font13", GREEN, "[B]$INFO[Window.Property(speed)][/B]", "<align>right</align>") + label(
        LEFT, 134, WIDE, 32, "font12", RED, "$INFO[Window.Property(stale)]")
    nothing = image(958, 420, 112, 112, "icon-download.png", "<visible>String.IsEqual(Window.Property(state),empty)</visible>", tint(MUTED)) + label(
        LEFT, 556, WIDE, 52, "font30_title", TEXT, words("downloads_empty_active"), empty) + label(LEFT, 614, WIDE, 40, "font13", MUTED, "$INFO[Window.Property(queued)]", empty)
    some = "<visible>!String.IsEmpty(Window.Property(footer))</visible>"
    foot = image(LEFT, 976, WIDE, 2, "white.png", some, tint(LINE)) + label(LEFT, 994, 900, 40, "font12", MUTED, "$INFO[Window.Property(footer)]", some) + label(
        1084, 994, 760, 40, "font12", MUTED, words("tv_downloads_manage_on_web"), "<align>right</align>" + some)
    right = '<onright condition="Integer.IsGreater(Container(%d).NumItems,0)">%d</onright>' % (LIST, LIST)
    return window(backdrop() + head + _listing() + nothing + foot + states(more=to_rail()) + rail(right), 49)
