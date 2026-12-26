"""Account settings, Home layout, profile switching and the rail picture."""

import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from . import fake_kodi

fake_kodi.install()

import xbmcgui  # noqa: E402

from lib.api import ApiError, Client as ApiClient  # noqa: E402
from lib import app  # noqa: E402
from lib.page import RowsPage  # noqa: E402
from lib.profiles import ProfileChooser  # noqa: E402
from lib.sections import HOME, Railed  # noqa: E402
from .test_pages import Client, until  # noqa: E402


SETTINGS = {
    "uiLanguage": "cs",
    "audioLanguage": "en",
    "secondAudioLanguage": "none",
    "subtitleLanguage": "de",
    "secondSubtitleLanguage": "en",
    "streamSort": "rule:balanced",
    "streamSortAway": "size-asc",
    "stillWatching": "4",
    "hideSpoilers": True,
    "resumeOpen": "play",
}
LANGUAGES = [{"code": "en", "name": "English"}, {"code": "cs", "name": "Čeština"},
             {"code": "de", "name": "Deutsch"}]
PROFILES = [{"id": "balanced", "nameKey": "rules.preset.balanced"}, {"id": "travel", "name": "Travel"}]
LAYOUT = {
    "rows": [
        {"id": "resume", "kind": "builtin", "label": "home.continue", "shown": True, "added": True},
        {"id": "catalog:addon:series:shows", "kind": "feed", "label": "Shows", "shown": False, "added": True},
    ],
    "layout": {"order": ["resume", "catalog:addon:series:shows"], "hidden": ["catalog:addon:series:shows"], "feeds": ["shows"]},
}
ACCOUNT = {"id": "ada", "username": "Ada", "canSwitch": True}
PROFILE_ANSWER = {
    "profiles": [
        {"id": "ada", "username": "Ada", "unlock": "none", "current": True},
        {"id": "bob", "username": "Bob", "unlock": "pin"},
        {"id": "cara", "username": "Cara", "unlock": "password"},
        {"id": "dan", "username": "Dan", "unlock": "pin", "pinLocked": True},
        {"id": "eve", "username": "Eve", "unlock": "pin", "expired": True},
    ],
}


class Art:
    def __init__(self):
        self.count, self.calls = 0, []

    def put(self, item, kind, address):
        self.calls.append((item, kind, address))


class PageSession:
    def __init__(self, client, account=None):
        self.client, self.art = client, Art()
        self.closing, self.returns, self.result, self.left = False, 0, "close", None
        self.writes, self.account, self.limits = threading.Lock(), account or {}, {}

    def leave(self, result):
        self.result, self.left, self.closing = result, result, True


class PanelPage(Railed, RowsPage):
    HERE = HOME

    def start(self):
        self.draw_rail()

    def clicked(self, control):
        self.rail_click(control)

    def retry(self):
        self.refreshed = True


def echo_settings(values):
    return lambda patch: {**values, **patch}


def page(**answers):
    values = dict(settings=SETTINGS, languages=LANGUAGES, source_profiles=PROFILES, home_layout=LAYOUT,
                  me=ACCOUNT, profiles=PROFILE_ANSWER, update_settings=echo_settings(SETTINGS))
    values.update(answers)
    client = Client(**values)
    client.base = "http://box:8090"
    session = PageSession(client, {"username": "Ada"})
    made = PanelPage(session=session)
    made.onInit()
    return made


def labels(made):
    return [one.label for one in made.getControl(90).items]


def unders(made):
    return [one.label2 for one in made.getControl(90).items]


def press(made, words):
    assert until(lambda: made.side_open() and words in labels(made)), (words, labels(made))
    made.getControl(90).at = labels(made).index(words)
    made.onClick(90)


def open_settings(made):
    made.onClick(43)
    assert until(lambda: "Account" in labels(made)), labels(made)


def asked(made, entry):
    assert until(lambda: entry in made.client.asked), (entry, made.client.asked)


class Action:
    def __init__(self, own):
        self.own = own

    def getId(self):
        return self.own


class RailPictureTest(unittest.TestCase):
    def test_a_custom_picture_goes_through_the_cookie_art_worker(self):
        made = page()
        made.session.account = {"username": "Ada", "avatar": {"kind": "custom", "url": "/api/avatar/ada?v=7"}}
        made.draw_rail()
        item = made.getControl(43).items[0]
        self.assertEqual((made.session.art.calls, item.art, made.getProperty("account.avatar")),
                         ([(item, "avatar", "/api/avatar/ada?v=7")], {}, ""))

    def test_a_preset_picture_uses_the_generated_png(self):
        made = page()
        made.session.account = {"username": "Ada", "avatar": {"kind": "preset", "id": "cat-face"}}
        with tempfile.TemporaryDirectory() as folder, mock.patch("lib.sections.FOLDER", folder):
            path = Path(folder) / "resources/skins/Default/media/avatars/cat-face.png"
            path.parent.mkdir(parents=True)
            path.write_bytes(b"png")
            made.draw_rail()
        item = made.getControl(43).items[0]
        self.assertEqual(item.art, {"avatar": str(path)})
        self.assertEqual(item.properties["preset"], "1")
        self.assertEqual(made.session.art.calls, [])


