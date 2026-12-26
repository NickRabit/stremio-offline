"""Rules for global search, without Kodi imports."""

import secrets

SOURCES = ("catalog", "local", "remote")
LIBRARY_SOURCES = frozenset(("local", "remote"))
KINDS = ("all", "movie", "series")
POLL_PARTIAL, POLL_COMPLETE, POLL_SLOW = 0.25, 1.0, 10.0
POLL_SLOW_AFTER = 30.0
FAILED_BASE, FAILED_MAX = 1.0, 15.0
SLOT_SIZE = 16
_SLOT_MARKS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"


def new_slot():
    """A slot id the search endpoints accept."""
    return "".join(secrets.choice(_SLOT_MARKS) for _ in range(SLOT_SIZE))


def _dict(value):
    return value if isinstance(value, dict) else {}


def _words(value):
    return value.strip() if isinstance(value, str) else ""


def _whole(value):
    return isinstance(value, int) and not isinstance(value, bool)


def source_set(values, catalogue=True):
    """The selected source classes; an empty set is All for an adult account."""
    selected = {one for one in values or () if one in SOURCES} if isinstance(values, (list, tuple, set, frozenset)) else set()
    if not catalogue:
        selected.discard("catalog")
        if not selected:
            selected.update(LIBRARY_SOURCES)
    return frozenset(selected)


def includes_catalogue(sources, catalogue=True):
    return catalogue and (not sources or "catalog" in sources)


def normalise_scope(raw):
    """Only a non-empty addon key can narrow a search; a catalogue needs both of its fields."""
    raw = _dict(raw)
    addon = _words(raw.get("addonKey"))
    if not addon:
        return {}
    scope = {"addonKey": addon}
    kind, own = _words(raw.get("catalogType") or raw.get("type")), _words(raw.get("catalogId") or raw.get("id"))
    if kind and own:
        scope.update(catalogType=kind, catalogId=own)
    return scope


def normalise_library(raw):
    raw = _dict(raw)
    library_id = _words(raw.get("libraryId"))
    if not library_id:
        return None
    library = {"libraryId": library_id}
    if isinstance(raw.get("path"), str) and raw["path"].strip():
        library["path"] = raw["path"].strip()
    elif isinstance(raw.get("parentId"), str) and raw["parentId"].strip():
        library["parentId"] = raw["parentId"].strip()
    return library


def apply_preset(preset, catalogue=True):
    """The filter state another page asked Search to start with."""
    preset = _dict(preset)
    scope = normalise_scope(preset.get("scope")) if catalogue else {}
    if "sources" in preset:
        sources = source_set(preset.get("sources"), catalogue)
    elif scope:
        sources = source_set(("catalog",), catalogue)
    else:
        sources = source_set((), catalogue)
    library = normalise_library(preset.get("library"))
    source = _words(preset.get("source"))
    if source not in LIBRARY_SOURCES:
        library = None
    elif library is not None:
        library = {"library": library, "source": source, "title": str(preset.get("title") or "")}
    return {"sources": sources, "scope": scope, "library": library}


def request_body(query, kind, sources, library, scope, slot, generation, catalogue=True):
    """The exact body accepted by the global search start endpoint."""
    sources = source_set(sources, catalogue)
    library = _dict(library)
    requested = library.get("library") if isinstance(library.get("library"), dict) else None
    request_sources = [library.get("source")] if requested and library.get("source") in LIBRARY_SOURCES else None
    if request_sources is None:
        request_sources = [one for one in SOURCES if one in sources] if sources else (
            list(SOURCES) if catalogue else ["local", "remote"]
        )
    body = {
        "query": query,
        "kind": kind if kind in KINDS else "all",
        "sources": request_sources,
        "slotId": slot,
        "generation": generation,
    }
    scoped = normalise_scope(scope)
    if scoped and "catalog" in request_sources:
        body["scope"] = scoped
    scoped_library = normalise_library(requested)
    if scoped_library and request_sources in (["local"], ["remote"]):
        body["library"] = scoped_library
    return body


