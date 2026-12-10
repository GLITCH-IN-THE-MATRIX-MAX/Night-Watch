import { describe, expect, it } from 'vitest';

import { ApiError } from '../domain/errors.js';
import { parseLossless } from '../domain/json.js';
import { validateAccounts, validateEvent } from './validator.js';

function customer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'C-113',
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 1460,
    last_active_days: 1,
    avg_monthly_out: 30000,
    home_geo: 'Rajshahi',
    ...overrides,
  };
}

function transfer(overrides: Record<string, unknown> = {}) {
  return {
    session_id: 'S-014',
    seq: 6,
    type: 'TRANSFER',
    ts: '2026-12-10T23:20:00+06:00',
    received_at: '2026-12-10T23:20:03+06:00',
    customer: customer(),
    account_id: 'A-113',
    amount: 15000,
    rail: 'NPSB',
    device_id: 'D-ff02',
    geo: 'Dhaka',
    counterparty: {
      account_id: 'X-771',
      bank: 'Eastern Bank',
      name: 'Rakib Traders',
      first_seen: null,
    },
    memo: 'invest bonus',
    ...overrides,
  };
}

function login(overrides: Record<string, unknown> = {}) {
  return {
    session_id: 'S-014',
    seq: 2,
    type: 'LOGIN',
    ts: '2026-12-10T22:40:00+06:00',
    received_at: '2026-12-10T22:40:02+06:00',
    customer: customer(),
    device_id: 'D-ff02',
    geo: 'Dhaka',
    success: false,
    ...overrides,
  };
}

function expectCode(body: unknown, code: string, status: number) {
  try {
    validateEvent(body);
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    const api = error as ApiError;
    expect(api.code).toBe(code);
    expect(api.status).toBe(status);
    return;
  }
  throw new Error(`expected ${code}, but validation passed`);
}

describe('happy path', () => {
  it('accepts a full transfer', () => {
    const event = validateEvent(transfer());
    expect(event.type).toBe('TRANSFER');
    expect(event.seq).toBe(6);
    expect(event.sessionId).toBe('S-014');
    // 2026-12-10T23:20:00+06:00 == 17:20:00Z
    expect(event.ts).toBe(Date.UTC(2026, 11, 10, 17, 20, 0) / 1000);
  });

  it('accepts every non-money event shape', () => {
    expect(validateEvent(login()).type).toBe('LOGIN');
    expect(
      validateEvent({
        session_id: 'S',
        seq: 3,
        type: 'SIM_SWAP',
        ts: '2026-12-10T23:05:00+06:00',
        received_at: '2026-12-10T23:05:04+06:00',
        customer: customer(),
      }).type,
    ).toBe('SIM_SWAP');
    expect(
      validateEvent({
        session_id: 'S',
        seq: 9,
        type: 'SESSION_END',
        ts: '2026-12-10T23:30:00+06:00',
        received_at: '2026-12-10T23:30:00+06:00',
      }).type,
    ).toBe('SESSION_END');
  });

  it('ignores unknown extra fields instead of rejecting them', () => {
    const event = validateEvent(transfer({ mystery: 'field', nested: { a: 1 } }));
    expect(event.raw.mystery).toBe('field');
  });

  it('accepts memo absent and memo null', () => {
    const withoutMemo = transfer();
    delete (withoutMemo as Record<string, unknown>).memo;
    expect(validateEvent(withoutMemo).type).toBe('TRANSFER');
    expect(validateEvent(transfer({ memo: null })).type).toBe('TRANSFER');
  });

  it('accepts avg_monthly_out of 0', () => {
    expect(validateEvent(transfer({ customer: customer({ avg_monthly_out: 0 }) })).type).toBe(
      'TRANSFER',
    );
  });
});

describe('MALFORMED_JSON', () => {
  it('rejects a body that is not an object', () => {
    expectCode([1, 2, 3], 'MALFORMED_JSON', 400);
    expectCode('a string', 'MALFORMED_JSON', 400);
    expectCode(42, 'MALFORMED_JSON', 400);
    expectCode(parseLossless('1.5'), 'MALFORMED_JSON', 400);
    expectCode(null, 'MALFORMED_JSON', 400);
  });
});

