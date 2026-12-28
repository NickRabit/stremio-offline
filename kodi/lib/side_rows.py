"""How tall the side panel's rows and its note are; the page and its look share it."""

# The room for the rows and what one takes: without a line under it, with one, with two.
ROOM, ROWS = 900, (72, 108, 148)
# How far the rows go down for a code to scan.
SCAN = 500
# What fits on one line under a choice and on one line of the note above the list, and that line's height.
LINE_LETTERS, NOTE_LETTERS, NOTE_LINE, NOTE_LINES = 44, 52, 32, 6


# A title longer than this is drawn smaller, on two lines.
TITLE_LETTERS = 26
# Kodi breaks lines only at spaces, and a file's name often has none.
WORD_LETTERS = 36


def title_words(title):
    """The title with every word short enough for its line."""
    return " ".join(one if len(one) <= WORD_LETTERS else one[:WORD_LETTERS - 1] + "\u2026" for one in title.split(" "))


def note_lines(note):
    """How many lines the note takes, a little more rather than less."""
    return min(NOTE_LINES, sum(-(-len(one) // NOTE_LETTERS) or 1 for one in note.split("\n"))) if note else 0
