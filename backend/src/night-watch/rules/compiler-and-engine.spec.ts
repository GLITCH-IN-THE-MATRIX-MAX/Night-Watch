import { describe, expect, it } from 'vitest';

import type { FactContext } from '../contracts.js';
import { CompilationFailedError } from '../domain/errors.js';
import type { NwEvent } from '../domain/models.js';
import { parseTs } from '../domain/time.js';
import { parseAndValidateRuleSemantics, RuleCompiler, stripCodeFences } from './compiler.js';
import { FallbackLlmClient, type LlmClient } from './llm.js';
import { RulesEngineImpl } from './rules-engine.js';

function stubLlm(map: Record<string, string | string[]>): { client: LlmClient; calls: string[] } {
  const calls: string[] = [];
  const counts = new Map<string, number>();
  const client: LlmClient = {
    async completeJson(_sys, user) {
      calls.push(user);
      for (const [needle, reply] of Object.entries(map)) {
        if (user.includes(needle)) {
          if (Array.isArray(reply)) {
            const idx = counts.get(needle) ?? 0;
            counts.set(needle, idx + 1);
            return reply[Math.min(idx, reply.length - 1)];
          }
          return reply;
        }
      }
      throw new Error(`No stub match for prompt: ${user}`);
    },
  };
  return { client, calls };
}

describe('RuleCompiler', () => {
  it('strips markdown fences and validates strict AST schema', () => {
    const fenced =
      '```json\n{"when":{"fact":"event.amount","op":"gte","value":5000},"then":{"decision":"HOLD","reason":"CARD_TESTING","freeze":false},"stop":false}\n```';
    expect(stripCodeFences(fenced).startsWith('{')).toBe(true);
    const sem = parseAndValidateRuleSemantics(fenced);
    expect(sem.then.decision).toBe('HOLD');
  });

  it('rejects invalid operators, non-int numeric values, bad enums, and non-bool stop', () => {
    expect(() =>
      parseAndValidateRuleSemantics(
        '{"when":{"fact":"event.amount","op":"approx","value":10},"then":{"decision":"HOLD","reason":"NONE","freeze":false},"stop":false}',
      ),
    ).toThrow(/valid operator/);

    expect(() =>
      parseAndValidateRuleSemantics(
        '{"when":{"fact":"event.amount","op":"gte","value":"5000"},"then":{"decision":"HOLD","reason":"NONE","freeze":false},"stop":false}',
      ),
    ).toThrow(/integer/);

    expect(() =>
      parseAndValidateRuleSemantics(
        '{"when":{"fact":"event.amount","op":"gte","value":5000},"then":{"decision":"BLOCK","reason":"NONE","freeze":false},"stop":false}',
      ),
    ).toThrow(/decision/);

    expect(() =>
      parseAndValidateRuleSemantics(
        '{"when":{"fact":"event.amount","op":"gte","value":5000},"then":{"decision":"HOLD","reason":"NONE","freeze":false},"stop":"yes"}',
      ),
    ).toThrow(/boolean/);
  });

  it('caches by sha256(text) alone, skips disabled rules, and retries once on invalid AST', async () => {
    const valid =
      '{"when":{"fact":"event.amount","op":"gte","value":1000},"then":{"decision":"HOLD","reason":"MULE_ACTIVITY","freeze":false},"stop":false}';
    const badFirst =
      '{"when":{"fact":"event.amount","op":"gte","value":"1000"},"then":{"decision":"HOLD","reason":"MULE_ACTIVITY","freeze":false},"stop":false}';

    const { client, calls } = stubLlm({
      'RULE_RETRY': [badFirst, valid],
      'RULE_SHARED': valid,
    });
    const compiler = new RuleCompiler(client);

    const rs1 = await compiler.compileRuleset(
      {
        version: 'R-1',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          { id: 'R-DISABLED', priority: 1, enabled: false, text: 'NEVER_SENT' },
          { id: 'R-1', priority: 10, enabled: true, text: 'RULE_RETRY' },
          { id: 'R-2', priority: 20, enabled: true, text: 'RULE_SHARED' },
        ],
      },
      3000,
    );
    expect(rs1.ordered.map((r) => r.id)).toEqual(['R-1', 'R-2']);
    expect(calls).toHaveLength(3); // 2 for RULE_RETRY (1 fail + 1 retry) + 1 for RULE_SHARED

    // Recompile same text under a brand-new rule id and priority -> 0 extra LLM calls!
    const rs2 = await compiler.compileRuleset(
      {
        version: 'R-2',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [{ id: 'R-RENAMED', priority: 99, enabled: true, text: 'RULE_SHARED' }],
      },
      3000,
    );
    expect(rs2.ordered[0].id).toBe('R-RENAMED');
    expect(calls).toHaveLength(3);
  });

  it('throws CompilationFailedError when provider fails', async () => {
    const dead: LlmClient = {
      async completeJson() {
        throw new Error('provider down');
      },
    };
    const compiler = new RuleCompiler(dead);
    await expect(
      compiler.compileRuleset(
        {
          version: 'R-1',
          default: { decision: 'HOLD', reason: 'NONE' },
          rules: [{ id: 'R-1', priority: 1, enabled: true, text: 'anything' }],
        },
        1000,
      ),
    ).rejects.toBeInstanceOf(CompilationFailedError);
  });
});

