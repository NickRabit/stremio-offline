"""What the server's cards and sources mean to this client. Unknown kinds are skipped."""

import re

MAX_ROWS = 14
WIDE_ROWS = ("resume", "episodes")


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


def _open(card):
    """The title page a card leads to, or None: {"type", "id"} and for an episode its numbers."""
    kind = card.get("kind")
    if kind not in ("resume-catalogue", "discovery", "favorite-catalogue", "list-title", "episode"):
        return None
    title = {"type": "series" if kind == "episode" else card.get("type"), "id": card.get("metaId") if kind == "episode" else card.get("id")}
    if title["type"] not in ("movie", "series") or not title["id"]:
        return None
    if isinstance(card.get("season"), int) and isinstance(card.get("episode"), int):
        title.update(season=card["season"], episode=card["episode"])
    return title


def _page(card):
    """The library page a card leads to: ("local", path) or ("remote", library, item), or None."""
    if card.get("kind") == "remote" and card.get("libraryId") and card.get("itemId"):
        return "remote", card["libraryId"], card["itemId"]
    if card.get("kind") in ("favorite", "tonight") and card.get("itemKind") not in ("file", None) and card.get("path"):
        return "local", card["path"]
    return None


def _target(card):
    """How a card plays: ("file", path), ("title", type, id), or None when this version cannot."""
    kind = card.get("kind")
    numbered = isinstance(card.get("season"), int) and isinstance(card.get("episode"), int)
    if kind in ("resume-file", "completed", "recent"):
        return ("file", card["path"])
    if kind in ("favorite", "tonight"):
        return ("file", card["path"]) if card.get("itemKind") == "file" else None
    if kind == "resume-catalogue":
        if card.get("path"):
            return ("file", card["path"])
        if card.get("type") == "movie":
            return ("title", "movie", card["id"])
        return ("title", "series", "%s:%d:%d" % (card["id"], card["season"], card["episode"])) if numbered else None
    if kind == "episode":
        return ("title", "series", "%s:%d:%d" % (card["metaId"], card["season"], card["episode"]))
    if kind in ("discovery", "favorite-catalogue", "list-title"):
        return ("title", "movie", card["id"]) if card.get("type") == "movie" else None
    return None


KNOWN = ("resume-file", "resume-catalogue", "completed", "favorite", "favorite-catalogue", "recent",
         "episode", "discovery", "list-title", "tonight", "remote")


