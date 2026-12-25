"""Global search rules, without Kodi."""

import re
import unittest

from lib import search_model as search
from lib.api import ApiError, Client


def cluster(key, *members, **more):
    raw = {"key": key, "kind": "movie", "title": key, "memberKeys": list(members),
           "primaryMemberKey": members[0] if members else key}
    raw.update(more)
    return raw


def member(key, kind="movie", locator=None, **more):
    raw = {"memberKey": key, "kind": kind, "title": key, "sourceLabel": "Catalog · One",
           "locator": locator or {"kind": "catalog", "addonKey": "a", "type": "movie", "id": key}}
    raw.update(more)
    return raw


TV = {
    "tv_global_search_episodes#one": "1 episode", "tv_global_search_episodes#other": "%s episodes",
    "tv_global_search_folder_items#one": "1 item", "tv_global_search_folder_items#other": "%s items",
    "tv_global_search_status_loading#one": "Searching 1 source…",
    "tv_global_search_status_loading#other": "Searching %s sources…",
    "search_all_status_failed#one": "1 source did not answer",
    "search_all_status_failed#other": "%s sources did not answer",
    "tv_global_search_status_done": "All sources answered",
    "tv_global_search_all_addons": "all addons",
    "tv_global_search_member_label": "%s: %s",
    "tv_global_search_episode_label": "S%sE%s",
    "tv_global_search_episode_range": "S%sE%s–E%s",
    "tv_global_search_conflict": "Conflicting ids",
    "person_acting": "Acting", "person_crew": "Directing and writing",
    "tv_global_search_state_queued": "Waiting", "tv_global_search_state_loading": "Searching…",
    "tv_global_search_state_ready": "Done", "tv_global_search_state_exhausted": "Done",
    "tv_global_search_state_stalled": "No new results", "tv_global_search_state_failed": "Failed",
    "tv_global_search_state_timed_out": "Timed out", "tv_global_search_state_indexing": "Indexing…",
    "tv_global_search_state_unavailable": "Unavailable",
    "catalog_type_movie": "movie", "catalog_type_series": "series",
}


def tv(key):
    return TV[key]


def count(key, number):
    suffix = "one" if number == 1 else "other"
    said = TV["%s#%s" % (key, suffix)]
    return said % number if "%" in said else said


class RequestTest(unittest.TestCase):
    def test_a_slot_is_one_the_server_accepts(self):
        made = [search.new_slot() for _ in range(8)]
        self.assertTrue(all(re.fullmatch(r"[A-Za-z0-9_-]{16}", slot) for slot in made))
        self.assertGreater(len(set(made)), 1)

    def test_the_body_names_sources_in_the_tv_order(self):
        body = search.request_body("matrix", "all", ("remote", "catalog", "local"), None, None, "slot12345", 4)
        self.assertEqual(body, {"query": "matrix", "kind": "all", "sources": ["catalog", "local", "remote"],
                                "slotId": "slot12345", "generation": 4})
        body = search.request_body("matrix", "movie", (), None, None, "slot12345", 1)
        self.assertEqual(body["sources"], ["catalog", "local", "remote"])
        self.assertEqual(body["kind"], "movie")

    def test_scope_and_library_omit_empty_values(self):
        body = search.request_body("matrix", "all", (), None, {"addonKey": "a"}, "slot12345", 1)
        self.assertEqual(body["scope"], {"addonKey": "a"})
        scoped = {"addonKey": "a", "type": "series", "id": "top"}
        body = search.request_body("matrix", "all", ("catalog",), None, scoped, "slot12345", 1)
        self.assertEqual(body["scope"], {"addonKey": "a", "catalogType": "series", "catalogId": "top"})
        library = {"library": {"libraryId": "lib_ab12cd34", "path": "Shows"}, "source": "local", "title": "Shows"}
        body = search.request_body("matrix", "all", ("local", "remote"), library, {}, "slot12345", 1)
        self.assertEqual(body["sources"], ["local"])
        self.assertEqual(body["library"], {"libraryId": "lib_ab12cd34", "path": "Shows"})
        self.assertNotIn("scope", body)

    def test_a_child_account_only_sends_libraries(self):
        body = search.request_body("matrix", "all", ("catalog",), None, {"addonKey": "a"},
                                   "slot12345", 1, catalogue=False)
        self.assertEqual(body["sources"], ["local", "remote"])
        self.assertNotIn("scope", body)
        self.assertEqual(search.source_set(("catalog",), False), search.LIBRARY_SOURCES)

    def test_presets_keep_library_and_scope_apart(self):
        library = search.apply_preset({
            "sources": ["local", "remote"], "source": "remote",
            "library": {"libraryId": "rlib_ab12cd34", "parentId": "folder-9", "extra": "no"},
            "title": "Server",
        })
        self.assertEqual(library["sources"], search.LIBRARY_SOURCES)
        self.assertEqual(library["library"], {
            "library": {"libraryId": "rlib_ab12cd34", "parentId": "folder-9"}, "source": "remote", "title": "Server",
        })
        scoped = search.apply_preset({"scope": {"addonKey": "a", "type": "movie", "id": "top"}})
        self.assertEqual(scoped, {"sources": frozenset(("catalog",)),
                                  "scope": {"addonKey": "a", "catalogType": "movie", "catalogId": "top"},
                                  "library": None})


