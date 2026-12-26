"""Choices, request bodies and previews for To library and Follow."""

from datetime import date, datetime, timezone
import re


PRESETS = {
    "rules.preset.balanced": "balanced",
    "rules.preset.best": "best",
    "rules.preset.smaller": "smaller",
    "rules.preset.uhd": "uhd",
    "rules.preset.maximum": "maximum",
    "rules.preset.myLanguage": "my_language",
}
AUDIO_MODES = {"prefer": "prefer", "only": "only", "any": "any"}
FOLLOW_AHEAD = tuple(range(1, 11))
GRACE_DAYS = (0, 1, 2, 3, 7, 14)


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _items(value):
    return value if isinstance(value, list) else []


def _whole(value):
    return isinstance(value, int) and not isinstance(value, bool)


def rule_name_key(profile):
    key = str(_mapping(profile).get("nameKey") or "")
    return "rules_preset_" + PRESETS[key] if key in PRESETS else None


def rule_name(profile, words):
    profile = _mapping(profile)
    key = rule_name_key(profile)
    return words(key) if key else str(profile.get("name") or "")


def rule_offered(profile):
    profile = _mapping(profile)
    operations = _items(profile.get("operations"))
    return "downloadToLibrary" in operations and (rule_name_key(profile) is not None or bool(str(profile.get("name") or "").strip()))


def offered_rules(profiles):
    return [one for one in _items(profiles) if rule_offered(one)]


def default_rule_id(profiles, remembered=None):
    offered = offered_rules(profiles)
    return (
        next((str(one.get("id")) for one in offered if one.get("id") == remembered), None)
        or next((str(one.get("id")) for one in offered if one.get("nameKey") == "rules.preset.balanced"), None)
        or (str(offered[0].get("id")) if offered and offered[0].get("id") else None)
    )


def follow_rule_offered(profile):
    profile = _mapping(profile)
    return rule_offered(profile) and profile.get("template") in (None, "", "rules")


def offered_follow_rules(profiles):
    return [one for one in _items(profiles) if follow_rule_offered(one)]


def default_follow_rule_id(profiles, account=None, editing=None):
    offered = offered_follow_rules(profiles)
    ids = [str(one.get("id")) for one in offered if one.get("id")]
    return (
        editing if editing in ids else account if account in ids
        else next((str(one.get("id")) for one in offered if one.get("nameKey") == "rules.preset.myLanguage" and one.get("id")), None)
        or default_rule_id(offered)
    )


def rule_waits_for_audio(profile):
    profile = _mapping(profile)
    if profile.get("template") not in (None, "", "rules"):
        return False
    policy = _mapping(profile.get("policy"))
    audio = _mapping(_mapping(policy.get("constraints")).get("audio"))
    if audio.get("mode") == "strict":
        return False
    return any(_mapping(one).get("kind") == "audioTier" for one in _items(policy.get("criteria")))


def rule_summary_parts(policy):
    policy = _mapping(policy)
    constraints = _mapping(policy.get("constraints"))
    if not constraints:
        return []
    parts = []
    height = _mapping(constraints.get("heightPixels"))
    lower, upper = height.get("min"), height.get("max")
    if lower is not None or upper is not None:
        parts.append(("resolution", lower, upper))
    audio = _mapping(constraints.get("audio"))
    mode = audio.get("mode")
    if mode == "strict":
        audio_mode = "only"
    elif mode == "preferred":
        audio_mode = "prefer" if any(_mapping(one).get("kind") == "audioTier" for one in _items(policy.get("criteria"))) else "any"
    else:
        audio_mode = None
    if audio_mode in AUDIO_MODES:
        preferred = _mapping(audio.get("preferred"))
        code = preferred.get("code")
        parts.append(("audio", AUDIO_MODES[audio_mode], str(code) if isinstance(code, str) and code.strip() else None))
    size = _mapping(constraints.get("bytes"))
    low, high = size.get("min"), size.get("max")
    if low is not None or high is not None:
        parts.append(("size", low, high))
    subtitles = _mapping(constraints.get("subtitles"))
    preferred = _mapping(subtitles.get("preferred"))
    code = preferred.get("code")
    if subtitles.get("mode") != "off" and isinstance(code, str) and code.strip():
        parts.append(("subtitles", code))
    return parts


