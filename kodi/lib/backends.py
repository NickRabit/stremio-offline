"""Where the title page's data and actions come from. There is one page for every title; what differs
between a catalogue title, an own file and a media server's item is answered here."""

import threading
import time
from concurrent.futures import ThreadPoolExecutor

from . import local_model, remote_model, saving_model
from .api import ApiError


def quiet(call, *args):
    """The answer, or None when it failed. A lost sign-in still leaves."""
    try:
        return call(*args)
    except ApiError as error:
        if error.status == 401:
            raise
        return None


class Backend:
    """What the page asks for. Anything not answered here is the client's own."""

    # Whether positions are read one season at a time.
    by_season = False
    # The library version the title was opened from: {"path"} or {"remote", "path", "stableKey"}.
    origin = {}

    def __init__(self, real):
        self.real = real

    def film_series(self, title_id):
        return None

    def extras(self, kind, title_id):
        return {}

    def source_order(self):
        return "addon"

    def source_profiles(self):
        return self.real.source_profiles()

    def settings(self):
        return self.real.settings()

    def season_ratings(self, title_id, season):
        return self.real.season_ratings(title_id, season)

    def still_watching(self):
        return self.real.still_watching()

    def aim(self, card, target):
        """Fills in how `card` plays; False when this version cannot."""
        return True

    def load_season(self, season):
        return True

    def reload(self, season, picked):
        return True

    def following(self, source):
        """The card of the file after `source` in our own library; nothing else has a next file."""
        if not source.get("local"):
            return None
        found = quiet(self.real.library_next, source["id"])
        path = found.get("path") if isinstance(found, dict) else None
        if not isinstance(path, str) or not path:
            return None
        name = found.get("title")
        return {"name": name if isinstance(name, str) and name.strip() else path_name(path), "page": ("file", path)}

    def lists(self):
        return self.real.lists()

    def me(self):
        return self.real.me()

    def create_list(self, name):
        return self.real.create_list(name)

    def lists_containing(self, kind, title_id):
        return self.real.lists_containing(kind, title_id)

    def add_to_list(self, own, kind, title_id, name, origin):
        return self.real.add_to_list(own, kind, title_id, name, origin)

    def remove_from_list(self, own, kind, title_id):
        return self.real.remove_from_list(own, kind, title_id)

    def title_status(self, kind, title_id):
        return self.real.title_status(kind, title_id)

    def save_title_status(self, kind, title_id, status, name=""):
        return self.real.save_title_status(kind, title_id, status, name)

    def follow_by_meta(self, kind, title_id):
        return self.real.follow_by_meta(kind, title_id)

    def follow(self, *args, **more):
        return self.real.follow(*args, **more)

    def update_follow(self, own, patch):
        return self.real.update_follow(own, patch)

    def unfollow(self, own):
        return self.real.unfollow(own)

    def libraries(self):
        return self.real.libraries()

    def download(self, *args, **more):
        return self.real.download(*args, **more)

    def downloads(self):
        return self.real.downloads()

    def settings(self):
        return self.real.settings()

    def addons(self):
        return self.real.addons()

    def stream_sources(self, kind, title_id):
        return self.real.stream_sources(kind, title_id)

    def prepare_bulk(self, body):
        return self.real.prepare_bulk(body)

    def download_bulk(self, body):
        return self.real.download_bulk(body)

    def to_library(self, source=None):
        return None


class CatalogueBackend(Backend):
    """A catalogue title. Its sources come from our library, every media server and every addon."""

    def __init__(self, real, kind, title_id, origin=None, episode=None):
        super().__init__(real)
        self.origin = origin or {}
        self.name = ""
        # The origin is a version of the film, or of this one episode.
        self.own_id = title_id if kind == "movie" else "%s:%d:%d" % ((title_id,) + tuple(episode)) if episode else None
        self.own_key = "%s:%s" % (kind, self.own_id) if self.own_id else None

    def __getattr__(self, name):
        return getattr(self.real, name)

    def film_series(self, title_id):
        return self.real.film_series(title_id)

    def extras(self, kind, title_id):
        return self.real.extras(kind, title_id)

    def source_order(self):
        return self.real.source_order()

    def source_parts(self, kind, source_id):
        return self.real.source_parts(kind, source_id, self.name, self.origin.get("remote") if source_id == self.own_id else None)

    def progress(self, key):
        """The title's own position, else the one the media server's version carries itself."""
        known, remote = self.real.progress(key), self.origin.get("remote")
        if isinstance(known, dict) or key != self.own_key or not remote or not remote.get("itemId"):
            return known
        state = quiet(self.real.remote_state, remote["libraryId"], remote["itemId"])
        if not isinstance(state, dict) or state.get("watched") is True or not state.get("position"):
            return known
        if remote.get("mediaSourceId") and state.get("mediaSourceId") not in (None, remote["mediaSourceId"]):
            return known
        return {"position": state["position"], "duration": state.get("duration") or 0, "updatedAt": state.get("updatedAt") or ""}


