"""Built-in facts and the fact resolver used during rule evaluation.

Facts are computed only for events that reach step 4 of the pipeline.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from app.models import (
    BENEFICIARY_ADD,
    Event,
    MFS_CASHOUT,
    MONEY_OUT,
    TRANSFER,
)
from app.rules.features import compute_feature
from app.rules.keywords import (
    EVENT_FIELD_KEYWORDS,
    FEATURE_REGISTRY,
    REPORTABLE_KEYWORDS,
    get_path,
)
from app.timeparse import dhaka_date, dhaka_hour, parse_date

#: Money-out events that carry a `geo` field.
GEO_EVENTS = frozenset({TRANSFER, MFS_CASHOUT})

_MISSING = object()


@dataclass(slots=True)
class FactContext:
    """Everything a built-in fact may read, pulled out of the session."""

    #: Available balance of the event's account just before this event.
    balance_before: int | None
    #: Payees an analyst has confirmed as fraudsters in this session.
    fraud_payees: frozenset[str]
    #: Processed events of this night, in seq order, excluding the current one.
    history: list[Event] = field(default_factory=list)


def _compute_builtin(name: str, event: Event, ctx: FactContext) -> Any:
    raw = event.raw
    is_money_out = event.type in MONEY_OUT

    if name == "account.balance":
        if not is_money_out:
            return None
        return ctx.balance_before

    if name == "txn.hour":
        if not is_money_out:
            return None
        return dhaka_hour(event.ts)

    if name == "txn.geo_is_home":
        # Money-out events that carry a geo; missing on CARD_TXN and BILL_PAY.
        if event.type not in GEO_EVENTS:
            return None
        geo = raw.get("geo")
        home = get_path(raw, "customer.home_geo")
        if geo is None or home is None:
            return None
        return geo == home

    if name == "txn.amount_pct_of_monthly_avg":
        if not is_money_out:
            return None
        amount = raw.get("amount")
        avg = get_path(raw, "customer.avg_monthly_out")
        if not isinstance(amount, int) or isinstance(amount, bool):
            return None
        if not isinstance(avg, int) or isinstance(avg, bool):
            return None
        return (amount * 100) // max(1, avg)

    if name == "counterparty.is_new":
        if event.type != TRANSFER:
            return None
        counterparty = raw.get("counterparty")
        if not isinstance(counterparty, dict):
            return None
        return counterparty.get("first_seen") is None

    if name == "counterparty.first_seen_days":
        if event.type != TRANSFER:
            return None
        first_seen = get_path(raw, "counterparty.first_seen")
        if first_seen is None:
            return None
        try:
            seen_date = parse_date(first_seen)
        except Exception:
            return None
        return (dhaka_date(event.ts) - seen_date).days

    if name == "counterparty.confirmed_fraud":
        if event.type != TRANSFER:
            return None
        payee = get_path(raw, "counterparty.account_id")
        if payee is None:
            return None
        return payee in ctx.fraud_payees

    if name == "counterparty.mins_since_beneficiary_add":
        if event.type != TRANSFER:
            return None
        payee = get_path(raw, "counterparty.account_id")
        customer_id = get_path(raw, "customer.id")
        if payee is None or customer_id is None:
            return None
        latest: Event | None = None
        for past in ctx.history:
            if past.type != BENEFICIARY_ADD:
                continue
            if get_path(past.raw, "customer.id") != customer_id:
                continue
            if get_path(past.raw, "beneficiary.account_id") != payee:
                continue
            latest = past
        if latest is None:
            return None
        return (event.ts - latest.ts) // 60

    return None


class FactResolver:
    """Resolves keywords for one event, computing each at most once."""

    __slots__ = ("event", "ctx", "_cache")

    def __init__(self, event: Event, ctx: FactContext) -> None:
        self.event = event
        self.ctx = ctx
        self._cache: dict[str, Any] = {}

    def lookup(self, keyword: str) -> Any:
        cached = self._cache.get(keyword, _MISSING)
        if cached is not _MISSING:
            return cached
        value = self._compute(keyword)
        self._cache[keyword] = value
        return value

    def _compute(self, keyword: str) -> Any:
        if not isinstance(keyword, str):
            return None

        if keyword.startswith("event."):
            # Only the published paths resolve; event.ts / event.seq / event.received_at and
            # anything else read as missing.
            if keyword not in EVENT_FIELD_KEYWORDS:
                return None
            return get_path(self.event.raw, keyword[len("event.") :])

        spec = FEATURE_REGISTRY.get(keyword)
        if spec is not None:
            return compute_feature(spec, self.event, self.ctx.history)

        if keyword in ("account.balance", "txn.hour", "txn.geo_is_home",
                       "txn.amount_pct_of_monthly_avg", "counterparty.is_new",
                       "counterparty.first_seen_days", "counterparty.confirmed_fraud",
                       "counterparty.mins_since_beneficiary_add"):
            return _compute_builtin(keyword, self.event, self.ctx)

        # A decoy keyword the table does not define: missing, and never computed.
        return None

    def facts_object(self, keywords: tuple[str, ...]) -> dict[str, Any]:
        """The `facts` object: every reportable keyword read by an enabled rule, in order."""
        result: dict[str, Any] = {}
        for keyword in keywords:
            if keyword in REPORTABLE_KEYWORDS:
                result[keyword] = self.lookup(keyword)
        return result
