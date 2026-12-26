import xml.etree.ElementTree as ElementTree
import re
import unittest
from unittest import mock

from . import fake_kodi

fake_kodi.install()

from lib import overlay, shell  # noqa: E402
from skin import overlay as skin  # noqa: E402


class Action:
    def __init__(self, code):
        self.code = code

    def getId(self):
        return self.code


class OverlayTest(unittest.TestCase):
    def make(self):
        commands, sent = [], []
        made = overlay.Overlay("stremio-overlay.xml", "folder", "Default", "1080i",
                               command=lambda kind, value=None: commands.append((kind, value)))
        real = overlay.xbmc.executebuiltin
        overlay.xbmc.executebuiltin = sent.append
        self.addCleanup(setattr, overlay.xbmc, "executebuiltin", real)
        return made, commands, sent

    def test_ok_and_back_are_actions_not_player_keys(self):
        made, commands, sent = self.make()
        made.present_skip("Skip intro")
        made.onAction(Action(overlay.SELECT))
        made.onAction(Action(overlay.BACK))
        self.assertEqual(commands, [("select", None), ("back", None)])
        self.assertEqual(sent, [])
        self.assertTrue(made._shown)

    def test_another_key_closes_the_skip_button_and_reaches_the_player(self):
        made, commands, sent = self.make()
        made.present_skip("Skip intro")
        made.onAction(Action(2))
        self.assertFalse(made._shown)
        self.assertEqual(commands, [("action", "StepForward")])
        self.assertEqual(sent, ["Action(StepForward)"])

    def test_a_player_key_is_not_sent_twice(self):
        for present in ("present_skip", "present_next"):
            made, commands, sent = self.make()
            getattr(made, present)(*(("Skip",) if present == "present_skip" else ("Next", 5)))
            for code in (12, 13, 79, 229):
                made.onAction(Action(code))
            self.assertEqual(sent, [])

    def test_the_next_card_keeps_open_for_a_forwarded_seek(self):
        made, commands, sent = self.make()
        made.present_next("Next", 5)
        made.onAction(Action(1))
        self.assertTrue(made._shown)
        self.assertEqual(commands, [("action", "StepBack")])
        self.assertEqual(sent, ["Action(StepBack)"])

    def test_still_watching_chooses_between_continue_and_stop(self):
        made, commands, sent = self.make()
        made.present_still("Next")
        made.onAction(Action(overlay.SELECT))
        made.onAction(Action(overlay.RIGHT))
        made.onAction(Action(overlay.SELECT))
        self.assertEqual(commands, [("still", "continue"), ("still", "stop")])
        self.assertEqual(sent, [])

    def test_the_play_key_answers_still_watching(self):
        made, commands, sent = self.make()
        made.present_still("Next")
        made.onAction(Action(229))
        self.assertEqual((commands, sent), ([("play", None)], []))

    def test_the_card_after_an_episode_says_how_it_was_answered(self):
        for still, keys, wanted in ((False, [], "timer"), (False, [overlay.SELECT], "chosen"), (False, [overlay.BACK], None),
                                    (False, [2, overlay.SELECT], "chosen"), (True, [229], "chosen"), (True, [2, overlay.SELECT], None)):
            shown = []

            class Pressed(overlay.Overlay):
                def _present(self, mode):
                    super()._present(mode)
                    shown.append(self)
                    for code in keys:
                        self.onAction(Action(code))

            with mock.patch.object(overlay, "Overlay", Pressed):
                self.assertEqual(overlay.ask_next("Next", still, lambda: True), wanted, (still, keys))
            self.assertFalse(shown[0]._shown)
        self.assertIsNone(overlay.ask_next("Next", False, lambda: False))

    def test_a_button_click_and_the_select_action_send_only_once(self):
        made, commands, _ = self.make()
        made.present_next("Next", 5)
        made.onAction(Action(overlay.SELECT))
        made.onClick(1)
        self.assertEqual(commands, [("select", None)])

    def test_hide_is_idempotent_and_clears_the_mode(self):
        made, _, _ = self.make()
        made.present_skip("Skip intro")
        self.assertTrue(made.shown)
        made.hide()
        made.hide()
        self.assertFalse(made.shown)
        self.assertEqual(made.getProperty("overlay.mode"), "")


class OverlaySkinTest(unittest.TestCase):
    def test_the_window_is_a_transparent_dialog_with_the_three_states(self):
        root = ElementTree.fromstring(skin.xml())
        self.assertEqual(root.tag, "window")
        self.assertEqual(root.get("type"), "dialog")
        text = skin.xml()
        for mode in ("skip", "next", "still"):
            self.assertIn("overlay.mode),%s" % mode, text)
        controls = list(root.iter("control"))
        self.assertTrue(any(one.get("type") == "button" for one in controls))

    def test_everything_but_the_hidden_button_is_on_the_screen(self):
        def walk(control, left=0, top=0):
            left += int(control.findtext("left") or 0)
            top += int(control.findtext("top") or 0)
            if control.get("type") != "group" and control.get("id") != "1":
                self.assertLessEqual(left + int(control.findtext("width")), 1920)
                self.assertLessEqual(top + int(control.findtext("height")), 1080)
            for one in control.findall("control"):
                walk(one, left, top)
        for one in ElementTree.fromstring(skin.xml()).find("controls"):
            walk(one)