def format_rule_gigabytes(value, comma=False):
    """Bytes as GB with one decimal, or none for a whole number."""
    try:
        number = int(value)
    except (TypeError, ValueError):
        return "0"
    tenths = 0 if number <= 0 else (number + 50_000_000) // 100_000_000
    whole, fraction = divmod(tenths, 10)
    if not fraction:
        return str(whole)
    return "%d%s%d" % (whole, "," if comma else ".", fraction)


def rule_summary(profile_or_policy, words, language_label, comma=False):
    policy = _mapping(profile_or_policy).get("policy") if "policy" in _mapping(profile_or_policy) else profile_or_policy
    parts = rule_summary_parts(policy)
    if not parts:
        return ""
    texts = []
    for part in parts:
        kind = part[0]
        if kind == "resolution":
            low, high = part[1], part[2]
            if low is not None and high is not None and low == high:
                texts.append(words("rules_resolution_value") % low)
            elif low is not None and high is not None:
                texts.append(words("rules_resolution_range") % (low, high))
            elif low is not None:
                texts.append(words("rules_resolution_at_least") % low)
            else:
                texts.append(words("rules_resolution_at_most") % high)
        elif kind == "audio":
            mode, language = part[1], part[2]
            if mode == "any":
                texts.append(words("rules_summary_any_language"))
            elif mode == "prefer":
                if language:
                    texts.append(words("rules_summary_prefer_language") % language_label(language))
                else:
                    plain = words("rules_audio_prefer")
                    texts.append(plain[:1].lower() + plain[1:])
            else:
                if language:
                    texts.append(words("rules_summary_only_language") % language_label(language))
                else:
                    plain = words("rules_audio_only")
                    texts.append(plain[:1].lower() + plain[1:])
        elif kind == "size":
            low, high = part[1], part[2]
            if low is not None and high is not None:
                texts.append(words("rules_summary_range_episode") % (
                    format_rule_gigabytes(low, comma), format_rule_gigabytes(high, comma)))
            elif high is not None:
                texts.append(words("rules_summary_up_to_episode") % format_rule_gigabytes(high, comma))
            else:
                texts.append(words("rules_summary_from_episode") % format_rule_gigabytes(low or 0, comma))
        elif kind == "subtitles":
            texts.append(words("rules_summary_subtitles_language") % language_label(part[1]))
    line = texts[0]
    for text in texts[1:]:
        line = words("rules_summary_join") % (line, text)
    return line


def selection(profile):
    profile = _mapping(profile)
    return {"profile": {"profileId": str(profile.get("id") or ""), "revision": int(profile.get("revision") or 0)}}


def library_writable(library):
    library = _mapping(library)
    if isinstance(library.get("writable"), bool):
        return library["writable"]
    return library.get("enabled") is not False and library.get("readOnly") is not True and library.get("unreachable") is not True


def writable_libraries(libraries, kind):
    return [
        one for one in _items(libraries)
        if _mapping(one).get("id") and library_writable(one) and one.get("type") in (kind, "mixed")
    ]


def addon_library_id(addons, keys, kind):
    key = next((one for one in _items(keys) if one), None)
    addon = next((one for one in _items(addons) if _mapping(one).get("key") == key), None)
    settings = _mapping(_mapping(addon).get("downloadSettings"))
    target = _mapping(settings.get("series" if kind == "series" else "movie"))
    value = target.get("libraryId")
    return str(value) if isinstance(value, str) and value.strip() else None


def preferred_library_id(libraries, kind, addon=None, pinned=None):
    writable = writable_libraries(libraries, kind)
    ids = [str(one["id"]) for one in writable]
    return (
        pinned if pinned in ids else addon if addon in ids
        else next((str(one["id"]) for one in writable if one.get("defaultSeries" if kind == "series" else "defaultMovie") is True), None)
        or (ids[0] if ids else None)
    )


