import { describe, expect, it } from 'vitest';

import type { FactContext } from '../contracts.js';
import type { EventType, NwEvent } from '../domain/models.js';
import { parseTs } from '../domain/time.js';
import { FactResolver } from './facts.js';
import { computeFeature } from './features.js';
import { ALL_FEATURE_SPECS, FEATURE_REGISTRY } from './keywords.js';

const T0 = parseTs('2026-12-10T23:00:00+06:00');

function cust(id = 'C-1', overrides: Record<string, unknown> = {}) {
  return {
    id,
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 500,
    last_active_days: 1,
    avg_monthly_out: 20000,
    home_geo: 'Dhaka',
    ...overrides,
  };
}

function ev(type: EventType, offsetSec: number, fields: Record<string, unknown> = {}, seq = 2): NwEvent {
  return {
    sessionId: 'S-1',
    seq,
    type,
    ts: T0 + offsetSec,
    raw: {
      session_id: 'S-1',
      seq,
      type,
      ...fields,
    },
  };
}

function feat(name: string, current: NwEvent, history: NwEvent[]): unknown {
  const spec = FEATURE_REGISTRY.get(name);
  if (!spec) throw new Error(`missing feature ${name}`);
  return computeFeature(spec, current, history);
}

describe('registry invariants', () => {
  it('contains all 49 features', () => {
    expect(ALL_FEATURE_SPECS).toHaveLength(49);
    expect(FEATURE_REGISTRY.size).toBe(49);
  });
});

describe('window edge inclusivity and missing group keys', () => {
  it('includes events at exactly W minutes and excludes W minutes + 1 second', () => {
    const cur = ev('TRANSFER', 0, {
      customer: cust(),
      account_id: 'A-1',
      amount: 1000,
      device_id: 'D-1',
      counterparty: { account_id: 'X-1', bank: 'B', name: 'N', first_seen: null },
    });
    const atEdge = ev('TRANSFER', -10 * 60, { account_id: 'A-1', amount: 500 });
    const justOutside = ev('TRANSFER', -10 * 60 - 1, { account_id: 'A-1', amount: 500 });
    expect(feat('f.out_count_10m', cur, [justOutside, atEdge])).toBe(1);
  });

  it('returns null (never 0) when current event lacks the group key', () => {
    const transfer = ev('TRANSFER', 0, {
      customer: cust(),
      account_id: 'A-1',
      amount: 1000,
      device_id: 'D-1',
      counterparty: { account_id: 'X-1', bank: 'B', name: 'N', first_seen: null },
    });
    const cashout = ev('MFS_CASHOUT', 0, {
      customer: cust(),
      account_id: 'A-1',
      amount: 1000,
      agent_id: 'AG-1',
      geo: 'Dhaka',
    });
    // Card feature on TRANSFER (no card_id) -> null
    expect(feat('f.card_30m', transfer, [])).toBeNull();
    // Device feature on MFS_CASHOUT (no device_id) -> null
    expect(feat('f.dev_fail_30m', cashout, [])).toBeNull();
    // Counterparty feature on MFS_CASHOUT (no counterparty.account_id) -> null
    expect(feat('f.senders_15m', cashout, [])).toBeNull();
  });

  it('latest-value features return null if the latest matching event lacks the field (no fallback)', () => {
    const cur = ev('TRANSFER', 0, { account_id: 'A-1', amount: 500 });
    const olderWithMemo = ev('TRANSFER', -300, { account_id: 'A-1', amount: 100, memo: 'old memo' });
    const newerWithoutMemo = ev('TRANSFER', -60, { account_id: 'A-1', amount: 200 });
    expect(feat('f.last_memo', cur, [olderWithMemo, newerWithoutMemo])).toBeNull();

    // Empty string "" is present
    const newerEmptyMemo = ev('TRANSFER', -30, { account_id: 'A-1', amount: 200, memo: '' });
    expect(feat('f.last_memo', cur, [olderWithMemo, newerEmptyMemo])).toBe('');
  });

  it('ignores extra fields even when they are published for another event type', () => {
    const transfer = ev('TRANSFER', 0, { customer: cust(), account_id: 'A-1', device_id: 'D-1' });
    const login = ev('LOGIN', -10, { customer: cust(), amount: 1_234 });
    const cashout = ev('MFS_CASHOUT', -5, { customer: cust(), amount: 12_000, device_id: 'D-1' });
    expect(feat('f.cust_amt_60m', transfer, [login])).toBe(0);
    expect(feat('f.dev_big_60m', transfer, [cashout])).toBe(0);
    expect(feat('f.dev_fail_30m', cashout, [login])).toBeNull();
    const resolver = new FactResolver(cashout, { balanceBefore: 20_000n, fraudPayees: new Set(), history: [] });
    expect(resolver.lookup('event.device_id')).toBeNull();
    expect(resolver.lookup('event.amount')).toBe(12_000);
  });
});

