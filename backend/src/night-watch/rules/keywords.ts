/**
 * The complete keyword table: 36 event fields, 8 built-in facts, 49 features.
 *
 * This file is the single source of truth shared by the feature engine, the fact resolver,
 * and the LLM compiler prompt generator so the prompt and evaluator can never disagree.
 *
 * See docs/SPEC_REFERENCE.md sections 8.4, 9, 10, and 11.
 */

import {
  ANALYST_VERDICT,
  BENEFICIARY_ADD,
  BILL_PAY,
  CARD_TXN,
  DEVICE_CHANGE,
  EVENT_TYPES,
  LOGIN,
  MFS_CASHOUT,
  MONEY_EVENTS,
  OUT4,
  PASSWORD_RESET,
  REMITTANCE_IN,
  SALARY_CREDIT,
  SIM_SWAP,
  TRANSFER,
  type EventType,
  type NwEvent,
} from '../domain/models.js';

// ---------------------------------------------------------------------------------------
// 1. Event fields (36) — readable by rules, NEVER echoed in `facts`
// ---------------------------------------------------------------------------------------

export const EVENT_FIELD_LIST = [
  'event.type',
  'event.amount',
  'event.account_id',
  'event.customer.id',
  'event.customer.segment',
  'event.customer.age_band',
  'event.customer.account_age_days',
  'event.customer.last_active_days',
  'event.customer.avg_monthly_out',
  'event.customer.home_geo',
  'event.geo',
  'event.device_id',
  'event.rail',
  'event.memo',
  'event.counterparty.account_id',
  'event.counterparty.bank',
  'event.counterparty.name',
  'event.counterparty.first_seen',
  'event.agent_id',
  'event.card_id',
  'event.merchant.id',
  'event.merchant.category',
  'event.merchant.country',
  'event.entry_mode',
  'event.biller_category',
  'event.source',
  'event.source_country',
  'event.success',
  'event.old_device_id',
  'event.new_device_id',
  'event.method',
  'event.beneficiary.account_id',
  'event.beneficiary.bank',
  'event.beneficiary.name',
  'event.ref_seq',
  'event.verdict',
] as const;

export const EVENT_FIELD_KEYWORDS: ReadonlySet<string> = new Set(EVENT_FIELD_LIST);
if (EVENT_FIELD_KEYWORDS.size !== 36) {
  throw new Error(`expected 36 event fields, got ${EVENT_FIELD_KEYWORDS.size}`);
}

const ALL_EVENT_SET: ReadonlySet<EventType> = new Set(EVENT_TYPES);
const CUSTOMER_EVENT_SET: ReadonlySet<EventType> = new Set([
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
]);
const MONEY_EVENT_SET: ReadonlySet<EventType> = new Set([...MONEY_EVENTS] as EventType[]);
const GEO_EVENT_SET: ReadonlySet<EventType> = new Set([LOGIN, TRANSFER, MFS_CASHOUT]);
const DEVICE_EVENT_SET: ReadonlySet<EventType> = new Set([LOGIN, PASSWORD_RESET, TRANSFER]);
const TRANSFER_ONLY: ReadonlySet<EventType> = new Set([TRANSFER]);
const MEMO_EVENT_SET: ReadonlySet<EventType> = new Set([TRANSFER, MFS_CASHOUT]);
const MFS_ONLY: ReadonlySet<EventType> = new Set([MFS_CASHOUT]);
const CARD_ONLY: ReadonlySet<EventType> = new Set([CARD_TXN]);
const BILL_ONLY: ReadonlySet<EventType> = new Set([BILL_PAY]);
const SALARY_ONLY: ReadonlySet<EventType> = new Set([SALARY_CREDIT]);
const REMIT_ONLY: ReadonlySet<EventType> = new Set([REMITTANCE_IN]);
const LOGIN_ONLY: ReadonlySet<EventType> = new Set([LOGIN]);
const DEVICE_CHANGE_ONLY: ReadonlySet<EventType> = new Set([DEVICE_CHANGE]);
const PASSWORD_RESET_ONLY: ReadonlySet<EventType> = new Set([PASSWORD_RESET]);
const BENEFICIARY_ADD_ONLY: ReadonlySet<EventType> = new Set([BENEFICIARY_ADD]);
const VERDICT_ONLY: ReadonlySet<EventType> = new Set([ANALYST_VERDICT]);