class StartPageTest(unittest.TestCase):
    def test_the_account_start_page_is_used_until_a_profile_restart_forces_home(self):
        self.assertEqual(app.start_page(Client(settings={"startView": "catalog"})), 42)
        self.assertEqual(app.start_page(Client(settings={"startView": "library"})), 44)
        self.assertEqual(app.start_page(Client(settings={"startView": "something else"})), 45)
        self.assertEqual(app.start_page(Client(settings=ApiError(500, "x", "No"))), 45)
        self.assertEqual(app.start_page(Client(settings={"startView": "library"}), True), 45)


class SettingsListTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()
        fake_kodi.Dialog.asked.clear()

    def test_the_root_and_sections_keep_the_tv_order_and_show_values(self):
        made = page()
        open_settings(made)
        self.assertEqual(labels(made), [
            "Account", "Appearance and browsing", "Audio and subtitles", "Playback",
            "Source selection", "About", "Refresh", "Sign out", "Close",
        ])
        self.assertEqual(unders(made)[1:5], ["Čeština", "English · German", "After 4 episodes", "Balanced"])

        press(made, "Appearance and browsing")
        self.assertEqual(labels(made), [
            "Interface language", "Start page", "Home screen", "Selecting a Continue watching card",
            "Blur unwatched episode images",
        ])
        self.assertEqual(unders(made), ["Čeština", "Home", "1 shown", "Play from where you stopped", "On"])

        made.back_side()
        press(made, "Audio and subtitles")
        self.assertEqual(labels(made), [
            "Audio language", "Second audio language", "Subtitle language", "Second subtitle language",
        ])
        self.assertEqual(unders(made), ["English", "None", "German", "English"])

        made.back_side()
        press(made, "Playback")
        self.assertEqual((labels(made), unders(made)), (["Still watching?"], ["After 4 episodes"]))

        made.back_side()
        press(made, "Source selection")
        self.assertEqual(labels(made), ["Default source order", "Away from home"])
        self.assertEqual(unders(made), ["Balanced", "Smallest first"])

    def test_each_choice_sends_only_that_setting_and_changes_the_row_at_once(self):
        made = page()
        open_settings(made)
        press(made, "Appearance and browsing")
        press(made, "Interface language")
        press(made, "English")
        self.assertEqual(unders(made)[0], "English")
        asked(made, ("update_settings", {"uiLanguage": "en"}))
        press(made, "Start page")
        press(made, "Library")
        self.assertEqual(unders(made)[1], "Library")
        asked(made, ("update_settings", {"startView": "library"}))

        made.back_side()
        press(made, "Audio and subtitles")
        press(made, "Second audio language")
        press(made, "None")
        self.assertEqual(unders(made)[1], "None")
        asked(made, ("update_settings", {"secondAudioLanguage": "none"}))

        made.back_side()
        press(made, "Playback")
        press(made, "Still watching?")
        press(made, "After 5 episodes")
        self.assertEqual(unders(made), ["After 5 episodes"])
        asked(made, ("update_settings", {"stillWatching": "5"}))

        made.back_side()
        press(made, "Source selection")
        press(made, "Default source order")
        self.assertEqual(labels(made)[:2], ["Balanced", "Travel"])
        press(made, "Smallest first")
        self.assertEqual(unders(made)[0], "Smallest first")
        asked(made, ("update_settings", {"streamSort": "size-asc"}))

        made.back_side()
        press(made, "Source selection")
        press(made, "Away from home")
        press(made, "Same as at home")
        self.assertEqual(unders(made)[1], "Same as at home")
        asked(made, ("update_settings", {"streamSortAway": ""}))

    def test_toggles_write_booleans_and_a_failure_restores_the_old_value(self):
        gate = threading.Event()

        def update(patch):
            gate.wait(3)
            raise ApiError(500, "x", "No")

        made = page(update_settings=update)
        open_settings(made)
        press(made, "Appearance and browsing")
        press(made, "Blur unwatched episode images")
        self.assertEqual(unders(made)[-1], "Off")
        asked(made, ("update_settings", {"hideSpoilers": False}))
        gate.set()
        self.assertTrue(until(lambda: unders(made)[-1] == "On"))
        self.assertTrue(until(lambda: "Something went wrong" in made.getProperty("side.note")))

    def test_a_late_old_answer_does_not_replace_a_newer_toggle(self):
        gate, calls = threading.Event(), []

        def update(patch):
            calls.append(patch)
            if len(calls) == 1:
                gate.wait(3)
            return {**SETTINGS, **patch}

        made = page(update_settings=update)
        open_settings(made)
        press(made, "Appearance and browsing")
        press(made, "Blur unwatched episode images")
        press(made, "Blur unwatched episode images")
        self.assertEqual(unders(made)[-1], "On")
        gate.set()
        self.assertTrue(until(lambda: len(calls) == 2))
        time.sleep(0.05)
        self.assertEqual(unders(made)[-1], "On")

    def test_a_failure_after_back_restores_the_value_in_the_root_summary(self):
        gate = threading.Event()

        def update(patch):
            gate.wait(3)
            raise ApiError(500, "x", "No")

        made = page(update_settings=update)
        open_settings(made)
        press(made, "Appearance and browsing")
        press(made, "Interface language")
        press(made, "English")
        self.assertEqual(unders(made)[0], "English")
        made.back_side()
        self.assertEqual(unders(made)[1], "English")
        gate.set()
        self.assertTrue(until(lambda: unders(made)[1] == "Čeština"))
        self.assertIn("Something went wrong", made.getProperty("side.note"))

    def test_an_answer_after_the_panel_closed_changes_nothing(self):
        gate = threading.Event()

        def settings():
            gate.wait(3)
            return SETTINGS

        made = page(settings=settings)
        made.onClick(43)
        self.assertTrue(until(lambda: "settings" in [call[0] for call in made.client.asked]))
        made.close_side()
        gate.set()
        time.sleep(0.05)
        self.assertFalse(made.side_open())
        self.assertEqual(made.getControl(90).items, [])
        self.assertNotIn("languages", [call[0] for call in made.client.asked])

    def test_an_initial_failure_leaves_actions_and_explains_itself(self):
        made = page(settings=ApiError(500, "x", "No"))
        made.onClick(43)
        self.assertTrue(until(lambda: labels(made) == ["Sign out", "Close"]))
        self.assertIn("Something went wrong", made.getProperty("side.note"))

    def test_refresh_diagnostics_sign_out_and_close_use_the_panel(self):
        made = page()
        open_settings(made)
        press(made, "Refresh")
        self.assertTrue(made.refreshed)
        self.assertFalse(made.side_open())

        open_settings(made)
        press(made, "About")
        self.assertEqual(labels(made), ["Version", "Server address", "Diagnostics"])
        press(made, "Diagnostics")
        self.assertEqual((made.getProperty("side.title"), labels(made)), ("Diagnostics", []))
        self.assertIn("add-on:", made.getProperty("side.note"))
        made.back_side()

        made.back_side()
        press(made, "Sign out")
        self.assertEqual(labels(made), ["Cancel", "Sign out"])
        self.assertIn("Sign out on this television?", made.getProperty("side.note"))
        press(made, "Cancel")
        self.assertIsNone(made.session.left)

        open_settings(made)
        press(made, "Sign out")
        press(made, "Sign out")
        self.assertEqual(made.session.left, "signout")

        closing = page()
        open_settings(closing)
        press(closing, "Close")
        self.assertEqual(closing.session.left, "close")


