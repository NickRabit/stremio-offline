"""The title window."""

from . import base
from .base import ACCENT, ADDON, LEFT, MUTED, PANEL, TEXT, WIDTH, backdrop, button, image, label, states, window

STILL = 186


def _about():
    return ('<control type="textbox"><left>%d</left><top>262</top><width>850</width><height>120</height>'
            '<font>font13</font><textcolor>%s</textcolor><label>$INFO[Window.Property(about)]</label></control>') % (LEFT, MUTED)


def _backdrop_list():
    layout = image(0, 0, 1, 1, "$INFO[ListItem.Art(card)]")
    return ('<control type="list" id="60"><left>-500</left><top>0</top><width>1</width><height>1</height>'
            '<visible>true</visible><itemlayout width="1" height="1">%s</itemlayout>'
            '<focusedlayout width="1" height="1">%s</focusedlayout></control>') % (layout, layout)


def _icon(own, name, _, more="", on=None):
    """A square button. `on` is the condition that shows its filled picture."""
    textures = "".join("<%s>icon-%s%s.png</%s>" % (tag, name, state, tag) for tag, state in (("texturefocus", "-focus"), ("texturenofocus", "")))
    if on:
        textures += "".join("<%s>icon-%s-on%s.png</%s>" % (tag, name, state, tag) for tag, state in (("alttexturefocus", "-focus"), ("alttexturenofocus", "")))
        textures += "<usealttexture>%s</usealttexture>" % on
    kind = "togglebutton" if on else "button"
    return '<control type="%s" id="%d"><width>76</width><height>76</height>%s<label></label>%s</control>' % (kind, own, textures, more)


def _caption(own, words):
    """What the focused icon does, written right of the icons."""
    return label(0, 0, 700, 76, "font13", MUTED, words, "<aligny>center</aligny><visible>Control.HasFocus(%d)</visible>" % own)


def _actions():
    icons = (
        (22, "restart", "$ADDON[%s 32042]" % ADDON, "<visible>String.IsEqual(Window.Property(resume),1)</visible>", None),
        (23, "sources", "$ADDON[%s 32043]" % ADDON, "", None),
        (24, "star", "$INFO[Window.Property(star)]", "<visible>!String.IsEmpty(Window.Property(star))</visible>", "String.IsEqual(Window.Property(starred),1)"),
        (25, "seen", "$INFO[Window.Property(mark)]", "<visible>!String.IsEmpty(Window.Property(mark))</visible>", "String.IsEqual(Window.Property(marked),1)"),
    )
    parts = [button(21, 0, 0, 320, 76, "$INFO[Window.Property(play)]")]
    parts += [_icon(*icon) for icon in icons] + [_caption(own, words) for own, _, words, _, _ in icons]
    return ('<control type="group"><height>100</height><control type="grouplist" id="20"><left>0</left><top>0</top><width>%d</width><height>76</height>'
            '<orientation>horizontal</orientation><itemgap>10</itemgap><onup>20</onup><ondown>70</ondown>%s</control></control>') % (
        WIDTH, "".join(parts))


def _season_layout(focused):
    words = "$INFO[ListItem.Label]"
    if not focused:
        return '<itemlayout width="220" height="48">%s</itemlayout>' % label(
            12, 0, 196, 44, "font13", MUTED, words, "<align>center</align><aligny>center</aligny>")
    here = "<visible>%sControl.HasFocus(70)</visible>"
    middle = "<align>center</align><aligny>center</aligny>"
    return ('<focusedlayout width="220" height="48">%s%s%s%s</focusedlayout>') % (
        image(0, 0, 220, 44, "white.png", here % "", ' colordiffuse="%s"' % ACCENT),
        image(0, 0, 220, 44, "white.png", here % "!", ' colordiffuse="%s"' % PANEL),
        label(12, 0, 196, 44, "font13", "FF180A05", words, middle + here % ""),
        label(12, 0, 196, 44, "font13", TEXT, words, middle + here % "!"))


def _series():
    seasons = ('<control type="list" id="70"><left>0</left><top>0</top><width>%d</width><height>48</height>'
               '<orientation>horizontal</orientation><onup>20</onup><ondown>71</ondown>'
               '<scrolltime tween="quadratic">180</scrolltime>%s%s</control>') % (
        WIDTH, _season_layout(False), _season_layout(True))
    episodes = ('<control type="list" id="71"><left>0</left><top>58</top><width>%d</width><height>246</height>'
                '<orientation>horizontal</orientation><onup>70</onup><ondown>100</ondown>'
                '<scrolltime tween="quadratic">180</scrolltime><preloaditems>3</preloaditems>'
                '<itemlayout width="352" height="246">%s</itemlayout>'
                '<focusedlayout width="352" height="246">%s</focusedlayout></control>') % (
        WIDTH, base.card(330, False, STILL), base.card(330, True, STILL).replace("$LIST", "71"))
    return ('<control type="group"><height>320</height>'
            '<visible>String.IsEqual(Window.Property(kind),series)</visible>%s%s</control>') % (seasons, episodes)