/**
 * Exact event-type scope for every published event field (without the `event.` prefix).
 * Unknown extra fields on an event (e.g. `card_id` or `merchant.category` attached to a
 * TRANSFER) are ignored during rule evaluation and history feature computation while
 * remaining intact on `event.raw` for canonical payload identity.
 */
export const FIELD_SCOPE: ReadonlyMap<string, ReadonlySet<EventType>> = new Map<
  string,
  ReadonlySet<EventType>
>([
  ['type', ALL_EVENT_SET],
  ['amount', MONEY_EVENT_SET],
  ['account_id', MONEY_EVENT_SET],
  ['customer.id', CUSTOMER_EVENT_SET],
  ['customer.segment', CUSTOMER_EVENT_SET],
  ['customer.age_band', CUSTOMER_EVENT_SET],
  ['customer.account_age_days', CUSTOMER_EVENT_SET],
  ['customer.last_active_days', CUSTOMER_EVENT_SET],
  ['customer.avg_monthly_out', CUSTOMER_EVENT_SET],
  ['customer.home_geo', CUSTOMER_EVENT_SET],
  ['geo', GEO_EVENT_SET],
  ['device_id', DEVICE_EVENT_SET],
  ['rail', TRANSFER_ONLY],
  ['memo', MEMO_EVENT_SET],
  ['counterparty.account_id', TRANSFER_ONLY],
  ['counterparty.bank', TRANSFER_ONLY],
  ['counterparty.name', TRANSFER_ONLY],
  ['counterparty.first_seen', TRANSFER_ONLY],
  ['agent_id', MFS_ONLY],
  ['card_id', CARD_ONLY],
  ['merchant.id', CARD_ONLY],
  ['merchant.category', CARD_ONLY],
  ['merchant.country', CARD_ONLY],
  ['entry_mode', CARD_ONLY],
  ['biller_category', BILL_ONLY],
  ['source', SALARY_ONLY],
  ['source_country', REMIT_ONLY],
  ['success', LOGIN_ONLY],
  ['old_device_id', DEVICE_CHANGE_ONLY],
  ['new_device_id', DEVICE_CHANGE_ONLY],
  ['method', PASSWORD_RESET_ONLY],
  ['beneficiary.account_id', BENEFICIARY_ADD_ONLY],
  ['beneficiary.bank', BENEFICIARY_ADD_ONLY],
  ['beneficiary.name', BENEFICIARY_ADD_ONLY],
  ['ref_seq', VERDICT_ONLY],
  ['verdict', VERDICT_ONLY],
]);

if (FIELD_SCOPE.size !== 36) {
  throw new Error(`expected 36 scoped event fields, got ${FIELD_SCOPE.size}`);
}

// ---------------------------------------------------------------------------------------
// 2. Built-in facts (8)
// ---------------------------------------------------------------------------------------

export interface BuiltinFactSpec {
  readonly name: string;
  readonly type: 'int' | 'bool';
  readonly description: string;
  readonly scope: string;
}

export const BUILTIN_FACT_SPECS: readonly BuiltinFactSpec[] = [
  {
    name: 'account.balance',
    type: 'int',
    description: 'Available balance of account_id just before this event',
    scope: 'money-out',
  },
  {
    name: 'txn.hour',
    type: 'int',
    description: 'Dhaka clock hour of event ts (0-23)',
    scope: 'money-out',
  },
  {
    name: 'txn.geo_is_home',
    type: 'bool',
    description: 'Whether event.geo equals customer.home_geo (exact)',
    scope: 'TRANSFER, MFS_CASHOUT',
  },
  {
    name: 'txn.amount_pct_of_monthly_avg',
    type: 'int',
    description: 'floor(amount * 100 / max(1, customer.avg_monthly_out))',
    scope: 'money-out',
  },
  {
    name: 'counterparty.is_new',
    type: 'bool',
    description: 'Whether the transfer payee has never been paid before (first_seen is null)',
    scope: 'TRANSFER',
  },
  {
    name: 'counterparty.first_seen_days',
    type: 'int',
    description: 'Days between counterparty.first_seen and Dhaka date of ts; missing if first_seen null',
    scope: 'TRANSFER',
  },
  {
    name: 'counterparty.confirmed_fraud',
    type: 'bool',
    description: 'Whether this transfer payee was marked confirmed fraud by an analyst verdict this night',
    scope: 'TRANSFER',
  },
  {
    name: 'counterparty.mins_since_beneficiary_add',
    type: 'int',
    description:
      'Floor minutes since latest earlier BENEFICIARY_ADD of same customer.id with beneficiary.account_id == counterparty.account_id; missing if never',
    scope: 'TRANSFER',
  },
];

