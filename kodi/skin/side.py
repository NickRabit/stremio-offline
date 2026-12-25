"""The panel from the right that stands in for a dialog, on every page. `lib/side.py` fills it."""

from .base import ACCENT2, LINE, MUTED, PANEL, TEXT, image, label, tint, ADDON

WIDTH, LEFT, INNER = 720, 1200, 624
LIST, HOLD = 90, 89


def ground(width=WIDTH):
    """The page behind goes dark; the panel covers its right side."""
    return image(-LEFT, 0, 1920, 1080, "white.png", attributes=tint("73000000")) + image(
        0, 0, width + 40, 1080, "round.png", attributes=tint(LINE, 16)) + image(2, 0, width + 40, 1080, "round.png", attributes=tint("FF141A23", 16))


def _option(focused, height, tall):
    frame = image(0, 0, INNER + 24, height - 8, "round.png", "<visible>!String.IsEmpty(ListItem.Property(on))</visible>", tint(PANEL, 16))
    if focused:
        frame = image(0, 0, INNER + 24, height - 8, "round.png", attributes=tint(PANEL, 16)) + image(
            0, 0, INNER + 24, height - 8, "round-focus.png", attributes=tint(ACCENT2, 20))
    plain, dim = "String.IsEmpty(ListItem.Property(off))", "!String.IsEmpty(ListItem.Property(off))"
    top = 14 if tall else (height - 8 - 36) // 2
    lines = "".join(label(24, top, INNER - 60, 36, "font25_title", color, "$INFO[ListItem.Label]", "<visible>%s</visible>" % when)
                    for color, when in ((TEXT, plain), (MUTED, dim)))
    if tall:
        lines += ('<control type="textbox"><left>24</left><top>52</top><width>%d</width><height>56</height><font>font10</font><textcolor>%s</textcolor>'
                  '<label>$INFO[ListItem.Label2]</label></control>') % (INNER - 60, MUTED)
    return frame + lines + image(INNER - 26, (height - 8 - 32) // 2, 32, 32, "icon-check.png", "<visible>!String.IsEmpty(ListItem.Property(on))</visible>", tint(ACCENT2))


def panel():
    layouts, tall = "", "String.IsEqual(Window.Property(side.tall),1)"
    for focused in (False, True):
        tag = "focusedlayout" if focused else "itemlayout"
        for high, height in ((True, 124), (False, 72)):
            layouts += '<%s width="%d" height="%d" condition="%s">%s</%s>' % (
                tag, INNER + 24, height, tall if high else "!" + tall, _option(focused, height, high), tag)
    listing = ('<control type="list" id="%d"><left>36</left><top>140</top><width>%d</width><height>750</height><orientation>vertical</orientation>'
               '<scrolltime tween="quadratic">180</scrolltime><visible>!String.IsEmpty(Window.Property(side.ready))</visible>%s</control>') % (LIST, INNER + 24, layouts)
    # Holds the focus while there is nothing to choose from yet.
    hold = '<control type="button" id="%d"><left>0</left><top>0</top><width>1</width><height>1</height><label></label><texturefocus></texturefocus><texturenofocus></texturenofocus></control>' % HOLD
    waiting = label(48, 150, INNER, 40, "font13", MUTED, "$ADDON[%s 32034]" % ADDON, "<visible>!String.IsEmpty(Window.Property(side.busy))</visible>")
    note = ('<control type="textbox"><left>48</left><top>%d</top><width>%d</width><height>%d</height><font>font12</font><textcolor>%s</textcolor>'
            '<label>$INFO[Window.Property(side.note)]</label><visible>%s</visible></control>')
    empty = "String.IsEmpty(Window.Property(side.ready))"
    notes = note % (910, INNER, 140, MUTED, "!" + empty) + note % (150, INNER, 700, MUTED, empty + " + String.IsEmpty(Window.Property(side.busy))")
    return ('<control type="group"><left>%d</left><top>0</top><width>%d</width><height>1080</height><visible>!String.IsEmpty(Window.Property(side))</visible>%s%s%s%s%s%s</control>') % (
        LEFT, WIDTH, ground(), label(48, 52, INNER, 54, "font36_title", TEXT, "$INFO[Window.Property(side.title)]"), hold, listing, waiting, notes)
