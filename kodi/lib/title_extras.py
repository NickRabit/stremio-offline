"""The lines, scores, people and videos around a title, as the TV app words them."""

from datetime import date

BADGES = ("age", "imdb", "tmdb", "fresh", "rotten", "mc-good", "mc-mixed", "mc-bad", "letterboxd")
ORDER = ("creator", "director", "cast", "writer", "novel")
VIDEO_KINDS = {"trailer": "trailer", "teaser": "teaser", "clip": "clip", "featurette": "featurette", "behindTheScenes": "behind_the_scenes"}


def _dict(value):
    return value if isinstance(value, dict) else {}


def _number(value):
    try:
        return float(str(value).replace(",", "."))
    except ValueError:
        return None


def score(value, comma=False):
    number = _number(value)
    if number is None:
        return str(value)
    said = "%.1f" % number
    return said.replace(".", ",") if comma else said


def votes(value, comma=False):
    return "{:,}".format(int(value)).replace(",", "\u00a0" if comma else ",")


def pills(extras, fallback=None, comma=False):
    """The age rating and every score out of ten: {badge: words}. The badges are drawn in `skin/title.py`."""
    extras = _dict(extras)
    ratings, out = _dict(extras.get("ratings")), {}
    if str(extras.get("ageRating") or "").strip():
        out["age"] = str(extras["ageRating"]).strip()
    imdb = str(ratings.get("imdb") or fallback or "").strip()
    if imdb:
        out["imdb"] = score(imdb, comma)
    if ratings.get("tmdb") is not None:
        count = ratings.get("tmdbVotes")
        out["tmdb"] = score(ratings["tmdb"], comma) + (" · " + votes(count, comma) if count else "")
    if ratings.get("rottenTomatoes") is not None:
        value = ratings["rottenTomatoes"]
        out["rotten" if value < 60 else "fresh"] = score(value / 10, comma)
    if ratings.get("metacritic") is not None:
        value = ratings["metacritic"]
        out["mc-good" if value >= 61 else "mc-mixed" if value >= 40 else "mc-bad"] = score(value / 10, comma)
    if ratings.get("letterboxd") is not None:
        out["letterboxd"] = score(ratings["letterboxd"] * 2, comma)
    return out


def original(extras, name, language, tv, language_name):
    """`language` is the interface's code; `language_name` turns a code into words."""
    extras = _dict(extras)
    title = str(extras.get("originalTitle") or "").strip()
    spoken = str(extras.get("originalLanguage") or "").strip()
    named = language_name(spoken) if spoken and spoken.lower().split("-")[0] != str(language or "").lower().split("-")[0] else ""
    if title and title.casefold() != str(name or "").strip().casefold():
        return tv("detail_original_title") % title + (" · " + named if named else "")
    return tv("detail_original_language") % named if named else ""


def announced(extras, tv, say_date, today=None):
    """The next episode with its date, while it is still to come."""
    coming = _dict(_dict(extras).get("nextEpisode"))
    try:
        day = date.fromisoformat(str(coming.get("released"))[:10])
    except ValueError:
        return ""
    if day <= (today or date.today()):
        return ""
    season, episode = coming.get("season"), coming.get("episode")
    code = "S%02dE%02d" % (season, episode) if isinstance(season, int) and isinstance(episode, int) else ""
    return tv("detail_next_episode") % (" · ".join(part for part in (code, str(coming.get("name") or "").strip()) if part), say_date(day))


def people(extras, tv):
    """Who made it, then the cast, then the writers. A crew member carries the role instead of a character."""
    listed = [one for one in _dict(extras).get("people") or [] if isinstance(one, dict) and str(one.get("name") or "").strip()]
    out = []
    for role in ORDER:
        for one in listed:
            if str(one.get("role") or "").lower() == role:
                name = str(one["name"]).strip()
                words = name.split()
                out.append({"id": one.get("id"), "name": name, "photo": one.get("photo") or "",
                            "initials": (words[0][:1] + (words[-1][:1] if len(words) > 1 else "")).upper(),
                            "under": str(one.get("character") or "") if role == "cast" else tv("detail_role_" + role)})
    return out


def videos(extras, tv):
    out = []
    for one in _dict(extras).get("videos") or []:
        if isinstance(one, dict) and str(one.get("key") or "").strip():
            kind = VIDEO_KINDS.get(str(one.get("kind") or ""))
            said = tv("detail_video_" + kind) if kind else str(one.get("kind") or "")
            out.append({"key": str(one["key"]).strip(), "name": str(one.get("name") or "").strip() or said, "under": said, "thumbnail": one.get("thumbnail") or ""})
    return out