describe('every one of the 49 features', () => {
  it('covers all 49 features with exact expectations', () => {
    // 1. f.agents_90m (include current)
    const mfsCur = ev('MFS_CASHOUT', 0, {
      customer: cust(),
      account_id: 'A-1',
      amount: 5000,
      agent_id: 'AG-2',
      geo: 'Dhaka',
      memo: 'cash',
    });
    const mfsHist = [
      ev('MFS_CASHOUT', -600, {
        customer: cust(),
        account_id: 'A-1',
        amount: 3000,
        agent_id: 'AG-1',
        geo: 'Dhaka',
      }),
    ];
    expect(feat('f.agents_90m', mfsCur, mfsHist)).toBe(2); // AG-1 + current AG-2
    expect(feat('f.cash_count_60m', mfsCur, mfsHist)).toBe(1);
    expect(feat('f.cash_max_45m', mfsCur, mfsHist)).toBe(3000);
    expect(feat('f.cashouts_10m', mfsCur, mfsHist)).toBe(1);

    // 2. f.bills_20m
    const billCur = ev('BILL_PAY', 0, { customer: cust(), account_id: 'A-1', amount: 500 });
    const billHist = [ev('BILL_PAY', -1200, { account_id: 'A-1', amount: 200 })];
    expect(feat('f.bills_20m', billCur, billHist)).toBe(1);

    // 3-8, 48. Card features
    const cardCur = ev('CARD_TXN', 0, {
      customer: cust(),
      account_id: 'A-1',
      card_id: 'CARD-1',
      amount: 9000,
    });
    const cardHist = [
      ev('CARD_TXN', -180, { card_id: 'CARD-1', amount: 50 }), // 3m
      ev('CARD_TXN', -480, { card_id: 'CARD-1', amount: 100 }), // 8m
      ev('CARD_TXN', -780, { card_id: 'CARD-1', amount: 2500 }), // 13m
      ev('CARD_TXN', -1500, { card_id: 'CARD-1', amount: 4000 }), // 25m
      ev('CARD_TXN', -3600, { card_id: 'CARD-1', amount: 7000 }), // 60m
    ];
    expect(feat('f.card_cnt_5m', cardCur, cardHist)).toBe(1);
    expect(feat('f.card_count_10m', cardCur, cardHist)).toBe(2);
    expect(feat('f.card_txn_15m', cardCur, cardHist)).toBe(3);
    expect(feat('f.card_30m', cardCur, cardHist)).toBe(4);
    expect(feat('f.small_card_10m', cardCur, cardHist)).toBe(2); // 50 and 100
    expect(feat('f.card_max_30m', cardCur, cardHist)).toBe(4000); // excludes current 9000
    expect(feat('f.card_max_120m', cardCur, cardHist)).toBe(9000); // includes current 9000

    // 12, 45, 46, 47. Counterparty sender features
    const trCur = ev('TRANSFER', 0, {
      customer: cust('C-1'),
      account_id: 'A-CUR',
      amount: 15000,
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: { account_id: 'X-MULE', bank: 'B', name: 'N', first_seen: null },
      memo: 'now',
    });
    const trSendersHist = [
      ev('TRANSFER', -600, {
        account_id: 'A-1',
        amount: 2000,
        counterparty: { account_id: 'X-MULE', first_seen: null },
      }), // 10m
      ev('TRANSFER', -1200, {
        account_id: 'A-2',
        amount: 2000,
        counterparty: { account_id: 'X-MULE', first_seen: null },
      }), // 20m
      ev('TRANSFER', -2400, {
        account_id: 'A-3',
        amount: 2000,
        counterparty: { account_id: 'X-MULE', first_seen: null },
      }), // 40m
    ];
    expect(feat('f.senders_15m', trCur, trSendersHist)).toBe(2); // A-1 + A-CUR
    expect(feat('f.cp_senders_30m', trCur, trSendersHist)).toBe(3); // A-1, A-2 + A-CUR
    expect(feat('f.senders_to_cp_60m', trCur, trSendersHist)).toBe(4); // A-1, A-2, A-3 + A-CUR
    expect(feat('f.payers_60m', trCur, trSendersHist)).toBe(3); // excludes current!

    // 13. f.cust_amt_60m (sums TRANSFER & LOGIN, skips no-amount logins)
    const custHist = [
      ev('LOGIN', -300, { customer: cust('C-1'), device_id: 'D-1', success: false }),
      ev('TRANSFER', -600, { customer: cust('C-1'), account_id: 'A-CUR', amount: 12000 }),
      ev('TRANSFER', -900, { customer: cust('C-1'), account_id: 'A-CUR', amount: 3000 }),
    ];
    expect(feat('f.cust_amt_60m', trCur, custHist)).toBe(15000);

    // 14-17. Device features
    const devHist = [
      ev('TRANSFER', -600, { customer: cust('C-2'), device_id: 'D-1', amount: 10000 }),
      ev('TRANSFER', -700, { customer: cust('C-1'), device_id: 'D-1', amount: 9999 }),
      ev('LOGIN', -600, { customer: cust('C-3'), device_id: 'D-1', success: false }),
      ev('LOGIN', -900, { customer: cust('C-1'), device_id: 'D-2', success: true }),
    ];
    expect(feat('f.dev_big_60m', trCur, devHist)).toBe(1); // only >= 10000
    expect(feat('f.dev_fail_30m', trCur, devHist)).toBe(1);
    expect(feat('f.dev_people_60m', trCur, devHist)).toBe(3); // C-1, C-2, C-3
    expect(feat('f.devices_60m', trCur, devHist)).toBe(1); // C-1 logged in on D-2 only

    // 18-22. Failed logins of customer (20, 25, 30, 45, 60)
    const failHist = [
      ev('LOGIN', -10 * 60, { customer: cust('C-1'), success: false }),
      ev('LOGIN', -22 * 60, { customer: cust('C-1'), success: false }),
      ev('LOGIN', -28 * 60, { customer: cust('C-1'), success: false }),
      ev('LOGIN', -40 * 60, { customer: cust('C-1'), success: false }),
      ev('LOGIN', -55 * 60, { customer: cust('C-1'), success: false }),
      ev('LOGIN', -5 * 60, { customer: cust('C-1'), success: true }), // success doesn't count
    ];
    expect(feat('f.failed_logins_20m', trCur, failHist)).toBe(1);
    expect(feat('f.failed_25m', trCur, failHist)).toBe(2);
    expect(feat('f.failed_logins_30m', trCur, failHist)).toBe(3);
    expect(feat('f.failed_logins_45m', trCur, failHist)).toBe(4);
    expect(feat('f.failed_logins_60m', trCur, failHist)).toBe(5);

    // 23-32. Latest & mins_since features
    const lifeHist = [
      ev('TRANSFER', -600, { account_id: 'A-CUR', amount: 1000, memo: 'tr memo' }),
      ev('MFS_CASHOUT', -300, { account_id: 'A-CUR', amount: 500, memo: 'mfs memo' }),
      ev('PASSWORD_RESET', -900, { customer: cust('C-1'), method: 'CALL_CENTER' }),
      ev('DEVICE_CHANGE', -1200, { customer: cust('C-1'), new_device_id: 'D-NEW' }),
      ev('SIM_SWAP', -905, { customer: cust('C-1') }), // 15m 5s -> floor 15
      ev('LOGIN', -420, { customer: cust('C-1'), success: false }), // 7m
      ev('LOGIN', -180, { customer: cust('C-1'), success: true }), // 3m
    ];
    expect(feat('f.last_memo', trCur, lifeHist)).toBe('tr memo');
    expect(feat('f.last_out_memo', trCur, lifeHist)).toBe('mfs memo');
    expect(feat('f.last_reset_method', trCur, lifeHist)).toBe('CALL_CENTER');
    expect(feat('f.new_device', trCur, lifeHist)).toBe('D-NEW');
    expect(feat('f.mins_since_device_change', trCur, lifeHist)).toBe(20);
    expect(feat('f.mins_since_fail', trCur, lifeHist)).toBe(7);
    expect(feat('f.mins_since_login', trCur, lifeHist)).toBe(3);
    expect(feat('f.mins_since_out', trCur, lifeHist)).toBe(5);
    expect(feat('f.mins_since_reset', trCur, lifeHist)).toBe(15);
    expect(feat('f.mins_since_sim_swap', trCur, lifeHist)).toBe(15);

    // 33-44, 49. Outgoing counts, sums, new sum, max
    const outHist = [
      ev('TRANSFER', -5 * 60, {
        account_id: 'A-CUR',
        amount: 1000,
        counterparty: { account_id: 'X-1', first_seen: null },
      }),
      ev('MFS_CASHOUT', -12 * 60, { account_id: 'A-CUR', amount: 2000 }),
      ev('CARD_TXN', -18 * 60, { account_id: 'A-CUR', amount: 3000 }),
      ev('BILL_PAY', -22 * 60, { account_id: 'A-CUR', amount: 4000 }),
      ev('TRANSFER', -28 * 60, {
        account_id: 'A-CUR',
        amount: 5000,
        counterparty: { account_id: 'X-OLD', first_seen: '2026-01-01' },
      }),
      ev('TRANSFER', -45 * 60, {
        account_id: 'A-CUR',
        amount: 6000,
        counterparty: { account_id: 'X-2', first_seen: null },
      }),
      ev('BILL_PAY', -75 * 60, { account_id: 'A-CUR', amount: 7000 }),
    ];
    expect(feat('f.out_count_10m', trCur, outHist)).toBe(1);
    expect(feat('f.out_count_15m', trCur, outHist)).toBe(2);
    expect(feat('f.out_count_20m', trCur, outHist)).toBe(3);
    expect(feat('f.out_count_25m', trCur, outHist)).toBe(4);
    expect(feat('f.out_count_30m', trCur, outHist)).toBe(5);
    expect(feat('f.out_cnt_60m', trCur, outHist)).toBe(6);

    expect(feat('f.out_sum_15m', trCur, outHist)).toBe(3000);
    expect(feat('f.out_sum_30m', trCur, outHist)).toBe(15000);
    expect(feat('f.out_sum_30m_inc', trCur, outHist)).toBe(30000); // + current 15000
    expect(feat('f.out_sum_60m', trCur, outHist)).toBe(21000);
    expect(feat('f.out_sum_90m', trCur, outHist)).toBe(28000);
    expect(feat('f.out_new_sum_90m', trCur, outHist)).toBe(7000); // 1000 + 6000 (first_seen null)
    expect(feat('f.tr_max_60m', trCur, outHist)).toBe(6000);
  });
});

