"""The panel from the right that stands in for a dialog, on every page. `lib/side.py` fills it."""

from lib.side_rows import NOTE_LINE, NOTE_LINES, ROOM, ROWS, SCAN

from .base import ACCENT2, LINE, MUTED, PANEL, TEXT, image, label, scan, tint, words

WIDTH, LEFT, INNER = 720, 1200, 624
LIST, HOLD = 90, 89


def ground(width=WIDTH):
    """The page behind goes dark; the panel covers its right side."""
    return image(-LEFT, 0, 1920, 1080, "white.png", attributes=tint("73000000")) + image(
        0, 0, width + 40, 1080, "round.png", attributes=tint(LINE, 16)) + image(2, 0, width + 40, 1080, "round.png", attributes=tint("FF141A23", 16))


def _option(focused, height, tall, picture=False):
    frame = image(0, 0, INNER + 24, height - 8, "round.png", "<visible>!String.IsEmpty(ListItem.Property(on))</visible>", tint(PANEL, 16))
    if focused:
        frame = image(0, 0, INNER + 24, height - 8, "round.png", attributes=tint(PANEL, 16)) + image(
            0, 0, INNER + 24, height - 8, "round-focus.png", attributes=tint(ACCENT2, 20))
    plain, dim = "String.IsEmpty(ListItem.Property(off))", "!String.IsEmpty(ListItem.Property(off))"
    middle, alone = (height - 8 - 36) // 2, "String.IsEmpty(ListItem.Label2)"
    left, width = (86, INNER - 122) if picture else (24, INNER - 60)
    places = ((14, "!" + alone + " + "), (middle, alone + " + ")) if tall else ((middle, ""),)
    lines = "".join(label(left, top, width, 36, "font25_title", color, "$INFO[ListItem.Label]", "<visible>%s%s</visible>%s" % (where, when, "<scroll>true</scroll>" if focused else ""))
                    for top, where in places for color, when in ((TEXT, plain), (MUTED, dim)))
    if tall:
        lines += ('<control type="textbox"><left>24</left><top>52</top><width>%d</width><height>%d</height><font>font10</font><textcolor>%s</textcolor>'
                  '<label>$INFO[ListItem.Label2]</label></control>') % (width, height - 68, MUTED)
    art = image(18, (height - 8 - 52) // 2, 52, 52, "$INFO[ListItem.Art(icon)]",
                '<aspectratio scalediffuse="false">keep</aspectratio>') if picture else ""
    return frame + art + lines + image(INNER - 26, (height - 8 - 32) // 2, 32, 32, "icon-check.png", "<visible>!String.IsEmpty(ListItem.Property(on))</visible>", tint(ACCENT2))


def panel():
    layouts = ""
    for focused in (False, True):
        tag = "focusedlayout" if focused else "itemlayout"
        for high, height in reversed(list(enumerate(ROWS))):
            for picture in (False, True):
                layouts += '<%s width="%d" height="%d" condition="%s">%s</%s>' % (
                    tag, INNER + 24, height,
                    "String.IsEqual(Window.Property(side.tall),%d) + %sString.IsEmpty(Window.Property(side.picture))" % (
                        high, "!" if picture else ""),
                    _option(focused, height, high, picture), tag)
    lower = "".join('<animation effect="slide" end="0,%d" time="0" condition="String.IsEqual(Window.Property(side.lines),%d)">Conditional</animation>' % (one * NOTE_LINE, one)
                    for one in range(1, NOTE_LINES + 1))
    lower += '<animation effect="slide" end="0,%d" time="0" condition="!String.IsEmpty(Window.Property(side.scan))">Conditional</animation>' % SCAN
    listing = ('<control type="list" id="%d"><left>36</left><top>140</top><width>%d</width><height>%d</height><orientation>vertical</orientation>'
               '<scrolltime tween="quadratic">180</scrolltime><visible>!String.IsEmpty(Window.Property(side.ready))</visible>%s%s</control>') % (LIST, INNER + 24, ROOM, lower, layouts)
    # Holds the focus while there is nothing to choose from yet.
    hold = '<control type="button" id="%d"><left>0</left><top>0</top><width>1</width><height>1</height><label></label><texturefocus></texturefocus><texturenofocus></texturenofocus></control>' % HOLD
    more = image(WIDTH // 2 - 14, 1044, 28, 28, "chevron-down.png", "<visible>Container(%d).HasNext + !String.IsEmpty(Window.Property(side.ready))</visible>" % LIST, tint(MUTED))
    waiting = label(48, 150, INNER, 40, "font13", MUTED, words("common_loading"), "<visible>!String.IsEmpty(Window.Property(side.busy))</visible>")
    note = ('<control type="textbox"><left>48</left><top>%d</top><width>%d</width><height>%d</height><font>font12</font><textcolor>%s</textcolor>'
            '<label>$INFO[Window.Property(side.note)]</label><visible>%s</visible></control>')
    long = "String.IsEmpty(Window.Property(side.long))"
    heading = label(48, 52, INNER, 54, "font36_title", TEXT, "$INFO[Window.Property(side.title)]", "<visible>%s</visible>" % long) + (
        '<control type="textbox"><left>48</left><top>36</top><width>%d</width><height>76</height><font>font25_title</font><textcolor>%s</textcolor>'
        '<label>$INFO[Window.Property(side.title)]</label><visible>!%s</visible></control>') % (INNER, TEXT, long)
    empty = "String.IsEmpty(Window.Property(side.ready))"
    notes = note % (118, INNER, NOTE_LINE * NOTE_LINES + 8, MUTED, "!" + empty) + note % (150, INNER, 700, MUTED, empty + " + String.IsEmpty(Window.Property(side.busy))")
    code, at = scan(48, 124, INNER, "$INFO[Window.Property(scan.lead)]", 2, "scan.{}".format)
    code += label(48, at, INNER, 32, "font12", TEXT, "$INFO[Window.Property(scan.link)]", "<align>center</align>")
    code += label(48, at + 36, INNER, 32, "font12", MUTED, "$INFO[Window.Property(scan.after)]", "<align>center</align>")
    notes += '<control type="group"><visible>!String.IsEmpty(Window.Property(side.scan))</visible>%s</control>' % code
    return ('<control type="group"><left>%d</left><top>0</top><width>%d</width><height>1080</height><visible>!String.IsEmpty(Window.Property(side))</visible>%s%s%s%s%s%s</control>') % (
        LEFT, WIDTH, ground(), heading, hold, listing, more + waiting, notes)
