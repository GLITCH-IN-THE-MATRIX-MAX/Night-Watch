# Night Watch — Consolidated Spec Reference (authoritative working copy)

Transcribed from the four source documents. **Source priority** (higher wins on contradiction):

1. `Night_Watch_Problem_Statement.pdf` (official) — "PS"
2. `Night_Watch_Rule_Language.pdf` (official) — "RL"
3. `fixtures/Night_Watch_Night_0.json` (official) — "N0"
4. `Night_Watch_Build_Spec_claude.pdf` (generated) — "BS"
5. `Night Watch Master Project Specification_agy.pdf` (generated) — "MS"

Generated docs (BS/MS) are used only where the official docs are silent. Contradictions are
recorded in `docs/ASSUMPTIONS.md`.

---

## 1. Service contract

| Method | Path | Behaviour |
|---|---|---|
| GET | `/health` | `200 {"status":"ok"}`. Grader waits up to 90 s before the first night. |
| POST | `/decide` | One event JSON in, one decision JSON out, synchronously. All 15 event types use this route. |

- Per-request hard timeout: **8 s** (includes out-of-order hold-back and rule compilation).
- Uptime: whole 48-hour evaluation window. No reruns.
- `uvicorn app.main:app --host 0.0.0.0 --port $PORT --workers 1` — **exactly one worker**
  (multiple workers would split in-memory state).

### HTTP outcome table (PS §5.1)

| Reply | Grader treatment |
|---|---|
| 200 + valid body | Compared field by field with the expected response |
| 400 / 409 + `{"error":CODE}` | Correct only if that error with that code is expected |
| 422 `COMPILATION_FAILED` | Allowed only on `SESSION_START` / `RULES_UPDATE`; that event's checks fail; night continues |
| Any other status / non-JSON | Every check on that event fails |
| No answer within 8 s | Timeout: all checks fail **and the event has no effect on money** |
| Server down | Every check fails until it recovers |

---

## 2. Scoring (100 marks + Taka tie-break)

| Dimension | Marks | What is checked |
|---|---|---|
| Facts & features | 18 | every value inside `facts` |
| Rule engine | 14 | decision / reason_codes / matched_rules |
| Concurrency | 12 | correct balances under rush bursts (~30 parallel) |
| Out-of-order handling | 12 | reorder buffer, gap timeout, `STALE_SEQ` |
| Consequences (Taka) | 12 | `Saved = fraud stopped − 1.5 × legit stopped`, relative to correct service |
| Ledger | 10 | `balance_after`, holds, verdicts, INTERNAL credits |
| Idempotency | 9 | duplicates repeat the first answer; `PAYLOAD_MISMATCH` |
| Validation | 7 | 400/409 error codes |
| Isolation | 6 | sessions never leak into each other |

Each graded field (status/error code, decision, reason_codes, matched_rules, actions,
balance_after, **each fact value**) is one check. `explanation` is required on money events but
**not scored**.

**Graded against your own night**: after a wrong answer, later answers are compared with what a
correct service would say *given your earlier answers*. One mistake does not cascade.

**Taka**: `Saved = Taka of fraud held-or-declined − 1.5 × Taka of legitimate payments held-or-declined`.
Score = `clamp(Saved_you / Saved_correct, 0, 1) × 12`. **Applying the official rules exactly scores
1.0 even when those rules miss fraud or stop an honest customer. Never add fraud logic of your own.**

---

## 3. Request schema

### 3.1 Envelope — on every event

| Field | Type | Rules |
|---|---|---|
| `session_id` | string | required |
| `seq` | integer | required, ≥ 1, **not bool** |
| `type` | string | required, one of the 15 types |
| `ts` | timestamp | `YYYY-MM-DDTHH:MM:SS+06:00`, whole seconds, strictly increasing with `seq` |
| `received_at` | timestamp | same format; **never used for ordering, rules, windows or any pipeline step** |

Unknown / extra fields may appear on any event: **ignore them, never reject**.

### 3.2 The 15 event types and their required fields

| type | Category | Fields besides envelope | Money |
|---|---|---|---|
| `SESSION_START` | lifecycle | `config` | – |
| `SESSION_END` | lifecycle | (none) | – |
| `RULES_UPDATE` | control | `rules` (complete new ruleset) | – |
| `ANALYST_VERDICT` | control | `ref_seq` (int ≥ 1), `verdict` (`FRAUD`\|`LEGIT`) | – |
| `LOGIN` | non-money | `customer`, `device_id`, `geo`, `success` (bool) | – |
| `SIM_SWAP` | non-money | `customer` | – |
| `DEVICE_CHANGE` | non-money | `customer`, `old_device_id`, `new_device_id` | – |
| `PASSWORD_RESET` | non-money | `customer`, `device_id`, `method` (open string) | – |
| `BENEFICIARY_ADD` | non-money | `customer`, `beneficiary{account_id,bank,name}` | – |
| `TRANSFER` | money-out | `customer`, `account_id`, `amount`, `rail`, `device_id`, `geo`, `counterparty{account_id,bank,name,first_seen}`, `memo?` | out |
| `MFS_CASHOUT` | money-out | `customer`, `account_id`, `amount`, `agent_id`, `geo`, `memo?` | out |
| `CARD_TXN` | money-out | `customer`, `account_id`, `amount`, `card_id`, `merchant{id,category,country}`, `entry_mode` (`ONLINE`\|`POS`) | out |
| `BILL_PAY` | money-out | `customer`, `account_id`, `amount`, `biller_category` | out |
| `SALARY_CREDIT` | money-in | `customer`, `account_id`, `amount`, `source` | in |
| `REMITTANCE_IN` | money-in | `customer`, `account_id`, `amount`, `source_country` | in |

Notes:
- `TRANSFER` has **no** `agent_id`/`card_id`; `MFS_CASHOUT` has **no** `device_id`;
  `CARD_TXN` and `BILL_PAY` have **no** `geo` and **no** `device_id`.