export const BUILTIN_FACT_KEYWORDS: ReadonlySet<string> = new Set(
  BUILTIN_FACT_SPECS.map((b) => b.name),
);
if (BUILTIN_FACT_KEYWORDS.size !== 8) {
  throw new Error(`expected 8 built-in facts, got ${BUILTIN_FACT_KEYWORDS.size}`);
}

// ---------------------------------------------------------------------------------------
// 3. Features (49) — data-driven registry
// ---------------------------------------------------------------------------------------

export type FeatureAgg = 'count' | 'distinct' | 'sum' | 'max' | 'latest' | 'mins_since';

export type FeatureFilter =
  | 'success_false'
  | 'success_true'
  | 'amount_ge_10000'
  | 'amount_le_100'
  | 'first_seen_null';

export type GroupKey =
  | 'account_id'
  | 'customer.id'
  | 'device_id'
  | 'card_id'
  | 'counterparty.account_id';

export interface FeatureSpec {
  readonly name: string;
  readonly agg: FeatureAgg;
  readonly eventTypes: ReadonlySet<EventType>;
  readonly groupKey: GroupKey;
  /** Window in minutes, inclusive [t - W*60, t], or null for whole night ("All"). */
  readonly windowMinutes: number | null;
  readonly includeCurrent: boolean;
  /** Value when nothing matches (current event DOES have the group key): 0 or null. */
  readonly noneValue: 0 | null;
  readonly filter?: FeatureFilter;
  /** Dotted path for `distinct` or `latest`. */
  readonly valuePath?: string;
  /** Concise human-readable description used to generate the LLM compiler prompt. */
  readonly description: string;
}

const OUT4_ARR: readonly EventType[] = [...OUT4] as EventType[];

function feat(
  name: string,
  agg: FeatureAgg,
  eventTypes: readonly EventType[],
  groupKey: GroupKey,
  windowMinutes: number | null,
  includeCurrent: boolean,
  noneValue: 0 | null,
  description: string,
  extra: { filter?: FeatureFilter; valuePath?: string } = {},
): FeatureSpec {
  return {
    name,
    agg,
    eventTypes: new Set(eventTypes),
    groupKey,
    windowMinutes,
    includeCurrent,
    noneValue,
    description,
    ...extra,
  };
}

