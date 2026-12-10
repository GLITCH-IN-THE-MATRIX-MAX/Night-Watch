/**
 * Domain model shared by both halves of the build.
 *
 * This file is the contract between the rules side and the engine side. Treat it as frozen:
 * if a change is unavoidable, agree it and push to main before either side builds on it,
 * otherwise the two laptops drift apart.
 *
 * Derived from docs/SPEC_REFERENCE.md sections 3, 5, 8, 9, 10 and 11.
 */

// ---------------------------------------------------------------------------------------
// Event types (15)
// ---------------------------------------------------------------------------------------

export const SESSION_START = 'SESSION_START';
export const SESSION_END = 'SESSION_END';
export const RULES_UPDATE = 'RULES_UPDATE';
export const ANALYST_VERDICT = 'ANALYST_VERDICT';
export const LOGIN = 'LOGIN';
export const SIM_SWAP = 'SIM_SWAP';
export const DEVICE_CHANGE = 'DEVICE_CHANGE';
export const PASSWORD_RESET = 'PASSWORD_RESET';
export const BENEFICIARY_ADD = 'BENEFICIARY_ADD';
export const TRANSFER = 'TRANSFER';
export const MFS_CASHOUT = 'MFS_CASHOUT';
export const CARD_TXN = 'CARD_TXN';
export const BILL_PAY = 'BILL_PAY';
export const SALARY_CREDIT = 'SALARY_CREDIT';
export const REMITTANCE_IN = 'REMITTANCE_IN';

