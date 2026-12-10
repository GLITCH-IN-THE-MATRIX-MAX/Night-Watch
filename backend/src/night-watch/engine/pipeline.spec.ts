import { describe, expect, it } from 'vitest';

import type { FactContext, RuleEvaluation, RulesEngine } from '../contracts.js';
import { StubRulesEngine } from '../contracts.js';
import type { CompiledRuleset, DecisionBody, NwEvent } from '../domain/models.js';
import { parseTs } from '../domain/time.js';
import { Ledger } from './ledger.js';
import { runMoneyPipeline } from './pipeline.js';

const TS = parseTs('2026-12-10T23:20:00+06:00');

function ruleset(overrides: Partial<CompiledRuleset> = {}): CompiledRuleset {
  return {
    version: 'R-1',
    defaultDecision: 'APPROVE',
    defaultReason: 'NONE',
    rules: [],
    ordered: [],
    reportedFacts: [],
    referencedFacts: new Set<string>(),
    ...overrides,
  };
}

/** A rules engine that returns whatever the test dictates. */
class ScriptedRules implements RulesEngine {
  constructor(private readonly result: RuleEvaluation) {}
  async compileRuleset(): Promise<CompiledRuleset> {
    return ruleset();
  }
  emptyRuleset(): CompiledRuleset {
    return ruleset();
  }
  evaluate(_rs: CompiledRuleset, _event: NwEvent, _ctx: FactContext): RuleEvaluation {
    return this.result;
  }
}

function evaluation(overrides: Partial<RuleEvaluation> = {}): RuleEvaluation {
  return {
    decision: 'APPROVE',
    reasonCodes: ['NONE'],
    matchedRules: [],
    freeze: false,
    facts: {},
    ...overrides,
  };
}

function ledger(capacity = 5, balance = 80_000n): Ledger {
  return new Ledger(
    [
      { accountId: 'A-113', customerId: 'C-113', balance },
      { accountId: 'A-999', customerId: 'C-999', balance: 1_000n },
    ],
    capacity,
  );
}

function money(type: string, overrides: Record<string, unknown> = {}, seq = 6): NwEvent {
  const raw: Record<string, unknown> = {
    session_id: 'S',
    seq,
    type,
    account_id: 'A-113',
    amount: 15_000,
    ...overrides,
  };
  return { raw, sessionId: 'S', seq, type: type as NwEvent['type'], ts: TS };
}

function transfer(overrides: Record<string, unknown> = {}, seq = 6): NwEvent {
  return money(
    'TRANSFER',
    {
      rail: 'NPSB',
      counterparty: { account_id: 'X-771', bank: 'B', name: 'N', first_seen: null },
      ...overrides,
    },
    seq,
  );
}

function run(
  event: NwEvent,
  l: Ledger,
  rules: RulesEngine = new StubRulesEngine(),
  rs: CompiledRuleset = ruleset(),
  history: NwEvent[] = [],
): Readonly<DecisionBody> {
  return runMoneyPipeline(event, { ledger: l, ruleset: rs, rulesEngine: rules, history });
}

describe('step 1 - money coming in', () => {
  it('credits and approves with no facts', () => {
    const l = ledger();
    const body = run(money('SALARY_CREDIT', { amount: 5_000, source: 'ACME' }), l);
    expect(body.decision).toBe('APPROVE');
    expect(body.reason_codes).toEqual(['NONE']);
    expect(body.matched_rules).toEqual([]);
    expect(body.actions).toEqual([]);
    expect(body.balance_after).toBe(85_000);
    expect('facts' in body).toBe(false);
  });

  it('credits even into a frozen account', () => {
    const l = ledger();
    l.freeze('A-113');
    const body = run(money('REMITTANCE_IN', { amount: 5_000, source_country: 'AE' }), l);
    expect(body.decision).toBe('APPROVE');
    expect(l.available('A-113')).toBe(85_000n);
  });

  it('never consults the rules', () => {
    const l = ledger();
    const rules = new ScriptedRules(evaluation({ decision: 'DECLINE' }));
    const body = run(money('SALARY_CREDIT', { amount: 1, source: 'X' }), l, rules);
    expect(body.decision).toBe('APPROVE');
  });
});

