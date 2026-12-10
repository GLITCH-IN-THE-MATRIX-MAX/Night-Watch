/**
 * Live LLM compiler verification against the official Night 0 rule texts.
 *
 * Skipped during offline `npm test`. Run explicitly with:
 *   RUN_LIVE_COMPILER=1 npx vitest run src/night-watch/rules/compiler.live.spec.ts
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { RulesEngineImpl } from './rules-engine.js';

const RUN_LIVE = process.env.RUN_LIVE_COMPILER === '1';

const OFFICIAL_R_ATO_02 = {
  when: {
    all: [
      { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
      { fact: 'counterparty.is_new', op: 'eq', value: true },
      {
        any: [
          { fact: 'event.amount', op: 'gte', value: 50000 },
          { fact: 'f.out_count_10m', op: 'gte', value: 1 },
        ],
      },
    ],
  },
  then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
  stop: true,
};

const OFFICIAL_R_ATO_03 = {
  when: {
    all: [
      { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
      { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
    ],
  },
  then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
  stop: false,
};

describe.skipIf(!RUN_LIVE)('Live Night 0 rule compilation', () => {
  it('compiles Night 0 R-1 and R-2 to the exact official ASTs', async () => {
    const fixture = JSON.parse(
      readFileSync(join(process.cwd(), '..', 'fixtures', 'Night_Watch_Night_0.json'), 'utf8'),
    ) as { deliveries: Array<{ event: Record<string, unknown> }> };

    const r1Raw = (fixture.deliveries[0].event.config as Record<string, unknown>).rules;
    const r2Raw = fixture.deliveries.find((d) => d.event.type === 'RULES_UPDATE')!.event.rules;

    const engine = new RulesEngineImpl();

    const r1 = await engine.compileRuleset(r1Raw, 7000);
    expect(r1.ordered).toHaveLength(1);
    expect({
      when: r1.ordered[0].when,
      then: r1.ordered[0].then,
      stop: r1.ordered[0].stop,
    }).toEqual(OFFICIAL_R_ATO_02);

    const r2 = await engine.compileRuleset(r2Raw, 7000);
    expect(r2.ordered).toHaveLength(2);
    expect({
      when: r2.ordered[0].when,
      then: r2.ordered[0].then,
      stop: r2.ordered[0].stop,
    }).toEqual(OFFICIAL_R_ATO_02);
    expect({
      when: r2.ordered[1].when,
      then: r2.ordered[1].then,
      stop: r2.ordered[1].stop,
    }).toEqual(OFFICIAL_R_ATO_03);

    // R-1 and R-2 wordings of R-ATO-02 must produce the exact same AST
    expect(r1.ordered[0].when).toEqual(r2.ordered[0].when);
  }, 15_000);

  it('compiles paraphrased rules across all 5 fraud families plus an undefined 50m decoy', async () => {
    const engine = new RulesEngineImpl();
    const compiled = await engine.compileRuleset(
      {
        version: 'R-HIDDEN-FAMILIES',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-MULE-1',
            priority: 10,
            enabled: true,
            text: 'If 3 or more different sending accounts sent transfers to this payee in the 30 minutes before this event including this one, hold it for the analysts as mule activity, and keep checking the rest.',
          },
          {
            id: 'R-SCAM-1',
            priority: 20,
            enabled: true,
            text: 'If the customer is an elderly customer, and the memo contains any of these, ignoring case: "জরুরী", "prize", hold it as a social engineering scam, and keep checking the rest.',
          },
          {
            id: 'R-CARD-1',
            priority: 30,
            enabled: true,
            text: 'If the card had 3 or more small card payments of 100 Taka or less in the 10 minutes before this one, and the entry mode is online, decline it as card testing, freeze the account, and don\'t check any further rules.',
          },
          {
            id: 'R-DORM-1',
            priority: 40,
            enabled: true,
            text: 'If the customer was last active 90 days ago or more, and their latest password reset method is "CALL_CENTER", hold it as a dormant reactivation, and keep checking the rest.',
          },
          {
            id: 'R-DECOY-1',
            priority: 50,
            enabled: true,
            text: 'If the customer had 3 or more failed logins in the 50 minutes before this event, decline it as an account takeover, and keep checking the rest.',
          },
        ],
      },
      7500,
    );

    expect(compiled.ordered).toHaveLength(5);
    const byId = new Map(compiled.ordered.map((r) => [r.id, r]));

    expect(byId.get('R-MULE-1')!.when).toEqual({
      fact: 'f.cp_senders_30m',
      op: 'gte',
      value: 3,
    });
    expect(byId.get('R-SCAM-1')!.when).toEqual({
      all: [
        { fact: 'event.customer.segment', op: 'eq', value: 'ELDERLY' },
        { fact: 'event.memo', op: 'contains_any', value: ['জরুরী', 'prize'] },
      ],
    });
    expect(byId.get('R-CARD-1')!.when).toEqual({
      all: [
        { fact: 'f.small_card_10m', op: 'gte', value: 3 },
        { fact: 'event.entry_mode', op: 'eq', value: 'ONLINE' },
      ],
    });
    expect(byId.get('R-CARD-1')!.then).toEqual({
      decision: 'DECLINE',
      reason: 'CARD_TESTING',
      freeze: true,
    });
    expect(byId.get('R-CARD-1')!.stop).toBe(true);
    expect(byId.get('R-DORM-1')!.when).toEqual({
      all: [
        { fact: 'event.customer.last_active_days', op: 'gte', value: 90 },
        { fact: 'f.last_reset_method', op: 'eq', value: 'CALL_CENTER' },
      ],
    });
    // 50-minute failed-login window is NOT in the keyword table -> MUST NOT be approximated!
    const decoyLeaf = byId.get('R-DECOY-1')!.when as { fact?: string };
    expect(decoyLeaf.fact?.startsWith('UNDEFINED:')).toBe(true);
    // Decoy must NEVER appear in reportedFacts
    expect(compiled.reportedFacts.some((k) => k.startsWith('UNDEFINED:'))).toBe(false);
  }, 15_000);
});
