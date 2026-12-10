"""Strict timestamp handling.  Every timestamp in this contest is Dhaka time, UTC+06:00."""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta, timezone

DHAKA = timezone(timedelta(hours=6))

#: `YYYY-MM-DDTHH:MM:SS+06:00`, whole seconds, no other offset accepted.
TS_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$")
#: `YYYY-MM-DD` for `counterparty.first_seen`.
DATE_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class BadTimestamp(ValueError):
    """The string is not a well-formed Dhaka timestamp."""


def parse_ts(value: str) -> int:
    """Parse a contest timestamp into epoch seconds, raising BadTimestamp when malformed."""
    if not isinstance(value, str) or not TS_PATTERN.match(value):
        raise BadTimestamp(value)
    try:
        moment = datetime.fromisoformat(value)
    except ValueError as exc:  # impossible calendar date, e.g. 2026-02-30
        raise BadTimestamp(value) from exc
    return int(moment.timestamp())


def parse_date(value: str) -> date:
    """Parse a `YYYY-MM-DD` calendar date, raising BadTimestamp when malformed."""
    if not isinstance(value, str) or not DATE_PATTERN.match(value):
        raise BadTimestamp(value)
    try:
        return date.fromisoformat(value)
    except ValueError as exc:
        raise BadTimestamp(value) from exc


def is_valid_ts(value: object) -> bool:
    try:
        parse_ts(value)  # type: ignore[arg-type]
    except BadTimestamp:
        return False
    return True


def is_valid_date(value: object) -> bool:
    try:
        parse_date(value)  # type: ignore[arg-type]
    except BadTimestamp:
        return False
    return True


def dhaka_datetime(epoch: int) -> datetime:
    """The Dhaka wall-clock moment for an epoch second."""
    return datetime.fromtimestamp(epoch, DHAKA)


def dhaka_hour(epoch: int) -> int:
    """Hour shown by a clock in Dhaka, 0-23."""
    return dhaka_datetime(epoch).hour


def dhaka_date(epoch: int) -> date:
    """Calendar date in Dhaka."""
    return dhaka_datetime(epoch).date()


def hour_key(epoch: int) -> str:
    """Hold-capacity bucket: the event's ts truncated to the hour on the Dhaka clock.

    Nights cross midnight, so the bucket must carry the date as well as the hour.
    """
    return dhaka_datetime(epoch).strftime("%Y-%m-%dT%H")
