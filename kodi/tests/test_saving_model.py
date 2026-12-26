import unittest

from lib.api import Client
from lib import saving_model


WORDS = {
    "rules_preset_balanced": "Balanced",
    "rules_preset_smaller": "Smaller files",
    "rules_preset_my_language": "My language only",
    "rules_resolution_value": "%sp",
    "rules_resolution_range": "%sp–%sp",
    "rules_resolution_at_least": "%sp+",
    "rules_resolution_at_most": "≤%sp",
    "rules_audio_prefer": "Prefer my language",
    "rules_audio_only": "My language only",
    "rules_summary_any_language": "any language",
    "rules_summary_prefer_language": "prefer %s",
    "rules_summary_only_language": "%s only",
    "rules_summary_up_to_episode": "up to ~%s GB per episode",
    "rules_summary_range_episode": "~%s–%s GB per episode",
    "rules_summary_from_episode": "from ~%s GB per episode",
    "rules_summary_subtitles_language": "subtitles: %s",
    "rules_summary_join": "%s · %s",
}


def words(key):
    return WORDS[key]


def profile(own="balanced", **more):
    result = {"id": own, "revision": 1, "operations": ["downloadToLibrary"], "template": "rules"}
    result.update(more)
    return result


class SavingModelTest(unittest.TestCase):
    def test_rule_summary_parts_follow_the_tv_policy_fields(self):
        policy = {
            "constraints": {
                "heightPixels": {"min": 480, "max": 720},
                "audio": {"mode": "preferred"},
                "bytes": {"max": 1_500_000_000},
            },
            "criteria": [{"kind": "audioTier"}],
        }
        self.assertEqual(saving_model.rule_summary_parts(policy), [
            ("resolution", 480, 720),
            ("audio", "prefer", None),
            ("size", None, 1_500_000_000),
        ])
        self.assertEqual(saving_model.rule_summary_parts({
            "constraints": {"heightPixels": {"max": 720}, "audio": {"mode": "strict"}}
        }), [("resolution", None, 720), ("audio", "only", None)])
        self.assertEqual(saving_model.rule_summary_parts({
            "constraints": {"audio": {"mode": "listed"}}
        }), [])
        self.assertEqual(saving_model.rule_summary_parts({
            "constraints": {"audio": {"mode": "preferred"}}
        }), [("audio", "any", None)])
        english = {"code": "en"}
        self.assertEqual(saving_model.rule_summary_parts({
            "constraints": {"audio": {"mode": "preferred", "preferred": english}},
            "criteria": [{"kind": "audioTier"}],
        }), [("audio", "prefer", "en")])
        self.assertEqual(saving_model.rule_summary_parts({
            "constraints": {"audio": {"mode": "strict", "preferred": english}},
        }), [("audio", "only", "en")])
        self.assertEqual(saving_model.rule_summary_parts({
            "constraints": {"bytes": {"min": 500_000_000}},
        }), [("size", 500_000_000, None)])
        self.assertEqual(saving_model.rule_summary_parts({
            "constraints": {
                "audio": {"mode": "preferred", "preferred": {"preference": "audio"}},
                "subtitles": {"mode": "optional", "preferred": {"code": "cs"}},
            },
        }), [("audio", "any", None), ("subtitles", "cs")])
        self.assertEqual(saving_model.rule_summary_parts({
            "constraints": {"subtitles": {"mode": "off", "preferred": {"code": "cs"}}},
        }), [])

    def test_rule_summary_names_resolution_audio_size_and_subtitles(self):
        policy = {
            "constraints": {
                "heightPixels": {"min": 480, "max": 720},
                "audio": {"mode": "preferred", "preferred": {"code": "en"}},
                "bytes": {"max": 1_500_000_000},
                "subtitles": {"mode": "optional", "preferred": {"code": "cs"}},
            },
            "criteria": [{"kind": "audioTier"}],
        }
        self.assertEqual(
            saving_model.rule_summary(policy, words, lambda code: {"en": "English", "cs": "Czech"}[code]),
            "480p–720p · prefer English · up to ~1.5 GB per episode · subtitles: Czech",
        )
        only = {"constraints": {"heightPixels": {"max": 720}, "audio": {"mode": "strict"}}}
        self.assertEqual(
            saving_model.rule_summary(only, words, lambda code: code),
            "≤720p · my language only",
        )

    def test_gigabytes_use_one_decimal_and_the_locale_separator(self):
        self.assertEqual(saving_model.format_rule_gigabytes(1_500_000_000), "1.5")
        self.assertEqual(saving_model.format_rule_gigabytes(1_500_000_000, True), "1,5")
        self.assertEqual(saving_model.format_rule_gigabytes(4_000_000_000, True), "4")
        self.assertEqual(saving_model.format_rule_gigabytes(100_000_000), "0.1")

    def test_rule_defaults_and_audio_wait_follow_the_tv(self):
        profiles = [
            profile("nightly", name="Nightly", operations=["play"]),
            profile("custom", name="Custom", operations=["downloadToLibrary"]),
            profile("balanced", nameKey="rules.preset.balanced"),
        ]
        self.assertEqual(saving_model.default_rule_id(profiles), "balanced")
        self.assertEqual(saving_model.default_rule_id(profiles, "custom"), "custom")
        self.assertEqual(saving_model.default_rule_id(profiles, "gone"), "balanced")

        waiting = profile(
            "mine", nameKey="rules.preset.myLanguage", template="rules",
            policy={"constraints": {"audio": {"mode": "preferred"}}, "criteria": [{"kind": "audioTier"}]},
        )
        self.assertTrue(saving_model.rule_waits_for_audio(waiting))
        self.assertFalse(saving_model.rule_waits_for_audio(profile(
            "strict", policy={"constraints": {"audio": {"mode": "strict"}}, "criteria": [{"kind": "audioTier"}]},
        )))
        self.assertFalse(saving_model.rule_waits_for_audio({**waiting, "template": "other"}))
        self.assertEqual(
            saving_model.default_follow_rule_id([profile("balanced", nameKey="rules.preset.balanced"), waiting], None, None),
            "mine",
        )
        self.assertEqual(
            saving_model.default_follow_rule_id([profile("balanced", nameKey="rules.preset.balanced"), waiting], None, "balanced"),
            "balanced",
        )

    def test_libraries_need_the_kind_and_write_access(self):
        libraries = [
            {"id": "shows", "name": "TV", "type": "series", "writable": True, "defaultSeries": True},
            {"id": "mixed", "name": "Everything", "type": "mixed", "writable": True},
            {"id": "old", "name": "Old", "type": "series", "enabled": True, "readOnly": False},
            {"id": "off", "name": "Off", "type": "series", "writable": True, "enabled": False},
            {"id": "films", "name": "Films", "type": "movie", "writable": True},
        ]
        self.assertEqual([one["id"] for one in saving_model.writable_libraries(libraries, "series")],
                         ["shows", "mixed", "old", "off"])
        addons = [{"key": "alpha", "downloadSettings": {"series": {"libraryId": "mixed"}}}]
        addon = saving_model.addon_library_id(addons, ["alpha"], "series")
        self.assertEqual(addon, "mixed")
        self.assertEqual(saving_model.preferred_library_id(libraries, "series", addon=addon), "mixed")
        self.assertEqual(saving_model.preferred_library_id(libraries, "series"), "shows")

    def test_prepared_scopes_order_and_omit_specials_unless_picked(self):
        episodes = [
            {"id": "s0e1", "season": 0, "episode": 1, "status": "ready"},
            {"id": "s1e1", "season": 1, "episode": 1, "status": "ready"},
            {"id": "s1e2", "season": 1, "episode": 2, "status": "ready"},
            {"id": "s1e3", "season": 1, "episode": 3, "status": "ready"},
            {"id": "s2e1", "season": 2, "episode": 1, "status": "ready"},
            {"id": "part1", "status": "unnumbered"},
        ]
        ids = lambda scope, **more: [
            one["id"] for one in saving_model.prepared_scope_episodes(episodes, scope, **more)
        ]
        self.assertEqual(ids("season", season=1), ["s1e1", "s1e2", "s1e3"])
        self.assertEqual(ids("all"), ["s1e1", "s1e2", "s1e3", "s2e1"])
        self.assertEqual(ids("all", include_specials=True), ["s0e1", "s1e1", "s1e2", "s1e3", "s2e1"])
        self.assertEqual(ids("season", season=0), ["s0e1"])
        selected = {"id": "s1e2", "season": 1, "episode": 2}
        self.assertEqual(ids("from", selected=selected), ["s1e2", "s1e3", "s2e1"])
        self.assertEqual(
            [one["id"] for one in saving_model.prepared_ready([
                {**episodes[0], "status": "queued"}, episodes[1],
            ])],
            ["s1e1"],
        )

    def test_batches_keep_order_in_groups_of_five_hundred(self):
        episodes = [{"id": "e%d" % number} for number in range(1, 1235)]
        chunks = saving_model.batches(episodes)
        self.assertEqual([len(one) for one in chunks], [500, 500, 234])
        self.assertEqual([one["id"] for one in chunks[0][:2]], ["e1", "e2"])

    def test_bulk_body_carries_only_the_rule_reference_and_target(self):
        rule = profile("smaller", revision=4)
        body = saving_model.bulk_download_body(
            "Show", "series",
            [{"id": "e1", "season": 1, "episode": 1, "title": "Pilot"}],
            rule,
            {"id": "tt1", "metaType": "series", "poster": "p.jpg"},
            "shows",
        )
        self.assertEqual(body, {
            "title": "Show", "type": "series",
            "episodes": [{"id": "e1", "season": 1, "episode": 1, "title": "Pilot"}],
            "selection": {"profile": {"profileId": "smaller", "revision": 4}},
            "media": {"id": "tt1", "metaType": "series", "poster": "p.jpg"},
            "target": {"libraryId": "shows"},
        })
        self.assertEqual(saving_model.single_download_body(
            "Show · S01E01 · Pilot", "src1",
            saving_model.single_media("Show", "series", "tt1", "p.jpg", "b.jpg", season=1, episode=1, episode_title="Pilot"),
            "shows",
        ), {
            "title": "Show · S01E01 · Pilot", "sourceId": "src1",
            "media": {
                "kind": "episode", "title": "Show", "id": "tt1", "metaType": "series",
                "poster": "p.jpg", "background": "b.jpg", "season": 1, "episode": 1, "episodeTitle": "Pilot",
            },
            "target": {"libraryId": "shows"},
        })
        episodes = saving_model.bulk_episodes([
            {"id": "e1", "season": 1, "episode": 1, "title": "Pilot"},
            {"id": None, "season": 1, "episode": 2},
            {"id": "e3", "season": 1, "episode": 3, "name": "Named"},
        ])
        self.assertEqual(episodes, [
            {"id": "e1", "season": 1, "episode": 1, "title": "Pilot"},
            {"id": "e3", "season": 1, "episode": 3, "title": "Named"},
        ])
        bare = saving_model.bulk_download_body(
            "Show", "series", [{"id": "e1"}], profile("p"), {"id": "tt1", "metaType": "series"})
        self.assertNotIn("target", bare)
        self.assertEqual(bare["selection"], {"profile": {"profileId": "p", "revision": 1}})

    def test_prepare_body_sends_the_whole_catalogue_for_the_server_to_filter(self):
        body = saving_model.prepare_series_body(
            "Show", profile("travel", revision=3), {"id": "tt1", "metaType": "series"},
            [{"id": "tt1:1:1", "season": 1, "episode": 1, "title": "Pilot", "released": "2020-01-01"}],
            "shows",
        )
        self.assertEqual(body, {
            "scope": "series", "specials": True, "title": "Show",
            "selection": {"profile": {"profileId": "travel", "revision": 3}},
            "target": {"libraryId": "shows"},
            "origin": {
                "kind": "catalogue",
                "media": {"id": "tt1", "metaType": "series"},
                "episodes": [{"id": "tt1:1:1", "season": 1, "episode": 1, "title": "Pilot", "released": "2020-01-01"}],
            },
        })

    def test_native_copy_bodies_match_media_server_items_and_omit_projected_targets(self):
        movie = saving_model.native_copy_subject({
            "type": "movie", "name": "Film", "year": 1999,
            "providerIds": {"imdb": "tt123", "tmdb": "456"},
        })
        self.assertEqual(movie, {
            "kind": "movie", "title": "Film", "year": 1999, "id": "tt123", "metaType": "movie",
        })
        matched = saving_model.native_copy_subject({
            "type": "movie", "name": "Film", "providerIds": {"imdb": "tt123"},
            "providerIdsMatched": True,
        })
        self.assertNotIn("id", matched)
        episode = saving_model.native_copy_subject(
            {"id": "e2", "type": "episode", "name": "Part 2", "season": 1, "episode": 2},
            {"name": "Show", "providerIds": {"tmdb": "123"}},
        )
        self.assertEqual(saving_model.native_download_body(episode, "src", "shows", "shows"), {
            "title": "Show · S1 · E2", "sourceId": "src",
            "media": {
                "kind": "episode", "title": "Show", "id": "tmdb:123", "metaType": "series",
                "season": 1, "episode": 2, "episodeTitle": "Part 2",
            },
        })
        override = saving_model.native_download_body(movie, "src", "mixed", "films")
        self.assertEqual(override["target"], {"libraryId": "mixed"})
        self.assertEqual(saving_model.native_download_body(movie, "src", "films", "films"), {
            "title": "Film", "sourceId": "src",
            "media": {"kind": "movie", "title": "Film", "year": 1999, "id": "tt123", "metaType": "movie"},
        })

    def test_auto_download_patch_is_exact_for_each_start_mode(self):
        rule = profile("rule", revision=9, policy={
            "constraints": {"audio": {"mode": "preferred"}}, "criteria": [{"kind": "audioTier"}],
        })
        self.assertEqual(saving_model.auto_download_patch(
            saving_model.follow_start("new"), rule, 2), {
            "autoDownload": {
                "startMode": "new", "graceDays": 2,
                "selection": {"profile": {"profileId": "rule", "revision": 9}},
            },
        })
        self.assertEqual(saving_model.auto_download_patch(
            saving_model.follow_start("from", 2, 3), rule, 7, "shows"), {
            "autoDownload": {
                "startMode": "from", "startSeason": 2, "startEpisode": 3, "graceDays": 7,
                "selection": {"profile": {"profileId": "rule", "revision": 9}},
                "target": {"libraryId": "shows"},
            },
        })
        patch = saving_model.auto_download_patch(
            saving_model.follow_start("ahead", count=5), {**rule, "template": "other"}, 5, "shows",
            {"libraryId": "shows", "subfolder": "Kids", "layout": "flat"},
        )
        self.assertEqual(patch, {"autoDownload": {
            "startMode": "ahead", "aheadCount": 5, "graceDays": 0,
            "selection": {"profile": {"profileId": "rule", "revision": 9}},
            "target": {"libraryId": "shows", "subfolder": "Kids", "layout": "flat"},
        }})

    def test_follow_preview_counts_only_released_episodes(self):
        now = 1_600_000_000_000
        episodes = [
            {"id": "a", "season": 2, "episode": 1, "released": "2020-09-01T00:00:00Z"},
            {"id": "b", "season": 1, "episode": 2, "released": "2020-09-10T00:00:00Z"},
            {"id": "c", "season": 1, "episode": 1, "released": "not a date"},
            {"id": "d", "season": 1, "episode": 3, "released": "2020-09-30T00:00:00Z"},
        ]
        self.assertEqual(saving_model.follow_preview_count(episodes, saving_model.follow_start("new"), now), 0)
        self.assertEqual(saving_model.follow_preview_count(episodes, saving_model.follow_start("ahead", count=4), now), 2)
        self.assertEqual(saving_model.follow_preview_count(episodes, saving_model.follow_start("from", 1, 2), now), 2)

    def test_ahead_preview_starts_where_the_viewer_is(self):
        now = 1_609_459_200_000
        episodes = [
            {"season": 1, "episode": 1, "released": "2020-01-01"},
            {"season": 1, "episode": 2, "released": "2020-01-08"},
            {"season": 1, "episode": 3, "released": "2022-01-15"},
        ]
        ahead = saving_model.follow_start("ahead", count=2)
        self.assertEqual(saving_model.follow_preview_count(episodes, ahead, now), 2)
        self.assertEqual(
            saving_model.follow_preview_count(episodes, ahead, now, saving_model.follow_start("from", 1, 2)), 1)
        self.assertEqual(
            saving_model.follow_preview_count(episodes, ahead, now, saving_model.follow_start("from", 1, 3)), 0)


