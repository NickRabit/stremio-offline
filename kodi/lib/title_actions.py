"""What the square buttons of a title do: status, lists, following and copies for the library."""

import xbmcgui

from . import backends, model
from .api import ApiError
from .shell import explain, say, text, tv
from .side import option

STATUSES = ("watching", "planned", "finished", "dropped")


class TitleActions:
    """Mixed into the title page. Every choice is made in the side panel."""

    def _title_name(self):
        return str((self.meta or {}).get("name") or self.card_name)

    def _refused(self, turn, error, words=None):
        if error.status == 401:
            raise error
        if self.current(turn):
            say(words if words and error.status not in (400, 403, 409) else explain(error))

    # Status

    def _show_status(self):
        status = self.status if self._status_known and isinstance(self.status, dict) and self.status.get("enabled") is not False else None
        if status is None:
            self.clearProperty("status")
            return
        self.setProperty("status", "1")
        self.setProperty("statusOn", "1" if status.get("explicit") else "")
        self.setProperty("statusText", tv("title_status_" + status["status"]) if status.get("status") in STATUSES else tv("title_status_action"))

    def _choose_status(self):
        if not self.getProperty("status"):
            return
        now = self.status or {}
        explicit = now.get("status") if now.get("explicit") else None
        derived = tv("title_status_from_watching") if now.get("status") and not now.get("explicit") else ""
        options = [option(tv("title_status_" + one), lambda one=one: self._take_status(one), on=explicit == one,
                          under=derived if derived and one == now["status"] else "") for one in STATUSES]
        options.append(option(tv("title_status_none"), lambda: self._take_status(None), on=explicit is None))
        self.open_side(tv("title_status_menu"), options, tv("title_status_dropped_hint") if now.get("status") == "dropped" else "")

    def _take_status(self, wanted):
        before = dict(self.status or {})
        if before.get("explicit") and before.get("status") == wanted:
            return
        self.status = {**before, "enabled": True, "status": wanted, "explicit": wanted is not None}
        self._show_status()
        self.work(self._save_status, wanted, before)

    def _save_status(self, turn, wanted, before):
        try:
            with self.session.writes:
                answer = self.client.save_title_status(self.kind, self.title_id, wanted, self._title_name())
        except ApiError as error:
            if error.status != 401 and self.current(turn):
                self.status = before
                self._show_status()
            return self._refused(turn, error, tv("title_status_failed"))
        if self.current(turn):
            self.status = answer if isinstance(answer, dict) else self.status
            self._show_status()

    # Lists

    def _choose_list(self):
        if self.getProperty("list"):
            menu = self.open_side(tv("lists_add_to_title") % self._title_name())
            self.work(self._load_lists, menu)

    def _list_origin(self):
        origin = getattr(self.real, "origin", {}) or {}
        remote = origin.get("remote") if isinstance(origin, dict) else None
        if remote and remote.get("libraryId") and not isinstance(self.real, backends.CatalogueBackend):
            return {"kind": "remote", "libraryId": remote["libraryId"]}
        return {"kind": "local" if isinstance(self.real, backends.FileBackend) else "catalog"}

    def _load_lists(self, turn, menu):
        try:
            answer = self.client.lists() or {}
            if answer.get("available") is False:
                self.fill_side(menu, [], tv("lists_unavailable"))
                return
            lists = [one for one in answer.get("lists") or [] if isinstance(one, dict) and one.get("own") and one.get("editable") is not False and one.get("id")]
            inside = set(self.client.lists_containing(self.kind, self.title_id))
        except ApiError as error:
            if error.status == 401:
                raise
            self.fill_side(menu, [], explain(error))
            return
        self._draw_lists(menu, lists, inside)

    def _draw_lists(self, menu, lists, inside, note=""):
        options = [option(one.get("name") or "", lambda own=one["id"]: self._toggle_list(menu, lists, inside, own), on=one["id"] in inside, keep=True) for one in lists]
        options.append(option(text(32130), lambda: self._new_list(menu, lists, inside), keep=True))
        self.fill_side(menu, options, note)

    def _toggle_list(self, menu, lists, inside, own):
        add = own not in inside
        self._mark_list(inside, own, add)
        self._draw_lists(menu, lists, inside)
        self.work(self._save_list, menu, lists, inside, own, add)

    @staticmethod
    def _mark_list(inside, own, add):
        (inside.add if add else inside.discard)(own)

    def _save_list(self, turn, menu, lists, inside, own, add):
        try:
            with self.session.writes:
                if add:
                    self.client.add_to_list(own, self.kind, self.title_id, self._title_name(), self._list_origin())
                else:
                    self.client.remove_from_list(own, self.kind, self.title_id)
        except ApiError as error:
            if error.status == 401:
                raise
            self._mark_list(inside, own, not add)
            self._draw_lists(menu, lists, inside, explain(error) if error.status in (400, 403, 409) else text(32134))

    def _new_list(self, menu, lists, inside):
        name = xbmcgui.Dialog().input(text(32131))
        if name and name.strip():
            self.work(self._make_list, menu, lists, inside, name.strip())

    def _make_list(self, turn, menu, lists, inside, name):
        try:
            with self.session.writes:
                made = self.client.create_list(name)
                if not isinstance(made, dict) or not made.get("id"):
                    raise ApiError(500, "list", "list")
                lists.append({"id": made["id"], "name": name})
                self.client.add_to_list(made["id"], self.kind, self.title_id, self._title_name(), self._list_origin())
                inside.add(made["id"])
        except ApiError as error:
            if error.status == 401:
                raise
            self._draw_lists(menu, lists, inside, explain(error) if error.status in (400, 403, 409) else text(32134))
            return
        self._draw_lists(menu, lists, inside)

    # Watched marks

    def _watched_menu(self, season, episode):
        """The marks of one episode and of what lies around it."""
        from .title_model import is_watched, seasons, episodes
        shown = [(one, each["episode"]) for one in seasons(self.meta or {}) for each in episodes(self.meta or {}, one)]
        own = [pair for pair in shown if pair[0] == season]
        done = lambda pairs: bool(pairs) and all(is_watched(self.watched, *pair) for pair in pairs)
        code = "S%02dE%02d" % (season, episode)
        one, whole, all_ = is_watched(self.watched, season, episode), done(own), done([pair for pair in shown if pair[0]])
        of_season = "episodes_mark_%s_%swatched" % ("season" if season else "specials", "un" if whole else "")
        options = [
            option("%s · %s" % (code, tv("detail_action_unwatched" if one else "detail_action_watched")), lambda: self._mark(not one, season=season, episode=episode)),
            option(tv(of_season) % season if season else tv(of_season), lambda: self._mark(not whole, season=season)),
            option(tv("episodes_mark_show_%swatched" % ("un" if all_ else "")), lambda: self._mark(not all_)),
        ]
        if season and not one:
            options.insert(1, option(tv("episodes_mark_up_to_watched") % code, lambda: self._mark(True, season=season, episode=episode, up_to=True)))
        if isinstance(self.client, backends.RemoteBackend):
            options = options[:1]
        self.open_side(tv("episodes_watched_menu"), options)

    def _mark(self, wanted, **which):
        self.work(self._save_mark, wanted, which)

    def _save_mark(self, turn, wanted, which):
        try:
            with self.session.writes:
                answer = self.client.mark_watched(self.kind, self.title_id, wanted, **which)
            if not isinstance(answer, dict):
                answer = self.client.watched(self.kind, self.title_id)
        except ApiError as error:
            return self._refused(turn, error, tv("episodes_mark_failed"))
        if self.current(turn):
            self._take_marks(turn, answer)