class WireTest(unittest.TestCase):
    class Calls(Client):
        def __init__(self):
            super().__init__("http://example.test")
            self.calls = []

        def json(self, path, body=None, method=None, timeout=None):
            self.calls.append((path, body, method, timeout))
            return {}

    def test_global_session_calls_use_the_server_paths_and_bodies(self):
        client = self.Calls()
        body = {"query": "matrix", "kind": "all", "sources": ["catalog"], "slotId": "slot12345", "generation": 1}
        client.global_search_start(body)
        client.global_search_poll("gs id", 7)
        client.global_search_page("gs")
        client.global_search_retry("gs", "source/id")
        client.global_search_members("gs", "member/one", 20)
        client.global_search_end("gs")
        self.assertEqual(client.calls[0][:3], ("/api/search/everywhere", body, None))
        self.assertEqual(client.calls[1][:3], ("/api/search/everywhere/gs%20id/poll", {"revision": 7}, None))
        self.assertEqual(client.calls[2][:3], ("/api/search/everywhere/gs/page", {}, None))
        self.assertEqual(client.calls[3][:3], ("/api/search/everywhere/gs/sources/source%2Fid/retry", {}, None))
        self.assertEqual(client.calls[4][:3], ("/api/search/everywhere/gs/members/member%2Fone?from=20", None, None))
        self.assertEqual(client.calls[5][:3], ("/api/search/everywhere/gs", None, "DELETE"))

    def test_history_people_and_the_legacy_search_use_their_server_parameters(self):
        client = self.Calls()
        client.search("a b", "next", "movie", {"addonKey": "addon", "catalogType": "movie", "catalogId": "films"})
        client.search_state()
        client.record_search("a b")
        client.forget_search("a b")
        client.searchable()
        client.search_people("Ada")
        self.assertEqual(client.calls[0][0], "/api/search?query=a+b&cursor=next&type=movie&addon=addon&catalogType=movie&catalogId=films")
        self.assertEqual(client.calls[1][0], "/api/search/state")
        self.assertEqual(client.calls[2][:2], ("/api/search/history", {"query": "a b"}))
        self.assertEqual(client.calls[3][:2], ("/api/search/history/forget", {"query": "a b"}))
        self.assertEqual(client.calls[4][0], "/api/searchable")
        self.assertEqual(client.calls[5][0], "/api/person/search?query=Ada")


