"""The Downloads screen, matching the vertical queue on the TV."""

from . import base
from .base import ACCENT, ACCENT2, BACKGROUND, LINE, MUTED, PANEL, TEXT, image, label, rail, states, tint, window, words

LEFT, LIST, WIDTH = 184, 100, 1580


def _row(focused):
    here = "Control.HasFocus(%d)" % LIST
    frame = image(0, 8, WIDTH, 112, "round.png", attributes=tint("26" + ACCENT[2:] if focused else PANEL, 18))
    if focused:
        frame += image(0, 8, WIDTH, 112, "round-focus.png", attributes=tint(ACCENT2, 24))
    poster = image(16, 18, 60, 92, "round.png", attributes=tint(base.LINE, 12))
    poster += image(16, 18, 60, 92, "$INFO[ListItem.Art(poster)]",
                    '<visible>!String.IsEmpty(ListItem.Art(poster))</visible><aspectratio scalediffuse="false">scale</aspectratio>')
    poster += image(29, 42, 34, 34, "icon-$INFO[ListItem.Property(face)].png",
                    "<visible>String.IsEmpty(ListItem.Art(poster))</visible>", tint(MUTED))
    line = label(98, 20, 1120, 36, "font25_title", TEXT, "$INFO[ListItem.Label]")
    line += label(98, 64, 1300, 34, "font12", MUTED, "$INFO[ListItem.Label2]")
    status = label(1226, 22, 330, 32, "font13", ACCENT2, "$INFO[ListItem.Property(status)]", "<align>right</align>")
    status += image(1210, 76, 346, 6, "$INFO[ListItem.Property(bar)]",
                    "<visible>!String.IsEmpty(ListItem.Property(bar))</visible>")
    status += label(1210, 56, 346, 24, "font10", TEXT, "$INFO[ListItem.Property(percent)]",
                    "<align>right</align><visible>!String.IsEmpty(ListItem.Property(percent))</visible>")
    return frame + poster + line + status


def _listing():
    return ('<control type="list" id="%d"><left>%d</left><top>218</top><width>%d</width><height>744</height>'
            '<orientation>vertical</orientation><onleft>%d</onleft><scrolltime tween="quadratic">180</scrolltime>'
            '<itemlayout width="%d" height="128">%s</itemlayout>'
            '<focusedlayout width="%d" height="128">%s</focusedlayout></control>') % (
        LIST, LEFT - 24, WIDTH + 24, 49, WIDTH + 24, _row(False), WIDTH + 24, _row(True))


def _states():
    state = "String.IsEqual(Window.Property(state),%s)"
    return (base.states() + label(LEFT, 500, WIDTH, 52, "font13", MUTED, "$ADDON[%s 32161]" % base.ADDON,
                                  "<align>center</align><visible>%s</visible>" % (state % "empty"))
            + label(LEFT, 1000, WIDTH, 42, "font12", MUTED, "$INFO[Window.Property(footer)]",
                    "<visible>!String.IsEmpty(Window.Property(footer))</visible>"))


def xml():
    body = (base.backdrop() + label(LEFT, 72, WIDTH, 28, "font20_title", ACCENT, "$INFO[Window.Property(eyebrow)]")
            + label(LEFT, 102, WIDTH, 68, "font52_title", TEXT, "$INFO[Window.Property(heading)]")
            + label(LEFT + 420, 118, 900, 36, "font13", ACCENT2, "$INFO[Window.Property(summary)]",
                    "<visible>!String.IsEmpty(Window.Property(summary))</visible>")
            + _listing() + _states() + rail("<onright>%d</onright>" % LIST))
    return window(body, LIST)
