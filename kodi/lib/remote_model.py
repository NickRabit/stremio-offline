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
        card = {"name": _text(item.get("name")), "under": under(item), "poster": item.get("poster"), "id": item_id}
        if kind == "folder":
            card["page"] = ("remote-library", library)
            card["parent"] = item_id
        else:
            card["page"] = ("remote", library_id, item_id)
        made.append(card)
    return made


def opening_titles(library, parent):
    """True when the page lists every title. A folder always lists its own children. Plex has no folders."""
    if parent:
        return False
    if isinstance(library, dict) and library.get("provider") == "plex":
        return True
    mode = library.get("browseMode") if isinstance(library, dict) else None
    return mode != "folders"


def reloads(library, parent):
    """True when button 21 loads the same list again: Plex, and any page that is already inside a folder."""
    if parent:
        return True
    return isinstance(library, dict) and library.get("provider") == "plex"


def imdb_id(item):
    ids = item.get("providerIds") if isinstance(item, dict) else None
    imdb = ids.get("imdb") if isinstance(ids, dict) else None
    return imdb if isinstance(imdb, str) and imdb else None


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


def attach(raws, sources):
    """Puts `remoteItem` back on the sources `model.source` kept. It is how playback names the media."""
    found = {}
    for raw in raws or []:
        if not isinstance(raw, dict):
            continue
        remote = raw.get("remoteItem")
        if not isinstance(remote, dict):
            continue
        media = remote.get("mediaSourceId") or raw.get("mediaSourceId")
        if media in (None, ""):
            continue
        found[raw.get("sourceId")] = {
            "libraryId": remote.get("libraryId"), "itemId": remote.get("itemId"),
            "mediaSourceId": media, "progressKey": remote.get("progressKey"),
        }
    made = []
    for source in sources or []:
        if not isinstance(source, dict):
            continue
        copy = dict(source)
        remote = found.get(source.get("id"))
        if remote:
            copy["remoteItem"] = remote
            copy["mediaSourceId"] = remote["mediaSourceId"]
        made.append(copy)
    return made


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
    state = state if isinstance(state, dict) else {}
    position = 0 if state.get("watched") is True else _seconds(state.get("position"))
    return {"position": position, "duration": _seconds(state.get("duration"))}


def episode_progress(state):
    return movie_progress(state)


def position_rows(title_id, episodes, states, season):
    """Unfinished episodes of one season, newest first. A watched episode is not a position: it would resume at 0."""
    rows = []
    for episode in episodes or []:
        if not isinstance(episode, dict) or episode.get("season") != season or not _whole(episode.get("episode")):
            continue
        state = _state(states, episode.get("id"))
        if not state or state.get("watched") is True:
            continue
        position = _seconds(state.get("position"))
        if not position:
            continue
        rows.append({
            "key": "series:%s:%d:%d" % (title_id, season, episode["episode"]),
            "position": position, "duration": _seconds(state.get("duration")), "updatedAt": state.get("updatedAt") or "",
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
        if not state or state.get("watched") is not True:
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


def opening_season(episodes):
    """The first season that is not a special, or the specials when that is all there is."""
    found = sorted({episode["season"] for episode in episodes or [] if isinstance(episode, dict) and _whole(episode.get("season"))})
    regular = [season for season in found if season != 0]
    if regular:
        return regular[0]
    return found[0] if found else None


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