class OrderTest(unittest.TestCase):
    def test_aliases_keep_retired_cards_and_append_new_cards(self):
        self.assertEqual(
            search.merge_order(["a", "b", "gone"], [cluster("b", "m2"), cluster("a", "m1"), cluster("c", "m3")],
                               [{"retired": "gone", "current": "c"}]),
            ["a", "b", "c"],
        )
        self.assertEqual(search.merge_order(["x"], [cluster("x")], [{"retired": "x", "current": "y"},
                                                                     {"retired": "y", "current": "x"}]), ["x"])

    def test_anchor_follows_a_merge_split_and_neighbour(self):
        old = [cluster("one", "m1", "m2"), cluster("two", "m3")]
        self.assertEqual(search.retained_focus_anchor("m1", ["one", "two"], old, [cluster("two", "m3"), cluster("one", "m1", "m2")]), "m1")
        split = [cluster("new-b", "m2"), cluster("new-a", "m1")]
        self.assertEqual(search.retained_focus_anchor("m1", ["one"], old, split,
                                                      [{"retired": "one", "current": "new-b"}]), "m1")
        gone = [cluster("later", "m3")]
        self.assertEqual(search.retained_focus_anchor("m1", ["one", "two"], old, gone), "m3")
        self.assertEqual(search.retained_focus_anchor("person:7", [], [], []), "person:7")
        self.assertIsNone(search.retained_focus_anchor("missing", ["one"], old, [cluster("later", "m3")]))
        self.assertEqual(search.cluster_anchor(cluster("one", "m1", "m2"), "m2"), "m2")
        self.assertEqual(search.cluster_anchor(cluster("one", "m1", "m2"), "else"), "m1")


class MemberTest(unittest.TestCase):
    def test_catalogue_copies_are_one_choice_and_series_skip_episodes(self):
        copies = [
            member("one", locator={"kind": "catalog", "addonKey": "a", "type": "movie", "id": "tt1"}),
            member("two", locator={"kind": "catalog", "addonKey": "a", "type": "movie", "id": "tt1"}),
        ]
        self.assertEqual([one["memberKey"] for one in search.openable_members(copies)], ["one"])
        series = [
            member("show", kind="series"),
            member("episode", kind="episode", locator={"kind": "remote", "libraryId": "lib", "itemId": "e"}),
        ]
        self.assertEqual([one["memberKey"] for one in search.distinct_members(series)], ["show", "episode"])
        self.assertEqual([one["memberKey"] for one in search.openable_members(series)], ["show"])

    def test_canonical_single_and_chooser_use_the_tv_rules(self):
        canonical = {"type": "series", "id": "tt1", "name": "One"}
        page = {"members": [member("m1"), member("m2", locator={"kind": "local", "key": "Shows"})],
                "canonical": canonical}
        self.assertEqual(search.cluster_choice(page, "series"), ("canonical", canonical))
        one = {"members": [member("m1")], "nextFrom": None}
        self.assertEqual(search.cluster_choice(one, "movie"), ("member", one["members"][0]))
        more = {"members": [member("m1")], "nextFrom": 1}
        self.assertEqual(search.cluster_choice(more, "movie")[0], "chooser")
        self.assertEqual(search.cluster_choice(more, "series"), ("member", more["members"][0]))
        self.assertEqual(search.cluster_choice(None, "movie"), ("chooser", []))

    def test_member_and_person_captions_use_tv_words(self):
        self.assertEqual(search.member_label(member("One"), tv), "Catalog: One")
        episode = member("Episode", kind="episode", season=1, episode=2, episodeEnd=4, conflict=True)
        self.assertEqual(search.member_note(episode, tv), "S1E2–E4 · Conflicting ids")
        self.assertEqual(search.person({"id": 7, "name": "Ada Lovelace", "knownFor": "crew",
                                        "knownTitles": ["", "Numbers"]}, tv),
                         {"id": 7, "name": "Ada Lovelace", "photo": "", "initials": "AL", "under": "Directing and writing · Numbers"})