describe('Compiler precision and deadlines', () => {
  const valid = '{"when":{"all":[]},"then":{"decision":"APPROVE","reason":"NONE","freeze":false},"stop":true}';

  it('preserves priority order beyond the safe integer limit', async () => {
    const compiler = new RuleCompiler({ completeJson: async () => valid });
    const result = await compiler.compileRuleset({
      version: 'R-wide',
      rules: [
        { id: 'A', priority: 9_007_199_254_740_993n, enabled: true, text: 'higher' },
        { id: 'Z', priority: 9_007_199_254_740_992n, enabled: true, text: 'lower' },
      ],
    }, 1000);
    expect(result.ordered.map(({ id, priority }) => [id, priority])).toEqual([
      ['Z', 9_007_199_254_740_992n],
      ['A', 9_007_199_254_740_993n],
    ]);
  });

  it('enforces each caller deadline when compilation for the same text is in flight', async () => {
    let finish!: (value: string) => void;
    const pending = new Promise<string>((resolve) => { finish = resolve; });
    const compiler = new RuleCompiler({ completeJson: () => pending });
    const first = compiler.compileRuleText('shared', 1000);
    try {
      await expect(compiler.compileRuleText('shared', 30)).rejects.toThrow('Rule compilation timed out');
    } finally {
      finish(valid);
    }
    await expect(first).resolves.toMatchObject({ stop: true });
  });

  it('caps hedged providers to the remaining budget even if a provider never settles', async () => {
    const budgets: number[] = [];
    const call = (_system: string, _rule: string, budget: number) => {
      budgets.push(budget);
      return new Promise<string>(() => undefined);
    };
    const client = new FallbackLlmClient([{ name: 'first', call }, { name: 'second', call }]);
    await expect(client.completeJson('system', 'rule', 100)).rejects.toThrow('Provider request timed out');
    expect(budgets).toHaveLength(2);
    expect(budgets.every((budget) => budget > 0 && budget <= 100)).toBe(true);
  });

  it('caps sequential fallback timeout floors as well', async () => {
    const budgets: number[] = [];
    const reject = async () => { throw new Error('provider unavailable'); };
    const respond = async (_system: string, _rule: string, budget: number) => {
      budgets.push(budget);
      return '{}';
    };
    const client = new FallbackLlmClient([
      { name: 'first', call: reject }, { name: 'second', call: reject },
      { name: 'third', call: respond }, { name: 'fourth', call: reject },
    ]);
    await expect(client.completeJson('system', 'rule', 400)).resolves.toBe('{}');
    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toBeLessThanOrEqual(400);
  });
});

