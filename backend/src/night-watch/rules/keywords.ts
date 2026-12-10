import {
  ANALYST_VERDICT,
  BENEFICIARY_ADD,
  BILL_PAY,
  CARD_TXN,
  DEVICE_CHANGE,
  LOGIN,
  MFS_CASHOUT,
  MONEY_EVENTS,
  OUT4,
  PASSWORD_RESET,
  REMITTANCE_IN,
  SALARY_CREDIT,
  SIM_SWAP,
  TRANSFER,
  type NwEvent,
} from '../domain/models.js';

const customerEvents = [
  ...MONEY_EVENTS,
  LOGIN,
  DEVICE_CHANGE,
  PASSWORD_RESET,
  SIM_SWAP,
  BENEFICIARY_ADD,
];

interface EventField {
  readonly description: string;
  readonly eventTypes: readonly string[] | null;
}

function field(
  description: string,
  eventTypes: readonly string[] | null,
): EventField {
  return { description, eventTypes };
}

/** Paths are relative to the wire event. Their scope excludes extra fields on other event types. */
export const EVENT_FIELDS: Readonly<Record<string, EventField>> = {
  type: field('type of the current event, e.g. TRANSFER for a transfer', null),
  amount: field('payment or credit amount in whole Taka', [...MONEY_EVENTS]),
  account_id: field('the customer’s own account identifier', [...MONEY_EVENTS]),
  'customer.id': field('customer identifier', customerEvents),
  'customer.segment': field('customer segment, e.g. ELDERLY', customerEvents),
  'customer.age_band': field('customer age band, e.g. 60+', customerEvents),
  'customer.account_age_days': field(
    'days since the account opened',
    customerEvents,
  ),
  'customer.last_active_days': field(
    'days since the customer’s last activity before tonight',
    customerEvents,
  ),
  'customer.avg_monthly_out': field(
    'customer’s average monthly outgoing amount in Taka',
    customerEvents,
  ),
  'customer.home_geo': field(
    'customer’s usual city or district',
    customerEvents,
  ),
  geo: field('city or district where the event took place', [
    TRANSFER,
    MFS_CASHOUT,
    LOGIN,
  ]),
  device_id: field('identifier of the device used', [
    TRANSFER,
    LOGIN,
    PASSWORD_RESET,
  ]),
  rail: field('transfer rail: NPSB, BEFTN, RTGS, INTERNAL', [TRANSFER]),
  memo: field('customer’s memo for this outgoing payment', [
    TRANSFER,
    MFS_CASHOUT,
  ]),
  'counterparty.account_id': field('payee’s account identifier', [TRANSFER]),
  'counterparty.bank': field('payee’s bank', [TRANSFER]),
  'counterparty.name': field('payee’s name', [TRANSFER]),
  'counterparty.first_seen': field(
    'date the customer first paid this payee, or null if never',
    [TRANSFER],
  ),
  agent_id: field('MFS agent identifier', [MFS_CASHOUT]),
  card_id: field('identifier of the card used', [CARD_TXN]),
  'merchant.id': field('merchant identifier', [CARD_TXN]),
  'merchant.category': field('what the merchant sells, e.g. GROCERY', [
    CARD_TXN,
  ]),
  'merchant.country': field('merchant’s country, e.g. BD', [CARD_TXN]),
  entry_mode: field('card entry mode: ONLINE or POS', [CARD_TXN]),
  biller_category: field('kind of bill, e.g. ELECTRICITY', [BILL_PAY]),
  source: field('who paid the salary', [SALARY_CREDIT]),
  source_country: field('country the remittance came from', [REMITTANCE_IN]),
  success: field('whether the login succeeded', [LOGIN]),
  old_device_id: field('device before the device change', [DEVICE_CHANGE]),
  new_device_id: field('device after the device change', [DEVICE_CHANGE]),
  method: field('password reset method, e.g. SMS_OTP', [PASSWORD_RESET]),
  'beneficiary.account_id': field('account added as a beneficiary', [
    BENEFICIARY_ADD,
  ]),
  'beneficiary.bank': field('bank of the added beneficiary', [BENEFICIARY_ADD]),
  'beneficiary.name': field('name of the added beneficiary', [BENEFICIARY_ADD]),
  ref_seq: field('sequence number the analyst verdict refers to', [
    ANALYST_VERDICT,
  ]),
  verdict: field('analyst’s verdict: FRAUD or LEGIT', [ANALYST_VERDICT]),
};

