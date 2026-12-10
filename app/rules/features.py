"""Feature computation over the night's history.

History is every valid, non-duplicate event already processed in this session, in seq order,
whatever decision it got.  See SPEC_REFERENCE.md section 10.
"""

from __future__ import annotations

from typing import Any

from app.models import Event
from app.rules.keywords import (
    AGG_COUNT,
    AGG_DISTINCT,
    AGG_LATEST,
    AGG_MAX,
    AGG_MINS_SINCE,
    AGG_SUM,
    FILTER_AMOUNT_GE_10000,
    FILTER_AMOUNT_LE_100,
    FILTER_FIRST_SEEN_NULL,
    FILTER_SUCCESS_FALSE,
    FILTER_SUCCESS_TRUE,
    FEATURE_REGISTRY,
    FeatureSpec,
    get_path,
)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _type_tag(value: Any) -> str:
    """Distinct counting treats values of different JSON types as different."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, int):
        return "int"
    if isinstance(value, float):
        return "float"
    if isinstance(value, str):
        return "str"
    if isinstance(value, list):
        return "list"
    return "obj"


def _passes_filter(raw: dict[str, Any], filter_name: str | None) -> bool:
    if filter_name is None:
        return True
    if filter_name == FILTER_SUCCESS_FALSE:
        return raw.get("success") is False
    if filter_name == FILTER_SUCCESS_TRUE:
        return raw.get("success") is True
    if filter_name == FILTER_AMOUNT_GE_10000:
        amount = raw.get("amount")
        return _is_int(amount) and amount >= 10000
    if filter_name == FILTER_AMOUNT_LE_100:
        amount = raw.get("amount")
        return _is_int(amount) and amount <= 100
    if filter_name == FILTER_FIRST_SEEN_NULL:
        # "counterparty.first_seen is null or missing"
        return get_path(raw, "counterparty.first_seen") is None
    raise AssertionError(f"unknown filter {filter_name!r}")


def _matches(
    spec: FeatureSpec,
    raw: dict[str, Any],
    event_type: str,
    key_value: Any,
) -> bool:
    """Type, group key and filter test for one candidate event."""
    if event_type not in spec.event_types:
        return False
    candidate_key = get_path(raw, spec.group_key)
    # A past event with no value at the feature's key never counts.
    if candidate_key is None or candidate_key != key_value:
        return False
    return _passes_filter(raw, spec.filter)


def compute_feature(
    spec: FeatureSpec,
    event: Event,
    history: list[Event],
) -> Any:
    """Compute one feature for ``event``.

    Returns the feature's "none" value (0 or None) when nothing counts, and always None when
    the current event has no value at the feature's group key.
    """
    key_value = get_path(event.raw, spec.group_key)
    if key_value is None:
        # Missing grouping key on the current event -> the feature is missing, not 0.
        return None

    now = event.ts
    lower_bound: int | None = None
    if spec.window_minutes is not None:
        lower_bound = now - spec.window_minutes * 60

    # Candidate events, oldest first.  History holds only already-processed events.
    candidates: list[Event] = []
    for past in history:
        if lower_bound is not None and not (lower_bound <= past.ts <= now):
            continue
        if _matches(spec, past.raw, past.type, key_value):
            candidates.append(past)

    include_current = spec.include_current and _matches(
        spec, event.raw, event.type, key_value
    )

    if spec.agg == AGG_COUNT:
        total = len(candidates) + (1 if include_current else 0)
        return total

    if spec.agg == AGG_SUM:
        total = 0
        for candidate in candidates:
            amount = candidate.raw.get("amount")
            if _is_int(amount):
                total += amount
        if include_current:
            amount = event.raw.get("amount")
            if _is_int(amount):
                total += amount
        return total

    if spec.agg == AGG_MAX:
        amounts: list[int] = []
        for candidate in candidates:
            amount = candidate.raw.get("amount")
            if _is_int(amount):
                amounts.append(amount)
        if include_current:
            amount = event.raw.get("amount")
            if _is_int(amount):
                amounts.append(amount)
        return max(amounts) if amounts else None

    if spec.agg == AGG_DISTINCT:
        assert spec.value_path is not None
        seen: set[tuple[str, Any]] = set()
        for candidate in candidates:
            value = get_path(candidate.raw, spec.value_path)
            if value is not None:
                seen.add((_type_tag(value), value))
        if include_current:
            value = get_path(event.raw, spec.value_path)
            if value is not None:
                seen.add((_type_tag(value), value))
        return len(seen)

    if spec.agg == AGG_LATEST:
        assert spec.value_path is not None
        if include_current:
            # No latest-value feature includes the current event, but keep the semantics honest.
            return get_path(event.raw, spec.value_path)
        if not candidates:
            return None
        # Take the single latest matching event; do not scan back past a missing value.
        return get_path(candidates[-1].raw, spec.value_path)

    if spec.agg == AGG_MINS_SINCE:
        if not candidates:
            return None
        return (now - candidates[-1].ts) // 60

    raise AssertionError(f"unknown aggregation {spec.agg!r}")


def compute_feature_by_name(name: str, event: Event, history: list[Event]) -> Any:
    spec = FEATURE_REGISTRY.get(name)
    if spec is None:
        return None
    return compute_feature(spec, event, history)
