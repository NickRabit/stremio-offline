"""One title: what it is, how to play it and what is related to it."""

import re
import threading
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import date

import xbmc
import xbmcgui

from . import backends, labels, model, stream, title_extras, title_model
from .api import ApiError
from .page import RETRY, RowsPage
from .shell import BACK, MENU, comma, explain, language, language_name, say, say_date, text, tv
from .side import option
from .sources import Search, enough
from .title_actions import TitleActions

YOUTUBE = "plugin.video.youtube"
FILTERS = (("sort", "Sort", "common_sorting"), ("addon", "Addon", "sources_addon"), ("language", "Language", "auth_language"))
BADGES = {"local": "FFFF7A5C", "remote": "FFFF7A5C", "http": "FF46D08C"}


class TitlePage(TitleActions, RowsPage):
    def __init__(self, *args, **about):
        card = about.pop("card", {})
        # Whether the film starts by itself once its sources are known.
        self.autoplay = about.pop("autoplay", False)
        super().__init__(*args, **about)
        self.real = self.client
        self.card = card if isinstance(card, dict) else {}
        opened = self.card.get("open") if isinstance(self.card.get("open"), dict) else {}
        self.kind = opened.get("type") or ""
        self.title_id = opened.get("id") or ""
        self.people, self.videos = [], []
        self.wanted = self.season_wanted = None
        self.card_name = str(self.card.get("name") or "")
        self.meta = None
        self.extras = None
        self.film_series = None
        self.positions = None
        self.watched = None
        self.next_episode = None
        self.sources = []
        self._shown = False
        self._rows_done = False
        self._season_shown = None
        self._episode_signature = None
        self._panel_target = None
        self._panel_start = 0
        self._lock = threading.Lock()
        self._starting = None
        self._refreshing_turn = None
        self._refresh_again = False
        self._season_lock = threading.RLock()
        self._panel_lock = threading.RLock()
        self._last = None
        self._searches = {}
        # The episode the person chose; without one the page offers the next to watch. `_picks`
        # counts the choices, so work begun for an earlier one can tell it is late.
        self._picked = None
        self._picks = 0
        self._picked_position = None
        self._reads = 0
        self._raw_sources = []
        self._source_order = ""
        self._source_profiles = []
        self._source_filters = {"sort": "", "addon": "", "language": ""}
        self._source_choices = {}
        self.status = self.follow = None
        self._account = {}
        self._status_known = self._follow_known = False

    def start(self):
        self.load()

    def load(self):
        turn = self.fresh()
        self.clear_rows()
        for control in (70, 71, 72, 73, 80):
            self.getControl(control).reset()
        for name in ("problem", "next", "about", "resume", "star", "mark", "panel", "panelState", "bar", "watched",
                     "count", "eyebrow", "status", "statusOn", "statusText", "follow", "followOn", "followText",
                     "library", "libraryText", "list", "listText", "original", "announced", "people", "videos", "filterSort", "filterCount",
                     *("pill%d" % at for at in range(8))):
            self.clearProperty(name)
        self.meta = None
        self.extras = None
        self.film_series = None
        self.positions = None
        self.watched = None
        self.next_episode = None
        self.sources = []
        self._shown = False
        self._rows_done = False
        self._season_shown = None
        self._episode_signature = None
        self._panel_target = None
        self._picked = None
        self._picked_position = None
        self._raw_sources = []
        self._source_order = ""
        self._source_profiles = []
        self._source_filters = {"sort": "", "addon": "", "language": ""}
        self._source_choices = {}
        self.status = self.follow = None
        self._account = {}
        self._status_known = self._follow_known = False
        self.setProperty("kind", self.kind)
        self.setProperty("state", "loading")
        self.setProperty("count", tv("sources_heading"))
        self._show_name(self.card_name)
        self.setProperty("facts", self._card_year())
        self.setProperty("play", tv("player_play"))
        self._set_backdrop(self.card.get("wide") or self.card.get("poster"))
        self.work(self._load, False)
        return turn

    def _card_year(self):
        year = self.card.get("year")
        if year not in (None, ""):
            return str(year)
        last = str(self.card.get("under") or "").rsplit(" · ", 1)[-1]
        return last if re.fullmatch(r"(?:19|20)\d{2}", last) else ""

    def _set_backdrop(self, address):
        item = xbmcgui.ListItem("", offscreen=True)
        control = self.getControl(60)
        control.reset()
        control.addItems([item])
        self.session.art.put(item, "card", address)

    @staticmethod
    def _optional(call, *args):
        try:
            return True, call(*args)
        except ApiError as error:
            if error.status == 401:
                raise
            return False, None

    def _positions(self):
        """The whole list names one episode of a series and only the newest titles, so a film asks for its own."""
        if self.kind == "movie":
            key = "movie:%s" % self.title_id
            known = self.client.progress(key)
            return [{**known, "key": key}] if isinstance(known, dict) else []
        return self.client.positions()

    def _known_position(self, key):
        picked = [self._picked_position] if self._picked_position else []
        return title_model.position_of((self.positions or []) + picked, key)

    def _position(self, key):
        known = self._known_position(key)
        if known or self.kind == "movie":
            return known
        ok, known = self._optional(self.client.progress, key)
        return known if ok and isinstance(known, dict) else None

    def _resolve(self, turn, own):
        """Finds out what the card stands for. False when there is nothing to go on with."""
        found = backends.resolve(self.real, self.card, lambda: self.current(turn), own)
        if not self.current(turn) or found is False:
            return False
        if found is None:
            self.failed(text(32053))
            return False
        self.client, self.kind, self.title_id, self.wanted, self.season_wanted = found.backend, found.kind, found.title_id, found.wanted, found.season
        self.setProperty("kind", self.kind)
        self.setProperty("eyebrow", tv("catalog_type_" + self.kind).upper())
        return True

    def _load(self, turn, own):
        """`own` shows the library's own title, for one the catalogue could not answer for."""
        if not self._resolve(turn, own):
            return
        pool = ThreadPoolExecutor(max_workers=6)
        jobs = {
            pool.submit(self.client.meta, self.kind, self.title_id): "meta",
            pool.submit(self._optional, self.client.extras, self.kind, self.title_id): "extras",
            pool.submit(self._optional, self._positions): "positions",
            pool.submit(self._optional, self.client.watched, self.kind, self.title_id): "watched",
            pool.submit(self._optional, self.client.saved_titles): "saved",
            pool.submit(self._optional, self.client.me): "account",
            pool.submit(self._optional, self.client.title_status, self.kind, self.title_id): "status",
        }
        if self.kind == "movie":
            jobs[pool.submit(self._optional, self.client.film_series, self.title_id)] = "film_series"
        if self.kind == "series":
            jobs[pool.submit(self._optional, self.client.follow_by_meta, self.kind, self.title_id)] = "follow"
        core = set()
        row_parts = set()
        try:
            while jobs and self.current(turn):
                ready, _ = wait(jobs, return_when=FIRST_COMPLETED)
                for future in ready:
                    name = jobs.pop(future)
                    if not self.current(turn):
                        return
                    try:
                        if name == "meta":
                            data = future.result()
                        else:
                            ok, data = future.result()
                    except ApiError as error:
                        if name == "meta" and error.status != 401:
                            if not own and backends.own_page(self.card):
                                self.work(self._load, True)
                            else:
                                self.failed(text(32053))
                            return
                        raise

                    if name == "meta":
                        if not isinstance(data, dict):
                            self.failed(text(32053))
                            return
                        self.meta = data
                        self.client.name = str(data.get("name") or self.card_name)
                        self._show_meta(data)
                        core.add(name)
                    elif name == "positions":
                        self.positions = data if ok and isinstance(data, list) else None
                        core.add(name)
                    elif name == "watched":
                        self.watched = data if ok and isinstance(data, dict) else None
                        core.add(name)
                    elif name == "extras":
                        self.extras = data if ok and isinstance(data, dict) else None
                        row_parts.add(name)
                        if ok and self.meta is not None:
                            self._update_texts()
                            self._show_around()
                    elif name == "saved":
                        if ok:
                            self._show_star(data)
                    elif name == "account":
                        self._account = data if ok and isinstance(data, dict) else {}
                        self._show_actions()
                        self._show_follow()
                    elif name == "status":
                        self._status_known = True
                        self.status = data if ok and isinstance(data, dict) else None
                        self._show_status()
                    elif name == "follow":
                        self._follow_known = True
                        self.follow = data if ok and isinstance(data, dict) else None
                        self._show_follow()
                    elif name == "film_series":
                        self.film_series = data if ok and isinstance(data, dict) else None
                        row_parts.add(name)

                    if not self.current(turn):
                        return
                    if core == {"meta", "positions", "watched"} and not self._shown:
                        self._show_ready(turn)
                    needed = {"extras", "film_series"} if self.kind == "movie" else {"extras"}
                    if not self._rows_done and needed <= row_parts and self.current(turn):
                        self._rows_done = True
                        for row in title_model.related_rows(self.extras, self.film_series, tv("detail_related")):
                            if not self.current(turn):
                                return
                            self.append_row(row)
        finally:
            unfinished = any(not future.done() for future in jobs)
            pool.shutdown(wait=not unfinished and self.current(turn), cancel_futures=unfinished)

    def _show_name(self, name):
        self.setProperty("name", name)
        self.setProperty("size", labels.name_size(name))

    def _show_meta(self, meta):
        self._show_name(str(meta.get("name") or self.card_name))
        self._update_texts()
        self.setProperty("about", str(meta.get("description") or ""))
        self._set_backdrop(meta.get("background") or meta.get("poster")
                           or self.card.get("wide") or self.card.get("poster"))

    def _update_texts(self):
        """The lines under the name. A score has its own pill, so the facts do not repeat it."""
        if self.meta is None:
            return
        scores = title_extras.pills(self.extras, self.meta.get("imdbRating"), comma())
        for at in range(8):
            self.setProperty("pill%d" % at, scores[at] if at < len(scores) else "")
        self.setProperty("facts", labels.facts({**self.meta, "imdbRating": None}, tv, year_known=self._card_year()))
        self.setProperty("original", title_extras.original(self.extras, self.meta.get("name"), language(), tv, language_name))
        self.setProperty("announced", title_extras.announced(self.extras, tv, say_date))

    def _show_around(self):
        """The people and the videos. A video needs Kodi's YouTube add-on, so without it none is offered."""
        self.people = title_extras.people(self.extras, tv)
        self.videos = title_extras.videos(self.extras, tv) if xbmc.getCondVisibility("System.AddonIsEnabled(%s)" % YOUTUBE) else []
        self.setProperty("peopleHint", tv("person_hint_tv" if any(one["id"] for one in self.people) else "detail_people_hint_tv"))
        for own, name, found, picture in ((72, "people", self.people, "photo"), (73, "videos", self.videos, "thumbnail")):
            items = []
            for one in found:
                item = xbmcgui.ListItem(one["name"], one["under"], offscreen=True)
                item.setProperty("initials", one.get("initials", ""))
                items.append(item)
            control = self.getControl(own)
            control.reset()
            control.addItems(items)
            for item, one in zip(items, found):
                self.session.art.put(item, "card", one[picture])
            self.setProperty(name, "1" if found else "")

    def _show_star(self, data):
        if not isinstance(data, list):
            return
        key = "%s:%s" % (self.kind, self.title_id)
        wanted = any(isinstance(one, dict) and one.get("key") == key for one in data)
        self._write_star(wanted)

    def _write_star(self, wanted):
        self.setProperty("star", tv("detail_action_favorite"))
        self.setProperty("starred", "1" if wanted else "")

    def _show_ready(self, turn):
        if not self.current(turn):
            return
        if self.client.by_season and not self._align_season(turn):
            return
        self._shown = True
        if self.kind == "series":
            if self.season_wanted is not None:
                self.wanted = title_model.next_in(self.meta or {}, self.watched or {}, self.season_wanted)
            self._picked, self.wanted = self.wanted, None
            self._recompute_next()
            self._fill_seasons(turn)
        self._update_properties()
        target = self._target()
        if target:
            self._look(target)
        if self._picked and not self._known_position(target["key"]):
            self.work(self._prepare_picked, self._picked, self._picks)
        self.setProperty("state", "ready")
        xbmc.sleep(50)
        if self.current(turn):
            self.setFocusId(21)
            if self.autoplay:
                self.autoplay = False
                self._begin_play(first=False)

    def _show_actions(self):
        catalogue = isinstance(self.client, backends.CatalogueBackend)
        child = self._account.get("child") is True
        if catalogue and self.kind in ("movie", "series"):
            self.setProperty("list", "1")
            self.setProperty("listText", tv("detail_action_list"))
        else:
            self.clearProperty("list")
        if catalogue and not child:
            self.setProperty("library", "1")
            self.setProperty("libraryText", tv("save_to_library"))
        else:
            self.clearProperty("library")

    def _show_follow(self):
        if not self._follow_known or self.kind != "series" or self._account.get("child") is True or not isinstance(self.client, backends.CatalogueBackend):
            self.clearProperty("follow")
            return
        self.setProperty("follow", "1")
        if isinstance(self.follow, dict) and self.follow.get("id"):
            enabled = self.follow.get("enabled") is not False
            self.setProperty("followOn", "1" if enabled else "")
            self.setProperty("followText", text(32141 if enabled else 32142))
        else:
            self.setProperty("followOn", "")
            self.setProperty("followText", text(32140))

    def _align_season(self, turn):
        """The season on screen can move once the positions of the first guess are known."""
        for _ in range(6):
            if not self.current(turn):
                return False
            self._recompute_next(self.wanted)
            season = self.next_episode[0] if self.next_episode else self.client.view.season
            if season is None or season == self.client.view.season:
                return True
            if not self.client.load_season(season):
                return False
            self.positions = self.client.positions()
            self.watched = self.client.watched(self.kind, self.title_id)
        return self.current(turn)

    def _recompute_next(self, wanted=None):
        if self.kind != "series":
            self.next_episode = None
            return
        self.next_episode = title_model.next_up(
            self.meta or {}, self.watched or {}, self.positions or [], self.title_id,
            wanted=wanted or self._picked, today=date.today().isoformat())

    def _pick_episode(self, episode):
        """Play, Sources and the mark now mean `episode`."""
        self._picks += 1
        self._picked, self._picked_position = episode, None
        self.next_episode = episode
        self._update_properties()
        self._fill_episodes(episode[0], preserve=True)
        self._close_panel(21)
        self.work(self._prepare_picked, episode, self._picks)

    def _prepare_picked(self, turn, episode, picks):
        target = self._target(episode)
        self._look(target)
        self._read_picked(episode)
        if self.current(turn) and picks == self._picks:
            self._update_properties()

    def _read_picked(self, episode):
        """The list of positions names one episode of a series, so another one asks for its own."""
        key = self._target(episode)["key"]
        if title_model.position_of(self.positions or [], key):
            return
        with self._lock:
            self._reads += 1
            own = self._reads
        ok, known = self._optional(self.client.progress, key)
        if ok and own == self._reads and self._picked == episode:
            self._picked_position = {**known, "key": key} if isinstance(known, dict) else None

    def _take_watched(self, fresh):
        """A chosen episode that has just been watched makes way for the next one."""
        before, self.watched = self.watched, fresh if isinstance(fresh, dict) else None
        if self._picked and not title_model.is_watched(before, *self._picked) and title_model.is_watched(self.watched, *self._picked):
            self._picked = self._picked_position = None

    def _episode_details(self, season, episode):
        return next((one for one in title_model.episodes(self.meta or {}, season) if one["episode"] == episode), None)

    def _watching(self):
        return isinstance(self.watched, dict) and self.watched.get("enabled") is not False

    @staticmethod
    def _numbers(position):
        position = position if isinstance(position, dict) else {}
        try:
            at = float(position.get("position") or 0)
            length = float(position.get("duration") or 0)
        except (TypeError, ValueError):
            return 0, 0
        return at, length

    def _resumable(self, position):
        at, length = self._numbers(position)
        return bool(at > 30 and length and at / length < 0.94)

    def _target(self, episode=None):
        meta = self.meta or {}
        if self.kind == "movie":
            return {
                "season": None, "episode": None, "key": "movie:%s" % self.title_id,
                "source_id": self.title_id, "name": str(meta.get("name") or self.card_name),
                "poster": meta.get("poster") or self.card.get("poster"), "episode_name": "",
            }
        if episode is None:
            episode = self.next_episode
        if not episode:
            return None
        season, number = episode
        details = self._episode_details(season, number) or {}
        return {
            "season": season, "episode": number,
            "key": "series:%s:%d:%d" % (self.title_id, season, number),
            "source_id": "%s:%d:%d" % (self.title_id, season, number),
            "name": str(meta.get("name") or self.card_name), "poster": meta.get("poster") or self.card.get("poster"),
            "episode_name": details.get("name") or "",
        }

    def _write_mark(self, watched):
        self.setProperty("mark", tv("detail_action_unwatched" if watched else "detail_action_watched"))
        self.setProperty("marked", "1" if watched else "")

    def _update_properties(self):
        if self.kind != "series":
            self.clearProperty("next")
        elif self.next_episode:
            season, number = self.next_episode
            details = self._episode_details(season, number) or {}
            self.setProperty("next", self._episode_words(season, number, details.get("name")))
        else:
            self.clearProperty("next")

        target = self._target()
        position = self._known_position(target["key"]) if target else None
        at, length = self._numbers(position)
        percent = max(0, min(100, int(100 * at / length))) if length else 0
        self.setProperty("bar", "bar%02d.png" % max(1, round(percent / 5)) if percent else "")
        self.setProperty("watched", tv("tv_detail_watched") % percent if percent else "")
        if self._resumable(position):
            self.setProperty("play", tv("tv_resume"))
            self.setProperty("resume", "1")
        else:
            self.setProperty("play", tv("player_play"))
            self.clearProperty("resume")
            if self.getFocusId() == 22:
                self.setFocusId(21)

        if not self._watching() or not target:
            self.clearProperty("mark")
        elif self.kind == "movie":
            self._write_mark(self.watched.get("watched") is True)
        else:
            self._write_mark(title_model.is_watched(
                self.watched, target["season"], target["episode"]))

    def _fill_seasons(self, turn):
        seasons = title_model.seasons(self.meta or {}) if self.kind == "series" else []
        control = self.getControl(70)
        if not self.current(turn):
            return
        items = [xbmcgui.ListItem(tv("episodes_specials") if season == 0 else tv("episodes_season_number") % season, offscreen=True)
                 for season in seasons]
        control.reset()
        control.addItems(items)
        if not seasons:
            with self._season_lock:
                self._season_shown = None
                self._episode_signature = None
            self.getControl(71).reset()
            return
        chosen = self.next_episode[0] if self.next_episode and self.next_episode[0] in seasons else seasons[0]
        at = seasons.index(chosen)
        control.selectItem(at)
        selected = None
        if self.next_episode and self.next_episode[0] == chosen:
            selected = next((index for index, one in enumerate(title_model.episodes(self.meta or {}, chosen))
                             if one["episode"] == self.next_episode[1]), None)
        self._fill_episodes(chosen, selected=selected, turn=turn)

    def _episode_items(self, season):
        items, signature = [], []
        for episode in title_model.episodes(self.meta or {}, season):
            number = episode["episode"]
            words = "S%02dE%02d" % (season, number)
            chosen = (season, number) == self.next_episode
            position = title_model.position_of(
                self.positions or [], "series:%s:%d:%d" % (self.title_id, season, number))
            at, length = self._numbers(position)
            bar = ""
            if at > 0 and length > 0:
                percent = max(0, min(100, int(100 * at / length)))
                if percent:
                    bar = "bar%02d.png" % max(1, round(percent / 5))
            watched = self._watching() and title_model.is_watched(self.watched, season, number)
            item = xbmcgui.ListItem(words, episode.get("name") or "", offscreen=True)
            if chosen:
                item.setProperty("chosen", "1")
            if bar:
                item.setProperty("bar", bar)
            if watched:
                item.setProperty("watched", "1")
            items.append(item)
            signature.append((words, episode.get("name"), episode.get("thumbnail") or "", bar, watched, chosen))
        return items, signature

    def _fill_episodes(self, season, selected=None, preserve=False, turn=None):
        if turn is not None and not self.current(turn):
            return False
        with self._season_lock:
            items, signature = self._episode_items(season)
            if preserve and season == self._season_shown and signature == self._episode_signature:
                return False
            control = self.getControl(71)
            if preserve and selected is None:
                selected = control.getSelectedPosition()
            focused = self.getFocusId() == 71
            if turn is not None and not self.current(turn):
                return False
            control.reset()
            control.addItems(items)
            if selected is not None and items:
                control.selectItem(max(0, min(selected, len(items) - 1)))
            self._season_shown = season
            self._episode_signature = signature
            for item, episode in zip(items, title_model.episodes(self.meta or {}, season)):
                self.session.art.put(item, "card", episode.get("thumbnail"))
            if focused:
                xbmc.sleep(50)
                if turn is not None and not self.current(turn):
                    return False
                self.setFocusId(71)
            return True

    def _claim_start(self):
        """One start at a time; choosing another episode cancels it, see `_wanted_still`."""
        with self._lock:
            claim = (self.turn, self._picks)
            if self._starting == claim or self.session.opening():
                return None
            self._starting = claim
            return claim

    def _end_start(self, claim):
        with self._lock:
            if self._starting == claim:
                self._starting = None

    def _wanted_still(self, claim):
        return self.current(claim[0]) and claim[1] == self._picks

    def _begin_play(self, beginning=False, first=True):
        """`first` says the person asked for it, so the count of films in a row starts over."""
        claim = self._claim_start()
        if claim is None:
            return
        if first:
            self.in_row = 0
        self.work(self._load_and_play, claim, beginning)

    def _load_and_play(self, turn, claim, beginning, episode=None, before=None):
        try:
            if not self._wanted_still(claim):
                return
            target = self._target(episode)
            if not target:
                return
            position = self._position(target["key"])
            target["position"] = position
            start = 0 if beginning or not self._resumable(position) else self._numbers(position)[0]
            wait = xbmcgui.DialogProgressBG()
            wait.create("Stremio Offline", tv("tv_play_when_ready"))
            origin = self._origin(target)
            try:
                stable = position.get("stableKey") if start and isinstance(position, dict) else None
                search = self._search(target)
                order = self.client.source_order()
                raws, sources = [], []
                while self._wanted_still(claim):
                    done, known = search.done, len(raws)
                    raws = search.wait(known)
                    if len(raws) != known:
                        sources = model.arrange(raws, order)
                    found = model.origin_row(sources, origin) if origin and not before else None
                    if done or enough(search, sources, stable or found and found["stableKey"], bool(origin and not before and not found)):
                        break
            finally:
                wait.close()
            if not self._wanted_still(claim):
                return
            chosen = model.choose(sources, position, origin, before)
            if chosen:
                self._start_chosen(target, chosen, start, beginning)
            elif sources:
                if self._aim_panel(claim, target):
                    self._show_panel(turn, target, raws, start)
            else:
                say(text(32026))
        except ApiError as error:
            if error.status == 401:
                raise
            if self._wanted_still(claim):
                say(explain(error))
        finally:
            self._end_start(claim)

    def _origin(self, target):
        """The library version the title was opened from. Another episode only stays on its server."""
        origin = self.client.origin
        if self.kind == "movie" or target["source_id"] == getattr(self.client, "own_id", None):
            return origin
        remote = origin.get("remote")
        return {"remote": {"libraryId": remote["libraryId"]}} if remote else {}

    def _start_chosen(self, target, source, start, beginning=False):
        card = title_model.play_card(
            self.kind, self.title_id, target["name"], target["poster"], target.get("position"),
            season=target["season"], episode=target["episode"], episode_name=target["episode_name"])
        if not self.client.aim(card, target):
            say(text(32026))
            return
        self._last = (target["season"], target["episode"], source)
        if source["remote"] and not beginning and not target.get("position"):
            self.work(self._start_from_its_server, card, source)
        else:
            self.session.play(card, source, start, after=self.played)

    def _start_from_its_server(self, turn, card, source):
        """A version of a media server the title has no position for goes on where that server left it."""
        ref = source["remote"]
        try:
            state = self.client.remote_state(ref["libraryId"], ref["itemId"])
        except ApiError as error:
            if error.status == 401:
                raise
            # Starting from zero would be told to the server and lose the place there.
            if self.current(turn):
                say(explain(error))
            return
        state = state if isinstance(state, dict) and state.get("watched") is not True and state.get("mediaSourceId") in (None, ref.get("mediaSourceId")) else {}
        if self.current(turn):
            self.session.play(card, source, self._numbers(state)[0] if self._resumable(state) else 0, after=self.played)

    def _begin_sources(self):
        claim = self._claim_start()
        if claim is None:
            return
        self.work(self._load_sources, claim)

    def _load_sources(self, turn, claim):
        try:
            if not self._wanted_still(claim):
                return
            target = self._target()
            if not target:
                self._show_panel(turn, None, [], 0)
                return
            position = self._position(target["key"])
            target["position"] = position
            start = self._numbers(position)[0] if self._resumable(position) else 0
            if not self._aim_panel(claim, target):
                return
            self._end_start(claim)
            try:
                search = self._search(target)
                order = self.client.source_order()
                self._source_order = order
                self._source_profiles = self.client.source_profiles() or []
                if not self._source_filters["sort"]:
                    self._source_filters["sort"] = order
                raws, done = [], False
                self.setProperty("panelMore", "1")
                while not done and self.current(turn) and self._panel_target is target:
                    done, known = search.done, len(raws)
                    raws = search.wait(known)
                    if len(raws) != known or done:
                        self._show_panel(turn, target, raws, start, done)
            except ApiError as error:
                if error.status == 401:
                    raise
                if self.current(turn) and self._panel_target is target:
                    self._close_panel()
                    say(explain(error))
        finally:
            self._end_start(claim)

    def _search(self, target):
        """The search for one film or episode; it runs from the moment the page knows what Play would play."""
        key = target["source_id"]
        with self._lock:
            search = self._searches.get(key)
            if not search or not search.usable:
                search = self._searches[key] = Search(self.client.source_parts(self.kind, key))
                self.work(self._count, search, target)
            return search

    def _look(self, target):
        """Searches ahead of Play and shows the count, also of a search that ended a while ago."""
        self.setProperty("count", tv("sources_heading"))
        self.work(self._count, self._search(target), target)

    def _count(self, turn, search, target):
        """Writes how many sources there are for what Play means, as they come."""
        known, done = -1, False
        try:
            while not done and self.current(turn) and (self._target() or {}).get("key") == target["key"]:
                done = search.done
                raws = search.wait(max(known, 0))
                if len(raws) != known or done:
                    known = len(raws)
                    self.setProperty("count", tv("tv_sources_count") % len(model.arrange(raws, "addon")) if known or done else tv("sources_heading"))
        except ApiError as error:
            if error.status == 401:
                raise
            if self.current(turn):
                self.setProperty("count", tv("sources_heading"))

    @staticmethod
    def _episode_words(season, episode, name):
        return " · ".join(part for part in ("S%02dE%02d" % (season, episode), name) if part)

    def _aim_panel(self, claim, target):
        """Opens the empty panel for `target`, unless another episode was chosen meanwhile."""
        with self._panel_lock:
            if not self._wanted_still(claim):
                return False
            self._panel_target = target
            self.getControl(80).reset()
            self.setProperty("panelFor", self._episode_words(target["season"], target["episode"], target["episode_name"])
                             if target["episode"] is not None else target["name"])
            self.setProperty("panelState", "loading")
            self.setProperty("panel", "1")
            return True

    @staticmethod
    def _profile_name(one):
        key = str(one.get("nameKey") or "")
        known = {"rules.preset.balanced": "balanced", "rules.preset.best": "best", "rules.preset.smaller": "smaller",
                 "rules.preset.myLanguage": "my_language", "rules.preset.uhd": "uhd", "rules.preset.maximum": "maximum"}
        return tv("rules_preset_" + known[key]) if key in known else str(one.get("name") or one.get("id") or "")

    def _filter_choices(self, sources):
        """The choices of the three filters, each a list of (value, words)."""
        rules = [one for one in self._source_profiles if isinstance(one, dict) and one.get("id")]
        sorting = [(one["id"], self._profile_name(one)) for one in rules]
        if self._source_order and self._source_order not in [own for own, _ in sorting] + ["size-desc", "size-asc", "addon"]:
            sorting.insert(0, (self._source_order, tv("sources_sort_recommended")))
        sorting += [("size-desc", tv("sources_sort_largest")), ("size-asc", tv("sources_sort_smallest")), ("addon", tv("sources_sort_addon"))]
        found = model.source_filter_options(sources)
        addons = [("", tv("sources_all_addons"))] + ([("local", tv("sources_local_filter"))] if found["local"] else [])
        addons += [(own, "%s · %d" % (stream.where({"remoteItem": True, "provider": kind, "libraryName": name}, tv), count))
                   for own, (kind, name, count) in found["servers"].items()]
        addons += list(found["addons"].items())
        spoken = [("", tv("sources_any_language"))] + [(code, stream.language_label(code)) for code in found["languages"]] if found["languages"] else []
        return {"sort": sorting, "addon": addons, "language": spoken}

    def _panel_sources(self, raws):
        sort, known = self._source_filters["sort"] or self._source_order or "addon", self._title_language()
        everything = model.arrange(raws, sort, known)
        self._source_choices = self._filter_choices(everything)
        offered = len(everything) > 1
        for key, name, title in FILTERS:
            choices = self._source_choices[key]
            found = next((words for value, words in choices if value == self._source_filters[key]), "")
            self.setProperty("filter%sTitle" % name, tv(title))
            self.setProperty("filter" + name, found if offered else "")
        shown = model.filter_sources(everything, self._source_filters["addon"], self._source_filters["language"])
        self.setProperty("filterCount", tv("sources_of_total") % (len(shown), len(everything)) if offered else "")
        return shown

    def _title_language(self):
        return stream.title_language((self.meta or {}).get("language"))

    def _source_item(self, source, default, rule):
        """One row: who offers it, its name, size, languages and picture, and why it breaks the rule."""
        raw = source["raw"]
        badge = "local" if source["local"] else "remote" if source["remote"] else "http"
        said = {"local": tv("sources_local_badge"), "remote": tv("media_server_source_badge"), "http": "HTTP"}[badge]
        facts = [model.size(source["size"], comma())] + [stream.language_label(one) for one in source["languages"]] + stream.video(raw, tv)
        item = xbmcgui.ListItem(source["label"], " · ".join(part for part in facts if part), offscreen=True)
        item.setProperty("badge", "[COLOR %s]%s[/COLOR]" % (BADGES[badge], said))
        item.setProperty("where", stream.where(raw, tv))
        item.setProperty("note", stream.breaks(raw, rule, tv))
        if default:
            item.setProperty("mark", tv("tv_default"))
        return item

    def _show_panel(self, turn, target, raws, start, done=True):
        """Lists the sources; more of them may come until `done`, and the chosen one stays chosen."""
        if not self.current(turn):
            return
        self._raw_sources = list(raws)
        sources = self._panel_sources(self._raw_sources)
        # A sort by size or addon says nothing about the rules, so the account's own rule is named.
        rules = [one.get("id") for one in self._source_profiles if isinstance(one, dict)]
        rule = next((one for one in (self._source_filters["sort"], self._source_order) if one in rules), None)
        default = model.choose(model.arrange(raws, self._source_order or "addon"), target.get("position"), self._origin(target)) if target and raws else None
        items = [self._source_item(one, bool(default) and one["id"] == default["id"], rule) for one in sources]
        control = self.getControl(80)
        with self._panel_lock:
            if self._panel_target is not target:
                return
            first = self.getFocusId() != 80
            at = control.getSelectedPosition()
            kept = self.sources[at]["id"] if not first and 0 <= at < len(self.sources) else None
            control.reset()
            control.addItems(items)
            self.sources = sources
            self._panel_start = start
            if kept:
                control.selectItem(next((at for at, one in enumerate(sources) if one["id"] == kept), 0))
            self.setProperty("panelState", "ready" if items else "empty" if done else "loading")
            self.setProperty("panelMore", "" if done else "1")
            self.setProperty("panel", "1")
        if items and first:
            xbmc.sleep(50)
            if self.current(turn) and self._panel_target is target:
                self.setFocusId(80)

    def _filter_panel(self, which):
        choices = self._source_choices.get(which) or []
        if choices and self._panel_target is not None:
            title = next(name for key, _, name in FILTERS if key == which)
            self.open_side(tv(title), [option(words, lambda value=value: self._take_filter(which, value), on=value == self._source_filters[which])
                                       for value, words in choices])

    def _take_filter(self, which, value):
        if self._panel_target is not None:
            self._source_filters[which] = value
            self._show_panel(self.turn, self._panel_target, self._raw_sources, self._panel_start, not self.getProperty("panelMore"))

    def _close_panel(self, focus=23):
        with self._panel_lock:
            for name in ("panel", "panelState", "panelMore"):
                self.clearProperty(name)
            self._panel_target = None
        self.setFocusId(focus)

    def _click_source(self):
        with self._panel_lock:
            index = self.getControl(80).getSelectedPosition()
            if not self._panel_target or not 0 <= index < len(self.sources) or self.session.opening():
                return
            target, source, start = self._panel_target, self.sources[index], self._panel_start
        self._close_panel(21)
        self.in_row = 0
        self._start_chosen(target, source, start)

    def _toggle_follow(self):
        if not self.getProperty("follow"):
            return
        current = self.follow if isinstance(self.follow, dict) and self.follow.get("id") else None
        if current is None:
            if xbmcgui.Dialog().yesno(text(32146), str((self.meta or {}).get("name") or self.card_name)):
                self.work(self._save_follow, "follow")
            return
        enabled = current.get("enabled") is not False
        choices = [("pause" if enabled else "resume", text(32143 if enabled else 32144)), ("unfollow", text(32145))]
        at = xbmcgui.Dialog().select(text(32141 if enabled else 32142), [label for _, label in choices])
        if not 0 <= at < len(choices):
            return
        action = choices[at][0]
        if action == "unfollow" and not xbmcgui.Dialog().yesno(text(32145), text(32147)):
            return
        self.work(self._save_follow, action, current.get("id"))

    def _save_follow(self, turn, action, own=None):
        try:
            with self.session.writes:
                if action == "follow":
                    self.follow = self.client.follow(
                        self.kind, self.title_id, str((self.meta or {}).get("name") or self.card_name),
                        (self.meta or {}).get("poster") or self.card.get("poster"),
                        self.card.get("addonKey"))
                elif action == "unfollow":
                    self.client.unfollow(own)
                    self.follow = None
                else:
                    self.follow = self.client.update_follow(own, {"enabled": action == "resume"})
        except ApiError as error:
            if error.status == 401:
                raise
            if self.current(turn):
                say(explain(error))
            return
        if self.current(turn):
            self._show_follow()

    def _choose_library_version(self):
        if not self.getProperty("library"):
            return
        self.work(self._add_to_library)

    def _library_sources(self, target):
        search = self._search(target)
        raws = []
        while self.current(self.turn):
            done, known = search.done, len(raws)
            raws = search.wait(known)
            if done:
                break
        order = self.client.source_order()
        return model.arrange(raws, order), {str(one.get("sourceId") or ""): one for one in raws if isinstance(one, dict)}

    def _add_to_library(self, turn):
        target = self._target()
        if not target:
            return
        try:
            sources, raws = self._library_sources(target)
            queueable = [one for one in sources if one.get("queue")]
            if not queueable:
                if self.current(turn):
                    say(text(32155))
                return
            at = xbmcgui.Dialog().select(text(32150), [" · ".join(part for part in (one["where"], one["label"], model.size(one["size"], comma())) if part)
                                                       for one in queueable])
            if not 0 <= at < len(queueable) or not self.current(turn):
                return
            chosen = queueable[at]
            libraries = [one for one in self.client.libraries()
                         if isinstance(one, dict) and one.get("id") and one.get("enabled") is not False and one.get("writable")
                         and one.get("type") in (self.kind, "mixed")]
            if not libraries:
                if self.current(turn):
                    say(text(32152))
                return
            library = next((one for one in libraries if one.get("defaultMovie" if self.kind == "movie" else "defaultSeries")), libraries[0])
            if len(libraries) > 1:
                picked = xbmcgui.Dialog().select(text(32151), [str(one.get("name") or one["id"]) for one in libraries])
                if not 0 <= picked < len(libraries) or not self.current(turn):
                    return
                library = libraries[picked]
            title = str((self.meta or {}).get("name") or self.card_name)
            media = {
                "kind": "episode" if self.kind == "series" else "movie", "title": title,
                "id": self.title_id, "metaType": self.kind,
                "poster": (self.meta or {}).get("poster") or self.card.get("poster"),
                "background": (self.meta or {}).get("background") or self.card.get("wide"),
            }
            if self.kind == "series":
                media.update(season=target["season"], episode=target["episode"], episodeTitle=target.get("episode_name") or "")
            job = self.client.download(self._episode_words(target["season"], target["episode"], target["name"])
                                       if self.kind == "series" else title,
                                       chosen["id"], media, {"libraryId": library["id"]})
            if self.current(turn):
                say(text(32163) if isinstance(job, dict) and job.get("status") == "waiting" else text(32153))
        except ApiError as error:
            if error.status == 401:
                raise
            if self.current(turn):
                say(text(32154) if error.status == 403 else explain(error))

    def _toggle_star(self):
        if not self.getProperty("star"):
            return
        wanted = not self.getProperty("starred")
        self._write_star(wanted)
        self.work(self._save_star, wanted)

    def _save_star(self, turn, wanted):
        meta = self.meta or {}
        try:
            with self.session.writes:
                self.client.save_title(
                    self.kind, self.title_id, str(meta.get("name") or self.card_name),
                    meta.get("poster") or self.card.get("poster"), wanted)
        except ApiError as error:
            if error.status == 401:
                raise
            if self.current(turn):
                self._write_star(not wanted)
                say(explain(error))

    def _toggle_watched(self):
        if not self._watching():
            return
        target = self._target()
        if not target:
            return
        if self.kind == "movie":
            season, episode = None, None
            before = self.watched.get("watched") is True
        else:
            season, episode = target["season"], target["episode"]
            before = title_model.is_watched(self.watched, season, episode)
        wanted = not before
        self._write_mark(wanted)
        self.work(self._save_watched, wanted, season, episode, before)

    def _save_watched(self, turn, wanted, season, episode, before):
        try:
            with self.session.writes:
                answer = self.client.mark_watched(
                    self.kind, self.title_id, wanted, season=season, episode=episode)
            if not isinstance(answer, dict):
                if not self.current(turn):
                    return
                answer = self.client.watched(self.kind, self.title_id)
        except ApiError as error:
            if error.status == 401:
                raise
            if self.current(turn):
                self._write_mark(before)
                say(explain(error))
            return
        if self.current(turn):
            self._take_marks(turn, answer)

    def _take_marks(self, turn, answer):
        self._take_watched(answer)
        if self.kind == "series":
            self._recompute_next()
        self._update_properties()
        self._refresh_episode_list(turn)
        if self._status_known:
            self._reload_status()

    def _reload_status(self):
        """A mark changes the status the server derives from watching."""
        ok, status = self._optional(self.client.title_status, self.kind, self.title_id)
        if ok:
            self.status = status if isinstance(status, dict) else None
            self._show_status()

    def returned(self):
        self._queue_refresh()

    def played(self, ended=False):
        if ended:
            self._picked = self._picked_position = None
        self._queue_refresh()
        if ended and self._last:
            if self.kind == "series":
                self.work(self._go_on, *self._last)
            else:
                self.work(self._next_file, self._last[2])

    def _next_file(self, turn, source):
        """After a file without a catalogue title comes the next one in its folder."""
        card = self.client.following(source)
        if card and self.current(turn) and self.next_wanted(turn, card["name"]):
            self.card, self.card_name, self.autoplay = card, card["name"], True
            self.load()

    def _go_on(self, turn, season, episode, source):
        """Offers the next episode and plays it, unless the person says no."""
        episode = title_model.after(self.meta or {}, season, episode)
        if not episode or not self.current(turn):
            return
        details = self._episode_details(*episode) or {}
        words = self._episode_words(*episode, details.get("name"))
        self._picked, self._picked_position = episode, None
        self.next_episode = episode
        self._update_properties()
        self._look(self._target(episode))
        if not self.next_wanted(turn, words):
            return
        claim = self._claim_start() if self.current(turn) else None
        if claim is not None:
            self._load_and_play(turn, claim, False, episode, source)

    def _queue_refresh(self):
        with self._lock:
            if not self.current(self.turn):
                return
            if self._refreshing_turn == self.turn:
                # The one under way may have read before the film's last position was saved.
                self._refresh_again = True
                return
            self._refreshing_turn = self.turn
        self.work(self._refresh)

    def _refresh(self, turn):
        pool = ThreadPoolExecutor(max_workers=2)
        try:
            if not self.current(turn):
                return
            if not self.client.reload(self._season_shown, self._picked):
                return
            positions = pool.submit(self._optional, self._positions)
            watched = pool.submit(self._optional, self.client.watched, self.kind, self.title_id)
            ok_positions, fresh_positions = positions.result()
            ok_watched, fresh_watched = watched.result()
            if not self.current(turn):
                return
            if ok_positions:
                self.positions = fresh_positions if isinstance(fresh_positions, list) else None
            if ok_watched:
                self._take_watched(fresh_watched)
            if self.meta is None:
                return
            picked = self._picked
            if picked:
                self._read_picked(picked)
                if not self.current(turn):
                    return
            if self.kind == "series":
                self._recompute_next()
            self._update_properties()
            self._refresh_episode_list(turn)
        finally:
            pool.shutdown(wait=False)
            with self._lock:
                again = self._refresh_again and self._refreshing_turn == turn
                self._refresh_again = False
                if self._refreshing_turn == turn:
                    self._refreshing_turn = None
            if again:
                self._queue_refresh()

    def _refresh_episode_list(self, turn):
        if self.kind != "series" or self.meta is None or not self.current(turn):
            return
        seasons = title_model.seasons(self.meta)
        if not seasons:
            return
        at = self.getControl(70).getSelectedPosition()
        season = seasons[at] if 0 <= at < len(seasons) else (
            self._season_shown if self._season_shown in seasons else seasons[0])
        selected = self.getControl(71).getSelectedPosition()
        self._fill_episodes(season, selected=selected, preserve=True, turn=turn)

    def acted(self, action):
        if action.getId() in BACK:
            if self.getProperty("panel") == "1":
                self._close_panel()
            elif self._starting:  # Play that still waits for its sources.
                self._picks += 1
            else:
                self.close()
            return
        if action.getId() == MENU and self.kind == "series" and self.getFocusId() == 71:
            if self._watching():
                chosen = self._chosen_episode()
                if chosen:
                    self._watched_menu(*chosen)
            return
        if self.kind == "series" and self._shown and self.getFocusId() == 70:
            self.work(self._season_changed)

    def _season_changed(self, turn):
        xbmc.sleep(50)
        if not self.current(turn) or self.getFocusId() != 70:
            return
        after = self.getControl(70).getSelectedPosition()
        seasons = title_model.seasons(self.meta or {})
        if not 0 <= after < len(seasons):
            return
        season = seasons[after]
        if self.client.by_season and season != self._season_shown:
            if not self.client.load_season(season) or not self.current(turn) or self.getFocusId() != 70:
                return
            again = self.getControl(70).getSelectedPosition()
            if not 0 <= again < len(seasons) or seasons[again] != season:
                return
            self.positions, self.watched = self.client.positions(), self.client.watched(self.kind, self.title_id)
        with self._season_lock:
            if self._season_shown == season:
                return
            if self.current(turn):
                self._fill_episodes(season, turn=turn)

    def _chosen_episode(self):
        with self._season_lock:
            at, season = self.getControl(71).getSelectedPosition(), self._season_shown
        found = title_model.episodes(self.meta or {}, season) if season is not None else []
        return (season, found[at]["episode"]) if 0 <= at < len(found) else None

    def _click_episode(self):
        chosen = self._chosen_episode()
        if chosen:
            self._pick_episode(chosen)

    def _open_person(self):
        at = self.getControl(72).getSelectedPosition()
        if 0 <= at < len(self.people):
            from .person import open_person
            open_person(self, self.people[at])

    def _play_video(self):
        at = self.getControl(73).getSelectedPosition()
        if 0 <= at < len(self.videos):
            xbmc.executebuiltin("PlayMedia(plugin://%s/play/?video_id=%s)" % (YOUTUBE, self.videos[at]["key"]))

    def _open_related(self, card):
        if sum(isinstance(window, TitlePage) for window in self.session._windows) >= 10:
            return
        self.open_card(card)

    def clicked(self, control):
        if control == RETRY:
            self.load()
        elif control == 21:
            self._begin_play()
        elif control == 22:
            self._begin_play(beginning=True)
        elif control == 23:
            self._begin_sources()
        elif control == 24:
            self._toggle_star()
        elif control == 25:
            self._toggle_watched()
        elif control == 26:
            self._choose_library_version()
        elif control == 27:
            self._choose_list()
        elif control == 28:
            self._choose_status()
        elif control == 29:
            self._toggle_follow()
        elif control == 71:
            self._click_episode()
        elif control == 72:
            self._open_person()
        elif control == 73:
            self._play_video()
        elif control == 80:
            self._click_source()
        elif control in (81, 82, 83):
            self._filter_panel({81: "sort", 82: "addon", 83: "language"}[control])
        else:
            card = self.clicked_card(control)
            if card:
                self._open_related(card)