def cluster_anchor(cluster, focus_anchor=None):
    """The member a card stands for, preferring the member the person already had focused."""
    keys = [one for one in _dict(cluster).get("memberKeys") or () if isinstance(one, str) and one]
    if focus_anchor and focus_anchor in keys:
        return focus_anchor
    return keys[0] if keys else str(_dict(cluster).get("key") or "")


def person_anchor(person_id):
    return "person:%s" % person_id


def _alias_resolver(aliases):
    retired = {}
    for one in aliases or ():
        if isinstance(one, dict) and isinstance(one.get("retired"), str) and isinstance(one.get("current"), str):
            retired.setdefault(one["retired"], one["current"])

    def resolve(key):
        seen = set()
        while key in retired and key not in seen:
            seen.add(key)
            key = retired[key]
        return key

    return resolve


def merge_order(previous, clusters, aliases):
    """Old cards keep their places across a merge or split; new cards follow in server order."""
    present = {one.get("key") for one in clusters or () if isinstance(one, dict) and one.get("key")}
    resolve = _alias_resolver(aliases)
    result, added = [], set()
    for key in previous or ():
        current = resolve(key)
        if isinstance(current, str) and current in present and current not in added:
            added.add(current)
            result.append(current)
    for cluster in clusters or ():
        if not isinstance(cluster, dict):
            continue
        key = cluster.get("key")
        if isinstance(key, str) and key and key not in added:
            added.add(key)
            result.append(key)
    return result


def retained_focus_anchor(anchor, old_order, old_clusters, new_clusters, aliases=()):
    """Where the focus should stay when the server reorders, merges or splits clusters."""
    if not isinstance(anchor, str) or not anchor:
        return None
    if anchor.startswith("person:"):
        return anchor
    old_clusters = [one for one in old_clusters or () if isinstance(one, dict)]
    new_clusters = [one for one in new_clusters or () if isinstance(one, dict)]
    if any(anchor in (one.get("memberKeys") or ()) for one in new_clusters):
        return anchor
    found = next((at for at, one in enumerate(old_clusters) if anchor in (one.get("memberKeys") or ())), -1)
    if found < 0:
        return None
    old_key = old_clusters[found].get("key")
    old_index = list(old_order or ()).index(old_key) if old_key in (old_order or ()) else -1
    if old_index < 0:
        return None
    resolve = _alias_resolver(aliases)

    def following(old):
        old_members = set(old.get("memberKeys") or ())
        old_name = old.get("key")
        return next((one for one in new_clusters if one.get("key") == resolve(old_name)), None) or next(
            (one for one in new_clusters if old_members.intersection(one.get("memberKeys") or ())), None
        )

    order = list(old_order or ())
    for index in list(range(old_index + 1, len(order))) + list(range(old_index - 1, -1, -1)):
        old = next((one for one in old_clusters if one.get("key") == order[index]), None)
        if old is None:
            continue
        now = following(old)
        if now is not None:
            keys = now.get("memberKeys") or ()
            return keys[0] if keys else now.get("key")
    return None


def distinct_members(members):
    """Copies of one catalogue title from several catalogues are one choice."""
    seen, found = set(), []
    for member in members or ():
        if not isinstance(member, dict):
            continue
        locator = _dict(member.get("locator"))
        if locator.get("kind") == "catalog":
            key = "%s|%s|%s" % (locator.get("addonKey"), locator.get("type"), locator.get("id"))
            if key in seen:
                continue
            seen.add(key)
        found.append(member)
    return found


def openable_members(members):
    """A series card opens its series, never one of the episodes below it."""
    distinct = distinct_members(members)
    return [one for one in distinct if one.get("kind") != "episode"] if any(one.get("kind") == "series" for one in distinct) else distinct


def cluster_choice(page, cluster_kind):
    """What OK on a card can do without showing a chooser."""
    page = page if isinstance(page, dict) else None
    canonical = page.get("canonical") if page else None
    if isinstance(canonical, dict) and canonical.get("type") in ("movie", "series"):
        return "canonical", canonical
    distinct = openable_members(page.get("members") if page else ())
    if page is not None and len(distinct) == 1 and (page.get("nextFrom") is None or cluster_kind == "series"):
        return "member", distinct[0]
    return "chooser", distinct


