"""Turns Jellyfin, Emby and Plex answers into cards, title meta and positions. No Kodi imports."""

KINDS = ("movie", "series", "season", "episode", "folder")
_DONE = 0.94


def _text(value):
    return str(value) if value not in (None, "") else ""


def _whole(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _year(item):
    year = item.get("year") if isinstance(item, dict) else None
    if _whole(year):
        return str(year)
    if isinstance(year, str) and year.strip():
        return year.strip()
    return ""


def _seconds(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    return value


def under(item):
    """The line under a card: an episode's number, otherwise its year."""
    if isinstance(item, dict) and item.get("type") == "episode" and _whole(item.get("season")) and _whole(item.get("episode")):
        return "S%02dE%02d" % (item["season"], item["episode"])
    return _year(item)


def cards(items, library):
    """One card per movie, series, season, episode or folder. Anything else is skipped."""
    made = []
    if not isinstance(items, list) or not isinstance(library, dict):
        return made
    library_id = library.get("id")
    for item in items:
        if not isinstance(item, dict):
            continue
        kind, item_id = item.get("type"), item.get("id")
        if kind not in KINDS or item_id in (None, ""):
            continue
        card = {"name": _text(item.get("name")), "under": under(item), "poster": item.get("poster") or item.get("wide"), "id": item_id, "kind": kind}
        if kind == "folder":
            card["face"] = "folder"
            card["page"] = ("remote-library", library)
            card["parent"] = item_id
        else:
            card["page"] = ("remote", library_id, item_id)
        made.append(card)
    return made


def mode(library, parent):
    """"titles" or "folders", what the page lists. A folder lists its children. Plex has no folders."""
    if parent:
        return "folders"
    if library.get("provider") == "plex":
        return "titles"
    chosen = library.get("browseMode")
    return chosen if chosen in ("folders", "titles") else "folders" if library.get("type") == "mixed" else "titles"


def offered(items, listing, kind):
    """What the page shows. Folders stay whatever the filter is; a list of titles has no episodes or seasons."""
    items = [one for one in items if isinstance(one, dict)] if isinstance(items, list) else []
    if listing == "titles":
        return [one for one in items if one.get("type") not in ("episode", "season")]
    keep = {"movie": ("folder", "movie"), "series": ("folder", "series", "season", "episode")}.get(kind)
    return [one for one in items if not keep or one.get("type") in keep]


def imdb_id(item):
    ids = item.get("providerIds") if isinstance(item, dict) else None
    imdb = ids.get("imdb") if isinstance(ids, dict) else None
    return imdb if isinstance(imdb, str) and imdb else None


def identity(item):
    """The catalogue id of a film or a series, or None."""
    imdb = (imdb_id(item) or "").strip()
    if len(imdb) > 2 and imdb.lower().startswith("tt"):
        return imdb
    ids = item.get("providerIds") if isinstance(item, dict) else None
    tmdb = str(ids.get("tmdb") or "").strip() if isinstance(ids, dict) else ""
    return "tmdb:" + tmdb if tmdb else None


def pair(item):
    """(season, episode) of an episode, or None."""
    found = (item.get("season"), item.get("episode"))
    return found if _whole(found[0]) and _whole(found[1]) else None


def minutes(item):
    ticks = item.get("durationTicks") if isinstance(item, dict) else None
    if isinstance(ticks, bool) or not isinstance(ticks, (int, float)) or ticks <= 0:
        return None
    whole = int(round(ticks / 1e7 / 60))
    return whole or None


def _video(episode):
    if not isinstance(episode, dict):
        return None
    season, number = episode.get("season"), episode.get("episode")
    if not _whole(season) or not _whole(number):
        return None
    released = episode.get("premiereDate") or ""
    return {
        "season": season, "episode": number, "name": _text(episode.get("name")), "overview": _text(episode.get("overview")),
        "thumbnail": episode.get("wide") or episode.get("poster") or "", "released": str(released)[:10] if released else "",
    }


def meta(item, episodes):
    """The title page's meta for one remote film or series. `episodes` are the series' own rows."""
    item = item if isinstance(item, dict) else {}
    year = _year(item)
    genres = item.get("genres")
    videos = []
    for episode in episodes or []:
        video = _video(episode)
        if video:
            videos.append(video)
    return {
        "name": _text(item.get("name")), "description": _text(item.get("overview")), "year": year, "releaseInfo": year,
        "genres": [str(one) for one in genres if one not in (None, "")] if isinstance(genres, list) else [],
        "poster": item.get("poster") or "", "background": item.get("fanart") or item.get("wide") or item.get("poster") or "",
        "videos": videos,
    }


def pair_of(title_id, key):
    """The season and episode a `series:<id>:<season>:<episode>` key names, or None."""
    prefix = "series:%s:" % title_id
    if not isinstance(key, str) or not key.startswith(prefix):
        return None
    tail = key[len(prefix):]
    if tail.count(":") != 1:
        return None
    season, episode = tail.split(":")
    try:
        return int(season), int(episode)
    except ValueError:
        return None


def tail_pair(source_id):
    """The season and episode at the end of a source id. The title id in front may itself contain colons."""
    if not isinstance(source_id, str):
        return None
    head, _, episode = source_id.rpartition(":")
    head, _, season = head.rpartition(":")
    if not head:
        return None
    try:
        return int(season), int(episode)
    except ValueError:
        return None


def _state(states, item_id):
    state = (states or {}).get(item_id)
    return state if isinstance(state, dict) else None


def finished(state):
    if not isinstance(state, dict):
        return False
    if state.get("watched") is True:
        return True
    position, duration = _seconds(state.get("position")), _seconds(state.get("duration"))
    return bool(duration and position / duration >= _DONE)


def movie_progress(state):
    if not isinstance(state, dict):
        return None
    position = 0 if state.get("watched") is True else _seconds(state.get("position"))
    return {"position": position, "duration": _seconds(state.get("duration")), "mediaSourceId": state.get("mediaSourceId")}


def episode_progress(state):
    return movie_progress(state)


def position_rows(title_id, episodes, states, season):
    """Unfinished episodes of one season, newest first. A watched episode is not a position: it would resume at 0."""
    rows = []
    for episode in episodes or []:
        if not isinstance(episode, dict) or episode.get("season") != season or not _whole(episode.get("episode")):
            continue
        state = _state(states, episode.get("id"))
        if not state or finished(state):
            continue
        position = _seconds(state.get("position"))
        if not position:
            continue
        rows.append({
            "key": "series:%s:%d:%d" % (title_id, season, episode["episode"]),
            "position": position, "duration": _seconds(state.get("duration")), "updatedAt": state.get("updatedAt") or "",
            "mediaSourceId": state.get("mediaSourceId"),
        })
    rows.sort(key=lambda row: row["updatedAt"], reverse=True)
    return rows


def watched_view(episodes, states, movie_state):
    """The watched document the title page already understands."""
    found, pointer, latest = [], None, ""
    for episode in episodes or []:
        if not isinstance(episode, dict) or not _whole(episode.get("season")) or not _whole(episode.get("episode")):
            continue
        state = _state(states, episode.get("id"))
        if not finished(state):
            continue
        found.append({"season": episode["season"], "episode": episode["episode"], "watched": True})
        updated = state.get("updatedAt") or ""
        if updated >= latest:
            latest, pointer = updated, {"season": episode["season"], "episode": episode["episode"]}
    movie = movie_state if isinstance(movie_state, dict) else None
    view = {"enabled": True, "watched": bool(movie and movie.get("watched") is True), "episodes": found}
    if pointer:
        view["pointer"] = pointer
    return view


def resumed(cards, library_id, by_pair):
    """The season and episode in progress among `by_pair`, from the account's list, newest first."""
    pairs = {item_id: pair for pair, item_id in by_pair.items()}
    for card in cards or []:
        if isinstance(card, dict) and card.get("libraryId") == library_id and card.get("itemId") in pairs:
            return pairs[card["itemId"]]
    return None


def next_in_season(episodes, states, season):
    """The first episode of `season` that is not finished, or its first episode."""
    found = [episode for episode in episodes or []
             if isinstance(episode, dict) and episode.get("season") == season and _whole(episode.get("episode"))]
    found.sort(key=lambda episode: episode["episode"])
    for episode in found:
        if not finished(_state(states, episode.get("id"))):
            return episode["season"], episode["episode"]
    if found:
        return found[0]["season"], found[0]["episode"]
    return None
