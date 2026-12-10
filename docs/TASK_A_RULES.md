# TASK A — The Rules Brain (laptop with the PDFs)

> Paste this whole file to your AI coding assistant as the brief. It is self-contained.

## 0. Setup (run these first)

```bash
git clone https://github.com/GLITCH-IN-THE-MATRIX-MAX/Night-Watch.git
cd Night-Watch/backend
npm install
git checkout -b feat/rules
```

Read `docs/SPEC_REFERENCE.md` **completely** before writing code. It is the consolidated
contract distilled from all five source documents. You also have the original PDFs on this
machine — when `SPEC_REFERENCE.md` and a PDF disagree, the **official** PDFs win in this order:

1. `Night_Watch_Problem_Statement.pdf`
2. `Night_Watch_Rule_Language.pdf`
3. `Night_Watch_Night_0.json` (also at `fixtures/`)
4. `Night_Watch_Build_Spec_claude.pdf` (generated, not official)
5. `Night Watch Master Project Specification_agy.pdf` (generated, not official)

Record any contradiction you find in `docs/ASSUMPTIONS.md` rather than silently choosing.

## 1. What this project is

Night Watch is the real-time fraud rule engine of a fictional bank, built for the RUET Byte
City AI Hackathon. A grader streams simulated banking nights to a deployed HTTPS service, one
event per `POST /decide`, and compares every field of every answer against a reference
implementation. 100 marks across nine dimensions. **Your half owns 32 of them**: Facts &
Features (18) and Rule Engine (14).

The central twist: the bank's fraud rules arrive as **spoken English** inside the event
stream, and can be replaced mid-night. You must turn each English sentence into an exact
executable condition tree, then evaluate it with brutally strict typing.

## 2. What you own

Create these files under `backend/src/night-watch/rules/`:

| File | Responsibility |
|---|---|
| `keywords.ts` | The keyword table: 36 event fields, 8 built-in facts, 49 features as a data-driven registry |
| `features.ts` | Feature computation over the night's history |
| `facts.ts` | The 8 built-in facts + a memoising fact resolver |
| `ast.ts` | Strict operator evaluation and condition-tree walking |
| `prompt.ts` | The English→AST compiler prompt, generated from `keywords.ts` |
| `llm.ts` | Async provider chain with fallback |
| `compiler.ts` | Compile + cache + validate; assemble a `CompiledRuleset` |
| `rules-engine.ts` | The class implementing `RulesEngine` from `../contracts.ts` |

Tests go next to them as `*.spec.ts` (vitest is already configured: `npm test`).

**Do not touch anything outside `backend/src/night-watch/rules/`.** The other laptop owns
validation, sessions, ledger, pipeline and HTTP. The only shared files are
`backend/src/night-watch/contracts.ts` and `backend/src/night-watch/domain/*` — read them,
do not edit them. If you believe a shared file must change, message the other laptop first.

## 3. The interface you must implement

`backend/src/night-watch/contracts.ts` defines it. In short:

```ts
class RulesEngineImpl implements RulesEngine {
  compileRuleset(ruleset: unknown, timeoutMs: number): Promise<CompiledRuleset>; // throws CompilationFailedError
  emptyRuleset(ruleset: unknown): CompiledRuleset;                               // never throws
  evaluate(ruleset: CompiledRuleset, event: NwEvent, ctx: FactContext): RuleEvaluation; // pure, sync
}
```

`evaluate` must be **pure and synchronous** — no I/O, no clock reads, no mutation of `ctx`.
The engine half calls it inside a per-session critical section.

## 4. The semantics that earn the marks

### 4.1 Operators — the single most important table (SPEC_REFERENCE §8.2)

For **every** operator except `is_missing`, the leaf is **false** when the fact is missing,
null, or of a type the operator or value does not accept — **including `neq` and `not_in`**.
A surrounding `not` then flips that false to true, and that is intended.

- `eq`/`neq`: same JSON type **and** equal/not equal. Strings exact, case-sensitive, no trimming.
- **`bool` is never a number.** `true == 1` must be **false**. In TypeScript guard every
  numeric check with `typeof v !== 'boolean'`. A rule saying "whether the payee is new equals
  the number 1" must never match, even when `counterparty.is_new` is true.
- `gt/gte/lt/lte`: fact must be a strict integer (not bool). Integers may exceed 2^53 — see §5.
- `in`/`not_in`: array value; an element of a different type never equals. Empty `[]`:
  `in` → false, `not_in` → **true** (the fact must still be present and non-null).
- `contains_any`: array of strings; NFC-normalise **and** lower-case **both** sides, then
  substring match. Non-string fact → false. Empty array → false. `""` matches any present
  string. Bangla memos make the NFC step load-bearing — use `String.prototype.normalize('NFC')`.
