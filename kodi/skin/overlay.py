"""The player's skip button, next episode card and still-watching question."""

from .base import ACCENT, ACCENT2, MUTED, PANEL, TEXT, image, label, words, tint

MODE = "String.IsEqual(Window.Property(overlay.mode),%s)"


def _shown(mode):
    return MODE % mode


def _button(left, top, width, height, value, focused, font="font12"):
    background = image(left, top, width, height, "round.png", attributes=tint(ACCENT if focused else PANEL, 16))
    return background + label(left, top, width, height, font, TEXT, value, "<align>center</align><aligny>center</aligny>")


def xml():
    dim = image(0, 0, 1920, 1080, "white.png",
                "<visible>%s | %s</visible>" % (_shown("next"), _shown("still")), tint("59000000"))

    skip = ('<control type="group"><visible>%s</visible>%s%s</control>' % (
        _shown("skip"),
        image(1392, 896, 432, 88, "round.png", attributes=tint("C70B0E13", 16)),
        label(1392, 896, 432, 88, "font12", TEXT, "$INFO[Window.Property(skip)]",
              "<align>center</align><aligny>center</aligny>")))

    next_card = ('<control type="group"><visible>%s</visible>%s'
                 '%s%s%s%s%s</control>') % (
        _shown("next"),
        image(1104, 700, 720, 284, "round.png", attributes=tint(PANEL, 28)),
        image(1104, 700, 720, 284, "round-focus.png", attributes=tint(ACCENT2, 28)),
        label(1148, 736, 632, 32, "font10", ACCENT, words("player_up_next"), "<aligny>center</aligny>"),
        label(1148, 780, 632, 80, "font20_title", TEXT, "$INFO[Window.Property(next)]",
              "<aligny>center</aligny><wrapmultiline>true</wrapmultiline>"),
        label(1148, 866, 632, 32, "font10", MUTED, "$INFO[Window.Property(countdown)]",
              "<aligny>center</aligny><visible>!String.IsEmpty(Window.Property(countdown))</visible>"),
        label(1148, 914, 632, 36, "font12", TEXT, words("player_play_now"), "<aligny>center</aligny>"))

    continue_focus = "String.IsEqual(Window.Property(stillFocus),continue)"
    stop_focus = "String.IsEqual(Window.Property(stillFocus),stop)"
    buttons = (_button(644, 664, 284, 68, words("player_still_watching_continue"), False)
               + _button(956, 664, 284, 68, words("player_still_watching_stop"), False))
    buttons += '<control type="group"><visible>%s</visible>%s</control>' % (
        continue_focus, _button(644, 664, 284, 68, words("player_still_watching_continue"), True))
    buttons += '<control type="group"><visible>%s</visible>%s</control>' % (
        stop_focus, _button(956, 664, 284, 68, words("player_still_watching_stop"), True))
    still = ('<control type="group"><visible>%s</visible>%s%s%s%s%s%s</control>') % (
        _shown("still"),
        image(600, 320, 720, 440, "round.png", attributes=tint(PANEL, 28)),
        image(600, 320, 720, 440, "round-focus.png", attributes=tint(ACCENT2, 28)),
        label(644, 360, 632, 64, "font20_title", TEXT, words("player_still_watching_title")),
        label(644, 430, 632, 84, "font12", MUTED, words("player_still_watching_body"),
              "<wrapmultiline>true</wrapmultiline>"),
        label(644, 520, 632, 36, "font10", ACCENT, "$INFO[Window.Property(still.next)]"),
        buttons)

    return ('<?xml version="1.0" encoding="UTF-8"?>\n<window type="dialog">'
            '<defaultcontrol always="false">1</defaultcontrol><controls>'
            '%s<control type="button" id="1"><left>-50</left><top>-50</top><width>1</width><height>1</height>'
            '<label></label></control>%s%s%s</controls></window>\n') % (dim, skip, next_card, still)
