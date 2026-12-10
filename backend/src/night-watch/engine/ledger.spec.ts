import { describe, expect, it } from 'vitest';

import type { NwEvent } from '../domain/models.js';
import { parseTs } from '../domain/time.js';
import { Ledger, accountsFromConfig } from './ledger.js';

const ACCOUNTS = [
  { accountId: 'A-113', customerId: 'C-113', balance: 80_000n },
  { accountId: 'A-999', customerId: 'C-999', balance: 1_000n },
];

function ledger(capacity = 5): Ledger {
  return new Ledger(ACCOUNTS, capacity);
}

function transferEvent(overrides: Record<string, unknown> = {}, seq = 6): NwEvent {
  const raw: Record<string, unknown> = {
    session_id: 'S',
    seq,
    type: 'TRANSFER',
    account_id: 'A-113',
    amount: 15_000,
    rail: 'NPSB',
    counterparty: { account_id: 'X-771', bank: 'B', name: 'N', first_seen: null },
    ...overrides,
  };
  return {
    raw,
    sessionId: 'S',
    seq,
    type: 'TRANSFER',
    ts: parseTs('2026-12-10T23:20:00+06:00'),
  };
}

describe('balances', () => {
  it('starts at the opening balance from config', () => {
    const l = ledger();
    expect(l.available('A-113')).toBe(80_000n);
    expect(l.available('A-999')).toBe(1_000n);
  });

  it('credits and debits exactly', () => {
    const l = ledger();
    l.credit('A-113', 5_000n);
    l.debit('A-113', 20_000n);
    expect(l.available('A-113')).toBe(65_000n);
  });

  it('stays exact above 2^53', () => {
    const l = new Ledger([{ accountId: 'A', customerId: 'C', balance: 9_007_199_254_740_993n }], 5);
    l.debit('A', 1n);
    expect(l.available('A')).toBe(9_007_199_254_740_992n);
    l.credit('A', 2n);
    expect(l.available('A')).toBe(9_007_199_254_740_994n);
  });

  it('reads accounts out of a config block, widening to bigint', () => {
    const parsed = accountsFromConfig({
      accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 42 }],
    });
    expect(parsed).toEqual([{ accountId: 'A-1', customerId: 'C-1', balance: 42n }]);
  });
});

describe('freezes', () => {
  it('is off until set, then permanent', () => {
    const l = ledger();
    expect(l.isFrozen('A-113')).toBe(false);
    l.freeze('A-113');
    expect(l.isFrozen('A-113')).toBe(true);
  });

  it('does not stop money coming in', () => {
    const l = ledger();
    l.freeze('A-113');
    l.creditIncoming('A-113', 7_000n);
    expect(l.available('A-113')).toBe(87_000n);
  });
});

describe('hold capacity', () => {
  it('counts per Dhaka clock hour and never gives capacity back', () => {
    const l = ledger(2);
    const at2320 = parseTs('2026-12-10T23:20:00+06:00');
    expect(l.capacityExhaustedAt(at2320)).toBe(false);
    l.consumeCapacityAt(at2320);
    l.consumeCapacityAt(at2320);
    expect(l.capacityExhaustedAt(at2320)).toBe(true);
  });

  it('separates 23:59:59 from 00:00:00 the next day', () => {
    const l = ledger(1);
    const lateNight = parseTs('2026-12-10T23:59:59+06:00');
    const afterMidnight = parseTs('2026-12-11T00:00:00+06:00');
    l.consumeCapacityAt(lateNight);
    expect(l.capacityExhaustedAt(lateNight)).toBe(true);
    // A new hour, and a new day: the bucket must not collide.
    expect(l.capacityExhaustedAt(afterMidnight)).toBe(false);
  });

  it('treats a zero capacity as exhausted from the start', () => {
    const l = ledger(0);
    expect(l.capacityExhaustedAt(parseTs('2026-12-10T23:20:00+06:00'))).toBe(true);
  });
});

