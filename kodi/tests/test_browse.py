"""Catalogues, search snapshots and the shared grid, without Kodi."""

import re
import tempfile
import unittest
import xml.dom.minidom
from pathlib import Path

import build
from lib.browse_model import (
    apply_snapshot, genre_menu, merge_page, near_end, new_slot, offered, oneshot, opening_genre, poll_step, search_note, title_key,
)


def catalogue(**over):
    raw = {"addonKey": "cine", "addonName": "Cinemeta", "type": "movie", "id": "top", "name": "Top", "extra": []}
    raw.update(over)
    return raw


def title(kind, name, **over):
    raw = {"type": kind, "id": name.lower(), "name": name}
    raw.update(over)
    return raw


class OfferTest(unittest.TestCase):
    def test_movies_and_series_are_offered_and_named(self):
        found = offered([
            catalogue(),
            catalogue(type="series", id="series", name="Shows", addonName="Watch"),
            catalogue(type="channel", id="tv", name="Live"),
            catalogue(type="movie", extra=[{"name": "search", "isRequired": True}]),
            "nope",
            None,
            {"type": "movie"},
        ])
        self.assertEqual([one["label"] for one in found], ["Cinemeta · Top", "Watch · Shows", " · "])
        self.assertEqual(found[0]["genre"], None)
        self.assertFalse(found[0]["pages"])

    def test_a_required_genre_opens_on_its_first_option(self):
        found = offered([catalogue(extra=[{"name": "genre", "isRequired": True, "options": ["Drama", "", 3, "Comedy"]}])])
        self.assertEqual(found[0]["genres"], ["Drama", "Comedy"])
        self.assertEqual(found[0]["genre"], "Drama")
        self.assertTrue(found[0]["genreRequired"])
        self.assertEqual(genre_menu(found[0]), ["Drama", "Comedy"])
        self.assertEqual(opening_genre(found[0], False, None), "Drama")
        self.assertIsNone(opening_genre(found[0], True, None))

    def test_an_optional_genre_starts_on_all_and_skip_marks_pages(self):
        found = offered([catalogue(extra=[
            {"name": "genre", "isRequired": False, "options": ["Action"]},
            {"name": "skip"},
            {"name": "search", "isRequired": False},
        ])])
        self.assertEqual(found[0]["genre"], None)
        self.assertTrue(found[0]["pages"])
        self.assertEqual(genre_menu(found[0]), [None, "Action"])
        self.assertIsNone(opening_genre(found[0], False, None))
        self.assertEqual(opening_genre(found[0], False, "Action"), "Action")
        self.assertEqual(opening_genre(found[0], True, "Action"), "Action")

    def test_a_required_skip_or_a_required_genre_with_no_options_is_odd_data(self):
        found = offered([
            catalogue(id="paged", extra=[{"name": "skip", "isRequired": True}]),
            catalogue(id="bare", extra=[{"name": "genre", "isRequired": True, "options": []}]),
            catalogue(id="broken", extra="genre"),
            catalogue(id="nameless", extra=[{"isRequired": True}]),
            catalogue(name="", id="id-only"),
            catalogue(addonName=None, name=None, id="plain"),
        ])
        self.assertEqual([one["id"] for one in found], ["bare", "broken", "id-only", "plain"])
        self.assertIsNone(found[0]["genre"])
        self.assertEqual(genre_menu(found[0]), [])
        self.assertEqual(found[2]["label"], "Cinemeta · id-only")
        self.assertEqual(found[3]["label"], " · plain")

    def test_missing_lists_offer_nothing(self):
        self.assertEqual(offered(None), [])
        self.assertEqual(offered({"catalogs": []}), [])


