"""Choosing a source on a title page only switches to it, as on the web and the TV."""

import threading
import time
import unittest

from . import fake_kodi
from .test_pages import FILM, SHOW, SOURCE, title, until
from .test_saving_pages import LIBS, RULES, SETTINGS

from lib import title_extras  # noqa: E402
from skin import title as title_skin  # noqa: E402

BEST = {**SOURCE, "sourceId": "best", "stableKey": "best", "kind": "remote", "addonName": "Alpha",
        "rules": {"r": {"status": "meets", "rank": [0]}}, "behaviorHints": {"videoSize": 1_000_000_000}}
OTHER = {**BEST, "sourceId": "other", "stableKey": "other", "addonName": "Beta",
         "rules": {"r": {"status": "meets", "rank": [1]}}, "behaviorHints": {"videoSize": 4_000_000_000}}


class SourceChoiceTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()

    def settled(self, card, **answers):
        page = title(card, **{"sources": [BEST, OTHER], **answers})
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.getProperty("willPlay")), page.properties)
        return page

    def choose(self, page, own):
        self.open(page)
        page.getControl(80).at = [one["id"] for one in page.sources].index(own)
        page.onClick(80)

    def open(self, page):
        page.onClick(23)
        self.assertTrue(until(lambda: page.getFocusId() == 80 and len(page.sources) == 2 and not page.getProperty("panelMore")))

    def marks(self, page):
        rows = [page.getControl(80).getListItem(at).properties for at in range(2)]
        return {one["id"]: (row.get("mark", ""), row.get("chosen", "")) for one, row in zip(page.sources, rows)}

    def test_choosing_a_source_only_switches_to_it(self):
        page = self.settled(FILM)
        self.assertIn("Alpha", page.getProperty("willPlay"))
        self.choose(page, "other")
        self.assertEqual((page.session.played, page.getProperty("panel"), page.getFocusId()), ([], "", 21))
        self.assertIn("Beta", page.getProperty("willPlay"))
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][1]["id"], "other")

    def test_the_chosen_source_outranks_the_one_played_last_and_starts_over_too(self):
        page = self.settled(FILM, progress={"position": 600, "duration": 6000, "stableKey": "best"})
        self.choose(page, "other")
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        self.assertEqual([(one[1]["id"], one[2]) for one in page.session.played], [("other", 600), ("other", 0)])

    def test_the_panel_marks_the_chosen_source_and_opens_on_it(self):
        page = self.settled(FILM)
        self.open(page)
        self.assertEqual(self.marks(page), {"best": ("Default", ""), "other": ("", "")})
        page._close_panel()
        self.choose(page, "other")
        self.open(page)
        self.assertEqual(self.marks(page), {"best": ("Default", ""), "other": ("", "1")})
        self.assertEqual(page.sources[page.getControl(80).getSelectedPosition()]["id"], "other")

    def test_the_chosen_source_is_the_one_saved(self):
        page = self.settled(FILM, me={"child": False}, source_profiles=RULES, settings=SETTINGS, libraries=LIBS,
                            addons=[], stream_sources=[], download={"id": "job"})
        self.choose(page, "other")
        self.assertTrue(until(lambda: page.getProperty("library")))
        page.onClick(26)
        self.assertTrue(until(lambda: page.getControl(90).items and page.getControl(90).items[0].label == "Selected source"))
        self.assertIn("4.0 GB", page.getControl(90).items[0].label2)
        self.assertEqual(page.getControl(90).getSelectedPosition(), 0)
        page.onClick(90)
        self.assertTrue(until(lambda: any(call[0] == "download" for call in page.client.asked)))
        self.assertEqual(next(call[1] for call in page.client.asked if call[0] == "download")["sourceId"], "other")

    def test_another_episode_starts_from_the_default_again(self):
        page = self.settled(SHOW)
        self.choose(page, "other")
        for at in (1, 0):
            page.getControl(71).at = at
            page.onClick(71)
        self.assertTrue(until(lambda: "Alpha" in page.getProperty("willPlay")))
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][1]["id"], "best")

    def test_a_chosen_source_is_known_again_after_a_new_search(self):
        answers = [[BEST, OTHER], [{**BEST, "sourceId": "best2"}, {**OTHER, "sourceId": "other2"}]]
        page = self.settled(FILM, sources=lambda *own: answers.pop(0))
        self.choose(page, "other")
        page._searches.clear()
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][1]["id"], "other2")

    def test_a_chosen_source_that_is_gone_is_not_replaced_silently(self):
        answers = [[BEST, OTHER], [BEST]]
        page = self.settled(FILM, sources=lambda *own: answers.pop(0))
        self.choose(page, "other")
        page._searches.clear()
        page.onClick(21)
        self.assertTrue(until(lambda: page.getFocusId() == 80))
        self.assertEqual(page.session.played, [])
        page.onClick(80)
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][1]["id"], "best")

    def test_a_chosen_source_that_is_gone_is_not_saved_as_another_one(self):
        answers = [[BEST, OTHER], [BEST]]
        page = self.settled(FILM, sources=lambda *own: answers.pop(0), me={"child": False}, source_profiles=RULES,
                            settings=SETTINGS, libraries=LIBS, addons=[], stream_sources=[])
        self.choose(page, "other")
        page._searches.clear()
        page._look(page._target())
        self.assertTrue(until(lambda: page.getProperty("willPlay") == "" and page.getProperty("count") == "Sources · 1"), page.properties)
        page.onClick(26)
        self.assertTrue(until(lambda: page.getControl(90).items and page._saving_state["selected"] is None))
        self.assertTrue(until(lambda: "Selected source" not in [one.label for one in page.getControl(90).items]))

    def test_a_late_count_of_the_episode_before_changes_nothing(self):
        gate, asked, held = threading.Event(), [], threading.Event()

        def order():
            asked.append(1)
            if len(asked) == 1:
                held.set()
                gate.wait(3)
            return "r"
        page = title(SHOW, sources=[BEST, OTHER], source_order=lambda: "r")
        self.assertTrue(until(lambda: page.getProperty("willPlay")))
        page.client.answers["source_order"] = order
        page._searches.clear()
        target = page._target()
        page._look(target)
        self.assertTrue(held.wait(3))
        page.getControl(71).at = 1
        page.onClick(71)
        self.assertTrue(until(lambda: page.getProperty("willPlay") and page._copy_choice[0].endswith(":1:2")))
        gate.set()
        time.sleep(0.15)
        self.assertTrue(page.getProperty("willPlay"))
        self.assertTrue(page._copy_choice[0].endswith(":1:2"))


