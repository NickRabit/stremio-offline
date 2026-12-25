"""What all full screens share: filling once, background work, rows of cards."""

import threading

import xbmc
import xbmcgui

from .api import ApiError
from .shell import explain, log, say, text

FIRST_LIST = 100
RETRY = 9


class Page(xbmcgui.WindowXML):
    """`start` runs once; Kodi repeats `onInit` on every return from a film or another window."""

    def __init__(self, *args, **about):
        super().__init__()
        self.session = about["session"]
        self.client = self.session.client
        self.turn = 0
        self.began = False
        self.gone = False

    def onInit(self):
        if self.began:
            self.returned()
        else:
            self.began = True
            self.start()

    def start(self):
        """Fills the page."""

    def returned(self):
        """The person came back from a film or from a page opened over this one."""

    def close(self):
        self.gone = True
        super().close()

    def fresh(self):
        """Starts a new turn; workers of the turns before it must stop writing to the page."""
        self.turn += 1
        return self.turn

    def current(self, turn):
        return turn == self.turn and not self.gone and not self.session.closing

    def work(self, job, *args):
        """Runs `job(turn, *args)` in the background. A callback must never wait for the network."""
        threading.Thread(target=self._work, args=(job, self.turn) + args, daemon=True).start()

    def _work(self, job, turn, *args):
        try:
            job(turn, *args)
        except ApiError as error:
            if not self.current(turn):
                return
            if error.status == 401:
                self.session.leave("auth")
            else:
                self.failed(explain(error))
        except Exception as error:  # A fault here must not leave the page waiting for ever.
            log("page failed: %s line %s" % (type(error).__name__, error.__traceback__.tb_lineno), xbmc.LOGERROR)
            if self.current(turn):
                self.failed(text(32033) % type(error).__name__)

    def failed(self, words):
        """Shows `words` with Try again (button 9, handled by the page)."""
        self.setProperty("problem", words)
        self.setProperty("state", "failed")
        xbmc.sleep(50)
        self.setFocusId(RETRY)

    def open_card(self, card):
        """What OK does on any card, on any page. Only from a window callback."""
        if card.get("open"):
            from .title import TitlePage
            self.session.show(TitlePage, "stremio-title.xml", card=card)
        elif card["target"]:
            self.session.play(card, after=self.played)
        else:
            say(text(32025))

    def played(self, ended=False):
        """A film started from this page is over; `ended` when it played to its end. Runs in a worker."""


class RowsPage(Page):
    """A page with rows of cards in the lists 100, 101 and so on."""

    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.shown = []

    def clear_rows(self):
        for index in range(len(self.shown)):
            self.getControl(FIRST_LIST + index).reset()
            self.clearProperty("row%d" % index)
        self.shown = []

    def append_row(self, row):
        """`row` is {"id", "title", "wide", "cards"}; returns its index."""
        index = len(self.shown)
        self.shown.append(row)
        self.setProperty("row%d.wide" % index, "1" if row["wide"] else "")
        self.setProperty("row%d" % index, row["title"] or " ")
        self.fill_row(index, row)
        return index

    def fill_row(self, index, row):
        self.shown[index] = row
        items = []
        for card in row["cards"]:
            item = xbmcgui.ListItem(card["name"], card["under"], offscreen=True)
            item.setProperty("row", row["title"])
            if card["percent"]:
                item.setProperty("bar", "bar%02d.png" % max(1, round(card["percent"] / 5)))
            if card.get("watched"):
                item.setProperty("watched", "1")
            items.append(item)
        control = self.getControl(FIRST_LIST + index)
        control.reset()
        control.addItems(items)
        for item, card in zip(items, row["cards"]):
            self.session.art.put(item, "card", card["wide"] if row["wide"] else card["poster"])

    def clicked_card(self, control):
        """The card OK was pressed on, or None when `control` is not a row."""
        index = control - FIRST_LIST
        if not 0 <= index < len(self.shown):
            return None
        at = self.getControl(control).getSelectedPosition()
        return self.shown[index]["cards"][at] if 0 <= at < len(self.shown[index]["cards"]) else None