export const EVENT_TYPES = [
  SESSION_START,
  SESSION_END,
  RULES_UPDATE,
  ANALYST_VERDICT,
  LOGIN,
  SIM_SWAP,
  DEVICE_CHANGE,
  PASSWORD_RESET,
  BENEFICIARY_ADD,
  TRANSFER,
  MFS_CASHOUT,
  CARD_TXN,
  BILL_PAY,
  SALARY_CREDIT,
  REMITTANCE_IN,
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export const EVENT_TYPE_SET: ReadonlySet<string> = new Set(EVENT_TYPES);

export const MONEY_IN: ReadonlySet<string> = new Set([
  SALARY_CREDIT,
  REMITTANCE_IN,
]);
/** Also the "OUT4" group of the feature table. */
export const MONEY_OUT: ReadonlySet<string> = new Set([
  TRANSFER,
  MFS_CASHOUT,
  CARD_TXN,
  BILL_PAY,
]);
export const OUT4 = MONEY_OUT;
export const MONEY_EVENTS: ReadonlySet<string> = new Set([
  ...MONEY_IN,
  ...MONEY_OUT,
]);

// ---------------------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------------------

export const SEGMENTS: ReadonlySet<string> = new Set([
  'STUDENT',
  'SALARIED',
  'BUSINESS',
  'ELDERLY',
  'EXPAT_FAMILY',
  'GENERAL',
]);
export const AGE_BANDS: ReadonlySet<string> = new Set([
  '18-25',
  '26-35',
  '36-45',
  '46-59',
  '60+',
]);
export const RAILS: ReadonlySet<string> = new Set([
  'NPSB',
  'BEFTN',
  'RTGS',
  'INTERNAL',
]);
export const ENTRY_MODES: ReadonlySet<string> = new Set(['ONLINE', 'POS']);
export const VERDICTS: ReadonlySet<string> = new Set(['FRAUD', 'LEGIT']);

export type Decision = 'APPROVE' | 'HOLD' | 'DECLINE';
export type ResponseDecision = Decision | 'ACK';

export const DECISIONS: ReadonlySet<string> = new Set([
  'APPROVE',
  'HOLD',
  'DECLINE',
]);

/** Severity used when several rules match and none stops: DECLINE > HOLD > APPROVE. */
export const DECISION_SEVERITY: Readonly<Record<Decision, number>> = {
  APPROVE: 0,
  HOLD: 1,
  DECLINE: 2,
};

export const REASON_NONE = 'NONE';

/** Fraud families a rule may name. */
export const FRAUD_REASONS: ReadonlySet<string> = new Set([
  'ACCOUNT_TAKEOVER',
  'MULE_ACTIVITY',
  'SOCIAL_ENGINEERING_SCAM',
  'CARD_TESTING',
  'DORMANT_REACTIVATION',
  REASON_NONE,
]);

/** System codes the pipeline sets. A rule can never produce these. */
export const REASON_ACCOUNT_FROZEN = 'ACCOUNT_FROZEN';
export const REASON_INSUFFICIENT_FUNDS = 'INSUFFICIENT_FUNDS';
export const REASON_HOLD_CAPACITY_EXCEEDED = 'HOLD_CAPACITY_EXCEEDED';

// ---------------------------------------------------------------------------------------
// Rule language
// ---------------------------------------------------------------------------------------

export type Operator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'contains_any'
  | 'is_missing';

export const OPERATORS: ReadonlySet<string> = new Set([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'not_in',
  'contains_any',
  'is_missing',
]);

export const NUMERIC_OPS: ReadonlySet<string> = new Set([
  'gt',
  'gte',
  'lt',
  'lte',
]);

export interface LeafCondition {
  fact: string;
  op: Operator;
  value: unknown;
}
export interface AllCondition {
  all: Condition[];
}
export interface AnyCondition {
  any: Condition[];
}
export interface NotCondition {
  not: Condition;
}
export type Condition =
  LeafCondition | AllCondition | AnyCondition | NotCondition;

export function isLeaf(c: Condition): c is LeafCondition {
  return typeof c === 'object' && c !== null && 'fact' in c;
}
export function isAll(c: Condition): c is AllCondition {
  return typeof c === 'object' && c !== null && 'all' in c;
}
export function isAny(c: Condition): c is AnyCondition {
  return typeof c === 'object' && c !== null && 'any' in c;
}
export function isNot(c: Condition): c is NotCondition {
  return typeof c === 'object' && c !== null && 'not' in c;
}

export interface RuleOutcome {
  decision: Decision;
  reason: string;
  freeze: boolean;
}

/** The cacheable meaning of one English rule text, keyed by sha256(text) alone. */
export interface RuleSemantics {
  when: Condition;
  then: RuleOutcome;
  stop: boolean;
}

export interface CompiledRule extends RuleSemantics {
  id: string;
  priority: number | bigint;
  enabled: boolean;
}

export interface CompiledRuleset {
  version: string;
  defaultDecision: Decision;
  defaultReason: string;
  /** Every rule, enabled or not. */
  rules: readonly CompiledRule[];
  /** Enabled rules in evaluation order: priority ascending, ties by id code-point ascending. */
  ordered: readonly CompiledRule[];
  /** Reportable keywords read by enabled rules, in first-appearance order. No `event.*`. */
  reportedFacts: readonly string[];
  /** Every keyword referenced by enabled rules, including `event.*` and decoys. */
  referencedFacts: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------

/**
 * A validated event.
 *
 * `raw` is the parsed body exactly as it arrived, unknown fields included, because unknown
 * fields must be ignored rather than rejected. Integers inside `raw` may be `bigint` when
 * they exceed 2^53 (see domain/json.ts) -- never assume `number`.
 *
 * `ts` is epoch seconds. `received_at` is deliberately absent from this shape: it is never
 * used for ordering, rules, windows or any pipeline step.
 */
export interface NwEvent {
  readonly raw: Readonly<Record<string, unknown>>;
  readonly sessionId: string;
  readonly seq: number;
  readonly type: EventType;
  readonly ts: number;
}

// ---------------------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------------------

export interface Account {
  accountId: string;
  customerId: string;
  openingBalance: bigint;
  /** opening + credits - approved debits - open hold reservations. */
  available: bigint;
}

export interface Hold {
  seq: number;
  accountId: string;
  amount: bigint;
  eventType: EventType;
  rail: string | null;
  counterpartyAccountId: string | null;
  open: boolean;
}

// ---------------------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------------------

export interface FreezeAction {
  type: 'FREEZE';
  account_id: string;
}

/** The response body shape. Field names are wire names and must not be renamed. */
export interface DecisionBody {
  decision: ResponseDecision;
  reason_codes: string[];
  matched_rules: string[];
  actions: FreezeAction[];
  balance_after?: bigint | number;
  facts?: Record<string, unknown>;
  explanation?: string;
}

export interface ErrorBody {
  error: string;
}

/** An immutable cached answer, replayed byte-for-byte for duplicate deliveries. */
export interface StoredResponse {
  readonly status: number;
  readonly body: Readonly<DecisionBody | ErrorBody>;
  /** Canonical payload of the event that produced it, for PAYLOAD_MISMATCH detection. */
  readonly canonical: string;
}

export const ACK_BODY: Readonly<DecisionBody> = Object.freeze({
  decision: 'ACK' as const,
  reason_codes: ['NONE'],
  matched_rules: [],
  actions: [],
});
