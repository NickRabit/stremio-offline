"""Home, as on the TV: a panel for the chosen card, the account's rows under it and the rail to every other page."""

import threading
import time

import xbmc
import xbmcgui

from . import labels, model
from .api import ApiError
from .page import FIRST_LIST, RETRY, RowsPage
from .sections import CATALOGUE, FAVOURITES, HOME, LIBRARIES, RAIL, RESUME, Railed, page_of
from .shell import facts, log, monitor, tv

CONTENT = 50
WHOLE = {"catalogue": CATALOGUE, "libraries": LIBRARIES, "resume": RESUME, "favourites": FAVOURITES}
BLANKS = 5
# Catalogues are asked for when the focus comes this near; the first ones at once.
NEAR, FIRST_CATALOGUES = 3, 2
PARTIAL_WAIT, PARTIAL_TRIES = 2.5, 3
REFRESH_WAITS = (3, 10, 30)
REST = 0.3
REMEMBERED = 60

WAITING, LOADING, READY, FAILED = "waiting", "loading", "ready", "failed"


def _same(one, other):
    return one.get("key") == other.get("key") and all(one.get(part) == other.get(part) for part in ("open", "page", "target"))


def _tile(**about):
    return dict({"name": "", "under": "", "poster": None, "wide": None, "percent": 0, "open": None, "page": None, "target": None, "key": ""}, **about)


class Slot:
    """One row of the account's Home and what is known about it."""

    def __init__(self, entry):
        self.id = str(entry["id"])
        self.entry = entry
        self.row = {}
        self.cards = []
        self.state = WAITING if self.catalogue else LOADING
        self.partial = False
        self.tries = 0
        self.claim = 0

    @property
    def catalogue(self):
        return self.id.startswith("catalog:")

    def take(self, row, words):
        """Stores an answer; one that failed keeps the cards already shown."""
        if not isinstance(row, dict) or row.get("status") != "ok":
            self.state = READY if self.cards else FAILED
            return
        self.row, self.state, self.partial = row, READY, row.get("partial") is True
        self.cards = model.row_cards(row, words)

    def drawn(self, words, limits=None):
        """The row as the page shows it, or None when there is nothing to show."""
        retry = _tile(name=words("home_retry"), retry=self.id, key="retry", face="reset")
        cards, note = self.cards, ""
        if self.id == "because" and not cards:
            return None
        if self.state in (WAITING, LOADING) and not cards:
            cards = [_tile(blank=True, key="blank")] * BLANKS
        elif self.state == FAILED:
            cards, note = [retry], words("home_row_failed")
        elif self.partial:
            cards, note = cards + [retry], words("home_partial")
        whole = model.whole_row(self.id, self.row.get("hasMore")) if self.cards else None
        limits = limits or {}
        if whole and limits.get("child") and whole[0] != "libraries" and not (
                whole[0] == "catalogue" and not limits.get("nocatalogue")):
            whole = None
        if whole:
            cards = cards + [_tile(name=words("detail_row_show_all"), whole=whole, key="whole", face="show-all")]
        if not cards:
            return None
        wide = self.id in ("resume", "episodes") or bool(self.cards) and all(one["is_wide"] for one in self.cards)
        return {"id": self.id, "title": model.row_title(self.entry, self.row, words), "wide": wide, "cards": cards, "note": note}


class _Backdrop:
    """Lets `Artwork.put` hand a picture to the panel, unless another card is chosen by then."""

    def __init__(self, page, key):
        self.page, self.key = page, key

    def setArt(self, art):
        self.page.hero_part(self.key, "hero.art", art["card"])


