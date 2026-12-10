"""Domain constants and data structures.

Everything here is derived from docs/SPEC_REFERENCE.md sections 3, 5, 9, 10 and 11.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

# --------------------------------------------------------------------------------------
# Event types (15)
# --------------------------------------------------------------------------------------

SESSION_START = "SESSION_START"
SESSION_END = "SESSION_END"
RULES_UPDATE = "RULES_UPDATE"
ANALYST_VERDICT = "ANALYST_VERDICT"
LOGIN = "LOGIN"
SIM_SWAP = "SIM_SWAP"
DEVICE_CHANGE = "DEVICE_CHANGE"
PASSWORD_RESET = "PASSWORD_RESET"
BENEFICIARY_ADD = "BENEFICIARY_ADD"
TRANSFER = "TRANSFER"
MFS_CASHOUT = "MFS_CASHOUT"
CARD_TXN = "CARD_TXN"
BILL_PAY = "BILL_PAY"
SALARY_CREDIT = "SALARY_CREDIT"
REMITTANCE_IN = "REMITTANCE_IN"

EVENT_TYPES: frozenset[str] = frozenset(
    {
        SESSION_START,
        SESSION_END,
        RULES_UPDATE,
        ANALYST_VERDICT,
        LOGIN,
        SIM_SWAP,
        DEVICE_CHANGE,
        PASSWORD_RESET,
        BENEFICIARY_ADD,
        TRANSFER,
        MFS_CASHOUT,
        CARD_TXN,
        BILL_PAY,
        SALARY_CREDIT,
        REMITTANCE_IN,
    }
)
assert len(EVENT_TYPES) == 15

MONEY_IN: frozenset[str] = frozenset({SALARY_CREDIT, REMITTANCE_IN})
MONEY_OUT: frozenset[str] = frozenset({TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY})
MONEY_EVENTS: frozenset[str] = MONEY_IN | MONEY_OUT
#: "OUT4" in the feature table.
OUT4: frozenset[str] = MONEY_OUT

#: Event types that carry a ``customer`` block.
CUSTOMER_EVENTS: frozenset[str] = frozenset(
    {
        LOGIN,
        SIM_SWAP,
        DEVICE_CHANGE,
        PASSWORD_RESET,
        BENEFICIARY_ADD,
        TRANSFER,
        MFS_CASHOUT,
        CARD_TXN,
        BILL_PAY,
        SALARY_CREDIT,
        REMITTANCE_IN,
    }
)

# --------------------------------------------------------------------------------------
# Enumerations
# --------------------------------------------------------------------------------------

SEGMENTS: frozenset[str] = frozenset(
    {"STUDENT", "SALARIED", "BUSINESS", "ELDERLY", "EXPAT_FAMILY", "GENERAL"}
)
AGE_BANDS: frozenset[str] = frozenset({"18-25", "26-35", "36-45", "46-59", "60+"})
RAILS: frozenset[str] = frozenset({"NPSB", "BEFTN", "RTGS", "INTERNAL"})
ENTRY_MODES: frozenset[str] = frozenset({"ONLINE", "POS"})
VERDICTS: frozenset[str] = frozenset({"FRAUD", "LEGIT"})

DECISION_APPROVE = "APPROVE"
DECISION_HOLD = "HOLD"
DECISION_DECLINE = "DECLINE"
DECISION_ACK = "ACK"

DECISIONS: frozenset[str] = frozenset({DECISION_APPROVE, DECISION_HOLD, DECISION_DECLINE})

#: Severity used to combine several matched rules (A1): DECLINE > HOLD > APPROVE.
DECISION_SEVERITY: dict[str, int] = {
    DECISION_APPROVE: 0,
    DECISION_HOLD: 1,
    DECISION_DECLINE: 2,
}

REASON_NONE = "NONE"
FRAUD_REASONS: frozenset[str] = frozenset(
    {
        "ACCOUNT_TAKEOVER",
        "MULE_ACTIVITY",
        "SOCIAL_ENGINEERING_SCAM",
        "CARD_TESTING",
        "DORMANT_REACTIVATION",
        REASON_NONE,
    }
)
REASON_ACCOUNT_FROZEN = "ACCOUNT_FROZEN"
REASON_INSUFFICIENT_FUNDS = "INSUFFICIENT_FUNDS"
REASON_HOLD_CAPACITY_EXCEEDED = "HOLD_CAPACITY_EXCEEDED"

# --------------------------------------------------------------------------------------
# Operators
# --------------------------------------------------------------------------------------

OPERATORS: frozenset[str] = frozenset(
    {"eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains_any", "is_missing"}
)
NUMERIC_OPS: frozenset[str] = frozenset({"gt", "gte", "lt", "lte"})
ARRAY_OPS: frozenset[str] = frozenset({"in", "not_in", "contains_any"})

# --------------------------------------------------------------------------------------
# Events
# --------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Event:
    """A validated event.

    ``raw`` is the parsed JSON object exactly as it arrived (unknown fields included, since
    they must be ignored rather than rejected).  ``ts`` is epoch seconds.
    """

    raw: dict[str, Any]
    session_id: str
    seq: int
    type: str
    ts: int

    def get(self, name: str) -> Any:
        return self.raw.get(name)

    @property
    def account_id(self) -> Any:
        return self.raw.get("account_id")

    @property
    def customer_id(self) -> Any:
        cust = self.raw.get("customer")
        return cust.get("id") if isinstance(cust, dict) else None

    @property
    def amount(self) -> Any:
        return self.raw.get("amount")

    @property
    def counterparty_account_id(self) -> Any:
        cp = self.raw.get("counterparty")
        return cp.get("account_id") if isinstance(cp, dict) else None

    @property
    def is_money(self) -> bool:
        return self.type in MONEY_EVENTS

    @property
    def is_money_out(self) -> bool:
        return self.type in MONEY_OUT


# --------------------------------------------------------------------------------------
# Ledger structures
# --------------------------------------------------------------------------------------


@dataclass(slots=True)
class Account:
    account_id: str
    customer_id: str
    opening_balance: int
    #: Available balance = opening + credits - approved debits - open hold reservations.
    available: int


@dataclass(slots=True)
class Hold:
    """An open reservation created by a HOLD decision, keyed by the event's seq."""

    seq: int
    account_id: str
    amount: int
    event_type: str
    rail: str | None
    counterparty_account_id: str | None
    open: bool = True


