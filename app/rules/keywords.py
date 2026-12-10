"""The complete keyword table: 36 event fields, 8 built-in facts, 49 features.

A rule may only read what this table defines.  Anything else is a decoy and reads as a
missing fact (SPEC_REFERENCE.md sections 8.4, 9, 10, 11).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from app.models import (
    BILL_PAY,
    CARD_TXN,
    DEVICE_CHANGE,
    LOGIN,
    MFS_CASHOUT,
    OUT4,
    PASSWORD_RESET,
    SIM_SWAP,
    TRANSFER,
)

# --------------------------------------------------------------------------------------
# 1. Event fields (36) -- readable by rules, never echoed in `facts`
# --------------------------------------------------------------------------------------

EVENT_FIELD_KEYWORDS: frozenset[str] = frozenset(
    {
        "event.type",
        "event.amount",
        "event.account_id",
        "event.customer.id",
        "event.customer.segment",
        "event.customer.age_band",
        "event.customer.account_age_days",
        "event.customer.last_active_days",
        "event.customer.avg_monthly_out",
        "event.customer.home_geo",
        "event.geo",
        "event.device_id",
        "event.rail",
        "event.memo",
        "event.counterparty.account_id",
        "event.counterparty.bank",
        "event.counterparty.name",
        "event.counterparty.first_seen",
        "event.agent_id",
        "event.card_id",
        "event.merchant.id",
        "event.merchant.category",
        "event.merchant.country",
        "event.entry_mode",
        "event.biller_category",
        "event.source",
        "event.source_country",
        "event.success",
        "event.old_device_id",
        "event.new_device_id",
        "event.method",
        "event.beneficiary.account_id",
        "event.beneficiary.bank",
        "event.beneficiary.name",
        "event.ref_seq",
        "event.verdict",
    }
)
assert len(EVENT_FIELD_KEYWORDS) == 36

# --------------------------------------------------------------------------------------
# 2. Built-in facts (8)
# --------------------------------------------------------------------------------------

BUILTIN_FACT_KEYWORDS: tuple[str, ...] = (
    "account.balance",
    "txn.hour",
    "txn.geo_is_home",
    "txn.amount_pct_of_monthly_avg",
    "counterparty.is_new",
    "counterparty.first_seen_days",
    "counterparty.confirmed_fraud",
    "counterparty.mins_since_beneficiary_add",
)
assert len(BUILTIN_FACT_KEYWORDS) == 8

# --------------------------------------------------------------------------------------
# 3. Features (49)
# --------------------------------------------------------------------------------------

# Aggregations
AGG_COUNT = "count"
AGG_DISTINCT = "distinct"
AGG_SUM = "sum"
AGG_MAX = "max"
AGG_LATEST = "latest"
AGG_MINS_SINCE = "mins_since"

# Declarative filters
FILTER_NONE = None
FILTER_SUCCESS_FALSE = "success_false"
FILTER_SUCCESS_TRUE = "success_true"
FILTER_AMOUNT_GE_10000 = "amount_ge_10000"
FILTER_AMOUNT_LE_100 = "amount_le_100"
FILTER_FIRST_SEEN_NULL = "first_seen_null"

# Group keys (dotted paths into the raw event)
KEY_ACCOUNT = "account_id"
KEY_CUSTOMER = "customer.id"
KEY_DEVICE = "device_id"
KEY_CARD = "card_id"
KEY_COUNTERPARTY = "counterparty.account_id"


@dataclass(frozen=True, slots=True)
class FeatureSpec:
    """One row of the feature table."""

    name: str
    agg: str
    event_types: frozenset[str]
    group_key: str
    window_minutes: int | None  # None == "All" (no window)
    include_current: bool
    none_value: Any  # 0 for counts/sums, None for max/latest/mins-since
    filter: str | None = None
    #: For AGG_DISTINCT: the dotted path whose distinct values are counted.
    #: For AGG_LATEST: the dotted path whose value is taken from the latest matching event.
    value_path: str | None = None


def _f(
    name: str,
    agg: str,
    types: set[str] | frozenset[str],
    group_key: str,
    window: int | None,
    include_current: bool,
    none_value: Any,
    filter: str | None = None,
    value_path: str | None = None,
) -> FeatureSpec:
    return FeatureSpec(
        name=name,
        agg=agg,
        event_types=frozenset(types),
        group_key=group_key,
        window_minutes=window,
        include_current=include_current,
        none_value=none_value,
        filter=filter,
        value_path=value_path,
    )


_FEATURE_LIST: list[FeatureSpec] = [
    # 1
    _f("f.agents_90m", AGG_DISTINCT, {MFS_CASHOUT}, KEY_ACCOUNT, 90, True, 0, value_path="agent_id"),
    # 2
    _f("f.bills_20m", AGG_COUNT, {BILL_PAY}, KEY_ACCOUNT, 20, False, 0),
    # 3-5, 8 -- card payment counts of the same card
    _f("f.card_30m", AGG_COUNT, {CARD_TXN}, KEY_CARD, 30, False, 0),
    _f("f.card_cnt_5m", AGG_COUNT, {CARD_TXN}, KEY_CARD, 5, False, 0),
    _f("f.card_count_10m", AGG_COUNT, {CARD_TXN}, KEY_CARD, 10, False, 0),
    _f("f.card_txn_15m", AGG_COUNT, {CARD_TXN}, KEY_CARD, 15, False, 0),
    # 6-7 -- largest card payment
    _f("f.card_max_120m", AGG_MAX, {CARD_TXN}, KEY_CARD, 120, True, None),
    _f("f.card_max_30m", AGG_MAX, {CARD_TXN}, KEY_CARD, 30, False, None),
    # 9-11 -- MFS cash-outs
    _f("f.cash_count_60m", AGG_COUNT, {MFS_CASHOUT}, KEY_CUSTOMER, 60, False, 0),
    _f("f.cash_max_45m", AGG_MAX, {MFS_CASHOUT}, KEY_ACCOUNT, 45, False, None),
    _f("f.cashouts_10m", AGG_COUNT, {MFS_CASHOUT}, KEY_ACCOUNT, 10, False, 0),
    # 12 -- distinct senders to this payee (includes current)
    _f(
        "f.cp_senders_30m",
        AGG_DISTINCT,
        {TRANSFER},
        KEY_COUNTERPARTY,
        30,
        True,
        0,
        value_path="account_id",
    ),
    # 13
    _f("f.cust_amt_60m", AGG_SUM, {TRANSFER, LOGIN}, KEY_CUSTOMER, 60, False, 0),
    # 14
    _f(
        "f.dev_big_60m",
        AGG_COUNT,
        {TRANSFER, MFS_CASHOUT},
        KEY_DEVICE,
        60,
        False,
        0,
        filter=FILTER_AMOUNT_GE_10000,
    ),
    # 15
    _f(
        "f.dev_fail_30m",
        AGG_COUNT,
        {LOGIN},
        KEY_DEVICE,
        30,
        False,
        0,
        filter=FILTER_SUCCESS_FALSE,
    ),
    # 16
    _f(
        "f.dev_people_60m",
        AGG_DISTINCT,
        {LOGIN, TRANSFER},
        KEY_DEVICE,
        60,
        False,
        0,
        value_path="customer.id",
    ),
    # 17
    _f(
        "f.devices_60m",
        AGG_DISTINCT,
        {LOGIN},
        KEY_CUSTOMER,
        60,
        False,
        0,
        value_path="device_id",
    ),
    # 18
    _f(
        "f.failed_25m",
        AGG_COUNT,
        {LOGIN},
        KEY_CUSTOMER,
        25,
        False,
        0,
        filter=FILTER_SUCCESS_FALSE,
    ),
    # 23-25, 32 -- latest-value features
    _f("f.last_memo", AGG_LATEST, {TRANSFER}, KEY_ACCOUNT, None, False, None, value_path="memo"),
    _f(
        "f.last_out_memo",
        AGG_LATEST,
        {TRANSFER, MFS_CASHOUT},
        KEY_ACCOUNT,
        None,
        False,
        None,
        value_path="memo",
    ),
    _f(
        "f.last_reset_method",
        AGG_LATEST,
        {PASSWORD_RESET},
        KEY_CUSTOMER,
        None,
        False,
        None,
        value_path="method",
    ),
    _f(
        "f.new_device",
        AGG_LATEST,
        {DEVICE_CHANGE},
        KEY_CUSTOMER,
        None,
        False,
        None,
        value_path="new_device_id",
    ),
    # 26-31 -- minutes since latest
    _f("f.mins_since_device_change", AGG_MINS_SINCE, {DEVICE_CHANGE}, KEY_CUSTOMER, None, False, None),
    _f(
        "f.mins_since_fail",
        AGG_MINS_SINCE,
        {LOGIN},
        KEY_CUSTOMER,
        None,
        False,
        None,
        filter=FILTER_SUCCESS_FALSE,
    ),
    _f(
        "f.mins_since_login",
        AGG_MINS_SINCE,
        {LOGIN},
        KEY_CUSTOMER,
        None,
        False,
        None,
        filter=FILTER_SUCCESS_TRUE,
    ),
    _f("f.mins_since_out", AGG_MINS_SINCE, OUT4, KEY_ACCOUNT, None, False, None),
    _f("f.mins_since_reset", AGG_MINS_SINCE, {PASSWORD_RESET}, KEY_CUSTOMER, None, False, None),
    _f("f.mins_since_sim_swap", AGG_MINS_SINCE, {SIM_SWAP}, KEY_CUSTOMER, None, False, None),
    # 33 -- outgoing payment count, 60 minutes
    _f("f.out_cnt_60m", AGG_COUNT, OUT4, KEY_ACCOUNT, 60, False, 0),
    # 39 -- sum to new payees
    _f(
        "f.out_new_sum_90m",
        AGG_SUM,
        {TRANSFER},
        KEY_ACCOUNT,
        90,
        False,
        0,
        filter=FILTER_FIRST_SEEN_NULL,
    ),
    # 40 -- outgoing sum including the current event
    _f("f.out_sum_30m_inc", AGG_SUM, OUT4, KEY_ACCOUNT, 30, True, 0),
    # 45-47 -- distinct senders to this payee
    _f(
        "f.payers_60m",
        AGG_DISTINCT,
        {TRANSFER},
        KEY_COUNTERPARTY,
        60,
        False,
        0,
        value_path="account_id",
    ),
    _f(
        "f.senders_15m",
        AGG_DISTINCT,
        {TRANSFER},
        KEY_COUNTERPARTY,
        15,
        True,
        0,
        value_path="account_id",
    ),
    _f(
        "f.senders_to_cp_60m",
        AGG_DISTINCT,
        {TRANSFER},
        KEY_COUNTERPARTY,
        60,
        True,
        0,
        value_path="account_id",
    ),
    # 48
    _f(
        "f.small_card_10m",
        AGG_COUNT,
        {CARD_TXN},
        KEY_CARD,
        10,
        False,
        0,
        filter=FILTER_AMOUNT_LE_100,
    ),
    # 49
    _f("f.tr_max_60m", AGG_MAX, {TRANSFER}, KEY_ACCOUNT, 60, False, None),
]

# 19-22 -- failed logins of the customer, templated windows.  Only these N exist.
FAILED_LOGIN_WINDOWS: tuple[int, ...] = (20, 30, 45, 60)
for _n in FAILED_LOGIN_WINDOWS:
    _FEATURE_LIST.append(
        _f(
            f"f.failed_logins_{_n}m",
            AGG_COUNT,
            {LOGIN},
            KEY_CUSTOMER,
            _n,
            False,
            0,
            filter=FILTER_SUCCESS_FALSE,
        )
    )

# 34-38 -- outgoing payment counts, templated windows.  Only these N exist.
OUT_COUNT_WINDOWS: tuple[int, ...] = (10, 15, 20, 25, 30)
for _n in OUT_COUNT_WINDOWS:
    _FEATURE_LIST.append(_f(f"f.out_count_{_n}m", AGG_COUNT, OUT4, KEY_ACCOUNT, _n, False, 0))

# 41-44 -- outgoing sums, templated windows.  Only these N exist.
OUT_SUM_WINDOWS: tuple[int, ...] = (15, 30, 60, 90)
for _n in OUT_SUM_WINDOWS:
    _FEATURE_LIST.append(_f(f"f.out_sum_{_n}m", AGG_SUM, OUT4, KEY_ACCOUNT, _n, False, 0))

FEATURE_REGISTRY: dict[str, FeatureSpec] = {spec.name: spec for spec in _FEATURE_LIST}
assert len(FEATURE_REGISTRY) == 49, f"expected 49 features, got {len(FEATURE_REGISTRY)}"

#: Exactly six features count the current event.
INCLUDE_CURRENT_FEATURES: frozenset[str] = frozenset(
    name for name, spec in FEATURE_REGISTRY.items() if spec.include_current
)
assert INCLUDE_CURRENT_FEATURES == {
    "f.agents_90m",
    "f.card_max_120m",
    "f.cp_senders_30m",
    "f.out_sum_30m_inc",
    "f.senders_15m",
    "f.senders_to_cp_60m",
}

# --------------------------------------------------------------------------------------
# 4. The whitelist
# --------------------------------------------------------------------------------------

FEATURE_KEYWORDS: frozenset[str] = frozenset(FEATURE_REGISTRY)

#: Everything a rule may legitimately read.
ALL_KEYWORDS: frozenset[str] = (
    EVENT_FIELD_KEYWORDS | frozenset(BUILTIN_FACT_KEYWORDS) | FEATURE_KEYWORDS
)

#: Keywords that appear in the `facts` object when an enabled rule reads them.
#: `event.*` paths are never echoed.
REPORTABLE_KEYWORDS: frozenset[str] = frozenset(BUILTIN_FACT_KEYWORDS) | FEATURE_KEYWORDS


def is_known_keyword(keyword: str) -> bool:
    """True when the keyword table defines this name."""
    return keyword in ALL_KEYWORDS


def is_reportable(keyword: str) -> bool:
    """True when this keyword belongs in the response's `facts` object."""
    return keyword in REPORTABLE_KEYWORDS


def get_path(obj: Any, path: str) -> Any:
    """Read a dotted path out of a raw event, returning None when any step is absent."""
    current = obj
    for part in path.split("."):
        if not isinstance(current, dict):
            return None
        current = current.get(part)
        if current is None:
            return None
    return current
