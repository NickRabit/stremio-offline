"""What the server's cards and sources mean to this client. Unknown kinds are skipped."""

import re
from urllib.parse import unquote_plus

from . import stream

MAX_ROWS = 40


def seconds(value):
    value = int(value or 0)
    hours, rest = divmod(value, 3600)
    return "%d:%02d:%02d" % (hours, rest // 60, rest % 60) if hours else "%d:%02d" % (rest // 60, rest % 60)


def _numbers(card):
    season, episode = card.get("season"), card.get("episode")
    if isinstance(season, int) and isinstance(episode, int):
        return "S%02dE%02d" % (season, episode)
    return ""


def resumable(position, duration):
    return bool(position and position > 30 and duration and position / duration < 0.94)


def _title(ref, card=None, numbered=True):
    """The title page `ref` ({"type", "id"}) leads to, with the episode `card` names; None when it is no title."""
    if not isinstance(ref, dict) or ref.get("type") not in ("movie", "series") or not ref.get("id"):
        return None
    title = {"type": ref["type"], "id": ref["id"]}
    if card and numbered and ref["type"] == "series" and _numbers(card):
        title.update(season=card["season"], episode=card["episode"])
    return title


def _remote_ref(card):
    if not isinstance(card, dict) or not card.get("libraryId") or not card.get("itemId"):
        return None
    return {key: card[key] for key in ("libraryId", "itemId", "mediaSourceId") if card.get(key)}


def _identity(card):
    """The catalogue title a media server's item stands for, when its kind agrees with the item's."""
    ref = card.get("identity") or {}
    return ref if (card.get("itemType"), ref.get("type")) in (("movie", "movie"), ("episode", "series")) else None


def about(card):
    """What the catalogue is asked for a description of the card: (type, id), or None."""
    kind = card.get("kind")
    ref = {"resume-file": card.get("identity"), "remote": card.get("identity"), "tonight": card.get("title"), "favorite": card.get("title"),
           "episode": {"type": card.get("type") or "series", "id": card.get("metaId")},
           "resume-catalogue": card, "discovery": card, "list-title": card, "favorite-catalogue": card}.get(kind)
    title = _title(ref)
    return (title["type"], title["id"]) if title else None


def _place(path, kind):
    """The page of a file, or the folder, of our own library."""
    return ("local" if kind == "folder" else "file", path) if path else None


def _way(card):
    """Where OK on a card leads: (title page, library page, the source it was opened from)."""
    kind, path = card.get("kind"), card.get("path")
    if kind == "resume-file":
        title = _title(card.get("identity"), card)
        return (title, None, {"path": path}) if title else (None, ("file", path) if path else None, None)
    if kind in ("completed", "recent"):
        return None, ("file", path) if path else None, None
    if kind in ("favorite", "tonight"):
        title = _title(card.get("title"))
        if title:
            return title, None, {"path": path} if card.get("itemKind") == "file" and path else None
        return None, _place(path, card.get("itemKind")), None
    if kind == "resume-catalogue":
        origin = {"remote": _remote_ref(card.get("remote")), "path": path, "stableKey": card.get("stableKey")}
        return _title(card, card), None, {key: value for key, value in origin.items() if value} or None
    if kind == "episode":
        return _title({"type": "series", "id": card.get("metaId")}, card), None, None
    if kind == "remote":
        ref, title = _remote_ref(card), _title(_identity(card), card)
        if not ref:
            return None, None, None
        return (title, None, {"remote": ref}) if title else (None, ("remote", ref["libraryId"], ref["itemId"]), None)
    if kind == "list-title":
        local, ref = card.get("local"), _remote_ref(card.get("remote"))
        if isinstance(local, dict) and local.get("path"):
            return None, _place(local["path"], local.get("itemKind")), None
        if ref:
            return None, ("remote", ref["libraryId"], ref["itemId"]), None
    return _title(card), None, None


def _target(card):
    """How a card plays: ("file", path), ("title", type, id), or None when this version cannot."""
    kind = card.get("kind")
    if kind in ("resume-file", "completed", "recent"):
        return ("file", card["path"])
    if kind in ("favorite", "tonight"):
        return ("file", card["path"]) if card.get("itemKind") == "file" else None
    if kind == "resume-catalogue":
        if card.get("path"):
            return ("file", card["path"])
        if card.get("type") == "movie":
            return ("title", "movie", card["id"])
        return ("title", "series", "%s:%d:%d" % (card["id"], card["season"], card["episode"])) if _numbers(card) else None
    if kind == "episode":
        return ("title", "series", "%s:%d:%d" % (card["metaId"], card["season"], card["episode"]))
    if kind == "list-title" and isinstance(card.get("local"), dict):
        return ("file", card["local"]["path"]) if card["local"].get("itemKind") != "folder" else None
    if kind in ("discovery", "favorite-catalogue", "list-title"):
        return ("title", "movie", card["id"]) if card.get("type") == "movie" else None
    return None


def _said(card):
    """The key of the words a card's line starts with, or None."""
    kind = card.get("kind")
    if kind in ("completed", "recent"):
        return "home_open_detail"
    if kind == "episode":
        return "home_new_episode"
    return "home_next_episode" if kind == "resume-catalogue" and card.get("pending") else None


def is_wide(card):
    kind = card.get("kind")
    return kind in ("resume-file", "resume-catalogue", "episode") or kind == "remote" and card.get("itemType") == "episode"


KNOWN = ("resume-file", "resume-catalogue", "completed", "favorite", "favorite-catalogue", "recent",
         "episode", "discovery", "list-title", "tonight", "remote")


def card(raw, words=None):
    """One card as the screen needs it, or None for a kind this version does not know. `words` gives
    a text by its key; without it the line under the card leaves the leading word out."""
    if not isinstance(raw, dict) or raw.get("kind") not in KNOWN:
        return None
    try:
        target = _target(raw)
    except (KeyError, TypeError):
        target = None
    way, page, origin = _way(raw)
    numbers, said = _numbers(raw), _said(raw)
    named = raw["kind"] not in ("favorite", "tonight")
    name = raw.get("seriesName") or raw.get("series") or raw.get("name") or raw.get("label") or (raw.get("title") if named else "") or ""
    subtitle = raw.get("subtitle") if raw["kind"] == "resume-file" else ""
    pending = bool(raw.get("pending"))
    progress = raw.get("progress") if isinstance(raw.get("progress"), dict) and not pending else {}
    position, duration = progress.get("position") or 0, progress.get("duration") or 0
    return {
        "key": str(raw.get("key") or ""), "is_wide": is_wide(raw), "name": str(name), "code": numbers, "year": str(raw.get("year") or ""), "subtitle": str(subtitle or ""),
        "under": " · ".join(str(part) for part in (words(said) if words and said else "", numbers, raw.get("episodeName") or "", subtitle or "", raw.get("year") or "") if part),
        "poster": raw.get("poster") or raw.get("wide"), "wide": raw.get("wide") or raw.get("poster"),
        "position": position, "duration": duration, "pending": pending, "kind": raw["kind"],
        "percent": max(0, min(100, int(100 * position / duration))) if duration else 0,
        "open": way, "page": page, "origin": origin, "about": about(raw), "target": target, "progressKey": _progress_key(raw, target),
        "series": {"id": raw.get("id") or raw.get("metaId"), "name": str(name), "season": raw["season"], "episode": raw["episode"]}
        if target and target[0] == "title" and target[1] == "series" else None,
        "addonKey": raw.get("addonKey"), "stableKey": raw.get("stableKey"),
    }


def title_card(raw, kind=None):
    """A card for a title from a catalogue, a search or a related row; None without a page to open."""
    if not isinstance(raw, dict):
        return None
    return card({"kind": "discovery", "type": raw.get("type") or kind, "id": raw.get("id"), "name": raw.get("name"),
                 "year": str(raw.get("releaseInfo") or raw.get("year") or "")[:4], "poster": raw.get("poster"), "wide": raw.get("background")})


def mosaic(address):
    """The composed picture of a folder in the shape of a poster."""
    if not address:
        return None
    base, _, asked = address.partition("?")
    return base + "?" + "&".join([part for part in asked.split("&") if part and part.split("=")[0] != "shape"] + ["shape=poster"])


def favourite_card(raw):
    """A card for an entry of the Favourites page."""
    kind = raw.get("kind")
    if kind == "library":
        return card(dict(raw, kind="favorite", key="library:%s" % raw.get("path")))
    if kind == "catalog":
        return card(dict(raw, kind="favorite-catalogue", key="catalog:%s:%s" % (raw.get("type"), raw.get("id"))))
    if kind == "remote" and _remote_ref(raw):
        return card(dict(raw, key="remote:%s:%s" % (raw["libraryId"], raw["itemId"])))
    return None


def listed_card(raw):
    """A card for a title of a list."""
    made = card(dict(raw, kind="discovery", key="%s:%s" % (raw.get("type"), raw.get("id"))))
    return made if made and made["open"] else None


def list_card(raw, words, count):
    """A card for a whole list; `count` says a number of titles in words."""
    owner = (raw.get("owner") or {}).get("name")
    under = [count(raw.get("count") or 0), words("lists_shared_by") % owner if owner and not raw.get("own") else "",
             words("lists_linked") if raw.get("source") else "", words("lists_pinned") if raw.get("pinned") else ""]
    poster = next(iter(raw.get("posters") or []), None)
    return {"key": str(raw["id"]), "name": str(raw.get("name") or ""), "under": " · ".join(part for part in under if part), "poster": poster, "wide": poster,
            "percent": 0, "open": None, "target": None, "page": ("list", raw["id"]), "pinned": bool(raw.get("pinned"))}


def _progress_key(raw, target):
    if not target:
        return None
    if target[0] == "file":
        return "file:" + target[1]
    return "%s:%s" % (target[1], target[2])


ROW_NAMES = {"resume": "home_continue", "favorites": "home_favorites", "tonight": "home_tonight", "because": "home_because_row",
             "episodes": "home_new_episodes", "completed": "home_ready_to_play", "recent": "home_recent"}


def row_title(entry, row, words):
    """The name of a row: `entry` is its place in the server's order, `row` its answer."""
    own = str(entry.get("id") or "")
    if own == "because" and (row or {}).get("title"):
        return words("home_because") % row["title"]
    if own in ROW_NAMES:
        return words(ROW_NAMES[own])
    parts = own.split(":")
    return with_kind(str(entry.get("title") or ""), unquote_plus(parts[2]) if len(parts) == 4 and parts[0] == "catalog" else "", words)


def with_kind(title, kind, words):
    """An addon calls its films and its series the same, so a catalogue's name says which it is."""
    return "%s (%s)" % (title, words("catalog_type_" + kind) if kind in ("movie", "series") else kind) if kind else title


def whole_row(own, more):
    """The page with everything a Home row shows a part of, or None:
    ("catalogue", addon, type, id), ("libraries",), ("resume",) or ("favourites",)."""
    parts = str(own).split(":")
    if len(parts) == 4 and parts[0] == "catalog":
        return ("catalogue",) + tuple(unquote_plus(part) for part in parts[1:])
    if own in ("resume", "favorites"):
        return ("resume",) if own == "resume" else ("favourites",)
    return ("libraries",) if own == "recent" and more else None


def row_cards(row, words):
    items = row.get("items") if isinstance(row, dict) and isinstance(row.get("items"), list) else []
    return [made for made in (card(raw, words) for raw in items) if made]


def size(value, comma=False):
    if not isinstance(value, (int, float)) or value <= 0:
        return ""
    said = "%.1f GB" % (value / 1e9) if value >= 1e9 else "%.0f MB" % (value / 1e6) if value >= 1e6 else "%.0f kB" % (value / 1e3)
    return said.replace(".", ",") if comma else said


def source(raw, rule=None, title_language=None):
    """What a source is and may do, or None when it cannot be played here. `fits` is the verdict of
    the account's rule: "meets", "unverified", "breaks" or None. `raw` keeps the whole answer."""
    if not isinstance(raw, dict) or not raw.get("playable") or raw.get("kind") not in ("library", "remote"):
        return None
    hints = raw.get("behaviorHints") or {}
    remote = raw.get("remoteItem") if isinstance(raw.get("remoteItem"), dict) else None
    capabilities = raw.get("capabilities") if isinstance(raw.get("capabilities"), dict) else {}
    queue = raw.get("kind") != "library" and (not remote or capabilities.get("downloadToLibrary") is True)
    return {
        "id": raw["sourceId"], "remote": remote, "path": raw.get("localPath"), "group": hints.get("bingeGroup"), "local": raw.get("kind") == "library",
        "stableKey": raw.get("stableKey"), "addonKey": raw.get("addonKey"), "fits": ((raw.get("rules") or {}).get(rule) or {}).get("status"),
        "label": stream.name(raw), "size": stream.bytes_of(raw), "addon": str(raw.get("addonName") or ""), "provider": str(raw.get("provider") or ""),
        "where": str(raw.get("libraryName") or raw.get("addonName") or ""), "remoteLibrary": str((remote or {}).get("libraryId") or ""),
        "languages": stream.languages(raw, title_language), "queue": queue, "raw": raw,
    }


def arrange(raws, order, title_language=None):
    """Playable sources in the account's order (see `Client.source_order`). What the order leaves
    equal goes our library first, then the media servers, then the addons."""
    rule = None if order in ("size-desc", "size-asc", "addon") else order
    made = [(raw, one) for raw, one in ((raw, source(raw, rule, title_language)) for raw in raws) if one]
    if order == "addon":
        def rank(raw):
            ordinal = raw.get("_addonOrder")
            return [0 if raw.get("kind") == "library" else 1 if raw.get("remoteItem") else 2,
                    ordinal if isinstance(ordinal, int) and not isinstance(ordinal, bool) else float("inf")]
    elif not rule:
        sign = -1 if order == "size-desc" else 1

        def rank(raw):
            bytes_ = stream.bytes_of(raw)
            return [0, sign * bytes_] if bytes_ else [1]
    else:
        def rank(raw):
            verdict = (raw.get("rules") or {}).get(rule)
            return [0] + list(verdict.get("rank") or []) if verdict else [1]
    return [one for raw, one in sorted(made, key=lambda pair: (rank(pair[0]), 0 if pair[1]["local"] else 1 if pair[1]["remote"] else 2))]


def filter_sources(sources, addon="", language=""):
    """The rows a sources panel shows for its addon and language choices."""
    found = []
    for one in sources or []:
        if addon == "local" and not one.get("local"):
            continue
        if addon.startswith("remote:") and one.get("remoteLibrary") != addon[7:]:
            continue
        if addon.startswith("addon:") and one.get("addon") != addon[6:]:
            continue
        if language and language not in (one.get("languages") or []):
            continue
        found.append(one)
    return found


def source_filter_options(sources):
    """What the panel can be narrowed to: whether we have a copy, the media servers' libraries, the
    addons and the languages, each with what it is called and how many rows it leaves."""
    servers, addons, languages = {}, {}, {}
    for one in sources or []:
        if one["remote"]:
            kept = servers.setdefault("remote:" + one["remoteLibrary"], [one["provider"], one["where"], 0])
            kept[2] += 1
        elif not one["local"] and one["addon"]:
            addons["addon:" + one["addon"]] = one["addon"]
        for code in one["languages"]:
            languages[code] = languages.get(code, 0) + 1
    return {"local": any(one["local"] for one in sources or []), "servers": servers, "addons": addons,
            "languages": sorted(languages, key=lambda code: (-languages[code], code))}


def origin_row(sources, origin):
    """The source of the library version a title was opened from: that very file or item, else
    another version from the same media server."""
    remote = origin.get("remote")
    if remote:
        rows = [one for one in sources if one["remote"] and one["remote"].get("libraryId") == remote["libraryId"]]
        same = [one for one in rows if one["remote"].get("itemId") == remote.get("itemId")]
        media = remote.get("mediaSourceId")
        found = next((one for one in same if media and one["remote"].get("mediaSourceId") == media), None) or next(iter(same or rows), None)
        if found:
            return found
    return next((one for one in sources if one["local"] and origin.get("path") and one["path"] == origin["path"]), None) or next(
        (one for one in sources if origin.get("stableKey") and one["stableKey"] == origin["stableKey"]), None)


def pick(sources, stable_key=None):
    """What Play starts: the one played last, else the first that fits, then the first of unknown
    quality, then a copy we have. None when every one breaks the rule."""
    for wanted in (lambda one: stable_key and one["stableKey"] == stable_key, lambda one: one["fits"] in ("meets", None),
                   lambda one: one["fits"] == "unverified", lambda one: one["local"]):
        found = next((one for one in sources if wanted(one)), None)
        if found:
            return found
    return None


def source_position(position, source):
    """The stored position when it belongs to `source`. One of a media server may name the version it is for."""
    if not isinstance(position, dict):
        return None
    media = position.get("mediaSourceId")
    return position if not media or (source.get("remote") or {}).get("mediaSourceId") == media else None


def choose(sources, position, origin, before=None):
    """The source Play starts. `position` is the stored one, `before` the source of the episode
    that has just ended."""
    position = position if isinstance(position, dict) else {}
    stable = position.get("stableKey")
    media = position.get("mediaSourceId")
    if media:
        played = next((one for one in sources if (one.get("remote") or {}).get("mediaSourceId") == media), None)
    else:
        played = next((one for one in sources if stable and one["stableKey"] == stable), None)
    if played and (before or resumable(position.get("position") or 0, position.get("duration") or 0)):
        return played
    if before:
        return follow(sources, before)
    found = origin_row(sources, origin)
    if found:
        return found
    servers = [one for one in sources if one["remote"]] if origin.get("remote") else []
    return pick(servers + [one for one in sources if one not in servers], stable)


def follow(sources, before):
    """The source of the next episode: one like `before` that does not break the rule, else what
    Play would start."""
    server = before.get("remote")
    if server:
        same = [one for one in sources if one["remote"] and one["remote"].get("libraryId") == server.get("libraryId")]
        if same:
            return same[0]
    elif before.get("addonKey") and not before.get("local"):
        same = [one for one in sources if one["addonKey"] == before["addonKey"] and not one["remote"] and one["fits"] != "breaks"]
        group = before.get("group")
        found = next((one for one in same if group and one["group"] == group), None) or pick(same)
        if found:
            return found
    return pick(sources)


PASSTHROUGH = (("ac3", "ac3passthrough"), ("eac3", "eac3passthrough"), ("dts", "dtspassthrough"), ("truehd", "truehdpassthrough"))


def capabilities(settings):
    """What Kodi plays itself. `settings` holds Kodi's audio output settings by their short name;
    Kodi leaves the passthrough ones out when the output cannot do it."""
    through = [codec for codec, name in PASSTHROUGH if settings.get("passthrough") is True and settings.get(name) is True]
    return {
        "airplay": True, "startsInside": True,
        "h264": True, "hevc": True, "hevc10": True, "vp9": True, "av1": False,
        "aac": True, "mp3": True, "opus": True, "vorbis": True, "ac3": True, "eac3": True, "flac": True,
        "containers": ["mp4", "webm", "mkv", "ts", "avi", "mpeg", "asf", "flv"],
        "videoDecode": ["mpeg1video", "mpeg2video", "mpeg4", "msmpeg4v2", "msmpeg4v3", "vc1", "wmv1", "wmv2", "wmv3", "flv1", "vp6f"],
        "audioDecode": ["aac", "mp3", "ac3", "eac3", "dts", "truehd", "flac", "opus", "vorbis", "mp2", "alac", "pcm_s16le", "pcm_s24le",
                        "pcm_bluray", "pcm_dvd", "wmav1", "wmav2", "wmapro"],
        "audioPassthrough": through,
        "subtitles": ["subrip", "ass", "webvtt", "hdmv_pgs_subtitle"],
        "deepColor": ["hevc", "vp9"],
    }
