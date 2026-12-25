"""Global search: the field, filters, recent rows, people and result cards."""

from .base import (ACCENT, ACCENT2, LINE, MARGIN_X, MUTED, PANEL, TEXT, backdrop, button, grid_layouts, image, label,
                   person, rail, states, steps, tint, to_rail, window, words)

LEFT, WIDTH, TOP = 160, 1660, 262
FIELD, RESET, STRIP, UNIDENTIFIED, REMOVE = 21, 22, 23, 24, 25
ALL_SOURCE, CATALOG_SOURCE, LIBRARY_SOURCE = 31, 32, 33
KIND, SCOPE, LIBRARY, RECENT, PEOPLE, LIST = 34, 35, 36, 38, 75, 100


def _shown(prop):
    return "!String.IsEmpty(Window.Property(%s))" % prop


def _field():
    """The TV's field: what was searched for, or what the field is for, with a frame while it has the focus."""
    field = ('<control type="button" id="%d"><width>1540</width><height>76</height><textoffsetx>28</textoffsetx><align>left</align><aligny>center</aligny>'
             '<font>font13</font><textcolor>%s</textcolor><focusedcolor>%s</focusedcolor><texturefocus%s>round-focus.png</texturefocus>'
             '<texturenofocus%s>round-line.png</texturenofocus><label>$INFO[Window.Property(field)]</label></control>') % (
        FIELD, TEXT, TEXT, tint(ACCENT2, 20), tint(LINE, 16))
    clear = '<control type="button" id="%d"><width>76</width><height>76</height><label></label><texturefocus%s>round.png</texturefocus><texturenofocus%s>round.png</texturenofocus></control>' % (
        RESET, tint(ACCENT, 16), tint(PANEL, 16))
    return ('<control type="grouplist" id="20"><left>%d</left><top>82</top><width>%d</width><height>76</height>'
            '<orientation>horizontal</orientation><itemgap>18</itemgap>%s<ondown>30</ondown>%s%s</control>') % (
        LEFT, WIDTH, to_rail(), field, clear) + image(LEFT + 1540 + 18 + 20, 102, 36, 36, "icon-reset.png", attributes=tint(TEXT))


def _filter(own, text, more="", chosen=None):
    """One of the buttons above the results, as wide as its words."""
    look = ('<width min="120" max="700">auto</width><height>62</height><textoffsetx>30</textoffsetx><align>center</align><aligny>center</aligny><font>font12</font>'
            '<textcolor>%s</textcolor><focusedcolor>FFFFFFFF</focusedcolor><texturefocus%s>round.png</texturefocus><texturenofocus%s>round.png</texturenofocus><label>%s</label>%s') % (
        TEXT, tint(ACCENT, 16), tint(PANEL, 16), text, more)
    if not chosen:
        return '<control type="button" id="%d">%s</control>' % (own, look)
    return ('<control type="togglebutton" id="%d">%s<altlabel>%s</altlabel><usealttexture>String.IsEqual(Window.Property(sources),%s)</usealttexture>'
            '<alttexturefocus%s>round.png</alttexturefocus><alttexturenofocus%s>round-soft.png</alttexturenofocus></control>') % (
        own, look, text, chosen, tint(ACCENT, 16), tint(ACCENT, 16))


def _filters():
    catalog = "<visible>%s</visible>" % _shown("catalog")
    values = (
        _filter(ALL_SOURCE, words("tv_global_search_source_all"), catalog, "all"),
        _filter(CATALOG_SOURCE, words("tv_global_search_source_catalog"), catalog, "catalog"),
        _filter(LIBRARY_SOURCE, words("tv_global_search_source_libraries"), chosen="libraries"),
        _filter(KIND, "$INFO[Window.Property(kind)]"),
        _filter(SCOPE, "$INFO[Window.Property(scope)]", "<visible>%s</visible>" % _shown("scope")),
        _filter(LIBRARY, "$INFO[Window.Property(library)]", "<visible>%s</visible>" % _shown("library")),
    )
    down = steps("ondown", ((STRIP, _shown("strip")), (PEOPLE, _shown("people")), (RECENT, _shown("recent")), (LIST, None)))
    return ('<control type="grouplist" id="30"><left>%d</left><top>172</top><width>%d</width><height>62</height>'
            '<orientation>horizontal</orientation><itemgap>14</itemgap><onup>20</onup>%s%s%s</control>') % (
        LEFT, WIDTH, to_rail(), down, "".join(values))


def _strip():
    down = steps("ondown", ((PEOPLE, _shown("people")), (LIST, None)))
    return button(STRIP, LEFT, TOP - 6, WIDTH, 52, "$INFO[Window.Property(strip)]",
                  "<visible>%s</visible><onup>30</onup>%s" % (_shown("strip"), down))


def _people_layout(focused):
    tag = "focusedlayout" if focused else "itemlayout"
    return '<%s width="196" height="200">%s</%s>' % (tag, person(focused, PEOPLE), tag)


