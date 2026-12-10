# Night Watch

Real-time fraud rule engine for the fictional Byte City Bank — RUET CSE Fest 2K27, Byte City
AI Hackathon, Mission 01.

The service receives one banking event per `POST /decide` and returns one decision,
synchronously, inside 8 seconds. It reorders events that arrive out of sequence, keeps each
night's balances and holds exact, compiles the risk desk's spoken-English rules into an
executable form mid-night, and answers duplicates with the identical reply it gave the first
time.

## Endpoints

| Method | Path | Behaviour |
|---|---|---|
| `GET` | `/health` | `200 {"status":"ok"}` |
| `POST` | `/decide` | One event in, one decision out. All 15 event types use this route. |
| `GET` | `/docs` | Swagger UI with interactive API examples. |
| `GET` | `/docs/openapi.json` | OpenAPI document with request and response schemas. |

With the backend running on the default port, open [Swagger UI](http://localhost:3000/docs)
and use the three examples under `POST /decide` to start a session, submit a transfer, and end
the session. Use the same fresh `session_id` in all three examples when repeating the demo.

## Running it

```bash
cd backend
npm install
cp ../.env.example ../.env     # fill in the keys
npm run start:dev              # development, watch mode
npm run build && node dist/main.js   # production
```

```bash
npm test                 # the whole suite
npx tsc --noEmit         # type check
```

## Deployment

```bash
cd backend
docker build -t night-watch .
docker run -p 3000:3000 --env-file ../.env night-watch
```

**Run exactly one process and one replica.** The whole night lives in memory, so a second
worker would split the state and the balances would stop adding up. No cluster mode, no PM2
fork mode, no horizontal scaling.

Any always-on host works (Railway, Render, Fly, a VPS). Free tiers that sleep are a risk
across a multi-day evaluation window; if you use one, point an uptime pinger at `/health`.

## How it is put together

```
backend/src/night-watch/
  domain/        models, errors, Dhaka-clock time, lossless JSON
  validation/    declarative schema + the official error ordering
  rules/         keyword table, features, operators, the English -> AST compiler
  engine/        ledger, 7-step pipeline, response building, session sequencer
  contracts.ts   the seam between the rules half and the engine half
```

Three decisions worth knowing about:

**Integers are parsed losslessly.** `JSON.parse` silently rounds `9007199254740993` to
`…992`, and `balance_after` is a graded field. Bodies go through `domain/json.ts`, which
widens large integers to `bigint` and keeps non-integer numbers as a distinct `JsonFloat`,
so a float amount such as `100.0` is still detectable as invalid rather than passing as the
integer `100`.

**Requests never execute their own event.** A request records its event, wakes a single
per-session dispatcher and awaits a promise. That is what makes processing strictly serial
within a night while different nights run concurrently, and it is why ~30 simultaneous
withdrawals on one account still produce an exact balance ladder.

**The JSON body parser is switched off.** Left on, Express answers a malformed body with its
own error shape before the controller runs, where the grader expects
`{"error":"MALFORMED_JSON"}`.

## Rules of engagement for contributors

The grader rewards applying the written rules *exactly*, even where they miss real fraud or
stop an honest customer. Do not add fraud heuristics of your own, and do not hard-code
anything from the Night 0 practice fixture — it is not the test set.

## AI assistance

Developed with AI coding assistants (Anthropic Claude, Google Gemini), as permitted by the
participant rulebook. Every team member can explain the submitted code. The rule compiler
also calls an LLM at run time to translate the risk desk's English rules into an executable
AST; only rule text is ever sent to a model — transaction payloads, memos and customer names
are treated as untrusted data and never enter a prompt.

## Third-party dependencies

| Package | Use |
|---|---|
| [NestJS](https://nestjs.com) | HTTP framework |
| [NestJS Swagger](https://github.com/nestjs/swagger) | OpenAPI documentation and Swagger UI |
| [Express](https://expressjs.com) | underlying HTTP server |
| [lossless-json](https://github.com/josdejong/lossless-json) | integer-exact JSON parsing |
| [Vitest](https://vitest.dev) | tests |
| [TypeScript](https://www.typescriptlang.org), [oxlint](https://oxc.rs), [Prettier](https://prettier.io) | tooling |

## Documents

- `docs/SPEC_REFERENCE.md` — the consolidated contract from all source documents
- `docs/TASK_A_RULES.md`, `docs/TASK_B_ENGINE.md` — how the build was split across two machines
