"""Continue watching, Favourites and Lists, and the rail they share."""

import time
import unittest

from tests import fake_kodi

fake_kodi.install()

from lib import sections  # noqa: E402
from lib.api import ApiError  # noqa: E402
from lib import browse, downloads  # noqa: E402
from lib.downloads import DownloadsPage  # noqa: E402
from lib.feeds import FavouritesPage, ListPage, ListsPage, ResumePage  # noqa: E402
from tests.test_pages import Client, Session, until  # noqa: E402


def result(answer):
    if isinstance(answer, Exception):
        raise answer
    return answer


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
        self.assertEqual((len(page.cards), page.getFocusId(), page.getProperty("shape"), page.getProperty("here")), (60, 100, "wide", "46"))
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

    def test_cards_that_did_not_come_are_told_once_and_asked_for_again(self):
        page, told = opened(ResumePage, {"resume": paged([film(n) for n in range(130)])}), []
        real, browse.say = browse.say, told.append
        try:
            answer, page.client.answers["resume"] = page.client.answers["resume"], ApiError(502, "x", "Down")
            page.getControl(100).at = 59
            for _ in range(2):
                page.onAction(Action(4))
                self.assertTrue(until(lambda: not page._busy))
            self.assertEqual((len(told), len(page.cards)), (1, 60))
            page.client.answers["resume"] = answer
            page.onAction(Action(4))
            self.assertTrue(until(lambda: len(page.cards) == 120))
        finally:
            browse.say = real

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

    def test_own_and_shared_lists_have_their_buttons_and_one_opens(self):
        page = opened(ListsPage, {"lists": {"lists": self.LISTS}})
        rows = lambda: [(card["name"], card["under"]) for card in page.cards]
        self.assertEqual((rows(), page.getProperty("filter1")), ([("Mine", "5 titles · On Home")], "Shared with me"))
        page.onClick(32)
        self.assertTrue(until(lambda: rows() == [("Theirs", "2 titles · From Eva")]))
        page.onClick(31)
        self.assertTrue(until(lambda: len(rows()) == 1 and rows()[0][0] == "Mine" and not page._busy))
        shown = []
        page.session.show = lambda window, xml, **about: shown.append((window.__name__, about["card"]["page"]))
        page.onClick(100)
        self.assertEqual(shown, [("ListPage", ("list", "m"))])
        self.assertEqual(opened(ListsPage, {"lists": {"lists": [], "available": False}}).getProperty("note"), "Lists cannot be stored on this server right now.")

    def test_try_again_leads_to_the_rail_and_back(self):
        from xml.etree import ElementTree
        from skin import browse, downloads, home, search
        for page in (browse, downloads, home, search):
            controls = {one.get("id"): one for one in ElementTree.fromstring(page.xml()).iter("control")}
            self.assertIn("45", [one.text for one in controls["9"].findall("onleft")], page.__name__)
            self.assertEqual(controls["47"].find("onright").text, "9", page.__name__)

    def test_the_account_leads_up_past_sections_a_child_does_not_see(self):
        from xml.etree import ElementTree
        from skin import base
        account = next(one for one in ElementTree.fromstring("<a>%s</a>" % base.rail("")).iter("control") if one.get("id") == "43")
        self.assertEqual([one.text for one in account.findall("onup")][:3], ["49", "48", "47"])
        self.assertTrue(all(one.get("condition") for one in account.findall("onup")[:3]))
        self.assertIsNone(next(one for one in account.findall("onup") if one.text == "45").get("condition"))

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
        self.assertEqual((names(page), page.cards[0]["open"], page.getProperty("lead")), (["One"], {"type": "movie", "id": "tt1"}, "Pin to Home"))
        page.onClick(23)
        self.assertEqual(page.getProperty("lead"), "Unpin from Home")
        self.assertTrue(until(lambda: ("pin_list", "m", True) in page.client.asked and not page.pinning))
        page.client.answers["pin_list"] = ApiError(502, "x", "Down")
        page.onClick(23)
        self.assertTrue(until(lambda: not page.pinning))
        self.assertEqual(page.getProperty("lead"), "Unpin from Home")

    def test_a_revoked_or_missing_list_is_cleared_and_closed_when_coming_back(self):
        for status in (403, 404):
            with self.subTest(status=status):
                card = {"name": "Mine", "page": ("list", "m"), "pinned": False}
                answer = {"list": {"id": "m", "name": "Mine"}, "items": [{"type": "movie", "id": "tt1", "name": "One"}], "total": 1}
                page = opened(ListPage, {"list_titles": answer}, card=card)
                page.client.answers["list_titles"] = ApiError(status, "list.gone", "Gone")
                page.onInit()
                self.assertTrue(until(lambda: page.gone))
                self.assertEqual(page.cards, [])
                self.assertEqual(page.getControl(100).items, [])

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
    JOBS = [
        {"id": "done", "title": "Done", "status": "completed", "order": 0},
        {"id": "late", "title": "Failed", "status": "failed", "order": 1, "errorKey": "err.sourceHttp", "errorVars": {"status": 404}},
        {"id": "run", "title": "Running", "status": "downloading", "order": 2, "received": 400_000_000, "total": 1_000_000_000, "speed": 10_000_000, "libraryId": "films"},
        {"id": "next", "title": "Next", "status": "queued", "order": 3},
    ]

    def page(self, *answers, libraries=[{"id": "films", "name": "Films"}]):
        client = Client(libraries=libraries)
        client.downloads = lambda left=list(answers): result(left.pop(0) if len(left) > 1 else left[0])
        page = DownloadsPage(session=Session(client))
        page._names(0)
        return page

    def setUp(self):
        self.addCleanup(setattr, downloads, "monitor", downloads.monitor)
        downloads.monitor = type("Monitor", (), {"waitForAbort": lambda self, seconds: time.sleep(0.01)})()

    def test_active_and_failed_rows_say_what_the_tv_says(self):
        page = self.page({"jobs": self.JOBS})
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.getFocusId() == 100))
        page.close()
        running, failed = page.getControl(100).items
        self.assertEqual((running.label, running.label2), ("Running", "400 MB of 1.0 GB · Films"))
        self.assertEqual([running.properties[name] for name in ("percent", "numbers", "tone")], ["40 %", "10 MB/s · 1 min left", "downloading"])
        self.assertEqual((failed.label, failed.label2, failed.properties["moving"]), ("Failed", "The source answered with error HTTP 404.", ""))
        self.assertEqual((page.getProperty("running"), page.getProperty("speed")), ("1 running", "↓ 10 MB/s"))

    def test_an_empty_queue_says_so_and_leaves_the_focus_in_the_rail(self):
        page = self.page({"jobs": self.JOBS[:1] + self.JOBS[3:]})
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "empty"))
        page.close()
        self.assertEqual((page.getFocusId(), page.getProperty("queued")), (49, "1 waiting in the queue"))

    def test_a_refresh_never_takes_the_focus_from_the_rail(self):
        page = self.page({"jobs": self.JOBS})
        page.onInit()
        self.assertTrue(until(lambda: page.getFocusId() == 100))
        page.onAction(Action(92))
        self.assertEqual(page.getFocusId(), 49)
        time.sleep(0.2)
        self.assertEqual(page.getFocusId(), 49)
        page.onClick(47)
        self.assertEqual((page.going, page.gone), (47, True))

    def test_the_selection_follows_its_job_and_an_emptied_list_gives_the_focus_back(self):
        moved = [dict(one, order=9 - one["order"]) for one in (self.JOBS[2], {"id": "wait", "title": "Waiting", "status": "waiting", "order": 3})]
        page = self.page({"jobs": [self.JOBS[2], {"id": "wait", "title": "Waiting", "status": "waiting", "order": 3}]})
        page.onInit()
        self.assertTrue(until(lambda: page.getFocusId() == 100))
        page.client.downloads = lambda: {"jobs": moved}
        self.assertTrue(until(lambda: [one.label for one in page.getControl(100).items] == ["Waiting", "Running"]))
        self.assertEqual(page.getControl(100).getSelectedPosition(), 1)
        page.client.downloads = lambda: {"jobs": []}
        self.assertTrue(until(lambda: page.getProperty("state") == "empty" and page.getFocusId() == 49))
        page.close()

    def test_a_failed_load_offers_another_try_and_a_later_silence_is_admitted(self):
        page = self.page(ApiError(500, "x", "No"))
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "failed" and page.getFocusId() == 9))
        page.client.downloads = lambda: {"jobs": self.JOBS}
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.getFocusId() == 100))
        page.client.downloads = lambda: result(ApiError(0, "x", "No"))
        self.assertTrue(until(lambda: page.getProperty("stale")))
        self.assertEqual(len(page.getControl(100).items), 2)
        page.close()


if __name__ == "__main__":
    unittest.main()
