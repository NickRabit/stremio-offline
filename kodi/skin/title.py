"""The title window, laid out as the title page of the Android TV app."""

from . import base
from .base import (ACCENT, ACCENT2, ADDON, MUTED, PANEL, TEXT, big_name, image, label, page_backdrop, states, steps, tint, watched_bar, window, words)

LEFT, WIDTH, STILL, ROWS = 120, 1800, 186, 8
HEIGHT = 88
SERIES = "String.IsEqual(Window.Property(kind),series)"
IS = "String.IsEqual(Window.Property(%s),1)"
HAS = "!String.IsEmpty(Window.Property(%s))"
# The square buttons after Play and Sources: number, icon, icon when it is on, the property that says
# so, what stands under it, when it is offered.
ICONS = (
    (22, "replay", None, None, words("detail_action_from_start"), IS % "resume"),
    (26, "download", None, None, "$INFO[Window.Property(libraryText)]", HAS % "library"),
    (24, "star", "star-on", "starred", "$INFO[Window.Property(star)]", HAS % "star"),
    (27, "list-add", None, None, "$INFO[Window.Property(listText)]", HAS % "list"),
    (28, "status", None, "statusOn", "$INFO[Window.Property(statusText)]", HAS % "status"),
    (29, "bell", "bell-ring", "followOn", "$INFO[Window.Property(followText)]", HAS % "follow"),
    (25, "eye", "eye-off", "marked", "$INFO[Window.Property(mark)]", HAS % "mark"),
)


def _backdrop_list():
    """Pictures come with a sign-in, so the page's own hangs on a list item, see `art.py`."""
    layout = image(0, 0, 1, 1, "$INFO[ListItem.Art(card)]")
    return ('<control type="list" id="60"><left>-500</left><top>0</top><width>1</width><height>1</height>'
            '<visible>true</visible><itemlayout width="1" height="1">%s</itemlayout>'
            '<focusedlayout width="1" height="1">%s</focusedlayout></control>') % (layout, layout)


def _header():
    prop = "$INFO[Window.Property(%s)]"
    about = ('<control type="textbox"><width>1400</width><height>108</height><visible>%s</visible><font>font12</font>'
             '<textcolor>D1%s</textcolor><label>%s</label></control>') % (HAS % "about", TEXT[2:], prop % "about")
    return "".join((
        '<control type="group"><height>44</height></control>',
        label(0, 0, 1400, 28, "font20_title", ACCENT, prop % "eyebrow"), big_name("", 1520),
        label(0, 0, 1520, 36, "font10", MUTED, prop % "facts"),
        label(0, 0, 1520, 36, "font12", MUTED, prop % "next", "<visible>%s</visible>" % (HAS % "next")),
        about, watched_bar("")))


DOWN = '<ondown condition="%s">70</ondown><ondown>100</ondown>' % SERIES


def _sideways(own):
    """Left and right skip the buttons that are not offered now. The list of buttons does this by
    itself for its own children; a button inside a group has to be told."""
    order = [(21, None), (23, None)] + [(icon[0], icon[5]) for icon in ICONS]
    at = [one for one, _ in order].index(own)
    return steps("onleft", order[:at][::-1]) + steps("onright", order[at + 1:]) + DOWN


def _wide_button(own, caption, first):
    """Play, and Sources right beside it. Their width follows the words."""
    return ('<control type="button" id="%d"><width min="%d" max="620">auto</width><height>%d</height><textoffsetx>34</textoffsetx><align>center</align><aligny>center</aligny>'
            '<font>font25_title</font><textcolor>%s</textcolor><focusedcolor>FFFFFFFF</focusedcolor><texturefocus%s>round.png</texturefocus>'
            '<texturenofocus%s>%s</texturenofocus><label>%s</label>%s</control>') % (
        own, 250 if first else 200, HEIGHT, ACCENT2 if first else TEXT, tint(ACCENT, 16),
        tint("70" + ACCENT[2:], 16) if first else tint(PANEL, 16), "round-soft.png" if first else "round.png", caption, DOWN)


