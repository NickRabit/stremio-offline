"""Home: a panel for the chosen card, the rows under it and the rail on the left."""

from lib import model

from .base import (ACCENT, ACCENT2, ADDON, BACKGROUND, MUTED, PANEL, TEXT, backdrop, image, label, row, row_height, states, tint, window, words)

RAIL, LEFT = 120, 184
WIDTH, ROWS_TOP = 1920 - LEFT, 540
# The rail's pages: button, icon, distance from the top.
BUTTONS = ((41, "rail-search", 174), (45, "rail-home", 268), (42, "rail-catalog", 362), (44, "rail-library", 456), (43, "menu", 954))
HERE = 45


def _panel():
    prop = "$INFO[Window.Property(hero.%s)]"
    sizes = "".join(label(0, 0, 1240, height, font, TEXT, prop % "name", "<wrapmultiline>true</wrapmultiline><visible>String.IsEqual(Window.Property(hero.size),%d)</visible>" % (at + 1))
                    for at, (font, height) in enumerate((("font_MainMenu", 80), ("font52_title", 70), ("font45_title", 116))))
    bar = '<control type="group"><height>34</height><visible>!String.IsEmpty(Window.Property(hero.bar))</visible>%s%s</control>' % (
        image(0, 13, 280, 6, prop % "bar"), label(298, 0, 500, 32, "font10", MUTED, prop % "watched"))
    text = ('<control type="textbox"><width>1100</width><height>104</height><font>font12</font><textcolor>%s</textcolor><label>%s</label></control>') % (MUTED, prop % "text")
    return ('<control type="grouplist"><left>%d</left><top>92</top><width>1260</width><height>430</height><orientation>vertical</orientation><itemgap>10</itemgap>'
            '<visible>String.IsEqual(Window.Property(state),ready)</visible>%s</control>') % (
        LEFT, label(0, 0, 1240, 28, "font20_title", ACCENT, prop % "row") + sizes + label(0, 0, 1240, 36, "font10", MUTED, prop % "line") + text + bar)


def _backdrop():
    return (backdrop() + image(0, 0, 1920, 1080, "$INFO[Window.Property(hero.art)]", "<aspectratio>scale</aspectratio><fadetime>350</fadetime>", ' background="true"')
            + image(0, 0, 1920, 1080, "veil-side.png", attributes=tint(BACKGROUND)) + image(0, 0, 1920, 1080, "veil-down.png", attributes=tint(BACKGROUND)))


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
        LEFT - 12, ROWS_TOP, WIDTH, 1080 - ROWS_TOP, moves, WIDTH, model.MAX_ROWS * row_height(False), out)


def _rail():
    out = image(0, 0, RAIL, 1080, "veil-side.png", attributes=tint(BACKGROUND))
    out += image(28, 54, 64, 64, "special://home/addons/%s/resources/media/icon.png" % ADDON)
    order = [own for own, _, _ in BUTTONS]
    for at, (own, icon, top) in enumerate(BUTTONS):
        out += ('<control type="button" id="%d"><left>22</left><top>%d</top><width>76</width><height>72</height><label></label>'
                '<texturefocus%s>round.png</texturefocus><texturenofocus></texturenofocus><onup>%d</onup><ondown>%d</ondown><onright>50</onright></control>') % (
            own, top, tint(PANEL, 16), order[at - 1], order[(at + 1) % len(order)])
        focus = "Control.HasFocus(%d)" % own
        out += image(22, top, 76, 72, "round-focus.png", "<visible>%s</visible>" % focus, tint(ACCENT2, 20))
        if own == HERE:
            out += image(22, top + 18, 4, 36, "white.png", attributes=tint(ACCENT)) + image(44, top + 20, 32, 32, "icon-%s.png" % icon, attributes=tint(TEXT))
        else:
            out += image(44, top + 20, 32, 32, "icon-%s.png" % icon, "<visible>!%s</visible>" % focus, tint(MUTED))
            out += image(44, top + 20, 32, 32, "icon-%s.png" % icon, "<visible>%s</visible>" % focus, tint(TEXT))
    return '<control type="group" id="40">%s</control>' % out


def _empty():
    return '<control type="group"><visible>String.IsEqual(Window.Property(state),empty)</visible>%s%s</control>' % (
        label(RAIL, 460, 1920 - RAIL, 60, "font45_title", TEXT, words("home_empty_title"), "<align>center</align>"),
        label(RAIL, 536, 1920 - RAIL, 44, "font13", MUTED, "$INFO[Window.Property(empty)]", "<align>center</align>"))


def xml():
    return window(_backdrop() + _panel() + _rows() + states() + _empty() + _rail(), HERE)