# --------------------------------------------------------------------------------------
# Compiled rules
# --------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class RuleOutcome:
    decision: str
    reason: str
    freeze: bool


@dataclass(frozen=True, slots=True)
class CompiledRule:
    """A rule whose English ``text`` has been turned into an exact condition tree.

    ``when``/``then``/``stop`` are the *semantics* and are cached by sha256(text); ``id``,
    ``priority`` and ``enabled`` come from the ruleset JSON and are never part of the cache key.
    """

    id: str
    priority: int
    enabled: bool
    when: dict[str, Any]
    then: RuleOutcome
    stop: bool


@dataclass(frozen=True, slots=True)
class RuleSemantics:
    """The cacheable part of a compiled rule: what the English text means."""

    when: dict[str, Any]
    then: RuleOutcome
    stop: bool


@dataclass(frozen=True, slots=True)
class CompiledRuleset:
    version: str
    default_decision: str
    default_reason: str
    rules: tuple[CompiledRule, ...]
    #: Enabled rules in evaluation order: priority ASC, then id ASC by Unicode code point.
    ordered: tuple[CompiledRule, ...] = field(default=())
    #: Fact keywords read by any enabled rule, in first-appearance order, already filtered
    #: to reportable keywords (no ``event.*``, no unknown keywords).
    reported_facts: tuple[str, ...] = field(default=())
    #: Every fact keyword referenced by enabled rules, including ``event.*`` and decoys.
    referenced_facts: frozenset[str] = field(default=frozenset())


#: A ruleset that failed to compile leaves the session with no rules but a usable default.
EMPTY_RULES: tuple[CompiledRule, ...] = ()


# --------------------------------------------------------------------------------------
# Stored responses
# --------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class StoredResponse:
    """An immutable (status, body) pair cached under a seq for idempotent replay."""

    status: int
    body: dict[str, Any]
    canonical: str
