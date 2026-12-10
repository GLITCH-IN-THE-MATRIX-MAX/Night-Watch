import { isJsonInteger, JsonFloat, toBigInt } from '../domain/json.js';
import {
  isAll,
  isAny,
  isLeaf,
  type Condition,
  type Operator,
} from '../domain/models.js';

function numberText(value: unknown): string | undefined {
  if (value instanceof JsonFloat) return value.text;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isFinite(value))
    return value.toString();
}

/** Compare JSON decimals without rounding a large integer through a JS number. */
function decimalIdentity(text: string): string {
  const [mantissa, exponent = '0'] = text.toLowerCase().split('e');
  const negative = mantissa.startsWith('-');
  const [whole, fraction = ''] = (
    negative ? mantissa.slice(1) : mantissa
  ).split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const coefficient = digits.replace(/0+$/, '');
  const power =
    BigInt(exponent) +
    BigInt(digits.length - coefficient.length - fraction.length);
  return (negative ? '-' : '') + coefficient + 'e' + power;
}

function jsonKind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'bigint' || value instanceof JsonFloat) return 'number';
  return typeof value;
}

function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;

  if (isJsonInteger(left) && isJsonInteger(right)) {
    return toBigInt(left) === toBigInt(right);
  }
  const leftNumber = numberText(left);
  const rightNumber = numberText(right);
  if (leftNumber !== undefined && rightNumber !== undefined) {
    return decimalIdentity(leftNumber) === decimalIdentity(rightNumber);
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => equalJson(item, right[index]))
    );
  }
  if (jsonKind(left) === 'object' && jsonKind(right) === 'object') {
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && equalJson(a[key], b[key]))
    );
  }
  return false;
}

const fold = (text: string) => text.normalize('NFC').toLowerCase();

export function evaluateLeaf(
  fact: unknown,
  op: Operator,
  value: unknown,
): boolean {
  if (op === 'is_missing') return fact == null;
  if (fact == null) return false;

  switch (op) {
    case 'eq':
    case 'neq':
      if (jsonKind(fact) !== jsonKind(value)) return false;
      return op === 'eq' ? equalJson(fact, value) : !equalJson(fact, value);
    case 'in':
    case 'not_in': {
      if (!Array.isArray(value)) return false;
      const found = value.some((item: unknown) => equalJson(fact, item));
      return op === 'in' ? found : !found;
    }
    case 'contains_any': {
      if (
        typeof fact !== 'string' ||
        !Array.isArray(value) ||
        !value.every((item: unknown) => typeof item === 'string')
      ) {
        return false;
      }
      const text = fold(fact);
      return value.some((item: string) => text.includes(fold(item)));
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      if (!isJsonInteger(fact) || !isJsonInteger(value)) return false;
      switch (op) {
        case 'gt':
          return toBigInt(fact) > toBigInt(value);
        case 'gte':
          return toBigInt(fact) >= toBigInt(value);
        case 'lt':
          return toBigInt(fact) < toBigInt(value);
        case 'lte':
          return toBigInt(fact) <= toBigInt(value);
      }
  }
}

export function evaluateCondition(
  condition: Condition,
  lookup: (keyword: string) => unknown,
): boolean {
  if (isLeaf(condition))
    return evaluateLeaf(lookup(condition.fact), condition.op, condition.value);
  if (isAll(condition))
    return condition.all.every((child) => evaluateCondition(child, lookup));
  if (isAny(condition))
    return condition.any.some((child) => evaluateCondition(child, lookup));
  return !evaluateCondition(condition.not, lookup);
}

export function collectConditionFacts(
  condition: Condition,
  into: Set<string>,
): void {
  if (isLeaf(condition)) {
    into.add(condition.fact);
  } else if (isAll(condition) || isAny(condition)) {
    const children = isAll(condition) ? condition.all : condition.any;
    for (const child of children) collectConditionFacts(child, into);
  } else {
    collectConditionFacts(condition.not, into);
  }
}
