import xml.etree.ElementTree as ElementTree
import unittest
from unittest import mock

from . import fake_kodi

fake_kodi.install()

from lib import overlay  # noqa: E402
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


class ConditionTest(unittest.TestCase):
    def test_conditions_group_with_the_brackets_kodi_knows(self):
        from skin import browse, downloads, home, pair, person, profiles, search, title
        for page in (browse, downloads, home, pair, person, profiles, search, title, skin):
            for one in ElementTree.fromstring(page.xml()).iter("visible"):
                self.assertNotRegex(one.text or "", r"(^|[!+|\[]\s*)\(", page.__name__)


if __name__ == "__main__":
    unittest.main()
