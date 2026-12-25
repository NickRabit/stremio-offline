"""Continue watching, Favourites and Lists, and the rail they share."""

import unittest

from tests import fake_kodi

fake_kodi.install()

from lib import sections  # noqa: E402
from lib.api import ApiError  # noqa: E402
from lib.downloads import DownloadsPage  # noqa: E402
from lib.feeds import FavouritesPage, ListPage, ListsPage, ResumePage  # noqa: E402
from tests.test_pages import Client, Session, until  # noqa: E402


class Action:
    def __init__(self, own):
        self.own = own

    def getId(self):
        return self.own


def film(number, **more):
    return dict({"kind": "resume-catalogue", "key": "movie:tt%d" % number, "type": "movie", "id": "tt%d" % number, "name": "Film %d" % number,
                 "progress": {"position": 60, "duration": 600}}, **more)


def paged(items):
    return lambda which, skip=0: {"items": items[skip:skip + 60], "total": len(items)}


def opened(kind, answers, **about):
    page = kind(session=Session(Client(**dict({"resume_plays": True}, **answers))), **about)
    page.onInit()
    until(lambda: page.getProperty("state") in ("ready", "failed") and not page._busy)
    return page


def names(page):
    return [card["name"] for card in page.cards]


class ResumeTest(unittest.TestCase):
    def test_pages_come_at_the_end_and_a_card_plays_as_on_home(self):
        page = opened(ResumePage, {"resume": paged([film(n, pending=n == 1) for n in range(130)])})
        self.assertEqual((len(page.cards), page.getFocusId(), page.getProperty("wide"), page.getProperty("here")), (60, 100, "1", "46"))
        page.getControl(100).at = 47
        page.onAction(Action(4))
        self.assertFalse(page._busy)
        page.getControl(100).at = 48
        page.onAction(Action(4))
        self.assertTrue(until(lambda: len(page.cards) == 120 and not page._busy))
        shown = []
        page.session.show = lambda window, xml, **about: shown.append((window.__name__, about["card"]["name"], about["autoplay"]))
        for at in (0, 1):
            page.getControl(100).at = at
            page.onClick(100)
        self.assertEqual(shown, [("TitlePage", "Film 0", True), ("TitlePage", "Film 1", False)])

    def test_a_filter_asks_again_and_an_empty_one_says_so(self):
        page = opened(ResumePage, {"resume": lambda which, skip=0: {"items": [film(1)] if which == "all" else [], "total": 1 if which == "all" else 0}})
        self.assertEqual((names(page), page.getProperty("picked")), (["Film 1"], "0"))
        page.onClick(33)
        self.assertTrue(until(lambda: page.getProperty("note")))
        self.assertEqual(page.getProperty("note"), "No part-watched series[CR]Episodes you leave half watched appear here.")
        self.assertEqual((page.getProperty("picked"), page.getFocusId(), names(page)), ("2", 33, []))

    def test_coming_back_reads_all_that_was_shown_and_keeps_the_place(self):
        items = [film(n) for n in range(100)]
        page = opened(ResumePage, {"resume": lambda which, skip=0: paged(items)(which, skip)})
        page.getControl(100).at = 59
        page.onAction(Action(4))
        self.assertTrue(until(lambda: len(page.cards) == 100 and not page._busy))
        page.getControl(100).at = 70
        items.insert(0, items.pop(70))
        items.pop(5)
        page.onInit()
        self.assertTrue(until(lambda: len(page.cards) == 99 and not page._busy))
        self.assertEqual((page.cards[0]["name"], page.getControl(100).at), ("Film 70", 0))
        page.client.answers["resume"] = ApiError(502, "x", "Down")
        page.onInit()
        self.assertTrue(until(lambda: not page._busy))
        self.assertEqual((len(page.cards), page.getProperty("state")), (99, "ready"))

    def test_a_page_that_failed_can_be_tried_again(self):
        page = opened(ResumePage, {"resume": ApiError(502, "x", "Down")})
        self.assertEqual((page.getProperty("state"), page.getFocusId()), ("failed", 9))
        page.client.answers["resume"] = paged([film(1)])
        page.onClick(9)
        self.assertTrue(until(lambda: names(page) == ["Film 1"]))


class FavouritesTest(unittest.TestCase):
    def test_every_kind_of_star_leads_where_it_does_on_the_tv(self):
        items = [
            {"kind": "library", "path": "a/Film.mkv", "itemKind": "file", "label": "Ours", "title": {"type": "movie", "id": "tt1"}},
            {"kind": "library", "path": "a/Loose.mkv", "itemKind": "file", "label": "Loose"},
            {"kind": "library", "path": "a/Show", "itemKind": "folder", "label": "Folder"},
            {"kind": "catalog", "type": "series", "id": "tt2", "name": "Show"},
            {"kind": "remote", "libraryId": "l", "itemId": "i", "itemType": "movie", "title": "Theirs", "poster": "/p"},
            {"kind": "new"},
        ]
        page = opened(FavouritesPage, {"favourites": lambda which, skip=0: {"items": items, "total": 6, "partial": True}})
        self.assertEqual(names(page), ["Ours", "Loose", "Folder", "Show", "Theirs"])
        self.assertEqual([card["open"] for card in page.cards], [{"type": "movie", "id": "tt1"}, None, None, {"type": "series", "id": "tt2"}, None])
        self.assertEqual([card["page"] for card in page.cards], [None, ("file", "a/Loose.mkv"), ("local", "a/Show"), None, ("remote", "l", "i")])
        self.assertEqual(page.getProperty("note"), "Some items could not be loaded.")


