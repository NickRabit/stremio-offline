"""Libraries of Jellyfin, Emby and Plex, and one film or series from them."""

import threading
import time
from concurrent.futures import ThreadPoolExecutor

import xbmc

from . import model, remote_model, title_model
from .api import ApiError
from .browse import FIRST, GridPage
from .browse_model import near_end
from .shell import say, text
from .title import TitlePage


class RemoteLibraryPage(GridPage):
    def __init__(self, *args, **about):
        card = about.pop("card", {})
        super().__init__(*args, **about)
        self.card = card if isinstance(card, dict) else {}
        page = self.card.get("page") if isinstance(self.card.get("page"), (tuple, list)) else ()
        self.library = page[1] if len(page) > 1 and isinstance(page[1], dict) else {}
        self.parent = self.card.get("parent")
        self.titles = True
        self.cursor = None
        self.seen = set()
        self.done = True

    def start(self):
        self.titles = remote_model.opening_titles(self.library, self.parent)
        self._reload()

    def _heading(self):
        if self.parent:
            return str(self.card.get("name") or "")
        return str(self.library.get("name") or self.card.get("name") or "")

    def _label(self):
        if remote_model.reloads(self.library, self.parent):
            return text(32021)
        return text(32082 if self.titles else 32081)

    def _reload(self):
        self.fresh()
        self._clear()
        self.cursor = None
        self.seen = set()
        self.done = False
        self.setProperty("heading", self._heading())
        self.setProperty("first", self._label())
        self.setProperty("second", "")
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        self._claim()
        self.work(self._load)

    def _toggle(self):
        if not remote_model.reloads(self.library, self.parent):
            self.titles = not self.titles
        self._reload()

    def retry(self):
        self._reload()

    def onClick(self, control):
        if control == FIRST:
            self._toggle()
        else:
            super().onClick(control)

    def moved(self):
        if self._busy or self.done:
            return
        if near_end(self._place(), len(self.cards)):
            if self._claim():
                self.work(self._more)

    def _load(self, turn):
        try:
            self._pages(turn, True)
        finally:
            self._release(turn)

    def _more(self, turn):
        try:
            if not self.done:
                self._pages(turn, False)
        finally:
            self._release(turn)

    def _pages(self, turn, first):
        while self.current(turn) and not self.done:
            try:
                page = self.client.remote_page(self.library.get("id"), self.titles, None if self.titles else self.parent, self.cursor)
            except ApiError as error:
                if error.status == 401 or first:
                    raise
                return
            if not self.current(turn):
                return
            items = page.get("items") if isinstance(page, dict) else None
            cursor = page.get("cursor") if isinstance(page, dict) else None
            fresh = []
            with self.lock:
                if not self.current(turn):
                    return
                for card in remote_model.cards(items, self.library):
                    if card["id"] in self.seen:
                        continue
                    self.seen.add(card["id"])
                    fresh.append(card)
                if fresh:
                    self._add_cards(fresh)
            if first:
                self.setProperty("note", "" if self.cards else text(32076))
                self.setProperty("state", "ready")
                self.focus_list()
                first = False
            if not cursor or cursor == self.cursor:
                self.done = True
                return
            self.cursor = cursor
            if not near_end(self._place(), len(self.cards)):
                return


class RemoteView:
    """One remote film or series, and the episode states the title page is showing."""

    def __init__(self, client, library_id, item_id):
        self.client, self.library_id, self.item_id = client, library_id, item_id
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
        if season is None and not self.opened:
            try:
                pair = remote_model.resumed(self.client.remote_resume(), self.library_id, self.by_pair)
            except ApiError as error:
                if error.status == 401:
                    raise
                pair = None
            season = pair[0] if pair else None
        if season is not None and not self.load_season(season):
            return False
        self.wanted = self._wanted()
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
        item = self.client.remote_item(self.library_id, item_id)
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