def _year(value):
    if _whole(value):
        return value
    if isinstance(value, str) and value[:4].isdigit():
        return int(value[:4])
    return None


def card_captions(cluster, count):
    """The TV card's captions, in its order: year, episodes, then folder items."""
    cluster = _dict(cluster)
    out = []
    year = _year(cluster.get("year"))
    if year is not None:
        out.append(str(year))
    episodes = cluster.get("episodeCount")
    if _whole(episodes) and episodes > 0:
        out.append(count("tv_global_search_episodes", episodes))
    items = cluster.get("itemCount")
    if _whole(items) and items > 0:
        out.append(count("tv_global_search_folder_items", items))
    return out


def addon_label(member):
    label = str(_dict(member).get("sourceLabel") or "")
    if _dict(_dict(member).get("locator")).get("kind") == "catalog":
        return label.split(" · ", 1)[0]
    return label


def member_label(member, tv):
    member = _dict(member)
    return tv("tv_global_search_member_label") % (addon_label(member), str(member.get("title") or ""))


def member_episode(member, tv):
    member = _dict(member)
    season, episode = member.get("season"), member.get("episode")
    if not _whole(season) or not _whole(episode):
        return ""
    end = member.get("episodeEnd")
    if _whole(end) and end != episode:
        return tv("tv_global_search_episode_range") % (season, episode, end)
    return tv("tv_global_search_episode_label") % (season, episode)


def member_note(member, tv):
    parts = []
    episode = member_episode(member, tv)
    if episode:
        parts.append(episode)
    if _dict(member).get("conflict") is True:
        parts.append(tv("tv_global_search_conflict"))
    return " · ".join(parts)


def person_initials(name):
    words = str(name or "").split()
    return (words[0][:1] + (words[-1][:1] if len(words) > 1 else "")).upper() if words else ""


def person_under(hit, tv):
    hit = _dict(hit)
    role = tv("person_acting" if hit.get("knownFor", "acting") == "acting" else "person_crew")
    known = next((one.strip() for one in hit.get("knownTitles") or () if isinstance(one, str) and one.strip()), "")
    return " · ".join(one for one in (role, known) if one)


def person(hit, tv):
    hit = _dict(hit)
    return {
        "id": hit.get("id"),
        "name": str(hit.get("name") or ""),
        "photo": hit.get("photo") or "",
        "initials": person_initials(hit.get("name")),
        "under": person_under(hit, tv),
    }


def scope_rows(searchable, scope):
    """The scope panel's tree, in the same order as the TV app."""
    scope = normalise_scope(scope)
    addon = scope.get("addonKey") or ""
    catalog_type, catalog_id = scope.get("catalogType") or "", scope.get("catalogId") or ""
    rows = [{"kind": "all", "selected": not addon}]
    groups = {}
    for item in searchable or ():
        if not isinstance(item, dict):
            continue
        key = str(item.get("addonKey") or "")
        groups.setdefault(key, []).append(item)
    for key, items in groups.items():
        first = items[0]
        searched = first.get("globalSearch") is not False
        rows.append({"kind": "header", "addonKey": key, "name": str(first.get("addonName") or key), "globalSearch": searched})
        rows.append({"kind": "addon", "addonKey": key, "globalSearch": searched,
                     "selected": addon == key and not catalog_id})
        for item in items:
            rows.append({"kind": "catalog", "addonKey": key, "type": str(item.get("type") or ""),
                         "id": str(item.get("id") or ""), "name": str(item.get("name") or item.get("id") or ""),
                         "globalSearch": searched,
                         "selected": addon == key and catalog_type == str(item.get("type") or "") and catalog_id == str(item.get("id") or "")})
    return rows


def scope_label(scope, searchable, tv):
    scope = normalise_scope(scope)
    if not scope:
        named = tv("tv_global_search_all_addons")
        return named[:1].upper() + named[1:]
    addon = scope["addonKey"]
    found = next((one for one in searchable or () if isinstance(one, dict) and one.get("addonKey") == addon), None)
    addon_name = str((found or {}).get("addonName") or addon)
    if not scope.get("catalogId"):
        return addon_name
    catalog = next((one for one in searchable or () if isinstance(one, dict)
                    and one.get("addonKey") == addon and one.get("type") == scope.get("catalogType")
                    and one.get("id") == scope.get("catalogId")), None)
    if catalog is None:
        return "%s · %s" % (addon_name, scope["catalogId"])
    kind = scope.get("catalogType")
    kind = tv("catalog_type_" + kind) if kind in ("movie", "series") else kind
    return "%s · %s (%s)" % (addon_name, str(catalog.get("name") or catalog.get("id") or ""), kind)