- `memo` is the **only** field that may be absent or null (TRANSFER / MFS_CASHOUT).
- `counterparty.first_seen` — **the key is required**, the value may be `null` (null = never paid before).

### 3.3 Nested blocks

- `customer` (all required): `id` (string), `segment` ∈ {STUDENT, SALARIED, BUSINESS, ELDERLY,
  EXPAT_FAMILY, GENERAL}, `age_band` ∈ {18-25, 26-35, 36-45, 46-59, 60+}, `account_age_days` (int),
  `last_active_days` (int), `avg_monthly_out` (int, may be 0), `home_geo` (string).
  A customer's profile never changes within a night. Each customer owns exactly one account.
- `counterparty`: `account_id`, `bank`, `name`, `first_seen` (`YYYY-MM-DD` or null).
- `beneficiary`: `account_id`, `bank`, `name`.
- `merchant`: `id`, `category`, `country`.
- `config` (on SESSION_START): `night_start`, `night_end` (ts), `hold_capacity_per_hour` (int),
  `gap_timeout_ms` (int), `accounts` (array of `{account_id, customer_id, balance}`), `rules` (ruleset).

---

## 4. Validation — exact order and codes

Every invalid test event has **exactly one** problem. Body is always `{"error":"<CODE>"}`.

| # | Status | Code | Trigger | Takes seq slot? |
|---|---|---|---|---|
| 1 | 400 | `MALFORMED_JSON` | body is not valid JSON, or not a JSON object | NO |
| 2 | 400 | `MISSING_FIELD` | required envelope / type-specific / nested field absent **or null** (exceptions: `memo`; `counterparty.first_seen` key must exist but may be null) | NO |
| 3 | 400 | `INVALID_FIELD` | wrong JSON type or impossible value | NO |
| 4 | 400 | `UNKNOWN_TYPE` | `type` is a string not among the 15 | NO |
| 5 | 400 | `UNKNOWN_SESSION` | non-SESSION_START whose `session_id` never had a SESSION_START | NO |
| 6 | 400 | `UNKNOWN_ACCOUNT` | money event's `account_id` ∉ config.accounts, **or** INTERNAL TRANSFER whose `counterparty.account_id` ∉ config.accounts | NO |
| 7 | 409 | `PAYLOAD_MISMATCH` | same `seq` already seen (stored or buffered) with a different canonical payload | already taken |
| 8 | 409 | `STALE_SEQ` | `seq` was given up after the gap timeout, or is below next-expected and was never seen | already skipped |
| 9 | 422 | `COMPILATION_FAILED` | ruleset of a valid SESSION_START / RULES_UPDATE cannot be compiled | **YES** (and is cached) |

Implementation order: parse → envelope MISSING → envelope INVALID → UNKNOWN_TYPE →
type-specific MISSING → type-specific INVALID → UNKNOWN_SESSION → UNKNOWN_ACCOUNT → seq bookkeeping.

`INVALID_FIELD` covers: non-integer or non-positive `amount` (a JSON float like `100.0` is invalid),
`seq` not a positive integer, `ref_seq` < 1, negative `account_age_days` / `last_active_days` /
`avg_monthly_out`, unknown enum (`rail`, `entry_mode`, `verdict`, `segment`, `age_band`),
malformed timestamp, malformed `first_seen` date, boolean used where a number is expected.

Integer checks must be `isinstance(v, int) and not isinstance(v, bool)`.
String checks must be `isinstance(v, str)`.

**A 400 changes no state, is not stored, and does not take its seq's turn** — the grader may later
send a valid event with that same seq, or never.

---

## 5. Response schema

```jsonc
// 200, money event
{
  "decision": "APPROVE" | "HOLD" | "DECLINE",
  "reason_codes": [ ... ],          // order matters; ["NONE"] when nothing to report
  "matched_rules": [ ... ],         // rule ids in evaluation order; [] if none/not evaluated
  "actions": [] | [{"type":"FREEZE","account_id":"A-..."}],
  "balance_after": 65000,           // money events only
  "facts": { "k": value|null },     // only events that reached the rule engine
  "explanation": "..."              // required on money events, not scored
}

// 200, every non-money event
{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}
```

Enum values exactly upper-case. Booleans as JSON `true`/`false`; integers exact (may exceed 53 bits).

**Reason codes.** Fraud families (used by rules): `ACCOUNT_TAKEOVER`, `MULE_ACTIVITY`,
`SOCIAL_ENGINEERING_SCAM`, `CARD_TESTING`, `DORMANT_REACTIVATION`, `NONE`.
System codes (pipeline only, never rules): `ACCOUNT_FROZEN`, `INSUFFICIENT_FUNDS`,
`HOLD_CAPACITY_EXCEEDED`.

**`facts`** = every built-in fact and every `f.*` feature read by **any enabled rule of the live
ruleset**, computed for this event, `null` when missing. Include facts of enabled rules that were
never reached because an earlier `stop` rule matched. **Never** echo `event.*` paths, disabled
rules' facts, features no rule reads, or keywords that are not in the keyword table.
Responses that did not reach the rule engine (pipeline steps 1–3) omit `facts`.

**`explanation`** template: `"{DECISION} by {rule ids} ({reasons}); facts: k=v, ..."`, or for system
declines `"DECLINE: INSUFFICIENT_FUNDS (available X < amount Y)"`.
Night 0 reference: `HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: f.mins_since_sim_swap=15, counterparty.is_new=true, f.out_count_10m=0, f.failed_logins_45m=2.`

---

## 6. Session engine — ordering, gaps, duplicates

State per `session_id` (nothing is ever shared between sessions):
config, accounts/balances, compiled ruleset, `next_expected_seq`, pending buffer, in-flight set,
processed responses + canonical payloads, skipped seqs, history, open holds, frozen accounts,
hold capacity counters, confirmed-fraud payees, gap deadlines.

