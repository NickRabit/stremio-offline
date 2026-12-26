"""Which catalogues are offered, and how a grid of titles grows. No Kodi imports."""

from .model import title_card

COLUMNS = 7
# The first of the buttons All, Films and Series above a grid.
FILTER = 31
FILTER_BUTTONS = (31, 32, 33)
# The lit twin of a button has this much higher id.
LIT = 300


def _extra(raw):
    if not isinstance(raw, dict):
        return None
    name = raw.get("name")
    return name if isinstance(name, str) and name else None


def offered(raws):
    """Movie and series catalogues with no required extra other than genre.

    A required genre opens on its first option. `pages` is set when the catalogue can be asked
    for a later page (`skip`).
    """
    found = []
    for raw in raws or []:
        if not isinstance(raw, dict) or raw.get("type") not in ("movie", "series"):
            continue
        extras = raw.get("extra") if isinstance(raw.get("extra"), list) else []
        genres, required, pages, blocked = [], False, False, False
        for extra in extras:
            name = _extra(extra)
            if name == "genre" and isinstance(extra, dict):
                options = extra.get("options") if isinstance(extra.get("options"), list) else []
                genres = [option for option in options if isinstance(option, str) and option]
                required = bool(extra.get("isRequired"))
            elif name == "skip":
                pages = True
            if name != "genre" and isinstance(extra, dict) and extra.get("isRequired"):
                blocked = True
                break
        if blocked:
            continue
        name = raw.get("name") if isinstance(raw.get("name"), str) and raw.get("name") else (raw.get("id") or "")
        addon = raw.get("addonName") if isinstance(raw.get("addonName"), str) else ""
        found.append({
            "addonKey": raw.get("addonKey") or "",
            "addonName": addon,
            "type": raw.get("type"),
            "id": raw.get("id") or "",
            "name": name,
            "label": "%s · %s" % (addon, name),
            "genres": genres,
            "genreRequired": required,
            "genre": genres[0] if required and genres else None,
            "pages": pages,
        })
    return found


def genre_menu(catalogue):
    """The genre dialog's values. None is All genres, and it is left out when a genre is required."""
    genres = list(catalogue.get("genres") or [])
    if catalogue.get("genreRequired"):
        return genres
    return [None] + genres


def opening_genre(catalogue, chosen, genre):
    """The genre a load uses. The first option stands in until the person chooses."""
    if chosen:
        return genre
    if genre:
        return genre
    if catalogue.get("genreRequired") and catalogue.get("genres"):
        return catalogue["genres"][0]
    return None


def title_key(raw, kind=None):
    if not isinstance(raw, dict) or not raw.get("id"):
        return None
    title_type = raw.get("type") or kind
    if title_type not in ("movie", "series"):
        return None
    return "%s:%s" % (title_type, raw.get("id"))


def near_end(index, count, columns=COLUMNS):
    """The focused card is on one of the last three rows."""
    if isinstance(index, bool) or isinstance(count, bool):
        return False
    if not isinstance(index, int) or not isinstance(count, int) or count <= 0 or index < 0:
        return False
    return index >= count - 3 * columns


def merge_page(seen, raws, kind):
    """Cards for titles not shown yet. An empty answer, or one with no new title, is the last page.

    `seen` is not changed. `count` is how many raw items arrived, which is what the next `skip` adds.
    """
    if not isinstance(raws, list) or not raws:
        return [], [], 0 if not isinstance(raws, list) else len(raws), True
    known = set(seen)
    cards, keys = [], []
    for raw in raws:
        key = title_key(raw, kind)
        if not key or key in known:
            continue
        made = title_card(raw, kind)
        if not made:
            continue
        known.add(key)
        cards.append(made)
        keys.append(key)
    return cards, keys, len(raws), not keys


