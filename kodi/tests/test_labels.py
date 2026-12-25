"""The line under a title and what a Home card says and opens, as on the TV."""

import unittest

from lib import labels, model


def words(key):
    return {"home_because": "After %s"}.get(key, "<%s>" % key)


class LabelsTest(unittest.TestCase):
    def test_a_length_reads_the_same_however_the_addon_writes_it(self):
        for raw in ("136 min", "2h 16min", "2 h 16 min", "2 hours 16 minutes", "PT2H16M", "136", 136):
            self.assertEqual(labels.runtime(raw), "2 h 16 min", raw)
        self.assertEqual([labels.runtime(raw) for raw in ("45m", "2h", "PT45M", "about an hour", None, "0", "x" * 25)],
                         ["45 min", "2 h", "45 min", "about an hour", "", "", ""])

    def test_facts_are_the_year_three_translated_genres_the_length_and_the_rating(self):
        meta = {"releaseInfo": "2008-2013", "genres": ["Drama", "sci-fi", "Obscure", "War"], "runtime": "47 min", "imdbRating": "9.5"}
        self.assertEqual(labels.facts(meta, words, "S01E02"), "2008 · S01E02 · <genre_drama> · <genre_scifi> · Obscure · 47 min · ★ 9.5")
        self.assertEqual(labels.facts({"imdbRating": "N/A"}, words, year_known="1999", score=7.1), "1999 · ★ 7.1")
        self.assertEqual(labels.facts(None, words), "")


IDENTITY = {"type": "movie", "id": "tt1"}
SHOW = {"type": "series", "id": "tt2"}


