/**
 * Response bodies and explanations (docs/SPEC_REFERENCE.md section 5).
 *
 * Bodies are frozen before they are handed out: a stored response is replayed byte for byte
 * for every duplicate delivery, so nothing downstream may mutate one.
 */

import { narrow } from '../domain/json.js';
import {
  ACK_BODY,
  type DecisionBody,
  type FreezeAction,
  type ResponseDecision,
} from '../domain/models.js';

/** The one correct answer for every non-money event. */
export function ackBody(): Readonly<DecisionBody> {
  return ACK_BODY;
}

export interface MoneyBodyInput {
  decision: ResponseDecision;
  reasonCodes: readonly string[];
  matchedRules: readonly string[];
  actions: readonly FreezeAction[];
  balanceAfter: bigint;
  /** Omitted entirely for events that never reached the rule engine (pipeline steps 1-3). */
  facts?: Readonly<Record<string, unknown>>;
  explanation: string;
}

export function moneyBody(input: MoneyBodyInput): Readonly<DecisionBody> {
  const body: DecisionBody = {
    decision: input.decision,
    reason_codes: [...input.reasonCodes],
    matched_rules: [...input.matchedRules],
    actions: input.actions.map((action) => ({ ...action })),
    balance_after: narrow(input.balanceAfter),
    explanation: input.explanation,
  };
  if (input.facts !== undefined) body.facts = { ...input.facts };
  return Object.freeze(body);
}

// ---------------------------------------------------------------------------------------
// Explanations -- required on money events, not scored, but they must be faithful
// ---------------------------------------------------------------------------------------

function renderFactValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return value;
  return String(value);
}

function renderFacts(facts: Readonly<Record<string, unknown>>): string {
  const parts = Object.entries(facts).map(([key, value]) => `${key}=${renderFactValue(value)}`);
  return parts.join(', ');
}

/** "HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: f.mins_since_sim_swap=15, ...". */
export function explainRuleDecision(
  decision: ResponseDecision,
  matchedRules: readonly string[],
  reasonCodes: readonly string[],
  facts: Readonly<Record<string, unknown>>,
): string {
  const by = matchedRules.length ? ` by ${matchedRules.join(', ')}` : ' by default';
  const reasons = reasonCodes.length ? ` (${reasonCodes.join(', ')})` : '';
  const factText = Object.keys(facts).length ? `; facts: ${renderFacts(facts)}` : '';
  return `${decision}${by}${reasons}${factText}.`;
}

export function explainIncoming(amount: bigint, balanceAfter: bigint): string {
  return `APPROVE: money in, credited ${amount} (balance ${balanceAfter}).`;
}

export function explainFrozen(accountId: string): string {
  return `DECLINE: ACCOUNT_FROZEN (${accountId} is frozen for the rest of the night).`;
}

export function explainInsufficientFunds(available: bigint, amount: bigint): string {
  return `DECLINE: INSUFFICIENT_FUNDS (available ${available} < amount ${amount}).`;
}

export function explainCapacityExceeded(
  matchedRules: readonly string[],
  facts: Readonly<Record<string, unknown>>,
): string {
  const by = matchedRules.length ? ` ${matchedRules.join(', ')} asked to hold, but` : '';
  const factText = Object.keys(facts).length ? `; facts: ${renderFacts(facts)}` : '';
  return `APPROVE:${by} this hour's analyst capacity was already used up${factText}.`;
}
