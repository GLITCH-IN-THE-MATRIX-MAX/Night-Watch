"""Canonical payload identity for duplicate detection.

Assumption A3: two deliveries of the same seq are "the same payload" when the whole event
compares equal **minus `received_at`**, which the network varies on every copy.
"""

from __future__ import annotations

import json
from typing import Any


def canonical_payload(event: dict[str, Any]) -> str:
    """Canonical JSON of an event, with `received_at` removed.

    Sorted keys and tight separators make the string stable; `ensure_ascii=False` keeps Bangla
    text intact.  Ints and floats serialise differently (100 vs 100.0), so a type change is a
    payload change, which is what we want.
    """
    stripped = {key: value for key, value in event.items() if key != "received_at"}
    return json.dumps(stripped, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
