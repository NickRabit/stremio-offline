"""The line under a title, worded as on the TV: year, genres, length and rating."""

import re

GENRES = {
    "film noir": "genre_film_noir", "film-noir": "genre_film_noir", "reality-tv": "genre_reality",
    "sci-fi": "genre_scifi", "science fiction": "genre_scifi", "sci-fi & fantasy": "genre_scifi_fantasy",
    "action & adventure": "genre_action_adventure", "talk-show": "genre_talk", "game-show": "genre_game_show",
    "tv movie": "genre_tv_movie", "war & politics": "genre_war_politics",
}
GENRES.update((name, "genre_" + name) for name in (
    "action", "adventure", "animation", "biography", "comedy", "crime", "documentary", "drama", "family", "fantasy", "history",
    "horror", "music", "musical", "mystery", "news", "reality", "romance", "kids", "soap", "talk", "sport", "thriller", "war", "western"))

_ISO = re.compile(r"^PT(?:(\d+)H)?(?:(\d+)M)?$", re.I)
_HOURS = re.compile(r"^(\d+)\s*h(?:ours?|rs?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?$", re.I)
_MINUTES = re.compile(r"^(\d+)(?:\s*m(?:in(?:utes?)?)?)?$", re.I)


def genre(name, words):
    key = GENRES.get(str(name).strip().lower())
    return words(key) if key else str(name)


def runtime(raw):
    """"2 h 16 min" from any way an addon writes it; a short text that cannot be read stays as it came."""
    text = str(raw if raw is not None else "").strip()
    for pattern in (_ISO, _HOURS):
        found = pattern.match(text)
        if found and any(found.groups()):
            minutes = int(found.group(1) or 0) * 60 + int(found.group(2) or 0)
            break
    else:
        found = _MINUTES.match(text)
        minutes = int(found.group(1)) if found else 0
    if minutes:
        hours, rest = divmod(minutes, 60)
        return " ".join(part for part in ("%d h" % hours if hours else "", "%d min" % rest if rest else "") if part)
    return text if len(text) <= 24 and not text.isdigit() else ""


def name_size(name):
    """Which of the three big fonts a title fits in: "1" the largest."""
    return "1" if len(name) <= 28 else "2" if len(name) <= 44 else "3"


def year(meta):
    return str(meta.get("releaseInfo") or meta.get("year") or "")[:4]


def rating(value):
    text = str(value if value is not None else "").strip()
    return "★ " + text if re.match(r"^\d+(\.\d+)?$", text) else ""


def facts(meta, words, code="", year_known="", score=None):
    """`code` is the episode a card stands for, `year_known` its own year, `score` a rating from elsewhere."""
    meta = meta if isinstance(meta, dict) else {}
    genres = meta.get("genres") if isinstance(meta.get("genres"), (list, tuple)) else []
    return " · ".join(part for part in [year(meta) or str(year_known or ""), code]
                      + [genre(one, words) for one in genres if one][:3]
                      + [runtime(meta.get("runtime")), rating(meta.get("imdbRating")) or rating(score)] if part)
