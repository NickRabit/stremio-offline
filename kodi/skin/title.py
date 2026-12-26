"""The title window, laid out as the title page of the Android TV app."""

from . import base, side
from .base import (ACCENT, ACCENT2, ADDON, LINE, MARGIN_X, MARGIN_Y, MUTED, PANEL, STAY, TEXT, big_name, image, label, page_backdrop, states, steps, tint, watched_bar, window, words)

# Everything shares the left edge LEFT; a card's frame grows into the MARGIN_X before it.
LEFT, STILL, ROWS = 120, 186, 8
WIDTH = 1920 - LEFT + MARGIN_X
HEIGHT = 88
SERIES = "String.IsEqual(Window.Property(kind),series)"
IS = "String.IsEqual(Window.Property(%s),1)"
HAS = "!String.IsEmpty(Window.Property(%s))"
SERIES_TEXT = SERIES + " + !" + IS % "seasonPosters"
SERIES_POSTERS = SERIES + " + " + IS % "seasonPosters"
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


# The badge of each site as the TV app draws it: name, its words, their colour, its own colour, width.
TMDB = (72, 28)
BADGES = (
    ("imdb", "IMDb", "FF111111", "FFE9B560", 64), ("tmdb", "TMDB", "FF0D253F", None, TMDB[0]),
    ("fresh", "RT", "FFFFFFFF", "FFFA320A", 42), ("rotten", "RT", "FF08240F", "FF0AC855", 42),
    ("mc-good", "MC", "FF111111", "FF00CE7A", 46), ("mc-mixed", "MC", "FF111111", "FFFFBD3F", 46), ("mc-bad", "MC", "FF111111", "FFFF6874", 46),
    ("letterboxd", None, None, None, 44),
)


def _pill(at, name, words_, color, face, width):
    """The badge in the left half of a frame, then the score in the right one, as wide as its words."""
    shown = "<visible>%s</visible>" % (HAS % ("score." + name))
    if words_:
        badge = image(8, 8, width, TMDB[1], "chip.png" if face else "chip-tmdb.png", attributes=tint(face, 12) if face else "") + label(
            8, 8, width, TMDB[1], "font20_title", color, words_, "<align>center</align><aligny>center</aligny>")
    else:
        badge = "".join(image(8 + 16 * dot, 16, 12, 12, "circle.png", attributes=tint(one)) for dot, one in enumerate(("FFFF8000", "FF00E054", "FF40BCF4")))
    return ('<control type="group"><width>%d</width><height>44</height>%s%s%s</control>%s<control type="group"><width>12</width><height>44</height>%s</control>') % (
        width + 8, shown, image(0, 0, width + 8, 44, "pill-left.png", attributes=' border="12"'), badge,
        _score(201 + at, name, ' border="12"', "pill-right.png", 12), shown)


def _score(own, name, frame, texture, room):
    return ('<control type="button" id="%d"><width min="30" max="320">auto</width><height>44</height><enable>false</enable><textoffsetx>%d</textoffsetx><align>center</align><aligny>center</aligny>'
            '<font>font20_title</font><textcolor>%s</textcolor><disabledcolor>%s</disabledcolor><texturefocus></texturefocus><texturenofocus%s>%s</texturenofocus>'
            '<label>$INFO[Window.Property(score.%s)]</label><visible>%s</visible></control>') % (own, room, TEXT, TEXT, frame, texture, name, HAS % ("score." + name))


def _pills():
    """The age rating and the scores."""
    age = _score(200, "age", tint(LINE, 16), "round-line.png", 14) + '<control type="group"><width>12</width><height>44</height><visible>%s</visible></control>' % (HAS % "score.age")
    return ('<control type="grouplist"><left>%d</left><width>1520</width><height>44</height><orientation>horizontal</orientation><itemgap>0</itemgap>'
            '<visible>%s</visible>%s</control>') % (MARGIN_X, HAS % "scores", age + "".join(_pill(at, *one) for at, one in enumerate(BADGES)))


def _header():
    prop, shown = "$INFO[Window.Property(%s)]", "<visible>%s</visible>"
    about = ('<control type="textbox"><left>%d</left><width>1400</width><height min="34" max="138">auto</height>%s<font>font12</font>'
             '<textcolor>D1%s</textcolor><label>%s</label></control>') % (MARGIN_X, shown % (HAS % "about"), TEXT[2:], prop % "about")
    lines = "".join(label(MARGIN_X, 0, 1520, 34, font, color, prop % name, shown % (HAS % name)) for name, font, color in (
        ("original", "font10", MUTED), ("facts", "font10", MUTED)))
    after = "".join(label(MARGIN_X, 0, 1520, 36, font, color, prop % name, shown % (HAS % name)) for name, font, color in (
        ("next", "font25_title", TEXT), ("announced", "font10", MUTED)))
    return "".join((
        '<control type="group"><height>44</height></control>',
        label(MARGIN_X, 0, 1400, 28, "font20_title", ACCENT, prop % "eyebrow"), big_name("", 1520, MARGIN_X),
        lines, _pills(), after, about, watched_bar("", MARGIN_X)))


