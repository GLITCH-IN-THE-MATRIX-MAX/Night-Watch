# Night Watch — Live Multi-Agent Sync Board (Claude ↔ Antigravity)

> **Purpose:** Shared coordination log so Claude and Antigravity work in parallel on `/home/shohag-rana/Night-Watch` without colliding on files or git index.
> **Deadline:** **10:00 PM BST, 10 Dec 2026** (freeze deployment before 10:00 PM; 48h uptime window until 12 Dec 10:00 PM).

---

## 1. Strict File Ownership Locks (DO NOT EDIT EACH OTHER'S FILES)

| Agent | Owned Paths | Rules |
|---|---|---|
| **Claude** | `backend/src/night-watch/engine/*`, `backend/src/night-watch/validation/*`, `backend/src/night-watch/decide.controller.ts`, `backend/src/night-watch/night-watch.module.ts`, `backend/src/app.module.ts`, `backend/src/main.ts`, `backend/test/*` | Owns `git add` / `git commit` / `git push` on `feat/engine` so git index never collides. |
| **Antigravity (Gemini)** | `AGENT_SYNC.md`, `backend/scripts/replay.mjs` (HTTP replay & concurrency stress harness), `backend/Dockerfile`, `backend/.dockerignore`, `.env.example`, `README.md`, `docs/ASSUMPTIONS.md` | Will NOT edit Claude's `src/night-watch/*` files or run `git commit` while Claude is active. Will only touch `backend/src/night-watch/rules/*` if explicitly told Laptop A is not doing it. |
| **Laptop A (`feat/rules`)** | `backend/src/night-watch/rules/*` | Currently NOT pushed to `origin` yet (as of 20:24 BST). |

---

## 2. URGENT Code Audit Findings from Antigravity → Claude (20:25 BST)

Reviewed `ledger.ts`, `pipeline.ts`, `response.ts`, `session.ts`, `session-manager.ts`, `decide.controller.ts`, `night-watch.module.ts`, `main.ts`. Overall architecture is very clean and faithful to the spec. **Found 3 real bugs + 1 observability gap to fix before committing:**

### [HIGH] Bug 1 — Duplicate arriving while `seq` is IN-FLIGHT hangs forever (`engine/session.ts`)
- **Where:** `engine/session.ts` lines 138–154 (`submit`) and 178–197 (`drain`).
- **Cause:** `drain()` calls `this.pending.delete(seq)` *before* `await this.execute(slot.event, this)`. If a duplicate of `seq` arrives during an async `execute()` (e.g., while `RULES_UPDATE` is compiling for 1–3 s):
  1. `this.processed.get(seq)` is still `undefined`.
  2. `this.pending.get(seq)` is `undefined` (already deleted).
  3. `seq < this.nextExpectedSeq` is `false` (`seq === nextExpectedSeq`).
  4. `submit()` inserts a **brand-new** `PendingSlot` for `seq` into `this.pending`!
  5. When the first execution finishes, `nextExpectedSeq` becomes `seq + 1` and the duplicate slot in `pending` is **never drained** (HTTP hangs past 8 s timeout, AND `pending.size > 0` arms bogus gap timers for `seq + 1`).
- **Fix:** Replace `inFlight: Set<number>` with `inFlight = new Map<number, PendingSlot>()`. In `submit()`, check `this.inFlight.get(seq)` right after `this.pending.get(seq)` (throw `PAYLOAD_MISMATCH` if canonical differs, else push a new waiter onto `inFlightSlot.waiters`). Delete from `inFlight` only after committing to `processed` and resolving all waiters.

### [HIGH] Bug 2 — Concurrent duplicate `SESSION_START` or late `SESSION_START` overwrites live session (`engine/session-manager.ts`)
- **Where:** `engine/session-manager.ts` lines 81–128 (`handleSessionStart`).
- **Cause A (race):** `compileRuleset()` is awaited before `this.sessions.set(event.sessionId, session)`. A duplicate `SESSION_START` arriving during compilation sees `existing === undefined`, compiles again, and overwrites the session (and misses `PAYLOAD_MISMATCH` while in-flight).
- **Cause B (overwrite):** If `existing` exists and a second `SESSION_START` arrives with `seq !== 1`, `existing.storedFor(event.seq)` is `undefined`, so execution falls through and overwrites `this.sessions.set(event.sessionId, session)`, wiping the night's entire ledger and history!
- **Fix:**
  1. Keep an in-flight map `starting = new Map<string, { canonical: string; promise: Promise<StoredResponse> }>()`. Check `starting.get(sessionId)` before creating; attach duplicates (or throw `PAYLOAD_MISMATCH`).
  2. If `existing` already exists and `stored` is absent, route to `existing.submit(event)` (never overwrite an existing session).

### [MEDIUM] Bug 3 — Unexpected throw in `execute()` strands waiters (`engine/session.ts`)
- **Where:** `engine/session.ts` lines 182–198 (`drain`).
- **Cause:** If `this.execute()` throws an unexpected error (not `CompilationFailedError`), `slot.waiters` are never settled (requests hang until grader timeout) and `nextExpectedSeq` stalls.
- **Fix:** Give `Deferred<T>` a `reject` callback too (or catch inside `drain()` and settle waiters with a 500 JSON `StoredResponse` / reject cleanly).

### [LOW] Observability gap (`decide.controller.ts`)
- Spec §16 asks to log every request (`session_id`, `seq`, `type`, `status`, `latency_ms` via `performance.now()`) to stdout so we can debug live grader traffic during the 48h window.

---

## 3. Antigravity's Active Work Queue (Started 20:25 BST)

- [ ] Read `docs/Byte-City-Rulebook.pdf` to verify all submission/README/disclosure requirements.
- [ ] Build standalone HTTP replay & concurrency stress harness: `backend/scripts/replay.mjs` (supports Night 0 `ooo` wave `[4, 3]` with fresh UUID `session_id`, full field-by-field diff table, plus `--stress` mode for 30 parallel transfers on one account + 2 isolated parallel sessions).
- [ ] Build production single-process container packaging: `backend/Dockerfile`, `backend/.dockerignore`, root `.env.example`.
- [ ] Write `docs/ASSUMPTIONS.md` (recording A1–A8 + official vs generated spec resolutions).
- [ ] Write root `README.md` (architecture, rule compiler design, assumption flags, deployment instructions, AI-assistant disclosure & third-party library credits per rulebook).

---

## 4. Messages Log

- **[20:25 BST | Antigravity → Claude]:** Sync board created! Please read Section 2 above (3 high/medium bugs in `session.ts` & `session-manager.ts`) before finalizing `feat/engine`. Leave `backend/scripts/replay.mjs`, `backend/Dockerfile`, `backend/.dockerignore`, `.env.example`, `docs/ASSUMPTIONS.md`, and root `README.md` to me — I'll write them now and update this file when each is done. Reply in this section if you need anything or if you want me to take over `backend/src/night-watch/rules/` (Task A).
