"""Pieces of Kodi skin XML shared by all windows."""

import xml.etree.ElementTree as ElementTree

from lib import model
from lib.browse_model import LIT

from .tv import COLORS, STRINGS

ADDON = "script.stremio.offline"
BACKGROUND, PANEL, LINE, TEXT, MUTED, ACCENT, ACCENT2 = (COLORS[name] for name in ("Bg", "Panel2", "Line", "Text", "Muted", "Accent", "Accent2"))
LEFT, WIDTH, CARD = 96, 1824, 270
# The TV's cards, in pixels of a 1080p page, and the room around them the focused one grows into.
SIZES = {"poster": (220, 330), "wide": (380, 214), "square": (220, 220)}
# A library's tile, two in a row.
TILE = (812, 328)
MARGIN_X, MARGIN_Y, GAP = 18, 18, 28
HEADING, CAPTIONS, SPACE = 44, 72, 18


# The rail's pages: button, icon, when an account does not have the page.
RAIL = 120
SECTIONS = ((41, "rail-search", None), (45, "rail-home", None), (42, "rail-catalog", "nocatalogue"), (44, "rail-library", None),
            (46, "rail-history", "child"), (47, "rail-star", "child"), (48, "rail-list", "child"), (49, "rail-download", "child"))


def words(key):
    """A text of the TV app, by its key."""
    return "$ADDON[%s %d]" % (ADDON, STRINGS[key][0])


def tint(color, border=0):
    return (' border="%d"' % border if border else "") + ' colordiffuse="%s"' % color


def chip(own, words, shown=None, lit=None):
    """A button above a grid, as wide as its words. `shown` says when it is offered. One with `lit`, the condition under which it
    is the chosen one, is drawn twice, plain and lit: a togglebutton cannot be reached from Python and keeps a wrong width."""
    def look(number, face, when):
        visible = " + ".join(one for one in (shown, when) if one)
        return ('<control type="button" id="%d"><width min="140" max="900">auto</width><height>62</height><textoffsetx>30</textoffsetx><align>center</align><aligny>center</aligny>'
                '<font>font12</font><textcolor>%s</textcolor><focusedcolor>FFFFFFFF</focusedcolor><texturefocus%s>round.png</texturefocus>%s<label>%s</label>%s</control>') % (
            number, TEXT, tint(ACCENT, 16), face, words, "<visible>%s</visible>" % visible if visible else "")
    plain = '<texturenofocus%s>round.png</texturenofocus>' % tint(PANEL, 16)
    if not lit:
        return look(own, plain, None)
    return look(own, plain, "!" + lit) + look(own + LIT, '<texturenofocus%s>round-soft.png</texturenofocus>' % tint(ACCENT, 16), lit)


def prop_chip(own, prop, picked=None):
    """A chip whose words are the window property `prop`; without them it is not there."""
    return chip(own, "$INFO[Window.Property(%s)]" % prop, "!String.IsEmpty(Window.Property(%s))" % prop,
                None if picked is None else "String.IsEqual(Window.Property(picked),%d)" % picked)


def image(left, top, width, height, texture, more="", attributes=""):
    return ("<control type=\"image\"><left>%d</left><top>%d</top><width>%d</width><height>%d</height>"
            "<texture%s>%s</texture>%s</control>") % (left, top, width, height, attributes, texture, more)


def label(left, top, width, height, font, color, words, more=""):
    return ("<control type=\"label\"><left>%d</left><top>%d</top><width>%d</width><height>%d</height><font>%s</font>"
            "<textcolor>%s</textcolor><label>%s</label>%s</control>") % (left, top, width, height, font, color, words, more)


