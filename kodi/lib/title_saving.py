"""To library and Follow panels for a title page."""

import time
from concurrent.futures import ThreadPoolExecutor

import xbmcgui

from . import backends, model, saving_model as saving, stream
from .api import ApiError
from .shell import comma, language_name, say_date, say, text, tv, tv_count
from .side import option


class TitleSaving:
    """Mixed into the title page. Network work stays off the window callbacks."""

    def _save_live(self, turn, state):
        return (
            state.get("turn") == turn and self.current(turn)
            and getattr(self, "_saving_state", None) is state and not state.get("closed")
        )

    def close_side(self):
        with self._side_lock:
            state = getattr(self, "_saving_state", None)
            if state:
                state["closed"] = True
                self._saving_state = None
            super().close_side()

    def back_side(self):
        with self._side_lock:
            state = getattr(self, "_saving_state", None)
            if state and (state.get("lock_back") or state.get("kind") == "follow" and state.get("busy")):
                return
            if (
                state and state.get("native") and state.get("step") == "destinations"
                and len(state.get("versions") or []) > 1 and not state.get("busy")
            ):
                state["step"] = "versions"
                self._draw_title_saving(state)
                return
            super().back_side()
            if state and not self.side_open():
                state["closed"] = True
                if getattr(self, "_saving_state", None) is state:
                    self._saving_state = None

    def _finish_saving(self, turn, state, done=None):
        with self._side_lock:
            if not self._save_live(turn, state):
                return False
            state["closed"] = True
            self._saving_state = None
            super().close_side()
            if done:
                done()
        return True

    def _saving_back(self):
        self.back_side()

    def _notify(self, words):
        xbmcgui.Dialog().notification("Stremio Offline", words, time=3000, sound=False)

    def _saving_error(self, error):
        if error.status == 401:
            raise error
        if error.key == "err.bulkRemoteNotInRules":
            return tv("err_bulk_remote_not_in_rules")
        if error.status == 0:
            return tv("tv_err_generic")
        message = str(error).strip()
        if message and message != error.key:
            return message
        if error.status == 403:
            return tv("err_download_library_not_allowed")
        return tv("tv_err_generic")

    def _saving_read(self, turn, state, call, fallback):
        try:
            answer = call()
        except ApiError as error:
            if error.status == 401:
                raise
            return False, fallback
        if not self._save_live(turn, state):
            return False, fallback
        return answer is not None, answer

    def _saving_reads(self, turn, state, *asks):
        """Asks for (call, fallback) side by side; [(whether it answered, the answer)], or None once nobody waits."""
        with ThreadPoolExecutor(len(asks)) as pool:
            answers = [one.result() for one in [pool.submit(self._saving_read, turn, state, call, fallback) for call, fallback in asks]]
        return answers if self._save_live(turn, state) else None

    def _saving_title(self):
        meta = self.meta or {}
        return meta.get("name") or self.card_name

    def _title_poster(self):
        meta = self.meta or {}
        return meta.get("poster") or self.card.get("poster")

    def _title_background(self):
        meta = self.meta or {}
        return meta.get("background") or meta.get("poster") or self.card.get("wide") or self.card.get("poster")

    def _bulk_notice(self, added, skipped):
        parts = [tv_count("episodes_bulk_added", int(added or 0))]
        if int(skipped or 0) > 0:
            parts.append(tv_count("episodes_bulk_skipped", int(skipped)))
        self._notify(" ".join(parts))

    def _bulk_media(self):
        return saving.bulk_media(self.title_id, self.kind, self._title_poster(), self._title_background())

    def _library_name(self, libraries, library_id):
        found = next((one for one in libraries if isinstance(one, dict) and one.get("id") == library_id), None)
        return str(found.get("name") or found.get("id")) if found else tv("save_target_default_library")

    # To library: a film or one episode

    def _remote_backend(self):
        return self.client if isinstance(self.client, backends.RemoteBackend) else None

    def _choose_library_version(self):
        if not self.getProperty("library"):
            return
        remote = self._remote_backend()
        if remote:
            copy = remote.to_library(self._copy_source())
            if not copy:
                return
            if copy.get("kind") == "series":
                self._open_series_saving(copy)
            else:
                self._open_title_saving(native=copy)
            return
        if self.kind == "series":
            self._open_series_saving()
        else:
            self._open_title_saving()

    def _open_title_saving(self, target=None, native=None):
        target = dict(target or self._target() or {})
        if not target:
            say(text(32026))
            return
        if native is None:
            remote = self._remote_backend()
            copy = remote.to_library(self._copy_source()) if remote else None
            native = copy if copy and copy.get("kind") == "native" else None
        state = {
            "turn": self.turn, "kind": "title", "target": target, "profiles": [], "offered": [],
            "rules_failed": False, "settings": {}, "libraries": [], "busy": False,
            "closed": False, "lock_back": False, "rule": None, "selected": None,
            "library": None, "error": "", "note": "", "native": dict(native) if native else None,
            "versions": [], "version": None, "step": "destinations",
        }
        self._saving_state = state
        state["menu"] = self.open_side(tv(
            "save_to_library" if native else "bulk_title_movie" if self.kind == "movie" else "bulk_title_episode"))
        self.work(self._load_native_copy if native else self._load_title_saving, state)

    @staticmethod
    def _native_projected(raw):
        target = raw.get("downloadTarget") if isinstance(raw.get("downloadTarget"), dict) else {}
        return target.get("libraryId") or raw.get("downloadLibraryId")

    def _native_versions(self, raw_sources):
        made = []
        for raw in raw_sources:
            one = model.source(raw)
            if one and one.get("queue"):
                made.append({"raw": raw, "source": one})
        return made

    def _load_native_copy(self, turn, state):
        native = state["native"]
        ok, libraries = self._saving_read(turn, state, self.client.libraries, [])
        if not self._save_live(turn, state):
            return
        if native.get("all_versions"):
            target = state["target"]
            try:
                search = self._search(target)
                raws = []
                while self._save_live(turn, state):
                    done, known = search.done, len(raws)
                    raws = search.wait(known)
                    if not self._save_live(turn, state):
                        return
                    if done and len(raws) == known:
                        break
            except ApiError as error:
                if error.status == 401:
                    raise
                if not self._save_live(turn, state):
                    return
                state["error"] = self._saving_error(error)
                self._draw_title_saving(state)
                return
        else:
            raw = native.get("raw") if isinstance(native.get("raw"), dict) else {}
            raws = [raw] if raw else []
        state["libraries"] = saving.writable_libraries(
            libraries if ok and isinstance(libraries, list) else [],
            "series" if native.get("subject", {}).get("kind") == "episode" else "movie",
        )
        state["versions"] = self._native_versions(raws)
        if state["versions"]:
            preferred = next(
                (at for at, one in enumerate(state["versions"])
                 if one["raw"].get("sourceId") == native.get("source_id")), None)
            if preferred is None:
                preferred = max(
                    range(len(state["versions"])),
                    key=lambda at: state["versions"][at]["source"].get("size") or -1,
                )
            state["version"] = preferred
            projected = self._native_projected(state["versions"][preferred]["raw"])
            writable = {one.get("id") for one in state["libraries"]}
            state["library"] = projected if projected in writable else next(
                (one.get("id") for one in state["libraries"] if one.get("id")), None)
        state["step"] = "versions" if len(state["versions"]) > 1 else "destinations"
        self._draw_title_saving(state)

    def _native_version_labels(self, versions):
        labels = []
        for one in versions:
            raw = one["raw"]
            name = stream.name(raw) or tv("tv_version")
            size = model.size(one["source"].get("size"), comma())
            labels.append(" · ".join(part for part in (name, size) if part))
        counts = {}
        for label in labels:
            counts[label] = counts.get(label, 0) + 1
        return [
            tv("media_server_version_number") % (at + 1) if counts[label] > 1 else label
            for at, label in enumerate(labels)
        ]

    def _draw_native_copy(self, state):
        versions = state["versions"]
        options = []
        title = tv("save_to_library")
        if not versions:
            options.append(option(tv("media_server_download_disabled"), off=True))
        elif state["step"] == "versions":
            title = tv("media_server_versions")
            labels = self._native_version_labels(versions)
            for at, label in enumerate(labels):
                options.append(option(
                    label, lambda own=at: self._take_native_version(state, own),
                    on=at == state["version"], keep=True, off=state["busy"],
                ))
        elif state["libraries"]:
            for library in state["libraries"]:
                options.append(option(
                    str(library.get("name") or library.get("id")),
                    lambda own=library.get("id"): self._queue_native(state, own),
                    on=library.get("id") == state["library"], keep=True, off=state["busy"],
                ))
        else:
            options.append(option(tv("save_target_no_library"), off=True))
        self.fill_side(state["menu"], options, state["error"], title=title)

    def _take_native_version(self, state, at):
        if state["busy"] or not 0 <= at < len(state["versions"]):
            return
        state["version"] = at
        state["step"] = "destinations"
        state["error"] = ""
        projected = self._native_projected(state["versions"][at]["raw"])
        writable = {one.get("id") for one in state["libraries"]}
        state["library"] = projected if projected in writable else next(
            (one.get("id") for one in state["libraries"] if one.get("id")), None)
        self._draw_native_copy(state)

    def _queue_native(self, state, library_id):
        if state["busy"] or state["version"] is None:
            return
        if not any(one.get("id") == library_id for one in state["libraries"]):
            return
        state["library"] = library_id
        state["busy"] = True
        state["lock_back"] = True
        state["error"] = ""
        self._draw_native_copy(state)
        self.work(self._post_native, state, state["version"], library_id)

    def _post_native(self, turn, state, at, library_id):
        version = state["versions"][at]
        raw = version["raw"]
        body = saving.native_download_body(
            state["native"]["subject"], raw.get("sourceId") or raw.get("id"),
            library_id, self._native_projected(raw),
        )
        try:
            with self.session.writes:
                answer = self.client.download(body)
            if not self._save_live(turn, state):
                return
        except ApiError as error:
            if error.status == 401:
                raise
            if self._save_live(turn, state):
                state["busy"] = False
                state["lock_back"] = False
                state["error"] = self._saving_error(error)
                self._draw_native_copy(state)
            return
        if not self._finish_saving(turn, state):
            return
        status = answer.get("status") if isinstance(answer, dict) else None
        self._notify(tv("downloads_waiting_debrid") if status == "waiting" else tv("save_queued"))

    def _load_title_saving(self, turn, state):
        self._load_title_inputs(turn, state)
        if not self._save_live(turn, state):
            return
        self._draw_title_saving(state)

    def _load_title_inputs(self, turn, state):
        source_id = self.title_id if self.kind == "movie" else state["target"].get("source_id") or ""
        read = self._saving_reads(
            turn, state, (self.client.source_profiles, []), (self.client.settings, {}), (self.client.libraries, []), (self.client.addons, []),
            (lambda: self.client.stream_sources(self.kind, source_id), []))
        if not read:
            return
        (profiles_ok, profiles), (ok, settings), (libraries_ok, libraries), (addons_ok, addons), (source_ok, providers) = read
        state["profiles"] = profiles if profiles_ok and isinstance(profiles, list) else []
        state["rules_failed"] = not profiles_ok
        state["offered"] = saving.offered_rules(state["profiles"])
        state["settings"] = settings if ok and isinstance(settings, dict) else {}
        state["rule"] = saving.default_rule_id(state["profiles"], state["settings"].get("downloadSourceProfile"))
        state["libraries"] = saving.writable_libraries(libraries if libraries_ok else [], self.kind)
        keys = [one.get("key") for one in providers if isinstance(one, dict) and one.get("key")] if source_ok else []
        addon_library = saving.addon_library_id(addons if addons_ok else [], keys, self.kind)
        state["library"] = saving.preferred_library_id(state["libraries"], self.kind, addon=addon_library)
        if state["rules_failed"] or not state["offered"]:
            state["note"] = tv("rules_unavailable")
        state["selected"] = self._known_source(turn, state)
        if not self._save_live(turn, state):
            return
        if state["selected"]:
            # As on the TV: one more OK saves what Play means, the rules are under it.
            state["menu"].at = 0
        self._draw_title_saving(state)
        state["selected"], source_error = self._saving_source(turn, state, state["target"], state["settings"], state["profiles"])
        if not self._save_live(turn, state):
            return
        if source_error:
            state["error"] = state["error"] or self._saving_error(source_error)

    def _known_source(self, turn, state):
        """What Play means, when no search has to be waited for."""
        chosen = self._chosen_of(state["target"])
        if chosen:
            return chosen if chosen.get("queue") else None
        search = self._searches.get(state["target"].get("source_id"))
        if not search or not search.done or not search.usable:
            return None
        return self._saving_source(turn, state, state["target"], state["settings"], state["profiles"])[0]

    def _saving_source(self, turn, state, target, settings, profiles, copyable_only=True):
        try:
            search = self._search(target)
            raws = []
            while self._save_live(turn, state):
                done, known = search.done, len(raws)
                raws = search.wait(known)
                if not self._save_live(turn, state):
                    return None, None
                if done and len(raws) == known:
                    break
            if not self._save_live(turn, state):
                return None, None
        except ApiError as error:
            if error.status == 401:
                raise
            return None, error
        order = getattr(self, "_source_order", "") or self.client.source_order()
        sources = model.arrange(raws, order)
        chosen = self._active_source(sources, target, self._known_position(target["key"]))
        return (chosen if chosen and (not copyable_only or chosen.get("queue")) else None), None

    def _source_text(self, source):
        if not source:
            return ""
        raw = source.get("raw") or {}
        hints = raw.get("behaviorHints") if isinstance(raw.get("behaviorHints"), dict) else {}
        if source.get("remote"):
            name = stream.where(raw, tv)
        elif source.get("local"):
            name = raw.get("libraryName")
        else:
            name = raw.get("addonName")
        if not name:
            name = hints.get("filename") if source.get("local") else source.get("label")
        return " · ".join(part for part in (str(name or ""), model.size(source.get("size"), comma())) if part)

    def _title_saving_options(self, state):
        options = []
        selected = state.get("selected")
        if selected:
            options.append(option(
                tv("rules_selected_source"), lambda: self._take_title_source(state),
                under=self._source_text(selected), keep=True, off=state["busy"],
            ))
        for profile in state["offered"]:
            summary = saving.rule_summary(profile, tv, language_name, comma())
            options.append(option(
                saving.rule_name(profile, tv), lambda own=profile.get("id"): self._take_title_rule(state, own),
                under=summary, on=profile.get("id") == state["rule"], keep=True,
                off=state["busy"],
            ))
        options.append(option(
            "%s · %s" % (tv("nav_library"), self._library_name(state["libraries"], state["library"])),
            lambda: self._open_library_option(state), keep=True, off=state["busy"]))
        can_submit = bool(state["rule"] and not state["busy"])
        options.append(option(
            tv("save_adding" if state["busy"] else "bulk_add"),
            lambda: self._submit_title_rule(state), keep=True, off=not can_submit))
        return options

    def _title_saving_note(self, state):
        return state["error"] or state["note"]

    def _draw_title_saving(self, state):
        if state.get("native"):
            return self._draw_native_copy(state)
        self.fill_side(state["menu"], self._title_saving_options(state), self._title_saving_note(state))

    def _take_title_rule(self, state, profile_id):
        if state["busy"] or not any(one.get("id") == profile_id for one in state["offered"]):
            return
        state["rule"] = profile_id
        state["error"] = ""
        state["note"] = ""
        self._draw_title_saving(state)

    def _open_library_option(self, state):
        libraries = saving.writable_libraries(state["libraries"], self.kind)
        options = [option(
            str(one.get("name") or one.get("id")), lambda own=one.get("id"): self._take_library(state, own),
            on=one.get("id") == state["library"], keep=True) for one in libraries]
        state["library_menu"] = self.open_side(
            tv("nav_library"), options, "" if options else tv("save_target_no_library"))

    def _take_library(self, state, library_id):
        if state["busy"] or not any(one.get("id") == library_id for one in state["libraries"]):
            return
        state["library"] = library_id
        state["error"] = ""
        if state["kind"] == "title":
            self._draw_title_saving(state)
        elif state["kind"] == "follow":
            self._refresh_follow_setup(state)
        else:
            self._start_series_prepare(state)
        self.back_side()

    def _take_title_source(self, state):
        if state["busy"] or not state.get("selected"):
            return
        if not state["libraries"]:
            state["error"] = tv("tv_no_library_to_save")
            self._draw_title_saving(state)
            return
        state["busy"] = True
        state["lock_back"] = True
        state["error"] = ""
        self._draw_title_saving(state)
        self.work(self._submit_title_source, state)

    def _submit_title_source(self, turn, state):
        target = state["target"]
        raw = state["selected"]["raw"]
        library_id = state["library"]
        if isinstance(raw.get("remoteItem"), dict):
            projected = raw.get("downloadLibraryId") or (
                (raw.get("downloadTarget") or {}).get("libraryId") if isinstance(raw.get("downloadTarget"), dict) else None)
            writable = {one.get("id") for one in state["libraries"]}
            if projected in writable:
                library_id = None
        body = saving.single_download_body(
            saving.player_title(self._saving_title(), self.kind, target.get("season"), target.get("episode"), target.get("episode_name")),
            raw.get("sourceId") or state["selected"].get("id"),
            saving.single_media(
                self._saving_title(), self.kind, self.title_id, self._title_poster(), self._title_background(),
                year=self._movie_year(), season=target.get("season"), episode=target.get("episode"),
                episode_title=target.get("episode_name")),
            library_id,
        )
        try:
            with self.session.writes:
                answer = self.client.download(body)
            if not self._save_live(turn, state):
                return
        except ApiError as error:
            if error.status == 401:
                raise
            if self._save_live(turn, state):
                state["busy"] = False
                state["lock_back"] = False
                state["error"] = self._saving_error(error)
                self._draw_title_saving(state)
            return
        if not self._finish_saving(turn, state):
            return
        status = answer.get("status") if isinstance(answer, dict) else None
        self._notify(tv("downloads_waiting_debrid") if status == "waiting" else tv("save_queued"))

    def _movie_year(self):
        raw = str((self.meta or {}).get("releaseInfo") or self.card.get("year") or "")[:4]
        return int(raw) if raw.isdigit() else None

    def _submit_title_rule(self, state):
        profile = next((one for one in state["offered"] if one.get("id") == state["rule"]), None)
        if not profile or state["busy"]:
            return
        state["busy"] = True
        state["lock_back"] = True
        state["error"] = ""
        self._draw_title_saving(state)
        self.work(self._post_title_rule, state, profile)

    def _title_rule_episodes(self, target):
        if self.kind == "movie":
            return [{"id": self.title_id, "title": self._saving_title()}]
        made = saving.bulk_episode({
            "id": target.get("source_id"), "season": target.get("season"),
            "episode": target.get("episode"), "title": target.get("episode_name"),
        })
        return [made] if made else []

    def _post_title_rule(self, turn, state, profile):
        body = saving.bulk_download_body(
            self._saving_title(), self.kind, self._title_rule_episodes(state["target"]), profile,
            self._bulk_media(), state["library"],
        )
        try:
            with self.session.writes:
                answer = self.client.download_bulk(body)
            if not self._save_live(turn, state):
                return
        except ApiError as error:
            if error.status == 401:
                raise
            if self._save_live(turn, state):
                state["busy"] = False
                state["lock_back"] = False
                state["error"] = self._saving_error(error)
                self._draw_title_saving(state)
            return
        added = answer.get("added") if isinstance(answer, dict) else 0
        skipped = answer.get("skipped") if isinstance(answer, dict) else 0
        if not self._finish_saving(turn, state):
            return
        self._bulk_notice(added, skipped)

    # To library: a series

    def _open_series_saving(self, copy=None):
        target = self._target()
        if copy is None and self._remote_backend():
            copy = self.client.to_library(self._copy_source())
        remote = copy if isinstance(copy, dict) and copy.get("kind") == "series" else None
        state = {
            "turn": self.turn, "kind": "series", "target": dict(target) if target else None, "profiles": [], "offered": [],
            "rules_failed": False, "settings": {}, "libraries": [], "addons": [], "active": None,
            "rule": None, "library": None, "prepared": None, "preparing": False, "prepare_error": "",
            "prepare_serial": 0, "scope": None, "season": target.get("season") if target else None,
            "specials": False, "busy": False, "done": 0, "total": 0, "queue_error": "",
            "failed_added": 0, "closed": False, "lock_back": False, "loaded": False,
            "scope_menu": None, "settings_menu": None,
            "remote_origin": dict(remote["origin"]) if remote else None,
            "native": dict(remote["selected"]) if remote and remote.get("selected") else None,
        }
        self._saving_state = state
        state["scope_menu"] = self.open_side(tv("tv_download_which_episodes"))
        self.work(self._load_series_saving, state)

    def _load_series_saving(self, turn, state):
        source_id = (state["target"] or {}).get("source_id") or self._series_source_video_id()
        read = self._saving_reads(
            turn, state, (self.client.source_profiles, []), (self.client.settings, {}), (self.client.libraries, []), (self.client.addons, []),
            (lambda: self.client.stream_sources("series", source_id) if source_id else [], []))
        if not read:
            return
        (profiles_ok, profiles), (ok, settings), (libraries_ok, libraries), (addons_ok, addons), (source_ok, providers) = read
        state["profiles"] = profiles if profiles_ok and isinstance(profiles, list) else []
        state["rules_failed"] = not profiles_ok
        state["offered"] = saving.offered_rules(state["profiles"])
        state["settings"] = settings if ok and isinstance(settings, dict) else {}
        state["rule"] = saving.default_rule_id(state["profiles"], state["settings"].get("downloadSourceProfile"))
        state["libraries"] = saving.writable_libraries(libraries if libraries_ok else [], "series")
        state["addons"] = addons if addons_ok and isinstance(addons, list) else []
        keys = [one.get("key") for one in providers if isinstance(one, dict) and one.get("key")] if source_ok else []
        addon_library = saving.addon_library_id(state["addons"], keys, "series")
        state["library"] = (
            None if state.get("remote_origin")
            else saving.preferred_library_id(state["libraries"], "series", addon=addon_library)
        )
        if state["target"]:
            self.work(self._load_series_source, state)
        state["loaded"] = True
        self._draw_series_scope(state)
        if state["rule"]:
            state["preparing"] = True
            state["prepare_serial"] += 1
            self._redraw_series_saving(state)
            self._prepare_series(turn, state, state["prepare_serial"])
        else:
            self._redraw_series_saving(state)

    def _load_series_source(self, turn, state):
        """The chosen episode's own source; the scopes are offered before it is known."""
        active, error = self._saving_source(
            turn, state, state["target"], state["settings"], state["profiles"],
            copyable_only=not bool(state.get("remote_origin")),
        )
        if not self._save_live(turn, state):
            return
        state["active"] = active
        if state.get("remote_origin") and active:
            copy = self.client.to_library(active)
            if isinstance(copy, dict) and copy.get("selected"):
                state["native"] = copy["selected"]
        if error and not state["queue_error"]:
            state["queue_error"] = self._saving_error(error)
        self._redraw_series_saving(state)

    def _series_source_video_id(self):
        videos = [
            one for one in (self.meta or {}).get("videos") or []
            if isinstance(one, dict) and one.get("id") and isinstance(one.get("season"), int)
            and one.get("season") >= 1 and isinstance(one.get("episode"), int)
        ]
        videos.sort(key=lambda one: (one["season"], one["episode"]))
        return videos[0]["id"] if videos else ""

    @staticmethod
    def _series_selected_prepared(state):
        target = state.get("target") or {}
        selected = {"id": target.get("source_id"), "season": target.get("season"), "episode": target.get("episode"), "status": "ready"}
        prepared = (state.get("prepared") or {}).get("episodes") or []
        return next((one for one in prepared if one.get("id") == selected["id"]), None), selected

    def _series_scope_episodes(self, state, scope, season=None, selected=None):
        prepared = (state.get("prepared") or {}).get("episodes") or []
        chosen, fallback = self._series_selected_prepared(state)
        if scope == "season" and season is None:
            season = state.get("season")
        return saving.prepared_scope_episodes(
            prepared, scope, chosen or fallback if selected is None else selected,
            season=season, include_specials=state.get("specials") is True)

    def _series_scope_ready(self, state, scope, season=None):
        return len(saving.prepared_ready(self._series_scope_episodes(state, scope, season=season)))

    def _series_scope_labels(self, state):
        prepared = bool(state["prepared"]) and not state["preparing"]
        preparing = tv("series_bulk_preparing") if state["preparing"] else ""
        return prepared, preparing

    def _series_scope_options(self, state):
        if not state["loaded"]:
            return None
        prepared, preparing = self._series_scope_labels(state)
        target = state.get("target") or {}
        selected = bool(target.get("source_id"))
        active = state.get("active")
        options = []

        def labels(label, scope, season=None):
            return "%s · %d" % (label, self._series_scope_ready(state, scope, season)) if prepared else label

        if state.get("remote_origin"):
            if state.get("native"):
                options.append(option(
                    tv("tv_download_this_episode"), lambda: self._series_this_source(state),
                    under=saving.episode_line(target.get("season"), target.get("episode"), target.get("episode_name")),
                    keep=True, off=state["busy"]))
            options.append(option(
                labels(tv("tv_series_bulk_season_picker"), "all"),
                lambda: self._open_series_seasons(state), under=preparing, keep=True))
            options.append(option(
                labels(tv("tv_download_all_episodes"), "all"),
                lambda: self._pick_series_scope(state, "all"), under=preparing, keep=True))
            prepared_episodes = (state.get("prepared") or {}).get("episodes") or []
            if any(isinstance(one, dict) and one.get("season") == 0 for one in prepared_episodes):
                label = tv("episodes_specials")
                if prepared:
                    label += " · %d" % self._series_scope_ready(state, "season", 0)
                options.append(option(
                    label, lambda: self._toggle_series_specials(state), under=preparing,
                    on=state["specials"], keep=True))
            return options

        if active and selected:
            options.append(option(
                tv("series_bulk_this_source"), lambda: self._series_this_source(state),
                under=saving.episode_line(target.get("season"), target.get("episode"), target.get("episode_name")),
                keep=True, off=state["busy"]))
        if selected:
            season = target.get("season") or 0
            if not active:
                options.append(option(
                    labels(tv("tv_download_this_episode"), "episode"),
                    lambda: self._pick_series_scope(state, "episode"), under=preparing, keep=True))
            options.append(option(
                labels(tv("tv_download_this_season") % season, "season", season),
                lambda: self._pick_series_scope(state, "season", season), under=preparing, keep=True))
            options.append(option(
                labels(tv("tv_download_from_episode"), "from"),
                lambda: self._pick_series_scope(state, "from"), under=preparing, keep=True))
        else:
            options.append(option(
                labels(tv("tv_series_bulk_season_picker"), "all"),
                lambda: self._open_series_seasons(state), under=preparing, keep=True))
        options.append(option(
            labels(tv("tv_download_all_episodes"), "all"),
            lambda: self._pick_series_scope(state, "all"), under=preparing, keep=True))
        prepared_episodes = (state.get("prepared") or {}).get("episodes") or []
        if any(isinstance(one, dict) and one.get("season") == 0 for one in prepared_episodes):
            label = tv("episodes_specials")
            if prepared:
                label += " · %d" % self._series_scope_ready(state, "season", 0)
            options.append(option(
                label, lambda: self._toggle_series_specials(state), under=preparing,
                on=state["specials"], keep=True))
        return options

    def _draw_series_scope(self, state):
        self.fill_side(state["scope_menu"], self._series_scope_options(state),
                       state["queue_error"] or (
                           tv("rules_unavailable")
                           if state["rules_failed"] or state["loaded"] and not state["offered"] else ""))

    def _series_this_source(self, state):
        target = dict(state["target"])
        native = state.get("native")
        self.close_side()
        self._open_title_saving(target, native=native if state.get("remote_origin") else None)

    def _pick_series_scope(self, state, scope, season=None):
        state["scope"] = scope
        if scope == "season":
            state["season"] = season
        state["queue_error"] = ""
        self._open_series_settings(state)

    def _open_series_seasons(self, state):
        options = self._series_season_options(state)
        state["seasons_menu"] = self.open_side(
            tv("tv_series_bulk_seasons_title"), options, "" if options else tv("series_bulk_nothing"))

    def _series_season_options(self, state):
        episodes = (state.get("prepared") or {}).get("episodes") or []
        seasons = sorted({one.get("season") for one in episodes if isinstance(one.get("season"), int) and one.get("season") >= 1})
        return [option(
            "%s · %d" % (tv("episodes_season_number") % season, self._series_scope_ready(state, "season", season)),
            lambda own=season: self._take_series_season(state, own), keep=True) for season in seasons]

    def _take_series_season(self, state, season):
        state["scope"], state["season"] = "season", season
        state["queue_error"] = ""
        state["seasons_menu"] = None
        self.back_side()
        self._open_series_settings(state)

    def _toggle_series_specials(self, state):
        state["specials"] = not state["specials"]
        self._draw_series_scope(state)

    def _open_series_settings(self, state):
        menu = self.open_side(tv("tv_download_settings"), self._series_settings_options(state), self._series_settings_note(state))
        state["settings_menu"] = menu
        return menu

    def _series_settings_summary(self, state):
        if state["rules_failed"] or not state["offered"]:
            return tv("series_bulk_nothing")
        if state["preparing"] or not state["prepared"]:
            return tv("series_bulk_preparing" if not state["prepare_error"] else "series_bulk_nothing")
        counts = saving.prepared_counts(self._series_scope_episodes(state, state["scope"]))
        if counts["ready"] == 0:
            return tv("series_bulk_nothing")
        parts = [tv_count("series_bulk_ready", counts["ready"])]
        if counts["inTarget"]:
            parts.append(tv("series_bulk_in_target") % counts["inTarget"])
        if counts["queued"]:
            parts.append(tv("series_bulk_queued") % counts["queued"])
        if counts["unreleased"]:
            parts.append(tv("series_bulk_unreleased") % counts["unreleased"])
        if counts["unnumbered"]:
            parts.append(tv("series_bulk_unnumbered") % counts["unnumbered"])
        return " · ".join(parts)

    def _series_settings_note(self, state):
        lines = [self._series_settings_summary(state), tv("series_bulk_sources_later")]
        prepared = state.get("prepared")
        if isinstance(prepared, dict) and not ((prepared.get("listing") or {}).get("complete") is True):
            lines.append(tv("series_bulk_incomplete"))
        if state["prepare_error"]:
            lines.append(state["prepare_error"])
        if state["queue_error"]:
            line = state["queue_error"]
            if state["failed_added"]:
                line += " " + tv_count("series_bulk_partly_added", state["failed_added"])
            lines.append(line)
        if not state["libraries"] and not state.get("remote_origin"):
            lines.append(tv("save_target_no_library"))
        return "\n".join(part for part in lines if part)

    def _series_settings_options(self, state):
        options = []
        prepared = state.get("prepared")
        complete = isinstance(prepared, dict) and (prepared.get("listing") or {}).get("complete") is True
        if isinstance(prepared, dict) and not complete:
            options.append(option(tv("tv_try_again"), lambda: self._retry_series_prepare(state), keep=True))
        profile = next((one for one in state["offered"] if one.get("id") == state["rule"]), None)
        if profile:
            options.append(option(
                "%s · %s" % (tv("rules_title"), saving.rule_name(profile, tv)),
                lambda: self._open_series_rules(state), keep=True, off=state["busy"]))
        options.append(option(
            "%s · %s" % (tv("nav_library"), self._series_library_name(state)),
            lambda: self._open_library_option(state), keep=True, off=state["busy"]))
        scoped = self._series_scope_episodes(state, state["scope"])
        skipped = [one for one in scoped if one.get("status") != "ready"]
        if skipped:
            options.append(option(
                tv("tv_series_bulk_skipped_row") % len(skipped),
                lambda: self._open_series_skipped(state, skipped), keep=True))
        ready = len(saving.prepared_ready(scoped))
        can_submit = complete and ready > 0 and not state["busy"] and not state["preparing"]
        label = (
            tv("series_bulk_adding") % (state["done"], state["total"])
            if state["busy"] else tv_count("series_bulk_add", ready)
        )
        options.append(option(label, lambda: self._submit_series(state), keep=True, off=not can_submit))
        return options

    def _series_library_name(self, state):
        if state.get("remote_origin") and not state.get("library"):
            target = (state.get("prepared") or {}).get("target")
            if isinstance(target, dict) and target.get("libraryName"):
                return str(target["libraryName"])
        return self._library_name(state["libraries"], state["library"])

    def _redraw_series_saving(self, state):
        if state.get("scope_menu"):
            self._draw_series_scope(state)
        if state.get("settings_menu"):
            self.fill_side(state["settings_menu"], self._series_settings_options(state), self._series_settings_note(state))
        if state.get("rules_menu"):
            self.fill_side(state["rules_menu"], self._series_rule_options(state), state.get("prepare_error") or "")
        if state.get("seasons_menu"):
            seasons = self._series_season_options(state)
            self.fill_side(
                state["seasons_menu"], seasons, "" if seasons else tv("series_bulk_nothing"))

    def _open_series_rules(self, state):
        state["rules_menu"] = self.open_side(tv("rules_title"), self._series_rule_options(state), state["prepare_error"])

    def _series_rule_options(self, state):
        options = []
        for profile in state["offered"]:
            options.append(option(
                saving.rule_name(profile, tv), lambda own=profile.get("id"): self._take_series_rule(state, own),
                under=saving.rule_summary(profile, tv, language_name, comma()),
                on=profile.get("id") == state["rule"], keep=True))
        return options

    def _take_series_rule(self, state, profile_id):
        if not any(one.get("id") == profile_id for one in state["offered"]):
            return
        state["rule"] = profile_id
        state["prepare_error"] = ""
        self._start_series_prepare(state)
        self._redraw_series_saving(state)
        self.back_side()

    def _start_series_prepare(self, state):
        state["prepare_serial"] += 1
        state["preparing"] = True
        state["prepared"] = None
        state["prepare_error"] = ""
        self._redraw_series_saving(state)
        self.work(self._prepare_series, state, state["prepare_serial"])

    def _retry_series_prepare(self, state):
        if state["busy"] or not state["rule"]:
            return
        self._start_series_prepare(state)

    def _prepare_series(self, turn, state, serial):
        profile = next((one for one in state["offered"] if one.get("id") == state["rule"]), None)
        if not profile:
            if self._save_live(turn, state) and state["prepare_serial"] == serial:
                state["preparing"] = False
                self._redraw_series_saving(state)
            return
        body = saving.prepare_series_body(
            self._saving_title(), profile, self._series_bulk_media(state),
            (self.meta or {}).get("videos") or [], state["library"], state.get("remote_origin"),
        )
        try:
            answer = self.client.prepare_bulk(body)
            if not self._save_live(turn, state) or state["prepare_serial"] != serial:
                return
        except ApiError as error:
            if error.status == 401:
                raise
            if self._save_live(turn, state) and state["prepare_serial"] == serial:
                state["preparing"] = False
                state["prepare_error"] = self._saving_error(error)
                self._redraw_series_saving(state)
            return
        state["prepared"] = answer if isinstance(answer, dict) else {}
        state["preparing"] = False
        state["prepare_error"] = ""
        self._redraw_series_saving(state)

    def _series_bulk_media(self, state):
        origin = state.get("remote_origin")
        return saving.bulk_media(origin.get("seriesItemId"), "series") if origin else self._bulk_media()

    def _open_series_skipped(self, state, skipped):
        options = [option(tv("tv_back"), lambda: self._saving_back(), keep=True)]
        for episode in skipped:
            code = saving.episode_code(episode.get("season"), episode.get("episode"))
            label = " · ".join(part for part in (
                code, str(episode.get("title") or ""), tv(saving.skipped_reason_key(episode))) if part)
            options.append(option(label, off=True))
        self.open_side(tv("tv_series_bulk_skipped_row") % len(skipped), options)

    def _submit_series(self, state):
        prepared = state.get("prepared")
        if state["busy"] or state["preparing"] or not isinstance(prepared, dict):
            return
        if (prepared.get("listing") or {}).get("complete") is not True:
            return
        ready = saving.prepared_ready(self._series_scope_episodes(state, state["scope"]))
        if not ready:
            return
        state["busy"] = True
        state["lock_back"] = True
        state["done"], state["total"] = 0, len(ready)
        state["queue_error"], state["failed_added"] = "", 0
        self._redraw_series_saving(state)
        self.work(self._post_series, state, ready, prepared)

    def _post_series(self, turn, state, ready, prepared):
        profile = next((one for one in state["offered"] if one.get("id") == state["rule"]), None)
        if not profile:
            return
        media = self._series_bulk_media(state)
        title = str((prepared.get("series") or {}).get("title") or self._saving_title())
        added, skipped = 0, 0
        try:
            for batch in saving.batches(ready):
                episodes = []
                for one in batch:
                    made = {"id": one.get("id")}
                    for key in ("season", "episode", "title", "remoteItemId"):
                        if one.get(key) is not None and (state.get("remote_origin") or one.get(key) != ""):
                            made[key] = one[key]
                    episodes.append(made)
                body = saving.bulk_download_body(
                    title, "series", episodes, profile, media, state["library"],
                    remote_origin=state.get("remote_origin"),
                )
                with self.session.writes:
                    answer = self.client.download_bulk(body)
                if not self._save_live(turn, state):
                    return
                added += int(answer.get("added") or 0) if isinstance(answer, dict) else 0
                skipped += int(answer.get("skipped") or 0) if isinstance(answer, dict) else 0
                state["done"] += len(batch)
                self._redraw_series_saving(state)
        except ApiError as error:
            if error.status == 401:
                raise
            if self._save_live(turn, state):
                state["busy"] = False
                state["lock_back"] = False
                state["failed_added"] = added
                state["queue_error"] = self._saving_error(error)
                self._redraw_series_saving(state)
            return
        if not self._finish_saving(turn, state):
            return
        self._bulk_notice(added, skipped)

    # Follow

    def _toggle_follow(self):
        if not self.getProperty("follow"):
            return
        current = self.follow if isinstance(self.follow, dict) and self.follow.get("id") else None
        auto = current.get("autoDownload") if isinstance(current, dict) and isinstance(current.get("autoDownload"), dict) else None
        state = {
            "turn": self.turn, "kind": "follow", "follow": current, "profiles": [], "offered": [], "settings": {},
            "libraries": [], "all_libraries": [], "target": dict(self._target() or {}) if self._target() else None,
            "start": saving.follow_start_from_auto(auto) if auto else saving.follow_start("new"),
            "grace": int(auto.get("graceDays") or 0) if auto else 2, "pinned": {},
            "watching_from": None, "preview": None, "rule": None, "rule_touched": False,
            "library": None, "screen": "status" if current else "main", "busy": False,
            "rules_failed": False, "error": "", "closed": False, "lock_back": False,
            "setup_menu": None, "status_menu": None, "confirm_menu": None,
        }
        if auto:
            selection = auto.get("selection") if isinstance(auto.get("selection"), dict) else {}
            target = selection.get("targetSettings") if isinstance(selection.get("targetSettings"), dict) else {}
            state["pinned"] = dict(target)
            state["library"] = target.get("libraryId")
        self._saving_state = state
        title = tv("follow_dialog_title" if current else "follow_create_title")
        state["menu"] = self.open_side(title)
        if current:
            state["status_menu"] = state["menu"]
        self.work(self._load_follow_panel, state)

    def _load_follow_panel(self, turn, state):
        if state["follow"]:
            current_id = state["follow"].get("id")
            try:
                fresh = self.client.follow_by_meta(self.kind, self.title_id)
                if not self._save_live(turn, state):
                    return
                if fresh is not None:
                    state["follow"] = fresh if isinstance(fresh, dict) else None
                elif fresh is None and current_id:
                    state["follow"] = None
                self.follow = state["follow"]
                self._show_follow()
            except ApiError as error:
                if error.status == 401:
                    raise
                if not self._save_live(turn, state):
                    return

        ok, profiles = self._saving_read(turn, state, self.client.source_profiles, [])
        if not self._save_live(turn, state):
            return
        state["profiles"] = profiles if ok and isinstance(profiles, list) else []
        state["rules_failed"] = not ok
        state["offered"] = saving.offered_follow_rules(state["profiles"])

        ok, settings = self._saving_read(turn, state, self.client.settings, {})
        if not self._save_live(turn, state):
            return
        state["settings"] = settings if ok and isinstance(settings, dict) else {}
        ok, libraries = self._saving_read(turn, state, self.client.libraries, [])
        if not self._save_live(turn, state):
            return
        state["all_libraries"] = libraries if ok and isinstance(libraries, list) else []
        state["libraries"] = saving.writable_libraries(libraries if ok else [], "series")
        pinned = state["pinned"].get("libraryId")
        state["library"] = saving.preferred_library_id(state["libraries"], "series", pinned=pinned)

        ok, positions = self._saving_read(turn, state, self.client.positions, [])
        if not self._save_live(turn, state):
            return
        if ok and isinstance(positions, list):
            for one in positions:
                series = one.get("series") if isinstance(one, dict) and isinstance(one.get("series"), dict) else {}
                season, episode = series.get("season"), series.get("episode")
                if series.get("id") == self.title_id and isinstance(season, int) and season >= 1 and isinstance(episode, int) and episode >= 1:
                    state["watching_from"] = saving.follow_start("from", season, episode)
                    break
        if state["follow"] is None:
            self._show_follow_main(state)
        else:
            self._show_follow_status(state)

    def _follow_create_body(self, state):
        return saving.follow_create_body(
            "series", self.title_id, self._saving_title(), self._title_poster(), self.card.get("addonKey"))

    def _show_follow_main(self, state):
        state["screen"] = "main"
        options = self._follow_main_options(state)
        if state.get("menu"):
            self.fill_side(state["menu"], options, state["error"], tv("follow_create_title"))
        else:
            state["menu"] = self.open_side(tv("follow_create_title"), options, state["error"])

    def _follow_create_only(self, state):
        if state["busy"]:
            return
        state["busy"] = True
        state["error"] = ""
        self._show_follow_main(state)
        self.work(self._post_follow_only, state)

    def _post_follow_only(self, turn, state):
        try:
            with self.session.writes:
                answer = self.client.follow(self._follow_create_body(state))
            if not self._save_live(turn, state):
                return
        except ApiError as error:
            if error.status == 401:
                raise
            if self._save_live(turn, state):
                state["busy"] = False
                state["error"] = self._saving_error(error)
                self._show_follow_main(state)
            return
        def done():
            self.follow = answer if isinstance(answer, dict) else None
            state["follow"] = self.follow
            self._show_follow()

        if not self._finish_saving(turn, state, done):
            return
        self._notify(tv("follow_followed"))

    def _open_follow_setup(self, state):
        auto = state["follow"].get("autoDownload") if state["follow"] and isinstance(state["follow"].get("autoDownload"), dict) else None
        state["start"] = saving.follow_start_from_auto(auto) if auto else state["start"]
        state["grace"] = int(auto.get("graceDays") or 0) if auto else (state["grace"] if not state["follow"] else 2)
        if auto:
            selection = auto.get("selection") if isinstance(auto.get("selection"), dict) else {}
            target = selection.get("targetSettings") if isinstance(selection.get("targetSettings"), dict) else {}
            state["pinned"] = dict(target)
            state["library"] = target.get("libraryId")
        state["library"] = saving.preferred_library_id(state["libraries"], "series", pinned=state["library"])
        state["rule"], state["rule_touched"], state["error"] = None, False, ""
        state["screen"] = "setup"
        state["setup_menu"] = self.open_side(
            tv("follow_setup_title"), self._follow_setup_options(state), self._follow_setup_note(state),
            left=lambda: self._leave_follow_setup(state),
        )
        self._request_follow_preview(state)

    def _leave_follow_setup(self, state):
        state["setup_menu"] = None
        state["screen"] = "status" if state["follow"] else "main"

    def _follow_selected_rule_id(self, state):
        auto = state["follow"].get("autoDownload") if state["follow"] and isinstance(state["follow"].get("autoDownload"), dict) else {}
        source = auto.get("sourceProfile") if isinstance(auto.get("sourceProfile"), dict) else {}
        editing = source.get("profileId")
        if state["rule_touched"]:
            return state["rule"]
        return saving.default_follow_rule_id(
            state["profiles"], state["settings"].get("followSourceProfile"), editing)

    def _follow_selected_rule(self, state):
        rule_id = self._follow_selected_rule_id(state)
        return next((one for one in state["offered"] if one.get("id") == rule_id), None)

    def _follow_start_text(self, start):
        mode = start.get("mode")
        if mode == "from":
            return tv("follow_start_from") % saving.episode_code(start.get("season"), start.get("episode"))
        if mode == "ahead":
            return tv_count("follow_start_ahead_summary", int(start.get("count") or 3))
        return tv("follow_start_new")

    def _follow_wait_label(self, profile):
        policy = (profile or {}).get("policy") if isinstance((profile or {}).get("policy"), dict) else {}
        constraints = policy.get("constraints") if isinstance(policy.get("constraints"), dict) else {}
        audio = constraints.get("audio") if isinstance(constraints.get("audio"), dict) else {}
        preferred = audio.get("preferred") if isinstance(audio.get("preferred"), dict) else {}
        code = preferred.get("code") if isinstance(preferred.get("code"), str) and preferred.get("code").strip() else None
        return tv("rules_wait_for_audio") if code is None else tv("rules_wait_for_audio_language") % language_name(code)

    @staticmethod
    def _follow_wait_value(days):
        return tv("rules_wait_none") if int(days) == 0 else tv_count("rules_wait_days", int(days))

    def _follow_preview_count(self, state):
        current = state["follow"] or {}
        preview = state.get("preview")
        if isinstance(preview, tuple) and preview[0] == state["start"] and preview[1] == current.get("id"):
            return int(preview[2])
        return saving.follow_preview_count(
            (self.meta or {}).get("videos") or [], state["start"], int(time.time() * 1000), state["watching_from"])

    def _follow_preview_text(self, state):
        count = self._follow_preview_count(state)
        return tv("follow_preview_none") if count == 0 else tv("follow_preview_count") % count

    def _follow_setup_note(self, state):
        lines = [self._follow_preview_text(state)]
        if state["rules_failed"] or not state["offered"]:
            lines.append(tv("rules_unavailable"))
        if state["error"]:
            lines.append(state["error"])
        return "\n".join(part for part in lines if part)

    def _follow_setup_options(self, state):
        options = [option(
            tv("follow_start_heading"), lambda: self._open_follow_start(state),
            under=self._follow_start_text(state["start"]), keep=True, off=state["busy"])]
        for profile in state["offered"]:
            options.append(option(
                saving.rule_name(profile, tv), lambda own=profile.get("id"): self._take_follow_rule(state, own),
                under=saving.rule_summary(profile, tv, language_name, comma()),
                on=profile.get("id") == self._follow_selected_rule_id(state), keep=True, off=state["busy"]))
        selected = self._follow_selected_rule(state)
        if selected and saving.rule_waits_for_audio(selected):
            options.append(option(
                "%s · %s" % (self._follow_wait_label(selected), self._follow_wait_value(state["grace"])),
                lambda: self._open_follow_grace(state), keep=True, off=state["busy"]))
        options.append(option(
            "%s · %s" % (tv("nav_library"), self._library_name(state["libraries"], state["library"])),
            lambda: self._open_library_option(state), keep=True, off=state["busy"]))
        can_submit = bool(selected and not state["busy"])
        label = tv("common_save") if state["follow"] else tv("follow_follow_and_download")
        options.append(option(
            label, lambda: self._submit_follow_setup(state), keep=True, off=not can_submit))
        return options

    def _refresh_follow_setup(self, state):
        if state.get("setup_menu"):
            self.fill_side(state["setup_menu"], self._follow_setup_options(state), self._follow_setup_note(state))

    def _take_follow_rule(self, state, profile_id):
        if state["busy"] or not any(one.get("id") == profile_id for one in state["offered"]):
            return
        state["rule_touched"] = True
        state["rule"] = profile_id
        state["error"] = ""
        self._refresh_follow_setup(state)

    def _open_follow_start(self, state):
        state["start_menu"] = self.open_side(tv("follow_start_heading"), self._follow_start_options(state))

    def _follow_start_options(self, state):
        options = [option(
            tv("follow_start_new"), lambda: self._take_follow_start(state, saving.follow_start("new")),
            on=state["start"].get("mode") == "new", keep=True)]
        target = state.get("target") or {}
        if isinstance(target.get("season"), int) and target["season"] >= 1 and isinstance(target.get("episode"), int) and target["episode"] >= 1:
            code = saving.episode_code(target["season"], target["episode"])
            options.append(option(
                tv("follow_start_from") % code,
                lambda: self._take_follow_start(state, saving.follow_start("from", target["season"], target["episode"])),
                on=state["start"].get("mode") == "from", keep=True))
        options.append(option(
            tv("follow_start_ahead"), lambda: self._open_follow_ahead(state),
            on=state["start"].get("mode") == "ahead", keep=True))
        return options

    def _take_follow_start(self, state, start):
        state["start"] = dict(start)
        state["preview"] = None
        self._refresh_follow_setup(state)
        self.back_side()
        self._request_follow_preview(state)

    def _open_follow_ahead(self, state):
        chosen = state["start"].get("count") if state["start"].get("mode") == "ahead" else 3
        options = [option(
            tv_count("follow_ahead_count", count), lambda own=count: self._take_follow_ahead(state, own),
            on=count == chosen, keep=True) for count in saving.FOLLOW_AHEAD]
        self.open_side(tv("follow_start_ahead"), options)

    def _take_follow_ahead(self, state, count):
        state["start"] = saving.follow_start("ahead", count=count)
        state["preview"] = None
        if state.get("start_menu"):
            self.fill_side(state["start_menu"], self._follow_start_options(state))
        self._refresh_follow_setup(state)
        self.back_side()
        self._request_follow_preview(state)

    def _open_follow_grace(self, state):
        options = [option(
            self._follow_wait_value(days), lambda own=days: self._take_follow_grace(state, own),
            on=days == state["grace"], keep=True) for days in saving.GRACE_DAYS]
        self.open_side(tv("rules_wait_for_audio"), options)

    def _take_follow_grace(self, state, days):
        state["grace"] = int(days)
        state["error"] = ""
        self._refresh_follow_setup(state)
        self.back_side()

    def _follow_rule_from_id(self, state, profile_id):
        return next((one for one in state["profiles"] if isinstance(one, dict) and one.get("id") == profile_id), None)

    def _follow_status_note(self, state):
        follow = state["follow"] or {}
        lines = []
        nxt = follow.get("nextEpisode") if isinstance(follow.get("nextEpisode"), dict) else None
        if nxt and nxt.get("season") is not None and nxt.get("episode") is not None:
            day = saving.release_date(nxt.get("released"))
            lines.append(tv("follow_next_episode") % (
                saving.episode_code(nxt.get("season"), nxt.get("episode")), say_date(day) if day else ""))
        else:
            lines.append(tv("follow_no_next_episode"))
        if follow.get("enabled") is False:
            lines.append(tv("follow_paused_badge"))
        auto = follow.get("autoDownload") if isinstance(follow.get("autoDownload"), dict) else None
        if auto:
            source = auto.get("sourceProfile") if isinstance(auto.get("sourceProfile"), dict) else {}
            rule = self._follow_rule_from_id(state, source.get("profileId"))
            selection = auto.get("selection") if isinstance(auto.get("selection"), dict) else {}
            target = selection.get("targetSettings") if isinstance(selection.get("targetSettings"), dict) else {}
            policy = (rule or {}).get("policy") if isinstance((rule or {}).get("policy"), dict) else {}
            constraints = policy.get("constraints") if isinstance(policy.get("constraints"), dict) else {}
            audio = constraints.get("audio") if isinstance(constraints.get("audio"), dict) else {}
            preferred = audio.get("preferred") if isinstance(audio.get("preferred"), dict) else {}
            code = (
                selection.get("audioLanguage") if isinstance(selection.get("audioLanguage"), str) and selection.get("audioLanguage").strip()
                else preferred.get("code") if isinstance(preferred.get("code"), str) and preferred.get("code").strip()
                else state["settings"].get("audioLanguage") if isinstance(state["settings"].get("audioLanguage"), str)
                else ""
            )
            library = self._library_name(state["all_libraries"], target.get("libraryId"))
            line = tv("follow_auto_summary") % (self._follow_start_text(saving.follow_start_from_auto(auto)), library)
            days = int(auto.get("graceDays") or 0)
            if days > 0:
                line += " · " + tv_count("follow_grace_summary", days, language_name(code))
            lines.append(line)
        downloads = follow.get("downloads") if isinstance(follow.get("downloads"), dict) else {}
        counts = []
        if int(downloads.get("queued") or 0) > 0:
            counts.append(tv("follow_count_queued") % downloads["queued"])
        if int(downloads.get("waiting") or 0) > 0:
            counts.append(tv("follow_count_waiting") % downloads["waiting"])
        if int(downloads.get("completed") or 0) > 0:
            counts.append(tv("follow_count_completed") % downloads["completed"])
        if counts:
            lines.append(" · ".join(counts))
        if state["error"]:
            lines.append(state["error"])
        return "\n".join(lines)

    def _follow_status_options(self, state):
        follow = state["follow"] or {}
        auto = follow.get("autoDownload") if isinstance(follow.get("autoDownload"), dict) else None
        options = []
        if auto:
            options.append(option(tv("follow_auto_edit"), lambda: self._open_follow_setup(state), keep=True, off=state["busy"]))
            options.append(option(
                tv("follow_auto_disable"), lambda: self._patch_follow(state, {"autoDownload": None}),
                keep=True, off=state["busy"]))
        else:
            options.append(option(tv("follow_auto_enable"), lambda: self._open_follow_setup(state), keep=True, off=state["busy"]))
        enabled = follow.get("enabled") is not False
        options.append(option(
            "%s · %s" % (tv("follow_paused"), tv("tv_off" if enabled else "tv_on")),
            lambda: self._patch_follow(state, {"enabled": not enabled}), keep=True, off=state["busy"]))
        options.append(option(
            tv("follow_unfollow"), lambda: self._open_follow_confirm(state), keep=True, off=state["busy"]))
        return options

    def _show_follow_status(self, state):
        state["screen"] = "status"
        options = self._follow_status_options(state)
        note = self._follow_status_note(state)
        if state.get("status_menu"):
            self.fill_side(state["status_menu"], options, note)
        else:
            state["status_menu"] = self.open_side(tv("follow_dialog_title"), options, note)

    def _replace_follow_root(self, state, screen):
        with self._side_lock:
            if self._saving_state is not state or state.get("closed"):
                return
            super().close_side()
            state["setup_menu"] = state["status_menu"] = state["confirm_menu"] = None
            state["screen"] = screen
            if screen == "main":
                state["menu"] = self.open_side(tv("follow_create_title"), self._follow_main_options(state), state["error"])
            else:
                state["status_menu"] = self.open_side(
                    tv("follow_dialog_title"), self._follow_status_options(state), self._follow_status_note(state))

    def _follow_main_options(self, state):
        return [
            option(tv("follow_mode_notify"), lambda: self._follow_create_only(state),
                   under=tv("follow_mode_notify_hint"), keep=True, off=state["busy"]),
            option(tv("follow_mode_download"), lambda: self._open_follow_setup(state),
                   under=tv("follow_mode_download_hint"), keep=True, off=state["busy"]),
        ]

    def _request_follow_preview(self, state):
        follow = state.get("follow") or {}
        own = follow.get("id")
        if not own:
            return
        start = dict(state["start"])
        self.work(self._read_follow_preview, state, own, start)

    def _read_follow_preview(self, turn, state, own, start):
        mode = start.get("mode")
        try:
            count = self.client.follow_preview(
                own, mode, start.get("season") if mode == "from" else None,
                start.get("episode") if mode == "from" else None, start.get("count") if mode == "ahead" else None)
            if not self._save_live(turn, state):
                return
        except ApiError as error:
            if error.status == 401:
                raise
            if not self._save_live(turn, state):
                return
            return
        if (state.get("follow") or {}).get("id") != own or state["start"] != start:
            return
        state["preview"] = (dict(start), own, int(count or 0))
        self._refresh_follow_setup(state)

    def _submit_follow_setup(self, state):
        profile = self._follow_selected_rule(state)
        if not profile or state["busy"]:
            return
        state["busy"] = True
        state["error"] = ""
        self._refresh_follow_setup(state)
        self.work(self._post_follow_setup, state, profile)

    @staticmethod
    def _follow_pinned(state):
        auto = (state.get("follow") or {}).get("autoDownload")
        if isinstance(auto, dict):
            selection = auto.get("selection") if isinstance(auto.get("selection"), dict) else {}
            target = selection.get("targetSettings")
            if isinstance(target, dict):
                return target
        return state["pinned"]

    def _post_follow_setup(self, turn, state, profile):
        was_following = bool(state["follow"] and state["follow"].get("id"))
        created_here = False
        try:
            with self.session.writes:
                if not was_following:
                    made = self.client.follow(self._follow_create_body(state))
                    if not self._save_live(turn, state):
                        return
                    if not isinstance(made, dict) or not made.get("id"):
                        raise ApiError(500, "follow", "follow")
                    created_here = True
                    state["follow"] = self.follow = made
                    self._show_follow()
                pinned = self._follow_pinned(state)
                patch = saving.auto_download_patch(state["start"], profile, state["grace"], state["library"], pinned)
                answer = self.client.update_follow(state["follow"].get("id"), patch)
                if not self._save_live(turn, state):
                    return
        except ApiError as error:
            if error.status == 401:
                raise
            if not self._save_live(turn, state):
                return
            state["busy"] = False
            if not created_here and was_following and error.status == 404:
                state["follow"] = self.follow = None
                state["error"] = ""
                self._show_follow()
                self._replace_follow_root(state, "main")
                return
            state["error"] = self._saving_error(error)
            if created_here:
                self._replace_follow_root(state, "status")
            else:
                self._refresh_follow_setup(state)
            return
        def done():
            state["busy"] = False
            state["error"] = ""
            state["follow"] = self.follow = answer if isinstance(answer, dict) else state["follow"]
            self._show_follow()

        if not self._finish_saving(turn, state, done):
            return
        self._notify(tv("follow_auto_on_hint"))

    def _patch_follow(self, state, patch):
        own = (state.get("follow") or {}).get("id")
        if not own or state["busy"]:
            return
        state["busy"] = True
        state["error"] = ""
        if state.get("status_menu"):
            self.fill_side(state["status_menu"], self._follow_status_options(state), self._follow_status_note(state))
        self.work(self._write_follow_patch, state, own, dict(patch))

    def _write_follow_patch(self, turn, state, own, patch):
        try:
            with self.session.writes:
                answer = self.client.update_follow(own, patch)
            if not self._save_live(turn, state):
                return
        except ApiError as error:
            if error.status == 401:
                raise
            if not self._save_live(turn, state):
                return
            state["busy"] = False
            if error.status == 404:
                state["follow"] = self.follow = None
                state["error"] = ""
                self._show_follow()
                self._replace_follow_root(state, "main")
            else:
                state["error"] = self._saving_error(error)
                self._show_follow_status(state)
                if state.get("confirm_menu"):
                    self.fill_side(state["confirm_menu"], self._follow_confirm_options(state), self._follow_status_note(state))
            return
        state["busy"] = False
        state["error"] = ""
        state["follow"] = self.follow = answer if isinstance(answer, dict) else state["follow"]
        self._show_follow()
        self._show_follow_status(state)

    def _open_follow_confirm(self, state):
        state["confirm_menu"] = self.open_side(
            tv("follow_unfollow"), self._follow_confirm_options(state), tv("follow_unfollow_confirm"))

    def _follow_confirm_options(self, state):
        return [
            option(tv("common_cancel"), lambda: self._saving_back(), keep=True, off=state["busy"]),
            option(tv("follow_unfollow"), lambda: self._unfollow(state), keep=True, off=state["busy"]),
        ]

    def _unfollow(self, state):
        own = (state.get("follow") or {}).get("id")
        if not own or state["busy"]:
            return
        state["busy"] = True
        state["error"] = ""
        if state.get("confirm_menu"):
            self.fill_side(state["confirm_menu"], self._follow_confirm_options(state), tv("follow_unfollow_confirm"))
        self.work(self._post_unfollow, state, own)

    def _post_unfollow(self, turn, state, own):
        try:
            with self.session.writes:
                self.client.unfollow(own)
            if not self._save_live(turn, state):
                return
        except ApiError as error:
            if error.status == 401:
                raise
            if not self._save_live(turn, state):
                return
            state["busy"] = False
            if error.status == 404:
                state["follow"] = self.follow = None
                state["error"] = ""
                self._show_follow()
                self._replace_follow_root(state, "main")
            else:
                state["error"] = self._saving_error(error)
                if state.get("confirm_menu"):
                    self.fill_side(state["confirm_menu"], self._follow_confirm_options(state), self._follow_status_note(state))
            return
        def done():
            state["follow"] = self.follow = None
            self._show_follow()

        self._finish_saving(turn, state, done)
