"""The browse window."""

from .base import backdrop, states, window


def xml():
    return window(backdrop() + states(), 9)