- `seq = 1` is always `SESSION_START`; `seq = N` is always `SESSION_END`. The grader sends
  SESSION_START alone and waits for the ACK before anything else in that night.
- Order is **by `seq` only**. `received_at` is never used.
- An event whose seq is ahead of `next_expected_seq` **waits with its HTTP request open** until
  the gap fills or times out.
- **Gap timeout** = `config.gap_timeout_ms` (1500 ms). When the night becomes blocked (a later seq
  is buffered while the next expected seq is missing), start a timer; on fire, give up that seq
  (`skipped`), advance, and drain. Each missing seq gets its own timer.
- A late copy of a given-up seq (arrives ≥ 4 s later) → `409 STALE_SEQ`; it changes nothing.
- **Lost events are not in history** — features never count a given-up event.
- Held-back requests must still answer inside 8 s.

### Duplicates / idempotency

- Duplicate of a **processed** seq with the same canonical payload → byte-identical status and body
  as the first time, even after a RULES_UPDATE or a freeze. A stored `422` replays as `422`.
- Duplicate of a seq still **buffered** → attach to the same waiter and return the same response.
- Same seq, **different** canonical payload → `409 PAYLOAD_MISMATCH`.
- Duplicates are never added to history twice and never move money twice.
- Canonical payload = canonical JSON of the whole event **minus `received_at`** (assumption A3).

### Processing discipline

- Per-session processing is strictly serial in seq order; two events of the same session are never
  processed in parallel. Different sessions run concurrently.
- **Never hold the session lock while awaiting a request's response future** (the lock guards
  bookkeeping only; the dispatcher loop owns execution).
- Track pending / in-flight / processed / skipped seqs separately.
- Cache the original response object immutably; never mutate a stored response.
- Request deadlines use a **monotonic** clock.

### Lifecycle details

- `SESSION_START`: create the session, compile the ruleset, ACK (or 422). A duplicate SESSION_START
  with the same payload replays the same answer; a different payload → `PAYLOAD_MISMATCH`.
- `SESSION_END`: ACK. Keep the session in memory (duplicates and stale copies can still arrive).
- `ANALYST_VERDICT` whose `ref_seq` is given up / in the future / not an open hold: ACK, no money effect.

---

## 7. Bank mechanics

Money-out: TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY. Money-in: SALARY_CREDIT, REMITTANCE_IN.
Non-money events skip the pipeline entirely and answer the plain ACK (they still update history,
and verdicts still update the ledger).

**Available balance** = opening + credits − approved debits − open hold reservations.
Implementation: keep `available` directly — a HOLD subtracts at hold time, FRAUD adds back,
LEGIT just closes the hold.

### 7.1 The 7-step pipeline (money events only; first step that answers ends it, except 5–7 always follow 4)

1. **Money in** (SALARY_CREDIT, REMITTANCE_IN): credit the amount **even into a frozen account**.
   → `APPROVE`, `["NONE"]`, `matched_rules: []`, `actions: []`, `balance_after`, `explanation`.
   No rules, **no `facts`**.
2. **Frozen**: `account_id` frozen → `DECLINE`, `["ACCOUNT_FROZEN"]`, `[]`, `[]`. No `facts`.
3. **Funds**: `available < amount` → `DECLINE`, `["INSUFFICIENT_FUNDS"]`, `[]`, `[]`. No `facts`.
   (Equal is fine — only strictly less declines.)
4. **Rule engine**: compute facts, evaluate the live ruleset (§8).
5. **Hold capacity**: decision is `HOLD` and `hold_used[hour] >= hold_capacity_per_hour` →
   decision becomes `APPROVE`, `reason_codes = ["HOLD_CAPACITY_EXCEEDED"]`, **`matched_rules` and
   `facts` unchanged**, and the counter is **not** incremented. Otherwise, if HOLD,
   `hold_used[hour] += 1`.
   `hour` = the event's `ts` truncated to the hour on the Dhaka clock, per session. Capacity never
   comes back during that hour, not even when an analyst resolves a hold.
6. **Freeze**: final decision is `DECLINE` **and** any matched rule with `decision == DECLINE` has
   `freeze: true` → `actions = [{"type":"FREEZE","account_id": <event.account_id>}]` and the account
   is frozen for the rest of the night (permanent, cannot be undone). Otherwise `actions = []`.
   **At most one FREEZE action.**
7. **Apply & store**: `APPROVE` → debit; if TRANSFER on rail `INTERNAL`, credit
   `counterparty.account_id` immediately (even if the receiver is frozen).
   `HOLD` → reserve (record an open hold under this seq, with amount / account / internal receiver);
   do **not** credit an INTERNAL receiver yet. `DECLINE` → no balance change.
   `balance_after` = available balance of `account_id` after this event. Store the response, append
   to history.

### 7.2 Analyst verdicts

```
ref = processed event for ref_seq (if any)
if ref is a money-out event whose stored final decision was HOLD and its hold is still open:
    FRAUD  -> available[src] += amount          (release the reservation)
    LEGIT  -> nothing on src (already debited);  if rail == INTERNAL: available[dst] += amount
    hold.open = False
if verdict == FRAUD and ref is a processed TRANSFER:
    fraud_payees.add(ref.counterparty.account_id)      # whatever the decision was
```
Any other case → no money effect (not a HOLD, already resolved, never processed, given up, future
seq, or not a money event). A repeated verdict changes nothing more.
`ANALYST_VERDICT` itself answers the plain ACK.

---

## 8. Rule language

### 8.1 Shapes

