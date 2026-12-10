/**
 * THE SEAM BETWEEN THE TWO HALVES OF THE BUILD.
 *
 * Laptop A (rules) implements `RulesEngine`. Laptop B (engine) consumes it and implements
 * everything else. Neither side needs the other's code to compile, test or run: B develops
 * against `StubRulesEngine` below, A develops against its own unit tests.
 *
 * Changing anything in this file requires agreement from both sides, because it is the only
 * place where the two halves can break each other.
 */

import type { CompiledRuleset, Decision, NwEvent } from './domain/models.js';

// ---------------------------------------------------------------------------------------
// What the engine gives the rules
// ---------------------------------------------------------------------------------------

/**
 * Everything a built-in fact may read, assembled by the engine for one event.
 *
 * `history` holds every valid, non-duplicate event already processed in this night, in seq
 * order, whatever decision it got. Lost, invalid and duplicate events are never in it.
 */
export interface FactContext {
  /** Available balance of the event's account *just before* this event. Null off money-out. */
  readonly balanceBefore: bigint | null;
  /** Payees an analyst has confirmed as fraudsters in this session. */
  readonly fraudPayees: ReadonlySet<string>;
  /** Processed events of this night in seq order, excluding the current one. */
  readonly history: readonly NwEvent[];
}

// ---------------------------------------------------------------------------------------
// What the rules give back
// ---------------------------------------------------------------------------------------

/**
 * The outcome of evaluating the live ruleset against one event.
 *
 * This is the rule engine's answer only: pipeline steps 5 to 7 (hold capacity, freeze,
 * apply-and-store) are the engine's job and may still override `decision`.
 */
export interface RuleEvaluation {
  /** Most severe decision among matched rules, or the ruleset default when none matched. */
  readonly decision: Decision;
  /** Reasons of matched rules in evaluation order, de-duplicated; `["NONE"]` when empty. */
  readonly reasonCodes: readonly string[];
  /** Ids of matched rules in evaluation order. Empty when nothing matched. */
  readonly matchedRules: readonly string[];
  /** True when the final decision is DECLINE and a matched DECLINE rule asked to freeze. */
  readonly freeze: boolean;
  /**
   * Every reportable fact read by any *enabled* rule of the live ruleset, in first-appearance
   * order, with null for a missing value. Includes facts of rules that were never reached
   * because an earlier stop rule matched. Never contains `event.*` or unknown keywords.
   */
  readonly facts: Readonly<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------------------
// The interface laptop A implements
// ---------------------------------------------------------------------------------------

export interface RulesEngine {
  /**
   * Turn a ruleset as it arrives on the wire (JSON shell, English `text` per rule) into an
   * executable ruleset.
   *
   * Called only on SESSION_START and RULES_UPDATE, inside that event's own request, because
   * a failure must answer 422 before the event is acknowledged.
   *
   * Disabled rules are skipped completely: never compiled, never evaluated, their facts never
   * reported.
   *
   * @param ruleset the raw `rules` object from the event
   * @param timeoutMs the whole budget for compiling this ruleset
   * @throws CompilationFailedError the caller turns this into 422 COMPILATION_FAILED
   */
  compileRuleset(ruleset: unknown, timeoutMs: number): Promise<CompiledRuleset>;

  /**
   * The ruleset a session keeps after a *failed* compile: no rules, but the JSON `default`
   * preserved, so every event reaching the rule engine gets that default (Rule Language 1.8).
   * Must never throw.
   */
  emptyRuleset(ruleset: unknown): CompiledRuleset;

  /**
   * Evaluate the live ruleset for one money event that has reached pipeline step 4.
   * Pure and synchronous: no I/O, no clock reads, no mutation of `ctx`.
   */
  evaluate(
    ruleset: CompiledRuleset,
    event: NwEvent,
    ctx: FactContext,
  ): RuleEvaluation;
}

// ---------------------------------------------------------------------------------------
// Stub so the engine half can be built and tested before the rules half lands
// ---------------------------------------------------------------------------------------

/**
 * A rules engine that compiles nothing and always returns the ruleset default.
 *
 * Laptop B wires this in until laptop A's implementation is merged. Every engine test that
 * does not specifically exercise rule evaluation should keep using it, so engine tests stay
 * independent of compiler behaviour.
 */
export class StubRulesEngine implements RulesEngine {
  async compileRuleset(
    ruleset: unknown,
    _timeoutMs: number,
  ): Promise<CompiledRuleset> {
    return this.emptyRuleset(ruleset);
  }

  emptyRuleset(ruleset: unknown): CompiledRuleset {
    const shell = (ruleset ?? {}) as Record<string, unknown>;
    const fallback = (shell.default ?? {}) as Record<string, unknown>;
    const decision = (fallback.decision as Decision) ?? 'APPROVE';
    const reason = (fallback.reason as string) ?? 'NONE';
    return {
      version: typeof shell.version === 'string' ? shell.version : '',
      defaultDecision: decision,
      defaultReason: reason,
      rules: [],
      ordered: [],
      reportedFacts: [],
      referencedFacts: new Set<string>(),
    };
  }

  evaluate(
    ruleset: CompiledRuleset,
    _event: NwEvent,
    _ctx: FactContext,
  ): RuleEvaluation {
    return {
      decision: ruleset.defaultDecision,
      reasonCodes: [ruleset.defaultReason],
      matchedRules: [],
      freeze: false,
      facts: {},
    };
  }
}
