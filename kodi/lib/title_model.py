"""Title data that does not need Kodi."""

from datetime import date

from . import model


def _dict(value):
    return value if isinstance(value, dict) else {}


def _number(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _pair(value):
    if isinstance(value, dict):
        value = (value.get("season"), value.get("episode"))
    if isinstance(value, (tuple, list)) and len(value) == 2 and _number(value[0]) and _number(value[1]):
        return value[0], value[1]
    return None


def _videos(meta):
    videos = _dict(meta).get("videos")
    return videos if isinstance(videos, list) else []


def facts(meta, extras=None):
    meta = _dict(meta)
    parts = []
    for value in (meta.get("releaseInfo") or meta.get("year"), meta.get("runtime")):
        if value not in (None, ""):
            parts.append(str(value))
    genres = meta.get("genres")
    if isinstance(genres, (list, tuple)):
        parts.extend(str(one) for one in [one for one in genres if one not in (None, "")][:3])
    rating = meta.get("imdbRating")
    if rating in (None, ""):
        rating = _dict(_dict(extras).get("ratings")).get("imdb")
    if rating not in (None, ""):
        parts.append("★ %s" % rating)
    return " · ".join(parts)


def seasons(meta):
    found = set()
    for video in _videos(meta):
        if isinstance(video, dict) and _number(video.get("season")):
            found.add(video["season"])
    return sorted(found, key=lambda season: (season == 0, season))


def episodes(meta, season):
    if not _number(season):
        return []
    found = {}
    for video in _videos(meta):
        if not isinstance(video, dict) or video.get("season") != season:
            continue
        episode = video.get("episode")
        if not _number(episode) or episode in found:
            continue
        name = video.get("name") or video.get("title") or ""
        released = video.get("released") or ""
        overview = video.get("overview") or ""
        thumbnail = video.get("thumbnail") or ""
        found[episode] = {
            "season": season,
            "episode": episode,
            "name": str(name),
            "released": str(released),
            "overview": str(overview),
            "thumbnail": str(thumbnail) if thumbnail else "",
        }
    return [found[number] for number in sorted(found)]


def is_watched(watched, season, episode):
    watched = _dict(watched)
    if watched.get("enabled") is False or not _number(season) or not _number(episode):
        return False
    entries = watched.get("episodes")
    if isinstance(entries, list):
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            if entry.get("season") == season and entry.get("episode") == episode:
                return entry.get("watched") is True
    floor = _dict(watched.get("floor"))
    floor_season, floor_episode = floor.get("season"), floor.get("episode")
    return (_number(floor_season) and _number(floor_episode)
            and (season == 0) == (floor_season == 0) and (season, episode) <= (floor_season, floor_episode))


def position_of(positions, key):
    if not isinstance(positions, list):
        return None
    return next((one for one in positions if isinstance(one, dict) and one.get("key") == key), None)


def play_card(kind, title_id, name, poster, position, season=None, episode=None, episode_name=""):
    if kind == "movie":
        raw = {"kind": "discovery", "type": "movie", "id": title_id, "name": name, "poster": poster}
    else:
        raw = {"kind": "episode", "metaId": title_id, "season": season, "episode": episode,
               "seriesName": name, "episodeName": episode_name, "poster": poster}
    made = model.card(raw)
    known = _dict(position)
    made["position"] = known.get("position") or 0
    made["duration"] = known.get("duration") or 0
    return made


def _episode(meta, season, episode):
    return next((one for one in episodes(meta, season) if one["episode"] == episode), None)


def _future(episode, today):
    released = episode.get("released") if isinstance(episode, dict) else ""
    try:
        return date.fromisoformat(str(released)[:10]) > date.fromisoformat(str(today)[:10])
    except (TypeError, ValueError):
        return False


def _position_target(position, series_id):
    if not isinstance(position, dict):
        return None
    key = position.get("key")
    prefix = "series:%s:" % series_id
    if not isinstance(key, str) or not key.startswith(prefix):
        return None
    tail = key[len(prefix):].split(":")
    if len(tail) != 2:
        return None
    try:
        season, episode = int(tail[0]), int(tail[1])
    except (TypeError, ValueError):
        return None
    return season, episode


def after(meta, season, episode, today=None):
    """The episode that follows, or None at the end or before its release. Specials lead nowhere."""
    today = date.today().isoformat() if today is None else today
    if season == 0:
        return None
    regular = [(number, one) for number in seasons(meta) if number != 0 for one in episodes(meta, number)]
    at = next((at for at, (number, one) in enumerate(regular) if (number, one["episode"]) == (season, episode)), None)
    if at is None or at + 1 >= len(regular) or _future(regular[at + 1][1], today):
        return None
    return regular[at + 1][0], regular[at + 1][1]["episode"]


def next_up(meta, watched, positions, series_id, wanted=None, today=None):
    today = date.today().isoformat() if today is None else today
    wanted = _pair(wanted)
    if wanted and _episode(meta, wanted[0], wanted[1]):
        return wanted

    if isinstance(positions, list):
        for position in positions:
            pair = _position_target(position, series_id)
            if not pair:
                continue
            episode = _episode(meta, pair[0], pair[1])
            if not episode or _future(episode, today):
                continue
            # The server also lists the episode after a finished one, at position 0.
            at, length = position.get("position") or 0, position.get("duration") or 0
            if not length or at / length < 0.94:
                return pair

    regular = [(season, one) for season in seasons(meta) if season != 0
               for one in episodes(meta, season)]
    # The pointer is the episode finished last.
    pointer = _pair(_dict(_dict(watched).get("pointer")))
    last = next((at for at, (season, one) in enumerate(regular) if (season, one["episode"]) == pointer), -1)
    if last >= 0:
        after = next(((season, one["episode"]) for season, one in regular[last + 1:] if not _future(one, today)), None)
        if after:
            return after
    last = -1
    for at, (season, episode) in enumerate(regular):
        if is_watched(watched, season, episode["episode"]):
            last = at
    if last >= 0:
        for season, episode in regular[last + 1:]:
            if not is_watched(watched, season, episode["episode"]) and not _future(episode, today):
                return season, episode["episode"]

    for season in seasons(meta):
        for episode in episodes(meta, season):
            if not _future(episode, today):
                return season, episode["episode"]
    return None


def _cards(raws, kind=None, with_watched=False):
    cards = []
    if not isinstance(raws, list):
        return cards
    for raw in raws:
        if not isinstance(raw, dict) or raw.get("id") in (None, ""):
            continue
        card = model.title_card(raw, kind)
        if not card:
            continue
        if with_watched:
            card["watched"] = bool(raw.get("watched"))
        cards.append(card)
    return cards


def related_rows(extras, film_series, related_title):
    rows = []
    series = _dict(_dict(film_series).get("series"))
    parts = series.get("parts")
    if isinstance(parts, list):
        cards = _cards([part for part in parts if isinstance(part, dict) and not part.get("current")],
                       "movie", with_watched=True)
        if cards:
            rows.append({"id": "film-series", "title": str(series.get("name") or ""),
                         "wide": False, "cards": cards})

    extras = _dict(extras)
    cards = _cards(extras.get("related"))
    if cards:
        rows.append({"id": "related", "title": str(related_title or ""),
                     "wide": extras.get("relatedShape") == "landscape", "cards": cards})

    entries = extras.get("rows")
    if isinstance(entries, list):
        for index, row in enumerate(entries):
            if not isinstance(row, dict):
                continue
            cards = _cards(row.get("items"))
            if not cards:
                continue
            rows.append({"id": str(row.get("kind") or "row%d" % index),
                         "title": str(row.get("name") or ""),
                         "wide": row.get("shape") == "landscape", "cards": cards})
    return rows[:8]