const FEATURE_LIST: FeatureSpec[] = [
  // 1
  feat(
    'f.agents_90m',
    'distinct',
    [MFS_CASHOUT],
    'account_id',
    90,
    true,
    0,
    'Distinct agent_id in MFS_CASHOUT for same account_id in 90m INCLUDING current (0 if none)',
    { valuePath: 'agent_id' },
  ),
  // 2
  feat(
    'f.bills_20m',
    'count',
    [BILL_PAY],
    'account_id',
    20,
    false,
    0,
    'Count of BILL_PAY for same account_id in 20m before current (0 if none)',
  ),
  // 3-5, 8
  feat(
    'f.card_30m',
    'count',
    [CARD_TXN],
    'card_id',
    30,
    false,
    0,
    'Count of CARD_TXN for same card_id in 30m before current (0 if none)',
  ),
  feat(
    'f.card_cnt_5m',
    'count',
    [CARD_TXN],
    'card_id',
    5,
    false,
    0,
    'Count of CARD_TXN for same card_id in 5m before current (0 if none)',
  ),
  feat(
    'f.card_count_10m',
    'count',
    [CARD_TXN],
    'card_id',
    10,
    false,
    0,
    'Count of CARD_TXN for same card_id in 10m before current (0 if none)',
  ),
  feat(
    'f.card_txn_15m',
    'count',
    [CARD_TXN],
    'card_id',
    15,
    false,
    0,
    'Count of CARD_TXN for same card_id in 15m before current (0 if none)',
  ),
  // 6-7
  feat(
    'f.card_max_120m',
    'max',
    [CARD_TXN],
    'card_id',
    120,
    true,
    null,
    'Max amount of CARD_TXN for same card_id in 120m INCLUDING current (missing if none)',
  ),
  feat(
    'f.card_max_30m',
    'max',
    [CARD_TXN],
    'card_id',
    30,
    false,
    null,
    'Max amount of CARD_TXN for same card_id in 30m before current (missing if none)',
  ),
  // 9-11
  feat(
    'f.cash_count_60m',
    'count',
    [MFS_CASHOUT],
    'customer.id',
    60,
    false,
    0,
    'Count of MFS_CASHOUT for same customer.id in 60m before current (0 if none)',
  ),
  feat(
    'f.cash_max_45m',
    'max',
    [MFS_CASHOUT],
    'account_id',
    45,
    false,
    null,
    'Max amount of MFS_CASHOUT for same account_id in 45m before current (missing if none)',
  ),
  feat(
    'f.cashouts_10m',
    'count',
    [MFS_CASHOUT],
    'account_id',
    10,
    false,
    0,
    'Count of MFS_CASHOUT for same account_id in 10m before current (0 if none)',
  ),
  // 12
  feat(
    'f.cp_senders_30m',
    'distinct',
    [TRANSFER],
    'counterparty.account_id',
    30,
    true,
    0,
    'Distinct sending account_id in TRANSFER to same counterparty.account_id in 30m INCLUDING current (0 if none)',
    { valuePath: 'account_id' },
  ),
  // 13
  feat(
    'f.cust_amt_60m',
    'sum',
    [TRANSFER, LOGIN],
    'customer.id',
    60,
    false,
    0,
    'Sum of amount across TRANSFER and LOGIN (skipping no-amount logins) for same customer.id in 60m before current (0 if none)',
  ),
  // 14
  feat(
    'f.dev_big_60m',
    'count',
    [TRANSFER, MFS_CASHOUT],
    'device_id',
    60,
    false,
    0,
    'Count of TRANSFER/MFS_CASHOUT with amount >= 10000 on same device_id in 60m before current (0 if none)',
    { filter: 'amount_ge_10000' },
  ),
  // 15
  feat(
    'f.dev_fail_30m',
    'count',
    [LOGIN],
    'device_id',
    30,
    false,
    0,
    'Count of failed LOGIN (success==false) on same device_id in 30m before current (0 if none)',
    { filter: 'success_false' },
  ),
  // 16
  feat(
    'f.dev_people_60m',
    'distinct',
    [LOGIN, TRANSFER],
    'device_id',
    60,
    false,
    0,
    'Distinct customer.id in LOGIN and TRANSFER on same device_id in 60m before current (0 if none)',
    { valuePath: 'customer.id' },
  ),
  // 17
  feat(
    'f.devices_60m',
    'distinct',
    [LOGIN],
    'customer.id',
    60,
    false,
    0,
    'Distinct device_id in LOGIN for same customer.id in 60m before current (0 if none)',
    { valuePath: 'device_id' },
  ),
  // 18
  feat(
    'f.failed_25m',
    'count',
    [LOGIN],
    'customer.id',
    25,
    false,
    0,
    'Count of failed LOGIN (success==false) for same customer.id in 25m before current (0 if none)',
    { filter: 'success_false' },
  ),
  // 23-25, 32
  feat(
    'f.last_memo',
    'latest',
    [TRANSFER],
    'account_id',
    null,
    false,
    null,
    'memo of latest earlier TRANSFER for same account_id (missing if none or latest lacks memo)',
    { valuePath: 'memo' },
  ),
  feat(
    'f.last_out_memo',
    'latest',
    [TRANSFER, MFS_CASHOUT],
    'account_id',
    null,
    false,
    null,
    'memo of latest earlier TRANSFER or MFS_CASHOUT for same account_id (missing if none or latest lacks memo)',
    { valuePath: 'memo' },
  ),
  feat(
    'f.last_reset_method',
    'latest',
    [PASSWORD_RESET],
    'customer.id',
    null,
    false,
    null,
    'method of latest earlier PASSWORD_RESET for same customer.id (missing if none)',
    { valuePath: 'method' },
  ),
  feat(
    'f.new_device',
    'latest',
    [DEVICE_CHANGE],
    'customer.id',
    null,
    false,
    null,
    'new_device_id of latest earlier DEVICE_CHANGE for same customer.id (missing if none)',
    { valuePath: 'new_device_id' },
  ),
  // 26-31
  feat(
    'f.mins_since_device_change',
    'mins_since',
    [DEVICE_CHANGE],
    'customer.id',
    null,
    false,
    null,
    'Floor minutes since latest earlier DEVICE_CHANGE for same customer.id (missing if never)',
  ),
  feat(
    'f.mins_since_fail',
    'mins_since',
    [LOGIN],
    'customer.id',
    null,
    false,
    null,
    'Floor minutes since latest earlier failed LOGIN (success==false) for same customer.id (missing if never)',
    { filter: 'success_false' },
  ),
  feat(
    'f.mins_since_login',
    'mins_since',
    [LOGIN],
    'customer.id',
    null,
    false,
    null,
    'Floor minutes since latest earlier successful LOGIN (success==true) for same customer.id (missing if never)',
    { filter: 'success_true' },
  ),
  feat(
    'f.mins_since_out',
    'mins_since',
    OUT4_ARR,
    'account_id',
    null,
    false,
    null,
    'Floor minutes since latest earlier outgoing payment (OUT4) for same account_id (missing if never)',
  ),
  feat(
    'f.mins_since_reset',
    'mins_since',
    [PASSWORD_RESET],
    'customer.id',
    null,
    false,
    null,
    'Floor minutes since latest earlier PASSWORD_RESET for same customer.id (missing if never)',
  ),
  feat(
    'f.mins_since_sim_swap',
    'mins_since',
    [SIM_SWAP],
    'customer.id',
    null,
    false,
    null,
    'Floor minutes since latest earlier SIM_SWAP for same customer.id (missing if never)',
  ),
  // 33
  feat(
    'f.out_cnt_60m',
    'count',
    OUT4_ARR,
    'account_id',
    60,
    false,
    0,
    'Count of outgoing payments (OUT4: TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) for same account_id in 60m before current (0 if none)',
  ),
  // 39
  feat(
    'f.out_new_sum_90m',
    'sum',
    [TRANSFER],
    'account_id',
    90,
    false,
    0,
    'Sum of amount of TRANSFER to new payees (first_seen null/missing) for same account_id in 90m before current (0 if none)',
    { filter: 'first_seen_null' },
  ),
  // 40
  feat(
    'f.out_sum_30m_inc',
    'sum',
    OUT4_ARR,
    'account_id',
    30,
    true,
    0,
    'Sum of amount of outgoing payments (OUT4) for same account_id in 30m INCLUDING current (0 if none)',
  ),
  // 45-47
  feat(
    'f.payers_60m',
    'distinct',
    [TRANSFER],
    'counterparty.account_id',
    60,
    false,
    0,
    'Distinct sending account_id in TRANSFER to same counterparty.account_id in 60m EXCLUDING current (0 if none)',
    { valuePath: 'account_id' },
  ),
  feat(
    'f.senders_15m',
    'distinct',
    [TRANSFER],
    'counterparty.account_id',
    15,
    true,
    0,
    'Distinct sending account_id in TRANSFER to same counterparty.account_id in 15m INCLUDING current (0 if none)',
    { valuePath: 'account_id' },
  ),
  feat(
    'f.senders_to_cp_60m',
    'distinct',
    [TRANSFER],
    'counterparty.account_id',
    60,
    true,
    0,
    'Distinct sending account_id in TRANSFER to same counterparty.account_id in 60m INCLUDING current (0 if none)',
    { valuePath: 'account_id' },
  ),
  // 48
  feat(
    'f.small_card_10m',
    'count',
    [CARD_TXN],
    'card_id',
    10,
    false,
    0,
    'Count of CARD_TXN with amount <= 100 for same card_id in 10m before current (0 if none)',
    { filter: 'amount_le_100' },
  ),
  // 49
  feat(
    'f.tr_max_60m',
    'max',
    [TRANSFER],
    'account_id',
    60,
    false,
    null,
    'Max amount of TRANSFER for same account_id in 60m before current (missing if none)',
  ),
];