class ScoreBadgeTest(unittest.TestCase):
    def test_every_score_goes_to_the_badge_of_its_site(self):
        made = title_extras.pills({"ageRating": "12+", "ratings": {
            "imdb": "8.4", "tmdb": 7.96, "tmdbVotes": 1234, "rottenTomatoes": 59, "metacritic": 61, "letterboxd": 4.1}}, comma=True)
        self.assertEqual(made, {"age": "12+", "imdb": "8,4", "tmdb": "8,0 · 1\u00a0234", "rotten": "5,9", "mc-good": "6,1", "letterboxd": "8,2"})
        self.assertEqual(list(title_extras.pills({"ratings": {"rottenTomatoes": 60, "metacritic": 40}})), ["fresh", "mc-mixed"])
        self.assertEqual(list(title_extras.pills({"ratings": {"metacritic": 39}}, "7")), ["imdb", "mc-bad"])

    def test_the_window_draws_every_badge(self):
        drawn = title_skin.xml()
        for badge in title_extras.BADGES:
            self.assertIn("Window.Property(score.%s)]" % badge, drawn)

    def test_the_page_shows_the_scores_it_has(self):
        page = title(FILM, meta={"name": "Name", "imdbRating": "8.4"}, extras={"ratings": {"tmdb": 7.9}})
        self.assertTrue(until(lambda: page.getProperty("score.tmdb")), page.properties)
        self.assertEqual((page.getProperty("scores"), page.getProperty("score.imdb"), page.getProperty("score.fresh")), ("1", "8.4", ""))
