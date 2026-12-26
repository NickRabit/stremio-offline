import tempfile
import unittest
import xml.dom.minidom
from xml.etree import ElementTree
from pathlib import Path

import build
from lib import model, title_model
from skin import base, title


class TitleModelTest(unittest.TestCase):
    def test_seasons_are_ascending_and_specials_come_last(self):
        meta = {"videos": [
            {"season": 2}, {"season": 0}, {"season": 1}, {"season": 2},
            {"season": "1"}, {"season": None}, {"season": True}, "bad",
        ]}
        self.assertEqual(title_model.seasons(meta), [1, 2, 0])
        self.assertEqual(title_model.seasons(None), [])
        self.assertEqual(title_model.seasons({"videos": {}}), [])

    def test_episodes_are_sorted_deduplicated_and_ignore_unusual_numbers(self):
        meta = {"videos": [
            {"season": 1, "episode": 2, "name": "Second", "released": "2020-02-02",
             "overview": "Two", "thumbnail": "two.jpg"},
            {"season": 1, "episode": 1, "title": "First", "released": "2020-01-01",
             "overview": "One", "thumbnail": "one.jpg"},
            {"season": 1, "episode": 1, "name": "Duplicate"},
            {"season": 1, "episode": True, "name": "Boolean"},
            {"season": 1, "episode": "2", "name": "Text number"},
            {"season": 2, "episode": 1, "name": "Elsewhere"},
            "bad",
        ]}
        self.assertEqual(title_model.episodes(meta, 1), [
            {"season": 1, "episode": 1, "name": "First", "released": "2020-01-01",
             "overview": "One", "thumbnail": "one.jpg"},
            {"season": 1, "episode": 2, "name": "Second", "released": "2020-02-02",
             "overview": "Two", "thumbnail": "two.jpg"},
        ])
        self.assertEqual(title_model.episodes(None, 1), [])
        self.assertEqual(title_model.episodes({"videos": [{"season": 1, "episode": 1}]}, True), [])

    def test_episode_ratings_need_a_unique_date_and_drop_a_bad_season(self):
        candidates = [
            {"key": 1, "episode": 1, "released": "2026-01-12"},
            {"key": 2, "episode": 2, "released": "2026-01-19"},
            {"key": 3, "episode": 3, "released": "2026-01-26"},
        ]
        answer = {
            "episodes": [
                {"episode": 1, "airDate": "2026-01-10", "rating": 8.4, "votes": 321},
                {"episode": 2, "airDate": "2026-01-23", "rating": 8.0, "votes": 200},
                {"episode": 3, "airDate": "2026-01-26", "rating": 7.5, "votes": 100},
            ],
            "seasonAirDates": [
                {"episode": 1, "airDate": "2026-01-10"},
                {"episode": 2, "airDate": "2026-01-23"},
                {"episode": 3, "airDate": "2026-01-26"},
            ],
            "episodeNumbers": [1, 2, 3, 4],
        }
        self.assertEqual(title_model.match_season_ratings(candidates, answer), {
            1: {"rating": 8.4, "votes": 321}, 3: {"rating": 7.5, "votes": 100},
        })
        for row in answer["episodes"]:
            row["airDate"] = "2026-01-01"
        self.assertEqual(title_model.match_season_ratings(candidates, answer), {})

    def test_episode_ratings_confirm_an_identical_season_or_an_explicit_tmdb_id(self):
        episodes = [{"key": number, "episode": number, "released": "2026-01-01"} for number in (1, 2)]
        answer = {
            "episodes": [
                {"episode": 1, "airDate": "2026-01-01", "tmdbEpisodeId": 11, "rating": 8.1, "votes": 10},
                {"episode": 2, "airDate": "2026-01-01", "tmdbEpisodeId": 22, "rating": 8.2, "votes": 20},
            ],
            "seasonAirDates": [{"episode": 1, "airDate": "2026-01-01"}, {"episode": 2, "airDate": "2026-01-01"}],
            "episodeNumbers": [1, 2],
        }
        self.assertEqual(set(title_model.match_season_ratings(episodes, answer)), {1, 2})
        answer["episodeNumbers"] = [1, 2, 3]
        self.assertEqual(title_model.match_season_ratings(episodes, answer), {})
        for candidate, tmdb_id in zip(episodes, (11, 22)):
            candidate["tmdbEpisodeId"] = tmdb_id
        self.assertEqual(set(title_model.match_season_ratings(episodes, answer)), {1, 2})

    def test_episode_ratings_drop_an_ambiguous_date_and_hide_a_mostly_wrong_season(self):
        episodes = [{"key": number, "episode": number, "released": "2026-01-01"} for number in (1, 2, 3)]
        answer = {
            "episodes": [{"episode": number, "airDate": "2026-01-01", "tmdbEpisodeId": number,
                          "rating": 8.0, "votes": 10} for number in (1, 2, 3)],
            "seasonAirDates": [{"episode": number, "airDate": "2026-01-01"} for number in (1, 2, 3)],
            "episodeNumbers": [1, 2, 3, 4],
        }
        self.assertEqual(title_model.match_season_ratings(episodes, answer), {})
        for candidate, wrong in zip(episodes, (11, 12, 13)):
            candidate["tmdbEpisodeId"] = wrong
        self.assertEqual(title_model.match_season_ratings(episodes, answer), {})
        for candidate in episodes:
            candidate["tmdbEpisodeId"] = candidate["episode"]
        self.assertEqual(set(title_model.match_season_ratings(episodes, answer)), {1, 2, 3})

    def test_episode_ratings_keep_the_confirmed_part_of_a_shifted_season_and_specials(self):
        dates = ("2026-01-01", "2026-01-08", "2026-01-15", "2026-01-22")
        shifted = dates[:3] + ("2026-01-27",)
        candidates = [{"key": number, "episode": number, "released": date} for number, date in enumerate(dates, 1)]
        answer = {
            "episodes": [{"episode": number, "airDate": date, "rating": 8.0, "votes": 10}
                         for number, date in enumerate(shifted, 1)],
            "seasonAirDates": [{"episode": number, "airDate": date} for number, date in enumerate(shifted, 1)],
            "episodeNumbers": [1, 2, 3, 4],
        }
        self.assertEqual(set(title_model.match_season_ratings(candidates, answer)), {1, 2, 3})
        special = title_model.match_season_ratings(
            [{"key": "special", "episode": 1, "released": "2008-03-10T05:00:00.000Z"}],
            {"episodes": [{"episode": 1, "airDate": "2008-03-10", "rating": 8.7, "votes": 10}],
             "seasonAirDates": [{"episode": 1, "airDate": "2008-03-10"}, {"episode": 2, "airDate": "2008-03-20"}],
             "episodeNumbers": [1, 2]})
        self.assertEqual(special["special"]["rating"], 8.7)

    def test_season_posters_and_row_pages_drop_blank_and_repeated_titles(self):
        self.assertEqual(title_model.season_posters({"seasons": [
            {"season": 1, "poster": "/one"}, {"season": 2, "poster": " "}, {"season": True, "poster": "/bad"},
        ]}), {1: "/one"})
        raw = [{"type": "movie", "id": "current", "name": "Current"},
               {"type": "movie", "id": "one", "name": "One", "poster": "/one", "posterShape": "landscape"},
               {"type": "movie", "id": "one", "name": "Again"},
               {"type": "movie", "id": "two", "name": "Two", "poster": "/two", "posterShape": "landscape"}]
        cards, keys = title_model.row_titles(raw, "movie", exclude=("movie", "current"))
        self.assertEqual([one["name"] for one in cards], ["One", "Two"])
        self.assertEqual(keys, ["movie:one", "movie:two"])
        self.assertEqual(title_model.shared_shape([raw[1], raw[3]]), "landscape")
        self.assertEqual(title_model.shared_shape(raw[1:3]), "")
        more = {"addon": "a", "type": "movie", "catalog": "all", "extra": {"genre": "Drama"}}
        related = title_model.related_rows({
            "related": [{"type": "movie", "id": "r%d" % number, "name": "R%d" % number} for number in range(12)],
            "relatedMore": more,
        }, None, "Related")[0]
        self.assertEqual((len(related["cards"]), related["more"]), (10, more))

    def test_a_floor_in_a_season_says_nothing_about_specials(self):
        self.assertFalse(title_model.is_watched({"floor": {"season": 1, "episode": 5}}, 0, 1))
        self.assertTrue(title_model.is_watched({"floor": {"season": 0, "episode": 2}}, 0, 1))

    def test_an_explicit_unwatched_entry_wins_over_the_floor(self):
        watched = {
            "episodes": [
                {"season": 1, "episode": 1, "watched": False},
                {"season": 1, "episode": 2, "watched": True},
                {"season": 2, "episode": 1, "watched": True},
            ],
            "floor": {"season": 2, "episode": 1},
        }
        self.assertFalse(title_model.is_watched(watched, 1, 1))
        self.assertTrue(title_model.is_watched(watched, 1, 2))
        self.assertTrue(title_model.is_watched({"floor": {"season": 1, "episode": 2}}, 1, 1))
        self.assertFalse(title_model.is_watched({"floor": {"season": 1, "episode": 2}}, 1, 3))
        self.assertFalse(title_model.is_watched({"enabled": False, "floor": {"season": 1, "episode": 2}}, 1, 1))
        self.assertFalse(title_model.is_watched({"episodes": [{"season": 1, "episode": 1, "watched": True}]}, 1, 2))
        self.assertFalse(title_model.is_watched(None, None, 1))

    @staticmethod
    def show(extra=()):
        return {"videos": [
            {"season": 1, "episode": 1, "name": "One", "released": "2020-01-01"},
            {"season": 1, "episode": 2, "name": "Two", "released": "2020-01-02"},
            {"season": 2, "episode": 1, "name": "Three", "released": "2021-01-01"},
            {"season": 2, "episode": 2, "name": "Four", "released": "2021-01-02"},
        ] + list(extra)}

    def test_next_up_follows_watching_order_before_the_pointer(self):
        meta = self.show()
        self.assertEqual(title_model.next_up(meta, {}, [], "show", today="2026-01-01"), (1, 1))
        self.assertEqual(title_model.next_up(
            meta, {"floor": {"season": 1, "episode": 1}}, [], "show", today="2026-01-01"), (1, 2))
        self.assertEqual(title_model.next_up(
            meta, {"floor": {"season": 1, "episode": 2}}, [], "show", today="2026-01-01"), (2, 1))
        self.assertEqual(title_model.next_up(
            meta, {"floor": {"season": 2, "episode": 2}}, [], "show", today="2026-01-01"), (1, 1))
        pointer = {"pointer": {"season": 2, "episode": 1}}
        self.assertEqual(title_model.next_up(meta, pointer, [], "show", today="2026-01-01"), (2, 2))
        self.assertEqual(title_model.next_up(
            meta, {"pointer": {"season": 1, "episode": 2}}, [], "show", today="2026-01-01"), (2, 1))
        # What the server answers after a finished episode.
        self.assertEqual(title_model.next_up(
            meta, {}, [{"key": "series:show:1:2", "position": 0, "duration": 0, "pending": True}], "show", today="2026-01-01"), (1, 2))
        positions = [{"key": "series:show:1:2", "position": 120, "duration": 600}]
        self.assertEqual(title_model.next_up(
            meta, pointer, positions, "show", today="2026-01-01"), (1, 2))

    def test_next_up_handles_specials_wanted_episodes_and_future_releases(self):
        self.assertEqual(title_model.next_up(
            {"videos": [{"season": 0, "episode": 1, "released": "2020-01-01"},
                        {"season": 0, "episode": 2, "released": "2020-01-02"}]},
            {}, [], "show", today="2026-01-01"), (0, 1))

        future = {
            "videos": [
                {"season": 1, "episode": 1, "released": "2030-01-01"},
                {"season": 1, "episode": 2, "released": "2020-01-01"},
            ]
        }
        self.assertEqual(title_model.next_up(future, {}, [], "show", today="2026-01-01"), (1, 2))
        self.assertEqual(title_model.next_up(
            future, {}, [], "show", wanted=(1, 1), today="2026-01-01"), (1, 1))
        self.assertEqual(title_model.next_up(
            future, {}, [], "show", wanted=(9, 9), today="2026-01-01"), (1, 2))
        self.assertIsNone(title_model.next_up(
            {"videos": [{"season": 1, "episode": 1, "released": "2030-01-01"}]},
            {"pointer": {"season": 1, "episode": 1}}, [], "show", today="2026-01-01"))

        positions = [
            {"key": "series:show:1:1", "position": 99, "duration": 100},
            {"key": "series:show:1:2", "position": 60, "duration": 100},
        ]
        meta = {"videos": [
            {"season": 1, "episode": 1, "released": "2020-01-01"},
            {"season": 1, "episode": 2, "released": "2020-01-02"},
        ]}
        self.assertEqual(title_model.next_up(
            meta, {}, positions, "show", today="2026-01-01"), (1, 2))

        watched = {"episodes": [{"season": 1, "episode": 1, "watched": False}],
                   "floor": {"season": 1, "episode": 2}}
        self.assertEqual(title_model.next_up(
            self.show(), watched, [], "show", today="2026-01-01"), (2, 1))
        self.assertIsNone(title_model.next_up(None, {}, None, "show", today="2026-01-01"))

    def test_position_of_finds_an_entry_and_ignores_malformed_lists(self):
        entry = {"key": "movie:tt1", "position": 40, "duration": 100}
        self.assertIs(title_model.position_of([{"key": "other"}, entry], "movie:tt1"), entry)
        self.assertIsNone(title_model.position_of([entry], "movie:tt2"))
        self.assertIsNone(title_model.position_of(None, "movie:tt1"))
        self.assertIsNone(title_model.position_of({"key": "movie:tt1"}, "movie:tt1"))

    def test_play_card_has_the_model_card_keys_and_the_saved_position(self):
        movie_raw = model.card({
            "kind": "discovery", "type": "movie", "id": "tt1", "name": "Film", "poster": "poster.jpg",
        })
        movie = title_model.play_card(
            "movie", "tt1", "Film", "poster.jpg", {"position": 120, "duration": 600})
        self.assertEqual(set(movie), set(movie_raw))
        self.assertEqual(movie["target"], ("title", "movie", "tt1"))
        self.assertEqual((movie["position"], movie["duration"]), (120, 600))

        episode_raw = model.card({
            "kind": "episode", "metaId": "show", "season": 1, "episode": 2,
            "seriesName": "Series", "episodeName": "Pilot", "poster": "series.jpg",
        })
        episode = title_model.play_card(
            "series", "show", "Series", "series.jpg", {"position": 40, "duration": 100},
            season=1, episode=2, episode_name="Pilot")
        self.assertEqual(set(episode), set(episode_raw))
        self.assertEqual(episode["target"], ("title", "series", "show:1:2"))
        self.assertEqual(episode["progressKey"], "series:show:1:2")
        self.assertEqual(episode["series"], {"id": "show", "name": "Series", "season": 1, "episode": 2})
        self.assertEqual(title_model.play_card(
            "series", "show", "Series", "series.jpg", None)["duration"], 0)

    def test_related_rows_put_the_film_series_first_and_drop_unopenable_rows(self):
        extras = {
            "relatedShape": "landscape",
            "related": [
                {"type": "movie", "id": "r1", "name": "Related", "year": "2001", "poster": "r1.jpg"},
                {"type": "movie", "id": None, "name": "No id"},
            ],
            "rows": [
                {"kind": "empty", "name": "Empty", "items": [{"type": "series", "id": "", "name": "Gone"}]},
                {"kind": "cast", "name": "Cast", "shape": "landscape", "items": [
                    {"type": "series", "id": "r2", "name": "Another", "year": "2002", "poster": "r2.jpg"},
                ]},
            ],
        }
        film_series = {"series": {"name": "The Films", "parts": [
            {"id": "current", "name": "Current", "year": "2000", "current": True, "watched": True},
            {"id": None, "name": "Missing", "year": "2000", "current": False},
            {"id": "part-1", "name": "First", "year": "1999", "poster": "p1.jpg", "watched": True},
            {"id": "part-2", "name": "Second", "year": "2001", "poster": "p2.jpg", "watched": False},
        ]}}
        rows = title_model.related_rows(extras, film_series, "Related titles")
        self.assertEqual([row["id"] for row in rows], ["film-series", "related", "cast"])
        self.assertEqual([card["name"] for card in rows[0]["cards"]], ["First", "Second"])
        self.assertEqual([card["watched"] for card in rows[0]["cards"]], [True, False])
        self.assertTrue(rows[1]["wide"])
        self.assertEqual([card["name"] for card in rows[1]["cards"]], ["Related"])
        self.assertEqual(rows[2]["title"], "Cast")
        self.assertTrue(rows[2]["wide"])
        self.assertEqual([card["name"] for card in rows[2]["cards"]], ["Another"])
        self.assertEqual(title_model.related_rows(None, None, "Related"), [])

    def test_addon_rows_keep_the_three_the_tv_offers_and_ignore_other_kinds(self):
        extras = {"rows": [
            {"kind": "other", "name": "Ignored", "items": [{"type": "movie", "id": "ignored", "name": "Ignored"}]}
        ] + [
            {"kind": ("studio", "cast", "collection", "studio")[index], "name": "Row %d" % index,
             "items": [{"type": "movie", "id": "tt%d" % index, "name": "Film %d" % index}]}
            for index in range(4)
        ]}
        rows = title_model.related_rows(extras, None, "Related")
        self.assertEqual([row["id"] for row in rows], ["studio", "cast", "collection"])
        self.assertEqual([row["kind"] for row in rows], ["studio", "cast", "collection"])


