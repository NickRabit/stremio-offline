"""The grid pages: one catalogue, or the results of a search."""

import threading

import xbmc
import xbmcgui

from . import browse_model as grid
from .api import ApiError
from .page import RETRY, Page
from .shell import BACK, text

LIST = 100


class GridPage(Page):
    """A panel of title cards. Pages add to it; they do not rebuild it without a reason."""

    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.cards = []
        self._busy = False

    def _clear(self):
        self.cards = []
        self.getControl(LIST).reset()

    def _paint(self, items, cards):
        for item, card in zip(items, cards):
            self.session.art.put(item, "card", card.get("poster"))

    def _add_cards(self, cards):
        if not cards:
            return
        items = [xbmcgui.ListItem(card.get("name") or "", card.get("under") or "", offscreen=True) for card in cards]
        self.getControl(LIST).addItems(items)
        self._paint(items, cards)
        self.cards.extend(cards)

    def _refill(self, cards, select):
        items = [xbmcgui.ListItem(card.get("name") or "", card.get("under") or "", offscreen=True) for card in cards]
        control = self.getControl(LIST)
        held = self.getFocusId() == LIST
        control.reset()
        control.addItems(items)
        self._paint(items, cards)
        self.cards = list(cards)
        if not cards:
            return
        xbmc.sleep(50)
        control.selectItem(max(0, min(select, len(cards) - 1)))
        if held:
            self.setFocusId(LIST)

    def _selected(self):
        if not self.cards:
            return -1
        at = self.getControl(LIST).getSelectedPosition()
        if isinstance(at, bool) or not isinstance(at, int):
            return 0
        return at

    def _place(self):
        at = self._selected()
        return 0 if at < 0 and self.cards else at

    def onClick(self, control):
        if control == LIST:
            at = self._selected()
            if 0 <= at < len(self.cards):
                self.open_card(self.cards[at])
        elif control == RETRY:
            self.retry()

    def retry(self):
        pass

    def failed(self, words):
        self.setProperty("note", "")
        super().failed(words)

    def onAction(self, action):
        if action.getId() in BACK:
            self.close()
            return
        self.moved()

    def moved(self):
        pass


class CataloguePage(GridPage):
    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.catalogues = []
        self.index = 0
        self.genre = None
        self.chosen = False
        self.seen = set()
        self.skip = 0
        self.done = True

    def start(self):
        self.fresh()
        self._clear()
        self.catalogues = []
        self.done = True
        self.skip = 0
        self.seen = set()
        self.setProperty("heading", "")
        self.setProperty("first", "")
        self.setProperty("second", "")
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        self._busy = True
        self.work(self._begin)

    def _begin(self, turn):
        try:
            raws = self.client.catalogues()
            if not self.current(turn):
                return
            self.catalogues = grid.offered(raws if isinstance(raws, list) else [])
            if not self.catalogues:
                self.setProperty("note", text(32066))
                self.setProperty("state", "ready")
                return
            self._load(turn, 0, None, False)
        finally:
            if self.current(turn) and not self.catalogues:
                self._busy = False

    def _label(self, catalogue):
        self.setProperty("heading", catalogue.get("name") or "")
        self.setProperty("first", catalogue.get("label") or "")
        if catalogue.get("genres"):
            self.setProperty("second", self.genre or text(32062))
        else:
            self.setProperty("second", "")

    def _load(self, turn, index, genre, chosen):
        try:
            catalogue = self.catalogues[index] if 0 <= index < len(self.catalogues) else None
            if catalogue is None or not self.current(turn):
                return
            genre = grid.opening_genre(catalogue, chosen, genre)
            self.index = index
            self.genre = genre
            self.chosen = chosen
            self.seen = set()
            self.skip = 0
            self.done = False
            self._label(catalogue)
            self.setProperty("note", "")
            self.setProperty("state", "loading")
            self._pages(turn, catalogue, True)
        finally:
            if self.current(turn):
                self._busy = False

    def _pages(self, turn, catalogue, first):
        while self.current(turn) and not self.done:
            try:
                raws = self.client.catalogue(catalogue.get("addonKey"), catalogue.get("type"), catalogue.get("id"), self.skip, self.genre)
            except ApiError as error:
                if error.status == 401 or first:
                    raise
                return
            if not self.current(turn):
                return
            cards, keys, count, finished = grid.merge_page(self.seen, raws, catalogue.get("type"))
            self.skip += count
            if cards:
                self._add_cards(cards)
                self.seen.update(keys)
            if first:
                if not self.cards:
                    self.setProperty("note", text(32065))
                self.setProperty("state", "ready")
                if self.cards:
                    xbmc.sleep(50)
                    self.setFocusId(LIST)
                first = False
            if finished or not catalogue.get("pages"):
                self.done = True
                return
            if not grid.near_end(self._place(), len(self.cards)):
                return

    def _more(self, turn):
        try:
            catalogue = self.catalogues[self.index] if self.catalogues else None
            if catalogue is None or self.done:
                return
            self._pages(turn, catalogue, False)
        finally:
            if self.current(turn):
                self._busy = False

    def _restart(self, index, genre, chosen):
        self.fresh()
        self._clear()
        self.seen = set()
        self.skip = 0
        self.done = False
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        self._busy = True
        self.work(self._load, index, genre, chosen)

    def onClick(self, control):
        if control == 21 and self.catalogues:
            at = xbmcgui.Dialog().select(text(32060), [one.get("label") or "" for one in self.catalogues])
            if at >= 0:
                self._restart(at, None, False)
        elif control == 22 and self.catalogues:
            menu = grid.genre_menu(self.catalogues[self.index])
            if not menu:
                return
            at = xbmcgui.Dialog().select(text(32061), [text(32062) if value is None else value for value in menu])
            if at >= 0:
                self._restart(self.index, menu[at], True)
        else:
            super().onClick(control)

    def moved(self):
        if self._busy or self.done or not self.catalogues:
            return
        if grid.near_end(self._place(), len(self.cards)):
            self._busy = True
            self.work(self._more)

    def retry(self):
        if self.catalogues:
            self._restart(self.index, self.genre, self.chosen)
        else:
            self.start()


