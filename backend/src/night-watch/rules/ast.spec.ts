import { describe, expect, it } from 'vitest';

import { JsonFloat } from '../domain/json.js';
import { collectFacts, evalCondition, evalLeaf } from './ast.js';

describe('strict operator semantics (SPEC_REFERENCE §8.2)', () => {
  it('keeps booleans strictly distinct from integers', () => {
    expect(evalLeaf(true, 'eq', 1)).toBe(false);
    expect(evalLeaf(false, 'eq', 0)).toBe(false);
    expect(evalLeaf(1, 'eq', true)).toBe(false);
    // Type mismatch makes neq FALSE too
    expect(evalLeaf(true, 'neq', 1)).toBe(false);
    expect(evalLeaf(true, 'gt', 0)).toBe(false);
    expect(evalLeaf(true, 'gte', 1)).toBe(false);
    expect(evalLeaf(true, 'in', [1, 'true'])).toBe(false);
    expect(evalLeaf(true, 'not_in', [1, 'true'])).toBe(true);
    expect(evalLeaf(true, 'eq', true)).toBe(true);
    expect(evalLeaf(true, 'neq', false)).toBe(true);
  });

  it('keeps strings strictly distinct from integers and case-sensitive', () => {
    expect(evalLeaf('7000', 'eq', 7000)).toBe(false);
    expect(evalLeaf(7000, 'eq', '7000')).toBe(false);
    expect(evalLeaf('7000', 'neq', 7000)).toBe(false);
    expect(evalLeaf('Dhaka', 'eq', 'dhaka')).toBe(false);
    expect(evalLeaf('Dhaka', 'eq', 'Dhaka')).toBe(true);
    expect(evalLeaf('Dhaka', 'eq', 'Dhaka ')).toBe(false);
  });

  it('returns false on missing/null for every operator except is_missing', () => {
    for (const op of ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any']) {
      expect(evalLeaf(null, op, 1), `${op} on null`).toBe(false);
      expect(evalLeaf(undefined, op, []), `${op} on undefined`).toBe(false);
    }
    expect(evalLeaf(null, 'is_missing', null)).toBe(true);
    expect(evalLeaf(undefined, 'is_missing', null)).toBe(true);
    // Empty string is PRESENT, not missing!
    expect(evalLeaf('', 'is_missing', null)).toBe(false);
  });

  it('flips false-on-missing to true when wrapped in not', () => {
    const cond = { not: { fact: 'f.last_memo', op: 'eq' as const, value: 'urgent' } };
    expect(evalCondition(cond, () => null)).toBe(true);
  });

  it('handles empty in / not_in and typed membership', () => {
    expect(evalLeaf('NPSB', 'in', [])).toBe(false);
    expect(evalLeaf('NPSB', 'not_in', [])).toBe(true);
    expect(evalLeaf(null, 'not_in', [])).toBe(false);
    expect(evalLeaf(1, 'in', ['1', true, 1])).toBe(true);
    expect(evalLeaf(1, 'in', ['1', true])).toBe(false);
  });

  it('handles empty all -> true and empty any -> false', () => {
    expect(evalCondition({ all: [] }, () => null)).toBe(true);
    expect(evalCondition({ any: [] }, () => null)).toBe(false);
  });

  it('handles contains_any with NFC Bangla text, empty list, empty string, and non-strings', () => {
    // Decomposed (NFD) vs precomposed (NFC) Bangla "টাকা" / "কী"
    const composed = 'জরুরী টাকা পাঠাও'.normalize('NFC');
    const decomposed = 'জরুরী'.normalize('NFD');
    expect(evalLeaf(composed, 'contains_any', [decomposed])).toBe(true);

    // Case-insensitive ASCII
    expect(evalLeaf('URGENT Cash Transfer', 'contains_any', ['cash'])).toBe(true);
    // Empty list -> false
    expect(evalLeaf('anything', 'contains_any', [])).toBe(false);
    // "" element matches any present string
    expect(evalLeaf('hello', 'contains_any', [''])).toBe(true);
    expect(evalLeaf('', 'contains_any', [''])).toBe(true);
    // Non-string fact -> false
    expect(evalLeaf(123, 'contains_any', ['123'])).toBe(false);
    expect(evalLeaf(null, 'contains_any', [''])).toBe(false);
  });

  it('compares bigints beyond 2^53 accurately and rejects JsonFloat', () => {
    expect(evalLeaf(9007199254740993n, 'gt', 9007199254740992n)).toBe(true);
    expect(evalLeaf(9007199254740993n, 'eq', 9007199254740993n)).toBe(true);
    expect(evalLeaf(9007199254740993n, 'eq', 9007199254740992n)).toBe(false);
    expect(evalLeaf(new JsonFloat('100.0', 100), 'gte', 100)).toBe(false);
    expect(evalLeaf(100, 'gte', new JsonFloat('100.0', 100))).toBe(false);
  });

  it('collects referenced facts in depth-first first-appearance order without duplicates', () => {
    const cond = {
      all: [
        { fact: 'f.mins_since_sim_swap', op: 'lte' as const, value: 60 },
        { not: { fact: 'counterparty.is_new', op: 'eq' as const, value: false } },
        {
          any: [
            { fact: 'event.amount', op: 'gte' as const, value: 50000 },
            { fact: 'f.mins_since_sim_swap', op: 'gte' as const, value: 0 },
          ],
        },
      ],
    };
    expect(collectFacts(cond)).toEqual([
      'f.mins_since_sim_swap',
      'counterparty.is_new',
      'event.amount',
    ]);
  });
});