class FileBackend(Backend):
    """One of our files that no catalogue knows."""

    def __init__(self, real, path, card):
        super().__init__(real)
        self.path, self.card, self.key = path, card, "file:" + path

    def meta(self, kind, title_id):
        return {"name": self.card.get("name") or path_name(self.path), "releaseInfo": str(self.card.get("year") or ""),
                "poster": self.card.get("poster") or "", "background": self.card.get("wide") or self.card.get("poster") or ""}

    def progress(self, key):
        return self.real.progress(self.key)

    def watched(self, kind, title_id):
        known = self.real.progress(self.key) or {}
        position, duration = known.get("position") or 0, known.get("duration") or 0
        return {"enabled": True, "watched": bool(duration and position / duration >= 0.94)}

    def mark_watched(self, kind, title_id, wanted, season=None, episode=None):
        if wanted:
            self.real.save_progress({"key": self.key, "path": self.path, "title": self.meta(kind, title_id)["name"], "position": 1, "duration": 1, "final": True})
        else:
            self.real.forget_progress([self.key])
        return {"enabled": True, "watched": bool(wanted)}

    def saved_titles(self):
        """Nobody tells whether a single file has a star, so the page shows none."""
        return None

    def source_parts(self, kind, source_id):
        return [lambda: [dict(self.real.library_source(self.path), kind="library", playable=True, localPath=self.path)]]

    def aim(self, card, target):
        card["target"], card["progressKey"], card["series"] = ("file", self.path), self.key, None
        return True


def path_name(path):
    return local_model.VIDEO.sub("", path.rsplit("/", 1)[-1])