def source_order(settings, profiles):
    settings = _mapping(settings)
    profiles = [one for one in _items(profiles) if _mapping(one).get("id")]
    ids = [str(one["id"]) for one in profiles]
    order = str(settings.get("streamSort") or "")
    if order.startswith("rule:") and order[5:] in ids:
        return order[5:]
    if order in ("size-desc", "size-asc", "addon"):
        return order
    return ids[0] if ids else "size-desc"


def _put(body, key, value):
    if value is not None and value != "":
        body[key] = value


def bulk_media(title_id, kind, poster=None, background=None):
    body = {}
    _put(body, "id", title_id)
    _put(body, "metaType", kind)
    _put(body, "poster", poster)
    _put(body, "background", background)
    return body


def bulk_episode(video, released=False):
    video = _mapping(video)
    item_id = video.get("id")
    if not isinstance(item_id, str) or not item_id.strip():
        return None
    body = {"id": item_id}
    for key in ("season", "episode"):
        if _whole(video.get(key)):
            body[key] = video[key]
    name = video.get("title") or video.get("name")
    if isinstance(name, str) and name:
        body["title"] = name
    if released and isinstance(video.get("released"), str):
        body["released"] = video["released"]
    return body


def bulk_episodes(videos, released=False):
    return [made for made in (bulk_episode(one, released) for one in _items(videos)) if made]


def single_media(title, kind, title_id, poster=None, background=None, year=None, season=None, episode=None, episode_title=None):
    body = {"kind": "episode" if kind == "series" else "movie", "title": title}
    if _whole(year) and 1900 <= year <= 2100:
        body["year"] = year
    _put(body, "id", title_id)
    _put(body, "metaType", kind)
    _put(body, "poster", poster)
    _put(body, "background", background)
    if kind == "series":
        if _whole(season):
            body["season"] = season
        if _whole(episode):
            body["episode"] = episode
        _put(body, "episodeTitle", episode_title)
    return body


def provider_identity(kind, provider_ids, matched=False):
    """The catalogue id a media-server item carries, as the TV app reads it."""
    if matched:
        return None
    ids = _mapping(provider_ids)
    imdb = ids.get("imdb")
    if isinstance(imdb, str) and re.fullmatch(r"tt\d+", imdb):
        return imdb, kind
    tmdb = ids.get("tmdb")
    if isinstance(tmdb, int) and not isinstance(tmdb, bool):
        tmdb = str(tmdb)
    if isinstance(tmdb, str) and re.fullmatch(r"\d+", tmdb):
        return "tmdb:" + tmdb, kind
    return None


def native_copy_subject(item, series=None, series_name=None):
    """The exact media object fields for one film or episode copied from a media server."""
    item = _mapping(item)
    if item.get("type") == "episode":
        series = _mapping(series)
        identity = provider_identity(
            "series", series.get("providerIds"),
            item.get("providerIdsMatched") is True or series.get("providerIdsMatched") is True,
        )
        title = str(series_name or series.get("name") or item.get("name") or "")
        subject = {
            "kind": "episode", "title": title,
            "season": item.get("season") if _whole(item.get("season")) else None,
            "episode": item.get("episode") if _whole(item.get("episode")) else None,
            "episodeTitle": str(item.get("name") or ""),
        }
    else:
        identity = provider_identity("movie", item.get("providerIds"), item.get("providerIdsMatched") is True)
        subject = {
            "kind": "movie", "title": str(item.get("name") or ""),
            "year": item.get("year") if _whole(item.get("year")) else None,
        }
    if identity:
        subject["id"], subject["metaType"] = identity
    return subject


def native_copy_title(subject):
    subject = _mapping(subject)
    if subject.get("kind") == "episode" and (
        subject.get("season") is not None or subject.get("episode") is not None
    ):
        return "%s · S%s · E%s" % (
            subject.get("title") or "", subject.get("season") if subject.get("season") is not None else 0,
            subject.get("episode") if subject.get("episode") is not None else 0,
        )
    return str(subject.get("title") or "")


def native_copy_media(subject):
    subject = _mapping(subject)
    body = {"kind": subject.get("kind"), "title": subject.get("title") or ""}
    for key in ("year", "id", "metaType", "season", "episode", "episodeTitle"):
        value = subject.get(key)
        if value is not None:
            body[key] = value
    return body


