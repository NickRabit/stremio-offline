"""Every page with a grid: catalogue, search, libraries, Continue watching, Favourites and Lists."""

from lib.browse_model import COLUMNS, FILTER

from .base import ACCENT, FAILED, GAP, MARGIN_X, MUTED, SIZES, TEXT, TILE, WIDTH, backdrop, prop_chip, grid_layouts, label, rail, states, to_rail, window, STAY, STAY_BELOW

LIST, LEFT = 100, 184
WIDE_COLUMNS, TILE_COLUMNS = 4, 2
ACROSS = max(COLUMNS * (SIZES["poster"][0] + GAP), WIDE_COLUMNS * (SIZES["wide"][0] + GAP), TILE_COLUMNS * (TILE[0] + GAP))
EMPTY = "Integer.IsEqual(Container(%d).NumItems,0)" % LIST


# The two groups of buttons above the grid and when a page has them.
BARS = ((20, "!String.IsEmpty(Window.Property(lead))"), (19, "!String.IsEmpty(Window.Property(filter0))"))


def xml():
    heading = label(LEFT, 54, WIDTH, 28, "font20_title", ACCENT, "[UPPERCASE]$INFO[Window.Property(eyebrow)][/UPPERCASE]") + label(
        LEFT, 86, 1660, 70, "font45_title", TEXT, "$INFO[Window.Property(heading)]")
    # The way left out of a group is its first button's, also when that one is hidden, so each group starts with one that is always there.
    chips = {20: prop_chip(23, "lead") + prop_chip(21, "first") + prop_chip(22, "second"), 19: "".join(prop_chip(FILTER + at, "filter%d" % at, at) for at in range(3))}
    bar = "".join(('<control type="grouplist" id="%d"><left>%d</left><top>172</top><width>1660</width><height>62</height>'
           '<orientation>horizontal</orientation><itemgap>14</itemgap><ondown condition="%s">9</ondown><ondown>%d</ondown>%s%s%s</control>') % (own, LEFT, FAILED, LIST, to_rail(), STAY, inside) for own, inside in chips.items())
    panel = ('<control type="panel" id="%d"><left>%d</left><top>248</top><width>%d</width><height>832</height>'
             '<orientation>vertical</orientation>%s%s%s<scrolltime tween="quadratic">180</scrolltime><preloaditems>2</preloaditems>%s</control>') % (
        LIST, LEFT - MARGIN_X, ACROSS, "".join('<onup condition="%s">%d</onup>' % (shown, own) for own, shown in BARS), to_rail(), STAY_BELOW, grid_layouts(LIST))
    note = "$INFO[Window.Property(note)]"
    notes = label(LEFT, 480, 1660, 120, "font13", MUTED, note, "<align>center</align><wrapmultiline>true</wrapmultiline><visible>%s</visible>" % EMPTY) + label(
        1000, 54, 844, 30, "font10", MUTED, note, "<align>right</align><visible>!%s</visible>" % EMPTY)
    right = '<onright condition="!%s">%d</onright>%s' % (EMPTY, LIST, "".join('<onright condition="%s + %s">%d</onright>' % (EMPTY, shown, own) for own, shown in BARS))
    return window(backdrop() + heading + bar + panel + states(more="".join('<onup condition="%s">%d</onup>' % (shown, own) for own, shown in BARS) + to_rail()) + notes + rail(right), 20)