class PageTest(unittest.TestCase):
    def test_the_last_three_rows_ask_for_the_next_page(self):
        self.assertFalse(near_end(1, 23))
        self.assertTrue(near_end(2, 23))
        self.assertTrue(near_end(0, 8))
        self.assertTrue(near_end(0, 21))
        self.assertFalse(near_end(0, 22))
        self.assertTrue(near_end(1, 13, 4))
        self.assertFalse(near_end(0, 13, 4))
        for odd in ((-1, 10), (0, 0), (True, 8), (0, True), ("4", 20), (None, 8), (1, None)):
            self.assertFalse(near_end(*odd), odd)

    def test_a_page_adds_only_new_titles_and_counts_every_raw_item(self):
        seen = {"movie:old"}
        raws = [
            title("movie", "Old", id="old"),
            title("movie", "New"),
            {"id": "bare", "name": "Bare"},
            {"type": "channel", "id": "live", "name": "Live"},
            title("movie", "New"),
            "nope",
            None,
        ]
        cards, keys, count, finished = merge_page(seen, raws, "movie")
        self.assertEqual(keys, ["movie:new", "movie:bare"])
        self.assertEqual([one["name"] for one in cards], ["New", "Bare"])
        self.assertEqual(count, 7)
        self.assertFalse(finished)
        self.assertEqual(seen, {"movie:old"})

    def test_an_empty_page_or_one_with_no_new_title_is_the_last(self):
        self.assertEqual(merge_page(set(), [], "movie"), ([], [], 0, True))
        self.assertEqual(merge_page(set(), None, "series")[2:], (0, True))
        self.assertEqual(merge_page(set(), {"items": []}, "movie")[2:], (0, True))
        cards, keys, count, finished = merge_page({"series:shown"}, [title("series", "Shown", id="shown")], "series")
        self.assertEqual((cards, keys, count, finished), ([], [], 1, True))

    def test_a_title_needs_a_film_or_a_show(self):
        self.assertEqual(title_key(title("movie", "A", id="a"), None), "movie:a")
        self.assertEqual(title_key({"id": "a", "name": "A"}, "series"), "series:a")
        self.assertIsNone(title_key({"name": "A"}, "movie"))
        self.assertIsNone(title_key({"type": "channel", "id": "a"}, "movie"))
        self.assertIsNone(title_key("a", "movie"))
        self.assertIsNone(title_key(None, "movie"))