// 19-22 — failed logins of customer, templated windows (only these N exist)
for (const n of [20, 30, 45, 60] as const) {
  FEATURE_LIST.push(
    feat(
      `f.failed_logins_${n}m`,
      'count',
      [LOGIN],
      'customer.id',
      n,
      false,
      0,
      `Count of failed LOGIN (success==false) for same customer.id in ${n}m before current (0 if none)`,
      { filter: 'success_false' },
    ),
  );
}

// 34-38 — outgoing payment counts, templated windows (only these N exist)
for (const n of [10, 15, 20, 25, 30] as const) {
  FEATURE_LIST.push(
    feat(
      `f.out_count_${n}m`,
      'count',
      OUT4_ARR,
      'account_id',
      n,
      false,
      0,
      `Count of outgoing payments (OUT4: TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) for same account_id in ${n}m before current (0 if none)`,
    ),
  );
}

// 41-44 — outgoing payment sums, templated windows (only these N exist)
for (const n of [15, 30, 60, 90] as const) {
  FEATURE_LIST.push(
    feat(
      `f.out_sum_${n}m`,
      'sum',
      OUT4_ARR,
      'account_id',
      n,
      false,
      0,
      `Sum of amount of outgoing payments (OUT4) for same account_id in ${n}m before current (0 if none)`,
    ),
  );
}

