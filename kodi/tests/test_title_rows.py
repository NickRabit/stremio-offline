"""The grid behind a title row's Show all card."""

import unittest

from . import fake_kodi
from .test_pages import Client, Session, until

fake_kodi.install()

from lib.api import ApiError, Client as RealClient  # noqa: E402
from lib.title_row import TitleRowPage  # noqa: E402

MORE = {"addon": "a", "type": "movie", "catalog": "studio-acme", "extra": {"studio": "Acme"}}
MOVE = type("Action", (), {"getId": lambda self: 4})()


def film(number, **more):
    return {"type": "movie", "id": "tt%d" % number, "name": "Film %d" % number, **more}


def opened(answer, **more):
    page = TitleRowPage(session=Session(Client(catalogue=answer)), row={
        "id": "studio", "kind": "studio", "name": "Acme", "more": MORE,
    }, exclude=("movie", "tt1"), **more)
    page.onInit()
    return page


class TitleRowTest(unittest.TestCase):
    def test_the_whole_row_pages_before_focus_reaches_the_end(self):
        def answer(addon, kind, catalog, skip, extra=None):
            if skip == 0:
                return [{"type": "movie", "id": "tt1", "name": "Current"}] + [
                    film(number) for number in range(1, 30)]
            return [film(number) for number in range(30, 34)]

        page = opened(answer)
        self.assertTrue(until(lambda: len(page.cards) == 28 and not page._busy), page.cards)
        self.assertEqual(page.getProperty("heading"), "Studio: Acme")
        self.assertEqual(page.cards[0]["name"], "Film 2")
        page.getControl(100).at = 27
        page.onAction(MOVE)
        self.assertTrue(until(lambda: len(page.cards) == 32 and not page._busy), page.cards)
        page.getControl(100).at = 31
        page.onAction(MOVE)
        self.assertTrue(until(lambda: page.done and not page._busy), page.cards)

    def test_a_failed_first_page_and_failed_next_page_can_both_be_tried_again(self):
        first = [True]
        failed = [False]

        def answer(addon, kind, catalog, skip, extra=None):
            if skip == 0 and first[0]:
                first[0] = False
                return [film(number) for number in range(1, 25)]
            if skip == 24 and not failed[0]:
                failed[0] = True
                raise ApiError(502, "x", "Down")
            return [film(number) for number in range(25, 27)]

        page = opened(answer)
        self.assertTrue(until(lambda: len(page.cards) == 23 and not page._busy))
        page.getControl(100).at = 22
        page.onAction(MOVE)
        self.assertTrue(until(lambda: page.cards[-1].get("_retry") and not page._busy), page.cards)
        self.assertEqual(page.getProperty("note"), "These titles could not be loaded.")
        retry = page.getControl(100).items[-1]
        self.assertEqual(retry.label, "Try again")
        page.getControl(100).at = len(page.cards) - 1
        page.onClick(100)
        self.assertTrue(until(lambda: len(page.cards) == 25 and not page._busy), page.cards)
        self.assertEqual(page.getProperty("note"), "")

        broken = opened(ApiError(502, "x", "Down"))
        self.assertTrue(until(lambda: broken.getProperty("state") == "failed" and broken.getFocusId() == 9))
        broken.client.answers["catalogue"] = [film(2)]
        broken.onClick(9)
        self.assertTrue(until(lambda: len(broken.cards) == 1 and broken.getProperty("state") == "ready"))

    def test_a_page_shape_and_extra_query_match_the_tv_row(self):
        def answer(addon, kind, catalog, skip, extra=None):
            return [film(2, poster="/one", posterShape="landscape"),
                    film(3, poster="/two", posterShape="landscape")]

        page = opened(answer)
        self.assertTrue(until(lambda: len(page.cards) == 2 and not page._busy))
        self.assertEqual((page.WIDE, page.getProperty("shape"), page.cards[0]["wide"]),
                         (True, "wide", "/one"))

        real, asked = RealClient("http://example.test"), []
        real.json = lambda path, body=None, method=None, timeout=None: asked.append(path) or []
        real.catalogue("a", "movie", "studio", 20, extra={"studio": "Acme & Co"})
        self.assertEqual(asked, ["/api/catalog?addon=a&type=movie&id=studio&skip=20&extra.studio=Acme+%26+Co"])

    def test_a_lost_sign_in_leaves_from_the_row_grid(self):
        page = opened(ApiError(401, "err.notSignedIn", "Out"))
        self.assertTrue(until(lambda: page.session.left == "auth"))


if __name__ == "__main__":
    unittest.main()
