"""The grid pages: one catalogue, or the results of a search."""

import threading

import xbmc
import xbmcgui

from . import browse_model as grid
from . import labels
from .api import ApiError
from .model import mosaic, with_kind
from .page import RETRY, Page
from .sections import CATALOGUE, RAIL, SEARCH, Railed
from .shell import text, tv
from .side import option

LIST, FIRST, LEAD = 100, 21, 23


def open_search(page, preset):
    """The search over `page`, limited to where the person stands."""
    from .search import SearchPage
    going = page.session.show(SearchPage, SearchPage.SKIN, preset=preset, inside=True)
    if going:
        page.go(going)


class GridPage(Railed, Page):
    """A panel of title cards. The list on screen, the cards behind it and the turn change
    only under `lock`, so OK always opens the card it was pressed on."""

    # How many cards stand side by side, and whether they are wide ones.
    COLUMNS, WIDE = grid.COLUMNS, False
    SKIN = "stremio-browse.xml"
    # "tile" for the wide library tiles with the name beside the picture.
    SHAPE = ""

    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.lock = threading.RLock()
        self.cards = []
        self._worker = None

    def draw_rail(self):
        super().draw_rail()
        self.setProperty("shape", self.SHAPE or ("wide" if self.WIDE else "poster"))

    def fresh(self):
        with self.lock:
            self._worker = None
            return super().fresh()

    def _claim(self):
        """True when no other worker of this turn fills the grid."""
        with self.lock:
            if self._worker == self.turn:
                return False
            self._worker = self.turn
            return True

    def _release(self, turn):
        with self.lock:
            if self._worker == turn:
                self._worker = None

    @property
    def _busy(self):
        return self._worker == self.turn

    def _clear(self):
        with self.lock:
            self.cards = []
            self.getControl(LIST).reset()

    def _items(self, cards):
        items = [xbmcgui.ListItem(card.get("name") or "", card.get("under") or "", offscreen=True) for card in cards]
        for item, card in zip(items, cards):
            if card.get("percent"):
                item.setProperty("bar", "bar%02d.png" % max(1, round(card["percent"] / 5)))
            if card.get("watched"):
                item.setProperty("watched", "1")
            for name in ("face", "count"):
                if card.get(name):
                    item.setProperty(name, card[name])
            self.session.art.put(item, "card", card.get("wide" if self.WIDE else "poster"))
        return items

    def borrow_picture(self, turn, card, library, parent=None):
        """Asks a media server for the fan of posters of a library or a folder and puts it on its card."""
        try:
            found = self.client.remote_preview(library, parent)
        except ApiError as error:
            if error.status == 401:
                raise
            return
        picture = mosaic(found.get("mosaic")) or next(iter(found.get("posters") or []), None)
        with self.lock:
            if picture and self.current(turn):
                card["poster"] = picture
                at = next((at for at, one in enumerate(self.cards) if one is card), None)
                if at is not None:
                    self.session.art.put(self.getControl(LIST).getListItem(at), "card", picture)

    def _add_cards(self, cards):
        if cards:
            self.getControl(LIST).addItems(self._items(cards))
            self.cards.extend(cards)

    def _refill(self, cards, select):
        control = self.getControl(LIST)
        held = self.getFocusId() == LIST
        control.reset()
        self.cards = list(cards)
        if not cards:
            if held:
                self.setFocusId(self.top_button())
            return
        control.addItems(self._items(cards))
        xbmc.sleep(50)
        control.selectItem(max(0, min(select, len(cards) - 1)))
        if held:
            self.setFocusId(LIST)

    def top_button(self):
        """What takes the focus when there are no cards: the first button above them, or the rail."""
        return next((own for own, name in ((LEAD, "lead"), (FIRST, "first")) if self.getProperty(name)), self.HERE)

    def content(self):
        self.setFocusId(LIST if self.cards else self.top_button())

    def focus_list(self):
        """The first cards are in: hand them the focus, unless the person went to the rail meanwhile."""
        xbmc.sleep(50)
        if self.getFocusId() not in RAIL:
            self.content()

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

    def clicked(self, control):
        if control == LIST:
            with self.lock:
                at = self._selected()
                card = self.cards[at] if 0 <= at < len(self.cards) else None
            if card:
                self.open_card(card)
        elif control == RETRY:
            self.setFocusId(self.top_button())
            self.retry()
        else:
            self.rail_click(control)

    def retry(self):
        pass

    def failed(self, words):
        self.setProperty("note", "")
        super().failed(words)

    def acted(self, action):
        from . import shuffle
        if shuffle.menu(self, action):
            return
        if not self.rail_action(action):
            self.moved()

    def moved(self):
        pass