export const ALL_FEATURE_SPECS: readonly FeatureSpec[] = [...FEATURE_LIST].sort((a, b) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
);

export const FEATURE_REGISTRY: ReadonlyMap<string, FeatureSpec> = new Map(
  ALL_FEATURE_SPECS.map((spec) => [spec.name, spec]),
);

if (FEATURE_REGISTRY.size !== 49) {
  throw new Error(`expected 49 features, got ${FEATURE_REGISTRY.size}`);
}

export const INCLUDE_CURRENT_FEATURES: ReadonlySet<string> = new Set(
  ALL_FEATURE_SPECS.filter((s) => s.includeCurrent).map((s) => s.name),
);

const EXPECTED_INC = [
  'f.agents_90m',
  'f.card_max_120m',
  'f.cp_senders_30m',
  'f.out_sum_30m_inc',
  'f.senders_15m',
  'f.senders_to_cp_60m',
];
if (
  INCLUDE_CURRENT_FEATURES.size !== EXPECTED_INC.length ||
  !EXPECTED_INC.every((k) => INCLUDE_CURRENT_FEATURES.has(k))
) {
  throw new Error('include-current feature set mismatch');
}

// ---------------------------------------------------------------------------------------
// 4. Whitelists and dotted-path accessor
// ---------------------------------------------------------------------------------------

export const REPORTABLE_KEYWORDS: ReadonlySet<string> = new Set([
  ...BUILTIN_FACT_KEYWORDS,
  ...FEATURE_REGISTRY.keys(),
]);

export const ALL_KEYWORDS: ReadonlySet<string> = new Set([
  ...EVENT_FIELD_KEYWORDS,
  ...REPORTABLE_KEYWORDS,
]);

export function isKnownKeyword(keyword: string): boolean {
  return ALL_KEYWORDS.has(keyword);
}

export function isReportable(keyword: string): boolean {
  return REPORTABLE_KEYWORDS.has(keyword);
}

/**
 * Read a dotted path out of a raw event object.
 * Returns null if any segment is missing or null. Preserves "" and false and 0.
 */
export function getPath(obj: unknown, path: string): unknown {
  let current: unknown = obj;
  for (const part of path.split('.')) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) {
      return null;
    }
    const record = current as Record<string, unknown>;
    if (!(part in record)) return null;
    current = record[part];
    if (current === null || current === undefined) return null;
  }
  return current;
}

/**
 * Read a published event field ONLY if that field belongs to `event.type`'s schema.
 * Unknown extra fields (e.g. `card_id` or `merchant.category` on a TRANSFER) return null.
 */
export function getScopedField(event: NwEvent, fieldPath: string): unknown {
  const allowed = FIELD_SCOPE.get(fieldPath);
  if (!allowed || !allowed.has(event.type)) return null;
  return getPath(event.raw, fieldPath);
}