class DisplayTest(unittest.TestCase):
    def test_card_captions_follow_year_episodes_and_folder_items(self):
        self.assertEqual(search.card_captions({"year": 2020, "episodeCount": 2, "itemCount": 5}, count),
                         ["2020", "2 episodes", "5 items"])
        self.assertEqual(search.card_captions({"year": True, "episodeCount": 0, "itemCount": -1}, count), [])
        self.assertEqual(search.card_captions({"year": "2021-04-01", "episodeCount": 1}, count), ["2021", "1 episode"])

    def test_the_strip_shown_rule_and_its_text_match_the_tv(self):
        self.assertTrue(search.strip_shown(None, []))
        self.assertTrue(search.strip_shown("partial", [{"state": "ready"}]))
        self.assertFalse(search.strip_shown("complete", [{"state": "ready"}, {"state": "exhausted"}]))
        self.assertTrue(search.strip_shown("complete", [{"state": "ready", "retryable": True}]))
        self.assertTrue(search.strip_shown("complete", [{"state": "failed"}]))
        self.assertEqual(search.strip_text(None, 3, tv, count), "Searching 1 source…")
        self.assertEqual(search.strip_text({"state": "partial", "sources": [
            {"state": "loading"}, {"state": "indexing"}, {"state": "queued"}]}, 3, tv, count),
            "Searching 3 sources…")
        self.assertEqual(search.strip_text({"state": "complete", "sources": [
            {"state": "failed"}, {"state": "ready"}]}, 2, tv, count), "1 source did not answer")
        self.assertEqual(search.strip_text({"state": "complete", "sources": [
            {"state": "ready"}, {"state": "exhausted"}]}, 2, tv, count), "All sources answered")
        self.assertEqual(search.source_state_text("weird", tv), "Unavailable")
        self.assertEqual(search.source_state_text("timedOut", tv), "Timed out")

    def test_scope_rows_keep_groups_and_note_non_global_addons(self):
        found = [
            {"addonKey": "a", "addonName": "Alpha", "globalSearch": True, "type": "movie", "id": "m", "name": "Films"},
            {"addonKey": "b", "addonName": "Beta", "globalSearch": False, "type": "series", "id": "s", "name": "Shows"},
        ]
        rows = search.scope_rows(found, {"addonKey": "a", "catalogType": "movie", "catalogId": "m"})
        self.assertEqual([one["kind"] for one in rows], ["all", "header", "addon", "catalog", "header", "addon", "catalog"])
        self.assertTrue(rows[3]["selected"])
        self.assertFalse(rows[5]["globalSearch"])
        self.assertEqual(search.scope_label({"addonKey": "a", "catalogType": "movie", "catalogId": "m"}, found, tv),
                         "Alpha · Films (movie)")

    def test_poll_and_failure_timing_is_the_tv_timing(self):
        self.assertEqual(search.poll_delay({"state": "partial"}, None, 100), 0.25)
        self.assertEqual(search.poll_delay({"state": "complete"}, 100, 130), 1.0)
        self.assertEqual(search.poll_delay({"state": "complete"}, 100, 130.01), 10.0)
        self.assertEqual([search.failure_delay(at) for at in range(7)], [1.0, 2.0, 4.0, 8.0, 15.0, 15.0, 15.0])
        self.assertTrue(search.passing(ApiError(0, "unreachable")))
        self.assertTrue(search.passing(ApiError(503)))
        self.assertFalse(search.passing(ApiError(503, "err.searchCapacityLimit")))
        self.assertFalse(search.passing(ApiError(400)))
        self.assertTrue(search.lost(ApiError(410), False))
        self.assertTrue(search.lost(ApiError(404), True))
        self.assertFalse(search.lost(ApiError(404), False))

    def test_people_only_load_for_two_letters_outside_library_only(self):
        self.assertFalse(search.person_eligible("Q", (), True))
        self.assertTrue(search.person_eligible("Quentin", (), True))
        self.assertFalse(search.person_eligible("Quentin", search.LIBRARY_SOURCES, True))
        self.assertFalse(search.person_eligible("Quentin", (), False))

    def test_the_legacy_endpoint_becomes_the_same_snapshot_shape(self):
        snapshot = search.legacy_snapshot({"items": [
            {"type": "movie", "id": "tt1", "name": "One", "year": "2001"}, "bad",
            {"type": "channel", "id": "live", "name": "Live"},
            {"type": "movie", "id": "tt1", "name": "Duplicate"},
        ]})
        self.assertEqual(snapshot["state"], "complete")
        self.assertEqual([one["key"] for one in snapshot["clusters"]], ["legacy:movie:tt1"])
        self.assertEqual(snapshot["clusters"][0]["year"], 2001)


if __name__ == "__main__":
    unittest.main()