def native_download_body(subject, source_id, library_id=None, projected_library_id=None):
    body = {
        "title": native_copy_title(subject),
        "sourceId": source_id,
        "media": native_copy_media(subject),
    }
    if library_id and library_id != projected_library_id:
        body["target"] = {"libraryId": library_id}
    return body


def single_download_body(title, source_id, media, library_id=None):
    body = {"title": title, "sourceId": source_id, "media": media}
    if library_id:
        body["target"] = {"libraryId": library_id}
    return body


def episode_code(season, episode):
    return "S%02dE%02d" % (season, episode) if _whole(season) and _whole(episode) else ""


def episode_line(season, episode, name=None):
    parts = [episode_code(season, episode), str(name or "").strip()]
    return " · ".join(part for part in parts if part)


def player_title(title, kind, season=None, episode=None, episode_name=None):
    line = episode_line(season, episode, episode_name) if kind == "series" else ""
    return " · ".join(part for part in (str(title or ""), line) if part)


def bulk_download_body(title, kind, episodes, profile, media, library_id=None, remote_origin=None):
    body = {
        "title": title,
        "type": kind,
        "episodes": list(episodes),
        "selection": selection(profile),
        "media": media,
    }
    if library_id:
        body["target"] = {"libraryId": library_id}
    if isinstance(remote_origin, dict) and remote_origin.get("libraryId") and remote_origin.get("seriesItemId"):
        body["origin"] = {
            "kind": "remote",
            "libraryId": remote_origin["libraryId"],
            "seriesItemId": remote_origin["seriesItemId"],
        }
    return body


def prepare_series_body(title, profile, media, videos, library_id=None, remote_origin=None):
    if isinstance(remote_origin, dict) and remote_origin.get("libraryId") and remote_origin.get("seriesItemId"):
        origin = {
            "kind": "remote",
            "libraryId": remote_origin["libraryId"],
            "seriesItemId": remote_origin["seriesItemId"],
        }
    else:
        origin = {"kind": "catalogue", "media": media, "episodes": bulk_episodes(videos, released=True)}
    body = {
        "scope": "series",
        "specials": True,
        "title": title,
        "selection": selection(profile),
    }
    if library_id:
        body["target"] = {"libraryId": library_id}
    body["origin"] = origin
    return body


def prepared_scope_episodes(episodes, scope, selected=None, season=None, include_specials=False):
    ordered = sorted(
        _items(episodes),
        key=lambda one: (
            one.get("season") if _whole(one.get("season")) else 10 ** 9,
            one.get("episode") if _whole(one.get("episode")) else 10 ** 9,
        ),
    )
    selected = _mapping(selected)
    if season is None:
        season = selected.get("season")

    def numbered(one):
        return _whole(one.get("season")) and _whole(one.get("episode"))

    def regular(one):
        return numbered(one) and one["season"] >= 1

    if scope == "episode":
        return [one for one in ordered if selected.get("id") and one.get("id") == selected.get("id")]
    if scope == "season":
        return [] if not _whole(season) else [one for one in ordered if one.get("season") == season]
    if scope == "from":
        start_season, start_episode = selected.get("season"), selected.get("episode")
        if not _whole(start_season) or not _whole(start_episode):
            return []
        return [
            one for one in ordered
            if regular(one) and (one["season"] > start_season or (one["season"] == start_season and one["episode"] >= start_episode))
        ]
    if scope == "all":
        return [one for one in ordered if regular(one) or (include_specials and numbered(one) and one.get("season") == 0)]
    return []


def prepared_ready(episodes):
    return [one for one in _items(episodes) if _mapping(one).get("status") == "ready"]


def prepared_counts(episodes):
    return {
        "ready": sum(1 for one in episodes if one.get("status") == "ready"),
        "inTarget": sum(1 for one in episodes if one.get("status") == "inTarget"),
        "queued": sum(1 for one in episodes if one.get("status") == "queued"),
        "unreleased": sum(1 for one in episodes if one.get("status") == "unreleased"),
        "unnumbered": sum(1 for one in episodes if one.get("status") in ("unnumbered", "invalid")),
    }


def batches(items, size=500):
    items = list(items)
    size = max(1, size)
    return [items[start:start + size] for start in range(0, len(items), size)]