class SearchListTest(unittest.TestCase):
    def test_a_list_that_only_grew_is_added(self):
        raws = [title("movie", "A", id="a"), title("movie", "B", id="b")]
        result = apply_snapshot(["movie:a"], "movie:a", raws)
        self.assertEqual(result["mode"], "add")
        self.assertEqual(result["keys"], ["movie:a", "movie:b"])
        self.assertEqual([one["name"] for one in result["cards"]], ["B"])

    def test_the_same_list_is_kept_and_a_reordered_one_is_refilled(self):
        same = apply_snapshot(["movie:a"], "movie:a", [title("movie", "A", id="a")])
        self.assertEqual(same["mode"], "keep")
        self.assertEqual(same["cards"], [])
        moved = apply_snapshot(["movie:a", "movie:b"], "movie:b", [title("movie", "B", id="b"), title("series", "A", id="a")])
        self.assertEqual(moved["mode"], "refill")
        self.assertEqual(moved["keys"], ["movie:b", "series:a"])
        self.assertEqual(moved["select"], 0)
        still = apply_snapshot(["movie:a"], "movie:a", [title("movie", "B", id="b"), title("movie", "A", id="a")])
        self.assertEqual(still["select"], 1)

    def test_a_missing_title_goes_to_the_first_card(self):
        result = apply_snapshot(["movie:a"], "movie:gone", [title("series", "S", id="s")], "movie")
        self.assertEqual(result["mode"], "refill")
        self.assertEqual(result["select"], 0)
        self.assertEqual(result["keys"], ["series:s"])
        empty = apply_snapshot(["movie:a"], "movie:a", None)
        self.assertEqual(empty["mode"], "refill")
        self.assertEqual(empty["cards"], [])
        self.assertEqual(apply_snapshot([], None, "not-a-list")["mode"], "keep")

    def test_duplicates_in_one_snapshot_are_shown_once(self):
        raws = [title("movie", "A", id="a"), title("movie", "A", id="a"), {"type": "movie", "name": "No id"}]
        result = apply_snapshot([], None, raws)
        self.assertEqual(result["keys"], ["movie:a"])
        self.assertEqual(result["mode"], "add")

    def test_the_note_follows_the_snapshot(self):
        self.assertEqual(search_note({"state": "partial", "items": []}, []), 32067)
        self.assertIsNone(search_note({"state": "partial", "items": [1]}, [1]))
        self.assertEqual(search_note({"state": "complete", "items": [], "failed": 2}, []), 32068)
        self.assertEqual(search_note({"state": "complete", "failed": 1}, [1]), 32068)
        self.assertIsNone(search_note({"state": "complete", "failed": 0}, [1]))
        self.assertEqual(search_note(None, []), 32067)
        self.assertIsNone(search_note("odd", [1]))
        self.assertIsNone(search_note({"state": "complete", "failed": "many"}, [1]))
        self.assertEqual(search_note({"failed": 3}, []), 32067)

    def test_two_failed_polls_stop_and_a_quiet_one_is_asked_again(self):
        self.assertEqual(poll_step(0, True, None), ("again", 1))
        self.assertEqual(poll_step(1, True, None), ("stop", 2))
        self.assertEqual(poll_step(4, False, {"changed": False}), ("again", 0))
        self.assertEqual(poll_step(1, False, None), ("again", 0))
        self.assertEqual(poll_step("odd", False, {"changed": True, "snapshot": {}}), ("apply", 0))
        self.assertEqual(poll_step(True, True, None), ("again", 1))

    def test_a_server_without_sessions_answers_once(self):
        self.assertEqual(oneshot({"items": [title("movie", "A")], "failed": 2}),
                         {"state": "complete", "items": [title("movie", "A")], "failed": 2, "hasMore": False, "revision": 0})
        self.assertEqual(oneshot(None)["items"], [])
        self.assertEqual(oneshot({"items": "nope", "failed": -1})["failed"], 0)
        self.assertEqual(oneshot({"failed": True})["items"], [])

    def test_a_slot_is_one_the_server_accepts(self):
        made = [new_slot() for _ in range(8)]
        self.assertTrue(all(re.fullmatch(r"[A-Za-z0-9_-]{16}", slot) for slot in made))
        self.assertGreater(len(set(made)), 1)


class SkinTest(unittest.TestCase):
    def test_the_browse_window_parses_and_points_at_real_controls(self):
        with tempfile.TemporaryDirectory() as folder:
            build.build(Path(folder))
            path = Path(folder) / build.ADDON / "resources/skins/Default/1080i/stremio-browse.xml"
            document = xml.dom.minidom.parse(str(path))
        ids = []
        for control in document.getElementsByTagName("control"):
            if control.hasAttribute("id"):
                ids.append(control.getAttribute("id"))
        self.assertTrue({"100", "20", "21", "22", "31", "32", "33", "9", "40", "41", "42", "43", "44", "45", "46", "47", "48"} <= set(ids))
        self.assertEqual(len(ids), len(set(ids)))
        named = []
        for tag in ("onup", "ondown", "onleft", "onright"):
            for node in document.getElementsByTagName(tag):
                self.assertIsNotNone(node.firstChild)
                named.append(node.firstChild.nodeValue.strip())
        self.assertTrue(named)
        self.assertTrue(set(named) <= set(ids))
        text = document.toxml()
        self.assertIn("<preloaditems>2</preloaditems>", text)
        self.assertNotIn("$LIST", text)
        self.assertIn("Window.Property(heading)", text)
        self.assertIn("Window.Property(first)", text)
        self.assertIn("Window.Property(second)", text)
        self.assertIn("Window.Property(note)", text)
        self.assertIn("!String.IsEmpty(Window.Property(second))", text)
