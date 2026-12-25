"""Our own library: folders, films and episodes."""

from . import local_model, model
from .api import ApiError
from .browse import GridPage
from .browse_model import near_end
from .shell import monitor, text

PAGE = 60
PENDING_WAIT = 4


class LocalPage(GridPage):
    def __init__(self, *args, **about):
        card = about.pop("card", {})
        super().__init__(*args, **about)
        card = card if isinstance(card, dict) else {}
        page = card.get("page")
        self.path = page[1] if isinstance(page, tuple) and len(page) > 1 and isinstance(page[1], str) else ""
        self.group = card.get("group")
        self.heading = str(card.get("name") or "")
        self.paths = []
        self.pages = 0
        self.skip = 0
        self.total = None
        self.done = True
        self._raws = None
        self._pending_used = False
        self._playing_path = None
        self._titles = {}

    def start(self):
        self.fresh()
        with self.lock:
            self._clear()
            self.paths = []
            self.pages = 0
            self.skip = 0
            self.total = None
            self.done = True
            self._raws = None
            self._pending_used = False
        self.setProperty("heading", self.heading)
        self.setProperty("first", text(32021))
        self.setProperty("second", "")
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        self._claim()
        self.work(self._load)

    def retry(self):
        self.start()

    def onClick(self, control):
        if control == 21:
            self.start()
        else:
            super().onClick(control)

    def open_card(self, card):
        self.in_row = 0
        target = card.get("target")
        self._playing_path = target[1] if isinstance(target, tuple) and len(target) == 2 and target[0] == "file" else None
        super().open_card(card)

    def moved(self):
        with self.lock:
            if self._worker == self.turn or self.done or not self.current(self.turn):
                return
            if not near_end(self._place(), len(self.cards)):
                return
            if not self._claim():
                return
        self.work(self._more)

    def _load(self, turn):
        try:
            self._page(turn, True)
        finally:
            self._release(turn)

    def _more(self, turn):
        try:
            self._page(turn, False)
        finally:
            self._release(turn)

    @staticmethod
    def _answer_items(answer):
        if not isinstance(answer, dict) or not isinstance(answer.get("items"), list):
            return []
        return answer["items"]

    @staticmethod
    def _total(value):
        return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None

    @staticmethod
    def _note(answer, cards):
        if isinstance(answer, dict) and answer.get("unreachable") is True:
            return text(32078)
        return text(32076) if not cards else ""

    def _normal_after(self, answer, raws, first):
        total = self._total(answer.get("total")) if isinstance(answer, dict) else None
        if total is not None:
            self.total = total
        if not raws:
            self.done = True
            return
        self.skip += PAGE
        self.done = self.total is not None and self.skip >= self.total
        if first:
            self.pages = 1

    def _page(self, turn, first):
        with self.lock:
            if not self.current(turn):
                return
            skip = self.skip
        try:
            answer = self.client.library(self.path, skip, self.group)
        except ApiError as error:
            if error.status == 401 or first:
                raise
            return
        if not self.current(turn):
            return
        raws = self._answer_items(answer)
        cards, paths = self._make(turn, raws)
        if cards is None or not self.current(turn):
            return
        with self.lock:
            if not self.current(turn):
                return
            if first:
                self._raws = list(raws)
                self._add_cards(cards)
                self.paths = list(paths)
            elif not raws:
                self.done = True
                return
            else:
                self._add_cards(cards)
                self.paths.extend(paths)
                self.pages += 1
            self._normal_after(answer, raws, first)
        if not first:
            return
        self.setProperty("note", self._note(answer, cards))
        self.setProperty("state", "ready")
        self.focus_list()
        if isinstance(answer, dict) and answer.get("pending") is True:
            with self.lock:
                if not self.current(turn) or self._pending_used or self.pages > 1:
                    return
                self._pending_used = True
            self.work(self._pending)

    def _make(self, turn, raws):
        cards, paths, group_words = [], [], text(32079)
        for raw in raws:
            if not self.current(turn):
                return None, None
            if not isinstance(raw, dict):
                continue
            title, nested = self._title_for(turn, raw)
            if not self.current(turn):
                return None, None
            made = local_model.card(raw, group_words=group_words, title=title, nested=nested)
            if made:
                if "group" in made:  # Its own path names no folder: the films are in this one.
                    made["page"] = ("local", self.path)
                cards.append(made)
                paths.append(raw.get("path"))
        return cards, paths

    def _title_info(self, turn, path):
        if not path:
            return True, {}
        with self.lock:
            if path in self._titles:
                return True, self._titles[path]
        try:
            answer = self.client.library_title(path)
        except ApiError as error:
            if not self.current(turn):
                return False, {}
            if error.status == 401:
                raise
            return False, {}
        if not self.current(turn):
            return False, {}
        info = dict(answer) if isinstance(answer, dict) else {}
        with self.lock:
            self._titles[path] = info
        return True, info

    def _title_for(self, turn, raw):
        kind = raw.get("kind")
        if kind not in ("folder", "file") or raw.get("match") not in (None, "matched"):
            return None, False
        expected = local_model.bound_kind(raw)
        path = raw.get("path")
        if expected not in ("movie", "series") or not isinstance(path, str) or not path:
            return None, False
        if kind == "file" and expected != "movie":
            return None, False
        fallback = local_model.given_title(raw)
        if fallback and (kind == "file" or fallback["type"] == "movie"):
            return dict(fallback, name=str(raw.get("catalogName") or "")), False
        ok, info = (False, {}) if fallback else self._title_info(turn, path)
        if not self.current(turn):
            return None, False
        resolved = local_model.given_title(info) if ok else None
        title = fallback or resolved
        if not title:
            return None, False
        nested = False
        if kind == "folder" and expected == "series":
            parent = path.rsplit("/", 1)[0] if "/" in path else ""
            parent_ok, parent_info = self._title_info(turn, parent)
            if not self.current(turn):
                return None, False
            parent_title = local_model.given_title(parent_info) if parent_ok else None
            nested = not parent_ok or bool(parent_title and parent_title["type"] == title["type"] and parent_title["id"] == title["id"])
        display = info.get("name") if resolved else raw.get("catalogName")
        return dict(title, name=str(display or "")), nested

    def _replace(self, cards, paths):
        at = self._selected()
        held = self.paths[at] if 0 <= at < len(self.paths) else None
        select = paths.index(held) if held in paths else at
        self._refill(cards, max(0, select))
        self.paths = list(paths)

    def _pending(self, turn):
        if not self.current(turn) or monitor.waitForAbort(PENDING_WAIT) or not self.current(turn):
            return
        with self.lock:
            if self.pages > 1:
                return
        try:
            answer = self.client.library(self.path, 0, self.group)
        except ApiError as error:
            if not self.current(turn):
                return
            if error.status == 401:
                raise
            return
        if not self.current(turn):
            return
        raws = self._answer_items(answer)
        with self.lock:
            if self.pages > 1 or raws == self._raws:
                return
        cards, paths = self._make(turn, raws)
        if cards is None or not self.current(turn):
            return
        with self.lock:
            if not self.current(turn) or self.pages > 1:
                return
            self._raws = list(raws)
            self.pages = 1 if cards else 0
            self.skip = PAGE if cards else 0
            self.total = self._total(answer.get("total")) if isinstance(answer, dict) else None
            self.done = not cards or self.total is not None and self.skip >= self.total
            self._replace(cards, paths)
        self.setProperty("note", self._note(answer, cards))
        self.setProperty("state", "ready")

    def played(self, ended=False):
        self.work(self._played, ended)

    def _refresh_bars(self, turn):
        with self.lock:
            pages = self.pages
        fresh = {}
        for index in range(pages):
            try:
                answer = self.client.library(self.path, index * PAGE, self.group)
            except ApiError as error:
                if not self.current(turn):
                    return False
                if error.status == 401:
                    raise
                return False
            if not self.current(turn):
                return False
            items = self._answer_items(answer)
            for raw in items:
                if not isinstance(raw, dict):
                    continue
                made = local_model.card(raw, group_words=text(32079))
                path = raw.get("path")
                if made and isinstance(path, str):
                    fresh[path] = (made["position"], made["duration"], made["percent"], made["watched"])
            if not items:
                break
        if not self.current(turn):
            return False
        with self.lock:
            if not self.current(turn):
                return False
            at = self._selected()
            cards, changed = [], False
            for card, path in zip(self.cards, self.paths):
                values = fresh.get(path)
                if values and (card["position"], card["duration"], card["percent"], card["watched"]) != values:
                    card = dict(card)
                    card.update(zip(("position", "duration", "percent", "watched"), values))
                    changed = True
                cards.append(card)
            if changed:
                self._refill(cards, at)
        return True

    def _played(self, turn, ended):
        if not self.current(turn):
            return
        with self.lock:
            path = self._playing_path
        self._refresh_bars(turn)
        if not ended or not path or not self.current(turn):
            return
        try:
            source = self.client.library_source(path)
        except ApiError as error:
            if not self.current(turn):
                return
            if error.status == 401:
                raise
            return
        if not self.current(turn):
            return
        source_id = source.get("sourceId") if isinstance(source, dict) else None
        if not isinstance(source_id, (str, int)) or isinstance(source_id, bool) or not source_id:
            return
        source_id = str(source_id)
        try:
            following = self.client.library_next(source_id)
        except ApiError as error:
            if not self.current(turn):
                return
            if error.status == 401:
                raise
            return
        if not self.current(turn):
            return
        next_path = following.get("path") if isinstance(following, dict) else None
        if not isinstance(next_path, str) or not next_path:
            return
        next_name = following.get("title")
        if not isinstance(next_name, str) or not next_name.strip():
            next_name = next_path.rsplit("/", 1)[-1]
        key = "file:" + next_path
        try:
            known = self.client.progress(key)
        except ApiError as error:
            if not self.current(turn):
                return
            if error.status == 401:
                raise
            known = {}
        if not self.current(turn):
            return
        card = local_model.card({"kind": "file", "path": next_path, "label": next_name, "progress": known}, group_words=text(32079))
        if not card:
            return
        start = card["position"] if model.resumable(card["position"], card["duration"]) else 0
        if not self.next_wanted(turn, next_name):
            return
        if not self.current(turn):
            return
        self._playing_path = next_path
        self.session.play(card, start=start, after=self.played)
