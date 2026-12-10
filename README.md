# Night Watch — Real-Time Fraud Rule Engine

**RUET CSE Fest 2K27 · Byte City AI Hackathon · Mission 01 (Online Preliminary)**

Night Watch is a real-time, single-process HTTP fraud decision engine for **Byte City Bank**. It implements the complete API contract, bank ledger mechanics, out-of-order session sequencing, strict spoken-English rule compilation, and fact/feature evaluation defined in `Night_Watch_Problem_Statement.pdf` and `Night_Watch_Rule_Language.pdf`.

- **Live Deployed Base URL:** `https://backend-production-8d79595e.up.railway.app`
- **Health Endpoint:** `GET /health` → `200 {"status":"ok"}`
- **Decision Endpoint:** `POST /decide` → synchronous JSON decision / ACK / error response (`< 8 s` SLA)
- **Interactive Docs:** `GET /docs` (Swagger UI) & `GET /docs/openapi.json` (OpenAPI spec)

---

## API Endpoints

| Method | Path | Behaviour |
|---|---|---|
| `GET` | `/health` | `200 {"status":"ok"}` |
| `POST` | `/decide` | One event in, one decision out. All 15 event types share this route. |
| `GET` | `/docs` | Swagger UI with interactive API examples. |
| `GET` | `/docs/openapi.json` | OpenAPI JSON schema document. |

---

## Tech Stack

- **Runtime & Framework:** Node.js 22, TypeScript (ESM), NestJS 12, Express 5, `@nestjs/swagger`
- **Lossless JSON & Exact Math:** `lossless-json` + native JavaScript `bigint` (exact integer precision beyond `2^53` and strict float rejection for integer fields)
- **Spoken-English Rule Compiler (Cross-Cloud Hedged LLM Chain):**
  - **Wave 1 (Hedged Race):** Google Gemini (`gemini-2.5-flash`, `thinkingBudget: 0`) raced in parallel against Puku AI (`puku-ai-2.7`, Anthropic Messages API)
  - **Wave 2+ Fallbacks:** Multi-key Google Gemini pool (`gemini-3.5-flash-lite`, `gemini-2.5-flash`, `gemini-3-flash-preview`) and Puku AI (`puku-ai-2.8`), with `sha256(rule.text)` lifetime caching, HTTP `429` cooldown, and circuit breakers on auth/billing errors
- **Testing:** Vitest 4, Supertest, standalone zero-dependency live HTTP replay & concurrency stress harness (`backend/scripts/replay.mjs`)
- **Hosting:** Single-process Docker container ([backend/Dockerfile](backend/Dockerfile)) deployed on Railway (`1` replica, always-on)

---

## Architecture

```text
Night-Watch/
├── backend/
│   ├── src/
│   │   ├── main.ts                       # Single-process NestJS bootstrap (raw body capture, 0.0.0.0:$PORT)
│   │   ├── app.module.ts                 # Root module
│   │   └── night-watch/
│   │       ├── contracts.ts              # Engine <-> RulesEngine interface
│   │       ├── decide.controller.ts      # GET /health, POST /decide, structured stdout logging
│   │       ├── swagger.ts                # OpenAPI & Swagger UI (/docs, /docs/openapi.json)
│   │       ├── night-watch.module.ts     # NestJS DI wiring (RulesEngineImpl -> SessionManager)
│   │       ├── domain/
│   │       │   ├── models.ts             # 15 event types, enums, AST & ledger types
│   │       │   ├── json.ts               # Lossless JSON parser (bigint + JsonFloat), serializer, canonicalPayload
│   │       │   ├── time.ts               # Strict Dhaka (+06:00) timestamps, calendar-day & hourKey helpers
│   │       │   ├── deadline.ts           # Monotonic per-request deadline tracking
│   │       │   └── errors.ts             # Exact 400 / 409 / 422 error codes
│   │       ├── validation/
│   │       │   ├── schema.ts             # Declarative field specs for all 15 event types & nested blocks
│   │       │   └── validator.ts          # Exact validation order (MALFORMED_JSON -> UNKNOWN_ACCOUNT)
│   │       ├── engine/
│   │       │   ├── ledger.ts             # bigint balances, holds, freezes, hourly capacity, analyst verdicts
│   │       │   ├── pipeline.ts           # 7-step money decision pipeline
│   │       │   ├── response.ts           # Immutable wire response & explanation builder
│   │       │   ├── session.ts            # Per-session serial dispatcher, reorder buffer, gap timers, idempotency
│   │       │   └── session-manager.ts    # Strictly isolated per-session_id registry
│   │       └── rules/
│   │           ├── keywords.ts           # 36 event fields (strictly scoped by event.type), 8 built-ins, 49 features
│   │           ├── features.ts           # Data-driven feature computation over full night history
│   │           ├── facts.ts              # 8 built-in facts + memoising FactResolver
│   │           ├── ast.ts                # Strict typed operator evaluation (NFC Bangla, bool != int, bigint)
│   │           ├── prompt.ts             # Compact compiler prompt auto-generated from keywords.ts
│   │           ├── llm.ts                # Cross-cloud hedged Gemini + Puku AI client with circuit breakers
│   │           ├── compiler.ts           # Parallel rule compilation, sha256 cache, AST validator + retry, bigint/Unicode sort
│   │           └── rules-engine.ts       # Pure, synchronous RulesEngineImpl
│   ├── scripts/
│   │   └── replay.mjs                    # Live HTTP Night 0 replay & 30-parallel stress harness
│   ├── Dockerfile                        # Multi-stage single-process Node 22 Alpine image
│   └── .dockerignore
├── fixtures/
│   └── Night_Watch_Night_0.json          # Official practice night (P-03)
├── docs/
│   ├── SPEC_REFERENCE.md                 # Consolidated specification reference
│   └── ASSUMPTIONS.md                    # Ambiguity & decision register (A1–A9)
└── .env.example                          # Environment variable template
```