# What stands under the buttons, from the top: control and when it is there.
SEASONS = ((74, SERIES_POSTERS), (70, SERIES_TEXT))
EPISODES = ((75, SERIES_POSTERS), (71, SERIES_TEXT))
AFTER_SERIES = ((72, HAS % "people"), (73, HAS % "videos"), (100, None))
UNDER = SEASONS + AFTER_SERIES
OVER = ((73, HAS % "videos"), (72, HAS % "people")) + EPISODES + ((21, None),)
DOWN = steps("ondown", UNDER)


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
            pictures += image(53, 26, 36, 36, "icon-%s.png" % name, "<visible>%s</visible>" % " + ".join(part for part in (when, focus) if part), tint(ink))
    return ('<control type="group" id="%d"><width>142</width><height>%d</height><visible>%s</visible>'
            '<control type="button" id="%d"><left>27</left><top>0</top><width>%d</width><height>%d</height><label></label>'
            '<texturefocus%s>round.png</texturefocus><texturenofocus%s>round.png</texturenofocus>%s</control>%s%s</control>') % (
        own + 10, HEIGHT + 40, offered, own, HEIGHT, HEIGHT, tint(ACCENT, 16), tint(PANEL, 16), _sideways(own), pictures,
        "".join(label(-9, HEIGHT + 4, 160, 34, "font10", ink, caption, "<align>center</align><visible>%s</visible>" % focus)
                for ink, focus in ((MUTED, "!" + here), (TEXT, here))))


def _actions():
    parts = _wide_button(21, "$INFO[Window.Property(play)]", True) + _wide_button(23, "$INFO[Window.Property(count)]", False)
    parts += "".join(_icon_button(*icon) for icon in ICONS)
    return ('<control type="group"><height>%d</height><control type="grouplist" id="20"><left>%d</left><top>8</top><width>%d</width><height>%d</height>'
            '<orientation>horizontal</orientation><itemgap>18</itemgap><onleft>21</onleft><onright>25</onright>%s</control></control>') % (HEIGHT + 56, MARGIN_X, WIDTH - MARGIN_X, HEIGHT + 40, parts)


def _will_play():
    return '<control type="group"><height>38</height><visible>%s</visible>%s%s</control>' % (
        HAS % "willPlay", label(MARGIN_X, 0, 150, 30, "font10", MUTED, words("detail_will_play")),
        label(MARGIN_X + 164, 0, 1500, 30, "font10", TEXT, "$INFO[Window.Property(willPlay)]"))


def _season_layout(focused, poster=False, own=70):
    caption, middle = "$INFO[ListItem.Label]", "<align>center</align><aligny>center</aligny>"
    if poster:
        x, y = MARGIN_X, MARGIN_Y
        look = image(x, y, 112, 168, "mask-poster.png", attributes=tint(PANEL))
        look += label(x, y, 112, 168, "font30_title", TEXT, "$INFO[ListItem.Property(number)]",
                      "<visible>String.IsEmpty(ListItem.Art(card))</visible><align>center</align><aligny>center</aligny>")
        look += image(x, y, 112, 168, "$INFO[ListItem.Art(card)]",
                      '<aspectratio scalediffuse="false">scale</aspectratio>', ' background="true" diffuse="mask-poster.png"')
        look += label(0, 190, 148, 26, "font10", TEXT if focused else MUTED, caption, middle)
        if focused:
            here = "Control.HasFocus(%d)" % own
            look = image(8, 10, 132, 182, "round.png", "<visible>%s</visible>" % here, tint(ACCENT, 16)) + look
            look += image(12, 12, 124, 180, "card-focus.png", "<visible>%s</visible>" % here, tint(ACCENT2, 28))
        return '<%s width="148" height="220">%s</%s>' % ("focusedlayout" if focused else "itemlayout", look,
                                                         "focusedlayout" if focused else "itemlayout")
    if not focused:
        return '<itemlayout width="220" height="52">%s</itemlayout>' % label(12, 0, 196, 48, "font13", MUTED, caption, middle)
    here = "<visible>%sControl.HasFocus(" + str(own) + ")</visible>"
    return '<focusedlayout width="220" height="52">%s%s%s</focusedlayout>' % (
        image(4, 0, 208, 48, "round.png", here % "", tint(ACCENT, 16)), image(4, 0, 208, 48, "round.png", here % "!", tint(PANEL, 16)),
        label(12, 0, 196, 48, "font13", TEXT, caption, middle))