class CataloguePage(GridPage):
    HERE = CATALOGUE

    def __init__(self, *args, **about):
        # The catalogue to open on, (addon, type, id); without one the first.
        self.wanted = about.pop("catalogue", None)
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
        self.draw_rail()
        self.setProperty("eyebrow", tv("nav_catalog"))
        self.setProperty("heading", tv("catalog_title"))
        self.setProperty("lead", tv("tv_nav_search"))
        self.setProperty("first", tv("nav_catalog"))
        self.setProperty("second", "")
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        self._claim()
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
            ids = [(one["addonKey"], one["type"], one["id"]) for one in self.catalogues]
            self._load(turn, ids.index(self.wanted) if self.wanted in ids else 0, None, False)
        finally:
            if not self.catalogues:
                self._release(turn)

    @staticmethod
    def _words(catalogue):
        return with_kind(catalogue.get("label") or "", catalogue.get("type"), tv)

    @staticmethod
    def _genre_words(genre):
        return labels.genre(genre, tv) if genre else tv("catalog_all_genres")

    def _label(self, catalogue):
        self.setProperty("first", self._words(catalogue))
        if catalogue.get("genres"):
            self.setProperty("second", self._genre_words(self.genre))
        else:
            self.setProperty("second", "")

    def _load(self, turn, index, genre, chosen):
        try:
            catalogue = self.catalogues[index] if 0 <= index < len(self.catalogues) else None
            if catalogue is None or not self.current(turn):
                return
            with self.lock:
                if not self.current(turn):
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
            self._release(turn)

    def _pages(self, turn, catalogue, first):
        while self.current(turn) and not self.done:
            try:
                raws = self.client.catalogue(catalogue.get("addonKey"), catalogue.get("type"), catalogue.get("id"), self.skip, self.genre)
            except ApiError as error:
                if error.status == 401 or first:
                    raise
                return
            with self.lock:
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
                self.focus_list()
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
            self._release(turn)

    def _restart(self, index, genre, chosen):
        self.fresh()
        self._clear()
        self.seen = set()
        self.skip = 0
        self.done = False
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        self._claim()
        self.work(self._load, index, genre, chosen)

    def clicked(self, control):
        if control == 21 and self.catalogues:
            self.open_side(tv("nav_catalog"), [
                option(with_kind(one["name"], one["type"], tv), lambda at=at: self._restart(at, None, False), under=one["addonName"], on=at == self.index)
                for at, one in enumerate(self.catalogues)])
        elif control == 22 and self.catalogues:
            self.open_side(tv("catalog_genre"), [
                option(self._genre_words(genre), lambda genre=genre: self._restart(self.index, genre, True), on=genre == self.genre)
                for genre in grid.genre_menu(self.catalogues[self.index])])
        elif control == LEAD:
            shown = self.catalogues[self.index] if self.catalogues else None
            open_search(self, {"scope": {"addonKey": shown["addonKey"], "type": shown["type"], "id": shown["id"]}} if shown else {})
        else:
            super().clicked(control)

    def moved(self):
        if self._busy or self.done or not self.catalogues:
            return
        if grid.near_end(self._place(), len(self.cards)):
            if self._claim():
                self.work(self._more)

    def retry(self):
        if self.catalogues:
            self._restart(self.index, self.genre, self.chosen)
        else:
            self.start()