class RemoteView:
    """One remote film or series, and the episode states the title page is showing."""

    def __init__(self, client, library_id, item_id, items=None):
        """`items` are answers already read, by id; each is used once."""
        self.client, self.library_id, self.item_id, self.items = client, library_id, item_id, dict(items or {})
        self.alive = lambda: True
        self.fetch_lock = threading.Lock()
        self.kept = {}
        self.episodes, self.by_pair, self.states = [], {}, {}
        self.subject = self.subject_state = self.opened = self.wanted = self.season = None
        self.kind = self.title_id = ""

    def load(self):
        """True when the item is ready, None when it cannot be shown, False when the page has gone."""
        self.episodes, self.by_pair, self.states = [], {}, {}
        self.subject = self.subject_state = self.opened = self.wanted = self.season = None
        self.kind = self.title_id = ""
        item = self._item(self.item_id)
        if item is False:
            return False
        if not isinstance(item, dict) or not item.get("id") or item.get("type") not in ("movie", "series", "season", "episode"):
            return None
        if item.get("type") == "movie":
            self.subject, self.kind, self.title_id = item, "movie", item["id"]
            return self._keep_subject(item["id"])
        if item.get("type") == "series":
            series = item
        else:
            self.opened = item
            series_id = item.get("seriesId")
            if series_id in (None, ""):
                return None
            series = self._item(series_id)
            if series is False:
                return False
            if not isinstance(series, dict) or series.get("type") != "series" or not series.get("id"):
                return None
        self.subject, self.kind, self.title_id = series, "series", series["id"]
        if not self._keep_subject(series["id"]) or not self._all_episodes():
            return False
        season = self._opened_season()
        resumed = None
        if season is None and not self.opened:
            try:
                pair = remote_model.resumed(self.client.remote_resume(), self.library_id, self.by_pair)
            except ApiError as error:
                if error.status == 401:
                    raise
                pair = None
            if pair:
                resumed = season = pair
        if season is not None and not self.load_season(season):
            return False
        self.wanted = self._wanted() or resumed
        extra = self.by_pair.get(self.wanted) if self.wanted else None
        if extra and extra not in self.states:
            state = self._one(extra)
            if state is False:
                return False
            if isinstance(state, dict):
                self.states[extra] = state
        return self.alive() or False

    def load_season(self, season, replace=False):
        ids = [episode["id"] for episode in self.episodes if episode.get("season") == season]
        if not self._fetch(ids, replace):
            return False
        self.season = season
        return bool(self.alive())

    def reload_subject(self):
        state = self._one(self.title_id)
        if state is False:
            return False
        if isinstance(state, dict):
            self.subject_state = state
        return True

    def _keep_subject(self, item_id):
        # A failure stops the page: without its position a film would start over and lose it.
        state = self.client.remote_state(self.library_id, item_id)
        if not self.alive():
            return False
        self.subject_state = state if isinstance(state, dict) else None
        return True

    def _item(self, item_id):
        item = self.items.pop(item_id, None) or self.client.remote_item(self.library_id, item_id)
        if not self.alive():
            return False
        return item

    def _one(self, item_id):
        with self.fetch_lock:
            if not self.alive():
                return False
            try:
                state = self.client.remote_state(self.library_id, item_id)
            except ApiError as error:
                if error.status == 401:
                    raise
                return None
            if not self.alive():
                return False
            return state if isinstance(state, dict) else None

    def _all_episodes(self):
        cursor, seen = None, set()
        while self.alive():
            page = self.client.remote_episodes(self.library_id, self.title_id, cursor)
            if not self.alive():
                return False
            items = page.get("items") if isinstance(page, dict) else None
            fresh = []
            for item in items or []:
                if not isinstance(item, dict) or item.get("type") != "episode":
                    continue
                item_id = item.get("id")
                if item_id in (None, "") or item_id in seen:
                    continue
                if not remote_model._whole(item.get("season")) or not remote_model._whole(item.get("episode")):
                    continue
                seen.add(item_id)
                pair = (item["season"], item["episode"])
                if pair not in self.by_pair:
                    self.by_pair[pair] = item_id
                    fresh.append(item)
            self.episodes.extend(fresh)
            before, cursor = cursor, page.get("cursor") if isinstance(page, dict) else None
            if not cursor or cursor == before:
                return True
        return False

    def _opened_season(self):
        opened = self.opened if isinstance(self.opened, dict) else None
        if opened and opened.get("type") in ("episode", "season") and remote_model._whole(opened.get("season")):
            return opened["season"]
        return None

    def _wanted(self):
        opened = self.opened if isinstance(self.opened, dict) else None
        if not opened:
            return None
        season, episode = opened.get("season"), opened.get("episode")
        if opened.get("type") == "episode" and remote_model._whole(season) and remote_model._whole(episode):
            return season, episode
        if opened.get("type") == "season" and remote_model._whole(season):
            return remote_model.next_in_season(self.episodes, self.states, season)
        return None

    def _fetch(self, ids, replace):
        pending = [item_id for item_id in ids if item_id and (replace or item_id not in self.states)]
        with self.fetch_lock:
            while pending:
                if not self.alive():
                    return False
                batch, pending, asked = pending[:6], pending[6:], time.monotonic()
                pool = ThreadPoolExecutor(max_workers=6)
                futures = [pool.submit(self._read, item_id) for item_id in batch]
                try:
                    for future in futures:
                        item_id, state, error = future.result()
                        if isinstance(error, ApiError) and error.status == 401:
                            raise error
                        if not self.alive():
                            return False
                        if error is None and isinstance(state, dict) and self.kept.get(item_id, 0) < asked:
                            self.states[item_id] = state
                finally:
                    unfinished = any(not future.done() for future in futures)
                    pool.shutdown(wait=not unfinished, cancel_futures=unfinished)
        return bool(self.alive())

    def _read(self, item_id):
        if not self.alive():
            return item_id, None, None
        try:
            return item_id, self.client.remote_state(self.library_id, item_id), None
        except ApiError as error:
            return item_id, None, error
        except Exception as error:
            return item_id, None, error


