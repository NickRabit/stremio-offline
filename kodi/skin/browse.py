"""Every page with a grid: catalogue, search, libraries, Continue watching, Favourites and Lists."""

from lib.browse_model import COLUMNS, FILTER

from .base import (ACCENT, GAP, MARGIN_X, MUTED, PANEL, SIZES, TEXT, WIDTH, backdrop, card, label, rail, row_height, states, tint, to_rail, window)

LIST, LEFT = 100, 184
WIDE_COLUMNS = 4
EMPTY = "Integer.IsEqual(Container(%d).NumItems,0)" % LIST


def _chip(own, prop, picked=None):
    """A button above the grid. One with `picked` is lit while its filter is the chosen one."""
    look = ('<height>62</height><textoffsetx>30</textoffsetx><align>center</align><aligny>center</aligny><font>font12</font><textcolor>%s</textcolor><focusedcolor>FFFFFFFF</focusedcolor>'
            '<texturefocus%s>round.png</texturefocus><texturenofocus%s>round.png</texturenofocus><label>$INFO[Window.Property(%s)]</label>') % (
        TEXT, tint(ACCENT, 16), tint(PANEL, 16), prop)
    if picked is None:
        return '<control type="button" id="%d"><width min="180" max="900">auto</width>%s<visible>!String.IsEmpty(Window.Property(%s))</visible></control>' % (own, look, prop)
    return ('<control type="togglebutton" id="%d"><width>200</width>%s<altlabel>$INFO[Window.Property(%s)]</altlabel><usealttexture>String.IsEqual(Window.Property(picked),%d)</usealttexture>'
            '<alttexturefocus%s>round.png</alttexturefocus><alttexturenofocus%s>round-soft.png</alttexturenofocus><visible>!String.IsEmpty(Window.Property(%s))</visible></control>') % (
        own, look, prop, picked, tint(ACCENT, 16), tint(ACCENT, 16), prop)


def _layouts():
    out, wide = "", "String.IsEqual(Window.Property(wide),1)"
    for focused in (False, True):
        tag = "focusedlayout" if focused else "itemlayout"
        for name, (across, down) in SIZES.items():
            out += '<%s width="%d" height="%d" condition="%s">%s</%s>' % (
                tag, across + GAP, row_height(name == "wide") - 44, wide if name == "wide" else "!" + wide, card(across, focused, down).replace("$LIST", str(LIST)), tag)
    return out


def xml():
    heading = label(LEFT, 54, WIDTH, 28, "font20_title", ACCENT, "[UPPERCASE]$INFO[Window.Property(eyebrow)][/UPPERCASE]") + label(
        LEFT, 86, 1660, 70, "font45_title", TEXT, "$INFO[Window.Property(heading)]")
    chips = _chip(21, "first") + "".join(_chip(FILTER + at, "filter%d" % at, at) for at in range(3)) + _chip(22, "second")
    bar = ('<control type="grouplist" id="20"><left>%d</left><top>172</top><width>1660</width><height>62</height>'
           '<orientation>horizontal</orientation><itemgap>14</itemgap><ondown>%d</ondown>%s%s</control>') % (LEFT, LIST, to_rail(), chips)
    across = max(COLUMNS * (SIZES["poster"][0] + GAP), WIDE_COLUMNS * (SIZES["wide"][0] + GAP))
    panel = ('<control type="panel" id="%d"><left>%d</left><top>248</top><width>%d</width><height>832</height>'
             '<orientation>vertical</orientation><onup>20</onup>%s<scrolltime tween="quadratic">180</scrolltime><preloaditems>2</preloaditems>%s</control>') % (
        LIST, LEFT - MARGIN_X, across, to_rail(), _layouts())
    note = "$INFO[Window.Property(note)]"
    notes = label(LEFT, 480, 1660, 120, "font13", MUTED, note, "<align>center</align><wrapmultiline>true</wrapmultiline><visible>%s</visible>" % EMPTY) + label(
        1000, 54, 844, 30, "font10", MUTED, note, "<align>right</align><visible>!%s</visible>" % EMPTY)
    right = '<onright condition="!%s">%d</onright><onright>20</onright>' % (EMPTY, LIST)
    return window(backdrop() + heading + bar + panel + states() + notes + rail(right), 20)