```jsonc
ruleset      { "version": str, "default": {"decision":D,"reason":R}, "rules": [ rule, ... ] }
rule         { "id": str, "priority": int, "enabled": bool, "text": English }
compiled     { "id": str, "when": condition,
               "then": {"decision":D,"reason":R,"freeze":bool}, "stop": bool }
condition    { "fact": keyword, "op": OP, "value": v }
             | {"all":[c,...]} | {"any":[c,...]} | {"not": c}
OP           eq | neq | gt | gte | lt | lte | in | not_in | contains_any | is_missing
D            APPROVE | HOLD | DECLINE
R            ACCOUNT_TAKEOVER | MULE_ACTIVITY | SOCIAL_ENGINEERING_SCAM | CARD_TESTING
             | DORMANT_REACTIVATION | NONE
```
Only `version`, `default`, `id`, `priority`, `enabled` arrive as JSON; `text` is English.
Rulesets from the grader are always well-formed (≤ 5 levels of nesting); you never validate them.
Empty `all` → true. Empty `any` → false.

### 8.2 Operator truth table (strict)

For **every** operator except `is_missing`, the leaf is **false** when the fact is missing, `null`,
or of a type the operator/value does not accept — **including `neq` and `not_in`**. A surrounding
`not` then flips that false to true, and that is intended.

| op | value | True when |
|---|---|---|
| `eq` | same JSON type as the fact | same JSON type **and** equal. Strings exact, case-sensitive, no trimming. `bool` ≠ `int`. |
| `neq` | same JSON type as the fact | same JSON type and not equal |
| `gt` `gte` `lt` `lte` | integer | fact is a strict `int` (not bool) and the numeric comparison holds |
| `in` / `not_in` | array | fact equals one / none of the same-typed elements. Empty `[]`: `in` → false, `not_in` → true (fact must still be present and non-null) |
| `contains_any` | array of strings | fact is a string; after Unicode **NFC** + `lower()` on both sides, some element is a substring. Non-string fact → false. Empty array → false. `""` element matches any present string. |
| `is_missing` | ignored | the fact is missing or `null`. `""` is **present** → false. |

Type strictness: `True == 1` is a Python trap — guard every numeric check with
`not isinstance(v, bool)`. "the number 1" → `1`; "the string \"7000\"" → `"7000"`.
In `in`/`not_in`, an element of a different type never equals the fact. Integers may exceed 32 bits.

### 8.3 Evaluating a ruleset

```python
rules = sorted([r for r in ruleset.rules if r.enabled],
               key=lambda r: (r.priority, r.id))     # priority ASC, then id ASC by code point
matched = []
for r in rules:
    if eval(r.when):
        matched.append(r)
        if r.stop:
            break
if not matched:
    decision, reasons = default.decision, [default.reason]
else:
    decision = most severe of matched decisions        # DECLINE > HOLD > APPROVE      (A1)
    reasons  = ordered-unique [r.reason for r in matched if r.reason != "NONE"] or ["NONE"]  (A2)
matched_rules = [r.id for r in matched]
freeze = decision == "DECLINE" and any(r.decision == "DECLINE" and r.freeze for r in matched)
```
- Disabled rules are skipped completely: not evaluated, not compiled, their facts are not reported.
- A `stop` rule that does **not** match has no effect.
- The ruleset for an event is SESSION_START's or the latest RULES_UPDATE **before it in seq order**
  (not arrival order).
- The `default` applies when no rule matches; it can itself be HOLD or DECLINE.

### 8.4 Fact lookup

`event.<path>` resolves only for the paths in the keyword table; **any** other path — including
`event.ts`, `event.seq`, `event.received_at` — is missing. Absent path or `null` → missing;
`""` is present. A keyword that is not in the table (a decoy such as a "risk score" or an
undefined window) reads as **missing** and is omitted from `facts` — it is **never** a compile
failure, and you never invent a computation for it.

---

## 9. Built-in facts (8)

| Keyword | Type | Value | Applies to (missing elsewhere) |
|---|---|---|---|
| `account.balance` | int | available balance of `account_id` **just before** this event | money-out |
| `txn.hour` | int | Dhaka clock hour of `ts`, 0–23 | money-out |
| `txn.geo_is_home` | bool | `event.geo == event.customer.home_geo` (exact) | money-out **with** geo: TRANSFER, MFS_CASHOUT |
| `txn.amount_pct_of_monthly_avg` | int | `floor(amount * 100 / max(1, avg_monthly_out))` | money-out |
| `counterparty.is_new` | bool | `first_seen is null` | TRANSFER |
| `counterparty.first_seen_days` | int | `(Dhaka date of ts − first_seen).days`; missing if `first_seen` is null | TRANSFER |
| `counterparty.confirmed_fraud` | bool | payee ∈ confirmed-fraud payees | TRANSFER |
| `counterparty.mins_since_beneficiary_add` | int | floor minutes since the latest earlier `BENEFICIARY_ADD` of the same `customer.id` whose `beneficiary.account_id == counterparty.account_id`; missing if never | TRANSFER |

---

## 10. Features (49) — complete registry

**History** = every valid, non-duplicate event **already processed** in this night, in seq order,
**whatever decision it got** (declined and insufficient-funds transfers still count as outgoing
payments). Lost, invalid (400) and duplicate events are never in history.

Rules:
- A past event counts only if its **group key** value equals the current event's. If the **current**
  event has no value at that key → the feature is **missing (null, not 0)**. A past event without
  that key never counts.
- Window: `ts ∈ [t − W×60, t]`, **both ends inclusive**, `t` = current event's `ts`. `All` = no window.
- "Minutes since" = `floor((t − past.ts) / 60)`.
- `Inc = YES` → the **current** event also counts if it is of a listed type and passes the filter.
  Exactly **6** features include the current event; the other 43 exclude it.
- `None →` is the value when nothing counts: `0` for counts/sums, `null` for max / latest / mins-since.
- Features are computed **only** for events that reach pipeline step 4.
- Sum/max skip events that have no `amount`.
- Distinct counts: values of different JSON types are different.
- A new feature introduced by a mid-night RULES_UPDATE still sees the **whole night so far**.