def strip_shown(snapshot_state, sources):
    """The source strip remains while work is unfinished or a source needs attention."""
    return snapshot_state is None or snapshot_state == "partial" or any(
        isinstance(one, dict) and (one.get("retryable") is True or one.get("state") not in ("ready", "exhausted"))
        for one in sources or ()
    )


def strip_text(snapshot, requested, tv, count):
    snapshot = _dict(snapshot)
    sources = [one for one in snapshot.get("sources") or () if isinstance(one, dict)]
    pending = sum(one.get("state") in ("queued", "loading", "indexing") for one in sources)
    unanswered = sum(one.get("state") in ("failed", "timedOut", "unavailable") for one in sources)
    state = snapshot.get("state") if snapshot else None
    if not snapshot or state == "partial":
        return count("tv_global_search_status_loading", max(pending, 1))
    if unanswered:
        return count("search_all_status_failed", unanswered)
    return tv("tv_global_search_status_done")


SOURCE_STATES = {
    "queued": "tv_global_search_state_queued",
    "loading": "tv_global_search_state_loading",
    "ready": "tv_global_search_state_ready",
    "exhausted": "tv_global_search_state_exhausted",
    "stalled": "tv_global_search_state_stalled",
    "failed": "tv_global_search_state_failed",
    "timedOut": "tv_global_search_state_timed_out",
    "indexing": "tv_global_search_state_indexing",
    "unavailable": "tv_global_search_state_unavailable",
}


def source_state_text(state, tv):
    return tv(SOURCE_STATES.get(state, "tv_global_search_state_unavailable"))


def poll_delay(snapshot, complete_since, now):
    if _dict(snapshot).get("state") == "partial":
        return POLL_PARTIAL
    if complete_since is None or now - complete_since <= POLL_SLOW_AFTER:
        return POLL_COMPLETE
    return POLL_SLOW


def failure_delay(attempt):
    attempt = attempt if _whole(attempt) and attempt >= 0 else 0
    return min(FAILED_BASE * (2 ** min(attempt, 4)), FAILED_MAX)


def passing(error):
    """Whether retrying the same request may meet a different answer."""
    if getattr(error, "key", "") in ("err.searchSessionLimit", "err.searchCapacityLimit"):
        return False
    status = getattr(error, "status", 0)
    return status == 0 or status == 408 or status >= 500


def lost(error, has_session):
    status = getattr(error, "status", 0)
    return status == 410 or (status == 404 and bool(has_session))


def person_eligible(query, sources, available):
    return bool(available) and len(str(query or "").strip()) >= 2 and frozenset(sources or ()) != LIBRARY_SOURCES


def legacy_snapshot(answer):
    """One answer from the older add-on-only `/api/search` as a complete global snapshot."""
    items = answer.get("items") if isinstance(answer, dict) and isinstance(answer.get("items"), list) else []
    clusters, seen = [], set()
    for raw in items:
        if not isinstance(raw, dict) or raw.get("type") not in ("movie", "series") or not isinstance(raw.get("id"), str) or not raw["id"]:
            continue
        key = "legacy:%s:%s" % (raw["type"], raw["id"])
        if key in seen:
            continue
        seen.add(key)
        clusters.append({
            "key": key, "kind": raw["type"], "title": str(raw.get("name") or ""), "year": _year(raw.get("year") or raw.get("releaseInfo")),
            "poster": raw.get("poster"), "background": raw.get("background"), "memberKeys": [key],
            "primaryMemberKey": key, "memberCount": 1, "locator": {"kind": "catalog", "type": raw["type"], "id": raw["id"]},
        })
    return {"revision": 0, "state": "complete", "sources": [], "clusters": clusters, "unidentified": [],
            "aliases": [], "limitReached": False}
