/* oxlint-disable unicorn/no-thenable -- Fixtures exercise the rule schema's then outcome. */

import { CompilationFailedError } from '../domain/errors.js';
import { type RuleSemantics } from '../domain/models.js';
import { parseRuleSemantics, RuleCompiler } from './compiler.js';
import type { RuleTextProvider } from './llm.js';
import { BUILT_IN_FACTS, EVENT_FIELDS, FEATURES } from './keywords.js';
import { RULE_COMPILER_PROMPT } from './prompt.js';

const rule = {
  when: { fact: 'f.out_count_15m', op: 'gte', value: 2 },
  then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false },
  stop: false,
} satisfies RuleSemantics;
const encode = () => JSON.stringify(rule);
const wire = (id: string, text: string, priority = 1, enabled = true) => ({
  id,
  text,
  priority,
  enabled,
});
const wrap = (...rules: ReturnType<typeof wire>[]) => ({
  version: 'set',
  default: { decision: 'APPROVE', reason: 'NONE' },
  rules,
});

describe('compiled AST validation', () => {
  it('strips a JSON Markdown fence and preserves large integers and undefined keywords', () => {
    const text = JSON.stringify({
      ...rule,
      when: { fact: 'f.out_count_50m', op: 'gt', value: 10 },
    });
    const fence = String.fromCharCode(96).repeat(3);
    expect(
      parseRuleSemantics(
        fence +
          'json\n' +
          text.replace(':10', ':9007199254740993') +
          '\n' +
          fence,
      ),
    ).toEqual({
      ...rule,
      when: { fact: 'f.out_count_50m', op: 'gt', value: 9007199254740993n },
    });
  });

  it('keeps the prompt in sync with all three keyword collections', () => {
    for (const field of Object.keys(EVENT_FIELDS)) {
      expect(RULE_COMPILER_PROMPT).toContain('event.' + field + ':');
    }
    for (const keyword of [
      ...Object.keys(BUILT_IN_FACTS),
      ...FEATURES.keys(),
    ]) {
      expect(RULE_COMPILER_PROMPT).toContain(keyword + ':');
    }
  });

  it.each([
    ['invalid JSON', 'prose instead of JSON'],
    [
      'invalid operator',
      JSON.stringify({ ...rule, when: { ...rule.when, op: 'add' } }),
    ],
    [
      'numeric boolean',
      JSON.stringify({ ...rule, when: { ...rule.when, value: true } }),
    ],
    ['numeric float', encode().replace(':2}', ':2.0}')],
    [
      'membership without an array',
      JSON.stringify({ ...rule, when: { ...rule.when, op: 'in' } }),
    ],
    [
      'contains_any with a numeric item',
      JSON.stringify({
        ...rule,
        when: { ...rule.when, op: 'contains_any', value: ['বই', 2] },
      }),
    ],
    [
      'unknown decision',
      JSON.stringify({ ...rule, then: { ...rule.then, decision: 'ACK' } }),
    ],
    [
      'unknown reason',
      JSON.stringify({
        ...rule,
        then: { ...rule.then, reason: 'ACCOUNT_FROZEN' },
      }),
    ],
    [
      'missing freeze',
      JSON.stringify({
        ...rule,
        then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' },
      }),
    ],
    ['non-boolean stop', JSON.stringify({ ...rule, stop: 'false' })],
    [
      'freeze on HOLD',
      JSON.stringify({ ...rule, then: { ...rule.then, freeze: true } }),
    ],
    [
      'multiple group keys',
      JSON.stringify({ ...rule, when: { all: [], any: [] } }),
    ],
    [
      'extra node keys',
      JSON.stringify({ ...rule, when: { ...rule.when, any: [] } }),
    ],
    [
      'excessive depth',
      JSON.stringify({
        ...rule,
        when: { not: { not: { not: { not: { not: { all: [] } } } } } },
      }),
    ],
  ])('rejects %s', (_name, input) => {
    expect(() => parseRuleSemantics(input)).toThrow();
  });
});