describe('MISSING_FIELD', () => {
  it('rejects a missing envelope field', () => {
    for (const key of ['session_id', 'seq', 'type', 'ts', 'received_at']) {
      const body = transfer();
      delete (body as Record<string, unknown>)[key];
      expectCode(body, 'MISSING_FIELD', 400);
    }
  });

  it('treats an explicit null as missing', () => {
    expectCode(transfer({ account_id: null }), 'MISSING_FIELD', 400);
    expectCode(transfer({ amount: null }), 'MISSING_FIELD', 400);
    expectCode(login({ success: null }), 'MISSING_FIELD', 400);
  });

  it('rejects a missing type-specific field', () => {
    const body = transfer();
    delete (body as Record<string, unknown>).rail;
    expectCode(body, 'MISSING_FIELD', 400);
  });

  it('rejects a missing field inside a nested block', () => {
    const cust = customer();
    delete (cust as Record<string, unknown>).home_geo;
    expectCode(transfer({ customer: cust }), 'MISSING_FIELD', 400);
  });

  it('requires the first_seen key even though null is a legal value', () => {
    expectCode(
      transfer({ counterparty: { account_id: 'X', bank: 'B', name: 'N' } }),
      'MISSING_FIELD',
      400,
    );
    expect(
      validateEvent(
        transfer({ counterparty: { account_id: 'X', bank: 'B', name: 'N', first_seen: null } }),
      ).type,
    ).toBe('TRANSFER');
  });
});

describe('INVALID_FIELD', () => {
  it('rejects a non-positive amount', () => {
    expectCode(transfer({ amount: 0 }), 'INVALID_FIELD', 400);
    expectCode(transfer({ amount: -5 }), 'INVALID_FIELD', 400);
  });

  it('rejects a float amount, which JSON.parse would have hidden', () => {
    const raw = JSON.stringify(transfer()).replace('"amount":15000', '"amount":100.0');
    expectCode(parseLossless(raw), 'INVALID_FIELD', 400);
    // 1.5 is just as invalid.
    const fractional = JSON.stringify(transfer()).replace('"amount":15000', '"amount":1.5');
    expectCode(parseLossless(fractional), 'INVALID_FIELD', 400);
  });

  it('rejects parsed decimals in object and ruleset fields', () => {
    const decimal = parseLossless('1.5');
    expectCode(login({ customer: decimal }), 'INVALID_FIELD', 400);
    expectCode(login({ type: 'RULES_UPDATE', rules: decimal }), 'INVALID_FIELD', 400);
  });

  it('rejects a boolean used as a number', () => {
    expectCode(transfer({ amount: true }), 'INVALID_FIELD', 400);
    expectCode(transfer({ customer: customer({ account_age_days: false }) }), 'INVALID_FIELD', 400);
  });

  it('rejects a numeric string where an integer is required', () => {
    expectCode(transfer({ amount: '100' }), 'INVALID_FIELD', 400);
  });

  it('rejects a non-integer seq and a seq below 1', () => {
    expectCode(transfer({ seq: 0 }), 'INVALID_FIELD', 400);
    expectCode(transfer({ seq: -1 }), 'INVALID_FIELD', 400);
    expectCode(transfer({ seq: true }), 'INVALID_FIELD', 400);
    expectCode(transfer({ seq: '6' }), 'INVALID_FIELD', 400);
  });

  it('rejects unknown enum values', () => {
    expectCode(transfer({ rail: 'SWIFT' }), 'INVALID_FIELD', 400);
    expectCode(transfer({ customer: customer({ segment: 'VIP' }) }), 'INVALID_FIELD', 400);
    expectCode(transfer({ customer: customer({ age_band: '70+' }) }), 'INVALID_FIELD', 400);
  });

  it('rejects malformed timestamps', () => {
    expectCode(transfer({ ts: '2026-12-10 23:20:00+06:00' }), 'INVALID_FIELD', 400);
    expectCode(transfer({ ts: '2026-12-10T23:20:00Z' }), 'INVALID_FIELD', 400);
    expectCode(transfer({ ts: '2026-12-10T23:20:00+05:30' }), 'INVALID_FIELD', 400);
    expectCode(transfer({ ts: '2026-13-10T23:20:00+06:00' }), 'INVALID_FIELD', 400);
    // A date the regex accepts but the calendar does not.
    expectCode(transfer({ ts: '2026-02-30T23:20:00+06:00' }), 'INVALID_FIELD', 400);
    expectCode(transfer({ received_at: 'not a time' }), 'INVALID_FIELD', 400);
  });

  it('rejects a malformed first_seen date', () => {
    expectCode(
      transfer({
        counterparty: { account_id: 'X', bank: 'B', name: 'N', first_seen: '10-12-2026' },
      }),
      'INVALID_FIELD',
      400,
    );
  });

  it('rejects negative customer counters', () => {
    expectCode(transfer({ customer: customer({ account_age_days: -1 }) }), 'INVALID_FIELD', 400);
    expectCode(transfer({ customer: customer({ last_active_days: -1 }) }), 'INVALID_FIELD', 400);
    expectCode(transfer({ customer: customer({ avg_monthly_out: -1 }) }), 'INVALID_FIELD', 400);
  });

  it('rejects a non-boolean success and a ref_seq below 1', () => {
    expectCode(login({ success: 'false' }), 'INVALID_FIELD', 400);
    expectCode(
      {
        session_id: 'S',
        seq: 4,
        type: 'ANALYST_VERDICT',
        ts: '2026-12-10T23:25:00+06:00',
        received_at: '2026-12-10T23:25:00+06:00',
        ref_seq: 0,
        verdict: 'FRAUD',
      },
      'INVALID_FIELD',
      400,
    );
  });
});

