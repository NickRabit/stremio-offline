"""The phone code beside the name-and-password way in."""

from .base import ACCENT, ADDON, MUTED, TEXT, backdrop, button, image, label, window, words
from .tv import COLORS

SIGN_IN = 20
RED = COLORS["Red"]


def _textbox(left, top, width, height, font, color, text, more=""):
    return label(left, top, width, height, font, color, text, more).replace(
        'type="label"', 'type="textbox"').replace("<wrapmultiline>true</wrapmultiline>", "")


def xml():
    parts = backdrop()
    parts += image(160, 104, 64, 64, "special://home/addons/%s/resources/media/icon.png" % ADDON)
    parts += label(160, 178, 900, 36, "font12", ACCENT,
                   "[UPPERCASE]%s[/UPPERCASE]" % words("auth_brand_eyebrow"))
    parts += label(160, 216, 920, 84, "font45_title", TEXT, "$INFO[Window.Property(title)]")
    parts += label(160, 320, 240, 36, "font10", MUTED, words("tv_server_address"))
    parts += label(410, 316, 670, 44, "font13", TEXT, "$INFO[Window.Property(server)]")
    parts += label(160, 380, 900, 108, "font60", ACCENT, "$INFO[Window.Property(code)]")
    parts += _textbox(160, 506, 900, 112, "font13", MUTED, words("pair_instructions"))
    parts += label(160, 630, 900, 36, "font10", MUTED, "$INFO[Window.Property(expires)]")
    parts += _textbox(160, 676, 900, 70, "font10", MUTED, "$INFO[Window.Property(hint)]",
                      "<visible>!String.IsEmpty(Window.Property(hint))</visible>")
    parts += label(160, 752, 900, 44, "font10", MUTED, "$INFO[Window.Property(status)]",
                   "<visible>!String.IsEmpty(Window.Property(status))</visible>")
    parts += _textbox(160, 752, 900, 96, "font10", RED, "$INFO[Window.Property(error)]",
                      "<visible>!String.IsEmpty(Window.Property(error))</visible>")
    parts += image(1180, 240, 500, 500, "$INFO[Window.Property(qr)]", "<aspectratio>keep</aspectratio>")
    parts += button(SIGN_IN, 160, 880, 420, 78, words("auth_sign_in"))
    return window(parts, SIGN_IN)