describe('step 2 - frozen account', () => {
  it('declines money out before the funds check', () => {
    const l = ledger(5, 0n); // no money either, but ACCOUNT_FROZEN must win
    l.freeze('A-113');
    const body = run(transfer(), l);
    expect(body.decision).toBe('DECLINE');
    expect(body.reason_codes).toEqual(['ACCOUNT_FROZEN']);
    expect(body.matched_rules).toEqual([]);
    expect(body.actions).toEqual([]);
    expect('facts' in body).toBe(false);
  });

  it('moves no money', () => {
    const l = ledger();
    l.freeze('A-113');
    run(transfer(), l);
    expect(l.available('A-113')).toBe(80_000n);
  });
});

describe('step 3 - funds', () => {
  it('declines when available is strictly less than the amount', () => {
    const l = ledger(5, 14_999n);
    const body = run(transfer(), l);
    expect(body.decision).toBe('DECLINE');
    expect(body.reason_codes).toEqual(['INSUFFICIENT_FUNDS']);
    expect(body.balance_after).toBe(14_999);
    expect('facts' in body).toBe(false);
  });

  it('allows an exactly-equal balance through to the rules', () => {
    const l = ledger(5, 15_000n);
    const body = run(transfer(), l);
    expect(body.decision).toBe('APPROVE');
    expect(body.balance_after).toBe(0);
  });
});

