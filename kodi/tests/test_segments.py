import math
import unittest

from lib.api import Client
from lib.segments import (ActiveSegment, UpNextTrigger, active_segment, fit_segments, intro_query,
                          playback_settings, should_ask_still_watching, still_watching_continue, up_next_point)


class IntroQueryTest(unittest.TestCase):
    def test_only_the_tv_progress_keys_ask_for_segments(self):
        film = intro_query("movie:tt12345678")
        episode = intro_query("series:tt87654321:12:34")
        self.assertEqual((film.imdb, film.season, film.episode), ("tt12345678", None, None))
        self.assertEqual((episode.imdb, episode.season, episode.episode), ("tt87654321", 12, 34))
        for key in (None, "file:a.mkv", "movie:tt1", "series:tt12345:1", "series:tt12345:x:2",
                    "series:tt12345:1:2:3", "remote:tt12345"):
            self.assertIsNone(intro_query(key), key)

    def test_the_server_query_has_only_the_fields_the_tv_sends(self):
        client = Client("http://nas:8090")
        calls = []
        client.json = lambda path, *args, **kwargs: calls.append(path) or {}
        client.intro_segments("tt12345")
        client.intro_segments("tt12345", 2, 7)
        self.assertEqual(calls, ["/api/intro-segments?imdb=tt12345",
                                 "/api/intro-segments?imdb=tt12345&season=2&episode=7"])


class SegmentRulesTest(unittest.TestCase):
    def test_only_segments_on_the_same_cut_survive(self):
        segments = {
            "intro": {"start": 20, "end": 70},
            "recap": {"start": 20.1, "end": 70},
            "outro": {"start": 900, "end": 950},
        }
        self.assertEqual(fit_segments(segments, 1000), {"intro": {"start": 20.0, "end": 70.0},
                                                       "recap": {"start": 20.1, "end": 70.0}})
        self.assertEqual(fit_segments({"intro": {"start": 20, "end": 70},
                                       "recap": {"start": 20.1, "end": 70},
                                       "outro": {"start": 90, "end": 100}}, 100),
                         {"intro": {"start": 20.0, "end": 70.0}, "outro": {"start": 90.0, "end": 100.0}})
        self.assertNotIn("intro", fit_segments({"intro": {"start": 20, "end": 1001}}, 1000))
        self.assertNotIn("recap", fit_segments({"recap": {"start": 21, "end": 30}}, 100))
        self.assertNotIn("outro", fit_segments({"outro": {"start": 40, "end": 50}}, 100))
        self.assertEqual(fit_segments(segments, 0), segments)
        self.assertIs(fit_segments(segments, math.nan), segments)
        self.assertIsNone(fit_segments(None, 100))

    def test_an_opening_cap_is_twenty_minutes_even_for_a_very_long_film(self):
        kept = {"intro": {"start": 1200, "end": 1250}}
        dropped = {"intro": {"start": 1200.1, "end": 1250}}
        self.assertEqual(fit_segments(kept, 10000), kept)
        self.assertNotIn("intro", fit_segments(dropped, 10000))

    def test_the_active_segment_stops_one_second_before_its_end(self):
        segments = {"intro": {"start": 10, "end": 30}, "recap": {"start": 30, "end": 40},
                    "outro": {"start": 90, "end": 100}}
        self.assertEqual(active_segment(segments, 10), ActiveSegment("intro", {"start": 10, "end": 30}))
        self.assertEqual(active_segment(segments, 28.9).kind, "intro")
        self.assertIsNone(active_segment(segments, 29))
        self.assertEqual(active_segment(segments, 30).kind, "recap")
        self.assertIsNone(active_segment(segments, 39))
        self.assertEqual(active_segment(segments, 90).kind, "outro")
        self.assertIsNone(active_segment(segments, 99))

    def test_up_next_points_match_the_tv_and_use_earlier_credits(self):
        self.assertEqual(up_next_point("pct97", 1000), 970)
        self.assertEqual(up_next_point("pct98", 1000), 980)
        self.assertEqual(up_next_point("pct99", 1000), 990)
        for setting, point in (("sec30", 970), ("sec60", 940), ("sec120", 880), ("sec180", 820)):
            self.assertEqual(up_next_point(setting, 1000), point)
        self.assertEqual(up_next_point("sec30", 1000, {"start": 900, "end": 1000}), 900)
        self.assertEqual(up_next_point("sec30", 1000, {"start": 980, "end": 1000}), 970)
        for setting, duration in (("end", 1000), (None, 1000), ("nonsense", 1000), ("sec30", 0), ("sec30", math.inf)):
            self.assertIsNone(up_next_point(setting, duration))
        self.assertIsNone(up_next_point("sec120", 60))

    def test_up_next_trigger_crosses_once_and_seeking_back_rearms_it(self):
        trigger = UpNextTrigger()
        self.assertFalse(trigger.observe(50, 60, True))
        self.assertTrue(trigger.observe(60, 60, True))
        self.assertFalse(trigger.observe(80, 60, True))
        trigger.dismiss()
        self.assertFalse(trigger.observe(80, 60, True))
        self.assertFalse(trigger.observe(59, 60, True))
        self.assertTrue(trigger.observe(61, 60, True))
        trigger.reset()
        self.assertTrue(trigger.observe(60, 60, True))

    def test_crossing_while_paused_does_not_trigger_on_resume(self):
        trigger = UpNextTrigger()
        self.assertFalse(trigger.observe(59, 60, True))
        self.assertFalse(trigger.observe(60, 60, False))
        self.assertFalse(trigger.observe(61, 60, True))

    def test_settings_default_like_the_tv(self):
        self.assertEqual(playback_settings(None),
                         {"upNextAt": "end", "skipSegmentsAuto": False, "stillWatching": "3"})
        self.assertEqual(playback_settings({"upNextAt": "sec60", "skipSegmentsAuto": True, "stillWatching": "off"}),
                         {"upNextAt": "sec60", "skipSegmentsAuto": True, "stillWatching": "off"})
        self.assertEqual(playback_settings({"upNextAt": "pct50", "skipSegmentsAuto": "yes", "stillWatching": "9"}),
                         {"upNextAt": "end", "skipSegmentsAuto": False, "stillWatching": "3"})

    def test_still_watching_rules_match_the_tv(self):
        self.assertTrue(should_ask_still_watching("3", 2))
        self.assertFalse(should_ask_still_watching("3", 1))
        self.assertFalse(should_ask_still_watching("off", 20))
        self.assertTrue(should_ask_still_watching(None, 2))
        self.assertEqual(still_watching_continue(True, False), "next")
        self.assertEqual(still_watching_continue(False, True), "leave")
        self.assertEqual(still_watching_continue(False, False), "resume")


if __name__ == "__main__":
    unittest.main()
