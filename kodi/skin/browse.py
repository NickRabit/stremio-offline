"""The catalogue and the search, on one grid."""

from lib.browse_model import COLUMNS

from .base import CARD, GAP, LEFT, MUTED, TEXT, WIDTH, backdrop, button, card, label, states, window

LIST = 100
ITEM_WIDTH = 180 + GAP
ITEM_HEIGHT = CARD + 60


def xml():
    heading = label(LEFT, 40, WIDTH, 70, "font45", TEXT, "$INFO[Window.Property(heading)]")
    buttons = button(21, 0, 0, 760, 60, "$INFO[Window.Property(first)]") + button(
        22, 0, 0, 420, 60, "$INFO[Window.Property(second)]", "<visible>!String.IsEmpty(Window.Property(second))</visible>")
    bar = ('<control type="grouplist" id="20"><left>%d</left><top>120</top><width>%d</width><height>60</height>'
           '<orientation>horizontal</orientation><itemgap>16</itemgap><ondown>%d</ondown>%s</control>') % (LEFT, WIDTH, LIST, buttons)
    layouts = ""
    for focused in (False, True):
        tag = "focusedlayout" if focused else "itemlayout"
        layouts += '<%s width="%d" height="%d">%s</%s>' % (tag, ITEM_WIDTH, ITEM_HEIGHT, card(180, focused).replace("$LIST", str(LIST)), tag)
    panel = ('<control type="panel" id="%d"><left>%d</left><top>210</top><width>%d</width><height>780</height>'
             '<orientation>vertical</orientation><onup>20</onup><scrolltime tween="quadratic">180</scrolltime><preloaditems>2</preloaditems>%s</control>') % (
        LIST, LEFT - 6, COLUMNS * ITEM_WIDTH, layouts)
    note = label(0, 1010, 1920, 50, "font13", MUTED, "$INFO[Window.Property(note)]", "<align>center</align>")
    return window(backdrop() + heading + bar + panel + states() + note, 21)
