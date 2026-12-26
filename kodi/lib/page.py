"""What all full screens share: filling once, background work, rows of cards."""

import threading
import time
import traceback

import xbmc
import xbmcgui

from .api import ApiError
from .browse_model import LIT
from .shell import BACK, explain, log, monitor, say, text, tv
from .side import Side, option

FIRST_LIST = 100
RETRY = 9
# Seconds before the next episode starts; milliseconds before "Still watching?" gives up.
NEXT_WAIT, STILL_WAIT = 8, 600000


class Page(Side, xbmcgui.WindowXML):
    """`start` runs once; Kodi repeats `onInit` on every return from a film or another window."""

    def __init__(self, *args, **about):
        super().__init__()
        self.session = about["session"]
        self.client = self.session.client
        self.turn = 0
        self.lit = None
        self.began = False
        self.gone = False
        # Films that started by themselves since the person last pressed Play.
        self.in_row = 0
        self.shuffle_run = None

    def onInit(self):
        if self.began:
            self.session.returns += 1
            self.returned()
        else:
            self.began = True
            self.start()

    def start(self):
        """Fills the page."""

    def onClick(self, control):
        if self.lit and control == self.lit + LIT:
            control = self.lit
        if not self.side_click(control):
            self.clicked(control)

    def onAction(self, action):
        if not self.side_open():
            self.acted(action)
        elif action.getId() in BACK:
            self.back_side()
        else:
            self.side_action(action)

    def clicked(self, control):
        """OK on one of the page's own controls."""

    def acted(self, action):
        """A key while no panel is open."""

    def returned(self):
        """The person came back from a film or from a page opened over this one."""

    def close(self):
        self.gone = True
        super().close()

    def pick(self, name, value, buttons, lit=None):
        """Lights `lit`, one of `buttons`. The skin draws every one twice, plain and lit, see `chip` there."""
        focused = self.getFocusId()
        self.setProperty(name, value)
        self.lit = lit
        if focused in buttons:
            # Kodi hides the one that had the focus with the next frame.
            xbmc.sleep(50)
            self.setFocusId(focused)

    def setFocusId(self, control):
        super().setFocusId(control + LIT if control == self.lit else control)

    def getFocusId(self):
        focused = super().getFocusId()
        return focused - LIT if self.lit and focused == self.lit + LIT else focused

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
            for frame in traceback.extract_tb(error.__traceback__):
                log("page failed frame: %s:%s in %s" % (frame.filename.rsplit("/", 2)[-1], frame.lineno, frame.name), xbmc.LOGERROR)
            log("page failed: %s: %s" % (type(error).__name__, error), xbmc.LOGERROR)
            if self.current(turn):
                self.failed(text(32033) % type(error).__name__)

    def failed(self, words):
        """Shows `words` with Try again (button 9, handled by the page)."""
        self.setProperty("problem", words)
        self.setProperty("state", "failed")
        xbmc.sleep(50)
        self.setFocusId(RETRY)

    def open_card(self, card, autoplay=False):
        """What OK does on any card, on any page. Only from a window callback. With `autoplay` the
        title's page starts the film by itself."""
        if card.get("open") or card.get("page") and card["page"][0] in ("file", "remote"):
            from .title import TitlePage
            self.session.show(TitlePage, "stremio-title.xml", card=card, autoplay=autoplay)
        elif card.get("page"):
            from .library import open_page
            going = open_page(self.session, card)
            if going:
                self.go(going)
        else:
            say(text(32025))

    def next_wanted(self, turn, words):
        """Announces what plays next and waits a moment. False when the person says no, or when
        nobody answers "Still watching?". Call from a worker."""
        try:
            most = self.client.still_watching()
        except ApiError as error:
            if error.status == 401:
                raise
            most = 3
        if not self.current(turn):
            return False
        if most and self.in_row + 1 >= most:
            if not self._still_watching():
                return False
            self.in_row = 0
            return self.current(turn)
        box = xbmcgui.DialogProgress()
        box.create(tv("player_up_next"), words)
        try:
            for step in range(NEXT_WAIT * 5):
                if box.iscanceled() or not self.current(turn) or monitor.abortRequested():
                    return False
                box.update(step * 100 // (NEXT_WAIT * 5),
                           words + "\n" + tv("player_up_next_countdown") % (NEXT_WAIT - step // 5))
                xbmc.sleep(200)
            if box.iscanceled():
                return False
        finally:
            box.close()
        self.in_row += 1
        return True

    def _still_watching(self):
        answer = {"value": False}
        ready = threading.Event()

        def choose(value):
            answer["value"] = value
            ready.set()

        self.open_side(tv("player_still_watching_title"), [
            option(tv("player_still_watching_continue"), lambda: choose(True)),
            option(tv("player_still_watching_stop"), lambda: choose(False)),
        ], note=tv("player_still_watching_body"), left=lambda: choose(False))
        ends = time.monotonic() + STILL_WAIT / 1000
        while not ready.wait(0.2):
            if time.monotonic() >= ends or monitor.abortRequested() or not self.current(self.turn):
                self.close_side()
                return False
        return answer["value"]

    def played(self, ended=False):
        """A film started from this page is over; `ended` when it played to its end. Runs in a worker."""
        from . import shuffle
        shuffle.played(self, ended)


class RowsPage(Page):
    """A page with rows of cards in the lists 100, 101 and so on."""

    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.shown = []

    def clear_rows(self):
        for index in range(len(self.shown)):
            self.drop_row(index)
        self.shown = []

    def drop_row(self, index):
        self.getControl(FIRST_LIST + index).reset()
        self.clearProperty("row%d" % index)

    def append_row(self, row):
        """`row` is {"id", "title", "wide", "cards"} and maybe a "note"; returns its index."""
        self.shown.append(row)
        self.show_row(len(self.shown) - 1, row)
        return len(self.shown) - 1

    def show_row(self, index, row):
        self.setProperty("row%d.wide" % index, "1" if row["wide"] else "")
        self.setProperty("row%d.note" % index, row.get("note") or "")
        self.setProperty("row%d" % index, row["title"] or " ")
        self.fill_row(index, row)

    def fill_row(self, index, row):
        self.shown[index] = row
        items = []
        for card in row["cards"]:
            item = xbmcgui.ListItem(card["name"], card["under"], offscreen=True)
            if card.get("blank"):
                item.setProperty("blank", "1")
            if card.get("face"):
                item.setProperty("face", card["face"])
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
