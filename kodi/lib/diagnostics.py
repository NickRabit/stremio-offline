"""The page a person can photograph and send back."""

import platform
import sys

import xbmc

from . import model
from .shell import ADDON, audio_settings, facts


def memory():
    try:
        with open("/proc/self/status", encoding="utf-8") as file:
            return next("%d MB" % (int(line.split()[1]) // 1024) for line in file if line.startswith("VmRSS"))
    except (OSError, StopIteration):
        return "?"


def diagnostics(pictures):
    settings = audio_settings()
    lines = [
        ("add-on", ADDON.getAddonInfo("version")), ("Kodi", xbmc.getInfoLabel("System.BuildVersion")),
        ("Python", sys.version.split()[0]), ("system", "%s %s" % (platform.system(), platform.machine())),
        ("screen", xbmc.getInfoLabel("System.ScreenResolution")), ("frames per second", xbmc.getInfoLabel("System.FPS")),
        ("memory", memory()), ("pictures", pictures),
        ("passthrough", ", ".join(model.capabilities(settings)["audioPassthrough"]) or "off"),
    ]
    return "\n".join("%s: %s" % line for line in lines + sorted(facts.items()))
