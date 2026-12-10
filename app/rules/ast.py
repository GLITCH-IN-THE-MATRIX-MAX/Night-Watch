"""Strict evaluation of compiled conditions (SPEC_REFERENCE.md section 8.2).

The one rule that governs everything here: for every operator except ``is_missing``, a leaf is
**false** when the fact is missing, null, or of a type the operator or value does not accept —
including ``neq`` and ``not_in``.  A surrounding ``not`` then turns that false into true, and
that is intended.
"""

from __future__ import annotations

import unicodedata
from typing import Any, Callable

from app.models import NUMERIC_OPS


def is_int(value: Any) -> bool:
    """JSON integer, and booleans are not integers."""
    return isinstance(value, int) and not isinstance(value, bool)


def same_type(a: Any, b: Any) -> bool:
    """Do two JSON values have the same JSON type?  bool is never a number."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool)
    if isinstance(a, int) and isinstance(b, int):
        return True
    return type(a) is type(b)


def nfc_lower(text: str) -> str:
    """Unicode NFC normalisation then case folding, applied to both sides of contains_any."""
    return unicodedata.normalize("NFC", text).lower()


def eval_leaf(fact_value: Any, op: str, value: Any) -> bool:
    """Evaluate one `{fact, op, value}` leaf."""
    if op == "is_missing":
        return fact_value is None

    if fact_value is None:
        return False

    if op == "eq":
        return same_type(fact_value, value) and fact_value == value

    if op == "neq":
        return same_type(fact_value, value) and fact_value != value

    if op in NUMERIC_OPS:
        if not (is_int(fact_value) and is_int(value)):
            return False
        if op == "gt":
            return fact_value > value
        if op == "gte":
            return fact_value >= value
        if op == "lt":
            return fact_value < value
        return fact_value <= value

    if op in ("in", "not_in"):
        if not isinstance(value, list):
            return False
        hit = any(same_type(fact_value, element) and fact_value == element for element in value)
        return hit if op == "in" else not hit

    if op == "contains_any":
        if not isinstance(fact_value, str) or not isinstance(value, list):
            return False
        haystack = nfc_lower(fact_value)
        return any(
            isinstance(element, str) and nfc_lower(element) in haystack for element in value
        )

    # An operator outside the table can never be produced by our compiler.
    return False


def eval_condition(condition: Any, lookup: Callable[[str], Any]) -> bool:
    """Evaluate a condition tree.  ``lookup`` resolves a keyword to its value or None."""
    if not isinstance(condition, dict):
        return False

    if "fact" in condition:
        return eval_leaf(lookup(condition["fact"]), condition.get("op", ""), condition.get("value"))

    if "all" in condition:
        children = condition["all"]
        if not isinstance(children, list):
            return False
        # An empty `all` is true.
        return all(eval_condition(child, lookup) for child in children)

    if "any" in condition:
        children = condition["any"]
        if not isinstance(children, list):
            return False
        # An empty `any` is false.
        return any(eval_condition(child, lookup) for child in children)

    if "not" in condition:
        return not eval_condition(condition["not"], lookup)

    return False


def collect_facts(condition: Any, into: list[str] | None = None) -> list[str]:
    """Every keyword the condition reads, in first-appearance order (depth first)."""
    if into is None:
        into = []
    if not isinstance(condition, dict):
        return into

    if "fact" in condition:
        keyword = condition["fact"]
        if isinstance(keyword, str) and keyword not in into:
            into.append(keyword)
        return into

    for group in ("all", "any"):
        if group in condition and isinstance(condition[group], list):
            for child in condition[group]:
                collect_facts(child, into)
            return into

    if "not" in condition:
        collect_facts(condition["not"], into)

    return into


def condition_depth(condition: Any) -> int:
    """Nesting depth, used to keep compiled rules inside the 5-level guarantee."""
    if not isinstance(condition, dict):
        return 0
    if "fact" in condition:
        return 1
    for group in ("all", "any"):
        children = condition.get(group)
        if isinstance(children, list):
            return 1 + max((condition_depth(child) for child in children), default=0)
    if "not" in condition:
        return 1 + condition_depth(condition["not"])
    return 0
