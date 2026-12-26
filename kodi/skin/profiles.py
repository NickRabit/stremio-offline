"""The screen behind the startup profile chooser."""

from .base import MUTED, TEXT, backdrop, label, window, words


def xml():
    controls = backdrop()
    controls += label(140, 390, 900, 80, "font45_title", TEXT, words("profiles_who_is_watching"))
    controls += label(140, 478, 820, 90, "font13", MUTED,
                      words("profiles_empty"), "<wrapmultiline>true</wrapmultiline>")
    controls += '<control type="button" id="1"><left>-50</left><top>-50</top><width>1</width><height>1</height><label></label></control>'
    return window(controls, 1)
