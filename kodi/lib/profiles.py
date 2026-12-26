"""The startup chooser for a device whose session expired but still remembers people."""

from .page import Page
from .settings import SettingsMixin
from .shell import BACK, tv


class ProfileChooser(SettingsMixin, Page):
    SKIN = "stremio-profiles.xml"

    def start(self):
        self._settings_epoch += 1
        root = self.open_side(tv("profiles_who_is_watching"), None)
        root.chooser = True
        self._load_profiles(self._settings_epoch, root, root)

    def onAction(self, action):
        if action.getId() in BACK and len(self._menus) <= 1:
            self.session.leave("close")
            return
        super().onAction(action)