def _icon_button(own, icon, icon_on, on, caption, offered):
    here = "Control.HasFocus(%d)" % own
    pictures = ""
    for name, when in ((icon, "!" + IS % on if on else ""), (icon_on, IS % on if on else "")):
        if not name:
            continue
        for ink, focus in ((TEXT, "!" + here), ("FFFFFFFF", here)):
            pictures += image(40, 26, 36, 36, "icon-%s.png" % name, "<visible>%s</visible>" % " + ".join(part for part in (when, focus) if part), tint(ink))
    return ('<control type="group" id="%d"><width>116</width><height>%d</height><visible>%s</visible>'
            '<control type="button" id="%d"><left>14</left><top>0</top><width>%d</width><height>%d</height><label></label>'
            '<texturefocus%s>round.png</texturefocus><texturenofocus%s>round.png</texturenofocus>%s</control>%s%s</control>') % (
        own + 10, HEIGHT + 34, offered, own, HEIGHT, HEIGHT, tint(ACCENT, 16), tint(PANEL, 16), _sideways(own), pictures,
        label(-10, HEIGHT + 4, 136, 28, "font10", MUTED, caption, "<align>center</align>"))


def _actions():
    parts = _wide_button(21, "$INFO[Window.Property(play)]", True) + _wide_button(23, "$INFO[Window.Property(count)]", False)
    parts += "".join(_icon_button(*icon) for icon in ICONS)
    return ('<control type="group"><height>%d</height><control type="grouplist" id="20"><left>0</left><top>4</top><width>%d</width><height>%d</height>'
            '<orientation>horizontal</orientation><itemgap>14</itemgap><onleft>21</onleft><onright>25</onright>%s</control></control>') % (HEIGHT + 48, WIDTH, HEIGHT + 34, parts)


def _season_layout(focused):
    caption, middle = "$INFO[ListItem.Label]", "<align>center</align><aligny>center</aligny>"
    if not focused:
        return '<itemlayout width="220" height="52">%s</itemlayout>' % label(12, 0, 196, 48, "font13", MUTED, caption, middle)
    here = "<visible>%sControl.HasFocus(70)</visible>"
    return '<focusedlayout width="220" height="52">%s%s%s</focusedlayout>' % (
        image(4, 0, 208, 48, "round.png", here % "", tint(ACCENT, 16)), image(4, 0, 208, 48, "round.png", here % "!", tint(PANEL, 16)),
        label(12, 0, 196, 48, "font13", TEXT, caption, middle))


def _series():
    seasons = ('<control type="list" id="70"><left>0</left><top>0</top><width>%d</width><height>52</height>'
               '<orientation>horizontal</orientation><onup>21</onup><ondown>71</ondown>'
               '<scrolltime tween="quadratic">180</scrolltime>%s%s</control>') % (
        WIDTH, _season_layout(False), _season_layout(True))
    room = STILL + 2 * base.MARGIN_Y + 46
    episodes = ('<control type="list" id="71"><left>-12</left><top>58</top><width>%d</width><height>%d</height>'
                '<orientation>horizontal</orientation><onup>70</onup><ondown>100</ondown>'
                '<scrolltime tween="quadratic">180</scrolltime><preloaditems>3</preloaditems>'
                '<itemlayout width="354" height="%d">%s</itemlayout>'
                '<focusedlayout width="354" height="%d">%s</focusedlayout></control>') % (
        WIDTH, room, room, base.card(330, False, STILL), room, base.card(330, True, STILL).replace("$LIST", "71"))
    return '<control type="group"><height>%d</height><visible>%s</visible>%s%s</control>' % (58 + room + 20, SERIES, seasons, episodes)


def _rows():
    out = "".join(base.row(index, rows=ROWS, up=71, width=WIDTH) for index in range(ROWS))
    return out.replace("<onup>71</onup>", '<onup condition="%s">71</onup><onup>21</onup>' % SERIES)


def _panel_layout(focused):
    second = label(24, 56, 710, 30, "font12", MUTED, "$INFO[ListItem.Label2]")
    first = label(24, 14, 480, 34, "font13", TEXT, "$INFO[ListItem.Label]")
    here = "String.IsEqual(ListItem.Property(fits),%s)"
    notes = label(500, 16, 236, 28, "font12", ACCENT, "$ADDON[%s 32050]" % ADDON, "<align>right</align><visible>%s</visible>" % (here % "breaks"))
    notes += label(500, 16, 236, 28, "font12", MUTED, "$ADDON[%s 32051]" % ADDON, "<align>right</align><visible>%s</visible>" % (here % "unverified"))
    notes += label(500, 16, 236, 28, "font12", ACCENT2, "$INFO[ListItem.Property(badge)]", "<align>right</align><visible>!%s + !%s</visible>" % (here % "breaks", here % "unverified"))
    frame = image(0, 0, 760, 102, "round.png", attributes=tint("26" + ACCENT[2:] if focused else "14FFFFFF", 16))
    return frame + (image(0, 0, 760, 102, "round-focus.png", attributes=tint(ACCENT2, 20)) if focused else "") + first + second + notes


