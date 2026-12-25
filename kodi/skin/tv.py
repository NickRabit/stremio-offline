"""Shared Android TV colours, icons and texts for skin generation."""

import json
from pathlib import Path

_data = json.loads(Path(__file__).with_name("tv.json").read_text(encoding="utf-8"))

COLORS = _data["colors"]
ICONS = _data["icons"]
STRINGS = _data["strings"]
