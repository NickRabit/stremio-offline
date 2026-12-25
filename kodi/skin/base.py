"""Pieces of Kodi skin XML shared by all windows."""

from lib import model

ADDON = "script.stremio.offline"
BACKGROUND, PANEL, TEXT, MUTED, ACCENT = "FF0B0E13", "FF1D2430", "FFF2F4F8", "FF9AA5B5", "FFFF8A4C"
LEFT, WIDTH, CARD, ROW = 96, 1824, 270, 400
POSTER, WIDE, GAP = 180, 480, 22


def image(left, top, width, height, texture, more="", attributes=""):
    return ("<control type=\"image\"><left>%d</left><top>%d</top><width>%d</width><height>%d</height>"
            "<texture%s>%s</texture>%s</control>") % (left, top, width, height, attributes, texture, more)


def label(left, top, width, height, font, color, words, more=""):
    return ("<control type=\"label\"><left>%d</left><top>%d</top><width>%d</width><height>%d</height><font>%s</font>"
            "<textcolor>%s</textcolor><label>%s</label>%s</control>") % (left, top, width, height, font, color, words, more)


def card(width, focused, height=CARD):
    """One card; the frame sits in the margin around the picture."""
    parts = [image(6, 6, width, height, "white.png", attributes=' colordiffuse="%s"' % PANEL),
             label(16, 16, width - 20, height - 20, "font12", MUTED, "$INFO[ListItem.Label]", "<wrapmultiline>true</wrapmultiline><visible>String.IsEmpty(ListItem.Art(card))</visible>")]
    parts[1] = parts[1].replace('type="label"', 'type="textbox"').replace("<wrapmultiline>true</wrapmultiline>", "")
    parts.append(image(6, 6, width, height, "$INFO[ListItem.Art(card)]", "<aspectratio>scale</aspectratio>", ' background="true"'))
    parts.append(image(6, height, width, 6, "$INFO[ListItem.Property(bar)]", "<visible>!String.IsEmpty(ListItem.Property(bar))</visible>"))
    parts.append(image(width - 34, 14, 32, 32, "watched.png", "<visible>!String.IsEmpty(ListItem.Property(watched))</visible>"))
    if focused:
        parts.append(image(0, 0, width + 12, height + 12, "frame.png", "<visible>Control.HasFocus($LIST)</visible>", ' border="8" colordiffuse="%s"' % ACCENT))
    here = "Control.HasFocus($LIST)"
    parts.append(label(6, height + 16, width, 34, "font12", MUTED, "$INFO[ListItem.Label]", "<visible>!%s</visible>" % here if focused else ""))
    if focused:
        parts.append(label(6, height + 16, width, 34, "font12", TEXT, "$INFO[ListItem.Label]", "<visible>%s</visible>" % here))
    return "".join(parts)


def row(index, rows=model.MAX_ROWS, up=None, left=None):
    """Row `index` of `rows`: list 100 + index. `up` and `left` name the controls beyond the first row and card."""
    own, shape = 100 + index, "String.IsEqual(Window.Property(row%d.wide),1)" % index
    layouts = ""
    for focused in (False, True):
        for wide in (True, False):
            width = WIDE if wide else POSTER
            layouts += '<%s width="%d" height="%d" condition="%s">%s</%s>' % (
                "focusedlayout" if focused else "itemlayout", width + GAP, CARD + 60, shape if wide else "!" + shape,
                card(width, focused).replace("$LIST", str(own)), "focusedlayout" if focused else "itemlayout")
    return ('<control type="group"><height>%d</height><visible>!String.IsEmpty(Window.Property(row%d))</visible>%s'
            '<control type="list" id="%d"><left>0</left><top>50</top><width>%d</width><height>%d</height><orientation>horizontal</orientation>'
            '<onup>%d</onup><ondown>%d</ondown>%s<scrolltime tween="quadratic">180</scrolltime><preloaditems>3</preloaditems>%s</control></control>') % (
        ROW, index, label(6, 0, 1500, 40, "font13", TEXT, "$INFO[Window.Property(row%d)]" % index),
        own, WIDTH, CARD + 60, own - 1 if index else up or own, min(100 + rows - 1, own + 1), "<onleft>%d</onleft>" % left if left else "", layouts)


def window(controls, focus):
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<window><defaultcontrol always="false">%d</defaultcontrol><controls>%s</controls></window>\n') % (focus, controls)


def backdrop():
    return image(0, 0, 1920, 1080, "white.png", attributes=' colordiffuse="%s"' % BACKGROUND)


def button(own, left, top, width, height, words, more=""):
    return ('<control type="button" id="%d"><left>%d</left><top>%d</top><width>%d</width><height>%d</height><align>center</align><aligny>center</aligny><font>font13</font>'
            '<textcolor>%s</textcolor><focusedcolor>FF180A05</focusedcolor><texturefocus colordiffuse="%s">white.png</texturefocus><texturenofocus colordiffuse="%s">white.png</texturenofocus>'
            '<label>%s</label>%s</control>') % (own, left, top, width, height, TEXT, ACCENT, PANEL, words, more)


def states():
    """The loading and failed looks of a page; they follow the window property `state`."""
    return (label(0, 500, 1920, 60, "font13", MUTED, "$ADDON[%s 32010]" % ADDON, "<align>center</align><visible>String.IsEqual(Window.Property(state),loading)</visible>")
            + '<control type="group"><visible>String.IsEqual(Window.Property(state),failed)</visible>%s%s</control>' % (
                label(160, 440, 1600, 60, "font13", TEXT, "$INFO[Window.Property(problem)]", "<align>center</align>"),
                button(9, 760, 560, 400, 80, "$ADDON[%s 32003]" % ADDON)))