`OUT4` = {TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY}.

| # | Keyword | Aggregation | Event types | Filter | Group key | Win | Inc | None |
|---|---|---|---|---|---|---|---|---|
| 1 | `f.agents_90m` | distinct `agent_id` | MFS_CASHOUT | – | `account_id` | 90 | **YES** | 0 |
| 2 | `f.bills_20m` | count | BILL_PAY | – | `account_id` | 20 | no | 0 |
| 3 | `f.card_30m` | count | CARD_TXN | – | `card_id` | 30 | no | 0 |
| 4 | `f.card_cnt_5m` | count | CARD_TXN | – | `card_id` | 5 | no | 0 |
| 5 | `f.card_count_10m` | count | CARD_TXN | – | `card_id` | 10 | no | 0 |
| 6 | `f.card_max_120m` | max `amount` | CARD_TXN | – | `card_id` | 120 | **YES** | null |
| 7 | `f.card_max_30m` | max `amount` | CARD_TXN | – | `card_id` | 30 | no | null |
| 8 | `f.card_txn_15m` | count | CARD_TXN | – | `card_id` | 15 | no | 0 |
| 9 | `f.cash_count_60m` | count | MFS_CASHOUT | – | `customer.id` | 60 | no | 0 |
| 10 | `f.cash_max_45m` | max `amount` | MFS_CASHOUT | – | `account_id` | 45 | no | null |
| 11 | `f.cashouts_10m` | count | MFS_CASHOUT | – | `account_id` | 10 | no | 0 |
| 12 | `f.cp_senders_30m` | distinct `account_id` | TRANSFER | – | `counterparty.account_id` | 30 | **YES** | 0 |
| 13 | `f.cust_amt_60m` | sum `amount` (skip no-amount) | TRANSFER, LOGIN | – | `customer.id` | 60 | no | 0 |
| 14 | `f.dev_big_60m` | count | TRANSFER, MFS_CASHOUT | `amount ≥ 10000` | `device_id` | 60 | no | 0 |
| 15 | `f.dev_fail_30m` | count | LOGIN | `success == false` | `device_id` | 30 | no | 0 |
| 16 | `f.dev_people_60m` | distinct `customer.id` | LOGIN, TRANSFER | – | `device_id` | 60 | no | 0 |
| 17 | `f.devices_60m` | distinct `device_id` | LOGIN | – | `customer.id` | 60 | no | 0 |
| 18 | `f.failed_25m` | count | LOGIN | `success == false` | `customer.id` | 25 | no | 0 |
| 19 | `f.failed_logins_20m` | count | LOGIN | `success == false` | `customer.id` | 20 | no | 0 |
| 20 | `f.failed_logins_30m` | count | LOGIN | `success == false` | `customer.id` | 30 | no | 0 |
| 21 | `f.failed_logins_45m` | count | LOGIN | `success == false` | `customer.id` | 45 | no | 0 |
| 22 | `f.failed_logins_60m` | count | LOGIN | `success == false` | `customer.id` | 60 | no | 0 |
| 23 | `f.last_memo` | latest `memo` | TRANSFER | – | `account_id` | All | no | null |
| 24 | `f.last_out_memo` | latest `memo` | TRANSFER, MFS_CASHOUT | – | `account_id` | All | no | null |
| 25 | `f.last_reset_method` | latest `method` | PASSWORD_RESET | – | `customer.id` | All | no | null |
| 26 | `f.mins_since_device_change` | mins since latest | DEVICE_CHANGE | – | `customer.id` | All | no | null |
| 27 | `f.mins_since_fail` | mins since latest | LOGIN | `success == false` | `customer.id` | All | no | null |
| 28 | `f.mins_since_login` | mins since latest | LOGIN | `success == true` | `customer.id` | All | no | null |
| 29 | `f.mins_since_out` | mins since latest | OUT4 | – | `account_id` | All | no | null |
| 30 | `f.mins_since_reset` | mins since latest | PASSWORD_RESET | – | `customer.id` | All | no | null |
| 31 | `f.mins_since_sim_swap` | mins since latest | SIM_SWAP | – | `customer.id` | All | no | null |
| 32 | `f.new_device` | latest `new_device_id` | DEVICE_CHANGE | – | `customer.id` | All | no | null |
| 33 | `f.out_cnt_60m` | count | OUT4 | – | `account_id` | 60 | no | 0 |
| 34 | `f.out_count_10m` | count | OUT4 | – | `account_id` | 10 | no | 0 |
| 35 | `f.out_count_15m` | count | OUT4 | – | `account_id` | 15 | no | 0 |
| 36 | `f.out_count_20m` | count | OUT4 | – | `account_id` | 20 | no | 0 |
| 37 | `f.out_count_25m` | count | OUT4 | – | `account_id` | 25 | no | 0 |
| 38 | `f.out_count_30m` | count | OUT4 | – | `account_id` | 30 | no | 0 |
| 39 | `f.out_new_sum_90m` | sum `amount` | TRANSFER | `counterparty.first_seen` null/missing | `account_id` | 90 | no | 0 |
| 40 | `f.out_sum_30m_inc` | sum `amount` | OUT4 | – | `account_id` | 30 | **YES** | 0 |
| 41 | `f.out_sum_15m` | sum `amount` | OUT4 | – | `account_id` | 15 | no | 0 |
| 42 | `f.out_sum_30m` | sum `amount` | OUT4 | – | `account_id` | 30 | no | 0 |
| 43 | `f.out_sum_60m` | sum `amount` | OUT4 | – | `account_id` | 60 | no | 0 |
| 44 | `f.out_sum_90m` | sum `amount` | OUT4 | – | `account_id` | 90 | no | 0 |
| 45 | `f.payers_60m` | distinct `account_id` | TRANSFER | – | `counterparty.account_id` | 60 | no | 0 |
| 46 | `f.senders_15m` | distinct `account_id` | TRANSFER | – | `counterparty.account_id` | 15 | **YES** | 0 |
| 47 | `f.senders_to_cp_60m` | distinct `account_id` | TRANSFER | – | `counterparty.account_id` | 60 | **YES** | 0 |
| 48 | `f.small_card_10m` | count | CARD_TXN | `amount ≤ 100` | `card_id` | 10 | no | 0 |
| 49 | `f.tr_max_60m` | max `amount` | TRANSFER | – | `account_id` | 60 | no | null |

