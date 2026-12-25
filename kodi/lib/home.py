"""Home: the account's rows, and the way to every other page."""

import threading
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


# The rows that change by watching and by adding to favourites.
OWN_ROWS = ("resume", "favorites", "episodes", "completed")


def _same(one, other):
    return all(one[part] == other[part] for part in ("open", "page", "target"))


class Home(RowsPage):
    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.order = []
        self.names, self.kinds = {}, {}
        self.loaded = False
        self.lock = threading.Lock()

    def start(self):
        self.load()

    def load(self):
        with self.lock:
            turn = self.fresh()
            self.loaded = False
            self.clear_rows()
        self.setProperty("state", "loading")
        self.work(self._load)
        return turn

    def _load(self, turn):
        began = time.time()
        first = self.client.home()
        names = self.names = {row: text(number) for row, number in ROW_NAMES.items()}
        kinds = self.kinds = {"movie": text(32070), "series": text(32071)}
        order = self.order = [entry["id"] for entry in first.get("order") or [] if entry["id"] != "confirm"]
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
        self.loaded = self.current(turn)
        facts["all rows"] = "%d rows, %d ms" % (len(self.shown), (time.time() - began) * 1000)
        if not self.shown:
            self.failed(text(32011))

    def failed(self, words):
        # Rows that did arrive stay usable.
        if not self.shown:
            super().failed(words)

    def returned(self):
        self.work(self._refresh)

    def played(self, ended=False):
        self.work(self._refresh)

    def _refresh(self, turn):
        """Reads again the rows that change by what the person does here: watching and favourites."""
        wanted = [row for row in OWN_ROWS if row in self.order]
        if not wanted or not self.shown:
            return
        # What the page before has just changed has to be stored first.
        if self.session.writes.acquire(timeout=10):
            self.session.writes.release()
        try:
            answer = self.client.home(wanted)
        except ApiError as error:
            if error.status == 401:
                raise
            return
        fresh = {row["id"]: row for row in model.rows(answer, self.names, self.kinds)}
        told = answer.get("rows") or {}
        with self.lock:
            if not self.current(turn) or not self.loaded:
                return
            rows = {row["id"]: row for row in self.shown}
            for row in wanted:
                if row in fresh:
                    rows[row] = fresh[row]
                elif (told.get(row) or {}).get("status") == "ok":
                    rows.pop(row, None)
            self._arrange([rows[row] for row in self.order if row in rows][:model.MAX_ROWS])

    def _arrange(self, rows):
        """Shows `rows` in place of the shown ones; what did not change stays untouched."""
        if not rows:
            return
        focus, chosen = self.getFocusId() - FIRST_LIST, {}
        for index, row in enumerate(self.shown):
            at = self.getControl(FIRST_LIST + index).getSelectedPosition()
            chosen[row["id"]] = (at, row["cards"][at] if 0 <= at < len(row["cards"]) else None)
        held = self.shown[focus]["id"] if 0 <= focus < len(self.shown) else None
        for index, row in enumerate(rows):
            if index < len(self.shown) and self.shown[index] == row:
                continue
            if index < len(self.shown):
                self.setProperty("row%d.wide" % index, "1" if row["wide"] else "")
                self.setProperty("row%d" % index, row["title"] or " ")
                self.fill_row(index, row)
            else:
                self.append_row(row)
            at, card = chosen.get(row["id"], (0, None))
            same = next((place for place, one in enumerate(row["cards"]) if card and _same(one, card)), at)
            self.getControl(FIRST_LIST + index).selectItem(max(0, min(same, len(row["cards"]) - 1)))
        for index in range(len(rows), len(self.shown)):
            self.getControl(FIRST_LIST + index).reset()
            self.clearProperty("row%d" % index)
        del self.shown[len(rows):]
        if held is not None:
            now = next((index for index, row in enumerate(rows) if row["id"] == held), min(focus, len(rows) - 1))
            if now != focus:
                xbmc.sleep(50)
                self.setFocusId(FIRST_LIST + now)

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