class ListsTest(unittest.TestCase):
    LISTS = [{"id": "s", "name": "Theirs", "own": False, "count": 2, "owner": {"name": "Eva"}}, {"id": "m", "name": "Mine", "own": True, "count": 5, "pinned": True, "posters": ["/p"]}]

    def test_own_lists_come_first_and_one_opens(self):
        page = opened(ListsPage, {"lists": {"lists": self.LISTS}})
        self.assertEqual([(card["name"], card["under"]) for card in page.cards], [("Mine", "5 titles · On Home"), ("Theirs", "2 titles · From Eva")])
        shown = []
        page.session.show = lambda window, xml, **about: shown.append((window.__name__, about["card"]["page"]))
        page.onClick(100)
        self.assertEqual(shown, [("ListPage", ("list", "m"))])
        self.assertEqual(opened(ListsPage, {"lists": {"lists": [], "available": False}}).getProperty("note"), "Lists cannot be stored on this server right now.")

    def test_the_rail_of_a_page_inside_closes_the_one_under_it_as_well(self):
        page = opened(ListsPage, {"lists": {"lists": self.LISTS}})
        closed = []
        page.close = lambda: closed.append(True)
        page.session.show = lambda window, xml, **about: sections.HOME
        page.onClick(100)
        self.assertEqual((page.going, closed), (sections.HOME, [True]))

    def test_a_list_shows_its_titles_and_goes_to_home(self):
        card = {"name": "Mine", "page": ("list", "m"), "pinned": False}
        answer = {"list": {"id": "m", "name": "Mine", "pinned": False}, "items": [{"type": "movie", "id": "tt1", "name": "One", "year": "2020"}], "total": 1}
        page = opened(ListPage, {"list_titles": answer, "pin_list": {}}, card=card)
        self.assertEqual((names(page), page.cards[0]["open"], page.getProperty("first")), (["One"], {"type": "movie", "id": "tt1"}, "Pin to Home"))
        page.onClick(21)
        self.assertEqual(page.getProperty("first"), "Unpin from Home")
        self.assertTrue(until(lambda: ("pin_list", "m", True) in page.client.asked and not page.pinning))
        page.client.answers["pin_list"] = ApiError(502, "x", "Down")
        page.onClick(21)
        self.assertTrue(until(lambda: not page.pinning))
        self.assertEqual(page.getProperty("first"), "Unpin from Home")

    def test_back_goes_to_the_rail_first_and_out_of_an_inner_page(self):
        page = opened(ListsPage, {"lists": {"lists": self.LISTS}})
        page.onAction(Action(92))
        self.assertEqual((page.getFocusId(), page.session.left), (sections.LISTS, None))
        page.onAction(Action(92))
        page.onAction(Action(92))
        self.assertEqual(page.session.left, "close")
        inner = opened(ListPage, {"list_titles": {"items": [], "total": 0}}, card={"name": "Mine", "page": ("list", "m"), "pinned": False})
        inner.onAction(Action(92))
        self.assertTrue(inner.gone)


class DownloadsTest(unittest.TestCase):
    def test_running_and_failed_rows_are_listed_and_completed_ones_are_left_to_the_library(self):
        jobs = [
            {"id": "done", "title": "Done", "status": "completed", "order": 0},
            {"id": "late", "title": "Failed", "status": "failed", "order": 3, "libraryId": "films"},
            {"id": "run", "title": "Running", "status": "downloading", "order": 2, "received": 40,
             "total": 100, "libraryId": "films", "media": {"poster": "/p"}},
        ]
        page = DownloadsPage(session=Session(Client(downloads={"jobs": jobs}, libraries=[{"id": "films", "name": "Films"}])))
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
        page.close()
        control = page.getControl(100)
        self.assertEqual([item.label for item in control.items], ["Running", "Failed"])
        self.assertEqual(control.items[0].properties["percent"], "40 %")
        self.assertIn("40 %", control.items[0].label2)
        self.assertIn("Films", control.items[0].label2)
        self.assertEqual(page.getProperty("here"), "49")
        self.assertTrue(page.getProperty("footer"))

    def test_an_empty_queue_says_so_and_keeps_the_rail_focused(self):
        page = DownloadsPage(session=Session(Client(downloads={"jobs": [{"id": "done", "status": "completed"}]}, libraries=[])))
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "empty"))
        page.close()
        self.assertEqual(page.getProperty("here"), "49")
        self.assertEqual(page.getControl(100).items, [])


if __name__ == "__main__":
    unittest.main()
