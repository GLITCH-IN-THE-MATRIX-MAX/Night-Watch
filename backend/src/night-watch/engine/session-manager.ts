/**
 * The registry of nights, and the place where one event becomes one answer.
 *
 * Isolation is the whole point of this file: every map below is keyed by `session_id`, and
 * nothing is ever read across sessions. The same account ids and the same seq numbers turn
 * up in different nights and must never meet.
 */

import { Injectable } from '@nestjs/common';
import { performance } from 'node:perf_hooks';

import { assertRequestTime, beforeDeadline, REQUEST_BUDGET_MS } from '../domain/deadline.js';
import {
  ApiError,
  COMPILATION_FAILED,
  CompilationFailedError,
  PAYLOAD_MISMATCH,
  REQUEST_TIMEOUT,
  UNKNOWN_SESSION,
} from '../domain/errors.js';
import { canonicalPayload, toBigInt } from '../domain/json.js';
import {
  ANALYST_VERDICT,
  type CompiledRuleset,
  MONEY_EVENTS,
  type NwEvent,
  RULES_UPDATE,
  SESSION_START,
  type StoredResponse,
  ACK_BODY,
} from '../domain/models.js';
import type { RulesEngine } from '../contracts.js';
import { validateAccounts } from '../validation/validator.js';
import { Ledger, accountsFromConfig } from './ledger.js';
import { runMoneyPipeline } from './pipeline.js';
import { Session } from './session.js';

function ack(): StoredResponse {
  return { status: 200, body: ACK_BODY, canonical: '' };
}

