"""Request validation: exact error codes in the exact order (SPEC_REFERENCE.md section 4).

Every invalid test event has exactly one problem, so the order below only ever decides which of
two co-occurring defects wins; it follows the official §8.4 listing:
MALFORMED_JSON -> MISSING_FIELD -> INVALID_FIELD -> UNKNOWN_TYPE -> UNKNOWN_SESSION ->
UNKNOWN_ACCOUNT -> PAYLOAD_MISMATCH / STALE_SEQ -> COMPILATION_FAILED.

A 400 changes no state, is not stored, and does not take its seq's turn.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from app.errors import (
    ApiError,
    INVALID_FIELD,
    MALFORMED_JSON,
    MISSING_FIELD,
    UNKNOWN_ACCOUNT,
    UNKNOWN_TYPE,
)
from app.models import (
    AGE_BANDS,
    ANALYST_VERDICT,
    BENEFICIARY_ADD,
    BILL_PAY,
    CARD_TXN,
    DEVICE_CHANGE,
    ENTRY_MODES,
    Event,
    EVENT_TYPES,
    LOGIN,
    MFS_CASHOUT,
    MONEY_EVENTS,
    PASSWORD_RESET,
    RAILS,
    REMITTANCE_IN,
    RULES_UPDATE,
    SALARY_CREDIT,
    SEGMENTS,
    SESSION_END,
    SESSION_START,
    SIM_SWAP,
    TRANSFER,
    VERDICTS,
)
from app.timeparse import is_valid_date, is_valid_ts, parse_ts

# --------------------------------------------------------------------------------------
# Declarative schema
# --------------------------------------------------------------------------------------

STR = "str"
INT = "int"
BOOL = "bool"
ENUM = "enum"
TS = "ts"
DATE = "date"
OBJECT = "object"
ARRAY = "array"
RULESET = "ruleset"


@dataclass(frozen=True, slots=True)
class FieldSpec:
    name: str
    kind: str
    #: The key may be absent entirely (only `memo`).
    optional_key: bool = False
    #: The value may be null while the key must still exist (only `counterparty.first_seen`).
    nullable: bool = False
    enum: frozenset[str] | None = None
    #: Smallest acceptable value for INT fields (amount is > 0, counters are >= 0).
    minimum: int | None = None
    children: tuple["FieldSpec", ...] = field(default=())


def _s(name: str, **kw: Any) -> FieldSpec:
    return FieldSpec(name=name, kind=STR, **kw)


def _i(name: str, minimum: int | None = None, **kw: Any) -> FieldSpec:
    return FieldSpec(name=name, kind=INT, minimum=minimum, **kw)


CUSTOMER_BLOCK: tuple[FieldSpec, ...] = (
    _s("id"),
    FieldSpec("segment", ENUM, enum=SEGMENTS),
    FieldSpec("age_band", ENUM, enum=AGE_BANDS),
    _i("account_age_days", minimum=0),
    _i("last_active_days", minimum=0),
    _i("avg_monthly_out", minimum=0),
    _s("home_geo"),
)

COUNTERPARTY_BLOCK: tuple[FieldSpec, ...] = (
    _s("account_id"),
    _s("bank"),
    _s("name"),
    # The key is required; the value may be null (meaning: never paid before).
    FieldSpec("first_seen", DATE, nullable=True),
)

BENEFICIARY_BLOCK: tuple[FieldSpec, ...] = (_s("account_id"), _s("bank"), _s("name"))

MERCHANT_BLOCK: tuple[FieldSpec, ...] = (_s("id"), _s("category"), _s("country"))

ACCOUNT_BLOCK: tuple[FieldSpec, ...] = (_s("account_id"), _s("customer_id"), _i("balance"))

CONFIG_BLOCK: tuple[FieldSpec, ...] = (
    FieldSpec("night_start", TS),
    FieldSpec("night_end", TS),
    _i("hold_capacity_per_hour", minimum=0),
    _i("gap_timeout_ms", minimum=0),
    FieldSpec("accounts", ARRAY, children=ACCOUNT_BLOCK),
    FieldSpec("rules", RULESET),
)

CUSTOMER = FieldSpec("customer", OBJECT, children=CUSTOMER_BLOCK)
MEMO = _s("memo", optional_key=True, nullable=True)

#: Required fields of each event type, beyond the envelope.
TYPE_SCHEMA: dict[str, tuple[FieldSpec, ...]] = {
    SESSION_START: (FieldSpec("config", OBJECT, children=CONFIG_BLOCK),),
    SESSION_END: (),
    RULES_UPDATE: (FieldSpec("rules", RULESET),),
    ANALYST_VERDICT: (
        _i("ref_seq", minimum=1),
        FieldSpec("verdict", ENUM, enum=VERDICTS),
    ),
    LOGIN: (CUSTOMER, _s("device_id"), _s("geo"), FieldSpec("success", BOOL)),
    SIM_SWAP: (CUSTOMER,),
    DEVICE_CHANGE: (CUSTOMER, _s("old_device_id"), _s("new_device_id")),
    PASSWORD_RESET: (CUSTOMER, _s("device_id"), _s("method")),
    BENEFICIARY_ADD: (
        CUSTOMER,
        FieldSpec("beneficiary", OBJECT, children=BENEFICIARY_BLOCK),
    ),
    TRANSFER: (
        CUSTOMER,
        _s("account_id"),
        _i("amount", minimum=1),
        FieldSpec("rail", ENUM, enum=RAILS),
        _s("device_id"),
        _s("geo"),
        FieldSpec("counterparty", OBJECT, children=COUNTERPARTY_BLOCK),
        MEMO,
    ),
    MFS_CASHOUT: (
        CUSTOMER,
        _s("account_id"),
        _i("amount", minimum=1),
        _s("agent_id"),
        _s("geo"),
        MEMO,
    ),
    CARD_TXN: (
        CUSTOMER,
        _s("account_id"),
        _i("amount", minimum=1),
        _s("card_id"),
        FieldSpec("merchant", OBJECT, children=MERCHANT_BLOCK),
        FieldSpec("entry_mode", ENUM, enum=ENTRY_MODES),
    ),
    BILL_PAY: (
        CUSTOMER,
        _s("account_id"),
        _i("amount", minimum=1),
        _s("biller_category"),
    ),
    SALARY_CREDIT: (CUSTOMER, _s("account_id"), _i("amount", minimum=1), _s("source")),
    REMITTANCE_IN: (
        CUSTOMER,
        _s("account_id"),
        _i("amount", minimum=1),
        _s("source_country"),
    ),
}
assert set(TYPE_SCHEMA) == EVENT_TYPES

ENVELOPE_KEYS: tuple[str, ...] = ("session_id", "seq", "type", "ts", "received_at")


# --------------------------------------------------------------------------------------
# Primitive checks
# --------------------------------------------------------------------------------------


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _type_ok(value: Any, spec: FieldSpec) -> bool:
    kind = spec.kind
    if kind == STR:
        return isinstance(value, str)
    if kind == INT:
        if not _is_int(value):
            return False
        return spec.minimum is None or value >= spec.minimum
    if kind == BOOL:
        return isinstance(value, bool)
    if kind == ENUM:
        return isinstance(value, str) and spec.enum is not None and value in spec.enum
    if kind == TS:
        return is_valid_ts(value)
    if kind == DATE:
        return is_valid_date(value)
    if kind in (OBJECT, RULESET):
        return isinstance(value, dict)
    if kind == ARRAY:
        return isinstance(value, list)
    return False


# --------------------------------------------------------------------------------------
# Two-pass block validation: all presence first, then all types
# --------------------------------------------------------------------------------------


def _check_presence(obj: dict[str, Any], specs: tuple[FieldSpec, ...]) -> None:
    for spec in specs:
        if spec.name not in obj:
            if spec.optional_key:
                continue
            raise ApiError(MISSING_FIELD)
        value = obj[spec.name]
        if value is None:
            if spec.nullable:
                continue
            raise ApiError(MISSING_FIELD)
        if spec.kind == OBJECT and isinstance(value, dict):
            _check_presence(value, spec.children)
        elif spec.kind == ARRAY and isinstance(value, list):
            for element in value:
                if isinstance(element, dict):
                    _check_presence(element, spec.children)


def _check_types(obj: dict[str, Any], specs: tuple[FieldSpec, ...]) -> None:
    for spec in specs:
        if spec.name not in obj:
            continue
        value = obj[spec.name]
        if value is None:
            # Presence pass already decided whether a null is allowed here.
            continue
        if not _type_ok(value, spec):
            raise ApiError(INVALID_FIELD)
        if spec.kind == OBJECT:
            _check_types(value, spec.children)
        elif spec.kind == ARRAY:
            for element in value:
                if not isinstance(element, dict):
                    raise ApiError(INVALID_FIELD)
                _check_presence(element, spec.children)
                _check_types(element, spec.children)


# --------------------------------------------------------------------------------------
# Envelope + body
# --------------------------------------------------------------------------------------


def validate_envelope(body: dict[str, Any]) -> None:
    """Presence then types of the five envelope fields, then the type whitelist."""
    for key in ENVELOPE_KEYS:
        if key not in body or body[key] is None:
            raise ApiError(MISSING_FIELD)

    if not isinstance(body["session_id"], str):
        raise ApiError(INVALID_FIELD)
    if not _is_int(body["seq"]) or body["seq"] < 1:
        raise ApiError(INVALID_FIELD)
    if not isinstance(body["type"], str):
        raise ApiError(INVALID_FIELD)
    if not is_valid_ts(body["ts"]):
        raise ApiError(INVALID_FIELD)
    if not is_valid_ts(body["received_at"]):
        raise ApiError(INVALID_FIELD)

    if body["type"] not in EVENT_TYPES:
        raise ApiError(UNKNOWN_TYPE)


def validate_event(body: Any) -> Event:
    """Full stateless validation.  Raises ApiError; returns a validated Event on success.

    Session existence and account existence need session state and are checked separately.
    """
    if not isinstance(body, dict):
        # The caller turns a parse failure into MALFORMED_JSON; a non-object body lands here.
        raise ApiError(MALFORMED_JSON)

    validate_envelope(body)

    event_type: str = body["type"]
    specs = TYPE_SCHEMA[event_type]
    _check_presence(body, specs)
    _check_types(body, specs)

    return Event(
        raw=body,
        session_id=body["session_id"],
        seq=body["seq"],
        type=event_type,
        ts=parse_ts(body["ts"]),
    )


def validate_accounts(event: Event, known_accounts: frozenset[str] | set[str]) -> None:
    """UNKNOWN_ACCOUNT for money events and for INTERNAL transfer receivers."""
    if event.type not in MONEY_EVENTS:
        return
    account_id = event.raw.get("account_id")
    if account_id not in known_accounts:
        raise ApiError(UNKNOWN_ACCOUNT)
    if event.type == TRANSFER and event.raw.get("rail") == "INTERNAL":
        receiver = event.counterparty_account_id
        if receiver not in known_accounts:
            raise ApiError(UNKNOWN_ACCOUNT)