describe('holds and analyst verdicts', () => {
  const reserveParams = {
    seq: 6,
    accountId: 'A-113',
    amount: 15_000n,
    eventType: 'TRANSFER' as const,
    rail: 'NPSB',
    counterpartyAccountId: 'X-771',
  };

  it('reserves funds at hold time', () => {
    const l = ledger();
    l.reserve(reserveParams);
    expect(l.available('A-113')).toBe(65_000n);
    expect(l.getHold(6)?.open).toBe(true);
  });

  it('FRAUD releases the reservation back to the sender', () => {
    const l = ledger();
    l.reserve(reserveParams);
    l.applyVerdict(transferEvent(), 'FRAUD');
    expect(l.available('A-113')).toBe(80_000n);
    expect(l.getHold(6)?.open).toBe(false);
  });

  it('LEGIT captures the reservation and leaves the sender debited', () => {
    const l = ledger();
    l.reserve(reserveParams);
    l.applyVerdict(transferEvent(), 'LEGIT');
    expect(l.available('A-113')).toBe(65_000n);
    expect(l.getHold(6)?.open).toBe(false);
  });

  it('LEGIT on a held INTERNAL transfer finally credits the receiver', () => {
    const l = ledger();
    const internal = transferEvent({
      rail: 'INTERNAL',
      counterparty: { account_id: 'A-999', bank: 'B', name: 'N', first_seen: null },
    });
    l.reserve({ ...reserveParams, rail: 'INTERNAL', counterpartyAccountId: 'A-999' });
    expect(l.available('A-999')).toBe(1_000n); // not credited while held
    l.applyVerdict(internal, 'LEGIT');
    expect(l.available('A-999')).toBe(16_000n);
    expect(l.available('A-113')).toBe(65_000n);
  });

  it('FRAUD on a held INTERNAL transfer never credits the receiver', () => {
    const l = ledger();
    const internal = transferEvent({
      rail: 'INTERNAL',
      counterparty: { account_id: 'A-999', bank: 'B', name: 'N', first_seen: null },
    });
    l.reserve({ ...reserveParams, rail: 'INTERNAL', counterpartyAccountId: 'A-999' });
    l.applyVerdict(internal, 'FRAUD');
    expect(l.available('A-999')).toBe(1_000n);
    expect(l.available('A-113')).toBe(80_000n);
  });

  it('a repeated verdict changes nothing more', () => {
    const l = ledger();
    l.reserve(reserveParams);
    l.applyVerdict(transferEvent(), 'FRAUD');
    l.applyVerdict(transferEvent(), 'FRAUD');
    l.applyVerdict(transferEvent(), 'LEGIT');
    expect(l.available('A-113')).toBe(80_000n);
  });

  it('a verdict on an event that was never processed has no money effect', () => {
    const l = ledger();
    l.applyVerdict(undefined, 'FRAUD');
    expect(l.available('A-113')).toBe(80_000n);
  });

  it('a verdict on an event that was not held has no money effect', () => {
    const l = ledger();
    l.applyVerdict(transferEvent(), 'FRAUD');
    expect(l.available('A-113')).toBe(80_000n);
  });
});

describe('confirmed-fraud payees', () => {
  it('FRAUD on a processed transfer marks its payee whatever the decision was', () => {
    const l = ledger();
    expect(l.confirmedFraudPayees().has('X-771')).toBe(false);
    // No hold was ever taken: the transfer was approved or declined, not held.
    l.applyVerdict(transferEvent(), 'FRAUD');
    expect(l.confirmedFraudPayees().has('X-771')).toBe(true);
  });

  it('LEGIT never marks a payee', () => {
    const l = ledger();
    l.applyVerdict(transferEvent(), 'LEGIT');
    expect(l.confirmedFraudPayees().size).toBe(0);
  });

  it('a FRAUD verdict on a non-transfer marks nobody', () => {
    const l = ledger();
    const cashout: NwEvent = {
      raw: { account_id: 'A-113', amount: 500 },
      sessionId: 'S',
      seq: 4,
      type: 'MFS_CASHOUT',
      ts: parseTs('2026-12-10T23:00:00+06:00'),
    };
    l.applyVerdict(cashout, 'FRAUD');
    expect(l.confirmedFraudPayees().size).toBe(0);
  });
});

describe('approving money out', () => {
  it('debits the sender', () => {
    const l = ledger();
    l.applyApproval(transferEvent(), 15_000n);
    expect(l.available('A-113')).toBe(65_000n);
  });

  it('credits an INTERNAL receiver immediately', () => {
    const l = ledger();
    const internal = transferEvent({
      rail: 'INTERNAL',
      counterparty: { account_id: 'A-999', bank: 'B', name: 'N', first_seen: null },
    });
    l.applyApproval(internal, 15_000n);
    expect(l.available('A-113')).toBe(65_000n);
    expect(l.available('A-999')).toBe(16_000n);
  });

  it('credits an INTERNAL receiver even when that receiver is frozen', () => {
    const l = ledger();
    l.freeze('A-999');
    const internal = transferEvent({
      rail: 'INTERNAL',
      counterparty: { account_id: 'A-999', bank: 'B', name: 'N', first_seen: null },
    });
    l.applyApproval(internal, 15_000n);
    expect(l.available('A-999')).toBe(16_000n);
  });

  it('does not credit anyone on a non-INTERNAL rail', () => {
    const l = ledger();
    l.applyApproval(transferEvent({ rail: 'RTGS' }), 15_000n);
    expect(l.available('A-999')).toBe(1_000n);
  });
});