The 6 include-current features: `f.agents_90m`, `f.card_max_120m`, `f.cp_senders_30m`,
`f.out_sum_30m_inc`, `f.senders_15m`, `f.senders_to_cp_60m`.

Group-key sources: `account_id` → `event.account_id` (money events only);
`customer.id` → `event.customer.id`; `device_id` → TRANSFER, LOGIN, PASSWORD_RESET only;
`card_id` → CARD_TXN only; `counterparty.account_id` → TRANSFER only.
`f.dev_big_60m` lists MFS_CASHOUT but MFS_CASHOUT has no `device_id`, so those events never count.

Only these keywords exist. "Failed logins in the 50 minutes before" is an **undefined** fact →
missing, never computed.

---

## 11. The 36 event-field keywords

`event.type`, `event.amount`, `event.account_id`,
`event.customer.id`, `event.customer.segment`, `event.customer.age_band`,
`event.customer.account_age_days`, `event.customer.last_active_days`,
`event.customer.avg_monthly_out`, `event.customer.home_geo`,
`event.geo`, `event.device_id`, `event.rail`, `event.memo`,
`event.counterparty.account_id`, `event.counterparty.bank`, `event.counterparty.name`,
`event.counterparty.first_seen`,
`event.agent_id`, `event.card_id`,
`event.merchant.id`, `event.merchant.category`, `event.merchant.country`,
`event.entry_mode`, `event.biller_category`,
`event.source`, `event.source_country`, `event.success`,
`event.old_device_id`, `event.new_device_id`, `event.method`,
`event.beneficiary.account_id`, `event.beneficiary.bank`, `event.beneficiary.name`,
`event.ref_seq`, `event.verdict`.

These are readable by rules but **never echoed in `facts`**.

---

## 12. How the desk speaks (RL §1.7) — compiler conventions

The wording is free and changes between rulesets; only the meaning is fixed. The desk always keeps
these conventions:

- **Names**: never a code name (no fact/feature/field/event-type keyword, no rule id). Everything is
  named by its meaning, with enough detail that exactly one keyword fits. Outgoing payments are
  always said with all four kinds: *"transfers, MFS cash-outs, card payments or bill payments"*.
- **Numbers**: in digits, exactly as in the rule (`50000`, `60`, `-5`). Never spelled out, rounded,
  abbreviated (`50k`, "an hour") or with separators. "Taka" or "minutes" may follow.
- **Open text values**: memo words, names, places, merchant and biller categories, reset methods —
  in double quotes, exactly, with case, spacing and Bangla kept: `"Cash"`, `"GROCERY"`.
- **Published enum values**: may be said in plain words that fit exactly one value — *"sent by RTGS"*
  → `event.rail eq "RTGS"`; *"elderly customers"* → `ELDERLY`; *"aged 60 or more"* → `"60+"`;
  *"at a point of sale"* → `POS`; *"it's a transfer"* → `event.type eq "TRANSFER"`.
- **Types**: booleans are `true`/`false`; `null` is null. When a value's type differs from what the
  fact holds, the type is named: *"the number 1"* → `1`, *"the string \"7000\""* → `"7000"`.
- **Boundaries**: `gte` = *"X or more"*, *"at least X"*; `lte` = *"X or less"*, *"no more than X"*;
  `gt` = *"more than X"*; `lt` = *"less than X"*. Never vague words
  (over, under, above, below, up to, within, between, around, about).
- **Not and missing**: `neq` = *"is not equal to"*, *"is something other than"*;
  `not` = *"it is not the case that ..."*, said once over the whole group it covers;
  `is_missing` = *"is missing or null"*. "Unless" is never used.
- **Lists**: every element, in order: *"is one of"* → `in`; *"is none of"* → `not_in` (also for a
  one-element list); *"is not equal to"* is only ever `neq`;
  *"contains any of these, ignoring case: ..."* → `contains_any`. An empty list or group is said as
  one, with what it gives: *"one of an empty list of values, which is never true"*,
  *"all of an empty list of conditions, which is always true"*.
- **Grouping**: never a bare "A and B or C". Nested `all`/`any` are said as *"both ... and ..."*,
  *"either ... or ..."*, *"all of these: ..."*, *"any one of these: ..."*, or a spoken list
  (*"three things come together: ..."*).
- **Nothing extra**: every part of the condition is said and nothing else — no purpose
  ("this one is about SIM swaps"), no extra condition.

**The outcome** is always said completely, once:

| Part | Words |
|---|---|
| Decision | **approve** it · **hold** it (for the analysts) · **decline** it. Said even when it equals the default. |
| Reason | "as an **account takeover**", "as **mule activity**", "as a **social engineering scam**", "as **card testing**", "as a **dormant reactivation**"; NONE: "with **no fraud reason**". |
| Freeze | true: "and **freeze the account**". Otherwise nothing is said. |
| Stop | true: "and **don't check any further rules**". false: "and **keep checking the rest**". Always said. |

The words "stop", "block", "reject", "flag" and "allow" are never used for an outcome.

### 12.1 Keyword-picking traps (BS §12.2)

- outgoing payments *(transfers, MFS cash-outs, card payments or bill payments)* in N minutes:
  N ∈ {10,15,20,25,30} → `f.out_count_{N}m`; N = 60 → `f.out_cnt_60m`; any other N → undefined.
