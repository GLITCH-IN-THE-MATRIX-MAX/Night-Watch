import type { FactContext } from '../contracts.js';
import type { NwEvent } from '../domain/models.js';
import { parseTs } from '../domain/time.js';
import { FactResolver } from './facts.js';
import { BUILT_IN_FACTS } from './keywords.js';

const transfer: NwEvent = {
  sessionId: 'S-1',
  seq: 4,
  type: 'TRANSFER',
  ts: parseTs('2026-12-11T00:05:00+06:00'),
  raw: {
    account_id: 'A-1',
    amount: 9007199254740993n,
    geo: 'Dhaka',
    customer: { id: 'C-1', home_geo: 'Dhaka', avg_monthly_out: 0 },
    counterparty: { account_id: 'X-1', first_seen: '2026-12-10' },
  },
};

function beneficiary(
  seq: number,
  time: string,
  customerId = 'C-1',
  accountId = 'X-1',
): NwEvent {
  return {
    ...transfer,
    seq,
    type: 'BENEFICIARY_ADD',
    ts: parseTs(time),
    raw: {
      customer: { id: customerId },
      beneficiary: { account_id: accountId },
    },
  };
}

const ctx: FactContext = {
  balanceBefore: 9007199254740999n,
  fraudPayees: new Set(['X-1']),
  history: [
    beneficiary(1, '2026-12-10T23:11:00+06:00'),
    beneficiary(2, '2026-12-10T23:59:30+06:00'),
    beneficiary(3, '2026-12-11T00:00:00+06:00', 'C-2'),
  ],
};

describe('FactResolver', () => {
  it('computes all eight built-ins on their in-scope event', () => {
    const resolver = new FactResolver(transfer, ctx);
    expect(resolver.factsObject(Object.keys(BUILT_IN_FACTS))).toEqual({
      'account.balance': 9007199254740999n,
      'txn.hour': 0,
      'txn.geo_is_home': true,
      'txn.amount_pct_of_monthly_avg': 900719925474099300n,
      'counterparty.is_new': false,
      'counterparty.first_seen_days': 1,
      'counterparty.confirmed_fraud': true,
      'counterparty.mins_since_beneficiary_add': 5,
    });
  });

  it('limits money-out, transfer and geo facts to the event types that carry them', () => {
    for (const type of ['LOGIN', 'SALARY_CREDIT'] as const) {
      const resolver = new FactResolver({ ...transfer, type }, ctx);
      expect(
        Object.values(resolver.factsObject(Object.keys(BUILT_IN_FACTS))),
      ).toEqual(Array(8).fill(null));
    }
    for (const type of ['CARD_TXN', 'BILL_PAY', 'MFS_CASHOUT'] as const) {
      const resolver = new FactResolver({ ...transfer, type }, ctx);
      expect(resolver.lookup('account.balance')).toBe(9007199254740999n);
      expect(resolver.lookup('txn.hour')).toBe(0);
      expect(resolver.lookup('txn.amount_pct_of_monthly_avg')).toBe(
        900719925474099300n,
      );
      expect(resolver.lookup('txn.geo_is_home')).toBe(
        type === 'MFS_CASHOUT' ? true : null,
      );
      expect(resolver.lookup('counterparty.is_new')).toBeNull();
      expect(resolver.lookup('counterparty.first_seen_days')).toBeNull();
      expect(resolver.lookup('counterparty.confirmed_fraud')).toBeNull();
      expect(
        resolver.lookup('counterparty.mins_since_beneficiary_add'),
      ).toBeNull();
    }
  });

  it('handles a new payee with no verdict or earlier beneficiary add', () => {
    const event = {
      ...transfer,
      raw: {
        ...transfer.raw,
        counterparty: { account_id: 'X-2', first_seen: null },
      },
    };
    const resolver = new FactResolver(event, ctx);
    expect(resolver.lookup('counterparty.is_new')).toBe(true);
    expect(resolver.lookup('counterparty.first_seen_days')).toBeNull();
    expect(resolver.lookup('counterparty.confirmed_fraud')).toBe(false);
    expect(
      resolver.lookup('counterparty.mins_since_beneficiary_add'),
    ).toBeNull();
  });

  it('reads approved event fields and reports only known reportable keywords in input order', () => {
    const resolver = new FactResolver(transfer, ctx);
    expect(resolver.lookup('event.amount')).toBe(9007199254740993n);
    expect(resolver.lookup('event.type')).toBe('TRANSFER');
    expect(resolver.lookup('event.customer.id')).toBe('C-1');
    expect(resolver.lookup('event.ts')).toBeNull();
    expect(resolver.lookup('f.failed_logins_50m')).toBeNull();
    expect(resolver.lookup('event.customer.toString')).toBeNull();
    const reported = resolver.factsObject([
      'txn.hour',
      'event.amount',
      'unknown.risk',
      'f.card_cnt_5m',
      'f.out_count_10m',
    ]);
    expect(Object.entries(reported)).toEqual([
      ['txn.hour', 0],
      ['f.card_cnt_5m', null],
      ['f.out_count_10m', 0],
    ]);
  });
});