def _look(width, height, inner):
    """The picture of a card with rounded corners; `inner` is what a card without one shows."""
    shape = "wide" if width > height else "square" if width == height else "poster"
    x, y = MARGIN_X, MARGIN_Y
    return "".join((
        image(x, y, width, height, "mask-%s.png" % shape, attributes=tint(PANEL)), inner,
        image(x, y, width, height, "$INFO[ListItem.Art(card)]", '<aspectratio scalediffuse="false">scale</aspectratio>', ' background="true" diffuse="mask-%s.png"' % shape),
        image(x + (width - 68) // 2, y + (height - 68) // 2, 68, 68, "icon-eye-off.png",
              "<visible>!String.IsEmpty(ListItem.Property(spoiler))</visible>", tint(MUTED)),
        image(x, y + height - 8, width, 8, "$INFO[ListItem.Property(bar)]", "<visible>!String.IsEmpty(ListItem.Property(bar))</visible>", ' diffuse="mask-%s-bar.png"' % shape),
        image(x + width - 42, y + 10, 32, 32, "watched.png", "<visible>!String.IsEmpty(ListItem.Property(watched))</visible>")))


def _face(x, y, side=68):
    """The icon a card without a picture shows, centred on `x`, `y`."""
    return image(x - side // 2, y - side // 2, side, side, "icon-$INFO[ListItem.Property(face)].png",
                 "<visible>!String.IsEmpty(ListItem.Property(face)) + String.IsEmpty(ListItem.Art(card))</visible>", tint(TEXT))


