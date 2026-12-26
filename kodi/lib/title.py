"""One title: what it is, how to play it and what is related to it."""

import re
import threading
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import date

import xbmc
import xbmcgui

from . import backends, compat, labels, model, stream, title_extras, title_model
from .api import ApiError
from .page import RETRY, RowsPage
from .shell import BACK, MENU, comma, drawable, explain, language, language_name, list_item, say, say_date, text, tv
from .side import option
from .sources import Search, enough
from .title_actions import TitleActions
from .title_row import TitleRowPage
from .title_saving import TitleSaving

YOUTUBE = "plugin.video.youtube"
FILTERS = (("sort", "Sort", "common_sorting"), ("addon", "Addon", "sources_addon"), ("language", "Language", "auth_language"))
BADGES = {"local": "FFFF7A5C", "remote": "FFFF7A5C", "http": "FF46D08C"}
ROW_PREVIEW, ROW_BLANKS = 10, 5


class TitlePage(TitleActions, TitleSaving, RowsPage):
    PEOPLE = 72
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
        self._season_shown_control = None
        self._episode_signature = None
        self._season_posters = {}
        self._panel_target = None
        self._panel_start = 0
        self._lock = threading.Lock()
        # Held while a star or a mark is on its way to the server.
        self._writing = threading.Lock()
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
        self._copy_choice = None
        # (key of the film or episode, source) once the person chose one in the panel.
        self._chosen_source = None
        self._source_order = ""
        self._source_profiles = []
        self._source_filters = {"sort": "", "addon": "", "language": ""}
        self._source_target_key = ""
        self._source_choices = {}
        self._source_display_order = ""
        self._preview_target = None
        self._preview_raws = []
        self._rating_cache = {}
        self._rating_loading = {}
        self._rating_serial = 0
        self._rating_lock = threading.RLock()
        self._row_lock = threading.RLock()
        self._row_slots = []
        self._hide_spoilers = False
        self.status = self.follow = None
        self._account = {}
        self._account_known = False
        self._status_known = self._follow_known = False

    def start(self):
        self.load()

    def load(self):
        turn = self.fresh()
        self.clear_rows()
        for control in (70, 71, 72, 73, 74, 75, 80):
            self.getControl(control).reset()
        for name in ("problem", "next", "about", "resume", "star", "mark", "panel", "panelState", "bar", "watched",
                     "count", "eyebrow", "status", "statusOn", "statusText", "follow", "followOn", "followText",
                     "library", "libraryText", "list", "listText", "original", "announced", "people", "videos", "filterSort", "filterCount",
                     "seasonPosters", "willPlay",
                     *("score." + one for one in title_extras.BADGES), "scores"):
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
        self._season_shown_control = None
        self._episode_signature = None
        self._season_posters = {}
        self._panel_target = None
        self._picked = None
        self._picked_position = None
        self._raw_sources = []
        self._copy_choice = None
        self._chosen_source = None
        self._source_order = ""
        self._source_profiles = []
        self._source_filters = {"sort": "", "addon": "", "language": ""}
        self._source_target_key = ""
        self._source_choices = {}
        self._source_display_order = ""
        self._preview_target = None
        self._preview_raws = []
        self._rating_loading = {}
        self._row_slots = []
        self._hide_spoilers = False
        self.status = self.follow = None
        self._account = {}
        self._account_known = False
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
        item = list_item("")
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
        if known or self.kind == "movie" and self.positions is not None:
            return known
        known = self.client.progress(key)
        return known if isinstance(known, dict) else None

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
            pool.submit(self._optional, self.client.settings): "settings",
            pool.submit(self._optional, self.client.source_order): "source_order",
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
                        if isinstance(self.extras, dict):
                            self._show_around()
                            self._apply_season_posters()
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
                            self._apply_season_posters()
                            self._ensure_ratings(turn)
                    elif name == "saved":
                        if ok:
                            self._show_star(data)
                    elif name == "account":
                        self._account_known = True
                        self._account = data if ok and isinstance(data, dict) else {}
                        self._show_actions()
                        self._show_follow()
                    elif name == "settings":
                        self._hide_spoilers = ok and isinstance(data, dict) and data.get("hideSpoilers") is True
                        core.add(name)
                    elif name == "source_order":
                        if ok:
                            self._source_display_order = data or ""
                        self._show_will_play()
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
                    if core == {"meta", "positions", "watched", "settings"} and not self._shown:
                        self._show_ready(turn)
                    needed = {"extras", "film_series"} if self.kind == "movie" else {"extras"}
                    if not self._rows_done and needed <= row_parts and self.current(turn):
                        self._rows_done = True
                        self._append_title_rows(
                            title_model.related_rows(self.extras, self.film_series, tv("detail_related")), turn)
        finally:
            unfinished = any(not future.done() for future in jobs)
            compat.shutdown(pool, jobs, wait=not unfinished and self.current(turn))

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
        for badge in title_extras.BADGES:
            self.setProperty("score." + badge, scores.get(badge, ""))
        self.setProperty("scores", "1" if scores else "")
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
                item = list_item(one["name"], one["under"])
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
            self._ensure_ratings(turn)
        self._update_properties()
        target = self._target()
        if self._picked and not target:
            self.failed(text(32184))
            return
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
        remote = isinstance(self.client, backends.RemoteBackend)
        child = self._account.get("child") is True
        if catalogue and self.kind in ("movie", "series"):
            self.setProperty("list", "1")
            self.setProperty("listText", tv("detail_action_list"))
        else:
            self.clearProperty("list")
        copy = self.client.to_library(self._copy_source()) if remote else None
        if not child and (catalogue and self.kind in ("movie", "series") or remote and copy):
            self.setProperty("library", "1")
            self.setProperty("libraryText", tv("save_to_library"))
        else:
            self.clearProperty("library")

    def _copy_source(self):
        target = self._target()
        if not target or not isinstance(self._copy_choice, tuple) or self._copy_choice[0] != target["key"]:
            return None
        return self._copy_choice[1]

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
        if episode != self.next_episode:
            self._chosen_source = None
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
            if self.current(self.turn) and self._picked == episode:
                self._show_will_play()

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
        return at >= 30 and not (length and at / length > 0.94)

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
        if self._chosen_of(target):
            position = model.source_position(position, self._chosen_of(target))
        at, length = self._numbers(position)
        percent = max(0, min(100, int(100 * at / length))) if length else 0
        self.setProperty("bar", "bar%02d.png" % max(1, round(percent / 5)) if percent else "")
        self.setProperty("watched", tv("tv_detail_watched") % percent if percent else title_model.clock(at) if at >= 30 and not length else "")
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

    @staticmethod
    def _is_season_control(control):
        return control in (70, 74)

    @staticmethod
    def _is_episode_control(control):
        return control in (71, 75)

    def _season_control(self):
        return 74 if self.getProperty("seasonPosters") == "1" else 70

    def _episode_control(self):
        return 75 if self.getProperty("seasonPosters") == "1" else 71

    def _apply_season_posters(self):
        posters = title_model.season_posters(self.extras)
        wanted = bool(posters)
        self._season_posters = posters
        if wanted == (self.getProperty("seasonPosters") == "1"):
            return
        focused = self.getFocusId()
        season = self._season_shown
        selected = self.getControl(self._episode_control()).getSelectedPosition()
        self.setProperty("seasonPosters", "1" if wanted else "")
        if self._shown and self.kind == "series":
            self._fill_seasons(self.turn, chosen=season, selected=selected)
            if focused in (70, 71, 74, 75):
                xbmc.sleep(50)
                if self.current(self.turn):
                    self.setFocusId(self._season_control() if focused in (70, 74) else self._episode_control())

    def _fill_seasons(self, turn, chosen=None, selected=None):
        seasons = title_model.seasons(self.meta or {}) if self.kind == "series" else []
        if not self.current(turn):
            return
        labels = [tv("episodes_specials") if season == 0 else tv("episodes_season_number") % season for season in seasons]
        for own in (70, 74):
            items = [list_item(label) for label in labels]
            control = self.getControl(own)
            control.reset()
            control.addItems(items)
            if own == 74:
                for item, season in zip(items, seasons):
                    item.setProperty("number", str(season))
                    poster = self._season_posters.get(season)
                    if poster:
                        self.session.art.put(item, "card", poster)
        if not seasons:
            with self._season_lock:
                self._season_shown = None
                self._season_shown_control = None
                self._episode_signature = None
            self.getControl(71).reset()
            self.getControl(75).reset()
            return
        if chosen not in seasons:
            chosen = self.next_episode[0] if self.next_episode and self.next_episode[0] in seasons else seasons[0]
        at = seasons.index(chosen)
        for own in (70, 74):
            self.getControl(own).selectItem(at)
        if selected is None and self.next_episode and self.next_episode[0] == chosen:
            selected = next((index for index, one in enumerate(title_model.episodes(self.meta or {}, chosen))
                             if one["episode"] == self.next_episode[1]), None)
        self._fill_episodes(chosen, selected=selected, turn=turn)

    def _rating_answer(self, season):
        with self._rating_lock:
            return self._rating_cache.get(season)

    def _ensure_ratings(self, turn, season=None):
        if self.kind != "series" or not isinstance(self.extras, dict):
            return
        season = self._season_shown if season is None else season
        if not isinstance(season, int) or isinstance(season, bool):
            return
        with self._rating_lock:
            if season in self._rating_cache or season in self._rating_loading:
                return
            self._rating_serial += 1
            token = self._rating_serial
            self._rating_loading[season] = token
        self.work(self._read_ratings, season, token)

    def _read_ratings(self, turn, season, token):
        try:
            answer = self.client.season_ratings(self.title_id, season)
        except ApiError as error:
            if error.status == 401:
                raise
            return
        except Exception:
            return
        finally:
            with self._rating_lock:
                if self._rating_loading.get(season) == token:
                    self._rating_loading.pop(season, None)
        if not isinstance(answer, dict) or not self.current(turn):
            return
        with self._rating_lock:
            self._rating_cache[season] = answer
        with self._season_lock:
            if self._season_shown == season:
                selected = self.getControl(self._episode_control()).getSelectedPosition()
                self._fill_episodes(season, selected=selected, preserve=True, turn=turn)

    def _episode_items(self, season):
        items, signature, pictures = [], [], []
        episodes = title_model.episodes(self.meta or {}, season)
        answer = self._rating_answer(season)
        ratings = title_model.match_season_ratings(
            [{"key": one["episode"], "episode": one["episode"], "released": one["released"],
              "tmdbEpisodeId": one.get("tmdbEpisodeId")} for one in episodes], answer) if answer else {}
        for episode in episodes:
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
            hidden = self._hide_spoilers and not watched and not (at > 0 and length > 0)
            item = list_item(words, episode.get("name") or "")
            if chosen:
                item.setProperty("chosen", "1")
            if bar:
                item.setProperty("bar", bar)
            if watched:
                item.setProperty("watched", "1")
            rating = ""
            if hidden:
                item.setProperty("spoiler", "1")
                item.setProperty("blank", "1")
            elif number in ratings:
                rating = "★ " + title_extras.score(ratings[number]["rating"], comma())
                item.setProperty("rating", rating)
            items.append(item)
            picture = "" if hidden else episode.get("thumbnail") or ""
            pictures.append(picture)
            signature.append((words, episode.get("name"), picture, bar, watched, chosen, hidden, rating))
        return items, signature, pictures

    def _fill_episodes(self, season, selected=None, preserve=False, turn=None):
        if turn is not None and not self.current(turn):
            return False
        with self._season_lock:
            items, signature, pictures = self._episode_items(season)
            own = self._episode_control()
            if (preserve and season == self._season_shown and own == self._season_shown_control
                    and signature == self._episode_signature):
                return False
            control = self.getControl(own)
            if preserve and selected is None:
                selected = control.getSelectedPosition()
            focused = self.getFocusId() in (71, 75)
            if turn is not None and not self.current(turn):
                return False
            control.reset()
            control.addItems(items)
            self.getControl(75 if own == 71 else 71).reset()
            if selected is not None and items:
                control.selectItem(max(0, min(selected, len(items) - 1)))
            self._season_shown = season
            self._season_shown_control = own
            self._episode_signature = signature
            for item, picture in zip(items, pictures):
                if picture:
                    self.session.art.put(item, "card", picture)
            if focused:
                xbmc.sleep(50)
                if turn is not None and not self.current(turn):
                    return False
                self.setFocusId(own)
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
            position = None if beginning else self._position(target["key"])
            target["position"] = position
            start = 0 if beginning or not self._resumable(position) else self._numbers(position)[0]
            wait = xbmcgui.DialogProgressBG()
            wait.create("Stremio Offline", tv("tv_play_when_ready"))
            origin = self._origin(target)
            try:
                stable = position.get("stableKey") if start and isinstance(position, dict) else None
                search = self._search(target)
                order = self._read_order()
                raws, sources = [], []
                while self._wanted_still(claim):
                    done, known = search.done, len(raws)
                    raws = search.wait(known)
                    if len(raws) != known:
                        sources = model.arrange(raws, order)
                    found = model.origin_row(sources, origin) if origin and not before else None
                    if self._chosen_of(target):
                        if done or self._chosen_among(sources, target):
                            break
                    elif done or enough(search, sources, stable or found and found["stableKey"], bool(origin and not before and not found)):
                        break
            finally:
                wait.close()
            if not self._wanted_still(claim):
                return
            if self._chosen_of(target):
                # Never another version silently: when it is gone, the person chooses again.
                chosen = self._chosen_among(sources, target)
                if not chosen:
                    self._chosen_source = None
            else:
                chosen = model.choose(sources, position, origin, before)
            if chosen:
                chosen_position = model.source_position(position, chosen)
                chosen_start = 0 if beginning or not self._resumable(chosen_position) else self._numbers(chosen_position)[0]
                self._start_chosen(target, chosen, chosen_start, beginning, claim)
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

    def _chosen_of(self, target):
        """The source the person chose for `target`, as it was then."""
        chosen = self._chosen_source
        return chosen[1] if chosen and target and chosen[0] == target["key"] else None

    def _chosen_among(self, sources, target):
        """The chosen source in `sources`; a new search gives the same one another id."""
        chosen = self._chosen_of(target)
        if not chosen:
            return None
        return next((one for one in sources if one["id"] == chosen["id"]), None) or next(
            (one for one in sources if chosen["stableKey"] and one["stableKey"] == chosen["stableKey"]), None)

    def _active_source(self, sources, target, position):
        """What Play, To library and the line under the buttons mean."""
        return self._chosen_among(sources, target) or model.choose(sources, position, self._origin(target))

    def _origin(self, target):
        """The library version the title was opened from. Another episode only stays on its server."""
        origin = self.client.origin
        if self.kind == "movie" or target["source_id"] == getattr(self.client, "own_id", None):
            return origin
        remote = origin.get("remote")
        return {"remote": {"libraryId": remote["libraryId"]}} if remote else {}

    def _start_chosen(self, target, source, start, beginning, claim):
        position = model.source_position(target.get("position"), source)
        card = title_model.play_card(
            self.kind, self.title_id, target["name"], target["poster"], position,
            season=target["season"], episode=target["episode"], episode_name=target["episode_name"])
        card["nextName"] = self._next_title(target)
        card["nextSource"] = source["id"] if source.get("local") and not card["nextName"] else ""
        card["inRow"] = self.in_row
        self.session.worker = self.work
        if not self.client.aim(card, target):
            say(text(32026))
            return
        self._last = (target["season"], target["episode"], source)
        if source["remote"] and not beginning and not target.get("position"):
            self.work(self._start_from_its_server, card, source, claim)
        else:
            self.session.play(card, source, start, after=self.played, refused=self._play_refused, alive=lambda: self._wanted_still(claim))

    def _next_title(self, target):
        if self.kind != "series" or target.get("season") is None:
            return ""
        episode = title_model.after(self.meta or {}, target["season"], target["episode"])
        if not episode:
            return ""
        details = self._episode_details(*episode) or {}
        line = self._episode_words(*episode, details.get("name"))
        return " · ".join(part for part in (target["name"], line) if part)

    def _start_from_its_server(self, turn, card, source, claim):
        """A version of a media server the title has no position for goes on where that server left it."""
        ref = source["remote"]
        try:
            state = self.client.remote_state(ref["libraryId"], ref["itemId"])
        except ApiError as error:
            if error.status == 401:
                raise
            # Starting from zero would be told to the server and lose the place there.
            if self._wanted_still(claim):
                say(explain(error))
            return
        state = state if isinstance(state, dict) and state.get("watched") is not True and state.get("mediaSourceId") in (None, ref.get("mediaSourceId")) else {}
        if self._wanted_still(claim):
            self.session.play(card, source, self._numbers(state)[0] if self._resumable(state) else 0,
                              after=self.played, refused=self._play_refused, alive=lambda: self._wanted_still(claim))

    def _play_refused(self):
        """The source did not start: the others are one key away."""
        if self.current(self.turn) and not self.side_open() and self._panel_target is None:
            self._begin_sources()

    def _begin_sources(self):
        claim = self._claim_start()
        if claim is None:
            return
        self.work(self._load_sources, claim)

    def _load_sources(self, turn, claim):
        target = None
        try:
            if not self._wanted_still(claim):
                return
            target = self._target()
            if not target:
                self._show_panel(turn, None, [], 0)
                return
            try:
                position = self._position(target["key"])
                target["position"] = position
                start = self._numbers(position)[0] if self._resumable(position) else 0
                if not self._aim_panel(claim, target):
                    return
                self._end_start(claim)
                search = self._search(target)
                self._read_order()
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
                if self._wanted_still(claim):
                    if self._panel_target is target:
                        self._close_panel()
                    say(explain(error))
        finally:
            self._end_start(claim)

    def _read_order(self):
        """The account's order and rules, which the panel needs however it opens."""
        order = self.client.source_order()
        self._source_order = self._source_display_order = order
        self._show_will_play()
        self._source_profiles = self.client.source_profiles() or []
        if not self._source_filters["sort"]:
            self._source_filters["sort"] = order
        return order

    def _search(self, target):
        """The search for one film or episode; it runs from the moment the page knows what Play would play."""
        key = target["source_id"]
        with self._lock:
            if self._source_target_key != key:
                self._source_target_key = key
                self._source_filters = {"sort": "", "addon": "", "language": ""}
            search = self._searches.get(key)
            if not search or not search.usable:
                search = self._searches[key] = Search(self.client.source_parts(self.kind, key))
                self.work(self._count, search, target)
            return search

    def _look(self, target):
        """Searches ahead of Play and shows the count, also of a search that ended a while ago."""
        self.setProperty("count", tv("sources_heading"))
        self.clearProperty("willPlay")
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
                    self._preview_target, self._preview_raws = target, list(raws)
                    self._show_will_play()
                    self.setProperty("count", tv("tv_sources_count") % len(model.arrange(raws, "addon")) if known or done else tv("sources_heading"))
                    order = self.client.source_order()
                    chosen = self._active_source(model.arrange(raws, order), target, self._known_position(target["key"]))
                    self._copy_choice = (target["key"], chosen)
                    if self._account_known:
                        self._show_actions()
        except ApiError as error:
            if error.status == 401:
                raise
            if self.current(turn):
                self.setProperty("count", tv("sources_heading"))
        if self.current(turn) and (self._target() or {}).get("key") == target["key"]:
            self._show_will_play()

    @staticmethod
    def _will_play_name(source):
        raw = source.get("raw") or {}
        name = stream.where(raw, tv)
        if not name:
            hints = raw.get("behaviorHints") if isinstance(raw.get("behaviorHints"), dict) else {}
            if source.get("local") and isinstance(hints.get("filename"), str) and hints["filename"].strip():
                name = hints["filename"].strip()
            else:
                name = str(raw.get("name") or source.get("label") or "").strip()
        return " · ".join(part for part in (name, model.size(source.get("size"), comma())) if part)

    def _show_will_play(self):
        target, raws = self._preview_target, self._preview_raws
        if (not isinstance(target, dict) or not raws
                or (self._target() or {}).get("key") != target.get("key")):
            self.clearProperty("willPlay")
            return
        sources = model.arrange(raws, self._source_display_order or "addon")
        chosen = self._active_source(sources, target, self._known_position(target["key"]))
        said = self._will_play_name(chosen) if chosen else ""
        if said:
            self.setProperty("willPlay", said)
        else:
            self.clearProperty("willPlay")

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
        for key in ("addon", "language"):
            selected = self._source_filters[key]
            if selected and not any(value == selected for value, _ in self._source_choices[key]):
                self._source_filters[key] = ""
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

    def _source_item(self, source, default, chosen, rule):
        """One row: who offers it, its name, size, languages and picture, and why it breaks the rule."""
        raw = source["raw"]
        badge = "local" if source["local"] else "remote" if source["remote"] else "http"
        said = {"local": tv("sources_local_badge"), "remote": tv("media_server_source_badge"), "http": "HTTP"}[badge]
        facts = [model.size(source["size"], comma())] + [stream.language_label(one) for one in source["languages"]] + stream.video(raw, tv)
        item = list_item(source["label"], " · ".join(part for part in facts if part))
        item.setProperty("badge", "[COLOR %s]%s[/COLOR]" % (BADGES[badge], said))
        item.setProperty("where", drawable(stream.where(raw, tv)))
        item.setProperty("note", stream.breaks(raw, rule, tv))
        if default:
            item.setProperty("mark", tv("tv_default"))
        if chosen:
            item.setProperty("chosen", "1")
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
        picked = self._chosen_among(sources, target)
        default_start = start
        if default:
            default_position = model.source_position(target.get("position"), default)
            default_start = self._numbers(default_position)[0] if self._resumable(default_position) else 0
        items = [self._source_item(one, bool(default) and one["id"] == default["id"], one is picked, rule) for one in sources]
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
            self._panel_start = default_start
            if first:
                kept = (picked or default or {}).get("id")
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
        """OK on a source switches to it; Play and To library then mean it."""
        with self._panel_lock:
            index = self.getControl(80).getSelectedPosition()
            if not self._panel_target or not 0 <= index < len(self.sources):
                return
            self._chosen_source = self._copy_choice = (self._panel_target["key"], self.sources[index])
        self._close_panel(21)
        self._update_properties()
        self._show_will_play()
        if self._account_known:
            self._show_actions()

    def _toggle_star(self):
        if not self.getProperty("star"):
            return
        if not self._writing.acquire(False):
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
        finally:
            self._writing.release()

    def _toggle_watched(self):
        if not self._watching():
            return
        target = self._target()
        if not target or not self._writing.acquire(False):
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
        else:
            if self.current(turn):
                self._take_marks(turn, answer)
        finally:
            self._writing.release()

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
        result = getattr(self.session, "watch_result", None) or {}
        if result.get("kind") in ("next", "decline"):
            self.in_row = self.in_row + 1 if result.get("automatic") else 0
            if ended:
                self._picked = self._picked_position = None
            self._queue_refresh()
            if result.get("kind") == "next" and self._last:
                if self.kind == "series":
                    self.work(self._go_on, *self._last, False)
                else:
                    self.work(self._next_file, self._last[2], False)
            return
        if result.get("kind") == "touched":
            self.in_row = 0
        if ended:
            self._picked = self._picked_position = None
        self._queue_refresh()
        if ended and self._last:
            if self.kind == "series":
                self.work(self._go_on, *self._last)
            else:
                self.work(self._next_file, self._last[2])

    def _next_file(self, turn, source, ask=True):
        """After a file without a catalogue title comes the next one in its folder."""
        card = self.client.following(source)
        if card and self.current(turn) and (not ask or self.next_wanted(turn, card["name"])):
            self.card, self.card_name, self.autoplay = card, card["name"], True
            self.load()

    def _go_on(self, turn, season, episode, source, ask=True):
        """Offers the next episode and plays it, unless the person says no."""
        episode = title_model.after(self.meta or {}, season, episode)
        if not self.current(turn):
            return
        if not episode:
            self._next_file(turn, source, ask)
            return
        details = self._episode_details(*episode) or {}
        words = self._episode_words(*episode, details.get("name"))
        self._picked, self._picked_position = episode, None
        self.next_episode = episode
        self._update_properties()
        self._look(self._target(episode))
        if ask and not self.next_wanted(turn, words):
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
        at = self.getControl(self._season_control()).getSelectedPosition()
        season = seasons[at] if 0 <= at < len(seasons) else (
            self._season_shown if self._season_shown in seasons else seasons[0])
        selected = self.getControl(self._episode_control()).getSelectedPosition()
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
        if action.getId() == MENU and self.kind == "series" and self._is_episode_control(self.getFocusId()):
            if self._watching():
                chosen = self._chosen_episode()
                if chosen:
                    self._watched_menu(*chosen)
            return
        if self.kind == "series" and self._shown and self._is_season_control(self.getFocusId()):
            self.work(self._season_changed)

    def _season_changed(self, turn):
        xbmc.sleep(50)
        own = self.getFocusId()
        if not self.current(turn) or not self._is_season_control(own):
            return
        after = self.getControl(own).getSelectedPosition()
        seasons = title_model.seasons(self.meta or {})
        if not 0 <= after < len(seasons):
            return
        season = seasons[after]
        if self.client.by_season and season != self._season_shown:
            if not self.client.load_season(season) or not self.current(turn) or not self._is_season_control(self.getFocusId()):
                return
            again = self.getControl(own).getSelectedPosition()
            if not 0 <= again < len(seasons) or seasons[again] != season:
                return
            self.positions, self.watched = self.client.positions(), self.client.watched(self.kind, self.title_id)
        with self._season_lock:
            if self._season_shown == season:
                self._ensure_ratings(turn, season)
                return
            if self.current(turn):
                self._fill_episodes(season, turn=turn)
                self._ensure_ratings(turn, season)

    def _chosen_episode(self):
        with self._season_lock:
            at, season = self.getControl(self._episode_control()).getSelectedPosition(), self._season_shown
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
        if sum(isinstance(window, TitlePage) for window in self.session._windows) < 10:
            self.open_card(card)
            return
        self.card = card if isinstance(card, dict) else {}
        opened = self.card.get("open") if isinstance(self.card.get("open"), dict) else {}
        self.kind = opened.get("type") or ""
        self.title_id = opened.get("id") or ""
        self.card_name = str(self.card.get("name") or "")
        self.autoplay = False
        self._last = None
        self._searches, self._rating_cache = {}, {}
        self.load()

    @staticmethod
    def _row_card(name="", **about):
        return dict({
            "name": name, "under": "", "poster": None, "wide": None, "percent": 0,
            "open": None, "page": None, "target": None, "key": "",
        }, **about)

    def _show_all_card(self, row):
        return self._row_card(
            tv("detail_row_show_all"), face="show-all", key="%s:show-all" % row["id"],
            show_all={
                "id": row["id"], "kind": row.get("kind") or row["id"], "name": row.get("name") or row["title"],
                "shape": row.get("shape") or ("landscape" if row.get("wide") else ""), "more": dict(row["more"]),
            })

    def _row_cards(self, row, cards):
        found = list(cards)
        if row.get("more") and found and not row.get("hidden"):
            found.append(self._show_all_card(row))
        return found

    def _append_title_rows(self, rows, turn):
        for row in rows:
            if not self.current(turn):
                return
            if row.get("kind"):
                row["title"] = title_model.addon_row_heading(row, tv)
            if row.get("more") and not row.get("cards"):
                slot = {"row": row, "status": "waiting", "cards": [], "index": len(self.shown), "request": 0}
                row["cards"] = [self._row_card(blank=True, key="blank") for _ in range(3 if row["wide"] else ROW_BLANKS)]
                row["_slot"] = slot
                with self._row_lock:
                    self._row_slots.append(slot)
                self.append_row(row)
            else:
                row["cards"] = self._row_cards(row, row["cards"])
                self.append_row(row)

    def _render_row_slot(self, slot):
        index, row = slot["index"], slot["row"]
        cards = self._row_cards(row, slot.get("cards") or []) if slot["status"] == "ready" else row["cards"]
        if slot["status"] in ("waiting", "loading"):
            cards = [self._row_card(blank=True, key="blank") for _ in range(3 if row["wide"] else ROW_BLANKS)]
        elif slot["status"] == "failed":
            cards = [self._row_card(tv("common_retry"), face="reset", key="%s:retry" % row["id"], retry=True)]
        row["cards"] = cards
        row["hidden"] = slot["status"] == "ready" and not cards
        if row["hidden"]:
            self.getControl(100 + index).reset()
            self.clearProperty("row%d" % index)
            self.clearProperty("row%d.note" % index)
            self.clearProperty("row%d.wide" % index)
            return
        row["note"] = tv("detail_row_failed") if slot["status"] == "failed" else ""
        focused = self.getFocusId() == 100 + index
        self.show_row(index, row)
        if focused:
            xbmc.sleep(50)
            if self.current(self.turn):
                self.setFocusId(100 + index)

    def _load_lazy(self, index):
        if not 0 <= index < len(self._row_slots):
            return
        slot = self._row_slots[index]
        with self._row_lock:
            if slot["status"] not in ("waiting", "failed") or not self.current(self.turn):
                return
            slot["status"] = "loading"
            slot["request"] += 1
            request = slot["request"]
        self._render_row_slot(slot)
        self.work(self._read_lazy_row, slot, request)

    def _read_lazy_row(self, turn, slot, request):
        more, row = slot["row"]["more"], slot["row"]
        try:
            answer = self.client.catalogue(
                more.get("addon"), more.get("type"), more.get("catalog"), 0,
                extra=more.get("extra") or {})
        except ApiError as error:
            if error.status == 401:
                raise
            answer = None
        except Exception:
            answer = None
        if not self.current(turn) or slot.get("request") != request:
            return
        if not isinstance(answer, list):
            with self._row_lock:
                slot["status"] = "failed"
            self._render_row_slot(slot)
            return
        cards, _ = title_model.row_titles(answer, more.get("type"), exclude=(self.kind, self.title_id))
        cards = cards[:ROW_PREVIEW]
        if not row.get("shape"):
            shared = title_model.shared_shape(answer)
            if shared:
                row["shape"] = shared
                row["wide"] = shared == "landscape"
                if row["wide"]:
                    for card in cards:
                        card["wide"] = card.get("wide") or card.get("poster")
        with self._row_lock:
            slot["cards"] = cards
            slot["status"] = "ready"
        self._render_row_slot(slot)

    def _reveal_rows(self, control):
        if not self._shown:
            return
        with self._row_lock:
            waiting = [index for index, slot in enumerate(self._row_slots)
                       if slot["status"] == "waiting" and slot["index"] >= 0]
        if not waiting:
            return
        after = control - 100 if control >= 100 else -1
        near = next((index for index in waiting if self._row_slots[index]["index"] >= after), None)
        if near is None and after < 0:
            near = waiting[0]
        if near is not None:
            self._load_lazy(near)

    def onFocus(self, control):
        if self._shown and (control in (70, 71, 72, 73, 74, 75) or control >= 100):
            self._reveal_rows(control)

    def _open_row(self, shown):
        self.session.show(
            TitleRowPage, TitleRowPage.SKIN, row=shown, exclude=(self.kind, self.title_id),
            heading=tv("detail_related") if shown.get("kind") == "related" else None)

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
        elif control in (71, 75):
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
                if card.get("blank"):
                    return
                if card.get("retry"):
                    self._load_lazy(next((index for index, slot in enumerate(self._row_slots)
                                          if slot["row"]["id"] == self.shown[control - 100]["id"]), -1))
                elif card.get("show_all"):
                    self._open_row(card["show_all"])
                else:
                    self._open_related(card)