export const BUILT_IN_FACTS = {
  'account.balance':
    'available Taka in the paying account just before this money-out event',
  'txn.hour':
    'hour (0–23) on the Dhaka clock when this money-out event happened',
  'txn.geo_is_home':
    'whether the event geo exactly equals the customer’s home geo, on transfers and MFS cash-outs',
  'txn.amount_pct_of_monthly_avg':
    'whole percentage: floor(100 × amount / max(1, customer’s average monthly outgoing amount)), on money-out',
  'counterparty.is_new':
    'whether this transfer’s customer has never paid this payee (first_seen is null)',
  'counterparty.first_seen_days':
    'Dhaka calendar days since this customer first paid this payee, on transfers',
  'counterparty.confirmed_fraud':
    'whether analysts confirmed this transfer’s payee as a fraudster',
  'counterparty.mins_since_beneficiary_add':
    'whole minutes since this customer last added this payee as a beneficiary, on transfers',
} as const;

export type BuiltInFact = keyof typeof BUILT_IN_FACTS;
type FeatureBase = {
  readonly eventTypes: readonly string[];
  readonly groupKey: string;
  readonly windowMinutes: number | null;
  readonly includeCurrent: boolean;
  readonly filter?:
    | 'failed login'
    | 'successful login'
    | 'amount ≥ 10000'
    | 'amount ≤ 100'
    | 'first_seen missing or null';
};

export type FeatureSpec = FeatureBase &
  (
    | { readonly aggregate: 'count' | 'sum amount'; readonly empty: 0 }
    | {
        readonly aggregate: 'distinct';
        readonly valuePath: string;
        readonly empty: 0;
      }
    | {
        readonly aggregate: 'max amount' | 'minutes since';
        readonly empty: null;
      }
    | {
        readonly aggregate: 'latest';
        readonly valuePath: string;
        readonly empty: null;
      }
  );

const outgoing = [...OUT4];
const cards = [CARD_TXN];
const cashouts = [MFS_CASHOUT];
const transfers = [TRANSFER];
const logins = [LOGIN];
const count = { aggregate: 'count', empty: 0 } as const;
const sum = { aggregate: 'sum amount', empty: 0 } as const;
const max = { aggregate: 'max amount', empty: null } as const;
const minutes = { aggregate: 'minutes since', empty: null } as const;

function scope(
  eventTypes: readonly string[],
  groupKey: string,
  windowMinutes: number | null,
  options?: Pick<FeatureBase, 'filter'> & { includeCurrent?: boolean },
): FeatureBase {
  return {
    eventTypes,
    groupKey,
    windowMinutes,
    includeCurrent: false,
    ...options,
  };
}

function distinct(valuePath: string) {
  return { aggregate: 'distinct', empty: 0, valuePath } as const;
}

function latest(valuePath: string) {
  return { aggregate: 'latest', empty: null, valuePath } as const;
}

const failed = { filter: 'failed login' } as const;
const inclusive = { includeCurrent: true } as const;

export const FEATURES: ReadonlyMap<string, FeatureSpec> = new Map<
  string,
  FeatureSpec