describe('RulesEngineImpl evaluation', () => {
  it('breaks priority ties by Unicode code-point order, honours stop, combines severity & reasons, and reports unreached enabled facts', async () => {
    const { client } = stubLlm({
      'TEXT_B':
        '{"when":{"fact":"f.out_count_10m","op":"gte","value":0},"then":{"decision":"HOLD","reason":"MULE_ACTIVITY","freeze":false},"stop":false}',
      'TEXT_A':
        '{"when":{"fact":"txn.hour","op":"gte","value":0},"then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true}',
      'TEXT_UNREACHED':
        '{"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"UNDEFINED:risk_score","op":"gt","value":50}]},"then":{"decision":"HOLD","reason":"CARD_TESTING","freeze":false},"stop":false}',
    });
    const engine = new RulesEngineImpl(client);

    const ruleset = await engine.compileRuleset(
      {
        version: 'R-TEST',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          // Same priority 10: 'R-A' < 'R-b' < 'R-z' in Unicode code points
          { id: 'R-b', priority: 10, enabled: true, text: 'TEXT_B' },
          { id: 'R-A', priority: 10, enabled: true, text: 'TEXT_A' },
          { id: 'R-z', priority: 20, enabled: true, text: 'TEXT_UNREACHED' },
        ],
      },
      3000,
    );

    const event: NwEvent = {
      sessionId: 'S-1',
      seq: 2,
      type: 'TRANSFER',
      ts: parseTs('2026-12-10T23:20:00+06:00'),
      raw: {
        session_id: 'S-1',
        seq: 2,
        type: 'TRANSFER',
        account_id: 'A-1',
        amount: 5000,
        customer: { id: 'C-1', home_geo: 'Dhaka', avg_monthly_out: 10000 },
        counterparty: { account_id: 'X-1', bank: 'B', name: 'N', first_seen: null },
      },
    };
    const ctx: FactContext = { balanceBefore: 50000n, fraudPayees: new Set(), history: [] };

    const res = engine.evaluate(ruleset, event, ctx);
    // R-A ran first and stopped; R-b and R-z were not evaluated
    expect(res.matchedRules).toEqual(['R-A']);
    expect(res.decision).toBe('DECLINE');
    expect(res.reasonCodes).toEqual(['ACCOUNT_TAKEOVER']);
    expect(res.freeze).toBe(true);
    // Facts MUST include unreached enabled rules' reportable facts, and OMIT UNDEFINED decoys
    expect(res.facts).toEqual({
      'txn.hour': 23,
      'f.out_count_10m': 0,
      'f.mins_since_sim_swap': null,
    });
  });

  it('produces the exact official Night 0 seq 6 answer with official R-2 ASTs', async () => {
    const rAto02 = JSON.stringify({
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
    });
    const rAto03 = JSON.stringify({
      when: {
        all: [
          { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
          { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
        ],
      },
      then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
      stop: false,
    });

    const { client } = stubLlm({ 'R-ATO-02': rAto02, 'R-ATO-03': rAto03 });
    const engine = new RulesEngineImpl(client);
    const ruleset = await engine.compileRuleset(
      {
        version: 'R-2',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          { id: 'R-ATO-02', priority: 10, enabled: true, text: 'R-ATO-02' },
          { id: 'R-ATO-03', priority: 20, enabled: true, text: 'R-ATO-03' },
        ],
      },
      3000,
    );

    const customer = { id: 'C-113', home_geo: 'Rajshahi', avg_monthly_out: 30000 };
    const history: NwEvent[] = [
      {
        sessionId: 'S-014',
        seq: 2,
        type: 'LOGIN',
        ts: parseTs('2026-12-10T22:40:00+06:00'),
        raw: { customer, success: false },
      },
      {
        sessionId: 'S-014',
        seq: 3,
        type: 'LOGIN',
        ts: parseTs('2026-12-10T23:03:00+06:00'),
        raw: { customer, success: false },
      },
      {
        sessionId: 'S-014',
        seq: 4,
        type: 'SIM_SWAP',
        ts: parseTs('2026-12-10T23:05:00+06:00'),
        raw: { customer },
      },
    ];
    const seq6: NwEvent = {
      sessionId: 'S-014',
      seq: 6,
      type: 'TRANSFER',
      ts: parseTs('2026-12-10T23:20:00+06:00'),
      raw: {
        type: 'TRANSFER',
        customer,
        account_id: 'A-113',
        amount: 15000,
        rail: 'NPSB',
        device_id: 'D-ff02',
        geo: 'Dhaka',
        counterparty: { account_id: 'X-771', bank: 'Eastern Bank', name: 'Rakib Traders', first_seen: null },
        memo: 'invest bonus',
      },
    };

    const res = engine.evaluate(ruleset, seq6, {
      balanceBefore: 80000n,
      fraudPayees: new Set(),
      history,
    });

    expect(res).toEqual({
      decision: 'HOLD',
      reasonCodes: ['ACCOUNT_TAKEOVER'],
      matchedRules: ['R-ATO-03'],
      freeze: false,
      facts: {
        'f.mins_since_sim_swap': 15,
        'counterparty.is_new': true,
        'f.out_count_10m': 0,
        'f.failed_logins_45m': 2,
      },
    });
  });
});
