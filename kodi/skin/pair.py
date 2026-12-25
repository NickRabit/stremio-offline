"""The code to confirm on the phone."""

from .base import ACCENT, ADDON, MUTED, TEXT, backdrop, image, label, window


def xml():
    parts = backdrop()
    parts += label(160, 330, 900, 80, "font45", TEXT, "$ADDON[%s 32007]" % ADDON)
    parts += label(160, 440, 900, 100, "font60", ACCENT, "$INFO[Window.Property(code)]")
    parts += label(160, 580, 860, 140, "font13", MUTED, "$ADDON[%s 32008]" % ADDON, "<wrapmultiline>true</wrapmultiline>").replace(
        'type="label"', 'type="textbox"').replace("<wrapmultiline>true</wrapmultiline>", "")
    parts += image(1180, 290, 500, 500, "$INFO[Window.Property(qr)]", "<aspectratio>keep</aspectratio>")
    parts += '<control type="button" id="1"><left>-50</left><top>-50</top><width>1</width><height>1</height><label></label></control>'
    return window(parts, 1)
