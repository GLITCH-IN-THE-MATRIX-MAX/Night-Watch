/* oxlint-disable unicorn/no-thenable -- Official AST fixtures contain a then outcome. */

import { readFileSync } from 'node:fs';
import type { EventType, NwEvent, RuleSemantics } from '../domain/models.js';
import { parseTs } from '../domain/time.js';
import { RulesEngineImpl } from './rules-engine.js';

interface Delivery {
  event: Record<string, unknown> & {
    session_id: string;
    type: EventType;
    seq: number;
    ts: string;
    config?: { rules: unknown };
    rules?: unknown;
  };
  body: { facts?: Record<string, unknown> };
}

const enabled = process.env.NIGHT_WATCH_LIVE === '1';

// Opt in with NIGHT_WATCH_LIVE=1 and a provider key in the process environment.
describe.skipIf(!enabled)('live Night 0 compilation', () => {
  it('matches the official ASTs for both rulesets and evaluates the transfer', async () => {
    const { deliveries } = JSON.parse(
      readFileSync(
        new URL(
          '../../../../fixtures/Night_Watch_Night_0.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { deliveries: Delivery[] };
    const [start, , , , update, transfer] = deliveries;

    const decline: RuleSemantics = {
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
    const hold: RuleSemantics = {
      when: {
        all: [
          { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
          { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
        ],
      },
      then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
      stop: false,
    };

    const engine = new RulesEngineImpl();
    const initial = await engine.compileRuleset(
      start.event.config?.rules,
      7500,
    );
    const replacement = await engine.compileRuleset(update.event.rules, 7500);
    const semantics = ({ when, then, stop }: RuleSemantics) => ({
      when,
      then,
      stop,
    });
    expect(initial.ordered.map(semantics)).toEqual([decline]);
    expect(replacement.ordered.map(semantics)).toEqual([decline, hold]);
    expect(semantics(initial.ordered[0])).toEqual(
      semantics(replacement.ordered[0]),
    );

    const toEvent = ({ event }: Delivery): NwEvent => ({
      raw: event,
      sessionId: event.session_id,
      type: event.type,
      seq: event.seq,
      ts: parseTs(event.ts),
    });
    expect(
      engine.evaluate(replacement, toEvent(transfer), {
        balanceBefore: 80000n,
        fraudPayees: new Set(),
        history: deliveries.slice(0, 5).map(toEvent),
      }),
    ).toEqual({
      decision: 'HOLD',
      reasonCodes: ['ACCOUNT_TAKEOVER'],
      matchedRules: ['R-ATO-03'],
      freeze: false,
      facts: transfer.body.facts,
    });
  }, 20000);
});