def _panel_layout(focused):
    first = label(16, 12, 480, 32, "font13", TEXT, "$INFO[ListItem.Label]")
    second = label(16, 52, 720, 30, "font12", MUTED, "$INFO[ListItem.Label2]")
    broken = label(500, 14, 240, 28, "font12", ACCENT, "$ADDON[%s 32050]" % ADDON,
                   "<align>right</align><visible>String.IsEqual(ListItem.Property(fits),breaks)</visible>")
    unknown = label(500, 14, 240, 28, "font12", MUTED, "$ADDON[%s 32051]" % ADDON,
                    "<align>right</align><visible>String.IsEqual(ListItem.Property(fits),unverified)</visible>")
    frame = (image(0, 0, 760, 106, "frame.png", attributes=' border="8" colordiffuse="%s"' % ACCENT) if focused else
             image(0, 0, 760, 106, "white.png", attributes=' colordiffuse="%s"' % PANEL))
    return frame + first + second + broken + unknown


def _panel():
    listing = ('<control type="list" id="80"><left>20</left><top>140</top><width>760</width><height>840</height>'
               '<orientation>vertical</orientation><itemgap>4</itemgap><scrolltime tween="quadratic">180</scrolltime>'
               '<itemlayout width="760" height="108">%s</itemlayout>'
               '<focusedlayout width="760" height="108">%s</focusedlayout></control>') % (
        _panel_layout(False), _panel_layout(True))
    loading = label(40, 480, 720, 50, "font13", MUTED, "$ADDON[%s 32034]" % ADDON,
                    "<align>center</align><visible>String.IsEqual(Window.Property(panelState),loading)</visible>")
    more = label(40, 1000, 720, 40, "font12", MUTED, "$ADDON[%s 32034]" % ADDON,
                 "<visible>String.IsEqual(Window.Property(panelMore),1) + String.IsEqual(Window.Property(panelState),ready)</visible>")
    empty = label(40, 480, 720, 50, "font13", MUTED, "$ADDON[%s 32052]" % ADDON,
                  "<align>center</align><visible>String.IsEqual(Window.Property(panelState),empty)</visible>")
    return ('<control type="group"><left>1120</left><top>0</top><width>800</width><height>1080</height>'
            '<visible>String.IsEqual(Window.Property(panel),1)</visible>'
            '%s%s%s%s%s%s%s%s</control>') % (
        image(0, 0, 800, 1080, "white.png", attributes=' colordiffuse="%s"' % PANEL),
        image(0, 0, 4, 1080, "white.png", attributes=' colordiffuse="%s"' % ACCENT),
        label(40, 38, 720, 50, "font45", TEXT, "$ADDON[%s 32043]" % ADDON),
        label(40, 94, 720, 34, "font12", ACCENT, "$INFO[Window.Property(panelFor)]"),
        listing, loading, more, empty)


def xml():
    top = base.backdrop() + image(
        960, 0, 960, 540, "$INFO[Container(60).ListItem.Art(card)]",
        "<aspectratio>scale</aspectratio><fadetime>200</fadetime>",
        ' background="true" colordiffuse="66FFFFFF" diffuse="shade.png"')
    top += label(LEFT, 96, 850, 72, "font45", TEXT, "$INFO[Window.Property(name)]")
    top += label(LEFT, 178, 850, 38, "font13", MUTED, "$INFO[Window.Property(facts)]")
    top += label(LEFT, 222, 850, 34, "font12", ACCENT, "$INFO[Window.Property(next)]",
                 "<visible>!String.IsEmpty(Window.Property(next))</visible>")
    top += _about()
    children = _actions() + _series()
    children += "".join(base.row(index, rows=8, up=71) for index in range(8))
    listing = ('<control type="grouplist" id="50"><left>%d</left><top>392</top><width>%d</width><height>688</height>'
               '<orientation>vertical</orientation><itemgap>0</itemgap><scrolltime tween="quadratic">180</scrolltime>'
               '<usecontrolcoords>true</usecontrolcoords><visible>String.IsEqual(Window.Property(state),ready)</visible>'
               '%s</control>') % (LEFT - 6, WIDTH, children)
    return window(top + _backdrop_list() + listing + states() + _panel(), 21)
