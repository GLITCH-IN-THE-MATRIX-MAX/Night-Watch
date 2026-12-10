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
});