class ListEndTest(unittest.TestCase):
    def test_no_list_jumps_from_its_last_card_to_the_first(self):
        from skin import base, browse, downloads, home, pair, person, profiles, search, title
        for page in (browse, downloads, home, pair, person, profiles, search, title):
            for one in ElementTree.fromstring(base.stop_at_ends(page.xml())).iter("control"):
                if one.get("type") not in ("list", "panel"):
                    continue
                across = one.get("type") == "list" and one.findtext("orientation") == "horizontal"
                for way in ("onleft", "onright") if across else ("onup", "ondown"):
                    steps = one.findall(way)
                    where = (page.__name__, one.get("id"), way)
                    self.assertTrue([step for step in steps if not step.get("condition")], where)
                    self.assertNotIn(one.get("id"), [step.text for step in steps], where)


class SearchStepsTest(unittest.TestCase):
    def test_the_arrows_visit_every_part_of_the_results_in_the_order_it_is_drawn(self):
        from itertools import combinations
        from skin import search
        order = [(str(own), shown) for own, shown in ((30, None), (search.STRIP, "strip"), (search.PEOPLE, "people"),
                                                      (search.UNIDENTIFIED, "unidentified"), (search.LIST, None))]
        page = {one.get("id"): one for one in ElementTree.fromstring(search.xml()).iter("control") if one.get("id")}
        extra = [shown for _, shown in order if shown]
        for many in range(len(extra) + 1):
            for shown in combinations(extra, many):
                here = [own for own, needs in order if not needs or needs in shown]
                for way, path in (("ondown", here), ("onup", here[::-1])):
                    for at, following in zip(path, path[1:]):
                        self.assertEqual(self.next(page[at], way, shown), following, (way, at, shown))

    def next(self, control, way, shown):
        for step in control.findall(way):
            asked = step.get("condition") or ""
            names = re.findall(r"Property\((\w+)\)", asked)
            if not asked or names and all(name in shown for name in names):
                return step.text


class DrawableTest(unittest.TestCase):
    def test_pictures_kodi_has_no_letters_for_are_left_out(self):
        for said, shown in (("\U0001F3AC Films", "Films"), ("(Fracture) \u00b7 \U0001F39E\uFE0F HD \u00b7 \U0001F50A CS", "(Fracture) \u00b7 HD \u00b7 CS"),
                            ("HD \U0001F1E8\U0001F1FF\U0001F1EC\U0001F1E7", "HD CZ GB"), ("\u2605 8,1 \u2713", "\u2605 8,1"), ("Films  \u2715", "Films  \u00d7"),
                            ("P\u0159\u00edb\u011bh  dvou", "P\u0159\u00edb\u011bh  dvou"), ("\U0001F468\u200D\U0001F469\u200D\U0001F467 Rodina\n\u26A1 Rychle", "Rodina\nRychle"), ("", ""), (None, None)):
            self.assertEqual(shell.drawable(said), shown)
        item = shell.list_item("\U0001F3AC Films", "\U0001F1E8\U0001F1FF")
        self.assertEqual((item.label, item.label2), ("Films", "CZ"))


class LastMomentTest(unittest.TestCase):
    def ask(self, answer):
        """The person answers during the very last wait of the countdown."""
        made, waits = [], []
        real = overlay.Overlay.__init__

        def init(window, *args, **more):
            made.append(more["command"])
            real(window, *args, **more)

        def sleep(milliseconds):
            waits.append(milliseconds)
            if len(waits) == overlay.NEXT_EPISODE_COUNTDOWN * 10:
                made[0](answer)

        with mock.patch.object(overlay.Overlay, "__init__", init), mock.patch.object(overlay.xbmc, "sleep", sleep, create=True), \
                mock.patch.object(overlay.Overlay, "show", lambda window: None, create=True):
            return overlay.ask_next("\U0001F3AC S01E02", False, lambda: True)

    def test_an_answer_in_the_last_moment_of_the_countdown_still_counts(self):
        self.assertIsNone(self.ask("back"))
        self.assertEqual(self.ask("select"), "chosen")
        self.assertEqual(self.ask("action"), "timer")


class ConditionTest(unittest.TestCase):
    def test_conditions_group_with_the_brackets_kodi_knows(self):
        from skin import browse, downloads, home, pair, person, profiles, search, title
        for page in (browse, downloads, home, pair, person, profiles, search, title, skin):
            for one in ElementTree.fromstring(page.xml()).iter("visible"):
                self.assertNotRegex(one.text or "", r"(^|[!+|\[]\s*)\(", page.__name__)


if __name__ == "__main__":
    unittest.main()
