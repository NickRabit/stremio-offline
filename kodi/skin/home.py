"""Home: a panel for the chosen card, the rows under it and the rail on the left."""

from lib import model

from .base import ACCENT, MARGIN_X, MUTED, RAIL, TEXT, big_name, label, page_backdrop, rail, row, row_height, states, to_rail, watched_bar, window, words

LEFT = 184
# The cards stand under the panel's words; the room their frame grows into lies left of that edge.
WIDTH, ROWS_TOP = 1920 - LEFT + MARGIN_X, 540
HERE = 45


def _panel():
    prop = "$INFO[Window.Property(hero.%s)]"
    text = ('<control type="textbox"><width>1100</width><height>104</height><font>font12</font><textcolor>%s</textcolor><label>%s</label></control>') % (MUTED, prop % "text")
    return ('<control type="grouplist"><left>%d</left><top>92</top><width>1260</width><height>430</height><orientation>vertical</orientation><itemgap>10</itemgap>'
            '<visible>String.IsEqual(Window.Property(state),ready)</visible>%s</control>') % (
        LEFT, label(0, 0, 1240, 28, "font20_title", ACCENT, prop % "row") + big_name("hero.", 1240) + label(0, 0, 1240, 36, "font10", MUTED, prop % "line") + text + watched_bar("hero."))


def _rows():
    """The chosen row stands right under the panel; `top` is its number, the rows before it slide away."""
    out, moves = "", ""
    above = "Integer.IsGreater(Window.Property(top),%d)"
    slide = '<animation effect="slide" start="0,0" end="0,-%d" time="180" condition="%s">Conditional</animation>'
    fade = '<animation effect="fade" start="100" end="%d" time="180" condition="%s">Conditional</animation>'
    for index in range(model.MAX_ROWS):
        shape = "String.IsEqual(Window.Property(row%d.wide),1)" % index
        for wide in (True, False):
            moves += slide % (row_height(wide), above % index + " + %s%s" % ("" if wide else "!", shape))
        one = row(index, left=HERE, width=WIDTH)
        out += one.replace("</height>", "</height>" + fade % (0, above % index) + fade % (55, "!%s + !String.IsEqual(Window.Property(top),%d)" % (above % index, index)), 1)
    return ('<control type="group" id="50"><left>%d</left><top>%d</top><width>%d</width><height>%d</height><visible>String.IsEqual(Window.Property(state),ready)</visible>%s'
            '<control type="grouplist" id="51"><left>0</left><top>0</top><width>%d</width><height>%d</height><orientation>vertical</orientation><itemgap>0</itemgap>%s</control></control>') % (
        LEFT - MARGIN_X, ROWS_TOP, WIDTH, 1080 - ROWS_TOP, moves, WIDTH, model.MAX_ROWS * row_height(False), out)


def _empty():
    return '<control type="group"><visible>String.IsEqual(Window.Property(state),empty)</visible>%s%s</control>' % (
        label(RAIL, 460, 1920 - RAIL, 60, "font45_title", TEXT, words("home_empty_title"), "<align>center</align>"),
        label(RAIL, 536, 1920 - RAIL, 44, "font13", MUTED, "$INFO[Window.Property(empty)]", "<align>center</align>"))


def xml():
    return window(page_backdrop("$INFO[Window.Property(hero.art)]") + _panel() + _rows() + states(more=to_rail()) + _empty() + rail("<onright>50</onright>"), HERE)