class CardTest(unittest.TestCase):
    def opens(self, **raw):
        made = model.card(raw, words)
        return made["open"], made["page"], made["origin"]

    def test_a_file_to_go_on_with_opens_its_title_with_the_file_as_the_source(self):
        self.assertEqual(self.opens(kind="resume-file", path="l/a.mkv", identity=IDENTITY), ({"type": "movie", "id": "tt1"}, None, {"path": "l/a.mkv"}))
        self.assertEqual(self.opens(kind="resume-file", path="l/a.mkv", identity=SHOW, season=1, episode=2),
                         ({"type": "series", "id": "tt2", "season": 1, "episode": 2}, None, {"path": "l/a.mkv"}))
        self.assertEqual(self.opens(kind="resume-file", path="l/a.mkv"), (None, ("file", "l/a.mkv"), None))

    def test_finished_and_new_files_open_their_own_page(self):
        for kind in ("completed", "recent"):
            self.assertEqual(self.opens(kind=kind, path="l/a.mkv", season=1, episode=2), (None, ("file", "l/a.mkv"), None))

    def test_a_favourite_opens_its_title_or_folder_and_a_file_without_a_title_plays(self):
        for kind in ("favorite", "tonight"):
            self.assertEqual(self.opens(kind=kind, path="l/a.mkv", itemKind="file", title=IDENTITY), ({"type": "movie", "id": "tt1"}, None, {"path": "l/a.mkv"}))
            self.assertEqual(self.opens(kind=kind, path="l/a", itemKind="folder", title=SHOW), ({"type": "series", "id": "tt2"}, None, None))
            self.assertEqual(self.opens(kind=kind, path="l/a", itemKind="folder"), (None, ("local", "l/a"), None))
            made = model.card({"kind": kind, "path": "l/a.mkv", "itemKind": "file"}, words)
            self.assertEqual((made["open"], made["page"], made["target"]), (None, None, ("file", "l/a.mkv")))

    def test_a_title_to_go_on_with_keeps_the_source_it_was_played_from(self):
        self.assertEqual(self.opens(kind="resume-catalogue", type="series", id="tt2", season=1, episode=2, stableKey="k",
                                    remote={"libraryId": "L", "itemId": "I", "mediaSourceId": "M"}),
                         ({"type": "series", "id": "tt2", "season": 1, "episode": 2}, None,
                          {"remote": {"libraryId": "L", "itemId": "I", "mediaSourceId": "M"}, "stableKey": "k"}))

    def test_a_card_of_a_media_server_opens_the_title_it_stands_for(self):
        item = {"kind": "remote", "libraryId": "L", "itemId": "I", "mediaSourceId": "M"}
        origin = {"remote": {"libraryId": "L", "itemId": "I", "mediaSourceId": "M"}}
        self.assertEqual(self.opens(itemType="movie", identity=IDENTITY, **item), ({"type": "movie", "id": "tt1"}, None, origin))
        self.assertEqual(self.opens(itemType="episode", identity=SHOW, season=1, episode=2, **item),
                         ({"type": "series", "id": "tt2", "season": 1, "episode": 2}, None, origin))
        for kind, identity in (("series", SHOW), ("episode", IDENTITY), ("movie", None)):
            self.assertEqual(self.opens(itemType=kind, identity=identity, **item), (None, ("remote", "L", "I"), None))

    def test_a_title_of_a_list_leads_to_the_copy_it_has(self):
        self.assertEqual(self.opens(kind="list-title", type="movie", id="tt1", local={"path": "l/a", "itemKind": "folder"}), (None, ("local", "l/a"), None))
        self.assertEqual(model.card({"kind": "list-title", "type": "movie", "id": "tt1", "local": {"path": "l/a.mkv", "itemKind": "file"}}, words)["target"], ("file", "l/a.mkv"))
        self.assertEqual(self.opens(kind="list-title", type="movie", id="tt1", remote={"libraryId": "L", "itemId": "I"}), (None, ("remote", "L", "I"), None))
        self.assertEqual(self.opens(kind="list-title", type="movie", id="tt1"), ({"type": "movie", "id": "tt1"}, None, None))

    def test_the_line_under_a_card(self):
        cases = [
            ({"kind": "completed", "path": "a", "series": "Show", "episodeName": "Pilot", "title": "x", "season": 1, "episode": 2}, ("Show", "<home_open_detail> · S01E02 · Pilot")),
            ({"kind": "recent", "path": "a", "label": "Film"}, ("Film", "<home_open_detail>")),
            ({"kind": "episode", "name": "Show", "metaId": "tt2", "season": 1, "episode": 2, "title": "Secret"}, ("Show", "<home_new_episode> · S01E02")),
            ({"kind": "resume-catalogue", "type": "series", "id": "tt2", "title": "Show", "season": 1, "episode": 2, "pending": True}, ("Show", "<home_next_episode> · S01E02")),
            ({"kind": "resume-file", "path": "a", "title": "Film", "subtitle": "1080p"}, ("Film", "1080p")),
            ({"kind": "discovery", "type": "movie", "id": "tt1", "name": "Film", "year": 2020}, ("Film", "2020")),
        ]
        for raw, wanted in cases:
            made = model.card(raw, words)
            self.assertEqual((made["name"], made["under"]), wanted)

    def test_an_episode_waiting_to_start_has_no_bar_and_never_plays_by_itself(self):
        made = model.card({"kind": "resume-catalogue", "type": "movie", "id": "tt1", "pending": True, "progress": {"position": 5, "duration": 10}}, words)
        self.assertEqual((made["percent"], made["pending"]), (0, True))

    def test_what_the_panel_asks_the_catalogue_about(self):
        cases = [({"kind": "resume-file", "path": "a", "identity": IDENTITY}, ("movie", "tt1")), ({"kind": "resume-file", "path": "a"}, None),
                 ({"kind": "episode", "metaId": "tt2", "season": 1, "episode": 2}, ("series", "tt2")), ({"kind": "recent", "path": "a"}, None),
                 ({"kind": "favorite", "path": "a", "itemKind": "folder", "title": SHOW}, ("series", "tt2")),
                 ({"kind": "remote", "libraryId": "L", "itemId": "I", "itemType": "movie", "identity": IDENTITY}, ("movie", "tt1"))]
        for raw, wanted in cases:
            self.assertEqual(model.card(raw, words)["about"], wanted, raw)


class RowTitleTest(unittest.TestCase):
    def test_rows_are_named_as_on_the_tv(self):
        cases = [
            (({"id": "resume"}, {}), "<home_continue>"), (({"id": "because"}, {"title": "Sintel"}), "After Sintel"),
            (({"id": "because"}, {}), "<home_because_row>"), (({"id": "catalog:a:movie:top", "title": "Popular"}, {}), "Popular (<catalog_type_movie>)"),
            (({"id": "catalog:https%3A%2F%2Fa:series:top", "title": "Popular"}, {}), "Popular (<catalog_type_series>)"),
            (({"id": "catalog:a:other:top", "title": "Popular"}, {}), "Popular (other)"),
        ]
        for (entry, row), wanted in cases:
            self.assertEqual(model.row_title(entry, row, words), wanted)
