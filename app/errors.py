"""The exact error codes of the contest (SPEC_REFERENCE.md section 4)."""

from __future__ import annotations

MALFORMED_JSON = "MALFORMED_JSON"
MISSING_FIELD = "MISSING_FIELD"
INVALID_FIELD = "INVALID_FIELD"
UNKNOWN_TYPE = "UNKNOWN_TYPE"
UNKNOWN_SESSION = "UNKNOWN_SESSION"
UNKNOWN_ACCOUNT = "UNKNOWN_ACCOUNT"
PAYLOAD_MISMATCH = "PAYLOAD_MISMATCH"
STALE_SEQ = "STALE_SEQ"
COMPILATION_FAILED = "COMPILATION_FAILED"

STATUS_FOR_CODE: dict[str, int] = {
    MALFORMED_JSON: 400,
    MISSING_FIELD: 400,
    INVALID_FIELD: 400,
    UNKNOWN_TYPE: 400,
    UNKNOWN_SESSION: 400,
    UNKNOWN_ACCOUNT: 400,
    PAYLOAD_MISMATCH: 409,
    STALE_SEQ: 409,
    COMPILATION_FAILED: 422,
}


class ApiError(Exception):
    """A rejection that maps straight onto an HTTP status and `{"error": CODE}` body."""

    __slots__ = ("code", "status")

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code
        self.status = STATUS_FOR_CODE[code]

    def body(self) -> dict[str, str]:
        return {"error": self.code}


class CompilationFailed(Exception):
    """A ruleset of a valid SESSION_START / RULES_UPDATE could not be compiled."""

    def __init__(self, detail: str = "") -> None:
        super().__init__(detail)
        self.detail = detail