describe('RuleCompiler', () => {
  it('caches by text only, shares identical lines in one ruleset, and skips disabled rules', async () => {
    const generate = vi
      .fn<RuleTextProvider['generate']>()
      .mockResolvedValue(encode());
    const compiler = new RuleCompiler([{ name: 'stub', generate }]);
    const first = await compiler.compileRuleset(
      wrap(
        wire('one', 'shared text', 20),
        wire('two', 'shared text', 10),
        wire('disabled', 'must never be sent', 0, false),
      ),
      1000,
    );
    const second = await compiler.compileRuleset(
      wrap(wire('different-id', 'shared text', -10)),
      1000,
    );
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0]).toBe(RULE_COMPILER_PROMPT);
    expect(generate.mock.calls[0][1]).toBe('shared text');
    expect(first.rules.map(({ id }) => id)).toEqual(['one', 'two', 'disabled']);
    expect(first.ordered.map(({ id }) => id)).toEqual(['two', 'one']);
    expect(second.ordered[0]).toMatchObject({
      id: 'different-id',
      priority: -10,
      ...rule,
    });
    expect(Object.isFrozen(first.ordered[0].when)).toBe(true);
  });

  it('starts distinct enabled texts concurrently and preserves the priority order', async () => {
    const pending = new Map<string, (result: string) => void>();
    const generate: RuleTextProvider['generate'] = (_system, text) =>
      new Promise((resolve) => pending.set(text, resolve));
    const compiler = new RuleCompiler([{ name: 'stub', generate }]);
    const result = compiler.compileRuleset(
      wrap(wire('b', 'first', 20), wire('a', 'second', 10)),
      1000,
    );
    await vi.waitFor(() => expect(pending.size).toBe(2));
    pending.get('second')!(encode());
    pending.get('first')!(encode());
    expect((await result).ordered.map(({ id }) => id)).toEqual(['a', 'b']);
  });

  it('retries invalid output once with the validation complaint and the same text', async () => {
    const generate = vi
      .fn<RuleTextProvider['generate']>()
      .mockResolvedValueOnce(
        JSON.stringify({ ...rule, when: { ...rule.when, value: false } }),
      )
      .mockResolvedValueOnce(encode());
    const compiler = new RuleCompiler([{ name: 'stub', generate }]);
    const result = await compiler.compileRuleset(
      wrap(wire('a', 'unchanged rule')),
      1000,
    );
    expect(result.ordered[0]).toMatchObject(rule);
    expect(generate.mock.calls).toHaveLength(2);
    expect(generate.mock.calls[1][0]).toContain(
      'Ordering operators require an integer',
    );
    expect(generate.mock.calls.map(([, text]) => text)).toEqual([
      'unchanged rule',
      'unchanged rule',
    ]);
  });

  it('allows a decoy to compile while keeping it out of the reportable facts', async () => {
    const generate = vi.fn<RuleTextProvider['generate']>().mockResolvedValue(
      JSON.stringify({
        ...rule,
        when: { fact: 'UNDEFINED:risk score', op: 'is_missing', value: null },
      }),
    );
    const compiler = new RuleCompiler([{ name: 'stub', generate }]);
    const result = await compiler.compileRuleset(
      wrap(wire('decoy', 'risk score missing')),
      1000,
    );
    expect([...result.referencedFacts]).toEqual(['UNDEFINED:risk score']);
    expect(result.reportedFacts).toEqual([]);
  });

  it('tries Anthropic first and distributes concurrent texts across the Gemini credentials', async () => {
    const anthropic = vi
      .fn<RuleTextProvider['generate']>()
      .mockRejectedValue(new Error('unavailable'));
    const primary = vi
      .fn<RuleTextProvider['generate']>()
      .mockResolvedValue(encode());
    const backup = vi
      .fn<RuleTextProvider['generate']>()
      .mockResolvedValue(encode());
    const compiler = new RuleCompiler([
      { name: 'Anthropic', generate: anthropic },
      { name: 'Gemini 1', generate: primary, credentialPool: 'gemini' },
      { name: 'Gemini 2', generate: backup, credentialPool: 'gemini' },
    ]);
    await compiler.compileRuleset(
      wrap(wire('one', 'first text'), wire('two', 'second text')),
      1000,
    );
    expect(anthropic.mock.calls.map(([, text]) => text)).toEqual([
      'first text',
      'second text',
    ]);
    expect(primary.mock.calls.map(([, text]) => text)).toEqual(['first text']);
    expect(backup.mock.calls.map(([, text]) => text)).toEqual(['second text']);
  });

  it('falls through a dead or timed-out provider and carries the shared deadline', async () => {
    const dead = vi
      .fn<RuleTextProvider['generate']>()
      .mockRejectedValue(new Error('dead'));
    const hung = vi.fn<RuleTextProvider['generate']>(
      () => new Promise(() => undefined),
    );
    const fallback = vi
      .fn<RuleTextProvider['generate']>()
      .mockResolvedValue(encode());
    const compiler = new RuleCompiler([
      { name: 'dead', generate: dead },
      { name: 'hung', generate: hung },
      { name: 'working', generate: fallback },
    ]);
    const result = await compiler.compileRuleset(wrap(wire('a', 'line')), 300);
    expect(result.ordered).toHaveLength(1);
    expect(dead).toHaveBeenCalledTimes(1);
    expect(hung.mock.calls[0][2].aborted).toBe(true);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('throws CompilationFailedError after exhausting providers, without reusing failure as a cache hit', async () => {
    const badAst = vi
      .fn<RuleTextProvider['generate']>()
      .mockResolvedValue('{}');
    const dead = vi
      .fn<RuleTextProvider['generate']>()
      .mockRejectedValue(new Error('unavailable'));
    const compiler = new RuleCompiler([
      { name: 'bad AST', generate: badAst },
      { name: 'dead', generate: dead },
    ]);
    const input = wrap(wire('a', 'line'));
    await expect(compiler.compileRuleset(input, 1000)).rejects.toBeInstanceOf(
      CompilationFailedError,
    );
    expect(badAst).toHaveBeenCalledTimes(2);
    expect(dead).toHaveBeenCalledTimes(1);
    badAst.mockResolvedValue(encode());
    await expect(compiler.compileRuleset(input, 1000)).resolves.toMatchObject({
      reportedFacts: ['f.out_count_15m'],
    });
    expect(badAst).toHaveBeenCalledTimes(3);
  });

  it('does not make provider calls after the deadline is exhausted', async () => {
    const generate = vi
      .fn<RuleTextProvider['generate']>()
      .mockResolvedValue(encode());
    const compiler = new RuleCompiler([{ name: 'stub', generate }]);
    await expect(
      compiler.compileRuleset(wrap(wire('a', 'line')), 0),
    ).rejects.toBeInstanceOf(CompilationFailedError);
    expect(generate).not.toHaveBeenCalled();
  });
});
