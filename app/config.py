"""Runtime configuration and the ambiguity switches.

Where the official documents are silent, the chosen behaviour lives behind a flag so it can be
flipped without touching logic.  Defaults are the behaviour we believe is correct; see
docs/ASSUMPTIONS.md for the reasoning behind each one.
"""

from __future__ import annotations

import os


def _flag(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _number(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        return float(raw)
    except ValueError:
        return default


class Settings:
    """Process-wide settings, read once at import time."""

    # ---- timing -------------------------------------------------------------------
    #: The grader gives every /decide call 8 s.  We keep our own budget below that so a
    #: slow path still returns something rather than being cut off mid-flight.
    request_budget_seconds: float = _number("REQUEST_BUDGET_SECONDS", 7.0)
    #: Hard ceiling on waiting for a queued event, purely a safety valve against a hang.
    request_hard_ceiling_seconds: float = _number("REQUEST_HARD_CEILING_SECONDS", 20.0)
    #: Used only when a session's config omits gap_timeout_ms (it never should).
    default_gap_timeout_ms: int = int(_number("DEFAULT_GAP_TIMEOUT_MS", 1500))
    #: Compilation shares the request's 8 s, so it gets a bounded slice of it.
    compile_timeout_seconds: float = _number("COMPILE_TIMEOUT_SECONDS", 5.5)

    # ---- rule compiler ------------------------------------------------------------
    #: "deterministic" | "llm" | "hybrid".  Hybrid parses locally first and only calls the
    #: LLM for texts the deterministic grammar cannot fully consume.
    compiler_mode: str = os.environ.get("COMPILER_MODE", "hybrid").strip().lower()
    llm_provider: str = os.environ.get("LLM_PROVIDER", "").strip().lower()
    llm_model: str = os.environ.get("LLM_MODEL", "").strip()
    anthropic_api_key: str = os.environ.get("ANTHROPIC_API_KEY", "").strip()
    openai_api_key: str = os.environ.get("OPENAI_API_KEY", "").strip()
    gemini_api_key: str = os.environ.get("GEMINI_API_KEY", "").strip()
    #: One retry with the validator error appended, as the build spec prescribes.
    llm_max_attempts: int = int(_number("LLM_MAX_ATTEMPTS", 2))

    # ---- ambiguity switches (docs/ASSUMPTIONS.md) ---------------------------------
    #: A1 - several rules match and none stops: take the most severe decision
    #: (DECLINE > HOLD > APPROVE).  False: take the first matched rule's decision.
    combine_by_severity: bool = _flag("COMBINE_BY_SEVERITY", True)
    #: A2 - reason_codes = reasons of all matched rules in evaluation order, de-duplicated,
    #: "NONE" dropped when any real reason exists.  False: only the reasons of rules whose
    #: decision equals the final decision.
    reasons_from_all_matched: bool = _flag("REASONS_FROM_ALL_MATCHED", True)
    #: A3 - duplicate identity ignores received_at.
    ignore_received_at_in_payload: bool = _flag("IGNORE_RECEIVED_AT_IN_PAYLOAD", True)
    #: A5 - a ruleset that cannot be compiled answers 422 (official semantics).  False:
    #: answer ACK and keep whichever rules did compile.
    strict_compilation_failure: bool = _flag("STRICT_COMPILATION_FAILURE", True)
    #: A6 - received_at earlier than ts is not an error.
    validate_received_at_order: bool = _flag("VALIDATE_RECEIVED_AT_ORDER", False)
    #: Whether `ts` must be strictly increasing with seq.  The grader guarantees it; we do
    #: not reject on it, because rejecting a valid event is far worse than accepting an odd one.
    validate_ts_monotonic: bool = _flag("VALIDATE_TS_MONOTONIC", False)

    # ---- logging ------------------------------------------------------------------
    log_requests: bool = _flag("LOG_REQUESTS", True)
    log_compiled_rules: bool = _flag("LOG_COMPILED_RULES", True)

    @property
    def llm_enabled(self) -> bool:
        if self.compiler_mode == "deterministic":
            return False
        return bool(self.llm_api_key and self.llm_provider)

    @property
    def llm_api_key(self) -> str:
        if self.llm_provider == "anthropic":
            return self.anthropic_api_key
        if self.llm_provider == "openai":
            return self.openai_api_key
        if self.llm_provider == "gemini":
            return self.gemini_api_key
        return ""


settings = Settings()