def _heading(words, hint=""):
    return label(MARGIN_X, 0, 1200, 40, "font30_title", TEXT, words) + (label(MARGIN_X, 42, 1200, 30, "font10", MUTED, hint) if hint else "")


def _strip(own, top, height, across, up, down, plain, chosen):
    """One row of the page's own cards. It starts left of the edge by the room a card's frame needs."""
    return ('<control type="list" id="%d"><left>0</left><top>%d</top><width>%d</width><height>%d</height><orientation>horizontal</orientation>'
            '%s%s%s<scrolltime tween="quadratic">180</scrolltime><preloaditems>3</preloaditems>'
            '<itemlayout width="%d" height="%d">%s</itemlayout><focusedlayout width="%d" height="%d">%s</focusedlayout></control>') % (
        own, top, WIDTH, height, steps("onup", up), steps("ondown", down), STAY, across, height, plain, across, height, chosen)


def _series():
    # The tabs' own inset lines their words up with the cards.
    seasons = ('<control type="list" id="70"><left>%d</left><top>0</top><width>%d</width><height>52</height>'
               '<orientation>horizontal</orientation><onup>21</onup><ondown>71</ondown>'
               '%s<scrolltime tween="quadratic">180</scrolltime>%s%s</control>') % (
        MARGIN_X - 4, WIDTH, STAY, _season_layout(False, own=70), _season_layout(True, own=70))
    room = STILL + 2 * base.MARGIN_Y + base.CAPTIONS
    episodes = _strip(
        71, 56, room, 330 + base.GAP, ((70, None),), AFTER_SERIES,
        base.card(330, False, STILL, rating=True),
        base.card(330, True, STILL, rating=True).replace("$LIST", "71"))
    text = '<control type="group"><height>%d</height><visible>%s</visible>%s%s</control>' % (
        56 + room + 12, SERIES_TEXT, seasons, episodes)

    poster_seasons = ('<control type="list" id="74"><left>0</left><top>0</top><width>%d</width><height>224</height>'
                      '<orientation>horizontal</orientation><onup>21</onup><ondown>75</ondown>'
                      '%s<scrolltime tween="quadratic">180</scrolltime>%s%s</control>') % (
        WIDTH, STAY, _season_layout(False, True, 74), _season_layout(True, True, 74))
    poster_episodes = _strip(
        75, 224, room, 330 + base.GAP, ((74, None),), AFTER_SERIES,
        base.card(330, False, STILL, rating=True),
        base.card(330, True, STILL, rating=True).replace("$LIST", "75"))
    posters = '<control type="group"><height>%d</height><visible>%s</visible>%s%s</control>' % (
        224 + room + 12, SERIES_POSTERS, poster_seasons, poster_episodes)
    return text + posters


def _person(focused):
    return base.person(focused, 72)


def _people():
    return '<control type="group"><height>286</height><visible>%s</visible>%s%s</control>' % (
        HAS % "people", _heading(words("detail_people"), "$INFO[Window.Property(peopleHint)]"),
        _strip(72, 80, 200, 196, EPISODES + ((21, None),), AFTER_SERIES[1:], _person(False), _person(True)))


def _videos():
    room = STILL + 2 * base.MARGIN_Y + base.CAPTIONS
    return '<control type="group"><height>%d</height><visible>%s</visible>%s%s</control>' % (
        44 + room + 12, HAS % "videos", _heading(words("detail_videos")),
        _strip(73, 40, room, 330 + base.GAP, ((72, HAS % "people"),) + EPISODES + ((21, None),),
               AFTER_SERIES[2:], base.card(330, False, STILL), base.card(330, True, STILL).replace("$LIST", "73")))


def _rows():
    out = "".join(base.row(index, rows=ROWS, up=1, width=WIDTH) for index in range(ROWS))
    return out.replace("<onup>1</onup>", steps("onup", OVER))


ROW_HEIGHT, INNER = 150, side.INNER + 24


def _source_row(focused):
    """The badge, then who offers it, its name, its facts and why it breaks the rule. A tick is on the chosen one."""
    middle, prop = ROW_HEIGHT - 10, "$INFO[ListItem.Property(%s)]"
    frame = image(0, 0, INNER, middle, "round.png", "<visible>!String.IsEmpty(ListItem.Property(mark)) | !String.IsEmpty(ListItem.Property(chosen))</visible>", tint(PANEL, 16))
    if focused:
        frame = image(0, 0, INNER, middle, "round.png", attributes=tint(PANEL, 16)) + image(0, 0, INNER, middle, "round-focus.png", attributes=tint(ACCENT2, 20))
    return "".join((
        frame, label(20, 0, 124, middle, "font20_title", TEXT, prop % "badge", "<aligny>center</aligny>"),
        label(150, 10, 320, 28, "font10", MUTED, prop % "where"), label(470, 10, 126, 28, "font20_title", ACCENT2, prop % "mark", "<align>right</align>"),
        image(602, 10, 28, 28, "icon-check.png", "<visible>!String.IsEmpty(ListItem.Property(chosen))</visible>", tint(ACCENT2)),
        label(150, 38, 480, 34, "font25_title", TEXT, "$INFO[ListItem.Label]"), label(150, 72, 480, 28, "font10", MUTED, "$INFO[ListItem.Label2]"),
        label(150, 100, 480, 30, "font10", MUTED, prop % "note")))


