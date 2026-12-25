"""Home: a panel for the focused card and the rows under it."""

from lib import model

from .base import ACCENT, ADDON, LEFT, MUTED, TEXT, WIDTH, backdrop, button, image, label, row, states, window


def xml():
    head = ""
    for index in range(model.MAX_ROWS):
        item = "Container(%d).ListItem" % (100 + index)
        head += '<control type="group"><visible>Control.HasFocus(%d)</visible>%s%s%s%s</control>' % (
            100 + index,
            image(960, 0, 960, 540, "$INFO[%s.Art(card)]" % item, "<aspectratio>scale</aspectratio><fadetime>200</fadetime><visible>!String.IsEmpty(Window.Property(row%d.wide))</visible>" % index, ' background="true" colordiffuse="66FFFFFF" diffuse="shade.png"'),
            label(LEFT, 60, 1000, 40, "font12", ACCENT, "$INFO[%s.Property(row)]" % item),
            label(LEFT, 104, 1400, 80, "font45", TEXT, "$INFO[%s.Label]" % item),
            label(LEFT, 196, 1400, 40, "font13", MUTED, "$INFO[%s.Label2]" % item))
    rows = '<control type="grouplist" id="50"><left>%d</left><top>270</top><width>%d</width><height>810</height><orientation>vertical</orientation><itemgap>0</itemgap><scrolltime tween="quadratic">180</scrolltime><usecontrolcoords>true</usecontrolcoords>%s</control>' % (
        LEFT - 6, WIDTH, "".join(row(index, left=40) for index in range(model.MAX_ROWS)))
    buttons = ((41, 32036, "search"), (42, 32037, "grid"), (44, 32075, "folder"), (43, 32038, "menu"))
    strip = ('<control type="group"><animation effect="slide" start="0,0" end="360,0" time="150" condition="ControlGroup(40).HasFocus">Conditional</animation>'
             '<left>-360</left>%s<control type="grouplist" id="40"><left>0</left><top>400</top><width>360</width><height>400</height><orientation>vertical</orientation><itemgap>12</itemgap><onright>50</onright><onup>40</onup><ondown>40</ondown>%s</control></control>') % (
        image(0, 0, 360, 1080, "white.png", attributes=' colordiffuse="FF1D2430"'),
        "".join(button(own, 0, 0, 360, 80, "$ADDON[%s %d]" % (ADDON, words), "<textoffsetx>96</textoffsetx>").replace("<align>center</align>", "<align>left</align>")
                for own, words, _ in buttons))
    # The icons stay in place, so the way to the strip is visible while it is closed.
    for at, (own, _, icon) in enumerate(buttons):
        for color, here in ((MUTED, "!"), ("FF180A05", "")):
            strip += image(28, 418 + at * 92, 44, 44, "icon-%s.png" % icon, "<visible>%sControl.HasFocus(%d)</visible>" % (here, own), ' colordiffuse="%s"' % color)
    return window(backdrop() + head + rows + states() + strip, 100)