class HomeLayoutTest(unittest.TestCase):
    def test_rows_can_be_hidden_and_moved_and_the_whole_layout_is_sent(self):
        made = page()
        open_settings(made)
        press(made, "Appearance and browsing")
        press(made, "Home screen")
        self.assertEqual(labels(made), ["Continue watching", "Shows (series)", "Reset to default"])
        self.assertEqual(unders(made)[:2], ["Shown", "Hidden"])
        self.assertIn("Add catalogues", made.getProperty("side.note"))

        press(made, "Shows (series)")
        self.assertEqual(labels(made), ["Show", "Move up", "Move down", "Move to the top"])
        self.assertEqual(made.getControl(90).items[2].properties.get("off"), "1")
        press(made, "Show")
        self.assertEqual(unders(made)[:2], ["Shown", "Shown"])
        self.assertTrue(until(lambda: any(call[0] == "update_settings" for call in made.client.asked)))
        sent = next(call[1] for call in made.client.asked if call[0] == "update_settings")
        self.assertEqual(sent["homeLayout"]["hidden"], [])

        press(made, "Shows (series)")
        self.assertEqual(labels(made)[0], "Hide")
        press(made, "Move to the top")
        self.assertEqual(labels(made)[:2], ["Shows (series)", "Continue watching"])
        self.assertEqual(unders(made)[:2], ["Shown", "Shown"])
        self.assertTrue(until(lambda: len([call for call in made.client.asked if call[0] == "update_settings"]) >= 2))
        sent = [call[1] for call in made.client.asked if call[0] == "update_settings"][-1]
        self.assertEqual(sent, {"homeLayout": {
            "order": ["catalog:addon:series:shows", "resume"],
            "hidden": [],
            "feeds": ["shows"],
        }})

    def test_a_refused_move_goes_back_to_the_server_order_and_is_explained(self):
        gate = threading.Event()

        def update(patch):
            gate.wait(3)
            raise ApiError(500, "x", "No")

        made = page(update_settings=update)
        open_settings(made)
        press(made, "Appearance and browsing")
        press(made, "Home screen")
        press(made, "Shows (series)")
        press(made, "Move to the top")
        self.assertEqual(labels(made)[:2], ["Shows (series)", "Continue watching"])
        gate.set()
        self.assertTrue(until(lambda: labels(made)[:2] == ["Continue watching", "Shows (series)"]))
        self.assertTrue(until(lambda: "Something went wrong" in made.getProperty("side.note")))

    def test_reset_sends_null(self):
        made = page(update_settings=lambda patch: SETTINGS)
        open_settings(made)
        press(made, "Appearance and browsing")
        press(made, "Home screen")
        press(made, "Reset to default")
        asked(made, ("update_settings", {"homeLayout": None}))


class ProfileTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()
        fake_kodi.Dialog.answers.clear()
        fake_kodi.Dialog.asked.clear()

    def profiles(self, **answers):
        made = page(**answers)
        open_settings(made)
        press(made, "Account")
        self.assertEqual(labels(made), ["Server address", "Account", "Change picture", "Switch profile"])
        press(made, "Switch profile")
        self.assertTrue(until(lambda: "Bob" in labels(made)))
        return made

    def test_the_server_decides_who_is_shown_and_which_credential_is_asked(self):
        made = self.profiles()
        self.assertEqual(labels(made), ["Ada", "Bob", "Cara", "Dan", "Eve"])
        self.assertEqual(unders(made), ["Current", "Opens with a PIN", "Opens with the password",
                                        "Opens with a PIN", "Sign-in expired"])
        self.assertEqual(made.getControl(90).items[0].properties.get("off"), "1")

        fake_kodi.Dialog.answers[:] = ["2468"]
        press(made, "Bob")
        self.assertEqual(fake_kodi.Dialog.asked[-1], ("numeric", 0, "PIN for Bob", "", True))
        asked(made, ("switch_profile", "bob", "2468", None))

    def test_a_password_is_hidden_and_a_locked_or_expired_profile_asks_for_one(self):
        for profile in ("Cara", "Dan", "Eve"):
            fake_kodi.Dialog.asked.clear()
            fake_kodi.Dialog.answers[:] = ["word"]
            made = self.profiles()
            press(made, profile)
            self.assertEqual(fake_kodi.Dialog.asked[-1],
                             ("input", "Password for %s" % profile, xbmcgui.ALPHANUM_HIDE_INPUT))
            asked(made, ("switch_profile", profile.lower(), None, "word"))

    def test_a_successful_switch_restarts_the_session_without_keeping_the_credential(self):
        made = self.profiles(switch_profile={"status": "ok", "username": "Bob"})
        fake_kodi.Dialog.answers[:] = ["2468"]
        press(made, "Bob")
        self.assertTrue(until(lambda: made.session.left == "profile"))
        self.assertNotIn("2468", repr(made.properties))
        self.assertNotIn("2468", repr((made._menus, made._settings)))

    def test_wrong_and_generic_failures_return_to_the_profiles_with_the_reason(self):
        made = self.profiles(switch_profile={"status": "pin"})
        fake_kodi.Dialog.answers[:] = ["1111"]
        press(made, "Bob")
        self.assertTrue(until(lambda: "Wrong PIN." in made.getProperty("side.note")))
        self.assertEqual(labels(made), ["Ada", "Bob", "Cara", "Dan", "Eve"])

        made = self.profiles(switch_profile=ApiError(500, "x", "No"))
        fake_kodi.Dialog.answers[:] = ["2222"]
        press(made, "Bob")
        self.assertTrue(until(lambda: "Something went wrong" in made.getProperty("side.note")))
        self.assertIn("Bob", labels(made))

    def test_profile_load_failure_offers_retry_and_its_late_answer_is_ignored(self):
        gate, loads = threading.Event(), []

        def profiles():
            loads.append(True)
            if len(loads) == 1:
                gate.wait(3)
            return PROFILE_ANSWER

        made = page(profiles=profiles)
        open_settings(made)
        press(made, "Account")
        press(made, "Switch profile")
        self.assertTrue(until(lambda: len(loads) == 1))
        made.back_side()
        gate.set()
        time.sleep(0.05)
        self.assertEqual(labels(made), ["Server address", "Account", "Change picture", "Switch profile"])

        made = page(profiles=lambda: ApiError(502, "x", "No"))
        open_settings(made)
        press(made, "Account")
        press(made, "Switch profile")
        self.assertTrue(until(lambda: labels(made) == ["Try again"]))
        self.assertIn("Something went wrong", made.getProperty("side.note"))

    def test_a_late_credential_answer_does_not_change_the_panel_it_left(self):
        gate = threading.Event()

        def switch(*args):
            gate.wait(3)
            return {"status": "pin"}

        made = self.profiles(switch_profile=switch)
        fake_kodi.Dialog.answers[:] = ["1111"]
        press(made, "Bob")
        made.back_side()
        self.assertEqual(labels(made), ["Server address", "Account", "Change picture", "Switch profile"])
        gate.set()
        time.sleep(0.05)
        self.assertEqual(labels(made), ["Server address", "Account", "Change picture", "Switch profile"])
        self.assertEqual(made.getProperty("side.note"), "")

    def test_a_real_session_expiry_is_still_raised_for_the_page_to_sign_out(self):
        made = self.profiles(switch_profile=ApiError(401, "err.notSignedIn", "No"))
        made.client.answers["switch_profile"] = ApiError(401, "err.notSignedIn", "No")
        fake_kodi.Dialog.answers[:] = ["1111"]
        press(made, "Bob")
        self.assertTrue(until(lambda: made.session.left == "auth"))


class AccountActionsTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()
        fake_kodi.Dialog.answers.clear()
        fake_kodi.Dialog.asked.clear()

    def profile_answers(self, **more):
        return dict(PROFILE_ANSWER, canAdd=True, canRemove=True, **more)

    def profiles(self, **answers):
        profile_answer = answers.pop("profiles", self.profile_answers())
        made = page(profiles=profile_answer, **answers)
        open_settings(made)
        press(made, "Account")
        press(made, "Switch profile")
        self.assertTrue(until(lambda: "Ada" in labels(made)))
        return made

    def test_add_account_is_last_only_when_the_server_allows_it_and_the_account_is_not_a_child(self):
        made = self.profiles()
        self.assertEqual(labels(made)[-1], "Add account")

        child = page(profiles=self.profile_answers(), me={**ACCOUNT, "child": True})
        open_settings(child)
        press(child, "Account")
        press(child, "Switch profile")
        self.assertTrue(until(lambda: "Ada" in labels(child)))
        self.assertNotIn("Add account", labels(child))

        made = page(profiles=dict(PROFILE_ANSWER, canAdd=False))
        open_settings(made)
        press(made, "Account")
        press(made, "Switch profile")
        self.assertTrue(until(lambda: "Ada" in labels(made)))
        self.assertNotIn("Add account", labels(made))

    def test_add_account_pairs_in_a_staging_client_and_only_adopts_it_after_approval(self):
        class Stage:
            def me(self):
                return {"id": "bob", "username": "Bob"}

        class Cancelled:
            calls = []

            def __init__(self, *args, **kwargs):
                self.client = kwargs["client"]
                self.done, self.error = False, None
                Cancelled.calls.append(self)

            def doModal(self):
                pass

        class Approved(Cancelled):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.done = True

        stage = Stage()
        with mock.patch("lib.pairing.Pairing", Cancelled):
            made = self.profiles(staged_for_add=lambda: stage, adopt=ApiError(500, "x", "No"))
            press(made, "Add account")
        self.assertIs(Cancelled.calls[-1].client, stage)
        self.assertEqual(made.session.left, None)
        self.assertNotIn("adopt", [call[0] for call in made.client.asked])

        with mock.patch("lib.pairing.Pairing", Approved):
            made = self.profiles(staged_for_add=lambda: stage, adopt=None)
            press(made, "Add account")
            self.assertTrue(until(lambda: made.session.left == "profile"))
        asked(made, ("adopt", stage))

    def test_menu_removing_an_unlocked_account_uses_the_tv_question_then_refreshes_the_list(self):
        removed = []
        listed = [dict(one, unlock="none") if one["id"] == "bob" else one for one in PROFILE_ANSWER["profiles"]]

        def profiles():
            return {"profiles": [one for one in listed if one["id"] not in removed],
                    "canAdd": True, "canRemove": True}

        def forget(own, pin, password):
            removed.append(own)
            return {"status": "ok"}

        made = self.profiles(profiles=profiles, forget_profile=forget)
        made.getControl(90).selectItem(1)
        made.onAction(Action(117))
        self.assertEqual(labels(made), ["Remove"])
        press(made, "Remove")
        self.assertEqual(labels(made), ["Back to profiles", "Remove"])
        self.assertEqual(made.getProperty("side.note"),
                         "Remove Bob from this device? They can sign in here again later.")
        press(made, "Remove")
        asked(made, ("forget_profile", "bob", None, None))
        self.assertTrue(until(lambda: "Ada" in labels(made) and "Bob" not in labels(made)))

    def test_removing_a_pin_or_password_profile_asks_the_same_way_as_the_tv(self):
        for name, asked_as, secret in (
            ("Bob", ("numeric", 0, "Remove Bob", "", True), "2468"),
            ("Cara", ("input", "Remove Cara", xbmcgui.ALPHANUM_HIDE_INPUT), "word"),
        ):
            fake_kodi.Dialog.asked.clear()
            made = self.profiles(forget_profile={"status": "ok"})
            made.getControl(90).selectItem(labels(made).index(name))
            made.onAction(Action(117))
            fake_kodi.Dialog.answers[:] = [secret]
            press(made, "Remove")
            self.assertEqual(fake_kodi.Dialog.asked[-1], asked_as)
            asked(made, ("forget_profile", name.lower(),
                         secret if name == "Bob" else None,
                         secret if name == "Cara" else None))

    def test_a_locked_pin_moves_to_the_password_prompt_and_its_error_words_stay_on_the_list(self):
        outcomes = [{"status": "locked"}, {"status": "password"}]
        made = self.profiles(forget_profile=lambda *args: outcomes.pop(0))
        made.getControl(90).selectItem(labels(made).index("Bob"))
        made.onAction(Action(117))
        fake_kodi.Dialog.answers[:] = ["1234", "word"]
        press(made, "Remove")
        self.assertTrue(until(lambda: ("forget_profile", "bob", None, "word") in made.client.asked))
        self.assertEqual(fake_kodi.Dialog.asked[-1], ("input", "Remove Bob", xbmcgui.ALPHANUM_HIDE_INPUT))
        self.assertEqual(made.getProperty("side.note").strip(), "Wrong username or password.")

    def test_avatar_picker_uses_the_server_presets_and_changes_the_rail_at_once(self):
        with tempfile.TemporaryDirectory() as folder:
            media = Path(folder) / "resources/skins/Default/media/avatars"
            media.mkdir(parents=True)
            for name in ("cat-face", "dog-face"):
                (media / (name + ".png")).write_bytes(b"png")
            made = page(avatar_presets=["cat-face", "dog-face"],
                        set_avatar={"kind": "preset", "id": "cat-face"})
            with mock.patch("lib.settings.FOLDER", folder), mock.patch("lib.sections.FOLDER", folder):
                open_settings(made)
                press(made, "Account")
                press(made, "Change picture")
                self.assertTrue(until(lambda: labels(made) == ["Use the initial", "cat-face", "dog-face"]))
                self.assertEqual(made.getControl(90).items[1].art["icon"], str(media / "cat-face.png"))
                made.getControl(90).selectItem(1)
                made.onClick(90)
                self.assertTrue(until(lambda: made.session.account.get("avatar") == {
                    "kind": "preset", "id": "cat-face"}))
                self.assertTrue(until(lambda: made.getControl(43).items[0].art.get("avatar") ==
                                      str(media / "cat-face.png")))
        asked(made, ("set_avatar", "cat-face"))

    def test_avatar_failure_keeps_the_picture_and_shows_the_tv_error(self):
        made = page(avatar_presets=["cat-face"], set_avatar=ApiError(0, "unreachable"))
        made.session.account = {"username": "Ada", "avatar": {"kind": "preset", "id": "dog-face"}}
        open_settings(made)
        press(made, "Account")
        press(made, "Change picture")
        self.assertTrue(until(lambda: "cat-face" in labels(made)))
        made.getControl(90).selectItem(1)
        made.onClick(90)
        self.assertTrue(until(lambda: made.getProperty("side.note") ==
                              "The server is not answering. Check the address and that the server is running."))
        self.assertEqual(made.session.account["avatar"]["id"], "dog-face")


