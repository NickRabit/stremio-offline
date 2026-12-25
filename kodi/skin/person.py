"""A person's portrait, filmography sections and search button."""

from lib.browse_model import COLUMNS

from .base import GAP, MUTED, PANEL, SIZES, TEXT, backdrop, prop_chip, grid_layouts, image, label, states, tint, window, words, STAY, STAY_BELOW

LEFT, WIDTH, LIST, SEARCH = 96, 1728, 100, 21
TOP = 326


def _portrait():
    size = 128
    art = image(LEFT, 90, size, size, "circle.png", attributes=tint(PANEL))
    art += label(LEFT, 90, size, size, "font30_title", TEXT, "$INFO[Window.Property(initials)]",
                 "<align>center</align><aligny>center</aligny>")
    art += image(LEFT, 90, size, size, "$INFO[Container(60).ListItem.Art(card)]",
                 '<aspectratio scalediffuse="false" aligny="top">scale</aspectratio>', ' background="true" diffuse="circle.png"')
    return '<control type="group"><visible>!String.IsEmpty(Window.Property(name))</visible>%s%s%s</control>' % (
        art, label(248, 108, 1100, 48, "font30_title", TEXT, "$INFO[Window.Property(name)]"),
        label(248, 158, 1100, 34, "font12", MUTED, "$INFO[Window.Property(count)]"))


def _backdrop_list():
    layout = image(0, 0, 1, 1, "$INFO[ListItem.Art(card)]")
    return ('<control type="list" id="60"><left>-500</left><top>0</top><width>1</width><height>1</height>'
            '<visible>true</visible><itemlayout width="1" height="1">%s</itemlayout>'
            '<focusedlayout width="1" height="1">%s</focusedlayout></control>') % (layout, layout)


def _bar():
    controls = prop_chip(SEARCH, "search") + prop_chip(31, "section0", 0) + prop_chip(32, "section1", 1)
    return ('<control type="grouplist" id="20"><left>%d</left><top>238</top><width>%d</width><height>62</height>'
            '<orientation>horizontal</orientation><itemgap>14</itemgap><ondown>%d</ondown>%s%s</control>') % (
        LEFT, WIDTH, LIST, STAY, controls)


def _grid():
    across = COLUMNS * (SIZES["poster"][0] + GAP)
    return ('<control type="panel" id="%d"><left>%d</left><top>%d</top><width>%d</width><height>%d</height>'
            '<orientation>vertical</orientation><onup>20</onup>%s<scrolltime tween="quadratic">180</scrolltime>'
            '<preloaditems>2</preloaditems>%s</control>') % (
        LIST, LEFT - 18, TOP, across, 1080 - TOP - 28, STAY_BELOW, grid_layouts(LIST))


def xml():
    body = (backdrop()
            + label(LEFT, 38, WIDTH, 34, "font12", MUTED, "$INFO[Window.Property(back)]",
                    "<visible>!String.IsEmpty(Window.Property(back))</visible>")
            + _backdrop_list() + _portrait() + _bar()
            + '<control type="group"><visible>String.IsEqual(Window.Property(state),ready)</visible>%s</control>' % _grid()
            + states(words("person_loading"), words("person_retry"))
            + label(LEFT, 500, WIDTH, 70, "font13", MUTED, words("person_empty"),
                    "<align>center</align><visible>String.IsEqual(Window.Property(state),empty)</visible>"))
    return window(body, SEARCH)