class RemoteBackend(Backend):
    """A Jellyfin, Emby or Plex title no catalogue knows: everything comes from that server."""

    by_season = True

    def __init__(self, real, view):
        super().__init__(real)
        self.view = view

    def meta(self, kind, title_id):
        made = remote_model.meta(self.view.subject, self.view.episodes)
        length = remote_model.minutes(self.view.subject)
        if length:
            made["runtime"] = "%d min" % length
        return made

    def extras(self, kind, title_id):
        imdb = remote_model.imdb_id(self.view.subject)
        if not imdb:
            return {}
        return self.real.extras(kind, imdb)

    def film_series(self, title_id):
        return None

    def positions(self):
        if self.view.kind != "series" or self.view.season is None:
            return []
        return remote_model.position_rows(self.view.title_id, self.view.episodes, self.view.states, self.view.season)

    def progress(self, key):
        if self.view.kind == "movie":
            return remote_model.movie_progress(self.view.subject_state)
        pair = remote_model.pair_of(self.view.title_id, key)
        item_id = self.view.by_pair.get(pair) if pair else None
        if not item_id:
            return None
        if item_id not in self.view.states:
            state = self.view._one(item_id)
            if state is False:
                return None
            if isinstance(state, dict):
                self.view.states[item_id] = state
        return remote_model.episode_progress(self.view.states.get(item_id))

    def watched(self, kind, title_id):
        movie = self.view.subject_state if self.view.kind == "movie" else None
        return remote_model.watched_view(self.view.episodes, self.view.states, movie)

    def mark_watched(self, kind, title_id, wanted, season=None, episode=None):
        if kind == "movie":
            item_id = self.view.title_id
        else:
            item_id = self.view.by_pair.get((season, episode))
        if not item_id:
            raise ApiError(404, "missing", "missing")
        if wanted:
            patch = {"watched": True}
        else:  # The place goes as well: near the end it alone would count as watched.
            known = self.view.subject_state if kind == "movie" else self.view.states.get(item_id)
            patch = {"position": 0, "duration": 0, "final": True}
            if (known or {}).get("watched") is True:
                patch["watched"] = False
        state = self.real.save_remote_state(self.view.library_id, item_id, patch)
        self._keep(item_id, patch, state, kind == "movie")
        return self.watched(kind, title_id)

    def saved_titles(self):
        if (self.view.subject_state or {}).get("favorite") is True:
            return [{"key": "%s:%s" % (self.view.kind, self.view.title_id)}]
        return []

    def save_title(self, kind, title_id, name, poster, wanted):
        patch = {"favorite": bool(wanted)}
        state = self.real.save_remote_state(self.view.library_id, self.view.title_id, patch)
        base = dict(self.view.subject_state or {})
        base.update(state if isinstance(state, dict) else patch)
        self.view.subject_state = base
        return state

    def to_library(self, source=None):
        if self.view.kind == "series":
            raw = source.get("raw") if isinstance(source, dict) and isinstance(source.get("raw"), dict) else {}
            remote = raw.get("remoteItem") if isinstance(raw.get("remoteItem"), dict) else {}
            selected = None
            if remote.get("libraryId") == self.view.library_id and remote.get("itemId"):
                episode = next((one for one in self.view.episodes if one.get("id") == remote["itemId"]), None)
                if isinstance(episode, dict):
                    selected = {
                        "kind": "native",
                        "subject": saving_model.native_copy_subject(
                            episode, self.view.subject, series_name=self.view.subject.get("name")),
                        "item_id": episode["id"],
                        "source_id": raw.get("sourceId"),
                        "raw": raw,
                        "all_versions": True,
                    }
            origin = {
                "libraryId": self.view.library_id,
                "seriesItemId": self.view.title_id,
            }
            if raw:
                origin["libraryName"] = raw.get("libraryName") or ""
                origin["provider"] = raw.get("provider") or ""
            return {
                "kind": "series", "title": str(self.view.subject.get("name") or ""),
                "origin": origin, "selected": selected,
            }
        if self.view.kind != "movie" or not isinstance(source, dict) or not source.get("queue"):
            return None
        raw = source.get("raw") if isinstance(source.get("raw"), dict) else {}
        remote = raw.get("remoteItem") if isinstance(raw.get("remoteItem"), dict) else {}
        if remote.get("libraryId") != self.view.library_id:
            return None
        return {
            "kind": "native",
            "subject": saving_model.native_copy_subject(self.view.subject),
            "item_id": self.view.title_id,
            "source_id": raw.get("sourceId"),
            "raw": raw,
            "all_versions": False,
        }

    def source_parts(self, kind, source_id):
        if kind == "movie":
            item_id = self.view.title_id
        else:
            pair = remote_model.tail_pair(source_id)
            item_id = self.view.by_pair.get(pair) if pair else None
        return [lambda: self.real.remote_sources(self.view.library_id, item_id)] if item_id else []

    def source_order(self):
        return self.real.source_order()

    def aim(self, card, target):
        item = self.view.title_id if self.view.kind == "movie" else self.view.by_pair.get((target["season"], target["episode"]))
        if not item:
            return False
        card["target"] = ("remote", self.view.library_id, item)
        return True

    def load_season(self, season):
        return self.view.load_season(season)

    def reload(self, season, picked):
        """Reads the states on screen again; False when the page has gone."""
        if not self.view.reload_subject():
            return False
        if self.view.kind == "series" and season is not None:
            if not self.view.load_season(season, replace=True):
                return False
            if picked and picked[0] != season and not self.view._fetch([self.view.by_pair.get(picked)], True):
                return False
        return True

    def _keep(self, item_id, patch, state, movie):
        if movie:
            base = dict(self.view.subject_state or {})
            base.update(state if isinstance(state, dict) else patch)
            self.view.subject_state = base
            return
        # An answer asked for before this change is older than it.
        self.view.kept[item_id] = time.monotonic()
        base = dict(self.view.states.get(item_id) or {})
        base.update(state if isinstance(state, dict) else patch)
        self.view.states[item_id] = base


