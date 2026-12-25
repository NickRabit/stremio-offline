"""Home: the account's rows, and the way to every other page."""

import time
from concurrent.futures import ThreadPoolExecutor

import xbmc
import xbmcgui

from . import model
from .api import ApiError
from .browse import CataloguePage, SearchPage
from .diagnostics import diagnostics
from .library import LibrariesPage
from .page import FIRST_LIST, RETRY, RowsPage
from .shell import BACK, MENU, facts, text

ROW_NAMES = {"resume": 32013, "favorites": 32014, "tonight": 32015, "because": 32016, "episodes": 32017, "completed": 32018, "recent": 32019}
SEARCH, CATALOGUE, MORE, LIBRARIES = 41, 42, 43, 44


class Home(RowsPage):
    def start(self):
        self.load()

    def load(self):
        turn = self.fresh()
        self.clear_rows()
        self.setProperty("state", "loading")
        self.work(self._load)
        return turn

    def _load(self, turn):
        began = time.time()
        first = self.client.home()
        names = {row: text(number) for row, number in ROW_NAMES.items()}
        kinds = {"movie": text(32070), "series": text(32071)}
        order = [entry["id"] for entry in first.get("order") or [] if entry["id"] != "confirm"]
        ready = {row["id"]: row for row in model.rows(first, names, kinds)}
        have = first.get("rows") or {}
        facts["first answer"] = "%d ms" % ((time.time() - began) * 1000)

        def later(row):
            try:
                return model.rows(self.client.home([row]), names, kinds)
            except ApiError as error:
                if error.status == 401:
                    raise
                return []

        with ThreadPoolExecutor(3) as pool:
            waiting = {row: pool.submit(later, row) for row in order if row not in have}
            for row in order:
                found = [ready[row]] if row in ready else [one for one in waiting[row].result() if one["id"] == row] if row in waiting else []
                if not self.current(turn):
                    for one in waiting.values():
                        one.cancel()
                    return
                if found and len(self.shown) < model.MAX_ROWS:
                    if self.append_row(found[0]) == 0:
                        self.setProperty("state", "ready")
                        xbmc.sleep(50)
                        self.setFocusId(FIRST_LIST)
        facts["all rows"] = "%d rows, %d ms" % (len(self.shown), (time.time() - began) * 1000)
        if not self.shown:
            self.failed(text(32011))

    def failed(self, words):
        # Rows that did arrive stay usable.
        if not self.shown:
            super().failed(words)

    def returned(self):
        self.work(self._refresh_resume)

    def played(self, ended=False):
        self._refresh_resume(self.turn)

    def _refresh_resume(self, turn):
        index = next((at for at, row in enumerate(self.shown) if row["id"] == "resume"), None)
        try:
            fresh = model.rows(self.client.home(["resume"]), {"resume": text(32013)})
        except ApiError:
            return
        row = next((one for one in fresh if one["id"] == "resume"), None)
        if not row or not self.current(turn):
            return
        if index is None:
            # The first film ever started: the row belongs above the others.
            if self.shown:
                self.load()
        elif row != self.shown[index]:
            at = self.getControl(FIRST_LIST + index).getSelectedPosition()
            self.fill_row(index, row)
            self.getControl(FIRST_LIST + index).selectItem(max(0, min(at, len(row["cards"]) - 1)))

    def onAction(self, action):
        if action.getId() in BACK or action.getId() == MENU:
            self.menu()

    def menu(self):
        choices = [("close", 32020), ("refresh", 32021), ("facts", 32022), ("signout", 32023)]
        at = xbmcgui.Dialog().select("Stremio Offline", [text(number) for _, number in choices])
        chosen = choices[at][0] if at >= 0 else None
        if chosen in ("close", "signout"):
            self.session.leave(chosen)
        elif chosen == "refresh":
            self.load()
        elif chosen == "facts":
            xbmcgui.Dialog().textviewer(text(32022), diagnostics(self.session.art.count))

    def onClick(self, control):
        if control == RETRY:
            self.load()
        elif control == SEARCH:
            self.session.show(SearchPage, "stremio-browse.xml")
        elif control == CATALOGUE:
            self.session.show(CataloguePage, "stremio-browse.xml")
        elif control == LIBRARIES:
            self.session.show(LibrariesPage, "stremio-browse.xml")
        elif control == MORE:
            self.menu()
        else:
            card = self.clicked_card(control)
            if card:
                self.open_card(card)