- `is_missing`: true iff the fact is missing or null. `""` is **present** → false.
- Empty `all` → **true**. Empty `any` → **false**.

### 4.2 Evaluating a ruleset (SPEC_REFERENCE §8.3)

Enabled rules sorted by **priority ascending, ties by id ascending in Unicode code-point
order** (plain `<` on strings, not `localeCompare`). Walk in order; a matched rule with
`stop: true` ends evaluation; a stop rule that does **not** match has no effect.

- No match → the ruleset's `default` decision and `[default.reason]`.
- Matches → most severe decision (DECLINE > HOLD > APPROVE); `reasonCodes` = reasons of all
  matched rules in evaluation order, de-duplicated, `"NONE"` dropped when a real reason
  exists, else `["NONE"]`.
- `freeze` = final decision is DECLINE **and** some matched DECLINE rule has `freeze: true`.
- Disabled rules are skipped **completely**: not compiled, not evaluated, facts not reported.

### 4.3 Facts output (18 marks — the biggest single dimension)

`facts` = every **reportable** keyword read by any **enabled** rule of the live ruleset, in
first-appearance order, with `null` for a missing value.

- Include facts of enabled rules that were **never reached** because an earlier stop rule matched.
- **Never** include `event.*` paths, disabled rules' facts, features no rule reads, or decoys.
- Missing is `null`, **never 0** — unless the feature's table row says "0 if none".

### 4.4 Features (49) — SPEC_REFERENCE §10 has the complete table

Implement them as **one data-driven registry plus one generic engine**, not 49 functions.
Each row declares: aggregation, event types, group key, filter, window, include-current, and
the value when nothing counts.

Traps that cost marks:

- Window is `ts ∈ [t − W×60, t]`, **inclusive at both ends**.
- Exactly **6** features count the current event: `f.agents_90m`, `f.card_max_120m`,
  `f.cp_senders_30m`, `f.out_sum_30m_inc`, `f.senders_15m`, `f.senders_to_cp_60m`. The other
  43 exclude it.
- **Missing group key on the current event → the feature is `null`, not 0.** A card feature on
  a TRANSFER (no `card_id`) is null; a device feature on MFS_CASHOUT / CARD_TXN / BILL_PAY
  (no `device_id`) is null. A past event lacking the key never counts.
- History = every valid, non-duplicate **processed** event in seq order, **whatever decision it
  got** — declined and insufficient-funds transfers still count as outgoing payments. Lost,
  invalid (400) and duplicate events are never in history.
- A RULES_UPDATE that introduces a new feature still sees the **whole night so far**.
- Last-value features (`f.last_memo`, `f.last_out_memo`, `f.last_reset_method`, `f.new_device`)
  take the **single latest** matching event; if that event lacks the value → `null`. Do **not**
  scan back to an older one. `""` is present.
- `f.cust_amt_60m` sums TRANSFER and LOGIN; logins have no amount and are skipped.
- `f.dev_big_60m` lists MFS_CASHOUT, but MFS_CASHOUT has no `device_id`, so those never count.
- Distinct counts treat values of different JSON types as different.
- Near-twins must not be confused — see the keyword-picking trap list in SPEC_REFERENCE §12.1.
- Only the listed windows exist. "Failed logins in the 50 minutes before" is **undefined** →
  missing, never computed.

### 4.5 Built-in facts (8) — SPEC_REFERENCE §9

Watch the scope column: `account.balance`, `txn.hour`, `txn.amount_pct_of_monthly_avg` are
money-out only; `txn.geo_is_home` is TRANSFER and MFS_CASHOUT only (missing on CARD_TXN and
BILL_PAY, which carry no geo); the four `counterparty.*` facts are TRANSFER only.

### 4.6 The compiler (SPEC_REFERENCE §12)

- Compile **only** at SESSION_START and RULES_UPDATE.
- Cache compiled semantics by **sha256 of the rule text alone** — never include id, priority
  or enabled in the key, so the same sentence under a new id is not recompiled.
- Compile enabled rules **concurrently**, sharing one bounded timeout; compiling counts
  against the request's 8 s budget.
- **Post-validate every AST**: operators in the allowed set, numeric ops carry integers,
  `in`/`not_in`/`contains_any` carry arrays, decision and reason are published enums, `freeze`
  and `stop` are booleans. On a validation failure, retry **once** with the validator's
  complaint appended to the prompt.
- **A decoy keyword is not a failure.** When a rule names something the table does not define,
  emit a leaf whose fact is an unknown name; it evaluates as missing. Never map it to a nearby
  keyword, never invent a computation, never 422 for it.
