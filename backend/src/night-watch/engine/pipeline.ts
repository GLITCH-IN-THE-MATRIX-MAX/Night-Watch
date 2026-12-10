/**
 * The seven-step decision pipeline for money events (docs/SPEC_REFERENCE.md section 7.1).
 *
 * The first step that produces a response ends the pipeline, except that steps 5 to 7 always
 * follow step 4. Non-money events never enter here: they answer the plain ACK.
 *
 * Steps 1 to 3 answer before the rule engine, so they carry no `facts` at all -- which is
 * different from carrying an empty `facts` object.
 */

import { assertRequestTime } from '../domain/deadline.js';
import { toBigInt } from '../domain/json.js';
import {
  type Decision,
  type DecisionBody,
  type FreezeAction,
  MONEY_IN,
  type NwEvent,
  REASON_ACCOUNT_FROZEN,
  REASON_HOLD_CAPACITY_EXCEEDED,
  REASON_INSUFFICIENT_FUNDS,
  REASON_NONE,
  TRANSFER,
  type CompiledRuleset,
} from '../domain/models.js';
import type { FactContext, RulesEngine } from '../contracts.js';
import type { Ledger } from './ledger.js';
import {
  explainCapacityExceeded,
  explainFrozen,
  explainIncoming,
  explainInsufficientFunds,
  explainRuleDecision,
  moneyBody,
} from './response.js';

export interface PipelineDeps {
  ledger: Ledger;
  ruleset: CompiledRuleset;
  rulesEngine: RulesEngine;
  /** Processed events of this night in seq order, excluding the current one. */
  history: readonly NwEvent[];
  /** Absolute monotonic deadline for applying state changes. */
  deadline?: number;
}

function amountOf(event: NwEvent): bigint {
  return toBigInt(event.raw.amount as number | bigint);
}

function counterpartyAccountOf(event: NwEvent): string | null {
  const counterparty = event.raw.counterparty as Record<string, unknown> | undefined;
  const id = counterparty?.account_id;
  return typeof id === 'string' ? id : null;
}

/**
 * Run a validated money event through the pipeline, applying every money effect.
 *
 * Returns the 200 body to store under this event's seq.
 */
export function runMoneyPipeline(event: NwEvent, deps: PipelineDeps): Readonly<DecisionBody> {
  const { ledger, ruleset, rulesEngine, history } = deps;
  const deadline = deps.deadline ?? Infinity;
  assertRequestTime(deadline);
  const accountId = event.raw.account_id as string;
  const amount = amountOf(event);

  // --- Step 1: money coming in is always credited, even into a frozen account ----------
  if (MONEY_IN.has(event.type)) {
    ledger.creditIncoming(accountId, amount);
    const balanceAfter = ledger.available(accountId);
    return moneyBody({
      decision: 'APPROVE',
      reasonCodes: [REASON_NONE],
      matchedRules: [],
      actions: [],
      balanceAfter,
      explanation: explainIncoming(amount, balanceAfter),
    });
  }

  // --- Step 2: a frozen account declines every later money-out, before the funds check --
  if (ledger.isFrozen(accountId)) {
    return moneyBody({
      decision: 'DECLINE',
      reasonCodes: [REASON_ACCOUNT_FROZEN],
      matchedRules: [],
      actions: [],
      balanceAfter: ledger.available(accountId),
      explanation: explainFrozen(accountId),
    });
  }

  // --- Step 3: funds. Equal is fine; only strictly less declines ----------------------
  const availableBefore = ledger.available(accountId);
  if (availableBefore < amount) {
    return moneyBody({
      decision: 'DECLINE',
      reasonCodes: [REASON_INSUFFICIENT_FUNDS],
      matchedRules: [],
      actions: [],
      balanceAfter: availableBefore,
      explanation: explainInsufficientFunds(availableBefore, amount),
    });
  }

  // --- Step 4: the rule engine --------------------------------------------------------
  const factContext: FactContext = {
    balanceBefore: availableBefore,
    fraudPayees: ledger.confirmedFraudPayees(),
    history,
  };
  const evaluation = rulesEngine.evaluate(ruleset, event, factContext);

  let decision: Decision = evaluation.decision;
  let reasonCodes: readonly string[] = evaluation.reasonCodes;
  const matchedRules = evaluation.matchedRules;
  const facts = evaluation.facts;
  let explanation = explainRuleDecision(decision, matchedRules, reasonCodes, facts);

  // --- Step 5: hold capacity ----------------------------------------------------------
  // matched_rules and facts stay exactly as the rule engine produced them; only the
  // decision and the reason codes change, and the counter is not incremented.
  if (decision === 'HOLD' && ledger.capacityExhaustedAt(event.ts)) {
    decision = 'APPROVE';
    reasonCodes = [REASON_HOLD_CAPACITY_EXCEEDED];
    explanation = explainCapacityExceeded(matchedRules, facts);
  }

  assertRequestTime(deadline);
  if (decision === 'HOLD') ledger.consumeCapacityAt(event.ts);

  // --- Step 6: freeze -----------------------------------------------------------------
  // At most one FREEZE action, and only when the *final* decision is DECLINE.
  const actions: FreezeAction[] = [];
  if (decision === 'DECLINE' && evaluation.freeze) {
    actions.push({ type: 'FREEZE', account_id: accountId });
    ledger.freeze(accountId);
  }

  // --- Step 7: apply and store --------------------------------------------------------
  if (decision === 'APPROVE') {
    ledger.applyApproval(event, amount);
  } else if (decision === 'HOLD') {
    ledger.reserve({
      seq: event.seq,
      accountId,
      amount,
      eventType: event.type,
      rail: event.type === TRANSFER ? ((event.raw.rail as string) ?? null) : null,
      counterpartyAccountId: counterpartyAccountOf(event),
    });
  }
  // DECLINE moves no money.

  return moneyBody({
    decision,
    reasonCodes,
    matchedRules,
    actions,
    balanceAfter: ledger.available(accountId),
    facts,
    explanation,
  });
}