class TitlePackTest(unittest.TestCase):
    def test_the_detail_skins_have_unique_controls_and_existing_navigation_targets(self):
        with tempfile.TemporaryDirectory() as folder:
            build.build(Path(folder))
            skins = {
                "stremio-title.xml": {"9", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "50", "60",
                                      "70", "71", "72", "73", "74", "75", "80", "81", "82", "83", "85", "89", "90"},
                "stremio-person.xml": {"9", "20", "21", "31", "32", "60", "89", "90", "100"},
            }
            for name, required in skins.items():
                path = Path(folder) / build.ADDON / "resources/skins/Default/1080i" / name
                document = xml.dom.minidom.parse(str(path))
                controls = document.getElementsByTagName("control")
                found = [control.getAttribute("id") for control in controls if control.getAttribute("id")]
                self.assertEqual(len(found), len(set(found)), (name, found))
                for tag in ("onup", "ondown", "onleft", "onright"):
                    for node in document.getElementsByTagName(tag):
                        target = "".join(child.data for child in node.childNodes if child.nodeType == child.TEXT_NODE).strip()
                        if target:
                            self.assertIn(target, found + ["noop"], (name, tag, target))
                self.assertTrue(required <= set(found), (name, required - set(found)))
                if name == "stremio-person.xml":
                    kinds = {control.getAttribute("id"): control.getAttribute("type") for control in controls}
                    self.assertEqual((kinds["31"], kinds["32"], kinds["100"]), ("button", "button", "panel"))

    def test_the_sources_panel_leaves_room_between_its_parts(self):
        """Whichever filters are offered, nothing in the panel may lie over anything else."""
        panel = next(one for one in ElementTree.fromstring(title.xml()).iter("control") if one.findtext("visible") == "String.IsEqual(Window.Property(panel),1)")
        box = lambda one: tuple(int(one.findtext(name)) for name in ("left", "top", "width", "height"))
        parts = [box(one) for one in panel if one.tag == "control" and one.get("type") in ("label", "grouplist", "list")
                 and "panelState" not in (one.findtext("visible") or "")]
        self.assertEqual(len(parts), 5)
        for at, (left, top, width, height) in enumerate(parts):
            self.assertLessEqual(left + width, 720)
            self.assertLessEqual(top + height, 1080)
            for other in parts[at + 1:]:
                apart = left + width <= other[0] or other[0] + other[2] <= left or top + height <= other[1] or other[1] + other[3] <= top
                self.assertTrue(apart, (parts[at], other))
        filters = next(one for one in panel if one.get("type") == "grouplist")
        widths = [int(one.findtext("width")) for one in filters if one.tag == "control"]
        self.assertLessEqual(sum(widths) + 8 * (len(widths) - 1), box(filters)[2])

    def test_the_series_and_source_lines_keep_their_own_vertical_room(self):
        page = ElementTree.fromstring(title.xml())
        groups = [one for one in page.iter("control") if one.get("type") == "group"]
        poster = next(one for one in groups if "Window.Property(seasonPosters)" in (one.findtext("visible") or "")
                      and any(child.get("id") == "74" for child in one))
        self.assertEqual((poster.findtext("height"), [child.findtext("height") for child in poster if child.get("id") in ("74", "75")]),
                         ("530", ["220", "294"]))
        self.assertIn("Window.Property(willPlay)", ElementTree.tostring(page, encoding="unicode"))

    def test_a_focused_card_at_the_left_edge_shows_its_whole_frame(self):
        """The list cuts off what lies left of it, so the first card needs room for the zoom and the frame."""
        for width in [across for across, _ in base.SIZES.values()] + [330]:
            self.assertGreaterEqual(base.MARGIN_X, (width / 2 + 4) * 1.06 - width / 2)
        page = ElementTree.fromstring(title.xml())
        rows = [one for one in page.iter("control") if one.get("id") in ("71", "72", "73", "75", "100")]
        self.assertEqual([one.findtext("left") for one in rows], ["0"] * 5)

    def test_an_episode_rating_does_not_overlap_its_caption(self):
        card = ElementTree.fromstring("<root>%s</root>" % base.card(330, True, 186, rating=True))
        labels = [one for one in card.iter("control") if one.findtext("label") in (
            "$INFO[ListItem.Label2]", "$INFO[ListItem.Property(rating)]")]
        rating = next(one for one in labels if one.findtext("label") == "$INFO[ListItem.Property(rating)]")
        caption_right = max(int(one.findtext("left")) + int(one.findtext("width"))
                            for one in labels if one.findtext("label") == "$INFO[ListItem.Label2]")
        self.assertEqual(int(rating.findtext("left")), caption_right + 4)


if __name__ == "__main__":
    unittest.main()