def _people():
    listing = ('<control type="list" id="%d"><left>%d</left><top>42</top><width>%d</width><height>200</height>'
               '<orientation>horizontal</orientation><onup>30</onup><ondown>%d</ondown>%s'
               '<scrolltime tween="quadratic">180</scrolltime><preloaditems>3</preloaditems>%s%s</control>') % (
        PEOPLE, LEFT - MARGIN_X, WIDTH + MARGIN_X, LIST, to_rail(), _people_layout(False), _people_layout(True))
    return ('<control type="group"><left>0</left><top>%d</top><width>1920</width><height>244</height><visible>%s</visible>'
            '<animation effect="slide" start="0,0" end="0,68" time="120" condition="%s">Conditional</animation>'
            '%s%s</control>') % (
        TOP, _shown("people"), _shown("strip"),
        label(LEFT, 0, 500, 38, "font13", TEXT, words("search_all_people")), listing)


def _results():
    people, strip = _shown("people"), _shown("strip")
    no_people = "String.IsEmpty(Window.Property(people))"
    no_strip = "String.IsEmpty(Window.Property(strip))"
    moves = ""
    for people_on, strip_on, offset in (
        (False, False, 0), (True, False, 244), (False, True, 68), (True, True, 312),
    ):
        when = "%s + %s" % (people if people_on else no_people, strip if strip_on else no_strip)
        moves += '<animation effect="slide" start="0,0" end="0,%d" time="120" condition="%s">Conditional</animation>' % (offset, when)
    nothing_above = "String.IsEmpty(Window.Property(unidentified)) + String.IsEmpty(Window.Property(limit))"
    closer = '<animation effect="slide" start="0,0" end="0,-52" time="0" condition="%s">Conditional</animation>' % nothing_above
    up = steps("onup", ((UNIDENTIFIED, _shown("unidentified")), (PEOPLE, people), (STRIP, strip), (30, None)))
    listing = ('<control type="panel" id="%d"><left>%d</left><top>56</top><width>%d</width><height>650</height>'
               '<orientation>vertical</orientation>%s%s<ondown>%d</ondown><scrolltime tween="quadratic">180</scrolltime>'
               '<preloaditems>2</preloaditems>%s%s</control>') % (
        LIST, LEFT - MARGIN_X, WIDTH + MARGIN_X, up, to_rail(), LIST, closer, grid_layouts(LIST))
    loose = button(UNIDENTIFIED, LEFT, 0, 340, 52, "$INFO[Window.Property(unidentified)]",
                   "<visible>%s</visible><onup>30</onup><ondown>%d</ondown>" % (_shown("unidentified"), LIST))
    limit = label(LEFT + 360, 8, WIDTH - 360, 38, "font12", MUTED, "$INFO[Window.Property(limit)]",
                  "<align>right</align><visible>%s</visible>" % _shown("limit"))
    return ('<control type="group"><left>0</left><top>%d</top><width>1920</width><height>780</height>%s%s%s%s</control>') % (
        TOP, moves, loose, limit, listing)


def _recent_layout(focused):
    tag = "focusedlayout" if focused else "itemlayout"
    frame = image(0, 0, 1050, 60, "round.png", attributes=tint(PANEL, 16))
    if focused:
        frame += image(0, 0, 1050, 60, "round-focus.png", "<visible>Control.HasFocus(%d)</visible>" % RECENT, tint(ACCENT2, 20))
    return '<%s width="1050" height="68">%s%s</%s>' % (
        tag, frame, label(24, 0, 1002, 58, "font13", TEXT, "$INFO[ListItem.Label]", "<aligny>center</aligny>"), tag)


def _recent():
    listing = ('<control type="list" id="%d"><left>%d</left><top>50</top><width>1050</width><height>690</height>'
               '<orientation>vertical</orientation><onup>%d</onup><ondown>%d</ondown><onleft condition="String.IsEqual(Window.Property(here),41)">41</onleft>'
               '<onright>%d</onright><scrolltime tween="quadratic">180</scrolltime>%s%s</control>') % (
        RECENT, LEFT, FIELD, RECENT, REMOVE, _recent_layout(False), _recent_layout(True))
    remove = button(REMOVE, LEFT + 1064, 50, 260, 60, words("common_remove"),
                    "<onleft>%d</onleft><onup>%d</onup><ondown>%d</ondown>" % (RECENT, FIELD, REMOVE))
    return ('<control type="group"><left>0</left><top>%d</top><width>1920</width><height>740</height><visible>%s</visible>'
            '%s%s%s</control>') % (
        TOP, _shown("recent"), label(LEFT, 0, 600, 38, "font11", MUTED, words("catalog_suggest_recent")), listing, remove)


def xml():
    heading = label(LEFT, 46, 900, 28, "font20_title", MUTED, "[UPPERCASE]%s[/UPPERCASE]" % words("tv_global_search_title"))
    aside = "".join(label(900, 46, 920, 30, "font10", MUTED, "$INFO[Window.Property(%s)]" % one, "<align>right</align>%s" % more)
                    for one, more in (("previous", "<visible>String.IsEmpty(Window.Property(note))</visible>"), ("note", "")))
    message = label(LEFT, 500, WIDTH, 80, "font13", MUTED, "$INFO[Window.Property(message)]",
                    "<align>center</align><visible>%s</visible>" % _shown("message"))
    return window(
        backdrop() + heading + aside + _field() + _filters() + _strip() + _people() + _results() + _recent()
        + message + states(words("tv_global_search_state_loading")) + rail('<onright>20</onright>'), FIELD)
