import type { NwEvent, EventType } from '../domain/models.js';
import { computeFeature } from './features.js';
import { BUILT_IN_FACTS, EVENT_FIELDS, FEATURES } from './keywords.js';

const now = 3_000_000;

function event(
  type: EventType,
  ts = now,
  fields: Record<string, unknown> = {},
): NwEvent {
  return {
    type,
    ts,
    sessionId: 'S-1',
    seq: ts,
    raw: {
      account_id: 'A-1',
      customer: { id: 'C-1' },
      counterparty: { account_id: 'X-1', first_seen: null },
      amount: 12000,
      success: false,
      memo: 'memo',
      method: 'SMS_OTP',
      new_device_id: 'D-new',
      device_id: 'D-1',
      card_id: 'K-1',
      agent_id: 'M-1',
      ...fields,
    },
  };
}

const compute = (
  keyword: string,
  current: NwEvent,
  history: readonly NwEvent[],
) => computeFeature(FEATURES.get(keyword)!, current, history);

// Expected results are listed independently of the registry. Each window is checked
// at exactly W minutes and again with the same event one second outside that window.
const windows: [
  string,
  EventType,
  number,
  unknown,
  unknown,
  Record<string, unknown>?,
][] = [
  ['f.agents_90m', 'MFS_CASHOUT', 90, 2, 1, { agent_id: 'M-2' }],
  ['f.bills_20m', 'BILL_PAY', 20, 1, 0],
  ['f.card_30m', 'CARD_TXN', 30, 1, 0],
  ['f.card_cnt_5m', 'CARD_TXN', 5, 1, 0],
  ['f.card_count_10m', 'CARD_TXN', 10, 1, 0],
  ['f.card_max_120m', 'CARD_TXN', 120, 12000, 25, { amount: 25 }],
  ['f.card_max_30m', 'CARD_TXN', 30, 12000, null, { amount: 25000 }],
  ['f.card_txn_15m', 'CARD_TXN', 15, 1, 0],
  ['f.cash_count_60m', 'MFS_CASHOUT', 60, 1, 0],
  ['f.cash_max_45m', 'MFS_CASHOUT', 45, 12000, null],
  ['f.cashouts_10m', 'MFS_CASHOUT', 10, 1, 0],
  ['f.cp_senders_30m', 'TRANSFER', 30, 2, 1, { account_id: 'A-2' }],
  ['f.cust_amt_60m', 'TRANSFER', 60, 12000, 0],
  ['f.dev_big_60m', 'TRANSFER', 60, 1, 0],
  ['f.dev_fail_30m', 'LOGIN', 30, 1, 0],
  ['f.dev_people_60m', 'TRANSFER', 60, 1, 0],
  ['f.devices_60m', 'LOGIN', 60, 1, 0],
  ['f.failed_25m', 'LOGIN', 25, 1, 0],
  ['f.failed_logins_20m', 'LOGIN', 20, 1, 0],
  ['f.failed_logins_30m', 'LOGIN', 30, 1, 0],
  ['f.failed_logins_45m', 'LOGIN', 45, 1, 0],
  ['f.failed_logins_60m', 'LOGIN', 60, 1, 0],
  ['f.out_cnt_60m', 'TRANSFER', 60, 1, 0],
  ['f.out_count_10m', 'TRANSFER', 10, 1, 0],
  ['f.out_count_15m', 'TRANSFER', 15, 1, 0],
  ['f.out_count_20m', 'TRANSFER', 20, 1, 0],
  ['f.out_count_25m', 'TRANSFER', 25, 1, 0],
  ['f.out_count_30m', 'TRANSFER', 30, 1, 0],
  ['f.out_new_sum_90m', 'TRANSFER', 90, 12000, 0],
  ['f.out_sum_30m_inc', 'TRANSFER', 30, 24000, 12000],
  ['f.out_sum_15m', 'TRANSFER', 15, 12000, 0],
  ['f.out_sum_30m', 'TRANSFER', 30, 12000, 0],
  ['f.out_sum_60m', 'TRANSFER', 60, 12000, 0],
  ['f.out_sum_90m', 'TRANSFER', 90, 12000, 0],
  ['f.payers_60m', 'TRANSFER', 60, 1, 0, { account_id: 'A-2' }],
  ['f.senders_15m', 'TRANSFER', 15, 2, 1, { account_id: 'A-2' }],
  ['f.senders_to_cp_60m', 'TRANSFER', 60, 2, 1, { account_id: 'A-2' }],
  ['f.small_card_10m', 'CARD_TXN', 10, 1, 0, {}],
  ['f.tr_max_60m', 'TRANSFER', 60, 12000, null],
];

const latest: [string, EventType, unknown, Record<string, unknown>?][] = [
  ['f.last_memo', 'TRANSFER', 'memo'],
  ['f.last_out_memo', 'MFS_CASHOUT', 'memo'],
  ['f.last_reset_method', 'PASSWORD_RESET', 'SMS_OTP'],
  ['f.mins_since_device_change', 'DEVICE_CHANGE', 100],
  ['f.mins_since_fail', 'LOGIN', 100],
  ['f.mins_since_login', 'LOGIN', 100, { success: true }],
  ['f.mins_since_out', 'MFS_CASHOUT', 100],
  ['f.mins_since_reset', 'PASSWORD_RESET', 100],
  ['f.mins_since_sim_swap', 'SIM_SWAP', 100],
  ['f.new_device', 'DEVICE_CHANGE', 'D-new'],
];