describe('all 8 built-in facts and scope rules', () => {
  it('computes all 8 built-in facts on TRANSFER and enforces scope on CARD_TXN', () => {
    const benAdd = ev('BENEFICIARY_ADD', -15 * 60 - 20, {
      customer: cust('C-1'),
      beneficiary: { account_id: 'X-9', bank: 'B', name: 'N' },
    });
    const ctx: FactContext = {
      balanceBefore: 80000n,
      fraudPayees: new Set(['X-9']),
      history: [benAdd],
    };

    const transfer = ev('TRANSFER', 0, {
      customer: cust('C-1', { avg_monthly_out: 0, home_geo: 'Dhaka' }),
      account_id: 'A-1',
      amount: 150,
      geo: 'Chattogram',
      counterparty: { account_id: 'X-9', bank: 'B', name: 'N', first_seen: '2026-12-01' },
    });
    const trResolver = new FactResolver(transfer, ctx);
    expect(trResolver.lookup('account.balance')).toBe(80000);
    expect(trResolver.lookup('txn.hour')).toBe(23);
    expect(trResolver.lookup('txn.geo_is_home')).toBe(false);
    // avg_monthly_out = 0 -> max(1, 0) = 1 -> 150 * 100 / 1 = 15000
    expect(trResolver.lookup('txn.amount_pct_of_monthly_avg')).toBe(15000);
    expect(trResolver.lookup('counterparty.is_new')).toBe(false);
    expect(trResolver.lookup('counterparty.first_seen_days')).toBe(9);
    expect(trResolver.lookup('counterparty.confirmed_fraud')).toBe(true);
    expect(trResolver.lookup('counterparty.mins_since_beneficiary_add')).toBe(15);

    // event.ts / event.seq / event.received_at and decoys MUST resolve to null
    expect(trResolver.lookup('event.ts')).toBeNull();
    expect(trResolver.lookup('event.seq')).toBeNull();
    expect(trResolver.lookup('event.received_at')).toBeNull();
    expect(trResolver.lookup('UNDEFINED:risk_score')).toBeNull();
    expect(trResolver.lookup('event.amount')).toBe(150);

    // CARD_TXN lacks geo and counterparty
    const card = ev('CARD_TXN', 0, {
      customer: cust('C-1'),
      account_id: 'A-1',
      amount: 5000,
      card_id: 'CARD-1',
    });
    const cardResolver = new FactResolver(card, ctx);
    expect(cardResolver.lookup('account.balance')).toBe(80000);
    expect(cardResolver.lookup('txn.hour')).toBe(23);
    expect(cardResolver.lookup('txn.geo_is_home')).toBeNull();
    expect(cardResolver.lookup('counterparty.is_new')).toBeNull();
    expect(cardResolver.lookup('counterparty.confirmed_fraud')).toBeNull();
  });
});
