/**
 * Strict AST evaluation for compiled conditions (docs/SPEC_REFERENCE.md section 8.2).
 *
 * Golden rule: for EVERY operator except `is_missing`, a leaf is FALSE when the fact is
 * missing/null or of a type the operator/value does not accept — including `neq` and `not_in`.
 * A surrounding `not` then flips that false to true (intended).
 */

import { isJsonInteger, toBigInt } from '../domain/json.js';
import {
  isAll,
  isAny,
  isLeaf,
  isNot,
  NUMERIC_OPS,
  type Condition,
} from '../domain/models.js';

function jsonTypeTag(value: unknown): 'bool' | 'int' | 'str' | 'other' {
  if (typeof value === 'boolean') return 'bool';
  if (isJsonInteger(value)) return 'int';
  if (typeof value === 'string') return 'str';
  return 'other';
}

/** True iff both values share the same JSON primitive type (`bool` is never `int`). */
export function sameJsonType(a: unknown, b: unknown): boolean {
  const ta = jsonTypeTag(a);
  if (ta === 'other') return false;
  return ta === jsonTypeTag(b);
}

/** Strict equality assuming `sameJsonType(a, b)` is true. Exact for bigints. */
function equalSameType(a: unknown, b: unknown): boolean {
  if (typeof a === 'boolean') return a === b;
  if (typeof a === 'string') return a === b;
  if (isJsonInteger(a) && isJsonInteger(b)) return toBigInt(a) === toBigInt(b);
  return false;
}

/** Unicode NFC normalisation followed by lower-case (critical for Bangla text). */
export function nfcLower(text: string): string {
  return text.normalize('NFC').toLowerCase();
}

export function evalLeaf(factVal: unknown, op: string, value: unknown): boolean {
  if (op === 'is_missing') {
    return factVal === null || factVal === undefined;
  }

  if (factVal === null || factVal === undefined) {
    return false;
  }

  if (op === 'eq') {
    return sameJsonType(factVal, value) && equalSameType(factVal, value);
  }

  if (op === 'neq') {
    return sameJsonType(factVal, value) && !equalSameType(factVal, value);
  }

  if (NUMERIC_OPS.has(op)) {
    if (!isJsonInteger(factVal) || !isJsonInteger(value)) return false;
    const a = toBigInt(factVal);
    const b = toBigInt(value);
    switch (op) {
      case 'gt':
        return a > b;
      case 'gte':
        return a >= b;
      case 'lt':
        return a < b;
      case 'lte':
        return a <= b;
      default:
        return false;
    }
  }

  if (op === 'in' || op === 'not_in') {
    if (!Array.isArray(value)) return false;
    const hit = value.some(
      (element) => sameJsonType(factVal, element) && equalSameType(factVal, element),
    );
    return op === 'in' ? hit : !hit;
  }

  if (op === 'contains_any') {
    if (typeof factVal !== 'string' || !Array.isArray(value)) return false;
    const haystack = nfcLower(factVal);
    return value.some(
      (element) => typeof element === 'string' && haystack.includes(nfcLower(element)),
    );
  }

  return false;
}

export function evalCondition(
  condition: Condition,
  lookup: (keyword: string) => unknown,
): boolean {
  if (typeof condition !== 'object' || condition === null) return false;

  if (isLeaf(condition)) {
    return evalLeaf(lookup(condition.fact), condition.op, condition.value);
  }

  if (isAll(condition)) {
    if (!Array.isArray(condition.all)) return false;
    // Empty `all` -> true
    return condition.all.every((child) => evalCondition(child, lookup));
  }

  if (isAny(condition)) {
    if (!Array.isArray(condition.any)) return false;
    // Empty `any` -> false
    return condition.any.some((child) => evalCondition(child, lookup));
  }

  if (isNot(condition)) {
    return !evalCondition(condition.not, lookup);
  }

  return false;
}

/** Collect every fact keyword read by a condition tree in depth-first, first-appearance order. */
export function collectFacts(condition: Condition, out: string[] = []): string[] {
  if (typeof condition !== 'object' || condition === null) return out;

  if (isLeaf(condition)) {
    if (typeof condition.fact === 'string' && !out.includes(condition.fact)) {
      out.push(condition.fact);
    }
    return out;
  }

  if (isAll(condition) && Array.isArray(condition.all)) {
    for (const child of condition.all) collectFacts(child, out);
    return out;
  }

  if (isAny(condition) && Array.isArray(condition.any)) {
    for (const child of condition.any) collectFacts(child, out);
    return out;
  }

  if (isNot(condition)) {
    collectFacts(condition.not, out);
  }

  return out;
}