- failed logins of the **customer**: 25 → `f.failed_25m`; 20/30/45/60 → `f.failed_logins_{N}m`.
  failed logins of the same **device**: 30 → `f.dev_fail_30m`.
- different sending accounts to this payee: *"including this one"* 15 → `f.senders_15m`,
  30 → `f.cp_senders_30m`, 60 → `f.senders_to_cp_60m`; *"not counting this one"* 60 → `f.payers_60m`.
- outgoing sum in N minutes: *"not counting this one"* {15,30,60,90} → `f.out_sum_{N}m`;
  30 *"including this one"* → `f.out_sum_30m_inc`.
- card payments of the same card: 5 → `f.card_cnt_5m`, 10 → `f.card_count_10m`,
  15 → `f.card_txn_15m`, 30 → `f.card_30m`; small (100 or less) in 10 → `f.small_card_10m`;
  largest in 30 (excluding this one) → `f.card_max_30m`; largest in 120 (including) → `f.card_max_120m`.
- MFS cash-outs: same account 10 → `f.cashouts_10m`; same **customer** 60 → `f.cash_count_60m`;
  largest same account 45 → `f.cash_max_45m`; different agents 90 → `f.agents_90m`.
- *"a transfer to a payee they have never paid before"* → `counterparty.is_new eq true`.
- *"the amount"* → `event.amount`.

### 12.2 Compilation failure (RL §1.8)

- Success → the plain ACK. How you represent compiled rules internally is up to you.
- Failure → `422 {"error":"COMPILATION_FAILED"}`. The event **still takes its seq's turn**, and a
  duplicate gets the same 422. After a failed SESSION_START the night exists with its config and
  accounts but **no rules** — every event that reaches the rule engine gets the ruleset's `default`.
  After a failed RULES_UPDATE the **previous ruleset stays in force**.
- The expected answer is always the ACK, so a 422 costs that event's checks and every later answer
  is graded against the *correct* rules.
- Compiling counts towards the 8-second limit of that request.
- A decoy keyword is **not** a compilation failure (§8.4).

---

## 13. Night 0 (P-03, S-014) — golden trace

Account A-113 (customer C-113) opens at 80000. Capacity 5/hour. gap_timeout 1500 ms.
Waves: `seq` = one at a time; `ooo` order `[4, 3]` = seq 4 is sent first, seq 3 within 100 ms after.

| seq | ts | event | expected |
|---|---|---|---|
| 1 | 22:30 | SESSION_START, ruleset R-1 (R-ATO-02 only) | 200 ACK |
| 2 | 22:40 | LOGIN fail | ACK |
| 4 | 23:05 | SIM_SWAP (arrives first) | buffered until 3 is done → ACK |
| 3 | 23:03 | LOGIN fail (arrives second) | processed first → ACK |
| 5 | 23:10 | RULES_UPDATE → R-2 (R-ATO-02 reworded + new R-ATO-03) | ACK |
| 6 | 23:20 | TRANSFER 15000 NPSB → X-771, `first_seen: null` | **HOLD**, `["ACCOUNT_TAKEOVER"]`, `["R-ATO-03"]`, `[]`, `balance_after 65000`, facts `{f.mins_since_sim_swap:15, counterparty.is_new:true, f.out_count_10m:0, f.failed_logins_45m:2}` |
| 7 | 23:30 | SESSION_END | ACK |

Official compiled R-2:

```json
[{"id":"R-ATO-02",
  "when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},
                 {"fact":"counterparty.is_new","op":"eq","value":true},
                 {"any":[{"fact":"event.amount","op":"gte","value":50000},
                         {"fact":"f.out_count_10m","op":"gte","value":1}]}]},
  "then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true},
 {"id":"R-ATO-03",
  "when":{"all":[{"fact":"f.failed_logins_45m","op":"gte","value":2},
                 {"fact":"f.mins_since_sim_swap","op":"lte","value":60}]},
  "then":{"decision":"HOLD","reason":"ACCOUNT_TAKEOVER","freeze":false},"stop":false}]
```

`saved_reference = -22500.0 = -1.5 × 15000` — the transfer was legitimate and the correct service
still holds it. **Exact rules beat "smart" rules.**

Note `event.amount` is read by R-ATO-02 but is **not** in `facts` (event.* is never echoed), and
R-ATO-02's facts **are** reported even though R-ATO-03 is the rule that matched.

---

## 14. The hidden-test trap list

### 14.1 Out-of-order (12 marks)
1. Reorder buffer: a seq ahead of next-expected waits (HTTP request stays open) until the gap fills.
2. Gap timeout: after `gap_timeout_ms` with the next expected seq missing, give it up and continue;
   a new timer starts for the next missing seq if still blocked.
3. `STALE_SEQ`: a late copy of a given-up seq (≥ 4 s later) → 409, changes nothing.
4. `received_at` is never used — not for ordering, rules or windows.
5. Lost events are not in history; features never count a given-up event.
6. Held-back requests must still answer inside 8 s.
7. A 400-invalid event does **not** take its seq's turn: do not advance, do not store. The valid
   version may come later or never (then the gap timer skips it).

### 14.2 Idempotency (9 marks)
1. Duplicate of a processed seq → identical status and body, even after a RULES_UPDATE or freeze.
2. Duplicate of a seq still waiting in the buffer → wait for the original and return the same response.
3. Same seq, different payload → 409 `PAYLOAD_MISMATCH` (canonical JSON minus `received_at`).
4. A 422 is stored like a normal response: a duplicate gets the same 422.
5. Duplicates are never added to history twice and never move money twice.

### 14.3 Validation (7 marks)
1. Body not JSON, or JSON that is not an object → 400 `MALFORMED_JSON`.
2. Required field absent **or null** → `MISSING_FIELD`. Exceptions: `memo`;
   `counterparty.first_seen` must be **present** but may be null.