class Home(Railed, RowsPage):
    SKIN = "stremio-home.xml"
    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.slots = []
        self.plays = False
        self.lock = threading.RLock()
        self._panel = threading.Lock()
        self._moved = threading.Event()
        self._key = None
        self._metas = {}
        self._omitted_rows = 0

    # Loading

    def start(self):
        self.draw_rail()
        self.setProperty("top", "0")
        self.setProperty("empty", tv("home_empty_text"))
        self.load()
        threading.Thread(target=self._follow, daemon=True).start()

    def load(self):
        with self.lock:
            turn = self.fresh()
            self.slots = []
            self.clear_rows()
        self.setProperty("state", "loading")
        self.work(self._account)
        self.work(self._load)
        return turn

    def _load(self, turn):
        began = time.time()
        try:
            order = self.client.home([]).get("order") or []
        except ApiError as error:
            if error.status == 401:
                raise
            if self.current(turn):
                self.failed(tv("tv_home_unavailable" if error.status in (403, 404) else "tv_home_load_error"))
            return
        slots = [Slot(entry) for entry in order if isinstance(entry, dict) and entry.get("id") and entry["id"] != "confirm"]
        with self.lock:
            if not self.current(turn):
                return
            self.slots = slots
            self.setProperty("state", "ready")
            self._draw()
        facts["first answer"] = "%d ms" % ((time.time() - began) * 1000)
        if self.shown:
            xbmc.sleep(50)
            self.setFocusId(FIRST_LIST)
            self.moved(False)
        own = [slot.id for slot in slots if not slot.catalogue and slot.id != "because"]
        near = [slot.id for slot in slots if slot.catalogue][:FIRST_CATALOGUES]
        for ids in (own, ["because"] if any(slot.id == "because" for slot in slots) else [], near):
            if ids:
                self.work(self._ask, ids)

    def _account(self, turn):
        try:
            self.plays = self.client.resume_plays()
            account = self.client.me() or {}
            self.limit(account)
            if account.get("child"):
                self.setProperty("empty", tv("home_child_empty_text"))
            with self.lock:
                if self.slots:
                    self._draw()
        except ApiError as error:
            if error.status == 401:
                raise

    def _ask(self, turn, ids, tries=0):
        """Reads rows. An answer older than the newest question about a row is dropped."""
        with self.lock:
            if not self.current(turn):
                return
            asked = {}
            for slot in self.slots:
                if slot.id in ids:
                    slot.claim += 1
                    asked[slot.id] = slot.claim
                    if slot.state in (WAITING, FAILED):
                        slot.state = LOADING
            self._draw()
        rows, failed = {}, False
        try:
            answer = self.client.home(list(ids))
            rows = answer.get("rows") or {} if isinstance(answer, dict) else {}
            order = answer.get("order") if isinstance(answer, dict) and isinstance(answer.get("order"), list) else None
        except ApiError as error:
            if error.status == 401:
                raise
            failed = True
            rows, order = {}, None
        again = []
        added = []
        with self.lock:
            if not self.current(turn):
                return
            if order is not None:
                added = self._reconcile(order)
            for slot in self.slots:
                if asked.get(slot.id) == slot.claim:
                    slot.take(rows.get(slot.id), tv)
                    if slot.partial and slot.catalogue and slot.tries < PARTIAL_TRIES:
                        slot.tries += 1
                        again.append(slot.id)
            self._draw()
            kept = failed and any(slot.id in asked and slot.cards for slot in self.slots)
        self.moved()
        if again:
            self._later(turn, PARTIAL_WAIT, again)
        elif kept and tries < len(REFRESH_WAITS):
            self._later(turn, REFRESH_WAITS[tries], list(ids), tries + 1)
        if added and self.current(turn):
            self.work(self._ask, added)

    def _reconcile(self, order):
        """Puts the slots in the server's order, keeping what is already known for rows that remain."""
        old = {slot.id: slot for slot in self.slots}
        slots, added, seen = [], [], set()
        for entry in order:
            if not isinstance(entry, dict) or not entry.get("id") or entry["id"] == "confirm":
                continue
            own = str(entry["id"])
            if own in seen:
                continue
            seen.add(own)
            if own in old:
                slot = old[own]
                slot.entry = entry
            else:
                slot = Slot(entry)
                added.append(own)
            slots.append(slot)
        self.slots = slots
        return added

    def _later(self, turn, wait, ids, tries=0):
        if not monitor.waitForAbort(wait) and self.current(turn):
            self._ask(turn, ids, tries)

    def _reveal(self):
        """Asks for the catalogues the focus is coming near to."""
        with self.lock:
            at = self._row()
            if at is None:
                return
            place = next((index for index, slot in enumerate(self.slots) if slot.id == self.shown[at]["id"]), 0)
            near = [slot.id for slot in self.slots[:place + NEAR + 1] if slot.state == WAITING]
            for slot in self.slots:
                if slot.id in near:
                    slot.state = LOADING
        if near:
            self.work(self._ask, near)

    def returned(self):
        self.work(self._refresh)

    def played(self, ended=False):
        self.work(self._refresh)

    def _refresh(self, turn):
        """Reads again every row already asked for; what does not change stays as it is."""
        # What the page before has just changed has to be stored first.
        if self.session.writes.acquire(timeout=10):
            self.session.writes.release()
        with self.lock:
            own = [slot.id for slot in self.slots if not slot.catalogue and slot.id != "because"]
            rest = [slot.id for slot in self.slots if slot.id == "because" or slot.catalogue and slot.state != WAITING]
        for ids in (own, rest):
            if ids and self.current(turn):
                self.work(self._ask, ids)

    # Drawing

    def _draw(self):
        """Shows the rows as they are known now. Call with `lock` held."""
        limits = getattr(self.session, "limits", {})
        all_rows = [row for row in (slot.drawn(tv, limits) for slot in self.slots) if row]
        omitted = max(0, len(all_rows) - model.MAX_ROWS)
        if omitted != self._omitted_rows:
            self._omitted_rows = omitted
            if omitted:
                log("Home has %d rows; showing the first %d" % (len(all_rows), model.MAX_ROWS))
        rows = all_rows[:model.MAX_ROWS]
        self._arrange(rows)
        nothing = not rows and all(slot.state in (READY, FAILED) for slot in self.slots)
        self.setProperty("state", "empty" if nothing else "ready")
        if nothing and self.getFocusId() not in RAIL:
            self.setFocusId(HOME)

    def _arrange(self, rows):
        focus, chosen = self._row(), {}
        for index, row in enumerate(self.shown):
            at = self.getControl(FIRST_LIST + index).getSelectedPosition()
            chosen[row["id"]] = (at, row["cards"][at] if 0 <= at < len(row["cards"]) else None, row["cards"][0])
        held = self.shown[focus]["id"] if focus is not None else None
        for index, row in enumerate(rows):
            if index < len(self.shown) and self.shown[index] == row:
                continue
            if index < len(self.shown):
                self.show_row(index, row)
            else:
                self.append_row(row)
            at, card, first = chosen.get(row["id"], (0, None, None))
            if row["id"] != held and first and not _same(first, row["cards"][0]):
                at = 0  # Arranged anew while nobody stood in it: its start is what there is to see.
            else:
                at = next((place for place, one in enumerate(row["cards"]) if card and _same(one, card)), at)
            self.getControl(FIRST_LIST + index).selectItem(max(0, min(at, len(row["cards"]) - 1)))
        for index in range(len(rows), len(self.shown)):
            self.drop_row(index)
        del self.shown[len(rows):]
        if held is None or not rows:
            return
        now = next((index for index, row in enumerate(rows) if row["id"] == held), min(focus, len(rows) - 1))
        if now != focus:
            self.setProperty("top", str(now))
            xbmc.sleep(50)
            self.setFocusId(FIRST_LIST + now)

    # The panel

    def _row(self):
        at = self.getFocusId() - FIRST_LIST
        return at if 0 <= at < len(self.shown) else None

    def onFocus(self, control):
        if 0 <= control - FIRST_LIST < len(self.shown):
            self.setProperty("top", str(control - FIRST_LIST))
        self.moved(focus=True)

    def moved(self, reveal=True, focus=False):
        """Tells the panel about the chosen card: at once what the card knows, the rest after a moment."""
        with self.lock:
            at = self._row()
            if at is None:
                return
            row = self.shown[at]
            place = self.getControl(FIRST_LIST + at).getSelectedPosition()
            card = row["cards"][place] if 0 <= place < len(row["cards"]) else None
        if not card or card.get("blank") or card.get("face"):
            if focus:
                self._reveal()
            return
        key = "%s %s" % (row["id"], card["key"])
        with self._panel:
            if key == self._key:
                return
            self._key = key
            self._card = card
            for name, value in (("hero.row", row["title"].upper()), ("hero.name", card["name"]), ("hero.size", labels.name_size(card["name"])),
                                ("hero.line", " · ".join(part for part in (card["year"], card["code"]) if part)), ("hero.text", card["subtitle"]),
                                ("hero.bar", "bar%02d.png" % max(1, round(card["percent"] / 5)) if card["percent"] else ""),
                                ("hero.watched", tv("tv_detail_watched") % card["percent"] if card["percent"] else "")):
                self.setProperty(name, value)
        if reveal:
            self._reveal()
        self._moved.set()

    def hero_part(self, key, name, value):
        with self._panel:
            if key == self._key:
                self.setProperty(name, value)

    def _follow(self):
        while not self.gone and not self.session.closing:
            if not self._moved.wait(1):
                continue
            self._moved.clear()
            if self._moved.wait(REST):
                continue
            with self._panel:
                key, card = self._key, self._card
            try:
                self._describe(key, card)
            except ApiError:
                pass  # The card's own line stays; a lost sign-in is told by the rows.

    def _describe(self, key, card):
        picture = card["wide"] or card["poster"]
        if picture:
            self.session.art.put(_Backdrop(self, key), "card", picture)
        else:
            self.hero_part(key, "hero.art", "")
        if not card["about"]:
            return
        meta = self._metas.get(card["about"])
        if meta is None:
            meta = self.client.meta(*card["about"])
            if not isinstance(meta, dict):
                return
            while len(self._metas) >= REMEMBERED:
                self._metas.pop(next(iter(self._metas)))
            self._metas[card["about"]] = meta
        if card["kind"] != "episode":
            self.hero_part(key, "hero.line", labels.facts(meta, tv, card["code"], card["year"]))
        if meta.get("description"):
            self.hero_part(key, "hero.text", str(meta["description"]))

    # Keys

    def acted(self, action):
        if not self.rail_action(action):
            self.moved(focus=True)

    def content(self):
        if self.shown:
            self.setFocusId(CONTENT)

    def retry(self):
        self.load()

    def go(self, own, **about):
        """Opens a section, then the one chosen in its rail, until the person is back here."""
        while own and own != HOME and not self.session.closing:
            page = page_of(own)
            own, about = self.session.show(page, page.SKIN, **about), {}
        self.content()

    def clicked(self, control):
        if control == RETRY:
            self.load()
        elif not self.rail_click(control):
            with self.lock:
                card = self.clicked_card(control)
                row = self.shown[control - FIRST_LIST]["id"] if card else None
            if not card or card.get("blank"):
                return
            if card.get("retry"):
                self.work(self._ask, [card["retry"]])
            elif card.get("whole"):
                name, own = card["whole"][0], card["whole"][1:]
                self.go(WHOLE[name], **({"catalogue": own} if own else {}))
            else:
                self.open_card(card, autoplay=row == "resume" and self.plays and not card["pending"])