def _filter(own, name, order):
    """A small title over the chosen value, all three of one width."""
    prop, at = "Window.Property(filter%s)" % name, [one for one, _ in order].index(own)
    offered = "!String.IsEmpty(%s)" % prop
    return ('<control type="group" id="%d"><width>172</width><height>72</height><visible>%s</visible>'
            '<control type="button" id="%d"><left>0</left><top>0</top><width>172</width><height>72</height><label></label>%s%s<onup>%d</onup><ondown>80</ondown>'
            '<texturefocus%s>round-line.png</texturefocus><texturenofocus></texturenofocus></control>%s%s</control>') % (
        own + 10, offered, own, steps("onleft", order[:at][::-1]), steps("onright", order[at + 1:]), own, tint(ACCENT2, 16),
        label(12, 6, 152, 28, "font10", MUTED, "$INFO[Window.Property(filter%sTitle)]" % name), label(12, 34, 152, 32, "font20_title", TEXT, "$INFO[%s]" % prop))


def _panel():
    order = [(own, HAS % ("filter" + name)) for own, name in ((81, "Sort"), (82, "Addon"), (83, "Language"))]
    filters = ('<control type="grouplist" id="85"><left>36</left><top>148</top><width>532</width><height>72</height>'
               '<orientation>horizontal</orientation><itemgap>8</itemgap>%s</control>') % "".join(
        _filter(own, name, order) for own, name in ((81, "Sort"), (82, "Addon"), (83, "Language")))
    count = label(572, 178, 100, 32, "font10", MUTED, "$INFO[Window.Property(filterCount)]", "<align>right</align>")
    listing = ('<control type="list" id="80"><left>36</left><top>240</top><width>%d</width><height>%d</height>'
               '<orientation>vertical</orientation><scrolltime tween="quadratic">180</scrolltime><onup condition="%s">81</onup><onup>80</onup>'
               '<itemlayout width="%d" height="%d">%s</itemlayout><focusedlayout width="%d" height="%d">%s</focusedlayout></control>') % (
        INNER, 5 * ROW_HEIGHT, HAS % "filterSort", INNER, ROW_HEIGHT, _source_row(False), INNER, ROW_HEIGHT, _source_row(True))
    state = "<visible>String.IsEqual(Window.Property(panelState),%s)</visible>"
    waiting = "$ADDON[%s 32034]" % ADDON
    lines = label(48, 250, side.INNER, 50, "font13", MUTED, waiting, state % "loading")
    lines += ('<control type="textbox"><left>48</left><top>250</top><width>%d</width><height>200</height><font>font13</font><textcolor>%s</textcolor><label>%s</label>%s</control>') % (
        side.INNER, MUTED, words("sources_none"), state % "empty")
    lines += label(48, 1000, side.INNER, 36, "font12", MUTED, waiting, "<visible>%s + String.IsEqual(Window.Property(panelState),ready)</visible>" % (IS % "panelMore"))
    return '<control type="group"><left>%d</left><top>0</top><width>%d</width><height>1080</height><visible>%s</visible>%s%s%s%s%s%s%s</control>' % (
        side.LEFT, side.WIDTH, IS % "panel", side.ground(), label(48, 52, side.INNER, 54, "font36_title", TEXT, words("sources_heading")),
        label(48, 108, side.INNER, 32, "font12", ACCENT, "$INFO[Window.Property(panelFor)]"), filters, count, listing, lines)


def xml():
    listing = ('<control type="grouplist" id="50"><left>%d</left><top>0</top><width>%d</width><height>1080</height>'
               '<orientation>vertical</orientation><itemgap>10</itemgap><scrolltime tween="quadratic">180</scrolltime>'
               '<usecontrolcoords>true</usecontrolcoords><visible>String.IsEqual(Window.Property(state),ready)</visible>'
               '%s</control>') % (LEFT - MARGIN_X, WIDTH, _header() + _actions() + _will_play() + _series() + _people() + _videos() + _rows())
    return window(page_backdrop("$INFO[Container(60).ListItem.Art(card)]") + _backdrop_list() + listing + states() + _panel(), 21)