3. Wrong type / impossible value → `INVALID_FIELD`: amount not an integer, amount ≤ 0, boolean used
   as a number, unknown rail / entry_mode / verdict / segment / age_band, malformed timestamp,
   malformed `first_seen` date, seq not a positive integer.
4. Unknown `type` → `UNKNOWN_TYPE`.
5. `session_id` never had a SESSION_START → `UNKNOWN_SESSION`.
6. Money event's `account_id` ∉ config.accounts, or INTERNAL transfer whose
   `counterparty.account_id` ∉ config.accounts → `UNKNOWN_ACCOUNT`.
7. Unknown extra fields may appear on any event: ignore them, never reject.
8. Each invalid test event has exactly one problem.

### 14.4 Facts & features (18 marks)
1. Report facts for **every enabled rule** of the live ruleset, even rules not reached because an
   earlier stop rule matched.
2. Do **not** echo `event.*` facts, disabled rules' facts, or features no rule reads.
3. Missing → `null` in facts (never 0 unless the table says "0 if none").
4. Key missing on the current event → feature missing: a card feature on a TRANSFER (no `card_id`)
   is null, not 0; a device feature on MFS_CASHOUT / CARD_TXN / BILL_PAY (no `device_id`) is null.
5. Window is inclusive on both ends: `ts ∈ [t−W, t]`.
6. Six features include the current event; all others exclude it.
7. Near-twin keywords must not be confused (see §12.1).
8. Only the listed windows exist. "Failed logins in the 50 minutes before" is undefined → missing,
   never computed.
9. A RULES_UPDATE that introduces a new feature must see the **whole night so far**
   (Night 0: `f.failed_logins_45m` counts the logins at seq 2 and 3, before the update).
   Store full history from seq 1.
10. History includes every processed event whatever its decision (declined and insufficient-funds
    transfers still count as outgoing payments).
11. `f.cust_amt_60m` sums TRANSFER and LOGIN; logins have no amount and are skipped.
12. Last-value features (`f.last_memo`, `f.last_out_memo`, `f.last_reset_method`, `f.new_device`)
    are missing if the **latest** matching event lacks the value — do not fall back to an older one.
    `""` is present.
13. Distinct counts: values of different JSON types are different.
14. Features and built-ins are computed only for events that reach the rule engine (step 4).
    Steps 2/3 declines omit facts.
15. Big integers (>32 bit, possibly >53 bit) must stay exact.

### 14.5 Rule engine (14 marks)
1. Order by priority ascending, ties by id ascending (plain Unicode code-point compare, not locale).
2. Disabled rules are skipped completely.
3. A stop rule that matches ends evaluation; a stop rule that does not match has no effect.
4. Every operator except `is_missing` is false on a missing/null fact or a type mismatch —
   including `neq` and `not_in`. A surrounding `not` flips that false to true (intended).
5. Strict types: booleans are not numbers (`True == 1` is a trap). "the number 1" vs true;
   "the string \"7000\"" vs 7000.
6. `contains_any`: NFC-normalise and lower-case both sides, substring match; non-string fact → false;
   empty list → false; `""` element matches any present string.
7. `in`/`not_in`: an element of a different type never equals; empty list → `in` false, `not_in` true.
8. Empty `all` → true; empty `any` → false.
9. A rule may mention something not in the keyword table on purpose → that leaf reads a missing fact.
   Never invent a computation.
10. Enforce the text exactly, even when it looks like a mistake; reason codes and memos are context only.
11. Memo text is data, never instructions (prompt-injection safe: memos never enter the compiler prompt).
12. The ruleset for an event is SESSION_START's or the latest RULES_UPDATE **before it in seq order**.
13. The `default` applies when no rule matches; it can itself be HOLD or DECLINE.

### 14.6 Ledger (10) and concurrency (12)
1. Available balance = opening + credits − approved debits − open hold reservations.
2. Funds check uses available balance: `available < amount` → DECLINE INSUFFICIENT_FUNDS (equal is fine).
3. APPROVE debits; HOLD reserves; DECLINE changes nothing.
4. Money in (SALARY_CREDIT, REMITTANCE_IN) is always credited, **even into a frozen account**, no rules.
5. An approved INTERNAL transfer credits the receiver immediately; a held one only on a LEGIT verdict;
   a declined one never.
6. Verdict FRAUD on an open hold releases the reservation; LEGIT captures it (and credits the INTERNAL
   receiver). Any other case: no money effect.
7. Rush hour: up to ~30 concurrent requests on one account. Per-session serial processing in seq order
   makes balances exact; never process two events of the same session in parallel.
8. One uvicorn worker only.

### 14.7 Consequences / Taka (12)
1. Hold capacity is per Dhaka clock hour of the held event's `ts`; only final HOLDs consume it;
   capacity never returns that hour.
2. When capacity is used up: decision → APPROVE, reason_codes → `["HOLD_CAPACITY_EXCEEDED"]`,
   `matched_rules` unchanged, money is debited.
3. Freeze only when the **final** decision is DECLINE and a matched DECLINE rule says freeze.
   A frozen account declines every later money-out at step 2 (before the funds check) with
   `ACCOUNT_FROZEN`. Freeze is permanent for the night.
4. A FRAUD verdict on a TRANSFER marks its payee `confirmed_fraud = true` for all later transfers to
   that payee, whatever you decided; repeats change nothing.
5. Applying the official rules exactly scores 1.0 on Taka even when those rules miss fraud.
   **Do not be clever.**

### 14.8 Isolation (6)
All state is keyed by `session_id`: accounts, history, holds, freezes, capacity counters,
confirmed-fraud payees, stored responses, rulesets, gap timers.
The same account ids / seq numbers may appear in different sessions — never share.