class StartupChooserTest(unittest.TestCase):
    def test_an_old_signed_in_session_is_enrolled_with_the_device_before_account_choices(self):
        class Client:
            def __init__(self):
                self.asked = []

            def me(self):
                return {"id": "ada", "username": "Ada", "deviceCredential": False}

            def device_credential(self):
                self.asked.append("device")

        client = Client()
        self.assertIs(app.sign_in(client), True)
        self.assertEqual(client.asked, ["device"])

    def test_an_expired_session_keeps_the_device_cookie_and_asks_who_is_watching(self):
        class Client:
            def __init__(self):
                self.cookies = {"session": "old", "device": "remembered"}
                self.asked = []

            def me(self):
                self.asked.append("me")
                raise ApiError(401, "err.notSignedIn", "Expired")

            def forget_session(self):
                self.cookies.pop("session", None)

            def profiles(self):
                self.asked.append(("profiles", dict(self.cookies)))
                return {"profiles": [{"id": "ada", "username": "Ada"}], "canAdd": True}

        client = Client()
        self.assertEqual(app.sign_in(client), app.CHOOSER)
        self.assertEqual(client.cookies, {"device": "remembered"})
        self.assertEqual(client.asked[-1], ("profiles", {"device": "remembered"}))

    def test_the_chooser_loads_people_and_switches(self):
        answer = {"profiles": [
            {"id": "ada", "username": "Ada", "unlock": "none"},
            {"id": "bob", "username": "Bob", "unlock": "none"},
        ], "canAdd": True, "canRemove": True}
        client = Client(profiles=answer, switch_profile={"status": "ok", "username": "Bob"})
        client.base = "http://box:8090"
        session = PageSession(client)
        chooser = ProfileChooser(session=session)
        chooser.onInit()
        self.assertTrue(until(lambda: "Bob" in labels(chooser)))
        self.assertEqual(chooser.getProperty("side.title"), "Who is watching?")
        press(chooser, "Bob")
        self.assertTrue(until(lambda: session.left == "profile"))

    def test_back_on_the_chooser_leaves_the_add_on(self):
        chooser = ProfileChooser(session=PageSession(Client(profiles=PROFILE_ANSWER)))
        chooser.onInit()
        self.assertTrue(until(lambda: "Bob" in labels(chooser)))
        chooser.onAction(Action(92))
        self.assertEqual(chooser.session.left, "close")

    def test_signing_out_keeps_the_device_only_while_it_remembers_other_people(self):
        for answer, kept in (({"remaining": 2}, True), (None, False), (ApiError(0, "unreachable"), True)):
            client = ApiClient("http://nas:8090")
            client._cookies = {"stremio_offline_session": "s", "stremio_offline_device": "d"}
            with mock.patch.object(client, "sign_out", side_effect=answer if isinstance(answer, Exception) else None,
                                   return_value=answer), mock.patch.object(app.shutil, "rmtree"):
                app.sign_out(client)
            self.assertFalse(client.signed_in)
            self.assertEqual("stremio_offline_device" in client._cookies, kept)

    def test_the_chooser_can_sign_the_whole_device_out_when_the_server_allows_it(self):
        answer = {"profiles": [{"id": "ada", "username": "Ada", "unlock": "none"}],
                  "canAdd": True, "canRemove": True, "canSignOut": True}
        signed_out = []
        client = Client(profiles=answer, sign_out=lambda device=False: signed_out.append(device))
        client.base = "http://box:8090"
        session = PageSession(client)
        chooser = ProfileChooser(session=session)
        chooser.onInit()
        self.assertTrue(until(lambda: "Sign out of all accounts on this device" in labels(chooser)))
        press(chooser, "Sign out of all accounts on this device")
        self.assertTrue(until(lambda: session.left == "auth"))
        self.assertEqual(signed_out, [True])
        self.assertIn(("forget",), client.asked)


