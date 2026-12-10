/**
 * Declarative request schema for all 15 event types.
 *
 * Kept as data rather than code so the validation order can be applied uniformly: one pass
 * for presence (MISSING_FIELD), then one pass for types (INVALID_FIELD), exactly as the
 * official error matrix lists them.
 */

import {
  AGE_BANDS,
  ANALYST_VERDICT,
  BENEFICIARY_ADD,
  BILL_PAY,
  CARD_TXN,
  DEVICE_CHANGE,
  ENTRY_MODES,
  EVENT_TYPES,
  LOGIN,
  MFS_CASHOUT,
  PASSWORD_RESET,
  RAILS,
  REMITTANCE_IN,
  RULES_UPDATE,
  SALARY_CREDIT,
  SEGMENTS,
  SESSION_END,
  SESSION_START,
  SIM_SWAP,
  TRANSFER,
  VERDICTS,
} from '../domain/models.js';

export type FieldKind =
  | 'str'
  | 'int'
  | 'bool'
  | 'enum'
  | 'ts'
  | 'date'
  | 'object'
  | 'array'
  | 'ruleset';

export interface FieldSpec {
  readonly name: string;
  readonly kind: FieldKind;
  /** The key may be absent entirely. Only `memo`. */
  readonly optionalKey?: boolean;
  /** The value may be null while the key must still exist. Only `counterparty.first_seen`. */
  readonly nullable?: boolean;
  readonly enum?: ReadonlySet<string>;
  /** Smallest acceptable value for `int` fields: amount is >= 1, counters are >= 0. */
  readonly minimum?: number;
  readonly children?: readonly FieldSpec[];
}

const str = (name: string, extra: Partial<FieldSpec> = {}): FieldSpec => ({
  name,
  kind: 'str',
  ...extra,
});
const int = (name: string, minimum?: number): FieldSpec => ({ name, kind: 'int', minimum });
const bool = (name: string): FieldSpec => ({ name, kind: 'bool' });
const enumField = (name: string, values: ReadonlySet<string>): FieldSpec => ({
  name,
  kind: 'enum',
  enum: values,
});
const object = (name: string, children: readonly FieldSpec[]): FieldSpec => ({
  name,
  kind: 'object',
  children,
});

export const CUSTOMER_BLOCK: readonly FieldSpec[] = [
  str('id'),
  enumField('segment', SEGMENTS),
  enumField('age_band', AGE_BANDS),
  int('account_age_days', 0),
  int('last_active_days', 0),
  int('avg_monthly_out', 0),
  str('home_geo'),
];

export const COUNTERPARTY_BLOCK: readonly FieldSpec[] = [
  str('account_id'),
  str('bank'),
  str('name'),
  // The key is required; the value may be null, meaning this payee was never paid before.
  { name: 'first_seen', kind: 'date', nullable: true },
];

export const BENEFICIARY_BLOCK: readonly FieldSpec[] = [
  str('account_id'),
  str('bank'),
  str('name'),
];

export const MERCHANT_BLOCK: readonly FieldSpec[] = [str('id'), str('category'), str('country')];

export const ACCOUNT_BLOCK: readonly FieldSpec[] = [
  str('account_id'),
  str('customer_id'),
  int('balance'),
];

export const CONFIG_BLOCK: readonly FieldSpec[] = [
  { name: 'night_start', kind: 'ts' },
  { name: 'night_end', kind: 'ts' },
  int('hold_capacity_per_hour', 0),
  int('gap_timeout_ms', 0),
  { name: 'accounts', kind: 'array', children: ACCOUNT_BLOCK },
  { name: 'rules', kind: 'ruleset' },
];

const CUSTOMER = object('customer', CUSTOMER_BLOCK);
/** The only field that may be absent or null. */
const MEMO = str('memo', { optionalKey: true, nullable: true });

export const TYPE_SCHEMA: Readonly<Record<string, readonly FieldSpec[]>> = {
  [SESSION_START]: [object('config', CONFIG_BLOCK)],
  [SESSION_END]: [],
  [RULES_UPDATE]: [{ name: 'rules', kind: 'ruleset' }],
  [ANALYST_VERDICT]: [int('ref_seq', 1), enumField('verdict', VERDICTS)],
  [LOGIN]: [CUSTOMER, str('device_id'), str('geo'), bool('success')],
  [SIM_SWAP]: [CUSTOMER],
  [DEVICE_CHANGE]: [CUSTOMER, str('old_device_id'), str('new_device_id')],
  [PASSWORD_RESET]: [CUSTOMER, str('device_id'), str('method')],
  [BENEFICIARY_ADD]: [CUSTOMER, object('beneficiary', BENEFICIARY_BLOCK)],
  [TRANSFER]: [
    CUSTOMER,
    str('account_id'),
    int('amount', 1),
    enumField('rail', RAILS),
    str('device_id'),
    str('geo'),
    object('counterparty', COUNTERPARTY_BLOCK),
    MEMO,
  ],
  [MFS_CASHOUT]: [
    CUSTOMER,
    str('account_id'),
    int('amount', 1),
    str('agent_id'),
    str('geo'),
    MEMO,
  ],
  [CARD_TXN]: [
    CUSTOMER,
    str('account_id'),
    int('amount', 1),
    str('card_id'),
    object('merchant', MERCHANT_BLOCK),
    enumField('entry_mode', ENTRY_MODES),
  ],
  [BILL_PAY]: [CUSTOMER, str('account_id'), int('amount', 1), str('biller_category')],
  [SALARY_CREDIT]: [CUSTOMER, str('account_id'), int('amount', 1), str('source')],
  [REMITTANCE_IN]: [CUSTOMER, str('account_id'), int('amount', 1), str('source_country')],
};

// Fail loudly at import time if a type is ever added without a schema.
for (const type of EVENT_TYPES) {
  if (!(type in TYPE_SCHEMA)) throw new Error(`no schema for event type ${type}`);
}

export const ENVELOPE_KEYS = ['session_id', 'seq', 'type', 'ts', 'received_at'] as const;
