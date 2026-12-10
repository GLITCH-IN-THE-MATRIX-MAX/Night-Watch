# TASK B — The Transaction Engine (this laptop)

Companion to `docs/TASK_A_RULES.md`. Same repo, same spec, different half.

## 0. Setup

```bash
cd Night-Watch/backend
npm install
git checkout -b feat/engine
```

Read `docs/SPEC_REFERENCE.md` completely first. Official PDFs override it on any contradiction.

## 1. What this half owns

**68 of the 100 marks**: Concurrency (12), Out-of-order (12), Consequences/Taka (12),
Ledger (10), Idempotency (9), Validation (7), Isolation (6).

Create under `backend/src/night-watch/`:

| File | Responsibility |
|---|---|
| `validation/schema.ts` | Declarative field specs for all 15 event types and nested blocks |
| `validation/validator.ts` | The exact validation order and error codes |
| `engine/ledger.ts` | Balances, holds, freezes, hourly capacity, analyst verdicts |
| `engine/pipeline.ts` | The 7-step money pipeline |
| `engine/response.ts` | Response body and explanation construction |
| `engine/session.ts` | Per-session state and the async sequencer |
| `engine/session-manager.ts` | Session registry, fully isolated per `session_id` |
| `decide.controller.ts` | `GET /health`, `POST /decide`, raw-body parsing |
| `night-watch.module.ts` | Nest wiring |
| `main.ts` (edit) | Bootstrap: raw body, single process |

**Do not touch `backend/src/night-watch/rules/`** — laptop A owns it. Build against
`StubRulesEngine` from `contracts.ts` until their work merges.

## 2. The hard parts

### 2.1 Session sequencer (out-of-order, 12 marks)

Per `session_id`, strictly serial processing in `seq` order; different sessions run
concurrently. Track **pending / in-flight / processed / skipped** seqs separately.

- An event whose seq is ahead of next-expected **waits with its HTTP request open**.
- Gap timeout `config.gap_timeout_ms` (1500 ms): when the night becomes blocked, start a timer;
  on fire, give that seq up, advance, drain. Each missing seq gets its own timer.
- A late copy of a given-up seq → `409 STALE_SEQ`, changes nothing.
- **Never hold the session lock while awaiting a request's response promise.** The lock guards
  bookkeeping; a single dispatcher loop owns execution.
- Held-back requests must still answer inside 8 s. Use a **monotonic** clock
  (`performance.now()`), never `Date.now()`, for deadlines.
- `received_at` is never used for ordering.

### 2.2 Idempotency (9 marks)

- Duplicate of a processed seq → byte-identical status and body, even after a RULES_UPDATE or
  a freeze. Cache responses **immutably**; never mutate a stored body.
- Duplicate of a seq still buffered → attach to the same promise, return the same response.
- Same seq, different canonical payload → `409 PAYLOAD_MISMATCH` (canonical = whole event
  minus `received_at`; use `canonicalPayload()` from `domain/json.ts`).
- A stored 422 replays as 422.
- Duplicates never enter history twice and never move money twice.

### 2.3 Validation (7 marks)

Order: `MALFORMED_JSON` → envelope `MISSING_FIELD` → envelope `INVALID_FIELD` →
`UNKNOWN_TYPE` → type-specific `MISSING_FIELD` → type-specific `INVALID_FIELD` →
`UNKNOWN_SESSION` → `UNKNOWN_ACCOUNT` → seq bookkeeping.

- A 400 changes no state, is not stored, and **does not take its seq's turn**.
- `memo` is the only optional key; `counterparty.first_seen` must be **present** but may be null.
- `amount` must be a positive integer — a JSON float like `100.0` is `INVALID_FIELD`. Use
  `isJsonInteger()`; a `JsonFloat` never passes.
- Booleans are not integers: guard with `typeof v !== 'boolean'`.
- Unknown extra fields on any event are ignored, never rejected.
- Parse the body yourself from the raw buffer so a malformed body returns our
  `MALFORMED_JSON`, not Express's own 400. Disable Nest's global validation pipe.

### 2.4 Ledger and pipeline (10 + 12 marks)

Seven steps, first one that answers ends it, except 5–7 always follow 4:

1. Money in → credit **even into a frozen account**, APPROVE, no rules, **no `facts`**.
2. Frozen → DECLINE `["ACCOUNT_FROZEN"]`, no facts.
3. `available < amount` → DECLINE `["INSUFFICIENT_FUNDS"]` (equal is fine), no facts.
4. Rule engine → `rulesEngine.evaluate(...)`.
5. Hold capacity: HOLD and `holdUsed[hour] >= capacity` → decision becomes APPROVE,
   `reason_codes = ["HOLD_CAPACITY_EXCEEDED"]`, **`matched_rules` and `facts` unchanged**,
   counter **not** incremented. Otherwise a HOLD increments it. Hour = Dhaka clock hour of the
   event's `ts` (`hourKey()`); capacity never returns.
6. Freeze: final DECLINE **and** some matched DECLINE rule has `freeze` → **at most one**
   `{"type":"FREEZE","account_id":…}`, account frozen for the night.
7. Apply: APPROVE debits (INTERNAL transfer credits the receiver immediately, even if frozen);
   HOLD reserves; DECLINE changes nothing. `balance_after` = available after. Store, append to
   history.

Analyst verdicts: on an **open** hold, FRAUD releases the reservation, LEGIT captures it and
credits an INTERNAL receiver. Any other case has no money effect. A FRAUD verdict on a
processed TRANSFER marks its payee confirmed-fraud **whatever** you decided. The verdict event
itself answers the plain ACK.

All money arithmetic in `bigint`.

### 2.5 Isolation (6 marks)

Everything keyed by `session_id`: accounts, history, holds, freezes, capacity counters,
fraud payees, stored responses, rulesets, gap timers. The same account ids and seq numbers
appear in different sessions — never share.

## 3. Tests

- Validation: one test per error code, extra fields ignored, `memo` null, missing
  `first_seen` key, amount `0 / -5 / 1.5 / true / "100"`.
- Ordering: `[4,3]` reversed; dropped seq skipped after 1500 ms; late copy → `STALE_SEQ`;
  duplicate while buffered; a 400 then the valid event with the same seq; multiple gaps.
- Idempotency: replay after RULES_UPDATE, after freeze; conflicting payload; duplicate 422.
- Ledger: insufficient-funds equality boundary; hold then FRAUD vs LEGIT; LEGIT on INTERNAL
  credits the receiver; money-in into a frozen account; freeze then `ACCOUNT_FROZEN`; capacity
  per hour and the 23:59:59 / 00:00:00 boundary.
- Concurrency: 30 parallel transfers on one account give exact balances; two sessions with
  identical ids and seqs stay isolated.
- Night 0 replay over **real HTTP**, honouring the `ooo` wave order `[4, 3]`.

## 4. Definition of done

```bash
npx tsc --noEmit && npm test && git push -u origin feat/engine
```

Plus `Dockerfile`, `.env.example`, deployment notes, and a README disclosing AI-assistant use
and crediting third-party libraries (both required by the rulebook).

## 5. Integration

Once both branches are green, merge `feat/rules` first, then `feat/engine`, swap
`StubRulesEngine` for the real implementation in `night-watch.module.ts`, and run the Night 0
replay plus the concurrency stress test end to end.