describe('step 4 - the rule engine', () => {
  it('uses the ruleset default when nothing matches', () => {
    const l = ledger();
    const body = run(transfer(), l, new StubRulesEngine(), ruleset({ defaultDecision: 'HOLD', defaultReason: 'MULE_ACTIVITY' }));
    expect(body.decision).toBe('HOLD');
    expect(body.reason_codes).toEqual(['MULE_ACTIVITY']);
  });

  it('passes the balance before this event as a fact context', () => {
    const l = ledger();
    let seen: FactContext | undefined;
    const spy: RulesEngine = {
      async compileRuleset() {
        return ruleset();
      },
      emptyRuleset() {
        return ruleset();
      },
      evaluate(_rs, _ev, ctx) {
        seen = ctx;
        return evaluation();
      },
    };
    run(transfer(), l, spy);
    expect(seen?.balanceBefore).toBe(80_000n);
  });

  it('reports the facts the rule engine produced', () => {
    const l = ledger();
    const rules = new ScriptedRules(
      evaluation({ decision: 'HOLD', reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-ATO-03'], facts: { 'f.mins_since_sim_swap': 15 } }),
    );
    const body = run(transfer(), l, rules);
    expect(body.facts).toEqual({ 'f.mins_since_sim_swap': 15 });
    expect(body.matched_rules).toEqual(['R-ATO-03']);
  });
});

describe('step 5 - hold capacity', () => {
  it('reserves and consumes capacity on a hold', () => {
    const l = ledger(5);
    const rules = new ScriptedRules(evaluation({ decision: 'HOLD', reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-1'] }));
    const body = run(transfer(), l, rules);
    expect(body.decision).toBe('HOLD');
    expect(body.balance_after).toBe(65_000);
    expect(l.holdsUsedIn('2026-12-10T23')).toBe(1);
  });

  it('converts a hold to approve when the hour is used up, leaving matched_rules and facts alone', () => {
    const l = ledger(1);
    l.consumeCapacityAt(TS); // the hour's single slot is already gone
    const rules = new ScriptedRules(
      evaluation({
        decision: 'HOLD',
        reasonCodes: ['ACCOUNT_TAKEOVER'],
        matchedRules: ['R-ATO-03'],
        facts: { 'f.failed_logins_45m': 2 },
      }),
    );
    const body = run(transfer(), l, rules);
    expect(body.decision).toBe('APPROVE');
    expect(body.reason_codes).toEqual(['HOLD_CAPACITY_EXCEEDED']);
    expect(body.matched_rules).toEqual(['R-ATO-03']);
    expect(body.facts).toEqual({ 'f.failed_logins_45m': 2 });
    // The money is debited, not reserved.
    expect(body.balance_after).toBe(65_000);
    expect(l.getHold(6)).toBeUndefined();
  });

  it('does not increment the counter when capacity was already exhausted', () => {
    const l = ledger(1);
    l.consumeCapacityAt(TS);
    const rules = new ScriptedRules(evaluation({ decision: 'HOLD' }));
    run(transfer(), l, rules);
    expect(l.holdsUsedIn('2026-12-10T23')).toBe(1);
  });

  it('never consumes capacity for a decision that is not a hold', () => {
    const l = ledger(5);
    run(transfer(), l, new ScriptedRules(evaluation({ decision: 'APPROVE' })));
    expect(l.holdsUsedIn('2026-12-10T23')).toBe(0);
  });
});

describe('step 6 - freeze', () => {
  it('emits exactly one freeze action and freezes the account', () => {
    const l = ledger();
    const rules = new ScriptedRules(
      evaluation({ decision: 'DECLINE', reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-1', 'R-2'], freeze: true }),
    );
    const body = run(transfer(), l, rules);
    expect(body.actions).toEqual([{ type: 'FREEZE', account_id: 'A-113' }]);
    expect(l.isFrozen('A-113')).toBe(true);
  });

  it('does not freeze when the final decision is not a decline', () => {
    const l = ledger();
    const rules = new ScriptedRules(evaluation({ decision: 'HOLD', freeze: true }));
    const body = run(transfer(), l, rules);
    expect(body.actions).toEqual([]);
    expect(l.isFrozen('A-113')).toBe(false);
  });

  it('does not freeze a decline whose rules never asked for it', () => {
    const l = ledger();
    const rules = new ScriptedRules(evaluation({ decision: 'DECLINE', freeze: false }));
    expect(run(transfer(), l, rules).actions).toEqual([]);
    expect(l.isFrozen('A-113')).toBe(false);
  });
});

describe('step 7 - applying the decision', () => {
  it('APPROVE debits the sender', () => {
    const l = ledger();
    const body = run(transfer(), l, new ScriptedRules(evaluation({ decision: 'APPROVE' })));
    expect(l.available('A-113')).toBe(65_000n);
    expect(body.balance_after).toBe(65_000);
  });

  it('an approved INTERNAL transfer credits the receiver immediately', () => {
    const l = ledger();
    const internal = transfer({
      rail: 'INTERNAL',
      counterparty: { account_id: 'A-999', bank: 'B', name: 'N', first_seen: null },
    });
    run(internal, l, new ScriptedRules(evaluation({ decision: 'APPROVE' })));
    expect(l.available('A-999')).toBe(16_000n);
  });

  it('a held INTERNAL transfer does not credit the receiver yet', () => {
    const l = ledger();
    const internal = transfer({
      rail: 'INTERNAL',
      counterparty: { account_id: 'A-999', bank: 'B', name: 'N', first_seen: null },
    });
    run(internal, l, new ScriptedRules(evaluation({ decision: 'HOLD' })));
    expect(l.available('A-999')).toBe(1_000n);
    expect(l.getHold(6)?.open).toBe(true);
  });

  it('DECLINE changes no balance', () => {
    const l = ledger();
    const body = run(transfer(), l, new ScriptedRules(evaluation({ decision: 'DECLINE' })));
    expect(l.available('A-113')).toBe(80_000n);
    expect(body.balance_after).toBe(80_000);
  });

  it('keeps balances exact above 2^53', () => {
    // Chosen so the balance is still past MAX_SAFE_INTEGER after the debit, which is the
    // only case where the bigint path actually matters.
    const opening = 10_000_000_000_000_000_001n;
    const l = new Ledger([{ accountId: 'A-113', customerId: 'C', balance: opening }], 5);
    const body = run(transfer({}, 6), l, new ScriptedRules(evaluation({ decision: 'APPROVE' })));
    expect(body.balance_after).toBe(opening - 15_000n);
    expect(typeof body.balance_after).toBe('bigint');
  });

  it('narrows a small balance back to a plain number so it serialises as an int', () => {
    const body = run(transfer(), ledger(), new ScriptedRules(evaluation({ decision: 'APPROVE' })));
    expect(typeof body.balance_after).toBe('number');
    expect(body.balance_after).toBe(65_000);
  });
});

describe('response immutability', () => {
  it('freezes the body so a stored answer can never be mutated', () => {
    const body = run(transfer(), ledger());
    expect(Object.isFrozen(body)).toBe(true);
  });
});