def skipped_reason_key(episode):
    status = _mapping(episode).get("status")
    return {
        "inTarget": "series_bulk_reason_in_target",
        "queued": "series_bulk_reason_queued",
        "unreleased": "series_bulk_reason_unreleased",
    }.get(status, "series_bulk_reason_unnumbered")


def follow_start(mode="new", season=None, episode=None, count=None):
    if mode == "from" and _whole(season) and season >= 1 and _whole(episode) and episode >= 1:
        return {"mode": "from", "season": season, "episode": episode}
    if mode == "ahead":
        return {"mode": "ahead", "count": count if _whole(count) and 1 <= count <= 10 else 3}
    return {"mode": "new"}


def follow_start_from_auto(auto):
    auto = _mapping(auto)
    mode = auto.get("startMode")
    if mode == "from":
        return follow_start("from", auto.get("startSeason"), auto.get("startEpisode"))
    if mode == "ahead":
        return follow_start("ahead", count=auto.get("aheadCount"))
    return follow_start("new")


def auto_download_patch(start, profile, grace_days, library_id=None, pinned=None):
    start = _mapping(start)
    mode = start.get("mode")
    auto = {"startMode": mode if mode in ("from", "ahead") else "new"}
    if mode == "from":
        auto.update(startSeason=int(start.get("season") or 0), startEpisode=int(start.get("episode") or 0))
    elif mode == "ahead":
        auto["aheadCount"] = int(start.get("count") or 3)
    auto["graceDays"] = int(grace_days or 0) if rule_waits_for_audio(profile) else 0
    auto["selection"] = selection(profile)
    if isinstance(library_id, str) and library_id.strip():
        target = {"libraryId": library_id}
        pinned = _mapping(pinned)
        if pinned.get("libraryId") == library_id:
            for key in ("subfolder", "layout"):
                value = pinned.get(key)
                if isinstance(value, str) and value.strip():
                    target[key] = value
        auto["target"] = target
    return {"autoDownload": auto}


def follow_create_body(kind, title_id, name, poster=None, addon_key=None):
    body = {"type": kind, "id": title_id, "name": name}
    _put(body, "poster", poster)
    _put(body, "addonKey", addon_key)
    return body


def release_millis(value):
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        try:
            day = date.fromisoformat(text)
        except ValueError:
            return None
        return int(datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp() * 1000)
    try:
        moment = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text)
    except ValueError:
        return None
    if moment.tzinfo is None:
        return None
    return int(moment.timestamp() * 1000)


def release_date(value):
    millis = release_millis(value)
    if millis is None:
        return None
    return datetime.fromtimestamp(millis / 1000, tz=timezone.utc).date()


def follow_preview_count(videos, start, now_millis, watching_from=None):
    start = _mapping(start)
    mode = start.get("mode")
    if mode == "new":
        return 0
    if mode == "ahead":
        count = start.get("count") if _whole(start.get("count")) else 3
        watching_from = _mapping(watching_from)
        chosen = []
        for video in _items(videos):
            if not (_whole(video.get("season")) and video.get("season") >= 1 and _whole(video.get("episode"))):
                continue
            if watching_from:
                season, episode = watching_from.get("season"), watching_from.get("episode")
                if _whole(season) and _whole(episode) and not (
                    video["season"] > season or (video["season"] == season and video["episode"] >= episode)
                ):
                    continue
            chosen.append(video)
        chosen.sort(key=lambda one: (one["season"], one["episode"]))
        released = 0
        for video in chosen[:max(0, count)]:
            stamp = release_millis(video.get("released"))
            if stamp is not None and stamp <= now_millis:
                released += 1
        return released
    if mode == "from":
        season, episode = start.get("season"), start.get("episode")
        if not (_whole(season) and _whole(episode)):
            return 0
        count = 0
        for video in _items(videos):
            has_season, has_episode = _whole(video.get("season")), _whole(video.get("episode"))
            released = release_millis(video.get("released"))
            if (
                has_season and has_episode and released is not None and released <= now_millis
                and (video["season"] > season or (video["season"] == season and video["episode"] >= episode))
            ):
                count += 1
        return count
    return 0