class SearchPage(GridPage):
    HERE = SEARCH

    def __init__(self, *args, **about):
        self.preset = str(about.pop("query", "") or "").strip()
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
        self.draw_rail()
        self.setProperty("eyebrow", tv("tv_nav_search"))
        self.setProperty("first", text(32069))
        self.setProperty("second", "")
        self.setProperty("heading", "")
        self.setProperty("note", "")
        self.setProperty("state", "ready")
        if self.preset:
            words, self.preset = self.preset, ""
            self._begin(words)
        else:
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
        self._claim()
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
        with self.lock:
            search_id, self.session_id = self.session_id, None
            super().close()
        self._end(search_id)

    def _apply(self, turn, snapshot):
        with self.lock:
            if self.current(turn) and isinstance(snapshot, dict):
                self._apply_now(snapshot)

    def _apply_now(self, snapshot):
        at = self._selected()
        focus = self.keys[at] if 0 <= at < len(self.keys) else None
        result = grid.apply_snapshot(self.keys, focus, snapshot.get("items"))
        if result["mode"] == "add":
            empty = not self.cards
            self._add_cards(result["cards"])
            if empty and self.cards:
                self.focus_list()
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
            if not isinstance(started, dict):
                return
            with self.lock:
                if self.current(turn):
                    self.session_id = started.get("id")
                else:
                    self._end(started.get("id"))
                    return
            snapshot = started.get("snapshot")
            self._apply(turn, snapshot if isinstance(snapshot, dict) else {})
            if not self.current(turn) or not self.session_id:
                return
            self._after(turn)
        finally:
            self._release(turn)

    def _after(self, turn):
        if self.partial:
            self._follow(turn, False)
        elif self.has_more and grid.near_end(self._place(), len(self.cards)):
            self._follow(turn, True)

    def _follow(self, turn, more):
        streak = quiet = 0
        before = None
        while self.current(turn) and self.session_id:
            if more:
                before, more, quiet = len(self.cards), False, 0
                try:
                    self.client.search_more(self.session_id)
                except ApiError as error:
                    if error.status == 401:
                        raise
                    return
            answer, trouble = None, None
            try:
                answer = self.client.search_poll(self.session_id, self.revision)
            except ApiError as error:
                if error.status == 401:
                    raise
                trouble = error
            if not self.current(turn):
                return
            step, streak = grid.poll_step(streak, trouble is not None, answer)
            if step == "stop":
                self.partial = False
                if not self.cards:
                    raise trouble
                self.setProperty("note", text(32068))
                return
            if step == "again":
                quiet += 1
                if trouble:
                    xbmc.sleep(1000)
                elif not self.partial and quiet >= 3:
                    return
                continue
            self._apply(turn, answer.get("snapshot"))
            if not self.current(turn):
                return
            if self.partial:
                continue
            if before is not None and len(self.cards) <= before:
                # A catalogue that repeats itself would be asked for ever.
                self.has_more = False
            before = None
            if not (self.has_more and grid.near_end(self._place(), len(self.cards))):
                return
            more = True

    def _follow_job(self, turn):
        try:
            more = (not self.partial) and self.has_more and grid.near_end(self._place(), len(self.cards))
            self._follow(turn, more)
        finally:
            self._release(turn)

    def clicked(self, control):
        if control == 21:
            self._ask(False)
        else:
            super().clicked(control)

    def moved(self):
        if self._busy or not self.session_id:
            return
        near = grid.near_end(self._place(), len(self.cards))
        if self.partial or (self.has_more and near):
            if self._claim():
                self.work(self._follow_job)

    def retry(self):
        if self.query:
            self._begin(self.query)
        else:
            self._ask(True)
