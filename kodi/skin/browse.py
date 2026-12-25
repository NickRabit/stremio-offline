"""Every page with a grid: catalogue, search, libraries, Continue watching, Favourites and Lists."""

from lib.browse_model import COLUMNS, FILTER

from .base import (ACCENT, GAP, MARGIN_X, MUTED, PANEL, SIZES, TEXT, WIDTH, backdrop, card, label, rail, row_height, states, tile, tint, to_rail, window)

LIST, LEFT = 100, 184
WIDE_COLUMNS, TILE_COLUMNS, TILE = 4, 2, (812, 328)
EMPTY = "Integer.IsEqual(Container(%d).NumItems,0)" % LIST


# The two groups of buttons above the grid and when a page has them.
BARS = ((20, "!String.IsEmpty(Window.Property(lead))"), (19, "!String.IsEmpty(Window.Property(filter0))"))


def _chip(own, prop, picked=None):
    """A button above the grid. One with `picked` is lit while its filter is the chosen one."""
    look = ('<height>62</height><textoffsetx>30</textoffsetx><align>center</align><aligny>center</aligny><font>font12</font><textcolor>%s</textcolor><focusedcolor>FFFFFFFF</focusedcolor>'
            '<texturefocus%s>round.png</texturefocus><texturenofocus%s>round.png</texturenofocus><label>$INFO[Window.Property(%s)]</label>') % (
        TEXT, tint(ACCENT, 16), tint(PANEL, 16), prop)
    if picked is None:
        return '<control type="button" id="%d"><width min="180" max="900">auto</width>%s<visible>!String.IsEmpty(Window.Property(%s))</visible></control>' % (own, look, prop)
    return ('<control type="togglebutton" id="%d"><width min="160" max="420">auto</width>%s<altlabel>$INFO[Window.Property(%s)]</altlabel><usealttexture>String.IsEqual(Window.Property(picked),%d)</usealttexture>'
            '<alttexturefocus%s>round.png</alttexturefocus><alttexturenofocus%s>round-soft.png</alttexturenofocus><visible>!String.IsEmpty(Window.Property(%s))</visible></control>') % (
        own, look, prop, picked, tint(ACCENT, 16), tint(ACCENT, 16), prop)


def _layouts():
    out = ""
    for focused in (False, True):
        tag = "focusedlayout" if focused else "itemlayout"
        looks = [(name, across + GAP, row_height(name == "wide") - 44, card(across, focused, down)) for name, (across, down) in SIZES.items()]
        for name, across, down, look in looks + [("tile", TILE[0] + GAP, TILE[1] + GAP + 8, tile(*TILE, focused))]:
            out += '<%s width="%d" height="%d" condition="String.IsEqual(Window.Property(shape),%s)">%s</%s>' % (tag, across, down, name, look.replace("$LIST", str(LIST)), tag)
    return out


def xml():
    heading = label(LEFT, 54, WIDTH, 28, "font20_title", ACCENT, "[UPPERCASE]$INFO[Window.Property(eyebrow)][/UPPERCASE]") + label(
        LEFT, 86, 1660, 70, "font45_title", TEXT, "$INFO[Window.Property(heading)]")
    # The way left out of a group is its first button's, also when that one is hidden, so each group starts with one that is always there.
    chips = {20: _chip(23, "lead") + _chip(21, "first") + _chip(22, "second"), 19: "".join(_chip(FILTER + at, "filter%d" % at, at) for at in range(3))}
    bar = "".join(('<control type="grouplist" id="%d"><left>%d</left><top>172</top><width>1660</width><height>62</height>'
           '<orientation>horizontal</orientation><itemgap>14</itemgap><ondown>%d</ondown>%s%s</control>') % (own, LEFT, LIST, to_rail(), inside) for own, inside in chips.items())
    across = max(COLUMNS * (SIZES["poster"][0] + GAP), WIDE_COLUMNS * (SIZES["wide"][0] + GAP), TILE_COLUMNS * (TILE[0] + GAP))
    panel = ('<control type="panel" id="%d"><left>%d</left><top>248</top><width>%d</width><height>832</height>'
             '<orientation>vertical</orientation>%s%s<scrolltime tween="quadratic">180</scrolltime><preloaditems>2</preloaditems>%s</control>') % (
        LIST, LEFT - MARGIN_X, across, "".join('<onup condition="%s">%d</onup>' % (shown, own) for own, shown in BARS), to_rail(), _layouts())
    note = "$INFO[Window.Property(note)]"
    notes = label(LEFT, 480, 1660, 120, "font13", MUTED, note, "<align>center</align><wrapmultiline>true</wrapmultiline><visible>%s</visible>" % EMPTY) + label(
        1000, 54, 844, 30, "font10", MUTED, note, "<align>right</align><visible>!%s</visible>" % EMPTY)
    right = '<onright condition="!%s">%d</onright>%s' % (EMPTY, LIST, "".join('<onright condition="%s + %s">%d</onright>' % (EMPTY, shown, own) for own, shown in BARS))
    return window(backdrop() + heading + bar + panel + states() + notes + rail(right), 20)