class ApiContractTest(unittest.TestCase):
    class Stub(ApiClient):
        def __init__(self, answer=None, error=None):
            super().__init__("http://box:8090")
            self.answer, self.error, self.calls = answer, error, []

        def json(self, path, body=None, method=None, timeout=None, rotate=False):
            self.calls.append((path, body, method))
            if self.error:
                raise self.error
            return self.answer

    def test_settings_writes_are_one_field_patch_requests(self):
        client = self.Stub(answer={"hideSpoilers": False})
        client.update_settings({"hideSpoilers": False})
        self.assertEqual(client.calls, [("/api/settings", {"hideSpoilers": False}, "PATCH")])

    def test_profile_credentials_have_the_tv_body_and_expected_401s_are_outcomes(self):
        client = self.Stub(error=ApiError(401, "err.badPin"))
        self.assertEqual(client.switch_profile("bob", pin="2468"), {"status": "pin"})
        self.assertEqual(client.calls[-1], ("/api/profiles/switch", {"id": "bob", "pin": "2468"}, None))

        client.error = ApiError(401, "err.badCredentials")
        self.assertEqual(client.switch_profile("cara", password="word"), {"status": "password"})
        self.assertEqual(client.calls[-1], ("/api/profiles/switch", {"id": "cara", "password": "word"}, None))

        client.error = ApiError(429, "err.tooManyAttempts", data={"seconds": 12}, retry_after=12)
        self.assertEqual(client.switch_profile("bob", pin="1"), {"status": "wait", "seconds": 12})

        client.error = ApiError(401, "err.notSignedIn")
        with self.assertRaises(ApiError) as caught:
            client.switch_profile("bob", pin="1")
        self.assertEqual(caught.exception.status, 401)

    def test_a_rotated_cookie_is_a_switch_even_when_the_body_is_lost(self):
        class LostBody(self.Stub):
            def json(self, path, body=None, method=None, timeout=None, rotate=False):
                self.calls.append((path, body, method))
                self._cookies = {"stremio_offline_session": "new-person"}
                raise ApiError(0, "unreachable")

        client = LostBody()
        client._cookies = {"stremio_offline_session": "old-person"}
        self.assertEqual(client.switch_profile("bob", pin="2468"), {"status": "ok", "username": ""})

    def test_account_changes_use_the_profile_avatar_and_device_routes(self):
        client = self.Stub(answer=None)
        self.assertEqual(client.forget_profile("bob"), {"status": "ok"})
        self.assertEqual(client.calls[-1], ("/api/profiles/forget", {"id": "bob"}, None))

        for error, expected in (
            (ApiError(401, "err.badPin"), {"status": "pin"}),
            (ApiError(401, "err.badCredentials"), {"status": "password"}),
            (ApiError(403, "err.pinLocked"), {"status": "locked"}),
            (ApiError(404, "err.profileUnavailable"), {"status": "unavailable"}),
            (ApiError(429, "err.tooManyAttempts", data={"seconds": 7}), {"status": "wait", "seconds": 7}),
        ):
            client.error = error
            self.assertEqual(client.forget_profile("bob", pin="1"), expected)
        client.error = None
        client.answer = {"presets": ["cat-face", "dog-face"]}
        self.assertEqual(client.avatar_presets(), ["cat-face", "dog-face"])
        self.assertEqual(client.calls[-1], ("/api/avatar/presets", None, None))
        client.answer = {"avatar": {"kind": "preset", "id": "fox"}}
        self.assertEqual(client.set_avatar("fox"), {"kind": "preset", "id": "fox"})
        self.assertEqual(client.calls[-1], ("/api/auth/avatar", {"preset": "fox"}, "PATCH"))
        client.set_avatar(None)
        self.assertEqual(client.calls[-1], ("/api/auth/avatar", {"preset": None}, "PATCH"))
        client.device_credential()
        self.assertEqual(client.calls[-1], ("/api/auth/device", {}, "POST"))

    def test_adding_an_account_stages_the_device_cookie_and_never_touches_the_saved_session_before_adoption(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "session.json"
            client = ApiClient("http://box:8090", str(file))
            client._cookies = {"stremio_offline_session": "ada", "stremio_offline_device": "this-device"}
            client._save_cookies()
            before = file.read_bytes()
            before_adoption = client._cookie_epoch

            staged = client.staged_for_add()
            self.assertEqual(staged._cookies, {"stremio_offline_device": "this-device"})
            staged._cookies["stremio_offline_session"] = "bob"
            self.assertEqual(file.read_bytes(), before)
            self.assertEqual(client._cookies["stremio_offline_session"], "ada")

            client.adopt(staged)
            self.assertEqual(client._cookies, {
                "stremio_offline_device": "this-device", "stremio_offline_session": "bob"})
            self.assertNotEqual(file.read_bytes(), before)

            class Late:
                @staticmethod
                def get_all(name):
                    return ["stremio_offline_session=revoked-old-session; Path=/"]

            client._keep(Late(), before_adoption)
            self.assertEqual(client._cookies["stremio_offline_session"], "bob")

            client.forget_session()
            self.assertEqual(client._cookies, {"stremio_offline_device": "this-device"})
            self.assertTrue(file.exists())
            self.assertEqual(client.staged_for_add()._cookies, {"stremio_offline_device": "this-device"})

    def test_an_old_session_without_a_device_cookie_cannot_start_a_safe_add(self):
        client = ApiClient("http://box:8090")
        client._cookies = {"stremio_offline_session": "ada"}
        self.assertIsNone(client.staged_for_add())


if __name__ == "__main__":
    unittest.main()
