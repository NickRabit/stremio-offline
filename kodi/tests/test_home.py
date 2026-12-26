"""Home against a made-up server; every case is what the TV app does."""

import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from . import fake_kodi
from .test_pages import Client, Session, film, until

import build  # noqa: E402
from lib import home as page_code, model, sections  # noqa: E402
from lib.api import ApiError  # noqa: E402
from lib.home import Home  # noqa: E402

TOP = "catalog:a:movie:%d"


def ok(*items, **more):
    return dict({"status": "ok", "items": list(items)}, **more)


def card(number, kind="discovery", **more):
    return {"kind": kind, "key": "%s:%d" % (kind, number), **film(number), **more}


class Action:
    def __init__(self, own):
        self.own = own

    def getId(self):
        return self.own


class Server:
    """`rows` may change between the questions; `asked` keeps the questions."""

    def __init__(self, order, **rows):
        self.order, self.rows, self.asked, self.broken = order, rows, [], None

    def __call__(self, wanted=None):
        self.asked.append(list(wanted or []))
        if self.broken and wanted:
            raise self.broken
        if not wanted:
            return {"order": self.order, "rows": {}}
        present = {entry["id"] for entry in self.order}
        return {"order": self.order, "rows": {own: self.rows[own] for own in wanted if own in present and own in self.rows}}


def opened(server, **answers):
    ready = dict(home=server, resume_plays=False, me={}, meta={"name": "x"})
    ready.update(answers)
    page = Home(session=Session(Client(**ready)))
    page.onInit()
    return page


def order(*ids):
    return [{"id": own, "title": "Popular"} for own in ids]


def cards(page):
    return [(row["id"], [one["name"] for one in row["cards"]]) for row in list(page.shown)]


class HomeTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()
        self.waits = mock.patch.multiple(page_code, PARTIAL_WAIT=0, REFRESH_WAITS=(0, 0, 0), REST=0.01)
        self.waits.start()
        self.addCleanup(self.waits.stop)

    def shows(self, page, wanted):
        self.assertTrue(until(lambda: cards(page) == wanted), cards(page))

    def test_the_rows_stand_in_the_servers_order_and_empty_ones_go(self):
        server = Server(order("recent", "resume", "favorites", "confirm"), recent=ok(card(1, "recent"), {"kind": "new"}), resume=ok(), favorites=ok(card(2, "favorite-catalogue")))
        page = opened(server)
        self.shows(page, [("recent", ["Film 1"]), ("favorites", ["Film 2", "Show all"])])
        self.assertEqual([page.getProperty("row%d" % at) for at in range(3)], ["Recently added", "Favourites", ""])
        self.assertEqual(page.getFocusId(), 100)

    def test_because_you_watched_waits_until_it_has_something(self):
        gate = threading.Event()
        rows = {"resume": ok(card(1, "resume-catalogue")), "because": ok(card(2), title="Sintel")}

        def home(wanted=None):
            if wanted == ["because"]:
                gate.wait(3)
            return {"order": order("because", "resume"), "rows": {own: rows[own] for own in wanted or []}}

        page = opened(home)
        self.shows(page, [("resume", ["Film 1", "Show all"])])
        gate.set()
        self.shows(page, [("because", ["Film 2"]), ("resume", ["Film 1", "Show all"])])
        self.assertEqual(page.getProperty("row0"), "Because you watched Sintel")
        self.assertEqual(page.getFocusId(), 101)

    def test_catalogues_are_asked_for_as_the_focus_comes_near(self):
        ids = [TOP % at for at in range(9)]
        server = Server(order(*ids), **{own: ok(card(at)) for at, own in enumerate(ids)})
        page = opened(server)
        self.assertTrue(until(lambda: page.shown and page.shown[3]["cards"][0]["name"] == "Film 3"))
        self.assertNotIn(ids[4], sum(server.asked, []))
        self.assertTrue(page.shown[4]["cards"][0]["blank"])
        page.setFocusId(102)
        page.onAction(Action(4))
        self.assertTrue(until(lambda: page.shown[5]["cards"][0]["name"] == "Film 5"))
        self.assertTrue(page.shown[6]["cards"][0].get("blank"))
        asked = sum(server.asked, [])
        self.assertEqual(len(asked), len(set(asked)))

    def test_a_row_that_failed_says_so_and_is_tried_again(self):
        server = Server(order("recent"), recent={"status": "error"})
        page = opened(server)
        self.shows(page, [("recent", ["Try again"])])
        self.assertEqual(page.getProperty("row0.note"), "This row could not load.")
        server.rows["recent"] = ok(card(1, "recent"))
        page.onClick(100)
        self.shows(page, [("recent", ["Film 1"])])
        self.assertEqual(page.getProperty("row0.note"), "")

    def test_later_catalogues_load_when_focus_reaches_empty_or_failed_rows(self):
        ids = [TOP % at for at in range(5)]
        rows = {"catalog": {own: ok(card(at)) for at, own in enumerate(ids)}}
        rows["catalog"][ids[0]] = ok()
        rows["catalog"][ids[1]] = {"status": "error"}
        server = Server(order(*ids), **rows["catalog"])
        page = opened(server)
        self.assertTrue(until(lambda: len(page.shown) == 4))
        self.assertNotIn(ids[2], sum(server.asked, []))
        page.setFocusId(101)
        page.onAction(Action(4))
        self.assertTrue(until(lambda: ids[2] in sum(server.asked, [])))
        self.assertEqual(page.getProperty("state"), "ready")

    def test_a_partial_catalogue_is_asked_three_more_times(self):
        own = TOP % 1
        server = Server(order(own), **{own: ok(card(1), partial=True)})
        page = opened(server)
        self.assertTrue(until(lambda: server.asked.count([own]) == 4))
        self.shows(page, [(own, ["Film 1", "Try again", "Show all"])])
        self.assertEqual(page.getProperty("row0.note"), "Some titles could not be checked.")
        self.assertFalse(until(lambda: server.asked.count([own]) > 4, 0.1))

    def test_a_refresh_that_fails_keeps_the_cards_and_tries_again(self):
        server = Server(order("recent"), recent=ok(card(1, "recent")))
        page = opened(server)
        self.shows(page, [("recent", ["Film 1"])])
        server.broken = ApiError(502, "x", "Down")
        page.onInit()
        self.assertTrue(until(lambda: len(server.asked) == 6), server.asked)
        self.assertEqual(cards(page), [("recent", ["Film 1"])])

    def test_the_first_film_ever_started_brings_its_row(self):
        server = Server(order("resume", "recent"), resume=ok(), recent=ok(card(2, "recent")))
        page = opened(server)
        self.shows(page, [("recent", ["Film 2"])])
        server.rows["resume"] = ok(card(1, "resume-catalogue"))
        page.onInit()
        self.shows(page, [("resume", ["Film 1", "Show all"]), ("recent", ["Film 2"])])
        self.assertEqual(page.getFocusId(), 101)

    def test_returning_reconciles_pinned_and_unpinned_list_rows(self):
        server = Server(order("recent", "list:old"),
                        recent=ok(card(1, "recent")), **{"list:old": ok(card(2)), "list:new": ok(card(3))})
        page = opened(server)
        self.shows(page, [("recent", ["Film 1"]), ("list:old", ["Film 2"])])
        server.order[:] = order("recent", "list:new")
        page.onInit()
        self.shows(page, [("recent", ["Film 1"]), ("list:new", ["Film 3"])])
        self.assertEqual([slot.id for slot in page.slots], ["recent", "list:new"])

    def test_the_chosen_card_stays_and_another_row_arranged_anew_goes_to_its_start(self):
        server = Server(order("favorites", "recent"), favorites=ok(card(1), card(2)), recent=ok(card(5), card(6)))
        page = opened(server)
        self.shows(page, [("favorites", ["Film 1", "Film 2", "Show all"]), ("recent", ["Film 5", "Film 6"])])
        page.getControl(100).selectItem(1)
        page.getControl(101).selectItem(1)
        server.rows.update(favorites=ok(card(3), card(1), card(2)), recent=ok(card(7), card(5), card(6)))
        page.onInit()
        self.shows(page, [("favorites", ["Film 3", "Film 1", "Film 2", "Show all"]), ("recent", ["Film 7", "Film 5", "Film 6"])])
        self.assertTrue(until(lambda: (page.getControl(100).at, page.getControl(101).at) == (2, 0)))

    def test_nothing_at_all_and_a_page_that_did_not_load(self):
        page = opened(Server(order("resume"), resume=ok()))
        self.assertTrue(until(lambda: page.getProperty("state") == "empty"))
        self.assertEqual((page.getProperty("empty"), page.getFocusId()), ("Download something or start watching, and it will show up here.", 45))
        page = opened(Server(order("resume"), resume=ok()), me={"child": True})
        self.assertTrue(until(lambda: page.getProperty("empty") == "Whatever you watch shows up here."))
        for status, words in ((502, "Home could not be loaded."), (403, "Home is not available for this account on this server.")):
            page = opened(ApiError(status, "x", "y"))
            self.assertTrue(until(lambda: page.getProperty("state") == "failed"))
            self.assertEqual(page.getProperty("problem"), words)

    def test_the_panel_describes_the_chosen_card(self):
        about = {"releaseInfo": "2010", "genres": ["Drama"], "runtime": "14 min", "imdbRating": "7.5", "description": "A girl and a dragon."}
        page = opened(Server(order("resume"), resume=ok(card(1, "resume-catalogue", progress={"position": 30, "duration": 60}))), meta=about)
        self.assertTrue(until(lambda: page.getProperty("hero.text")))
        self.assertEqual([page.getProperty("hero." + name) for name in ("row", "name", "line", "text", "bar", "watched")],
                         ["CONTINUE WATCHING", "Film 1", "2010 · Drama · 14 min · ★ 7.5", "A girl and a dragon.", "bar10.png", "50 % watched"])

    def test_a_late_description_never_lands_on_another_card(self):
        gate, late = threading.Event(), threading.Event()

        def meta(kind, own):
            if own == "tt1":
                late.set()
                gate.wait(3)
            return {"description": "about " + own}

        page = opened(Server(order("recent"), recent=ok(card(1), card(2))), meta=meta)
        self.assertTrue(late.wait(3))
        page.getControl(100).selectItem(1)
        page.onAction(Action(2))
        gate.set()
        self.assertTrue(until(lambda: page.getProperty("hero.text") == "about tt2"), page.properties)

    def test_back_goes_to_the_rail_and_a_second_press_there_leaves(self):
        page = opened(Server(order("recent"), recent=ok(card(1))))
        self.shows(page, [("recent", ["Film 1"])])
        page.onAction(Action(92))
        self.assertEqual((page.getFocusId(), page.session.left), (45, None))
        page.onAction(Action(92))
        self.assertEqual((fake_kodi.Dialog.said, page.session.left), (["Press Back again to leave"], None))
        page.onAction(Action(92))
        self.assertEqual(page.session.left, "close")

    def test_ok_opens_the_title_and_plays_only_when_the_account_wants_it(self):
        resume = ok(card(1, "resume-catalogue"), card(2, "resume-catalogue", pending=True))
        for plays in (False, True):
            page = opened(Server(order("resume"), resume=resume), resume_plays=plays)
            self.shows(page, [("resume", ["Film 1", "Film 2", "Show all"])])
            self.assertTrue(until(lambda: page.plays == plays))
            shown = []
            page.session.show = lambda window, xml, **about: shown.append((window.__name__, about["autoplay"]))
            for at in (0, 1):
                page.getControl(100).selectItem(at)
                page.onClick(100)
            self.assertEqual(shown, [("TitlePage", plays), ("TitlePage", False)])

    def test_the_last_card_of_a_catalogue_shows_all_of_it(self):
        own = "catalog:https%3A%2F%2Fa:movie:top"
        page = opened(Server(order(own, "recent"), **{own: ok(card(1)), "recent": ok(card(2, "recent"), hasMore=True)}))
        self.shows(page, [(own, ["Film 1", "Show all"]), ("recent", ["Film 2", "Show all"])])
        shown = []
        page.session.show = lambda window, xml, **about: shown.append((window.__name__, about))
        for at in (0, 1):
            page.getControl(100 + at).selectItem(1)
            page.onClick(100 + at)
        self.assertEqual(shown, [("CataloguePage", {"catalogue": ("https://a", "movie", "top")}), ("LibrariesPage", {})])
        page = opened(Server(order("resume", "favorites"), resume=ok(card(1, "resume-catalogue")), favorites=ok(card(2, "favorite-catalogue"))))
        self.shows(page, [("resume", ["Film 1", "Show all"]), ("favorites", ["Film 2", "Show all"])])
        del shown[:]
        page.session.show = lambda window, xml, **about: shown.append((window.__name__, about))
        for at in (0, 1):
            page.getControl(100 + at).selectItem(1)
            page.onClick(100 + at)
        self.assertEqual(shown, [("ResumePage", {}), ("FavouritesPage", {})])

    def test_a_child_only_sees_show_all_for_sections_and_catalogues_they_may_open(self):
        catalog = TOP % 1
        rows = [("catalog", catalog), ("resume", "resume"), ("favorites", "favorites"), ("recent", "recent")]

        def server_for():
            return Server(order(*(own for _, own in rows)),
                          **{own: ok(card(at + 1), hasMore=True) for at, (_, own) in enumerate(rows)})

        page = opened(server_for(), me={"child": True, "catalogue": False})
        self.shows(page, [
            (catalog, ["Film 1"]),
            ("resume", ["Film 2"]),
            ("favorites", ["Film 3"]),
            ("recent", ["Film 4", "Show all"]),
        ])

        page = opened(server_for(), me={"child": True, "catalogue": True})
        self.shows(page, [
            (catalog, ["Film 1", "Show all"]),
            ("resume", ["Film 2"]),
            ("favorites", ["Film 3"]),
            ("recent", ["Film 4", "Show all"]),
        ])

    def test_every_section_of_the_rail_opens_in_a_window_of_its_own_kind(self):
        with tempfile.TemporaryDirectory() as folder:
            build.build(Path(folder))
            windows = Path(folder) / build.ADDON / "resources/skins/Default/1080i"
            for own in sections.RAIL:
                if own in (sections.HOME, sections.MORE):
                    continue
                page = sections.page_of(own)
                self.assertTrue((windows / page.SKIN).exists(), page)
            self.assertEqual(sections.page_of(sections.DOWNLOADS).SKIN, "stremio-downloads.xml")

    def test_the_rail_leads_from_page_to_page_and_a_child_sees_less_of_it(self):
        page = opened(Server(order("recent"), recent=ok(card(1, "recent"))), me={"child": True, "catalogue": False})
        self.shows(page, [("recent", ["Film 1"])])
        self.assertTrue(until(lambda: page.getProperty("child") == "1"))
        self.assertEqual((page.getProperty("nocatalogue"), page.getProperty("here")), ("1", "45"))
        shown, ways = [], [sections.LISTS, sections.HOME]
        page.session.show = lambda window, xml, **about: shown.append((window.__name__, about)) or ways.pop(0)
        page.setFocusId(sections.RESUME)
        page.onClick(sections.RESUME)
        self.assertEqual(shown, [("ResumePage", {}), ("ListsPage", {})])
        self.assertEqual(page.getFocusId(), 50)

    def test_home_keeps_forty_rows_and_logs_rows_it_leaves_out(self):
        ids = ["list:%d" % at for at in range(41)]
        with mock.patch.object(page_code, "log", create=True) as log:
            page = opened(Server(order(*ids), **{own: ok(card(1)) for own in ids}))
            self.assertTrue(until(lambda: len(page.shown) == 40))
            self.assertTrue(log.called)
            self.assertTrue(any("41" in str(call) and "40" in str(call) for call in log.call_args_list))

    def test_the_generated_home_window_has_forty_row_controls(self):
        with tempfile.TemporaryDirectory() as folder:
            build.build(Path(folder))
            path = Path(folder) / build.ADDON / "resources/skins/Default/1080i/stremio-home.xml"
            import xml.etree.ElementTree as ElementTree
            controls = {one.get("id"): one for one in ElementTree.parse(str(path)).iter("control")}
        for index in range(40):
            self.assertIn(str(100 + index), controls)
        self.assertNotIn("140", controls)

    def test_the_generated_home_window_has_unique_control_ids(self):
        with tempfile.TemporaryDirectory() as folder:
            build.build(Path(folder))
            path = Path(folder) / build.ADDON / "resources/skins/Default/1080i/stremio-home.xml"
            import xml.etree.ElementTree as ElementTree
            ids = [one.get("id") for one in ElementTree.parse(str(path)).iter("control") if one.get("id")]
        self.assertEqual(len(ids), len(set(ids)), ids)


if __name__ == "__main__":
    unittest.main()