def _panel():
    listing = ('<control type="list" id="80"><left>20</left><top>210</top><width>760</width><height>770</height>'
               '<orientation>vertical</orientation><scrolltime tween="quadratic">180</scrolltime>'
               '<onup condition="!String.IsEmpty(Window.Property(filterSort))">81</onup><onup>21</onup>'
               '<itemlayout width="760" height="112">%s</itemlayout>'
               '<focusedlayout width="760" height="112">%s</focusedlayout></control>') % (
        _panel_layout(False), _panel_layout(True))
    chips = ""
    for own, prop in ((81, "filterSort"), (82, "filterAddon"), (83, "filterLanguage")):
        chips += ('<control type="button" id="%d"><width>232</width><height>56</height><align>center</align><aligny>center</aligny>'
                  '<font>font12</font><textcolor>%s</textcolor><focusedcolor>FFFFFFFF</focusedcolor><label>$INFO[Window.Property(%s)]</label>'
                  '<visible>!String.IsEmpty(Window.Property(%s))</visible><texturefocus%s>round-soft.png</texturefocus>'
                  '<texturenofocus%s>round.png</texturenofocus></control>') % (
            own, TEXT, prop, prop,
            tint(ACCENT, 16), tint(PANEL, 16))
    filters = ('<control type="grouplist" id="85"><left>40</left><top>132</top><width>720</width><height>56</height>'
               '<orientation>horizontal</orientation><itemgap>8</itemgap><ondown>80</ondown>'
               '<visible>!String.IsEmpty(Window.Property(filterSort))</visible>%s</control>') % chips
    count = label(40, 190, 720, 22, "font10", MUTED, "$INFO[Window.Property(filterCount)]",
                  '<align>right</align><visible>!String.IsEmpty(Window.Property(filterCount))</visible>')
    state = "String.IsEqual(Window.Property(panelState),%s)"
    loading = label(40, 480, 720, 50, "font13", MUTED, "$ADDON[%s 32034]" % ADDON, "<align>center</align><visible>%s</visible>" % (state % "loading"))
    more = label(40, 1000, 720, 40, "font12", MUTED, "$ADDON[%s 32034]" % ADDON, "<visible>%s + %s</visible>" % (IS % "panelMore", state % "ready"))
    empty = label(40, 480, 720, 50, "font13", MUTED, "$ADDON[%s 32052]" % ADDON, "<align>center</align><visible>%s</visible>" % (state % "empty"))
    return ('<control type="group"><left>1120</left><top>0</top><width>800</width><height>1080</height><visible>%s</visible>'
            '%s%s%s%s%s%s%s%s%s%s</control>') % (
        IS % "panel", image(0, 0, 800, 1080, "white.png", attributes=tint(PANEL)), image(0, 0, 2, 1080, "white.png", attributes=tint(base.LINE)),
        label(40, 38, 720, 50, "font45_title", TEXT, "$INFO[Window.Property(count)]"), label(40, 94, 720, 34, "font12", ACCENT, "$INFO[Window.Property(panelFor)]"),
        filters, count, listing, loading, more, empty)


def xml():
    listing = ('<control type="grouplist" id="50"><left>%d</left><top>0</top><width>%d</width><height>1080</height>'
               '<orientation>vertical</orientation><itemgap>10</itemgap><scrolltime tween="quadratic">180</scrolltime>'
               '<usecontrolcoords>true</usecontrolcoords><visible>String.IsEqual(Window.Property(state),ready)</visible>'
               '%s</control>') % (LEFT, WIDTH, _header() + _actions() + _series() + _rows())
    return window(page_backdrop("$INFO[Container(60).ListItem.Art(card)]") + _backdrop_list() + listing + states() + _panel(), 21)
