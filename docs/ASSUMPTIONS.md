# Night Watch — Assumptions & Ambiguity Register

This file records every place where the official problem documents (`Night_Watch_Problem_Statement.pdf`, `Night_Watch_Rule_Language.pdf`, `fixtures/Night_Watch_Night_0.json`, `Byte-City-Rulebook.pdf`) are silent or where generated build guides differed from the official PDFs.

**Source precedence (highest wins):**
1. `Night_Watch_Problem_Statement.pdf` (official)
2. `Night_Watch_Rule_Language.pdf` (official)
3. `fixtures/Night_Watch_Night_0.json` (official)
4. `Byte-City-Rulebook.pdf` (official competition rules)
5. Generated build specifications (`Night_Watch_Build_Spec_claude.pdf`, `Night Watch Master Project Specification_agy.pdf`)

---

## Decision Register

| ID | Topic | Chosen Behaviour | Rationale / Notes |
|---|---|---|---|
| **A1** | Final decision when multiple non-stop rules match | Most severe decision wins: `DECLINE > HOLD > APPROVE` | Pipeline step 6 states *"final decision is DECLINE and any matched DECLINE rule says freeze"*, implying severity combination across matched rules. |
| **A2** | `reason_codes` when multiple rules match | Ordered unique reasons of all matched rules in evaluation order, dropping `"NONE"` when any real reason exists; `["NONE"]` if empty | Matches evaluation order semantics and avoids emitting `NONE` alongside a fraud family code. |
| **A3** | Canonical payload comparison for duplicate / `PAYLOAD_MISMATCH` detection | Canonical sorted-key JSON of the entire event **excluding `received_at`**, preserving lossless integer vs float representation (`100` != `100.0`) | `received_at` varies per network redelivery and is explicitly excluded from all logic. Unknown extra fields are retained in canonical identity. |
| **A4** | Gap timer lifecycle | Starts when the session is blocked (buffer non-empty while `nextExpectedSeq` is absent); each missing `seq` gets its own `gap_timeout_ms` timer | Guarantees bounded wait per missing seq while still answering well inside the 8 s request limit. |
| **A5** | Rule compilation failure (`SESSION_START` / `RULES_UPDATE`) | Synchronous compilation inside the request (bounded by `COMPILE_TIMEOUT_MS`, default 5500 ms). Genuine unrecoverable compile failure returns `422 {"error":"COMPILATION_FAILED"}`, takes its `seq` turn, and is cached for duplicate replay. After failed `SESSION_START`, session keeps config/accounts + `default` outcome; after failed `RULES_UPDATE`, previous ruleset remains active. | Follows **official Rule Language §1.8** rather than the generated build spec's async-ACK/partial-drop suggestion. Parallel per-rule calls + `sha256(text)` caching + 1 validator retry keep compilation fast (~1–2 s) so `422` is avoided in normal operation. |
| **A6** | `received_at` earlier than `ts` | Not rejected | `received_at` is validated for timestamp syntax only and never compared against `ts`. |
| **A7** | Timestamp timezone offset other than `+06:00` | Rejected as `400 INVALID_FIELD` | All contest timestamps are strict Dhaka wall clock (`YYYY-MM-DDTHH:MM:SS+06:00`) with calendar-date validation (e.g., `2026-02-30` is rejected). |
| **A8** | `ANALYST_VERDICT` with `FRAUD` referencing a non-`TRANSFER` event | Money release applies if it was an open `HOLD`; no payee is added to `fraudPayees` | Only `TRANSFER` events carry a `counterparty.account_id`. |
| **A9** | Deployment uptime window | Keep the single-instance HTTPS deployment live and untouched until **14 Dec 2026, 10:00 PM BST** | Problem Statement mentions 48 h; Official Rulebook §3.1 requires staying online and unchanged until finalists are announced on **14 December 2026, 10:00 PM BST**. We follow the stricter rulebook window. |
| **A10** | A buffered event runs out of request time | Return `504 {"error":"REQUEST_TIMEOUT"}` at the internal 7.8-second deadline, cache the reply for duplicates, and omit the expired event from history. | The HTTP deadline covers gap timers and compilation. An expired event applies no ledger or ruleset changes. |