class RemoteClient:
    """The methods `TitlePage` calls, answered from one remote item."""

    def __init__(self, real, view):
        self.real, self.view = real, view

    def meta(self, kind, title_id):
        made = remote_model.meta(self.view.subject, self.view.episodes)
        length = remote_model.minutes(self.view.subject)
        if length:
            made["runtime"] = text(32049) % length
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
        patch = {"watched": bool(wanted)}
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

    def source_parts(self, kind, source_id):
        if kind == "movie":
            item_id = self.view.title_id
        else:
            pair = remote_model.tail_pair(source_id)
            item_id = self.view.by_pair.get(pair) if pair else None
        return [lambda: self.real.remote_sources(self.view.library_id, item_id)] if item_id else []

    def source_order(self):
        return "addon"

    def still_watching(self):
        return self.real.still_watching()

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


class RemoteTitlePage(TitlePage):
    def __init__(self, *args, **about):
        card = about.get("card") if isinstance(about.get("card"), dict) else {}
        page = card.get("page") if isinstance(card.get("page"), (tuple, list)) else ()
        super().__init__(*args, **about)
        self.library_id = page[1] if len(page) > 1 else ""
        self.item_id = page[2] if len(page) > 2 else ""
        self.real = self.client
        self.view = RemoteView(self.real, self.library_id, self.item_id)
        self.client = RemoteClient(self.real, self.view)

    def _ready(self, turn):
        self.view.alive = lambda: self.current(turn)
        loaded = self.view.load()
        if not self.current(turn):
            return False
        if loaded is None:
            self.failed(text(32053))
            return False
        if not loaded:
            return False
        self.kind, self.title_id, self.wanted = self.view.kind, self.view.title_id, self.view.wanted
        self.setProperty("kind", self.kind)
        return True

    def _arrange(self, raws, order):
        return remote_model.attach(raws, model.arrange(raws or [], None))

    def _follow(self, sources, before, stable):
        return sources[0] if sources else None

    def _show_ready(self, turn):
        if self.kind == "series" and not self._align_season(turn):
            return
        super()._show_ready(turn)

    def _align_season(self, turn):
        """The season on screen can move once the states of the first guess are known."""
        for _ in range(6):
            if not self.current(turn):
                return False
            self._recompute_next(self.wanted)
            season = self.next_episode[0] if self.next_episode else self.view.season
            if season is None or season == self.view.season:
                return True
            self.view.alive = lambda: self.current(turn)
            if not self.view.load_season(season):
                return False
            self.positions = self.client.positions()
            self.watched = self.client.watched(self.kind, self.title_id)
        return self.current(turn)

    def _target(self, episode=None):
        target = super()._target(episode)
        if not target:
            return None
        if self.kind == "movie":
            target["item"] = self.view.title_id
        else:
            target["item"] = self.view.by_pair.get((target["season"], target["episode"]))
        return target

    def _start_chosen(self, target, source, start, position=None):
        if not target.get("item"):
            say(text(32026))
            return
        card = title_model.play_card(
            self.kind, self.title_id, target["name"], target["poster"], position,
            season=target["season"], episode=target["episode"], episode_name=target["episode_name"])
        card["target"] = ("remote", self.library_id, target["item"])
        self._last = (target["season"], target["episode"], source)
        self.session.play(card, chosen=source, start=start, after=self.played)

    def _refresh(self, turn):
        self.view.alive = lambda: self.current(turn)
        if not self.view.reload_subject():
            return
        if self.kind == "series" and self._season_shown is not None:
            if not self.view.load_season(self._season_shown, replace=True):
                return
            picked = self._picked
            if picked and picked[0] != self._season_shown and not self.view._fetch([self.view.by_pair.get(picked)], True):
                return
        if self.current(turn):
            super()._refresh(turn)

    def _season_changed(self, turn):
        xbmc.sleep(50)
        if not self.current(turn) or self.getFocusId() != 70:
            return
        after = self.getControl(70).getSelectedPosition()
        seasons = title_model.seasons(self.meta or {})
        if not 0 <= after < len(seasons):
            return
        season = seasons[after]
        if season == self._season_shown:
            return
        self.view.alive = lambda: self.current(turn)
        if not self.view.load_season(season):
            return
        if not self.current(turn) or self.getFocusId() != 70:
            return
        again = self.getControl(70).getSelectedPosition()
        if not 0 <= again < len(seasons) or seasons[again] != season:
            return
        self.positions = self.client.positions()
        self.watched = self.client.watched(self.kind, self.title_id)
        super()._season_changed(turn)