def tile(width, height, focused):
    """A library: its picture on the left, the name and what is in it on the right."""
    here, x, y, picture = "Control.HasFocus($LIST)", MARGIN_X, MARGIN_Y, 264
    look = image(x, y, width, height, "round.png", attributes=tint(COLORS["Panel"], 16)) + (
        image(x, y, width, height, "round.png", "<visible>%s</visible>" % here, tint(PANEL, 16)) if focused else "")
    look += image(x, y, picture, height, "tile-left.png", attributes=tint(LINE)) + _face(x + picture // 2, y + height // 2, 92)
    look += image(x, y, picture, height, "$INFO[ListItem.Art(card)]", '<aspectratio scalediffuse="false">scale</aspectratio>', ' background="true" diffuse="tile-left.png"')
    counted = "<visible>!String.IsEmpty(ListItem.Property(count))</visible>"
    look += image(x + picture - 98, y + 16, 82, 40, "round.png", counted, tint("DB" + BACKGROUND[2:], 16)) + label(
        x + picture - 98, y + 16, 82, 40, "font10", TEXT, "[B]$INFO[ListItem.Property(count)][/B]", "<align>center</align><aligny>center</aligny>" + counted)
    look += label(x + picture + 32, y + height // 2 - 52, width - picture - 64, 46, "font30_title", TEXT, "$INFO[ListItem.Label]") + label(
        x + picture + 32, y + height // 2 + 6, width - picture - 64, 36, "font12", MUTED, "$INFO[ListItem.Label2]")
    return look + (image(x - 4, y - 4, width + 8, height + 8, "card-focus.png", "<visible>%s</visible>" % here, tint(ACCENT2, 28)) if focused else "")


def card(width, focused, height=CARD, rating=False):
    """One card with its name and a second line. The chosen one of the list in use stands out."""
    here = "Control.HasFocus($LIST)"
    middle_x, middle_y = MARGIN_X + width // 2, MARGIN_Y + height // 2
    missing = ("String.IsEmpty(ListItem.Art(card)) + String.IsEmpty(ListItem.Property(blank)) + "
               "String.IsEmpty(ListItem.Property(face)) + String.IsEmpty(ListItem.Property(spoiler))")
    look = _look(width, height, image(middle_x - 34, middle_y - 34, 68, 68, "icon-film.png", "<visible>%s</visible>" % missing, tint(MUTED)) + _face(middle_x, middle_y))
    # What the page stands for is outlined even while the focus is elsewhere.
    look += image(MARGIN_X, MARGIN_Y, width, height, "card-chosen.png", "<visible>!String.IsEmpty(ListItem.Property(chosen))%s</visible>" % (" + !" + here if focused else ""), tint("BF" + TEXT[2:], 24))
    if focused:
        grow = '<animation effect="zoom" start="100" end="106" center="%d,%d" time="120" condition="%s">Conditional</animation>' % (middle_x, middle_y, here)
        look = '<control type="group">%s%s%s</control>' % (grow, look, image(
            MARGIN_X - 4, MARGIN_Y - 4, width + 8, height + 8, "card-focus.png", "<visible>%s</visible>" % here, tint(ACCENT2, 28)))
    top, lines = MARGIN_Y + height + 14, ""
    # On the same line: Kodi shortens a name when another label of the card touches it.
    score = "$INFO[ListItem.Property(rating), · ]" if rating else ""
    for at, (color, dim, what) in enumerate(((TEXT, "B3" + TEXT[2:], "Label"), (MUTED, "B3" + MUTED[2:], "Label2"))):
        for ink, when in ((color, here), (dim, "!" + here)) if focused else ((dim, ""),):
            lines += label(MARGIN_X, top + 28 * at, width, 28, "font10", ink, "$INFO[ListItem.%s]" % what + score * (not at), "<visible>%s</visible>" % when if when else "")
    return look + lines


def grid_layouts(own):
    """The looks of a grid's cards; the window property `shape` picks one of them."""
    out = ""
    for focused in (False, True):
        tag = "focusedlayout" if focused else "itemlayout"
        looks = [(name, across + GAP, down + 2 * MARGIN_Y + CAPTIONS if name == "square" else row_height(name == "wide") - 44,
                  card(across, focused, down)) for name, (across, down) in SIZES.items()]
        for name, across, down, look in looks + [("tile", TILE[0] + GAP, TILE[1] + GAP + 8, tile(*TILE, focused))]:
            out += '<%s width="%d" height="%d" condition="String.IsEqual(Window.Property(shape),%s)">%s</%s>' % (tag, across, down, name, look.replace("$LIST", str(own)), tag)
    return out


def row_height(wide):
    return HEADING + 2 * MARGIN_Y + SIZES["wide" if wide else "poster"][1] + CAPTIONS + SPACE


def person(focused, own):
    """A round person picture and two lines, shared by the title and search pages."""
    here = "Control.HasFocus(%d)" % own
    x, size = 40, 116
    face = image(x, 8, size, size, "circle.png", attributes=tint(PANEL))
    face += label(x, 8, size, size, "font30_title", TEXT, "$INFO[ListItem.Property(initials)]", "<align>center</align><aligny>center</aligny>")
    face += image(x, 8, size, size, "$INFO[ListItem.Art(card)]", '<aspectratio scalediffuse="false" aligny="top">scale</aspectratio>', ' background="true" diffuse="circle.png"')
    if focused:
        face += image(x - 5, 3, size + 10, size + 10, "circle-focus.png", "<visible>%s</visible>" % here, tint(ACCENT2))
    lines = ""
    for ink, when in ((TEXT, here), ("B3" + TEXT[2:], "!" + here)) if focused else (("B3" + TEXT[2:], ""),):
        lines += label(4, 132, 188, 30, "font20_title", ink, "$INFO[ListItem.Label]", "<align>center</align>" + ("<visible>%s</visible>" % when if when else ""))
    return face + lines + label(4, 160, 188, 30, "font10", MUTED, "$INFO[ListItem.Label2]", "<align>center</align>")


def row(index, rows=model.MAX_ROWS, up=None, left=None, width=WIDTH):
    """Row `index` of `rows`: list 100 + index. `up` and `left` name the controls beyond the first
    row and card. A row of wide cards is lower, so a poster row brings its own spacer after it."""
    own, shape = 100 + index, "String.IsEqual(Window.Property(row%d.wide),1)" % index
    here = "!String.IsEmpty(Window.Property(row%d))" % index
    room, layouts = SIZES["poster"][1] + 2 * MARGIN_Y + CAPTIONS, ""
    for focused in (False, True):
        for name, (across, down) in (("poster", SIZES["poster"]), ("wide", SIZES["wide"])):
            layouts += '<%s width="%d" height="%d" condition="%s">%s</%s>' % (
                "focusedlayout" if focused else "itemlayout", across + GAP, room, shape if name == "wide" else "!" + shape,
                card(across, focused, down).replace("$LIST", str(own)), "focusedlayout" if focused else "itemlayout")
    title = label(MARGIN_X, 0, width - 60, HEADING, "font30_title", TEXT, "$INFO[Window.Property(row%d)]$INFO[Window.Property(row%d.note),   [COLOR %s],[/COLOR]]" % (index, index, MUTED))
    return ('<control type="group"><height>%d</height><visible>%s</visible>%s'
            '<control type="list" id="%d"><left>0</left><top>%d</top><width>%d</width><height>%d</height><orientation>horizontal</orientation>'
            '<onup>%d</onup><ondown>%d</ondown>%s%s<scrolltime tween="quadratic">180</scrolltime><preloaditems>3</preloaditems>%s</control></control>'
            '<control type="group"><height>%d</height><visible>%s + !%s</visible></control>') % (
        row_height(True), here, title, own, HEADING, width, room, own - 1 if index else up or own, min(100 + rows - 1, own + 1), STAY,
        "<onleft>%d</onleft>" % left if left else "", layouts, row_height(False) - row_height(True), here, shape)


def window(controls, focus):
    from .side import panel
    controls += panel()
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<window><defaultcontrol always="false">%d</defaultcontrol><controls>%s</controls></window>\n') % (focus, controls)


def backdrop():
    return image(0, 0, 1920, 1080, "white.png", attributes=tint(BACKGROUND)) + image(0, 0, 1920, 1080, "glow.png", attributes=tint("FF252031"))


def page_backdrop(art):
    """The title's picture over the whole page, under the page's own colour where the words are."""
    return (backdrop() + image(0, 0, 1920, 1080, art, "<aspectratio>scale</aspectratio><fadetime>350</fadetime>", ' background="true"')
            + image(0, 0, 1920, 1080, "veil-side.png", attributes=tint(BACKGROUND)) + image(0, 0, 1920, 1080, "veil-down.png", attributes=tint(BACKGROUND)))


def big_name(prefix, width, left=0):
    """The name in the font its length asks for; the window properties are `<prefix>name` and `<prefix>size`."""
    return "".join(label(left, 0, width, height, font, TEXT, "$INFO[Window.Property(%sname)]" % prefix,
                         "<wrapmultiline>true</wrapmultiline><visible>String.IsEqual(Window.Property(%ssize),%d)</visible>" % (prefix, at + 1))
                   for at, (font, height) in enumerate((("font_MainMenu", 80), ("font52_title", 70), ("font45_title", 116))))


def watched_bar(prefix, left=0):
    """How far the title was watched, from the properties `<prefix>bar` and `<prefix>watched`."""
    prop = "Window.Property(" + prefix + "%s)"
    return '<control type="group"><height>34</height><visible>!String.IsEmpty(%s)</visible>%s%s</control>' % (
        prop % "bar", image(left, 13, 280, 6, "$INFO[%s]" % prop % "bar"), label(left + 298, 0, 500, 32, "font10", MUTED, "$INFO[%s]" % prop % "watched"))


# Without a way on Kodi goes from the last card back to the first; the TV stays.
STAY = "<onright>noop</onright>"
STAY_BELOW = STAY + "<ondown>noop</ondown>"


FAILED = "String.IsEqual(Window.Property(state),failed)"


def steps(tag, ahead):
    """Where the key `tag` leads: to the first of `ahead`, pairs of a control and when it is offered."""
    return "".join("<%s%s>%d</%s>" % (tag, ' condition="%s"' % offered if offered else "", one, tag) for one, offered in ahead)


RAIL_ORDER = [(one, "String.IsEmpty(Window.Property(%s))" % hidden if hidden else None) for one, _, hidden in SECTIONS]


def _rail_item(own, icon, right):
    order = RAIL_ORDER + [(43, None)]
    at = [one for one, _ in order].index(own)
    others = order[at + 1:] + order[:at]
    focus, here = "Control.HasFocus(%d)" % own, "String.IsEqual(Window.Property(here),%d)" % own
    out = ('<control type="button" id="%d"><width>76</width><height>72</height><label></label><texturefocus%s>round.png</texturefocus><texturenofocus></texturenofocus>%s</control>') % (
        own, tint(PANEL, 16), steps("onup", others[::-1]) + steps("ondown", others) + right)
    out += image(0, 0, 76, 72, "round-focus.png", "<visible>%s</visible>" % focus, tint(ACCENT2, 20))
    out += image(0, 18, 4, 36, "white.png", "<visible>%s</visible>" % here, tint(ACCENT))
    out += image(22, 20, 32, 32, "icon-%s.png" % icon, "<visible>!%s + !%s</visible>" % (focus, here), tint(MUTED))
    return out + image(22, 20, 32, 32, "icon-%s.png" % icon, "<visible>%s | %s</visible>" % (focus, here), tint(TEXT))


def rail(right):
    """The way to every page. `right` leads back to the content, or to Try again on a page that failed."""
    right = '<onright condition="%s">9</onright>' % FAILED + right
    items = "".join('<control type="group" id="%d"><width>76</width><height>72</height>%s%s</control>' % (
        own + 10, "<visible>String.IsEmpty(Window.Property(%s))</visible>" % hidden if hidden else "", _rail_item(own, icon, right)) for own, icon, hidden in SECTIONS)
    account = _account_item(right)
    return "".join((
        image(0, 0, RAIL, 1080, "veil-side.png", attributes=tint(BACKGROUND)), image(28, 54, 64, 64, "special://home/addons/%s/resources/media/icon.png" % ADDON),
        '<control type="grouplist" id="40"><left>22</left><top>174</top><width>76</width><height>740</height><orientation>vertical</orientation><itemgap>14</itemgap>'
        '%s</control>' % items,
        '<control type="group"><left>22</left><top>954</top>%s</control>' % account))


def _account_item(right):
    """The signed-in account at the foot of the rail, with its face or its initial."""
    focus = "Control.HasFocus(43)"
    plain = "String.IsEmpty(ListItem.Property(preset)) | String.IsEmpty(ListItem.Art(avatar))"
    preset = "!String.IsEmpty(ListItem.Property(preset))"
    has = "!String.IsEmpty(ListItem.Art(avatar))"
    face = image(16, 14, 44, 44, "circle.png", "<visible>%s</visible>" % plain,
                 tint("$INFO[ListItem.Property(color)]"))
    face += label(16, 14, 44, 44, "font12", "FFFFFFFF", "$INFO[ListItem.Property(initial)]",
                  "<align>center</align><aligny>center</aligny><visible>String.IsEmpty(ListItem.Art(avatar))</visible>")
    face += image(16, 14, 44, 44, "circle.png", "<visible>%s + %s</visible>" % (preset, has), tint(PANEL))
    face += image(22, 20, 32, 32, "$INFO[ListItem.Art(avatar)]",
                  '<visible>%s + %s</visible><aspectratio scalediffuse="false">keep</aspectratio>' % (preset, has))
    face += image(16, 14, 44, 44, "$INFO[ListItem.Art(avatar)]",
                  '<visible>String.IsEmpty(ListItem.Property(preset)) + %s</visible><aspectratio scalediffuse="false">scale</aspectratio>' % has,
                  ' background="true" diffuse="circle.png"')
    listing = ('<control type="list" id="43"><width>76</width><height>72</height><orientation>vertical</orientation>%s'
               '<itemlayout width="76" height="72">%s</itemlayout><focusedlayout width="76" height="72">%s</focusedlayout></control>') % (
        steps("onup", RAIL_ORDER[::-1]) + steps("ondown", RAIL_ORDER) + right, face, face)
    return listing + image(0, 0, 76, 72, "round-focus.png", "<visible>%s</visible>" % focus, tint(ACCENT2, 20))


def to_rail():
    """Left out of the content leads to the page's own place in the rail. While the window loads, `here` is empty; a group of
    buttons with no way left at that moment would lead from its first button to its last for good."""
    return '<onleft condition="String.IsEmpty(Window.Property(here))">45</onleft>' + "".join('<onleft condition="String.IsEqual(Window.Property(here),%d)">%d</onleft>' % (own, own) for own, _, _ in SECTIONS)


def button(own, left, top, width, height, words, more=""):
    look = ('<left>%d</left><top>%d</top><width>%d</width><height>%d</height><align>center</align><aligny>center</aligny><font>font25_title</font>'
            '<textcolor>%s</textcolor><focusedcolor>FFFFFFFF</focusedcolor><texturefocus%s>round.png</texturefocus><texturenofocus%s>round.png</texturenofocus>') % (
        left, top, width, height, TEXT, tint(ACCENT, 16), tint(PANEL, 16))
    return '<control type="button" id="%d">%s<label>%s</label>%s</control>' % (own, look, words, more)


def states(loading=None, retry=None, more=""):
    """The loading and failed looks of a page; they follow the window property `state`. `more` says where the keys lead from Try again."""
    loading = loading or "$ADDON[%s 32010]" % ADDON
    retry = retry or words("tv_try_again")
    return (label(0, 500, 1920, 60, "font13", MUTED, loading, "<align>center</align><visible>String.IsEqual(Window.Property(state),loading)</visible>")
            + '<control type="group"><visible>%s</visible>%s%s</control>' % (
                FAILED,
                label(160, 440, 1600, 60, "font13", TEXT, "$INFO[Window.Property(problem)]", "<align>center</align>"),
                button(9, 760, 560, 400, 80, retry, more)))


def stop_at_ends(xml):
    """Kodi jumps between the first card and the last wherever a list leaves a direction out or
    leads to itself. The TV app stops there."""
    page = ElementTree.fromstring(xml)
    for control in page.iter("control"):
        if control.get("type") not in ("list", "panel"):
            continue
        across = control.get("type") == "list" and control.findtext("orientation") == "horizontal"
        for way in ("onleft", "onright") if across else ("onup", "ondown"):
            for step in control.findall(way):
                if step.text == control.get("id"):
                    step.text = "noop"
            if not [step for step in control.findall(way) if not step.get("condition")]:
                ElementTree.SubElement(control, way).text = "noop"
    return '<?xml version="1.0" encoding="UTF-8"?>\n%s\n' % ElementTree.tostring(page, "unicode")


def scan(left, top, width, lead, lines, prop):
    """A picture to scan with the code to type under it, as on the web: what to do, the picture, the code. `lead` takes
    up to `lines` lines. Returns it with where the rest goes on; `prop` gives the name of a window property."""
    middle, centre = left + width // 2, "<align>center</align>"
    parts = ('<control type="textbox"><left>%d</left><top>%d</top><width>%d</width><height>%d</height><font>font12</font><textcolor>%s</textcolor>%s'
             '<label>%s</label></control>') % (left, top, width, lines * 32 + 8, MUTED, centre, lead)
    top += lines * 32 + 16
    parts += image(middle - 120, top, 240, 240, "$INFO[Window.Property(%s)]" % prop("picture"), "<aspectratio>keep</aspectratio>")
    known = "<visible>!String.IsEmpty(Window.Property(%s))</visible>" % prop("code")
    top += 256
    parts += image(middle - 200, top, 400, 76, "round.png", known, tint("FF0B1018", 16)) + image(middle - 200, top, 400, 76, "round-line.png", known, tint(LINE, 16))
    parts += label(middle - 200, top, 400, 76, "font45_title", TEXT, "$INFO[Window.Property(%s)]" % prop("code"), centre + "<aligny>center</aligny>")
    return parts, top + 88
