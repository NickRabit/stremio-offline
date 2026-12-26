"""Global search over catalogues, local libraries and media servers."""

import threading
import time

import xbmc
import xbmcgui

from . import search_model
from .api import ApiError
from .browse import GridPage
from .browse_model import COLUMNS, near_end
from .page import RETRY
from .sections import SEARCH
from .shell import MENU, explain, list_item, monitor, say, text, tv, tv_count
from .side import option

FIELD, RESET, STRIP, UNIDENTIFIED, REMOVE_RECENT = 21, 22, 23, 24, 25
ALL_SOURCE, CATALOG_SOURCE, LIBRARY_SOURCE = 31, 32, 33
KIND, SCOPE, LIBRARY_CHIP = 34, 35, 36
RECENT, PEOPLE, LIST = 38, 75, 100


class SearchPage(GridPage):
    HERE = SEARCH
    SKIN = "stremio-search.xml"
    PEOPLE = PEOPLE
    SHAPE = "poster"

    def __init__(self, *args, **about):
        self._initial_query = str(about.pop("query", "") or "").strip()
        self._preset = about.pop("preset", None)
        self.inside = bool(about.pop("inside", False))
        super().__init__(*args, **about)
        self.slot = search_model.new_slot()
        self.generation = 0
        self.session_id = None
        self.session_current = False
        self.revision = 0
        self.restart_depth = 0
        self.restart_waiting = False
        self.active = False
        self.interacted = False
        self.searchable_loaded = False
        self.failures = 0
        self.complete_since = None
        self.loading = False
        self.committed = ""
        self.sources = frozenset()
        self.scope = {}
        self.library = None
        self.kind = "all"
        self.searchable_items = []
        self.snapshot = None
        self.order = []
        self.unidentified_order = []
        self.unidentified_open = False
        self.previous_query = False
        self.people = []
        self.people_request = None
        self.recent = []
        self.save_history = True
        self.focus_anchor = None
        self.error = None
        self._record_on_answer = False
        self._poll_epoch = 0
        self._searchable_epoch = 0
        self._recent_epoch = 0
        self._scope_menu = None
        self._source_menu = None
        self._member_call = None
        self._member_serial = 0
        self._loading_more = False
        self._retries = set()
        self._last_more_revision = None
        self._legacy = False
        self._legacy_cursor = None
        self._legacy_has_more = False
        self._legacy_loading_more = False

    @property
    def query(self):
        return self.committed

    @property
    def partial(self):
        return isinstance(self.snapshot, dict) and self.snapshot.get("state") == "partial"

    @property
    def has_more(self):
        return any(one.get("hasMore") is True for one in (self.snapshot or {}).get("sources") or []
                   if isinstance(one, dict)) or self._legacy_has_more

    # Lifecycle

    def start(self):
        self.turn = self.fresh()
        self.active = True
        self.draw_rail()
        self.setProperty("eyebrow", tv("tv_nav_search"))
        self.setProperty("heading", tv("tv_global_search_title"))
        self.setProperty("note", "")
        self.setProperty("message", "")
        self.setProperty("state", "ready")
        self._clear()
        self.getControl(PEOPLE).reset()
        self.getControl(RECENT).reset()
        self._apply_preset()
        self._refresh_recent()
        self._load_searchable()
        self._draw_controls()
        self._draw_recent()
        self._draw_people()
        self._draw_results()
        self.setFocusId(FIELD)
        preset_query = self._preset.get("query") if isinstance(self._preset, dict) else None
        opening = self._initial_query or (str(preset_query).strip() if isinstance(preset_query, str) else "")
        if opening:
            self._start_search(opening, fresh_layout=True, record=True)

    def returned(self):
        if self.gone or self.session.closing:
            return
        self.active = True
        if self.restart_waiting and self.committed:
            self.restart_waiting = False
            self._start_search(self.committed, fresh_layout=False)
        elif self.session_id and self.session_current:
            self._wake_poll(self.generation, 0)

    def close(self):
        self.active = False
        self._poll_epoch += 1
        self.generation += 1
        search_id, self.session_id = self.session_id, None
        self.session_current = False
        self._member_serial += 1
        self._member_call = None
        super().close()
        self._delete(search_id)

    def _delete(self, search_id):
        if not search_id:
            return

        def end():
            try:
                self.client.global_search_end(search_id)
            except Exception:
                pass

        threading.Thread(target=end, daemon=True).start()

    def _covered(self, call, *args, **kwargs):
        self.active = False
        self._poll_epoch += 1
        try:
            return call(*args, **kwargs)
        finally:
            if not self.gone and not self.session.closing:
                self.active = True
                self.returned()

    def open_card(self, card, autoplay=False):
        return self._covered(super().open_card, card, autoplay)

    # Account limits and presets

    def _account(self):
        account = getattr(self.session, "account", None)
        return account if isinstance(account, dict) else {}

    def _limits(self):
        limits = getattr(self.session, "limits", None)
        return limits if isinstance(limits, dict) else {}

    def _child(self):
        return self._account().get("child") is True or self._limits().get("child") is True

    def _catalogue_available(self):
        account, limits = self._account(), self._limits()
        if account:
            return not account.get("child") or account.get("catalogue") is True
        if "nocatalogue" in limits:
            return not limits["nocatalogue"]
        return True

    def _people_available(self):
        return not self._child()

    def _apply_preset(self):
        catalogue = self._catalogue_available()
        self.sources = frozenset()
        self.scope = {}
        self.library = None
        self.kind = "all"
        if isinstance(self._preset, dict):
            state = search_model.apply_preset(self._preset, catalogue)
            self.sources, self.scope, self.library = state["sources"], state["scope"], state["library"]
        if not catalogue:
            self.sources = search_model.source_set(self.sources, False)

    # Filters, field and panels

    def _kind_label(self, kind):
        return tv({
            "all": "tv_global_search_kind_all",
            "movie": "tv_global_search_kind_movies",
            "series": "tv_global_search_kind_series",
        }.get(kind, "tv_global_search_kind_all"))

    def _draw_controls(self):
        with self.lock:
            hint = tv("tv_global_search_library_hint" if self.library else "tv_global_search_hint")
            self.setProperty("field", self.committed or hint)
            self.setProperty("kind", "%s · %s" % (tv("catalog_type"), self._kind_label(self.kind)))
            named, lit = (("all", ALL_SOURCE) if not self.sources else ("catalog", CATALOG_SOURCE) if self.sources == {"catalog"}
                          else ("libraries", LIBRARY_SOURCE) if self.sources == search_model.LIBRARY_SOURCES else ("custom", None))
            self.pick("sources", named, (ALL_SOURCE, CATALOG_SOURCE, LIBRARY_SOURCE), lit)
            scoped = self._catalogue_available() and self.library is None and search_model.includes_catalogue(self.sources, True)
            self.setProperty("scope", search_model.scope_label(self.scope, self.searchable_items, tv) if scoped else "")
            self.setProperty("library", tv("tv_search_library_chip") % self.library["title"] if self.library else "")
            self.setProperty("catalog", "1" if self._catalogue_available() else "")

    def _keyboard(self):
        typed = xbmcgui.Dialog().input(tv("tv_global_search_title"), defaultt=self.committed)
        words = typed.strip() if isinstance(typed, str) else ""
        if words:
            self._start_search(words, fresh_layout=True, record=True)

    def _set_sources(self, sources):
        catalogue = self._catalogue_available()
        sources = search_model.source_set(sources, catalogue)
        with self.lock:
            if sources == self.sources:
                return
            catalog = search_model.includes_catalogue(sources, catalogue)
            self.sources = sources
            if not catalog:
                self.scope = {}
            if sources != search_model.LIBRARY_SOURCES:
                self.library = None
        if catalog:
            self._load_searchable()
        self._draw_controls()
        self._after_filter()

    def _set_kind(self, kind):
        if kind not in search_model.KINDS or kind == self.kind:
            return
        self.kind = kind
        self._draw_controls()
        self._after_filter()

    def _set_scope(self, scope):
        catalogue = self._catalogue_available()
        if not catalogue or not search_model.includes_catalogue(self.sources, catalogue):
            return
        scope = search_model.normalise_scope(scope)
        if scope == self.scope and self.library is None:
            return
        self.scope, self.library = scope, None
        self._load_searchable()
        self._draw_controls()
        self._after_filter()

    def _clear_library(self):
        if self.library is None:
            return
        self.library = None
        self._draw_controls()
        self.setFocusId(LIBRARY_SOURCE)
        if self.committed:
            self._start_search(self.committed, fresh_layout=True)

    def _after_filter(self):
        self._draw_people()
        if self.committed:
            self._start_search(self.committed, fresh_layout=True)

    def _kind_panel(self):
        choices = [option(self._kind_label(one), (lambda picked=one: self._set_kind(picked)), on=one == self.kind)
                   for one in search_model.KINDS]
        self.open_side(tv("catalog_type"), choices)

    def _scope_panel(self):
        if not self._catalogue_available() or not search_model.includes_catalogue(self.sources, True):
            return
        self._load_searchable()
        menu = self.open_side(tv("catalog_search_scope"), self._scope_options())
        self._scope_menu = menu

    def _scope_options(self):
        out = []
        for row in search_model.scope_rows(self.searchable_items, self.scope):
            kind = row["kind"]
            if kind == "all":
                out.append(option(search_model.scope_label({}, (), tv), lambda: self._scope_chosen({}), on=row["selected"]))
            elif kind == "header":
                label = row["name"] + ("" if row["globalSearch"] else " ·")
                under = "" if row["globalSearch"] else tv("catalog_only_when_picked")
                out.append(option(label, None, under=under, off=True))
            elif kind == "addon":
                label = tv("catalog_all_catalogs") + ("" if row["globalSearch"] else " ·")
                scope = {"addonKey": row["addonKey"]}
                out.append(option(label, (lambda picked=scope: self._scope_chosen(picked)), on=row["selected"]))
            else:
                kind_word = tv("catalog_type_" + row["type"]) if row["type"] in ("movie", "series") else row["type"]
                label = "%s (%s)%s" % (row["name"], kind_word, "" if row["globalSearch"] else " ·")
                scope = {"addonKey": row["addonKey"], "catalogType": row["type"], "catalogId": row["id"]}
                out.append(option(label, (lambda picked=scope: self._scope_chosen(picked)), on=row["selected"]))
        return out

    def _scope_chosen(self, scope):
        self._scope_menu = None
        self._set_scope(scope)

    def _draw_strip(self):
        submitted = bool(self.committed)
        sources = (self.snapshot or {}).get("sources") if isinstance(self.snapshot, dict) else []
        state = self.snapshot.get("state") if isinstance(self.snapshot, dict) else None
        shown = submitted and search_model.strip_shown(state, sources or [])
        if not shown:
            return ""
        requested = 1 if self.library else (
            len(self.sources) if self.sources else (3 if self._catalogue_available() else 2)
        )
        return search_model.strip_text(self.snapshot, requested, tv, tv_count)

    def _strip_panel(self):
        if not self.committed:
            return
        sources = (self.snapshot or {}).get("sources") if isinstance(self.snapshot, dict) else []
        label = self.getProperty("strip") or tv("tv_global_search_state_loading")
        self._source_menu = self.open_side(label, self._source_options(sources or []), note="" if sources else label)

    def _source_options(self, sources):
        out = []
        for source in sources:
            if not isinstance(source, dict):
                continue
            label = str(source.get("label") or source.get("id") or "")
            state = search_model.source_state_text(source.get("state"), tv)
            out.append(option(label, None, under=state, off=True))
            if source.get("retryable") is True and source.get("id"):
                source_id = str(source["id"])
                out.append(option(tv("tv_global_search_retry"), (lambda own=source_id: self._retry_source(own)),
                                  under="%s · %s" % (label, state), keep=True))
        return out

    # Recent searches and people

    def history_cleared(self):
        self._refresh_recent()

    def _refresh_recent(self):
        self._recent_epoch += 1
        self.work(self._recent_job, self._recent_epoch)

    def _recent_job(self, turn, epoch):
        try:
            answer = self.client.search_state()
        except ApiError as error:
            if error.status == 401:
                raise
            return
        if not self.current(turn) or epoch != self._recent_epoch:
            return
        self._take_search_state(answer)

    def _take_search_state(self, answer):
        if not isinstance(answer, dict):
            return
        with self.lock:
            self.save_history = answer.get("saveHistory") is not False
            self.recent = [one for one in answer.get("recent") or []
                           if isinstance(one, dict) and isinstance(one.get("query"), str) and one["query"].strip()]
        self._draw_recent()

    def _draw_recent(self):
        control = self.getControl(RECENT)
        with self.lock:
            at = control.getSelectedPosition()
            items = [] if self.committed else [list_item(one["query"]) for one in self.recent]
            control.reset()
            if items:
                control.addItems(items)
                control.selectItem(max(0, min(at, len(items) - 1)))
            self.setProperty("recent", "1" if items else "")

    def _pick_recent(self):
        control = self.getControl(RECENT)
        at = control.getSelectedPosition()
        if not 0 <= at < len(self.recent):
            return
        self.setFocusId(FIELD)  # The list goes away with the search.
        self._start_search(self.recent[at]["query"], fresh_layout=True, record=True)

    def _forget_selected_recent(self):
        if self.committed or not self.recent:
            return
        control = self.getControl(RECENT)
        at = control.getSelectedPosition()
        if not 0 <= at < len(self.recent):
            at = 0
        query = self.recent[at]["query"]
        with self.lock:
            self.recent = [one for one in self.recent if one["query"] != query]
        self._draw_recent()
        if not self.recent:
            self.setFocusId(FIELD)
        else:
            self.getControl(RECENT).selectItem(min(at, len(self.recent) - 1))
        self.work(self._forget_job, query)

    def _forget_job(self, turn, query):
        try:
            answer = self.client.forget_search(query)
        except ApiError as error:
            if error.status == 401:
                raise
            if self.current(turn):
                self._refresh_recent()
            return
        if self.current(turn):
            self._take_search_state(answer)

    def _load_people(self, query):
        eligible = search_model.person_eligible(query, self.sources, self._people_available())
        with self.lock:
            if not eligible:
                self.people_request = None
                self.people = []
                clear = True
            elif self.people_request == query:
                return
            else:
                self.people_request = query
                self.people = []
                clear = False
        if clear:
            self._draw_people()
            return
        self._draw_people()
        self.work(self._people_job, query)

    def _people_job(self, turn, query):
        try:
            answer = self.client.search_people(query)
        except ApiError as error:
            if error.status == 401:
                raise
            answer = {}
        if not self.current(turn):
            return
        with self.lock:
            if self.people_request != query or self.committed != query or not search_model.person_eligible(
                    query, self.sources, self._people_available()):
                return
            found = answer.get("people") if isinstance(answer, dict) and isinstance(answer.get("people"), list) else []
            self.people = [one for one in found if isinstance(one, dict)]
        self._draw_people()

    def _draw_people(self):
        control = self.getControl(PEOPLE)
        with self.lock:
            anchor = self.focus_anchor
            people = list(self.people)
            at = next((index for index, one in enumerate(people)
                       if search_model.person_anchor(one.get("id")) == anchor), 0)
            items = []
            for one in people:
                item = list_item(str(one.get("name") or ""), search_model.person_under(one, tv))
                item.setProperty("initials", search_model.person_initials(one.get("name")))
                items.append(item)
            control.reset()
            if items:
                control.addItems(items)
                control.selectItem(max(0, min(at, len(items) - 1)))
            self.setProperty("people", "1" if items else "")
            snapshot = self.snapshot if isinstance(self.snapshot, dict) else {}
            empty = bool(snapshot and snapshot.get("state") != "partial" and not self.order
                         and not self.unidentified_order and not items)
            message = tv("tv_global_search_limit_reached" if snapshot.get("limitReached") is True
                         else "tv_global_search_empty") if empty else ""
            self.setProperty("message", message)
            self.setProperty("empty", message)
        for item, one in zip(items, people):
            self.session.art.put(item, "card", one.get("photo"))
        if not items and self.getFocusId() == PEOPLE:
            self.setFocusId(LIST if self.cards else FIELD)

    def _open_selected_person(self):
        control = self.getControl(PEOPLE)
        at = control.getSelectedPosition()
        if not 0 <= at < len(self.people):
            return
        from .person import open_person
        self._covered(open_person, self, search_model.person(self.people[at], tv))

    # Session and snapshots

    def _start_search(self, query, fresh_layout=True, record=False):
        query = str(query or "").strip()
        if not query:
            return
        with self.lock:
            previous = self.committed
            self.generation += 1
            generation = self.generation
            self.session_current = False
            self.restart_waiting = False
            self._loading_more = False
            self._retries = set()
            self._last_more_revision = None
            self._poll_epoch += 1
            self.complete_since = None
            if fresh_layout:
                self.interacted = False
                self.failures = 0
                self.restart_depth = 0
            self._record_on_answer = bool(record or (self._record_on_answer and query == previous))
            self.committed = query
            self.previous_query = self.snapshot is not None
            if query != previous:
                self.people = []
                self.people_request = None
                self.focus_anchor = None
            self.error = None
            self.loading = True
            self.setProperty("note", "")
            self.clearProperty("problem")
            self.setProperty("state", "ready" if self.snapshot is not None else "loading")
            body = search_model.request_body(query, self.kind, self.sources, self.library, self.scope,
                                             self.slot, generation, self._catalogue_available())
        self._draw_controls()
        self._draw_recent()
        self._draw_people()
        self._draw_results()
        self._load_people(query)
        self.work(self._start_job, query, generation, fresh_layout, body)

    def _start_job(self, turn, query, generation, fresh_layout, body):
        if self._legacy:
            self._legacy_search(turn, query, generation, fresh_layout, None)
            return
        try:
            answer = self.client.global_search_start(body)
        except ApiError as error:
            if error.status == 401:
                raise
            if not self.current(turn) or generation != self.generation:
                return
            if error.status == 404 and fresh_layout and self.restart_depth == 0:
                self._legacy = True
                self._legacy_search(turn, query, generation, fresh_layout, None)
                return
            if not fresh_layout and search_model.passing(error):
                self._retry_restart(turn, query, generation)
                return
            if search_model.lost(error, self.session_id is not None):
                self._expired(generation)
                return
            self._hard_failure(error, generation)
            return
        if not self.current(turn) or generation != self.generation:
            if isinstance(answer, dict):
                self._delete(answer.get("id") if isinstance(answer.get("id"), str) else None)
            return
        if not isinstance(answer, dict) or not isinstance(answer.get("id"), str) or not answer["id"] or not isinstance(answer.get("snapshot"), dict):
            self._hard_failure(ApiError(0, "", "Incomplete search answer"), generation)
            return
        if not self._apply_snapshot(answer["snapshot"], fresh_layout, turn, generation, answer["id"], True):
            self._delete(answer["id"])
            return
        if self.current(turn) and generation == self.generation and self._record_on_answer:
            self._record_on_answer = False
            self.work(self._record_job, query)
        self._wake_poll(generation, 0)

    def _record_job(self, turn, query):
        if not self.current(turn):
            return
        if self.save_history:
            try:
                self.client.record_search(query)
            except ApiError as error:
                if error.status == 401:
                    raise
            if not self.current(turn):
                return
        try:
            answer = self.client.search_state()
        except ApiError as error:
            if error.status == 401:
                raise
            return
        if self.current(turn):
            self._take_search_state(answer)

    def _retry_restart(self, turn, query, generation):
        self._transient_failure(generation)
        delay = search_model.failure_delay(self.failures)
        self.failures += 1
        self._wait(delay)
        if not self.current(turn) or generation != self.generation:
            return
        if self.active:
            self._start_search(query, fresh_layout=False)
        else:
            self.restart_waiting = True

    def _hard_failure(self, error, generation):
        if generation != self.generation:
            return
        with self.lock:
            self.loading = False
            self.error = error
        if self._has_results():
            self.setProperty("note", explain(error))
            self.setProperty("state", "ready")
            return
        raise error

    def _has_results(self):
        snapshot = self.snapshot if isinstance(self.snapshot, dict) else {}
        return bool(self.order or snapshot.get("unidentified") or self.people)

    def _transient_failure(self, generation):
        if generation != self.generation or self._has_results():
            return
        self.setProperty("problem", tv("detail_row_failed"))
        self.setProperty("state", "failed")

    def _wake_poll(self, generation, wait=0):
        with self.lock:
            if not self.active or self.gone or self.session.closing or not self.session_current:
                return
            if not isinstance(self.session_id, str) or generation != self.generation:
                return
            self._poll_epoch += 1
            epoch = self._poll_epoch
        self.work(self._poll_job, generation, epoch, wait)

    def _player_over(self):
        try:
            return bool(xbmc.getCondVisibility("Player.HasVideo"))
        except Exception:
            return False

    def _can_poll(self, turn, generation, epoch):
        return self.current(turn) and self.active and not self._player_over() and generation == self.generation and epoch == self._poll_epoch

    def _poll_job(self, turn, generation, epoch, wait):
        if wait:
            self._wait(wait)
        while self._can_poll(turn, generation, epoch):
            with self.lock:
                search_id, revision = self.session_id, self.revision
            if not search_id:
                return
            try:
                answer = self.client.global_search_poll(search_id, revision)
            except ApiError as error:
                if error.status == 401:
                    raise
                if not self._can_poll(turn, generation, epoch):
                    return
                if search_model.lost(error, True):
                    self._expired(generation)
                    return
                if not search_model.passing(error):
                    self._hard_failure(error, generation)
                    return
                delay = search_model.failure_delay(self.failures)
                self.failures += 1
                self._transient_failure(generation)
                self._wait(delay)
                continue
            if not self._can_poll(turn, generation, epoch):
                return
            self.failures = 0
            self.restart_depth = 0
            if not self._recover(turn, generation, search_id):
                return
            if isinstance(answer, dict) and answer.get("changed") is True and isinstance(answer.get("snapshot"), dict):
                if not self._apply_snapshot(answer["snapshot"], False, turn, generation, search_id):
                    return
                continue
            with self.lock:
                delay = search_model.poll_delay(self.snapshot, self.complete_since, time.monotonic())
            self._wait(delay)

    def _recover(self, turn, generation, search_id):
        with self.lock:
            if not self.current(turn) or generation != self.generation or self.session_id != search_id:
                return False
            self.error = None
            self.clearProperty("problem")
            if self.getProperty("state") == "failed":
                self.setProperty("state", "ready")
        return True

    def _expired(self, generation):
        with self.lock:
            if generation != self.generation or self.gone or self.session.closing:
                return
            self._poll_epoch += 1
            if self.restart_depth == 0:
                self.restart_depth = 1
                self.session_id = None
                self.session_current = False
                restart = True
            else:
                self.session_id = None
                self.session_current = False
                self.loading = False
                restart = False
        if restart and self.committed:
            self._start_search(self.committed, fresh_layout=False)
        elif not restart:
            self.failed(tv("tv_global_search_restart_failed"))

    def _apply_snapshot(self, snapshot, fresh_layout, turn, generation, search_id=None, starting=False):
        if not isinstance(snapshot, dict):
            return False
        with self.lock:
            if not self.current(turn) or generation != self.generation:
                return False
            if starting:
                self.session_id = search_id
                self.session_current = True
                self.restart_waiting = False
            elif search_id is not None and (not self.session_current or self.session_id != search_id):
                return False
            self._store_snapshot(snapshot, fresh_layout)
        self._draw_results()
        return True

    def _store_snapshot(self, snapshot, fresh_layout):
        """Replaces the snapshot and its display state. Call with `lock` held."""
        clusters = [one for one in snapshot.get("clusters") or [] if isinstance(one, dict) and one.get("key")]
        unidentified = [one for one in snapshot.get("unidentified") or [] if isinstance(one, dict) and one.get("key")]
        aliases = [one for one in snapshot.get("aliases") or [] if isinstance(one, dict)]
        old_snapshot = self.snapshot if isinstance(self.snapshot, dict) else {}
        old_order, old_clusters = list(self.order), old_snapshot.get("clusters") or []
        old_unidentified_order = list(self.unidentified_order)
        old_unidentified = old_snapshot.get("unidentified") or []
        previous_state = old_snapshot.get("state")
        if snapshot.get("state") == "complete" and previous_state != "complete":
            self.complete_since = time.monotonic()
        elif snapshot.get("state") != "complete":
            self.complete_since = None
        adopt = fresh_layout or not self.interacted
        self.order = [one["key"] for one in clusters] if adopt else search_model.merge_order(old_order, clusters, aliases)
        self.unidentified_order = ([one["key"] for one in unidentified] if adopt
                                   else search_model.merge_order(self.unidentified_order, unidentified, aliases))
        focus_order, focus_clusters = (
            (old_unidentified_order + old_order, old_unidentified + old_clusters)
            if self.unidentified_open else (old_order, old_clusters)
        )
        self.focus_anchor = search_model.retained_focus_anchor(
            self.focus_anchor, focus_order, focus_clusters,
            unidentified + clusters if self.unidentified_open else clusters, aliases
        )
        self.snapshot = snapshot
        revision = snapshot.get("revision")
        if isinstance(revision, int) and not isinstance(revision, bool):
            self.revision = revision
        self.previous_query = False
        self.error = None
        self.loading = False
        self.setProperty("state", "ready")
        self.clearProperty("problem")

    def _draw_results(self):
        close_source = False
        focus_strip = False
        source_menu = None
        strip_sources = []
        more = False
        with self.lock:
            snapshot = self.snapshot if isinstance(self.snapshot, dict) else None
            clusters = {one.get("key"): one for one in (snapshot or {}).get("clusters") or []
                        if isinstance(one, dict) and one.get("key")}
            primary = [clusters[key] for key in self.order if key in clusters]
            loose = {one.get("key"): one for one in (snapshot or {}).get("unidentified") or []
                     if isinstance(one, dict) and one.get("key")}
            unidentified = [loose[key] for key in self.unidentified_order if key in loose]
            if self.unidentified_open and not unidentified:
                self.unidentified_open = False
            # Their button stands above the grid here, so they open right under it.
            shown = (unidentified if self.unidentified_open else []) + primary
            cards = []
            for cluster in shown:
                anchor = search_model.cluster_anchor(cluster, self.focus_anchor)
                cards.append({
                    "name": str(cluster.get("title") or ""),
                    "under": " · ".join(search_model.card_captions(cluster, tv_count)),
                    "poster": cluster.get("poster") or cluster.get("background"),
                    "wide": None, "percent": 0, "watched": False,
                    "cluster": cluster, "anchor": anchor,
                })
            selected = 0
            if self.focus_anchor:
                for index, card in enumerate(cards):
                    cluster = card["cluster"]
                    if self.focus_anchor in (cluster.get("memberKeys") or ()) or card["anchor"] == self.focus_anchor:
                        selected = index
                        break
            old_strip = self.getProperty("strip")
            strip = self._draw_strip()
            self.setProperty("strip", strip)
            self.setProperty("previous", tv("tv_global_search_previous_query") if self.previous_query else "")
            limit = bool(snapshot and snapshot.get("limitReached") is True)
            self.setProperty("limit", tv("tv_global_search_limit_reached") if limit else "")
            complete_empty = bool(snapshot and snapshot.get("state") != "partial"
                                  and not primary and not unidentified and not self.people)
            message = ""
            if complete_empty:
                message = tv("tv_global_search_limit_reached" if limit else "tv_global_search_empty")
            self.setProperty("message", message)
            self.setProperty("empty", message)
            self.setProperty("unidentified", tv("tv_global_search_unidentified") % len(unidentified) if unidentified else "")
            self._refill(cards, selected)
            more = self.getFocusId() == LIST
            close_source = bool(old_strip and not strip and self._source_menu and self.side_open(self._source_menu))
            focus_strip = bool(old_strip and not strip and self.getFocusId() == STRIP)
            if close_source:
                focus_strip = True
            elif strip and self._source_menu and self.side_open(self._source_menu):
                source_menu = self._source_menu
                strip_sources = (snapshot or {}).get("sources") or []
        if close_source:
            self.close_side()
            self._source_menu = None
        elif source_menu is not None:
            self.fill_side(source_menu, self._source_options(strip_sources), note="",
                           title=self.getProperty("strip"))
        if focus_strip and self.current(self.turn):
            self.setFocusId(LIST if primary else 30)
        if more:
            self._near_more()

    # Older servers without global search

    def _legacy_search(self, turn, query, generation, fresh_layout, cursor):
        if not self.current(turn) or generation != self.generation:
            return
        catalogue = self._catalogue_available() and search_model.includes_catalogue(self.sources, True)
        kind, scope = self.kind, dict(self.scope)
        try:
            answer = self.client.search(query, cursor, kind, scope) if catalogue else {"items": [], "hasMore": False}
        except ApiError as error:
            if error.status == 401:
                raise
            if self.current(turn) and generation == self.generation:
                self._legacy_loading_more = False
                self._hard_failure(error, generation)
            return
        if not self.current(turn) or generation != self.generation:
            return
        snapshot = search_model.legacy_snapshot(answer)
        with self.lock:
            if not self.current(turn) or generation != self.generation:
                return
            if cursor and isinstance(self.snapshot, dict):
                old = [one for one in self.snapshot.get("clusters") or [] if isinstance(one, dict)]
                seen = {one.get("key") for one in old}
                snapshot["clusters"] = old + [one for one in snapshot.get("clusters") or [] if one.get("key") not in seen]
                snapshot["revision"] = self.revision + 1
            before = cursor
            next_cursor = answer.get("cursor") if isinstance(answer, dict) and isinstance(answer.get("cursor"), str) else None
            self._legacy_cursor = next_cursor
            self._legacy_has_more = bool(isinstance(answer, dict) and answer.get("hasMore") is True and next_cursor and next_cursor != before)
            self._legacy_loading_more = False
            self._store_snapshot(snapshot, fresh_layout)
        self._draw_results()
        if fresh_layout and self.current(turn) and generation == self.generation and self._record_on_answer:
            self._record_on_answer = False
            self.work(self._record_job, query)

    def _legacy_more(self, turn, generation, cursor):
        self._legacy_search(turn, self.committed, generation, False, cursor)

    # Membership and opening

    def _show_members(self, cluster, owner):
        anchor = search_model.cluster_anchor(cluster, self.focus_anchor)
        with self.lock:
            self.focus_anchor = anchor
            self.interacted = True
            search_id = self.session_id
        if not search_id:
            say(tv("tv_global_search_open_failed"))
            return
        self._member_serial += 1
        serial = self._member_serial
        menu = self.open_side(tv("tv_global_search_chooser_title") % str(cluster.get("title") or ""),
                              [], tv("tv_global_search_state_loading"), left=self._member_left)
        call = {
            "serial": serial, "menu": menu, "search_id": search_id, "anchor": anchor,
            "generation": self.generation, "cluster": cluster, "members": [], "page": None, "busy": True,
        }
        self._member_call = call
        self.work(self._members_job, call, 0)
        # A title with one place to open opens without a question, as on the TV. Only the window's own callback may open a page,
        # so it waits here; `xbmc.sleep` lets the other keys, and so Back, through.
        while call is self._member_call and call["busy"] and not self.gone and not monitor.abortRequested():
            xbmc.sleep(50)
        opens, target = call.get("opens", (None, None))
        if call is self._member_call and opens:
            self._member_call = None
            self.close_side()
            (self._open_canonical if opens == "canonical" else self._open_member)(target)

    def _member_left(self):
        self._member_serial += 1
        self._member_call = None

    def _members_job(self, turn, call, start):
        try:
            self._read_members(turn, call, start)
        finally:
            call["busy"] = False

    def _read_members(self, turn, call, start):
        if not self.current(turn) or call is not self._member_call or call["serial"] != self._member_serial:
            return
        try:
            answer = self.client.global_search_members(call["search_id"], call["anchor"], start)
        except ApiError as error:
            if error.status == 401:
                raise
            if call is not self._member_call or not self.current(turn) or not self.side_open(call["menu"]):
                return
            if search_model.lost(error, True):
                self.fill_side(call["menu"], [], tv("tv_global_search_open_failed"))
                self._expired(call["generation"])
            elif call["page"] is not None:
                self.fill_side(call["menu"], self._member_options(call, call["page"]), explain(error))
            else:
                self.fill_side(call["menu"], [], explain(error))
            return
        if not self.current(turn) or call is not self._member_call or call["serial"] != self._member_serial or not self.side_open(call["menu"]):
            return
        if not isinstance(answer, dict):
            self.fill_side(call["menu"], [], tv("tv_global_search_open_failed"))
            return
        members = [one for one in answer.get("members") or [] if isinstance(one, dict)]
        call["members"] = (call["members"] if start else []) + members
        page = dict(answer)
        page["members"] = call["members"]
        call["page"] = page
        decision, target = search_model.cluster_choice(page, str(call["cluster"].get("kind") or ""))
        if decision in ("canonical", "member") and not start:
            call["opens"] = (decision, target)
            return
        choices = self._member_options(call, page)
        if not self.fill_side(call["menu"], choices, "" if choices else tv("tv_global_search_open_failed")):
            self._member_call = None

    def _member_options(self, call, page):
        decision, target = search_model.cluster_choice(page, str(call["cluster"].get("kind") or ""))
        out = []
        if decision == "canonical":
            out.append(option(tv("tv_global_search_open_title_page"),
                              (lambda own=target: self._open_canonical(own)), on=True))
        elif decision == "member":
            out.append(option(search_model.member_label(target, tv),
                              (lambda own=target: self._open_member(own)),
                              under=search_model.member_note(target, tv), on=True))
        else:
            out = [option(search_model.member_label(one, tv),
                          (lambda own=one: self._open_member(own)),
                          under=search_model.member_note(one, tv)) for one in target]
            canonical = page.get("canonical")
            if isinstance(canonical, dict) and canonical.get("type") in ("movie", "series"):
                out.append(option(tv("tv_global_search_open_title_page"),
                                  (lambda own=canonical: self._open_canonical(own))))
        if page.get("nextFrom") is not None:
            out.append(option(tv("tv_global_search_load_more"),
                              (lambda own=call: self._more_members(own)), keep=True))
        return out

    def _more_members(self, call):
        if call is not self._member_call or call.get("busy") or call["page"].get("nextFrom") is None:
            return
        call["busy"] = True
        self.fill_side(call["menu"], [], tv("tv_global_search_state_loading"))
        self.work(self._members_job, call, call["page"]["nextFrom"])

    def _open_selected_cluster(self):
        with self.lock:
            at = self._selected()
            card = self.cards[at] if 0 <= at < len(self.cards) else None
            if card is None:
                return
            cluster = card["cluster"]
            self.focus_anchor = card["anchor"]
            self.interacted = True
        if not self._session_id_for_open():
            if self._legacy:
                self._open_legacy(cluster)
            else:
                say(tv("tv_global_search_open_failed"))
            return
        self._show_members(cluster, None)

    def _session_id_for_open(self):
        return isinstance(self.session_id, str) and bool(self.session_id)

    def _open_legacy(self, cluster):
        kind = cluster.get("kind")
        own = cluster.get("locator") or {}
        canonical = {"type": own.get("type") or kind, "id": own.get("id"), "name": cluster.get("title"), "poster": cluster.get("poster")}
        self._open_canonical(canonical)

    def _open_canonical(self, canonical):
        self._member_call = None
        canonical = canonical if isinstance(canonical, dict) else {}
        kind, own, name = canonical.get("type"), canonical.get("id"), canonical.get("name")
        if kind not in ("movie", "series") or not isinstance(own, str) or not own:
            say(tv("tv_global_search_open_failed"))
            return
        card = {
            "name": str(name or ""), "under": "", "poster": canonical.get("poster"), "wide": canonical.get("poster"),
            "open": {"type": kind, "id": own, "name": str(name or ""), "poster": canonical.get("poster")},
        }
        self.open_card(card)

    def _open_member(self, member):
        self._member_call = None
        member = member if isinstance(member, dict) else {}
        locator = member.get("locator") if isinstance(member.get("locator"), dict) else {}
        kind, name, poster = locator.get("kind"), str(member.get("title") or ""), member.get("poster")
        card = {"name": name, "under": str(member.get("sourceLabel") or ""), "poster": poster, "wide": poster}
        if kind == "catalog":
            own_type = locator.get("type") or member.get("kind")
            own = locator.get("id")
            if own_type not in ("movie", "series") or not isinstance(own, str) or not own:
                say(tv("tv_global_search_open_failed"))
                return
            card["under"] = search_model.addon_label(member)
            card["open"] = {"type": own_type, "id": own, "name": name, "poster": poster}
        elif kind == "local":
            path = locator.get("key")
            if not isinstance(path, str) or not path:
                say(tv("tv_global_search_open_failed"))
                return
            card["page"] = ("file" if locator.get("itemKind") == "file" else "local", path)
        elif kind == "remote":
            library, item = locator.get("libraryId"), locator.get("itemId")
            if not isinstance(library, str) or not library or not isinstance(item, str) or not item:
                say(tv("tv_global_search_open_failed"))
                return
            item_type = locator.get("itemType") or member.get("kind") or ""
            if item_type == "folder":
                card["page"] = ("remote-library", {"id": library, "name": str(member.get("sourceLabel") or "")})
                card["parent"] = item
                card["kind"] = "folder"
            else:
                card["page"] = ("remote", library, item)
                card["kind"] = "remote"
                card["itemType"] = item_type
        else:
            say(tv("tv_global_search_open_failed"))
            return
        self.open_card(card)

    # Paging, retries and terminal actions

    def _load_more(self):
        with self.lock:
            if self._loading_more or not self.session_id or not self.session_current:
                return
            if not any(one.get("hasMore") is True for one in (self.snapshot or {}).get("sources") or [] if isinstance(one, dict)):
                return
            self._loading_more = True
            generation, search_id = self.generation, self.session_id
        self.work(self._session_action, "page", None, search_id, generation)

    def _legacy_more_now(self):
        with self.lock:
            if self._legacy_loading_more or not self._legacy_has_more or not isinstance(self._legacy_cursor, str):
                return
            self._legacy_loading_more = True
            cursor, generation = self._legacy_cursor, self.generation
        self.work(self._legacy_more, generation, cursor)

    def _retry_source(self, source_id):
        with self.lock:
            if not self.session_id or not self.session_current or source_id in self._retries:
                return
            self._retries.add(source_id)
            generation, search_id = self.generation, self.session_id
        self.work(self._session_action, "retry", source_id, search_id, generation)

    def _session_action(self, turn, action, source_id, search_id, generation):
        attempt = 0
        try:
            while self.current(turn) and self.active and generation == self.generation:
                try:
                    if action == "page":
                        self.client.global_search_page(search_id)
                    else:
                        self.client.global_search_retry(search_id, source_id)
                except ApiError as error:
                    if error.status == 401:
                        raise
                    if search_model.lost(error, True):
                        break
                    if not search_model.passing(error):
                        return
                    self._wait(search_model.failure_delay(attempt))
                    attempt += 1
                    continue
                break
        finally:
            with self.lock:
                if generation == self.generation:
                    if action == "page":
                        self._loading_more = False
                    else:
                        self._retries.discard(source_id)
        self._wake_poll(generation, 0)

    def _near_more(self):
        if self.gone or not self.active:
            return
        if self._legacy:
            if self._legacy_has_more and self._selected() >= len(self.cards) - COLUMNS:
                self._legacy_more_now()
            return
        with self.lock:
            snapshot = self.snapshot if isinstance(self.snapshot, dict) else {}
            count = len([key for key in self.order if any(
                one.get("key") == key for one in snapshot.get("clusters") or [] if isinstance(one, dict))])
            selected = self._selected()
            if self.revision == self._last_more_revision:
                return
            has_more = any(one.get("hasMore") is True for one in snapshot.get("sources") or [] if isinstance(one, dict))
            if not has_more or not (selected >= count or near_end(selected, count, COLUMNS)):
                return
            self._last_more_revision = self.revision
        self._load_more()

    def _toggle_unidentified(self):
        self.unidentified_open = not self.unidentified_open
        self.focus_anchor = None
        self._draw_results()

    def _load_searchable(self):
        if self.searchable_loaded or not self._catalogue_available() or not search_model.includes_catalogue(self.sources, True):
            return
        self.searchable_loaded = True
        self._searchable_epoch += 1
        self.work(self._searchable_job, self._searchable_epoch)

    def _searchable_job(self, turn, epoch):
        try:
            answer = self.client.searchable()
        except ApiError as error:
            if error.status == 401:
                raise
            if epoch == self._searchable_epoch:
                self.searchable_loaded = False
            return
        if not self.current(turn) or epoch != self._searchable_epoch:
            return
        found = answer if isinstance(answer, list) else []
        with self.lock:
            self.searchable_items = [one for one in found if isinstance(one, dict)]
        self._draw_controls()
        if self._scope_menu and self.side_open(self._scope_menu):
            self.fill_side(self._scope_menu, self._scope_options())

    def _remember_focus(self):
        control = self.getFocusId()
        anchor = None
        with self.lock:
            if control == LIST:
                at = self._selected()
                if 0 <= at < len(self.cards):
                    anchor = self.cards[at]["anchor"]
            elif control == PEOPLE:
                at = self.getControl(PEOPLE).getSelectedPosition()
                if 0 <= at < len(self.people):
                    anchor = search_model.person_anchor(self.people[at].get("id"))
            if anchor:
                self.focus_anchor = anchor
                self.interacted = True

    def onFocus(self, control):
        if control in (LIST, PEOPLE):
            self._remember_focus()

    def moved(self):
        self._remember_focus()
        self._near_more()

    def acted(self, action):
        if self.getFocusId() == RECENT and action.getId() == MENU:
            self._forget_selected_recent()
            return
        if not self.rail_action(action):
            self.moved()

    def clicked(self, control):
        if control == RETRY:
            self._retry_error()
        elif control == FIELD:
            self._keyboard()
        elif control == RESET:
            self._reset()
        elif control == ALL_SOURCE:
            self._set_sources(())
        elif control == CATALOG_SOURCE:
            self._set_sources(("catalog",))
        elif control == LIBRARY_SOURCE:
            self._set_sources(search_model.LIBRARY_SOURCES)
        elif control == KIND:
            self._kind_panel()
        elif control == SCOPE:
            self._scope_panel()
        elif control == LIBRARY_CHIP:
            self._clear_library()
        elif control == STRIP:
            self._strip_panel()
        elif control == UNIDENTIFIED:
            self._toggle_unidentified()
        elif control == RECENT:
            self._pick_recent()
        elif control == REMOVE_RECENT:
            self._forget_selected_recent()
        elif control == PEOPLE:
            self._open_selected_person()
        elif control == LIST:
            self._open_selected_cluster()
        else:
            self.rail_click(control)

    def retry(self):
        self._retry_error()

    def _retry_error(self):
        if self.committed:
            self._start_search(self.committed, fresh_layout=True)
        else:
            self._refresh_recent()
            self._load_searchable()

    def _reset(self):
        self.close_side()
        with self.lock:
            search_id, self.session_id = self.session_id, None
            self._poll_epoch += 1
            self.generation += 1
            self.session_current = False
            self.restart_depth = 0
            self.restart_waiting = False
            self._record_on_answer = False
            self._loading_more = False
            self._retries = set()
            self._last_more_revision = None
            self._legacy = False
            self._legacy_cursor = None
            self._legacy_has_more = False
            self._legacy_loading_more = False
            self.committed = ""
            self.sources = search_model.source_set((), self._catalogue_available())
            self.scope, self.library, self.kind = {}, None, "all"
            self.snapshot = None
            self.order = []
            self.unidentified_order = []
            self.unidentified_open = False
            self.previous_query = False
            self.people = []
            self.people_request = None
            self.focus_anchor = None
            self.error = None
            self.loading = False
            self.complete_since = None
            self.failures = 0
            self.interacted = False
            self._member_serial += 1
            self._member_call = None
        self.clearProperty("problem")
        self.setProperty("state", "ready")
        self.setProperty("note", "")
        self._draw_controls()
        self._draw_recent()
        self._draw_people()
        self._draw_results()
        self.setFocusId(FIELD)
        self._load_searchable()
        self._delete(search_id)

    def top_button(self):
        return FIELD

    def _wait(self, seconds):
        if seconds <= 0 or self.gone or monitor.abortRequested():
            return
        started = time.monotonic()
        xbmc.sleep(max(1, int(seconds * 1000)))
        if self.gone or monitor.abortRequested():
            return
        if time.monotonic() - started < seconds * 0.5:
            time.sleep(seconds)