def own_page(card):
    """The library version a card stands for, as a page: ("remote", library, item), ("file", path) or None."""
    page, origin = card.get("page"), card.get("origin") or {}
    if isinstance(page, (tuple, list)) and page and page[0] in ("remote", "file"):
        return tuple(page)
    remote = origin.get("remote") or {}
    if remote.get("libraryId") and remote.get("itemId"):
        return "remote", remote["libraryId"], remote["itemId"]
    return ("file", origin["path"]) if origin.get("path") else None


class Found:
    """What a card opens: the backend, the title and the episode to begin with."""

    def __init__(self, backend, kind, title_id, wanted=None):
        self.backend, self.kind, self.title_id, self.wanted = backend, kind, title_id, wanted
        self.season = None


def resolve(client, card, alive, own=False):
    """A `Found`, None when there is nothing to show, False when the page has gone. `own` skips the
    catalogue, for a title it could not answer for."""
    opened, page = card.get("open"), own_page(card)
    if opened and not own:
        wanted = (opened.get("season"), opened.get("episode"))
        wanted = wanted if all(isinstance(one, int) and not isinstance(one, bool) for one in wanted) else None
        return Found(CatalogueBackend(client, opened.get("type"), opened.get("id"), card.get("origin"), wanted), opened.get("type"), opened.get("id"), wanted)
    if not page:
        return None
    if page[0] == "file":
        return _file(client, card, page[1], own)
    return _remote(client, page[1], page[2], alive, own)


def _file(client, card, path, own):
    info = {} if own else quiet(client.library_title, path) or {}
    title = local_model.given_title(info)
    if not title:
        return Found(FileBackend(client, path, card), "movie", "local:" + path)
    wanted = remote_model.tail_pair(info.get("videoId")) if title["type"] == "series" else None
    return Found(CatalogueBackend(client, title["type"], title["id"], {"path": path}, wanted), title["type"], title["id"], wanted)


def _remote(client, library_id, item_id, alive, own):
    items = {}
    if not own:
        item = client.remote_item(library_id, item_id)
        if not alive():
            return False
        item = item if isinstance(item, dict) else {}
        items[item_id] = item
        subject = item
        if item.get("type") in ("episode", "season") and item.get("seriesId"):
            subject = client.remote_item(library_id, item["seriesId"])
            if not alive():
                return False
            items[item["seriesId"]] = subject
        title_id = remote_model.identity(subject)
        if title_id and _catalogue_open(client):
            kind = "movie" if item.get("type") == "movie" else "series"
            wanted = remote_model.pair(item) if item.get("type") == "episode" else None
            origin = {"remote": {"libraryId": library_id, "itemId": item_id if kind == "movie" or wanted else "", "mediaSourceId": None}}
            if item.get("type") == "series":
                wanted, origin = _under_way(client, library_id, title_id, wanted, origin)
            found = Found(CatalogueBackend(client, kind, title_id, origin, wanted), kind, title_id, wanted)
            if item.get("type") == "season":
                found.season = item.get("season")
            return found
    view = RemoteView(client, library_id, item_id, items)
    view.alive = alive
    loaded = view.load()
    if not alive():
        return False
    return Found(RemoteBackend(client, view), view.kind, view.title_id, view.wanted) if loaded else loaded


def _catalogue_open(client):
    """A child account may have the libraries only."""
    who = quiet(client.me)
    return not (isinstance(who, dict) and who.get("child") and not who.get("catalogue"))


def _under_way(client, library_id, title_id, wanted, origin):
    """The episode the account has in progress on that server, unless the title has a newer one."""
    for card in quiet(client.remote_resume) or []:
        named = card.get("identity") if isinstance(card, dict) else None
        pair = remote_model.pair(card) if named else None
        if not pair or card.get("libraryId") != library_id or named.get("type") != "series" or named.get("id") != title_id:
            continue
        mine = [one for one in quiet(client.positions) or [] if isinstance(one, dict) and str(one.get("key") or "").startswith("series:%s:" % title_id)]
        if any(str(one.get("updatedAt") or "") >= str(card.get("updatedAt") or "") for one in mine):
            break
        return pair, {"remote": {"libraryId": library_id, "itemId": card.get("itemId") or "", "mediaSourceId": card.get("mediaSourceId")}}
    return wanted, origin