class SavingClientTest(unittest.TestCase):
    class Recorded(Client):
        def __init__(self):
            super().__init__("http://server")
            self.calls = []

        def json(self, path, body=None, method=None, timeout=None):
            self.calls.append((path, body, method, timeout))
            return {"added": 1, "skipped": 0} if path.endswith("/bulk") else {"count": 5}

    def test_bulk_prepare_follow_and_preview_use_the_tv_routes(self):
        client = self.Recorded()
        bulk = {"title": "Show", "type": "series", "episodes": [], "selection": {}, "media": {}}
        prepare = {"scope": "series", "specials": True, "title": "Show", "selection": {}, "origin": {}}
        follow = {"type": "series", "id": "tt1", "name": "Show"}
        client.download(bulk)
        self.assertEqual(client.download_bulk(bulk), {"added": 1, "skipped": 0})
        client.prepare_bulk(prepare)
        client.follow(follow)
        self.assertEqual(client.follow_preview("f1", "ahead", ahead_count=5), 5)
        self.assertEqual(
            [(one[0], one[1], one[2]) for one in client.calls],
            [
                ("/api/downloads", bulk, None),
                ("/api/downloads/bulk", bulk, None),
                ("/api/downloads/bulk/prepare", prepare, None),
                ("/api/follows", follow, None),
                ("/api/follows/f1/preview?startMode=ahead&aheadCount=5", None, None),
            ],
        )


if __name__ == "__main__":
    unittest.main()