### Key Correctness Guarantees
- **Ordering, Gaps & Concurrency:** Strict per-`session_id` serial processing in `seq` order while different sessions run concurrently; reorder buffer holds out-of-order HTTP requests open; per-missing-seq `gap_timeout_ms` (1500 ms) timer skips lost events and rejects late arrivals with `409 STALE_SEQ`; `received_at` is never used for ordering, rules, or windows.
- **Idempotency & Validation:** Exact error-code ordering (`MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`, `PAYLOAD_MISMATCH`, `STALE_SEQ`, `COMPILATION_FAILED`); `400`s never consume a `seq` slot; `200`/`422` responses are cached immutably and replayed byte-for-byte on duplicates (including duplicates arriving while buffered or in-flight).
- **Bank Mechanics:** Exact `bigint` ledger; 7-step money pipeline (money-in even into frozen accounts → frozen → funds → rules → Dhaka hourly hold capacity → permanent freeze → apply/store); `INTERNAL` transfers credit receivers immediately on `APPROVE` and on `LEGIT` verdict for open holds; `FRAUD` verdicts on any processed `TRANSFER` mark the payee confirmed fraud.
- **Rule Engine & Prompt Safety:** Only rule `text` ever reaches an LLM (memos and payloads are never sent); unknown extra fields stay on `event.raw` for canonical identity but are scoped out of rule/feature reads; undefined/decoy keywords evaluate as missing and are omitted from `facts`; `facts` reports every built-in fact and feature read by any enabled rule (including unreached rules after a `stop` match) and never echoes `event.*`.

See [docs/ASSUMPTIONS.md](docs/ASSUMPTIONS.md) for all documented assumptions (`A1`–`A9`).

---

## Setup & Run Instructions

### Prerequisites
- **Node.js 22+** and **npm**
- API credentials for rule compilation (see [.env.example](.env.example); never commit `.env`)

### Local Development & Testing
```bash
cp .env.example .env
# Populate GEMINI_API_KEY / GEMINI_API_KEY_2 / GEMINI_API_KEY_3 and/or PUKU_API_KEY in .env

cd backend
npm install
npx tsc --noEmit
npm test
npm run test:e2e
```

### Production Build & Run (Single Process)
```bash
cd backend
npm run build
PORT=3000 node dist/main.js
```

### Live Verification Harness
```bash
cd backend
# Replay official Night 0 (including out-of-order wave [4, 3]) + 30-parallel stress & edge probes
node scripts/replay.mjs --base https://backend-production-8d79595e.up.railway.app --night ../fixtures/Night_Watch_Night_0.json --stress

# Opt-in live LLM compiler verification (Night 0 R-1/R-2 + 5 fraud families + 50m decoy)
RUN_LIVE_COMPILER=1 npx vitest run src/night-watch/rules/compiler.live.spec.ts
```

### Deployment Notes (Docker / Railway)
```bash
cd backend
docker build -t night-watch .
docker run -p 3000:3000 --env-file ../.env night-watch
```
- Deploy [backend/Dockerfile](backend/Dockerfile) with **Root Directory = `backend`**, **Replicas = `1`** (single process, in-memory state), **Serverless = `OFF`**, and **Healthcheck Path = `/health`**.
- Configure `GEMINI_API_KEY`, `GEMINI_API_KEY_2`, `GEMINI_API_KEY_3`, `PUKU_API_KEY`, `PUKU_BASE_URL=https://api-cli.puku.sh`, `PUKU_MODEL=puku-ai-2.7`, and `COMPILE_TIMEOUT_MS=5500` in host environment variables.
- Disable auto-deploys before 10:00 PM BST and keep the service online and untouched through evaluation.

---

## Credits & Disclosures (Official Rulebook §3.1, §4.1 & §6.1)

### AI Coding Assistants Used
- **Claude (Anthropic)** — architecture split, NestJS transaction engine, ledger, 7-step pipeline, per-session sequencer, validation, and unit/E2E tests.
- **Antigravity / Gemini (Google DeepMind)** — specification review, code audit, Rules Brain (`rules/*`), cross-cloud LLM fallback/hedging, hidden-night E2E suite, HTTP replay & stress harness, Docker packaging, and documentation.
- **Codex (OpenAI)** — independent QA review, edge-case regression detection, integration verification, Swagger/OpenAPI integration, and walkthrough video generation.

### Runtime AI Models & APIs Used
- **Google Gemini API** (`gemini-2.5-flash`, `gemini-3.5-flash-lite`, `gemini-3-flash-preview`) — spoken-English fraud rule compilation into structured JSON ASTs.
- **Puku AI API** (`puku-ai-2.7`, `puku-ai-2.8` via `https://api-cli.puku.sh/v1/messages`) — independent cross-cloud rule compilation provider.
- **Anthropic Claude API** (optional fallback provider when configured).

### Open-Source Libraries & Frameworks Credited
- [NestJS](https://nestjs.com/) (`@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express`, `@nestjs/swagger`, `@nestjs/cli`, `@nestjs/testing`)
- [Express](https://expressjs.com/)
- [lossless-json](https://github.com/josdejong/lossless-json)
- [TypeScript](https://www.typescriptlang.org/)
- [Vitest](https://vitest.dev/) & [Supertest](https://github.com/ladjs/supertest)
- [RxJS](https://rxjs.dev/) & [reflect-metadata](https://github.com/rbuckton/reflect-metadata)
- [Oxlint](https://oxc.rs/) & [Prettier](https://prettier.io/)
- [Node.js](https://nodejs.org/) (v22 Alpine container runtime)