class SearchPage(GridPage):
    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.slot = grid.new_slot()
        self.generation = 0
        self.query = ""
        self.session_id = None
        self.revision = 0
        self.keys = []
        self.partial = False
        self.has_more = False

    def start(self):
        self.setProperty("first", text(32069))
        self.setProperty("second", "")
        self.setProperty("heading", "")
        self.setProperty("note", "")
        self.setProperty("state", "ready")
        self._ask(True)

    def _ask(self, opening):
        typed = xbmcgui.Dialog().input(text(32063))
        words = typed.strip() if isinstance(typed, str) else ""
        if words:
            self._begin(words)
        elif opening or not self.cards:
            self.close()

    def _begin(self, words):
        old = self.session_id
        self.fresh()
        self.session_id = None
        self._end(old)
        self._clear()
        self.keys = []
        self.query = words
        self.generation += 1
        self.partial = True
        self.has_more = False
        self.revision = 0
        self.setProperty("heading", words)
        self.setProperty("note", text(32067))
        self.setProperty("second", "")
        self.setProperty("state", "ready")
        self._busy = True
        self.work(self._search, words, self.generation)

    def _end(self, search_id):
        if not search_id:
            return

        def end():
            try:
                self.client.search_end(search_id)
            except Exception:
                pass

        threading.Thread(target=end, daemon=True).start()

    def close(self):
        search_id = self.session_id
        self.session_id = None
        super().close()
        self._end(search_id)

    def _apply(self, turn, snapshot):
        if not self.current(turn) or not isinstance(snapshot, dict):
            return
        at = self._selected()
        focus = self.keys[at] if 0 <= at < len(self.keys) else None
        result = grid.apply_snapshot(self.keys, focus, snapshot.get("items"))
        if not self.current(turn):
            return
        if result["mode"] == "add":
            empty = not self.cards
            self._add_cards(result["cards"])
            if empty and self.cards:
                xbmc.sleep(50)
                self.setFocusId(LIST)
        elif result["mode"] == "refill":
            self._refill(result["cards"], result["select"])
        self.keys = result["keys"]
        note = grid.search_note(snapshot, self.cards)
        self.setProperty("note", text(note) if note else "")
        revision = snapshot.get("revision")
        if isinstance(revision, int) and not isinstance(revision, bool):
            self.revision = revision
        self.partial = snapshot.get("state") == "partial"
        self.has_more = bool(snapshot.get("hasMore"))

    def _search(self, turn, words, generation):
        try:
            try:
                started = self.client.search_start(words, self.slot, generation)
            except ApiError as error:
                if error.status != 404:
                    raise
                answer = self.client.search(words)
                if self.current(turn):
                    self._apply(turn, grid.oneshot(answer))
                return
            if not isinstance(started, dict) or not self.current(turn):
                self._end(started.get("id") if isinstance(started, dict) else None)
                return
            self.session_id = started.get("id")
            snapshot = started.get("snapshot")
            self._apply(turn, snapshot if isinstance(snapshot, dict) else {})
            if not self.current(turn) or not self.session_id:
                return
            self._after(turn)
        finally:
            if self.current(turn):
                self._busy = False

    def _after(self, turn):
        if self.partial:
            self._follow(turn, False)
        elif self.has_more and grid.near_end(self._place(), len(self.cards)):
            self._follow(turn, True)

    def _follow(self, turn, more):
        streak = 0
        while self.current(turn) and self.session_id:
            if more:
                try:
                    self.client.search_more(self.session_id)
                except ApiError as error:
                    if error.status == 401:
                        raise
                    return
                more = False
            try:
                answer = self.client.search_poll(self.session_id, self.revision)
                failed = False
            except ApiError as error:
                if error.status == 401:
                    raise
                answer = None
                failed = True
            if not self.current(turn):
                return
            step, streak = grid.poll_step(streak, failed, answer)
            if step == "stop":
                return
            if step == "apply" and isinstance(answer, dict) and isinstance(answer.get("snapshot"), dict):
                self._apply(turn, answer["snapshot"])
            if not self.current(turn):
                return
            if self.partial:
                continue
            if self.has_more and grid.near_end(self._place(), len(self.cards)):
                more = True
                continue
            return

    def _follow_job(self, turn):
        try:
            more = (not self.partial) and self.has_more and grid.near_end(self._place(), len(self.cards))
            self._follow(turn, more)
        finally:
            if self.current(turn):
                self._busy = False

    def onClick(self, control):
        if control == 21:
            self._ask(False)
        else:
            super().onClick(control)

    def moved(self):
        if self._busy or not self.session_id:
            return
        near = grid.near_end(self._place(), len(self.cards))
        if self.partial or (self.has_more and near):
            self._busy = True
            self.work(self._follow_job)

    def retry(self):
        if self.query:
            self._begin(self.query)
        else:
            self._ask(True)