>([
  [
    'f.agents_90m',
    {
      ...scope(cashouts, 'account_id', 90, inclusive),
      ...distinct('agent_id'),
    },
  ],
  ['f.bills_20m', { ...scope([BILL_PAY], 'account_id', 20), ...count }],
  ['f.card_30m', { ...scope(cards, 'card_id', 30), ...count }],
  ['f.card_cnt_5m', { ...scope(cards, 'card_id', 5), ...count }],
  ['f.card_count_10m', { ...scope(cards, 'card_id', 10), ...count }],
  ['f.card_max_120m', { ...scope(cards, 'card_id', 120, inclusive), ...max }],
  ['f.card_max_30m', { ...scope(cards, 'card_id', 30), ...max }],
  ['f.card_txn_15m', { ...scope(cards, 'card_id', 15), ...count }],
  ['f.cash_count_60m', { ...scope(cashouts, 'customer.id', 60), ...count }],
  ['f.cash_max_45m', { ...scope(cashouts, 'account_id', 45), ...max }],
  ['f.cashouts_10m', { ...scope(cashouts, 'account_id', 10), ...count }],
  [
    'f.cp_senders_30m',
    {
      ...scope(transfers, 'counterparty.account_id', 30, inclusive),
      ...distinct('account_id'),
    },
  ],
  [
    'f.cust_amt_60m',
    { ...scope([TRANSFER, LOGIN], 'customer.id', 60), ...sum },
  ],
  [
    'f.dev_big_60m',
    {
      ...scope([TRANSFER, MFS_CASHOUT], 'device_id', 60, {
        filter: 'amount ≥ 10000',
      }),
      ...count,
    },
  ],
  ['f.dev_fail_30m', { ...scope(logins, 'device_id', 30, failed), ...count }],
  [
    'f.dev_people_60m',
    {
      ...scope([LOGIN, TRANSFER], 'device_id', 60),
      ...distinct('customer.id'),
    },
  ],
  [
    'f.devices_60m',
    { ...scope(logins, 'customer.id', 60), ...distinct('device_id') },
  ],
  ['f.failed_25m', { ...scope(logins, 'customer.id', 25, failed), ...count }],
  ...[20, 30, 45, 60].map((window): [string, FeatureSpec] => [
    'f.failed_logins_' + window + 'm',
    { ...scope(logins, 'customer.id', window, failed), ...count },
  ]),
  [
    'f.last_memo',
    { ...scope(transfers, 'account_id', null), ...latest('memo') },
  ],
  [
    'f.last_out_memo',
    {
      ...scope([TRANSFER, MFS_CASHOUT], 'account_id', null),
      ...latest('memo'),
    },
  ],
  [
    'f.last_reset_method',
    { ...scope([PASSWORD_RESET], 'customer.id', null), ...latest('method') },
  ],
  [
    'f.mins_since_device_change',
    { ...scope([DEVICE_CHANGE], 'customer.id', null), ...minutes },
  ],
  [
    'f.mins_since_fail',
    { ...scope(logins, 'customer.id', null, failed), ...minutes },
  ],
  [
    'f.mins_since_login',
    {
      ...scope(logins, 'customer.id', null, { filter: 'successful login' }),
      ...minutes,
    },
  ],
  ['f.mins_since_out', { ...scope(outgoing, 'account_id', null), ...minutes }],
  [
    'f.mins_since_reset',
    { ...scope([PASSWORD_RESET], 'customer.id', null), ...minutes },
  ],
  [
    'f.mins_since_sim_swap',
    { ...scope([SIM_SWAP], 'customer.id', null), ...minutes },
  ],
  [
    'f.new_device',
    {
      ...scope([DEVICE_CHANGE], 'customer.id', null),
      ...latest('new_device_id'),
    },
  ],
  ['f.out_cnt_60m', { ...scope(outgoing, 'account_id', 60), ...count }],
  ...[10, 15, 20, 25, 30].map((window): [string, FeatureSpec] => [
    'f.out_count_' + window + 'm',
    { ...scope(outgoing, 'account_id', window), ...count },
  ]),
  [
    'f.out_new_sum_90m',
    {
      ...scope(transfers, 'account_id', 90, {
        filter: 'first_seen missing or null',
      }),
      ...sum,
    },
  ],
  [
    'f.out_sum_30m_inc',
    { ...scope(outgoing, 'account_id', 30, inclusive), ...sum },
  ],
  ...[15, 30, 60, 90].map((window): [string, FeatureSpec] => [
    'f.out_sum_' + window + 'm',
    { ...scope(outgoing, 'account_id', window), ...sum },
  ]),
  [
    'f.payers_60m',
    {
      ...scope(transfers, 'counterparty.account_id', 60),
      ...distinct('account_id'),
    },
  ],
  [
    'f.senders_15m',
    {
      ...scope(transfers, 'counterparty.account_id', 15, inclusive),
      ...distinct('account_id'),
    },
  ],
  [
    'f.senders_to_cp_60m',
    {
      ...scope(transfers, 'counterparty.account_id', 60, inclusive),
      ...distinct('account_id'),
    },
  ],
  [
    'f.small_card_10m',
    { ...scope(cards, 'card_id', 10, { filter: 'amount ≤ 100' }), ...count },
  ],
  ['f.tr_max_60m', { ...scope(transfers, 'account_id', 60), ...max }],
]);

export function isBuiltInFact(keyword: string): keyword is BuiltInFact {
  return Object.hasOwn(BUILT_IN_FACTS, keyword);
}

export function isReportable(keyword: string): boolean {
  return isBuiltInFact(keyword) || FEATURES.has(keyword);
}

export function readEventField(event: NwEvent, path: string): unknown {
  if (!Object.hasOwn(EVENT_FIELDS, path)) return undefined;
  const { eventTypes } = EVENT_FIELDS[path];
  if (eventTypes && !eventTypes.includes(event.type)) return undefined;
  if (path === 'type') return event.type;

  let value: unknown = event.raw;
  for (const part of path.split('.')) {
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      !Object.hasOwn(value, part)
    ) {
      return undefined;
    }
    value = (value as Readonly<Record<string, unknown>>)[part];
  }
  return value;
}