describe('feature registry', () => {
  it('publishes all the required keywords with six inclusive features', () => {
    expect(Object.keys(EVENT_FIELDS)).toHaveLength(36);
    expect(Object.keys(BUILT_IN_FACTS)).toHaveLength(8);
    expect(FEATURES.size).toBe(49);
    expect(
      new Set([...windows, ...latest].map(([keyword]) => keyword)),
    ).toEqual(new Set(FEATURES.keys()));
    expect(
      [...FEATURES]
        .filter(([, spec]) => spec.includeCurrent)
        .map(([keyword]) => keyword),
    ).toEqual([
      'f.agents_90m',
      'f.card_max_120m',
      'f.cp_senders_30m',
      'f.out_sum_30m_inc',
      'f.senders_15m',
      'f.senders_to_cp_60m',
    ]);
  });

  it.each(windows)(
    '%s uses the specified closed window',
    (keyword, type, minutes, boundary, outside, fields) => {
      const current = event(type, now, fields);
      const pastFields = keyword === 'f.small_card_10m' ? { amount: 100 } : {};
      const cutoff = now - minutes * 60;
      expect(compute(keyword, current, [event(type, cutoff, pastFields)])).toBe(
        boundary,
      );
      expect(
        compute(keyword, current, [event(type, cutoff - 1, pastFields)]),
      ).toBe(outside);
      expect(compute(keyword, current, [event(type, now, pastFields)])).toBe(
        boundary,
      );
    },
  );

  it.each(latest)(
    '%s reads the latest matching event anywhere in the night',
    (keyword, type, expected, fields) => {
      const current = event('TRANSFER');
      expect(
        compute(keyword, current, [
          event(type, now - 7000, { ...fields, memo: 'older' }),
          event(type, now - 6059, fields),
        ]),
      ).toBe(expected);
      expect(compute(keyword, current, [])).toBeNull();
    },
  );

  it('treats a missing group key as missing even if the raw event carries an out-of-scope field', () => {
    expect(
      compute('f.card_30m', event('TRANSFER'), [event('CARD_TXN', now - 60)]),
    ).toBeNull();
    expect(
      compute('f.dev_big_60m', event('MFS_CASHOUT'), [
        event('TRANSFER', now - 60),
      ]),
    ).toBeNull();
    expect(
      compute('f.dev_big_60m', event('TRANSFER'), [
        event('MFS_CASHOUT', now - 60),
      ]),
    ).toBe(0);
    expect(
      compute('f.cust_amt_60m', event('TRANSFER'), [event('LOGIN', now - 60)]),
    ).toBe(0);
  });

  it('uses the latest event even when its value is missing, and preserves empty strings', () => {
    const current = event('TRANSFER');
    const earlier = event('TRANSFER', now - 2, { memo: 'earlier' });
    expect(
      compute('f.last_memo', current, [
        earlier,
        event('TRANSFER', now - 1, { memo: undefined }),
      ]),
    ).toBeNull();
    expect(
      compute('f.last_out_memo', current, [
        earlier,
        event('MFS_CASHOUT', now - 1, { memo: '' }),
      ]),
    ).toBe('');
  });

  it('uses matching group keys, filters, and the entire processed history', () => {
    const current = event('TRANSFER');
    const earlier = [
      event('TRANSFER', now - 60, { decision: 'DECLINE', amount: 10000 }),
      event('TRANSFER', now - 59, { account_id: 'A-2', device_id: 'D-2' }),
      event('TRANSFER', now - 58, { amount: 9999 }),
      event('LOGIN', now - 57, { success: true }),
      event('TRANSFER', now - 56, {
        counterparty: { account_id: 'X-1', first_seen: '2026-12-01' },
        amount: 12,
      }),
    ];
    expect(compute('f.out_count_10m', current, earlier)).toBe(3);
    expect(compute('f.dev_big_60m', current, earlier)).toBe(1);
    expect(compute('f.out_new_sum_90m', current, earlier)).toBe(19999);
    expect(compute('f.failed_logins_45m', current, earlier)).toBe(0);
  });

  it('keeps integer precision in sums and maxima', () => {
    const amount = 9007199254740993n;
    const current = event('TRANSFER');
    const earlier = [
      event('TRANSFER', now - 60, { amount }),
      event('TRANSFER', now - 59),
    ];
    expect(compute('f.out_sum_30m', current, earlier)).toBe(amount + 12000n);
    expect(compute('f.tr_max_60m', current, earlier)).toBe(amount);
  });

  it('deduplicates distinct values without coercing JSON types', () => {
    const current = event('MFS_CASHOUT', now, { agent_id: true });
    const earlier = [
      event('MFS_CASHOUT', now - 4, { agent_id: '1' }),
      event('MFS_CASHOUT', now - 3, { agent_id: 1 }),
      event('MFS_CASHOUT', now - 2, { agent_id: 1n }),
      event('MFS_CASHOUT', now - 1, { agent_id: true }),
    ];
    expect(compute('f.agents_90m', current, earlier)).toBe(3);
  });
});