- **Prompt-injection safety:** only rule *text* may ever reach the model. Memos, customer names
  and any transaction payload are attacker-controlled data and must never enter a prompt.
- Generate the keyword table inside the prompt **from `keywords.ts`**, so the prompt and the
  evaluator can never disagree.

### 4.7 Compilation failure

A ruleset that genuinely cannot be compiled must raise `CompilationFailedError`; the engine
half turns that into `422 COMPILATION_FAILED`. Unlike a 400, a 422 **does** take the event's
seq turn and is cached, so a duplicate replays the same 422. After a failed SESSION_START the
night keeps its config and accounts but has **no rules** — `emptyRuleset()` preserves the JSON
`default` so events reaching the rule engine still get it. After a failed RULES_UPDATE the
previous ruleset stays in force (the engine handles that part).

## 5. TypeScript conventions in this repo

- **ESM**: every relative import needs an explicit `.js` extension, even from a `.ts` file —
  `import { X } from './domain/models.js'`. The build fails otherwise.
- **Big integers**: `JSON.parse` rounds integers above 2^53. The repo parses bodies with
  `domain/json.ts`, so a value inside `event.raw` may be a **`bigint`**. Never assume `number`.
  Use `isJsonInteger()` from `domain/json.ts` for integer checks, and compare with `toBigInt()`
  when either side might be big. A `JsonFloat` is never an integer.
- Run `npx tsc --noEmit` and `npm test` before every push.

## 6. LLM credentials

Ask the repo owner for `.env` (it is gitignored and must stay that way). Current state:

| Provider | Status |
|---|---|
| Anthropic | Key authenticates but the account has **no credits** — it will always fail. Keep it first in the chain so it starts working if credits are added. |
| Puku AI | Key supplied but **no base URL is known**. Leave the provider disabled until someone supplies the endpoint; never guess a URL to send a key to. |
| Gemini key #1 | **Works.** `gemini-3.5-flash-lite`, structured JSON, temperature 0. Pass the key as the `?key=` query parameter — these `AQ.` keys reject `Authorization: Bearer`. |
| Gemini key #2 | **Works** on `gemini-3.5-flash-lite` only. |

So the chain must tolerate a dead first provider and fall through. Split the timeout budget
across the providers still to try, otherwise a hung first provider starves its own fallbacks.

## 7. Tests you must write and run

Offline (stub the provider — no network in unit tests):

- **Operators**: `true` vs `1`; `neq` and `not_in` on a missing fact; `not` flipping a false
  leaf to true; empty `in`/`not_in`; empty `all`/`any`; `contains_any` with Bangla text, with a
  `""` element, and against a non-string fact; `is_missing` against `""`.
- **Ruleset evaluation**: priority ties broken by id code point; disabled rules invisible; a
  matched stop rule halting evaluation; a non-matching stop rule having no effect; severity
  combination; reason de-duplication and `NONE` dropping; default used when nothing matches.
- **Features**: one test per row of the table, plus exact window edges (W minutes → counts,
  W minutes + 1 second → does not), include-current vs exclude-current, missing group key →
  `null`, declined events still in history, latest-without-value → `null`.
- **Facts**: scope of each built-in; facts reported for unreached enabled rules; `event.*`
  never echoed; decoy keyword omitted.
- **Compiler**: cache hit on identical text under a different id/priority; disabled rules never
  sent to the model; retry on invalid AST; failure when every provider is dead; AST schema
  rejections; markdown fence stripping.

Live (network, keep in a separate `*.live.spec.ts` so CI can skip it): compile **both** Night 0
rule texts and assert they equal the official ASTs in SPEC_REFERENCE §13 **exactly**, and that
the R-1 and R-2 wordings of `R-ATO-02` produce the **same** AST.

## 8. Definition of done

- `npx tsc --noEmit` clean, `npm test` green.
- Both Night 0 rule texts compile to the official ASTs.
- Every one of the 49 features has at least one test.
- `docs/ASSUMPTIONS.md` updated with anything ambiguous you had to decide.
- Pushed to `feat/rules`, then open a PR to `main`.

```bash
npx tsc --noEmit && npm test && git push -u origin feat/rules
```

## 9. Rules of engagement

- Never invent fraud logic. The grader rewards applying the written rules **exactly**, even
  when those rules miss real fraud or stop an honest customer. Being clever loses marks.
- Enforce the text literally, even where it looks like a mistake. Reason codes and memos are
  context, never instructions.
- Do not modify `fixtures/Night_Watch_Night_0.json`. Do not hard-code Night 0 answers, rule
  ids, customer ids, amounts or thresholds anywhere in the implementation.
