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


def clock(seconds):
    minutes, seconds = divmod(int(seconds), 60)
    hours, minutes = divmod(minutes, 60)
    return "%d:%02d:%02d" % (hours, minutes, seconds) if hours else "%d:%02d" % (minutes, seconds)


def match_season_ratings(candidates, answer):
    """TMDB ratings confirmed against the episode list, using the TV app's pairing rules."""
    answer = _dict(answer)
    rated_rows = [one for one in _list(answer.get("episodes")) if isinstance(one, dict)]
    rated = {one.get("episode"): one for one in rated_rows}
    air_dates = {
        one.get("episode"): _calendar_date(one.get("airDate"))
        for one in _list(answer.get("seasonAirDates"))
        if isinstance(one, dict) and _number(one.get("episode"))
    }
    listed_numbers = [one for one in _list(answer.get("episodeNumbers")) if _number(one)]
    candidates = [one for one in candidates or [] if isinstance(one, dict)]
    dated = [(one, _calendar_date(one.get("released"))) for one in candidates]
    candidate_numbers = [one.get("episode") for one in candidates]
    candidate_set, answer_set = set(candidate_numbers), set(listed_numbers)
    whole_shaped = (
        len(candidate_set) == len(candidates)
        and len(answer_set) == len(listed_numbers)
        and candidate_set == answer_set
        and all(
            day is None or one.get("episode") not in air_dates
            or air_dates[one.get("episode")] is not None and _within_days(day, air_dates[one.get("episode")])
            for one, day in dated
        )
    )
    matched = [(one, rated[one.get("episode")], day) for one, day in dated if one.get("episode") in rated]
    confirmed, failed = {}, 0
    for candidate, row, day in matched:
        tmdb_id = candidate.get("tmdbEpisodeId")
        if tmdb_id is not None:
            if tmdb_id == row.get("tmdbEpisodeId"):
                confirmed[candidate["key"]] = _rating(row)
            else:
                failed += 1
            continue
        if whole_shaped:
            confirmed[candidate["key"]] = _rating(row)
            continue
        row_day = _calendar_date(row.get("airDate"))
        if day is not None and row_day is not None and not _within_days(day, row_day):
            failed += 1
            continue
        if day is None or row_day is None:
            failed += 1
            continue
        another_candidate = any(
            other is not candidate and other_day is not None and _within_days(other_day, row_day)
            for other, other_day in dated
        )
        another_air_date = any(
            one.get("episode") != candidate.get("episode") and other_day is not None and _within_days(other_day, day)
            for one, other_day in ((one, _calendar_date(one.get("airDate"))) for one in _list(answer.get("seasonAirDates")) if isinstance(one, dict))
        )
        if another_candidate or another_air_date:
            failed += 1
            continue
        confirmed[candidate["key"]] = _rating(row)
    return {} if failed * 2 > len(matched) else confirmed


def _rating(row):
    return {"rating": row.get("rating"), "votes": row.get("votes")}


def _list(value):
    return value if isinstance(value, list) else []


def _calendar_date(value):
    text = str(value or "")[:10]
    if len(text) != 10 or text[4] != "-" or text[7] != "-" or not (text[:4] + text[5:7] + text[8:]).isdigit():
        return None
    try:
        return date.fromisoformat(text)
    except ValueError:
        return None


def _within_days(left, right):
    return abs((left - right).days) <= 2


def season_posters(extras):
    posters = {}
    for one in _list(_dict(extras).get("seasons")):
        if not isinstance(one, dict) or not _number(one.get("season")):
            continue
        poster = one.get("poster")
        if isinstance(poster, str) and poster.strip():
            posters[one["season"]] = poster
    return posters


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


def next_in(meta, watched, season):
    """The first episode of `season` nobody has watched, or its first one."""
    found = [(season, one["episode"]) for one in episodes(meta, season)]
    return next((one for one in found if not is_watched(watched, *one)), found[0] if found else None)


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


def _row_more(value):
    if not isinstance(value, dict) or value.get("type") not in ("movie", "series"):
        return None
    addon, catalog = str(value.get("addon") or ""), str(value.get("catalog") or "")
    extra = value.get("extra")
    if not addon or not catalog or not isinstance(extra, dict):
        return None
    cleaned = {str(name): one for name, one in extra.items() if isinstance(one, str)}
    return {"addon": addon, "type": value["type"], "catalog": catalog, "extra": cleaned}


def _wide_cards(cards, wide):
    if wide:
        for card in cards:
            card["wide"] = card.get("wide") or card.get("poster")
    return cards


def addon_row_heading(row, tv):
    kind, name = str(_dict(row).get("kind") or ""), str(_dict(row).get("name") or "")
    return tv("detail_row_" + kind) % name if kind in ("studio", "cast", "collection") else name


def row_titles(raws, fallback_type, exclude=None, seen=None):
    """Cards from one addon catalogue page, without repeats or the title page that asked."""
    cards, keys = [], []
    known = set(seen or ())
    excluded = tuple(exclude) if exclude else None
    for raw in raws if isinstance(raws, list) else []:
        if not isinstance(raw, dict):
            continue
        card = model.title_card(raw, fallback_type)
        if not card or not card.get("open"):
            continue
        opened = card["open"]
        key = "%s:%s" % (opened["type"], opened["id"])
        if key in known or excluded and (opened["type"], str(opened["id"])) == excluded:
            continue
        known.add(key)
        cards.append(card)
        keys.append(key)
    return cards, keys


def shared_shape(raws):
    """The common non-poster shape of an addon page, as on the TV."""
    shapes = [one.get("posterShape") for one in raws or [] if isinstance(one, dict)]
    first = shapes[0] if shapes else None
    return first if first in ("landscape", "square") and all(one == first for one in shapes) else ""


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
        more = _row_more(extras.get("relatedMore"))
        wide = extras.get("relatedShape") == "landscape"
        rows.append({"id": "related", "title": str(related_title or ""),
                     "wide": wide, "shape": str(extras.get("relatedShape") or ""),
                     "more": more, "cards": _wide_cards(cards[:10] if more else cards, wide)})

    entries = extras.get("rows")
    if isinstance(entries, list):
        added = 0
        for index, row in enumerate(entries):
            if not isinstance(row, dict):
                continue
            kind = str(row.get("kind") or "")
            if kind not in ("studio", "cast", "collection"):
                continue
            more = _row_more(row.get("more"))
            cards = _cards(row.get("items"))
            if not cards and not more:
                continue
            wide = row.get("shape") == "landscape"
            own = kind if not any(one.get("id") == kind for one in rows) else "%s-%d" % (kind, index)
            rows.append({"id": own, "kind": kind, "title": str(row.get("name") or index),
                         "name": str(row.get("name") or ""), "wide": wide,
                         "shape": str(row.get("shape") or ""), "more": more,
                         "cards": _wide_cards(cards[:10] if more else cards, wide)})
            added += 1
            if added == 3:
                break
    return rows[:8]
