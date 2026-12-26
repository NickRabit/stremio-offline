"""Turning library browse answers into grid cards. No Kodi imports."""

import math
import re

VIDEO = re.compile(r"\.(?:mkv|mp4|avi|m4v|mov|webm|ts|m2ts|wmv|flv|mpg|mpeg)$", re.I)


def _amount(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        return 0
    if isinstance(value, float) and not math.isfinite(value):
        return 0
    return value


def _integer(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _text(value):
    return value if isinstance(value, str) else ""


def _id(value):
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, str):
        value = value.strip()
        return value or None
    if isinstance(value, int):
        return str(value)
    return None


def _kind(value):
    return value if value in ("movie", "series") else None


def bound_kind(raw):
    if not isinstance(raw, dict):
        return None
    return _kind(raw.get("titleType")) or _kind(raw.get("type"))


def given_title(raw):
    if not isinstance(raw, dict) or raw.get("match") not in (None, "matched"):
        return None
    kind = bound_kind(raw)
    title_id = _id(raw.get("titleId")) or _id(raw.get("id"))
    return {"type": kind, "id": title_id} if kind and title_id else None


def _binding(raw, title):
    if raw.get("match") not in (None, "matched"):
        return None
    from_title = given_title(title) if isinstance(title, dict) else None
    return from_title or given_title(raw)


def _name(raw, bound, title):
    display = _text(title.get("name")) if isinstance(title, dict) else ""
    if not display and (bound or raw.get("match") == "matched"):
        display = _text(raw.get("catalogName"))
    if display:
        return display
    value = _text(raw.get("label")) or _text(raw.get("name"))
    return VIDEO.sub("", value)


def _year(value):
    if isinstance(value, bool) or value is None:
        return ""
    if isinstance(value, (str, int)):
        return str(value)
    return ""


def _poster(raw, group):
    if group:
        posters = raw.get("posters")
        if isinstance(posters, (list, tuple)):
            return next((one for one in posters if isinstance(one, str) and one), None)
        return None
    mosaic = raw.get("mosaic")
    if isinstance(mosaic, str) and mosaic:
        return mosaic
    poster = raw.get("poster")
    return poster if isinstance(poster, str) and poster else None


def _progress(raw):
    progress = raw.get("progress")
    progress = progress if isinstance(progress, dict) else {}
    position, duration = _amount(progress.get("position")), _amount(progress.get("duration"))
    percent = max(0, min(100, int(100 * position / duration))) if duration else 0
    return position, duration, percent, bool(duration and position / duration >= 0.94)


def card(raw, group_words="%d", title=None, nested=False):
    if not isinstance(raw, dict) or raw.get("kind") not in ("folder", "file", "series"):
        return None
    path = raw.get("path")
    if not isinstance(path, str) or not path:
        return None
    kind = raw["kind"]
    position, duration, percent, watched = _progress(raw)
    bound = None
    group = None
    page = None
    origin = None
    under = ""
    if kind == "series":
        series_id = raw.get("seriesId")
        if isinstance(series_id, bool) or not isinstance(series_id, (int, str)) or not series_id:
            return None
        group = series_id
        page = ("local", path)
        count = raw.get("filmCount")
        count = count if _integer(count) else 0
        try:
            under = str(group_words) % count
        except (TypeError, ValueError):
            under = str(count)
    else:
        bound = _binding(raw, title)
        season, episode = raw.get("season"), raw.get("episode")
        if _integer(season) and _integer(episode):
            under = "S%02dE%02d" % (season, episode)
        else:
            under = _year(raw.get("year"))
        if kind == "folder":
            if bound and not nested:
                bound = {"type": bound["type"], "id": bound["id"]}
            else:
                bound = None
                page = ("local", path)
        elif bound and bound["type"] == "movie":
            origin = {"path": path}
        else:  # An episode, or a file no catalogue knows; its page finds out which.
            bound = None
            page = ("file", path)
    poster = _poster(raw, kind == "series")
    made = {
        "name": _name(raw, bound, title),
        "under": under,
        "poster": poster,
        "wide": poster,
        "position": position,
        "duration": duration,
        "percent": percent,
        "watched": watched,
        "open": bound,
        "page": page,
        "target": None,
        "origin": origin,
        "progressKey": None,
        "series": None,
        "addonKey": None,
        "stableKey": None,
    }
    if group is not None:
        made["group"] = group
    return made


def cards(raws, group_words="%d"):
    if not isinstance(raws, list):
        return []
    return [made for raw in raws for made in [card(raw, group_words)] if made]
