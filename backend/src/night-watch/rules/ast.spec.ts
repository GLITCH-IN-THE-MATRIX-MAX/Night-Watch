import { parseLossless } from '../domain/json.js';
import type { Operator } from '../domain/models.js';
import {
  collectConditionFacts,
  evaluateCondition,
  evaluateLeaf,
} from './ast.js';

describe('strict rule operators', () => {
  it.each<Operator>([
    'eq',
    'neq',
    'gt',
    'gte',
    'lt',
    'lte',
    'in',
    'not_in',
    'contains_any',
  ])('uses false for missing and null facts with %s', (op) => {
    expect(evaluateLeaf(undefined, op, [])).toBe(false);
    expect(evaluateLeaf(null, op, [])).toBe(false);
  });

  it('keeps types strict and compares strings as written', () => {
    expect(evaluateLeaf(true, 'eq', 1)).toBe(false);
    expect(evaluateLeaf(true, 'neq', 1)).toBe(false);
    expect(evaluateLeaf(true, 'eq', true)).toBe(true);
    expect(evaluateLeaf(7000, 'eq', '7000')).toBe(false);
    expect(evaluateLeaf('Cash', 'eq', 'cash')).toBe(false);
    expect(evaluateLeaf('Cash', 'neq', ' Cash')).toBe(true);
    expect(evaluateLeaf(1, 'neq', null)).toBe(false);
    expect(evaluateLeaf(true, 'gte', 1)).toBe(false);
  });

  it('compares large integer literals exactly and requires integers for ordering', () => {
    const large = parseLossless('9007199254740993');
    const float = parseLossless('9007199254740993.0');
    expect(evaluateLeaf(large, 'eq', 9007199254740993n)).toBe(true);
    expect(evaluateLeaf(large, 'neq', 9007199254740992n)).toBe(true);
    expect(evaluateLeaf(large, 'gt', 9007199254740992n)).toBe(true);
    expect(evaluateLeaf(large, 'gte', large)).toBe(true);
    expect(evaluateLeaf(large, 'lt', 9007199254740994n)).toBe(true);
    expect(evaluateLeaf(large, 'lte', large)).toBe(true);
    expect(evaluateLeaf(5, 'eq', 5n)).toBe(true);
    expect(evaluateLeaf(float, 'eq', large)).toBe(true);
    expect(evaluateLeaf(float, 'eq', 9007199254740992n)).toBe(false);
    expect(evaluateLeaf(float, 'gte', large)).toBe(false);
    expect(evaluateLeaf(large, 'gte', float)).toBe(false);
  });

  it('handles membership, type mismatches and empty arrays', () => {
    expect(evaluateLeaf(true, 'in', [1, 'true'])).toBe(false);
    expect(evaluateLeaf(true, 'in', [1, true])).toBe(true);
    expect(evaluateLeaf(true, 'not_in', [1])).toBe(true);
    expect(evaluateLeaf(true, 'not_in', [true])).toBe(false);
    expect(evaluateLeaf('', 'in', [])).toBe(false);
    expect(evaluateLeaf('', 'not_in', [])).toBe(true);
    expect(evaluateLeaf('', 'not_in', 'string')).toBe(false);
  });

  it('uses NFC and lower-case substring matching, including in Bangla', () => {
    expect(
      evaluateLeaf('\u09dcাকা CASH', 'contains_any', ['\u09a1\u09bcাকা cash']),
    ).toBe(true);
    expect(evaluateLeaf('\u09a1\u09bcাকা', 'contains_any', ['\u09dcাকা'])).toBe(
      true,
    );
    expect(evaluateLeaf('text', 'contains_any', [''])).toBe(true);
    expect(evaluateLeaf('', 'contains_any', [''])).toBe(true);
    expect(evaluateLeaf('text', 'contains_any', [])).toBe(false);
    expect(evaluateLeaf(10, 'contains_any', [''])).toBe(false);
    expect(evaluateLeaf('text', 'contains_any', ['', 1])).toBe(false);
  });

  it('distinguishes empty strings from missing values', () => {
    expect(evaluateLeaf('', 'is_missing', null)).toBe(false);
    expect(evaluateLeaf(null, 'is_missing', null)).toBe(true);
    expect(evaluateLeaf(undefined, 'is_missing', null)).toBe(true);
  });

  it('evaluates grouping and negation without losing the list of mentioned facts', () => {
    const lookup = vi.fn(() => null);
    const rule = {
      all: [
        { not: { fact: 'f.alpha', op: 'neq' as const, value: 1 } },
        {
          any: [
            { fact: 'f.beta', op: 'is_missing' as const, value: null },
            { fact: 'f.gamma', op: 'eq' as const, value: true },
          ],
        },
      ],
    };
    expect(evaluateCondition({ all: [] }, lookup)).toBe(true);
    expect(evaluateCondition({ any: [] }, lookup)).toBe(false);
    expect(evaluateCondition(rule, lookup)).toBe(true);
    expect(lookup.mock.calls).toEqual([['f.alpha'], ['f.beta']]);
    const facts = new Set<string>(['f.gamma']);
    collectConditionFacts(rule, facts);
    expect([...facts]).toEqual(['f.gamma', 'f.alpha', 'f.beta']);
  });
});