@Injectable()
export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  /** SESSION_STARTs whose ruleset is still compiling, so duplicates can join rather than race. */
  private readonly starting = new Map<
    string,
    { canonical: string; promise: Promise<StoredResponse> }
  >();

  constructor(private readonly rules: RulesEngine) {}

  get(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }

  /** Test and shutdown helper: release every gap timer. */
  disposeAll(): void {
    for (const session of this.sessions.values()) session.dispose();
    this.sessions.clear();
  }

  /**
   * Handle one validated event end to end.
   *
   * SESSION_START is processed by this call directly, because the session it would be
   * queued on does not exist yet. Everything else goes through that session's sequencer.
   */
  async handle(event: NwEvent, deadline = performance.now() + REQUEST_BUDGET_MS): Promise<StoredResponse> {
    if (event.type === SESSION_START) return this.handleSessionStart(event, deadline);

    const session = this.sessions.get(event.sessionId);
    if (!session) throw new ApiError(UNKNOWN_SESSION);

    // UNKNOWN_ACCOUNT needs the session's configured accounts, so it is checked here,
    // after the session is known and before the event takes a place in the order.
    validateAccounts(event, session.ledger.knownAccounts());

    return session.submit(event, deadline);
  }

  // -------------------------------------------------------------------------------------
  // SESSION_START
  // -------------------------------------------------------------------------------------

  private async handleSessionStart(event: NwEvent, deadline: number): Promise<StoredResponse> {
    const canonical = canonicalPayload(event.raw as Record<string, unknown>);
    const existing = this.sessions.get(event.sessionId);

    if (existing) {
      const stored = existing.storedFor(event.seq);
      if (stored) {
        // A duplicate replays its stored answer; a different payload conflicts.
        if (stored.canonical !== canonical) throw new ApiError(PAYLOAD_MISMATCH);
        return stored;
      }
      // A SESSION_START under a seq this night has not answered yet. Hand it to the
      // sequencer like any other event. Creating a second session here would silently
      // replace a live night's ledger, history and freezes.
      return existing.submit(event, deadline);
    }

    // A duplicate that lands while the first one is still compiling finds no session yet,
    // so without this it would compile again and overwrite the night a moment later.
    const inProgress = this.starting.get(event.sessionId);
    if (inProgress) {
      if (inProgress.canonical !== canonical) throw new ApiError(PAYLOAD_MISMATCH);
      return beforeDeadline(inProgress.promise, deadline, () => new ApiError(REQUEST_TIMEOUT));
    }

    const creation = this.createSession(event, deadline);
    this.starting.set(event.sessionId, { canonical, promise: creation });
    try {
      return await creation;
    } finally {
      this.starting.delete(event.sessionId);
    }
  }

  private async createSession(event: NwEvent, deadline: number): Promise<StoredResponse> {
    assertRequestTime(deadline);
    const config = event.raw.config as Record<string, unknown>;
    const ledger = new Ledger(
      accountsFromConfig(config),
      Number(config.hold_capacity_per_hour ?? 0),
    );
    const gapTimeoutMs = Number(config.gap_timeout_ms ?? 1_500);

    let ruleset: CompiledRuleset;
    let response: StoredResponse;
    try {
      ruleset = await this.compileRuleset(config.rules, deadline);
      response = ack();
    } catch (error) {
      if (!(error instanceof CompilationFailedError)) throw error;
      // Rule Language 1.8: the night still exists with its config and accounts, but with no
      // rules at all, so everything reaching the rule engine falls back to the default.
      ruleset = this.rules.emptyRuleset(config.rules);
      response = {
        status: 422,
        body: Object.freeze({ error: COMPILATION_FAILED }),
        canonical: '',
      };
    }

    assertRequestTime(deadline);
    const session = new Session({
      sessionId: event.sessionId,
      ledger,
      ruleset,
      gapTimeoutMs,
      executor: (queued, owner, requestDeadline) => this.execute(queued, owner, requestDeadline),
    });
    // A 422 takes its seq's turn and is cached just like a 200, unlike a 400.
    session.recordProcessed(event, response);
    this.sessions.set(event.sessionId, session);
    return session.storedFor(event.seq) ?? response;
  }

  // -------------------------------------------------------------------------------------
  // Everything the dispatcher runs, strictly one event at a time per session
  // -------------------------------------------------------------------------------------

  private async execute(event: NwEvent, session: Session, deadline: number): Promise<StoredResponse> {
    assertRequestTime(deadline);
    if (event.type === RULES_UPDATE) return this.applyRulesUpdate(event, session, deadline);
    if (event.type === ANALYST_VERDICT) return this.applyVerdict(event, session);

    if (MONEY_EVENTS.has(event.type)) {
      const body = runMoneyPipeline(event, {
        ledger: session.ledger,
        ruleset: session.ruleset,
        rulesEngine: this.rules,
        history: session.history,
        deadline,
      });
      return { status: 200, body, canonical: '' };
    }

    // Every other event type is recorded in history and answers the plain ACK.
    return ack();
  }

  private async applyRulesUpdate(event: NwEvent, session: Session, deadline: number): Promise<StoredResponse> {
    try {
      const compiled = await this.compileRuleset(event.raw.rules, deadline);
      assertRequestTime(deadline);
      session.ruleset = compiled;
      return ack();
    } catch (error) {
      if (!(error instanceof CompilationFailedError)) throw error;
      assertRequestTime(deadline);
      // The previous ruleset stays in force after a failed update.
      return { status: 422, body: Object.freeze({ error: COMPILATION_FAILED }), canonical: '' };
    }
  }

  private compileRuleset(value: unknown, deadline: number): Promise<CompiledRuleset> {
    assertRequestTime(deadline);
    const configured = Number(process.env.COMPILE_TIMEOUT_MS ?? 5_500);
    const budget = Number.isFinite(configured) && configured > 0 ? configured : 5_500;
    return beforeDeadline(
      this.rules.compileRuleset(value, Math.min(budget, deadline - performance.now())),
      deadline,
      () => new ApiError(REQUEST_TIMEOUT),
    );
  }

  private applyVerdict(event: NwEvent, session: Session): StoredResponse {
    const refSeq = Number(toBigInt(event.raw.ref_seq as number | bigint));
    const verdict = event.raw.verdict as 'FRAUD' | 'LEGIT';
    // A verdict about a seq that was never processed, was given up, or is still in the
    // future simply has no money effect.
    session.ledger.applyVerdict(session.eventBySeq(refSeq), verdict);
    return ack();
  }
}
