"""Choices kept on this device, and the source order they produce."""

import json
import os
import threading

FIXED = ("size-desc", "size-asc", "addon")
LOCK = threading.Lock()


class DevicePreferences:
    """A small JSON file beside the add-on's session."""

    def __init__(self, path=None):
        self.path = path

    def _read(self):
        if not self.path or not os.path.exists(self.path):
            return {}
        try:
            with open(self.path, encoding="utf-8") as file:
                saved = json.load(file)
        except (OSError, ValueError):
            return {}
        if not isinstance(saved, dict):
            return {}
        return {str(key): value for key, value in saved.items() if isinstance(value, str)}

    def get(self, key):
        with LOCK:
            value = self._read().get(key)
        return value if isinstance(value, str) and value.strip() else None

    def set(self, key, value):
        with LOCK:
            values = self._read()
            if value is None or not str(value).strip():
                values.pop(key, None)
            else:
                values[key] = str(value).strip()
            if not self.path:
                return
            folder = os.path.dirname(self.path)
            if folder:
                os.makedirs(folder, exist_ok=True)
            part = self.path + ".part"
            with open(part, "w", encoding="utf-8") as file:
                json.dump(values, file)
            os.replace(part, self.path)


def _sort(value):
    """The wire value when it names a rule or a fixed order; None for the first-rule value."""
    text = str(value or "")
    if text.startswith("rule:") and len(text) > 5:
        return text
    if text in FIXED:
        return text
    return None


def _applicable(value, profiles):
    value = _sort(value)
    if value is None:
        return None
    if value.startswith("rule:") and profiles and value[5:] not in profiles:
        return None
    return value


def effective_order(account, account_away, device, device_away, profiles, away):
    """The wire source order for playback, following the TV's Streams.effectiveOrders."""
    ids = [str(one) for one in profiles if one]
    home = _applicable(device, ids) or _sort(account) or ("rule:" + ids[0] if ids else "")
    if away:
        return _applicable(device_away, ids) or _applicable(account_away, ids) or home
    return home