describe('UNKNOWN_TYPE', () => {
  it('rejects a type outside the fifteen', () => {
    expectCode(transfer({ type: 'WITHDRAWAL' }), 'UNKNOWN_TYPE', 400);
    expectCode(transfer({ type: 'transfer' }), 'UNKNOWN_TYPE', 400);
  });

  it('prefers INVALID_FIELD when type is not even a string', () => {
    expectCode(transfer({ type: 7 }), 'INVALID_FIELD', 400);
  });
});

describe('UNKNOWN_ACCOUNT', () => {
  const known = new Set(['A-113', 'A-999']);

  it('passes a money event on a configured account', () => {
    expect(() => validateAccounts(validateEvent(transfer()), known)).not.toThrow();
  });

  it('rejects a money event on an unconfigured account', () => {
    const event = validateEvent(transfer({ account_id: 'A-404' }));
    expect(() => validateAccounts(event, known)).toThrowError(ApiError);
  });

  it('rejects an INTERNAL transfer whose receiver is not configured', () => {
    const event = validateEvent(
      transfer({
        rail: 'INTERNAL',
        counterparty: { account_id: 'X-771', bank: 'B', name: 'N', first_seen: null },
      }),
    );
    try {
      validateAccounts(event, known);
      throw new Error('expected UNKNOWN_ACCOUNT');
    } catch (error) {
      expect((error as ApiError).code).toBe('UNKNOWN_ACCOUNT');
    }
  });

  it('accepts an INTERNAL transfer whose receiver is configured', () => {
    const event = validateEvent(
      transfer({
        rail: 'INTERNAL',
        counterparty: { account_id: 'A-999', bank: 'B', name: 'N', first_seen: null },
      }),
    );
    expect(() => validateAccounts(event, known)).not.toThrow();
  });

  it('ignores the receiver check on non-INTERNAL rails', () => {
    const event = validateEvent(transfer({ rail: 'RTGS' }));
    expect(() => validateAccounts(event, known)).not.toThrow();
  });

  it('never applies to non-money events', () => {
    expect(() => validateAccounts(validateEvent(login()), known)).not.toThrow();
  });
});

describe('big integers survive validation', () => {
  it('accepts an amount beyond 2^53 without rounding', () => {
    const raw = `{"session_id":"S","seq":2,"type":"SALARY_CREDIT",
      "ts":"2026-12-10T23:20:00+06:00","received_at":"2026-12-10T23:20:00+06:00",
      "customer":{"id":"C","segment":"SALARIED","age_band":"26-35","account_age_days":1,
      "last_active_days":1,"avg_monthly_out":0,"home_geo":"Dhaka"},
      "account_id":"A-113","amount":9007199254740993,"source":"ACME"}`;
    const event = validateEvent(parseLossless(raw));
    expect(event.raw.amount).toBe(9007199254740993n);
  });
});
