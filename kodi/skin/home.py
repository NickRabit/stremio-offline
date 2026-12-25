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
    strip = ('<control type="group"><animation effect="slide" start="0,0" end="360,0" time="150" condition="ControlGroup(40).HasFocus">Conditional</animation>'
             '<left>-360</left>%s<control type="grouplist" id="40"><left>20</left><top>400</top><width>320</width><height>300</height><orientation>vertical</orientation><itemgap>12</itemgap><onright>50</onright><onup>40</onup><ondown>40</ondown>%s</control></control>') % (
        image(0, 0, 360, 1080, "white.png", attributes=' colordiffuse="F21D2430"'),
        "".join(button(own, 0, 0, 320, 80, "$ADDON[%s %d]" % (ADDON, words)) for own, words in ((41, 32036), (42, 32037), (43, 32038))))
    return window(backdrop() + head + rows + states() + strip, 100)
