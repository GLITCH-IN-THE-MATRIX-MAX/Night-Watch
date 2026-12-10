/* oxlint-disable unicorn/no-thenable -- Fixtures exercise the rule schema's then outcome. */

import type { FactContext } from '../contracts.js';
import { serialiseBody } from '../domain/json.js';
import type { NwEvent, RuleSemantics } from '../domain/models.js';
import type { RuleTextProvider } from './llm.js';
import { RulesEngineImpl } from './rules-engine.js';

const transfer: NwEvent = Object.freeze({
  sessionId: 'S-1',
  seq: 2,
  type: 'TRANSFER',
  ts: 3_000_000,
  raw: Object.freeze({
    account_id: 'A-1',
    amount: 10,
    counterparty: { first_seen: null },
  }),
});
const ctx: FactContext = Object.freeze({
  balanceBefore: 20n,
  fraudPayees: new Set<string>(),
  history: Object.freeze([]),
});

const allow: RuleSemantics = {
  when: { all: [] },
  then: { decision: 'APPROVE', reason: 'NONE', freeze: false },
  stop: false,
};

async function compile(
  entries: {
    id: string;
    priority: number | bigint;
    semantics: RuleSemantics;
    enabled?: boolean;
  }[],
) {
  const payloads = new Map(
    entries.map(({ id, semantics }) => [id, serialiseBody(semantics)]),
  );
  const generate = vi
    .fn<RuleTextProvider['generate']>()
    .mockImplementation(async (_system, text) => payloads.get(text)!);
  const engine = new RulesEngineImpl([{ name: 'stub', generate }]);
  const compiled = await engine.compileRuleset(
    {
      version: 'r',
      default: { decision: 'HOLD', reason: 'CARD_TESTING' },
      rules: entries.map(({ id, priority, enabled = true }) => ({
        id,
        priority,
        enabled,
        text: id,
      })),
    },
    1000,
  );
  return {
    compiled,
    outcome: engine.evaluate(compiled, transfer, ctx),
    generate,
  };
}

describe('RulesEngineImpl', () => {
  it('sorts exact priorities then IDs by Unicode code point', async () => {
    const high = 9007199254740993n;
    const ids = ['\u{10000}', '\ue000', 'a', 'A'];
    const { outcome } = await compile([
      ...ids.map((id) => ({ id, priority: high, semantics: allow })),
      { id: 'lowest', priority: high - 1n, semantics: allow },
    ]);
    expect(outcome.matchedRules).toEqual([
      'lowest',
      'A',
      'a',
      '\ue000',
      '\u{10000}',
    ]);
    expect(outcome.reasonCodes).toEqual(['NONE']);
  });

  it('stops on a matching stop rule while still reporting all enabled rule facts', async () => {
    const { outcome, generate } = await compile([
      {
        id: 'never-checked',
        priority: 90,
        semantics: {
          ...allow,
          when: {
            all: [
              { fact: 'f.out_count_10m', op: 'eq', value: 0 },
              { fact: 'f.card_count_10m', op: 'is_missing', value: null },
              { fact: 'UNDEFINED:risk score', op: 'is_missing', value: null },
            ],
          },
        },
      },
      {
        id: 'disabled',
        enabled: false,
        priority: 0,
        semantics: { ...allow, when: { fact: 'txn.hour', op: 'eq', value: 1 } },
      },
      {
        id: 'does-not-match',
        priority: 1,
        semantics: {
          ...allow,
          when: { fact: 'event.amount', op: 'gt', value: 10 },
          stop: true,
        },
      },
      {
        id: 'stops',
        priority: 2,
        semantics: {
          when: { fact: 'counterparty.is_new', op: 'eq', value: true },
          then: {
            decision: 'DECLINE',
            reason: 'ACCOUNT_TAKEOVER',
            freeze: true,
          },
          stop: true,
        },
      },
    ]);
    expect(outcome).toEqual({
      decision: 'DECLINE',
      reasonCodes: ['ACCOUNT_TAKEOVER'],
      matchedRules: ['stops'],
      freeze: true,
      facts: {
        'counterparty.is_new': true,
        'f.out_count_10m': 0,
        'f.card_count_10m': null,
      },
    });
    expect(Object.keys(outcome.facts)).toEqual([
      'counterparty.is_new',
      'f.out_count_10m',
      'f.card_count_10m',
    ]);
    expect(generate.mock.calls.map(([, text]) => text)).not.toContain(
      'disabled',
    );
  });

  it('combines severity, orders unique reasons and keeps a matched freeze', async () => {
    const outcomes: RuleSemantics['then'][] = [
      { decision: 'APPROVE', reason: 'NONE', freeze: false },
      { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false },
      { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: false },
      { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: true },
    ];
    const { outcome } = await compile(
      outcomes.map((then, priority) => ({
        id: 'rule' + priority,
        priority,
        semantics: { ...allow, then },
      })),
    );
    expect(outcome).toEqual({
      decision: 'DECLINE',
      reasonCodes: ['MULE_ACTIVITY', 'ACCOUNT_TAKEOVER'],
      matchedRules: ['rule0', 'rule1', 'rule2', 'rule3'],
      freeze: true,
      facts: {},
    });
  });

  it('uses the fallback default on no match and after a failed session-start compile', async () => {
    const { outcome } = await compile([
      {
        id: 'does-not-match',
        priority: 1,
        semantics: { ...allow, when: { any: [] } },
      },
    ]);
    expect(outcome).toEqual({
      decision: 'HOLD',
      reasonCodes: ['CARD_TESTING'],
      matchedRules: [],
      freeze: false,
      facts: {},
    });
    const engine = new RulesEngineImpl([]);
    const empty = engine.emptyRuleset({
      default: { decision: 'DECLINE', reason: 'CARD_TESTING' },
    });
    expect(engine.evaluate(empty, transfer, ctx)).toEqual({
      decision: 'DECLINE',
      reasonCodes: ['CARD_TESTING'],
      matchedRules: [],
      freeze: false,
      facts: {},
    });
    expect(engine.emptyRuleset(null).defaultDecision).toBe('APPROVE');
    expect(engine.emptyRuleset(1).defaultReason).toBe('NONE');
  });
});