def card(raw):
    """One card as the screen needs it, or None for a kind this version does not know."""
    if not isinstance(raw, dict) or raw.get("kind") not in KNOWN:
        return None
    try:
        target = _target(raw)
    except (KeyError, TypeError):
        target = None
    numbers = _numbers(raw)
    name = raw.get("seriesName") or raw.get("series") or raw.get("name") or raw.get("label") or raw.get("title") or ""
    under = " · ".join(str(part) for part in (numbers, raw.get("episodeName") or "", raw.get("year") or "") if part)
    progress = raw.get("progress") if isinstance(raw.get("progress"), dict) else {}
    position, duration = progress.get("position") or 0, progress.get("duration") or 0
    return {
        "name": str(name), "under": under or str(raw.get("subtitle") or ""),
        "poster": raw.get("poster"), "wide": raw.get("wide") or raw.get("poster"),
        "position": position, "duration": duration,
        "percent": max(0, min(100, int(100 * position / duration))) if duration else 0,
        "open": _open(raw), "page": _page(raw), "target": target, "progressKey": _progress_key(raw, target),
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


def _progress_key(raw, target):
    if not target:
        return None
    if target[0] == "file":
        return "file:" + target[1]
    return "%s:%s" % (target[1], target[2])


def rows(home, titles, kinds=None):
    """The rows of one Home answer that have something to show, in the server's order. `kinds` names
    films and series: an addon often calls both of its catalogues the same."""
    out = []
    for entry in home.get("order") or []:
        row = (home.get("rows") or {}).get(entry.get("id"))
        if entry.get("id") == "confirm" or not isinstance(row, dict) or row.get("status") != "ok":
            continue
        cards = [made for made in map(card, row.get("items") or []) if made]
        if cards:
            title = entry.get("title") or titles.get(entry["id"], "")
            if row.get("title"):
                title = "%s · %s" % (title, row["title"]) if title else row["title"]
            kind = (kinds or {}).get((str(entry["id"]).split(":") + ["", ""])[2]) if str(entry["id"]).startswith("catalog:") else None
            if kind:
                title = "%s · %s" % (title, kind)
            out.append({"id": entry["id"], "title": title, "wide": entry["id"] in WIDE_ROWS, "cards": cards})
    return out


def size(value):
    if not isinstance(value, (int, float)) or value <= 0:
        return ""
    return "%.1f GB" % (value / 1e9) if value >= 1e9 else "%d MB" % (value / 1e6)


def source(raw, rule=None):
    """A source's two lines for a list, or None when it cannot be played here. `fits` is the
    verdict of the account's rule: "meets", "unverified", "breaks" or None."""
    if not isinstance(raw, dict) or not raw.get("playable") or raw.get("kind") not in ("library", "remote"):
        return None
    hints = raw.get("behaviorHints") or {}
    text = " ".join(str(raw.get(key) or "") for key in ("name", "title", "description")) + " " + str(hints.get("filename") or "")
    quality = re.search(r"\b(2160p|4k|1080p|720p|480p)\b", text, re.I)
    first = [quality.group(1).replace("2160p", "4K").replace("4k", "4K") if quality else ""]
    first += [label for label, pattern in (("Dolby Vision", r"\b(dv|dovi|dolby.?vision)\b"), ("HDR", r"\bhdr(10\+?)?\b")) if re.search(pattern, text, re.I)]
    name = hints.get("filename") or raw.get("title") or raw.get("name") or ""
    where = raw.get("libraryName") or raw.get("addonName") or ""
    return {
        "id": raw["sourceId"], "group": hints.get("bingeGroup"), "local": raw.get("kind") == "library", "stableKey": raw.get("stableKey"), "addonKey": raw.get("addonKey"),
        "label": " · ".join(part for part in first + [where, size(hints.get("videoSize"))] if part) or str(name).split("\n")[0],
        "fits": ((raw.get("rules") or {}).get(rule) or {}).get("status"),
        "detail": str(name).replace("\n", " "),
    }


def arrange(raws, order):
    """Playable sources in the account's order (see `Client.source_order`): copies in a library
    first, then the rest."""
    made = [(raw, one) for raw, one in ((raw, source(raw, order)) for raw in raws) if one]
    if order in ("size-desc", "size-asc"):
        sign = -1 if order == "size-desc" else 1

        def rank(raw):
            bytes_ = (raw.get("behaviorHints") or {}).get("videoSize")
            return [0, sign * bytes_] if isinstance(bytes_, (int, float)) else [1]
    else:
        def rank(raw):
            verdict = (raw.get("rules") or {}).get(order)
            return [0] + list(verdict.get("rank") or []) if verdict else [1]
    return [one for raw, one in sorted(made, key=lambda pair: (not pair[0].get("localPath"), rank(pair[0])))]


def pick(sources, stable_key=None):
    """What Play starts: the one played last, else the first that fits, then the first of unknown
    quality. None when every one breaks the rule."""
    for wanted in (lambda one: stable_key and one["stableKey"] == stable_key, lambda one: one["fits"] in ("meets", None),
                   lambda one: one["fits"] == "unverified"):
        found = next((one for one in sources if wanted(one)), None)
        if found:
            return found
    return None


def follow(sources, before, stable_key=None):
    """The source of the next episode: the one played there last, else one like `before` that does
    not break the rule, else what Play would start."""
    if stable_key and any(one["stableKey"] == stable_key for one in sources):
        return pick(sources, stable_key)
    if before and before.get("addonKey") and not before.get("local"):
        same = [one for one in sources if one["addonKey"] == before["addonKey"] and one["fits"] != "breaks"]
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
        "containers": ["mp4", "webm", "mkv", "ts"],
        "audioDecode": ["aac", "mp3", "ac3", "eac3", "dts", "truehd", "flac", "opus", "vorbis"],
        "audioPassthrough": through,
        "subtitles": ["subrip", "ass", "webvtt", "hdmv_pgs_subtitle"],
        "deepColor": ["hevc", "vp9"],
    }
